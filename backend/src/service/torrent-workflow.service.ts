import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { TaskItem, WorkflowTask } from '../model/workflow';
import { DownloadRulesRepository } from '../persistence/download-rules.repository';
import { WorkflowRepository } from '../persistence/workflow.repository';
import { planTorrentNames } from '../util/torrent-naming';
import { DownloadIntegrationsService, type DownloadTorrent } from './download-integrations.service';
import { WorkflowSettingsService } from './workflow-settings.service';

const finished = new Set(['completed', 'skipped', 'failed']);
const hashKey = (hash: string) => 'torrent:' + hash;
const ENGINE_TAG = /^zmw-rss-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function sameTorrent(target: { hash: string; addedAt: number; savePath: string; contentPath: string }, item: DownloadTorrent | null) {
  return item && target.hash === item.hash && target.addedAt === item.addedAt &&
    target.savePath === item.savePath && target.contentPath === item.contentPath;
}

@Injectable()
export class TorrentWorkflowService {
  constructor(
    private readonly tasks: WorkflowRepository,
    private readonly qbit: DownloadIntegrationsService,
    private readonly settings: WorkflowSettingsService,
    private readonly locks: DownloadRulesRepository,
  ) {}

  notifications() {
    return this.qbit.withQbittorrentConnection(async (instance) => {
      const [status, settings] = await Promise.all([this.qbit.notificationSettings(), this.settings.read()]);
      return {
        added: {
          enabled: settings.notificationAdded && settings.notificationAddedInstance === instance,
          remoteEnabled: status.added.enabled, configured: status.added.configured,
        },
        completed: {
          enabled: settings.notificationCompleted && settings.notificationCompletedInstance === instance,
          remoteEnabled: status.completed.enabled, configured: status.completed.configured,
        },
      };
    });
  }

  async setNotification(input: { event: 'added' | 'completed'; enabled: boolean; scriptPath?: string }) {
    const result = await this.locks.exclusive(input.event === 'added' ? 'notify-added' : 'notify-done', () =>
      this.qbit.withQbittorrentConnection(async (instance) => {
        const patch = input.event === 'added' ? { notificationAdded: input.enabled, notificationAddedInstance: instance }
          : { notificationCompleted: input.enabled, notificationCompletedInstance: instance };
        if (!input.enabled) await this.settings.update(patch);
        await this.qbit.setNotification(input);
        if (input.enabled) await this.settings.update(patch);
        return this.notifications();
      }));
    if (!result) throw new ConflictException('通知正在保存，请稍后重试');
    return result;
  }

  async namingPreview(hash: string) {
    return this.qbit.withQbittorrentConnection(async () => {
      await this.requireNamingTorrent(hash);
      return planTorrentNames(await this.qbit.files(hash));
    });
  }

  async queueNaming(hash: string, fromEvent = false) {
    return this.qbit.withQbittorrentConnection(async (instance) => {
      if (fromEvent) {
        const { namingCategories } = await this.settings.read();
        const found = await this.qbit.findTorrent({ hash });
        if (!namingCategories.length || (found && (!namingCategories.includes(found.category) ||
            found.tags.some((tag) => ENGINE_TAG.test(tag))))) {
          throw new ConflictException('该种子不在已配置的剧集分类');
        }
        return this.tasks.enqueue('naming', found?.name ?? '新种子命名检查', { hash, instance, fromEvent },
          'naming:' + instance + ':' + hash);
      }
      const torrent = await this.requireNamingTorrent(hash);
      return this.tasks.enqueue('naming', torrent.name, { hash, instance, fromEvent },
        'naming:' + instance + ':' + hash);
    });
  }

  async queueCleanup(preview: boolean, previewId?: string) {
    const settings = await this.settings.read();
    if (preview) {
      return this.tasks.enqueue('cleanup-preview', '预览文件丢失种子', { deleteFiles: settings.cleanupDeleteFiles });
    }
    const snapshot = previewId ? await this.tasks.get(previewId) : undefined;
    if (!snapshot || snapshot.kind !== 'cleanup-preview' || snapshot.state !== 'completed' ||
        !snapshot.data.instance || !snapshot.result.candidates) {
      throw new ConflictException('请先成功预览清理范围');
    }
    if (settings.cleanupDeleteFiles !== snapshot.data.deleteFiles) {
      throw new ConflictException('文件删除设置已变化，请重新预览');
    }
    return this.tasks.enqueue('cleanup', '清理文件丢失种子', {
      previewId, instance: snapshot.data.instance, deleteFiles: snapshot.data.deleteFiles,
    }, 'cleanup:' + snapshot.id, true);
  }

  async execute(task: WorkflowTask): Promise<void> {
    await this.qbit.withQbittorrentConnection(async (instance) => {
      if (task.data.instance && task.data.instance !== instance) {
        await this.finish(task, 'failed', 'qBittorrent 地址已改变，任务需在原实例核对');
        return;
      }
      if (task.kind === 'naming') return this.rename(task, instance);
      if (task.kind === 'cleanup-preview') return this.previewCleanup(task, instance);
      await this.removeMissing(task, instance);
    });
  }

  private async requireNamingTorrent(hash: string) {
    const torrent = await this.qbit.findTorrent({ hash });
    if (!torrent) throw new NotFoundException('种子不存在');
    const { namingCategories } = await this.settings.read();
    if (!namingCategories.includes(torrent.category)) throw new ConflictException('该种子不在已启用命名检查的剧集分类');
    return { ...torrent, name: torrent.name ?? '种子命名检查' };
  }

  private async rename(task: WorkflowTask, instance: string): Promise<void> {
    const hash = task.data.hash;
    if (!hash) return this.finish(task, 'failed', '缺少种子 ID');
    try {
      const torrent = await this.requireNamingTorrent(hash);
      if (task.data.fromEvent && torrent.tags.some((tag) => ENGINE_TAG.test(tag))) {
        return this.finish(task, 'completed', '下载规则引擎管理的种子保留原文件名');
      }
    } catch (error) {
      if (!task.data.fromEvent || !(error instanceof NotFoundException) || (task.data.attempts ?? 0) >= 4) throw error;
      await this.waitForMetadata(task);
      return;
    }

    const files = await this.qbit.files(hash);
    if (!files.length && task.data.fromEvent && (task.data.attempts ?? 0) < 4) {
      await this.waitForMetadata(task);
      return;
    }
    if (!files.length) return this.finish(task, 'failed', '种子文件清单尚未可用');

    if (!task.result.changes) {
      const planned = planTorrentNames(files);
      task.data.instance = instance;
      task.result = planned;
      task.stage = '已生成重命名清单';
      await this.save(task);
    }
    const changes = task.result.changes ?? [];
    const pending = task.data.intent;
    if (pending?.type === 'rename') {
      const verified = files.some((file) => file.index === pending.index && file.name === pending.to);
      if (!verified && await this.waitForVerification(task)) return;
      if (!verified) return this.finish(task, 'failed', '之前的重命名结果无法确认，重试时只回读核对');
      await this.outcome(task, {
        id: String(pending.index), title: pending.from, source: pending.from, target: pending.to,
        state: 'completed', message: '已回读确认名称',
      });
    }

    for (const change of changes) {
      const id = String(change.index);
      if (task.items.some((item) => item.id === id && finished.has(item.state))) continue;
      await this.requireNamingTorrent(hash);
      const latest = await this.qbit.files(hash);
      const input = { id, title: change.from, source: change.from, target: change.to };
      if (latest.some((file) => file.index === change.index && file.name === change.to)) {
        await this.outcome(task, { ...input, state: 'completed', message: '名称已符合规则' });
        continue;
      }
      if (!latest.some((file) => file.index === change.index && file.name === change.from && file.priority > 0) ||
          latest.some((file) => file.index !== change.index && file.name.toLowerCase() === change.to.toLowerCase())) {
        await this.outcome(task, { ...input, state: 'skipped', message: '原名称已变更或目标名称冲突' });
        continue;
      }

      task.stage = '重命名并回读核对';
      task.data.intent = { type: 'rename', instance, ...change };
      task.data.verificationChecks = 0;
      await this.save(task);
      await this.qbit.renameFile(hash, change.from, change.to).catch(() => undefined);
      const verified = (await this.qbit.files(hash)).some((file) => file.index === change.index && file.name === change.to);
      if (!verified && await this.waitForVerification(task)) return;
      if (!verified) return this.finish(task, 'failed', '重命名结果未确认，重试时只回读核对');
      await this.outcome(task, { ...input, state: 'completed', message: '已回读确认名称' });
    }
    const errors = task.items.filter((item) => item.state === 'failed').length;
    await this.finish(task, errors ? 'failed' : 'completed',
      changes.length ? '已核对 ' + changes.length + ' 个候选文件' : '没有需要重命名的文件');
  }

  private async waitForMetadata(task: WorkflowTask): Promise<void> {
    task.data.attempts = (task.data.attempts ?? 0) + 1;
    task.stage = '等待种子文件清单';
    task.state = 'queued';
    task.availableAt = Date.now() + 10_000;
    await this.save(task);
  }

  private async waitForVerification(task: WorkflowTask): Promise<boolean> {
    const checks = (task.data.verificationChecks ?? 0) + 1;
    task.data.verificationChecks = checks;
    if (checks >= 3) return false;
    task.stage = '等待回读确认';
    task.state = 'queued';
    task.availableAt = Date.now() + 3000;
    await this.save(task);
    return true;
  }

  private async previewCleanup(task: WorkflowTask, instance: string): Promise<void> {
    const snapshot = await this.qbit.listTorrents({ start: 0, limit: 10000, state: 'missingFiles' });
    if (snapshot.total !== snapshot.items.length) return this.finish(task, 'failed', '候选过多，无法固定完整范围');
    task.data.instance = instance;
    task.data.cleanupTargets = snapshot.items.map(({ hash, name, addedAt, savePath, contentPath }) =>
      ({ hash, name, addedAt, savePath, contentPath }));
    task.result = { candidates: snapshot.items.map(({ hash, name }) => ({ hash, name })) };
    await this.finish(task, 'completed', '已固定 ' + snapshot.total + ' 个文件丢失种子');
  }

  private async removeMissing(task: WorkflowTask, instance: string): Promise<void> {
    const preview = task.data.previewId ? await this.tasks.get(task.data.previewId) : undefined;
    if (preview?.kind !== 'cleanup-preview' || preview.state !== 'completed' || preview.data.instance !== instance ||
        !preview.data.cleanupTargets || task.data.deleteFiles !== preview.data.deleteFiles) {
      return this.finish(task, 'failed', '清理预览已失效');
    }

    const pending = task.data.intent;
    if (pending?.type === 'remove') {
      const left = await this.qbit.findTorrent({ hash: pending.hash });
      const original = preview.data.cleanupTargets.find(({ hash }) => hash === pending.hash);
      const unchanged = original && sameTorrent(original, left);
      if (unchanged && await this.waitForVerification(task)) return;
      if (unchanged) return this.finish(task, 'failed', '之前的删除结果待核对，重试时只回读');
      await this.outcome(task, {
        id: hashKey(pending.hash),
        title: original?.name ?? pending.hash,
        state: left ? 'skipped' : 'completed',
        message: left ? '种子记录已变化，保留当前记录' : '已确认种子不在 qBittorrent 列表中',
      });
    }
    for (const item of preview.data.cleanupTargets) {
      const id = hashKey(item.hash);
      if (task.items.some((result) => result.id === id && finished.has(result.state))) continue;
      const torrent = await this.qbit.findTorrent({ hash: item.hash });
      if (torrent?.state !== 'missingFiles' || !sameTorrent(item, torrent)) {
        await this.outcome(task, { id, title: item.name, state: 'skipped', message: '种子已移除或状态已改变' });
        continue;
      }

      task.data.intent = { type: 'remove', instance, hash: item.hash, deleteFiles: task.data.deleteFiles === true };
      task.data.verificationChecks = 0;
      task.stage = '逐个核对并清理种子';
      await this.save(task);
      const latest = await this.qbit.findTorrent({ hash: item.hash });
      if (latest?.state !== 'missingFiles' || !sameTorrent(item, latest)) {
        await this.outcome(task, { id, title: item.name, state: 'skipped', message: '删除前状态发生变化' });
        continue;
      }
      await this.qbit.removeTorrent(item.hash, task.data.intent.deleteFiles).catch(() => undefined);
      const left = await this.qbit.findTorrent({ hash: item.hash });
      const unchanged = sameTorrent(item, left);
      if (unchanged && await this.waitForVerification(task)) return;
      if (unchanged) return this.finish(task, 'failed', '未确认任务移除，重试时只回读');
      await this.outcome(task, { id, title: item.name, state: left ? 'skipped' : 'completed',
        message: left ? '种子记录已变化，保留当前记录' : '已确认种子任务移除' });
    }
    task.result = {
      deleted: task.items.filter((item) => item.state === 'completed').length,
      skipped: task.items.filter((item) => item.state === 'skipped').length,
      failed: task.items.filter((item) => item.state === 'failed').length,
    };
    await this.finish(task, task.result.failed ? 'failed' : 'completed',
      task.data.deleteFiles ? '已回读种子任务，文件由 qBittorrent 处理' : '本次仅清理种子任务');
  }

  private async outcome(task: WorkflowTask, item: TaskItem): Promise<void> {
    task.items = [...task.items.filter(({ id }) => id !== item.id), item];
    task.data.intent = undefined;
    task.data.verificationChecks = undefined;
    await this.save(task);
  }

  private async finish(task: WorkflowTask, state: 'failed' | 'completed', message: string): Promise<void> {
    Object.assign(task, { state, stage: state === 'completed' ? '已结束' : '任务失败', message });
    await this.save(task);
  }

  private async save(task: WorkflowTask): Promise<void> {
    await this.tasks.change(task.id, (current) => Object.assign(current, task));
  }
}
