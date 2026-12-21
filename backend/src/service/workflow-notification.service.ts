import { createHash } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import type { OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { In } from 'typeorm';
import { MediaRecognitionRecord } from '../model/media-recognition.entity';
import { notificationIntegrationName } from '../model/notification-integration.model';
import type { NotificationIntegration } from '../model/notification-integration.model';
import { RssMediaRecord } from '../model/rss-media-record.entity';
import { mediaRecognitionLibraryLock } from '../util/media-completion-queue';
import { rssCallbackOrigin, rssNotificationConfigName } from '../util/rss-notification';
import { DatabaseService } from './database.service';
import { MessageNotificationService } from './message-notification.service';
import { RedisService } from './redis.service';
import { SystemConfigService } from './system-config.service';

const actions = {
  download: { title: 'RSS 下载待处理', page: 'RSS 下载 → 下载记录', path: '/admin/rss-download' },
  import: { title: '下载完成后未能入库', page: '媒体识别 → 完成通知记录', path: '/admin/media-recognition' },
  recognition: { title: '媒体识别待重试', page: '媒体识别 → 识别记录 → 待重试', path: '/admin/media-recognition' },
  replacement: { title: '整季替换清理异常', page: 'RSS 下载 → 下载记录', path: '/admin/rss-download' },
  retention: { title: '完结剧集到期清理异常', page: 'RSS 下载 → 下载记录', path: '/admin/rss-download' },
} as const;

type WorkflowAlert = {
  kind: keyof typeof actions;
  id: string;
  subject: string;
  reason: string;
  group?: string;
  groupName?: string;
  awaitingAdd?: boolean;
};
type QueuedAlert = { key: string; raw: string; alert: WorkflowAlert };

const queueKeys = ['workflow-alerts:pending', 'workflow-alerts:due', 'workflow-alerts:attempted'];
const intervalMs = 15_000;
export const rssAddUnconfirmedReason = '无法确认 qBittorrent 添加结果';
export const rssAddAlertDelayMs = 12 * 60_000;

/** 保留作品和原因中的可读文本，过滤外部地址、凭据和 Markdown 控制符。 */
function messageText(value: string, limit: number): string {
  return value.replace(/(?:https?:\/\/|magnet:\?)\S+|zwh_[a-z0-9_-]{43}/giu, '…')
    .replace(/[\u0000-\u001f\u007f]+/gu, ' ').slice(0, limit).replace(/[\\`*_\[\]<>~]/gu, '\\$&');
}

@Injectable()
export class WorkflowNotificationService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(WorkflowNotificationService.name);
  private timer?: NodeJS.Timeout;
  private stopped = false;

  constructor(private readonly redis: RedisService, private readonly database: DatabaseService,
    private readonly configs: SystemConfigService, private readonly messages: MessageNotificationService) {}

  /** 定时在业务处理之外投递，积累在同一窗口内的媒体库待重试条目。 */
  onApplicationBootstrap(): void { this.schedule(); }

  /** 停止领取，尚未投递的提醒留给后续进程。 */
  onApplicationShutdown(): void { this.stopped = true; clearTimeout(this.timer); }

  /** 按任务和原因原子登记。已进入待核对的任务可以提前发出原本延迟的提醒。 */
  async report(alert: WorkflowAlert, delayMs = 0): Promise<void> {
    const key = createHash('sha256').update(JSON.stringify([alert.kind, alert.id, alert.reason])).digest('hex');
    try {
      await this.redis.evaluate(`
        if redis.call('SISMEMBER', KEYS[3], ARGV[1]) == 1 then return 0 end
        local due = redis.call('ZSCORE', KEYS[2], ARGV[1])
        if due and tonumber(due) <= tonumber(ARGV[3]) then return 0 end
        redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
        return redis.call('ZADD', KEYS[2], ARGV[3], ARGV[1])
      `, queueKeys, [key, JSON.stringify(alert), String(Date.now() + delayMs)]);
    } catch {
      this.logger.warn('业务通知暂未入队');
    }
  }

  /** 领取前核对仍需处理的事件，按媒体库或剧季汇总后投递。 */
  async runOnce(): Promise<void> {
    const [keys, values] = await this.redis.evaluate(`
      local keys = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', ARGV[1], 'LIMIT', 0, 100)
      if #keys == 0 then return { {}, {} } end
      return { keys, redis.call('HMGET', KEYS[1], unpack(keys)) }
    `, queueKeys, [String(Date.now())]) as [string[], string[]];
    if (!keys.length) return;
    const webhook = await this.configs.get<NotificationIntegration>(notificationIntegrationName);
    if (!webhook?.baseUrl || !webhook.apiKey) return;

    const entries = keys.map((key, index) => ({ key, raw: values[index], alert: JSON.parse(values[index]) as WorkflowAlert }));
    const libraries = [...new Set(entries.flatMap(({ alert }) => alert.kind === 'recognition' && alert.group ? [alert.group] : []))];
    const locks = await this.redis.getMany(libraries.map(mediaRecognitionLibraryLock));
    const busy = new Set(libraries.filter((_id, index) => locks[index]));
    const alerts = entries.filter(({ alert }) => alert.kind !== 'recognition' || !alert.group || !busy.has(alert.group));
    const current = await this.currentAlerts(alerts);
    const groups = new Map<string, QueuedAlert[]>();
    for (const entry of alerts) {
      if (!current.has(entry.key)) {
        await this.claim([entry], false);
        continue;
      }
      const { kind, group } = entry.alert;
      const groupKey = group ? kind + ':' + group : entry.key;
      const items = groups.get(groupKey) ?? [];
      items.push(entry);
      groups.set(groupKey, items);
    }

    const rss = await this.configs.get<{ autoConfigure?: boolean; manualOrigin?: string }>(rssNotificationConfigName).catch(() => null);
    const deployedOrigin = rssCallbackOrigin(process.env.RSS_QBIT_CALLBACK_ORIGIN ?? '');
    const manualOrigin = rss?.autoConfigure ? undefined : rssCallbackOrigin(rss?.manualOrigin ?? '');
    const origin = manualOrigin ?? deployedOrigin;
    for (const group of groups.values()) {
      // 分页控制单条通知大小，仍保持同一条消息只汇总一个媒体库或剧季。
      for (let offset = 0; offset < group.length && !this.stopped; offset += 6) {
        const alerts = (await this.claim(group.slice(offset, offset + 6), true)).map(entry => entry.alert);
        if (!alerts.length) continue;
        const action = actions[alerts[0].kind];
        const scope = alerts[0].kind === 'recognition' && (alerts.find(alert => alert.groupName)?.groupName || alerts[0].group);
        const heading = scope ? ['媒体库 ' + messageText(scope, 100), ''] : [];
        const items = alerts.map(alert => `- ${messageText(alert.subject, 120)}：${messageText(alert.reason, 220)}`);
        const entrance = origin ? `[${action.page}](${origin + action.path})` : `${action.page}（${action.path}）`;
        const result = await this.messages.notify({ title: action.title, format: 'markdown',
          content: [...heading, ...items, '', `处理入口：${entrance}`].join('\n') });
        if (result.succeeded < result.attempted) this.logger.warn(`业务通知投递成功 ${result.succeeded}/${result.attempted} 个渠道`);
      }
    }
  }

  /** 取消已绑定哈希的等待提醒，以及投递前已修复或原因变更的识别提醒。 */
  private async currentAlerts(entries: QueuedAlert[]) {
    const awaiting = entries.filter(entry => entry.alert.awaitingAdd);
    const retrying = entries.filter(entry => entry.alert.kind === 'recognition');
    const keys = new Set(entries.map(entry => entry.key));
    if (awaiting.length) {
      const repository = await this.database.getRepository(RssMediaRecord);
      const rows = await repository.findBy({ id: In(awaiting.map(entry => entry.alert.id)) });
      const pending = new Set(rows.filter(row => !row.torrentHash && (row.status === 'submitting'
        || row.status === 'needs_review' && row.message === rssAddUnconfirmedReason)).map(row => row.id));
      for (const entry of awaiting) if (!pending.has(entry.alert.id)) keys.delete(entry.key);
    }
    if (retrying.length) {
      const repository = await this.database.getRepository(MediaRecognitionRecord);
      const rows = await repository.findBy({ jellyfinItemId: In(retrying.map(entry => entry.alert.id)), status: 'retry' });
      const byId = new Map(rows.map(row => [row.jellyfinItemId, row]));
      for (const entry of retrying) {
        const row = byId.get(entry.alert.id);
        if (!row || row.jellyfinLibraryId !== entry.alert.group || row.message !== entry.alert.reason) keys.delete(entry.key);
      }
    }
    return keys;
  }

  /** 先原子领取再发送，避免超时或部分成功后重发给已经收到通知的渠道。 */
  private async claim(entries: QueuedAlert[], send: boolean): Promise<QueuedAlert[]> {
    const claimed = await this.redis.evaluate(`
      local claimed = {}
      for index = 2, #ARGV, 2 do
        local key = ARGV[index]
        if redis.call('HGET', KEYS[1], key) == ARGV[index + 1] then
          redis.call('HDEL', KEYS[1], key)
          redis.call('ZREM', KEYS[2], key)
          if ARGV[1] == '1' and redis.call('SADD', KEYS[3], key) == 1 then table.insert(claimed, key) end
        end
      end
      return claimed
    `, queueKeys, [send ? '1' : '0', ...entries.flatMap(({ key, raw }) => [key, raw])]) as string[];
    return entries.filter(entry => claimed.includes(entry.key));
  }

  /** 通知连接故障由独立循环记录，下载和识别照常推进。 */
  private schedule(): void {
    if (this.stopped) return;
    this.timer = setTimeout(async () => {
      try { await this.runOnce(); }
      catch { this.logger.warn('业务通知处理暂不可用'); }
      finally { this.schedule(); }
    }, intervalMs).unref();
  }
}
