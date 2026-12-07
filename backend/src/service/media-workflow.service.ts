import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { MediaCandidate, MediaTarget, MutationIntent, WorkflowTask } from '../model/workflow';
import { WorkflowRepository } from '../persistence/workflow.repository';
import { automaticCandidate, mediaSearchTitle } from '../util/media-recognition';
import { normalizedRemotePath, within } from '../util/download-series';
import { mappedLibraryFiles } from '../util/workflow-paths';
import { DownloadIntegrationsService } from './download-integrations.service';
import { JellyfinPreflightError, JellyfinService } from './jellyfin.service';
import { WorkflowSettingsService } from './workflow-settings.service';

type LibraryQuery = Parameters<JellyfinService['list']>[0];
const PAGE = 100;

function sameTarget(before: MediaTarget, now: MediaTarget): boolean {
  return before.id === now.id && before.type === now.type && before.path === now.path &&
    (!before.libraryId || before.libraryId === now.libraryId);
}

function sameMetadata(before: MediaTarget, now: MediaTarget): boolean {
  const current = new Map(Object.entries(now.providerIds).map(([key, value]) => [key.toLowerCase(), value]));
  const prior = Object.entries(before.providerIds);
  return before.title === now.title && before.year === now.year && current.size === prior.length &&
    prior.every(([key, value]) => current.get(key.toLowerCase()) === value);
}

@Injectable()
export class MediaWorkflowService {
  constructor(
    private readonly tasks: WorkflowRepository,
    private readonly jellyfin: JellyfinService,
    private readonly qbit: DownloadIntegrationsService,
    private readonly settings: WorkflowSettingsService,
  ) {}

  libraries() {
    return this.jellyfin.libraries();
  }

  async list(input: LibraryQuery, pending: boolean) {
    if (!pending) return this.jellyfin.list(input);
    return this.jellyfin.withConnection(async (instance) => {
      const confirmed = await this.tasks.confirmed(instance);
      if (!confirmed.size) return this.jellyfin.list(input);
      const items = [];
      let total = 0;
      for (let offset = 0; ; offset += PAGE) {
        const batch = await this.jellyfin.list({ ...input, start: offset, limit: PAGE });
        for (const item of batch.items) {
          if (confirmed.has(item.id)) continue;
          if (total >= input.start && items.length < input.limit) items.push(item);
          total++;
        }
        if (!batch.items.length || offset + batch.items.length >= batch.total) break;
      }
      return { items, total };
    });
  }

  poster(id: string) {
    return this.jellyfin.poster(id);
  }

  async search(id: string, title: string, year?: number): Promise<MediaCandidate[]> {
    return this.jellyfin.withConnection(async () => this.jellyfin.search(await this.requireItem(id), title, year));
  }

  async queueCorrection(id: string, title: string, year: number | undefined, candidateId: string) {
    return this.jellyfin.withConnection(async (instance) => {
      const item = await this.requireItem(id);
      const candidate = (await this.jellyfin.search(item, title, year)).find((value) => value.id === candidateId);
      if (!candidate || !Object.keys(candidate.providerIds).length) {
        throw new ConflictException('候选已变化或缺少有效的外部 ID，请重新搜索后确认');
      }
      return this.tasks.enqueue('library-correction', item.title, {
        mediaId: id, mediaInstance: instance, target: item, choice: candidate, searchTitle: title, searchYear: year,
      }, ['correction', instance, id, candidateId].join(':'));
    });
  }

  async queueRecognition(ids: string[], libraryId: string | undefined, mode: 'preview' | 'apply') {
    if (!ids.length && !libraryId) throw new ConflictException('请先选择媒体条目或一个媒体库');
    return this.jellyfin.withConnection(async (instance) => {
      if (ids.length === 1) {
        const item = await this.requireItem(ids[0]);
        if (libraryId && item.libraryId !== libraryId) throw new ConflictException('媒体不在所选库中');
        return this.tasks.enqueue('recognition', item.title, { mediaId: item.id, mediaInstance: instance, libraryId, mode },
          ['recognition', instance, item.id, mode].join(':'));
      }
      if (libraryId && !(await this.jellyfin.libraries()).some((library) => library.id === libraryId)) {
        throw new NotFoundException('媒体库不存在');
      }
      return this.tasks.enqueue('recognition', mode === 'preview' ? '媒体识别批量预览' : '批量媒体识别', {
        ids, libraryId, mediaInstance: instance, mode,
      });
    });
  }

  async queueCompleted(hash: string) {
    const settings = await this.settings.read();
    if (!settings.notificationCompleted) return;
    await this.qbit.withQbittorrentConnection(async (instance) => {
      if (settings.notificationCompletedInstance !== instance) return;
      await this.jellyfin.withConnection(async (mediaInstance) => {
        await this.tasks.enqueue('completed', '下载完成处理', { hash, instance, mediaInstance, mode: 'apply' },
          ['completed', instance, mediaInstance, hash].join(':'), true);
      });
    });
  }

  async reviewSearch(id: string, title: string, year?: number): Promise<void> {
    const task = await this.tasks.get(id);
    if (!task?.data.mediaId || task.state !== 'review' || task.data.intent) throw new ConflictException('该任务不在候选确认阶段');
    await this.jellyfin.withConnection(async (instance) => {
      if (task.data.mediaInstance !== instance) throw new ConflictException('Jellyfin 实例已变更');
      const item = await this.requireItem(task.data.mediaId as string);
      if (task.data.target && !sameTarget(task.data.target, item)) throw new ConflictException('媒体条目已变化');
      const candidates = await this.jellyfin.search(item, title, year);
      await this.tasks.change(id, (current) => {
        if (current.state !== 'review' || current.data.intent) throw new ConflictException('任务状态已变化');
        current.data.searchTitle = title;
        current.data.searchYear = year;
        current.data.target = item;
        current.candidates = candidates;
        current.message = candidates.length ? '请选择匹配的候选' : '没有找到可确认的候选，请调整名称或年份';
      });
    });
  }

  async confirm(id: string, candidateId: string, title?: string, year?: number): Promise<void> {
    const updated = await this.tasks.change(id, (task) => {
      if (task.state !== 'review' || task.data.intent || !task.data.mediaId) throw new ConflictException('任务不能确认');
      if ((title !== undefined && title !== task.data.searchTitle) ||
          (year !== undefined && year !== task.data.searchYear)) {
        throw new ConflictException('修改名称或年份后请先重新搜索');
      }
      const candidate = task.candidates.find((item) => item.id === candidateId);
      if (!candidate || !Object.keys(candidate.providerIds).length) throw new NotFoundException('可确认的候选不存在');
      task.data.choice = candidate;
      task.state = 'queued';
      task.availableAt = Date.now();
      task.stage = '已人工确认，等待保存';
    });
    if (!updated) throw new NotFoundException('任务不存在');
  }

  async execute(task: WorkflowTask): Promise<void> {
    await this.jellyfin.withConnection(async (instance) => {
      if (task.data.mediaInstance && task.data.mediaInstance !== instance) {
        return this.finish(task, 'failed', 'Jellyfin 实例已变更，保留原任务状态');
      }
      task.data.mediaInstance = instance;
      if (task.kind === 'completed') return this.completed(task, instance);
      if (!task.data.mediaId) return this.batch(task, instance);
      return this.processItem(task, instance);
    });
  }

  private async processItem(task: WorkflowTask, instance: string): Promise<void> {
    const item = await this.requireItem(task.data.mediaId as string);
    if (task.data.target && !sameTarget(task.data.target, item)) {
      return this.finish(task, 'failed', '媒体条目的路径或所属库已变化，未保存');
    }
    if (task.data.libraryId && task.data.libraryId !== item.libraryId) {
      return this.finish(task, 'failed', '媒体已离开所选媒体库，未保存');
    }
    if (task.data.intent?.type === 'media') return this.verify(task, task.data.intent, item, instance);
    if (task.data.choice && task.data.target && !sameMetadata(task.data.target, item)) {
      task.data.choice = undefined;
      task.data.target = item;
      return this.finish(task, 'review', '媒体元数据在确认后已变化，请重新核对候选');
    }

    task.data.target = item;
    if (!task.data.choice) {
      const rawTitle = mediaSearchTitle(item);
      task.stage = '提取名称与搜索候选';
      await this.save(task);
      const identity = await this.qbit.identify(rawTitle).catch(() => null);
      const title = identity?.work ?? rawTitle;
      const year = identity?.year ?? item.year;
      const candidates = await this.jellyfin.search(item, title, year);
      Object.assign(task.data, { searchTitle: title, searchYear: year });
      task.candidates = candidates;
      if (task.data.mode === 'preview') {
        return this.finish(task, 'completed', '已读取 ' + candidates.length + ' 个候选');
      }
      const candidate = identity ? automaticCandidate(candidates, title, year) : null;
      if (!candidate) return this.finish(task, 'review', '未找到可靠的唯一候选，请重新搜索或人工确认');
      task.data.choice = candidate;
    }

    const candidate = task.data.choice;
    const intent: Extract<MutationIntent, { type: 'media' }> = {
      type: 'media', instance, target: item, candidate, title: candidate.title, year: candidate.year ?? task.data.searchYear ?? item.year,
    };
    task.data.intent = intent;
    task.data.attempts = 0;
    task.stage = '保存 Jellyfin 元数据';
    await this.save(task);
    try {
      await this.jellyfin.apply(item, candidate, intent.title, intent.year);
    } catch (error) {
      if (error instanceof JellyfinPreflightError) {
        task.data.intent = undefined;
        return this.finish(task, 'failed', error.message);
      }
    }
    const current = await this.requireItem(item.id);
    await this.verify(task, intent, current, instance);
  }

  private async verify(task: WorkflowTask, intent: Extract<MutationIntent, { type: 'media' }>, item: MediaTarget, instance: string) {
    if (intent.instance !== instance || !sameTarget(intent.target, item)) {
      return this.finish(task, 'failed', '目标媒体已变化，未重发元数据写入');
    }
    const expected = Object.entries(intent.candidate.providerIds);
    const actual = new Map(Object.entries(item.providerIds).map(([key, value]) => [key.toLowerCase(), value]));
    const matches = item.title === intent.title && (intent.year === undefined || item.year === intent.year) &&
      expected.length > 0 && expected.every(([provider, id]) => actual.get(provider.toLowerCase()) === id);
    if (!matches) {
      const attempts = (task.data.attempts ?? 0) + 1;
      if (attempts >= 3) return this.finish(task, 'failed', '元数据暂未核验一致，重试时只回读核对');
      Object.assign(task.data, { attempts });
      Object.assign(task, { stage: '回读核对元数据', state: 'queued', availableAt: Date.now() + 3000 });
      await this.save(task);
      return;
    }

    if (task.kind === 'recognition') await this.tasks.confirmMedia(instance, item.id);
    const refresh = await this.jellyfin.refreshItem(item.id).then(() => true, () => false);
    task.data.intent = undefined;
    await this.finish(task, 'completed', refresh ? '名称、年份和外部 ID 已核对，已请求刷新条目'
      : '元数据已确认保存，Jellyfin 未接受后台刷新请求');
  }

  private async completed(task: WorkflowTask, instance: string): Promise<void> {
    const hash = task.data.hash;
    if (!hash) return this.finish(task, 'failed', '缺少种子 ID');
    if (!task.data.refreshed) {
      if (!task.data.libraries) {
        task.stage = '定位所属媒体库';
        const libraries = await this.jellyfin.libraries();
        const settings = await this.settings.read();
        const files = await this.qbit.withQbittorrentConnection(async (torrentInstance) => {
          if (task.data.instance !== torrentInstance) throw new ConflictException('qBittorrent 实例已变更');
          const torrent = await this.qbit.findTorrent({ hash });
          if (!torrent || torrent.progress < 1) throw new ConflictException('种子尚未完成或已移除');
          return mappedLibraryFiles(torrent.savePath, await this.qbit.files(hash), settings.pathMappings, libraries);
        });
        if (!files.length) return this.finish(task, 'failed', '无法将已完成视频定位到 Jellyfin 媒体库，请核对目录映射');
        task.data.completedFiles = files;
        task.data.libraries = [...new Set(files.map(({ libraryId }) => libraryId))];
        await this.save(task);
      }
      task.stage = '刷新对应媒体库';
      const libraries = task.data.libraries;
      for (let index = task.data.refreshIndex ?? 0; index < libraries.length; index++) {
        await this.jellyfin.refreshLibrary(libraries[index]);
        task.data.refreshIndex = index + 1;
        await this.save(task);
      }
      task.data.refreshed = true;
      task.state = 'queued';
      task.stage = '等待 Jellyfin 处理刷新';
      task.availableAt = Date.now() + (await this.settings.read()).refreshWaitSeconds * 1000;
      await this.save(task);
      return;
    }
    await this.batch(task, instance);
  }

  private async batch(task: WorkflowTask, instance: string): Promise<void> {
    const confirmed = await this.tasks.confirmed(instance);
    const mode = task.data.mode ?? 'apply';
    task.stage = '登记媒体识别子任务';
    const known = new Set(task.items.map((item) => item.target));
    const insert = async (id: string, title: string, libraryId?: string) => {
      if (known.has(id)) return;
      known.add(id);
      const key = ['batch', task.id, id].join(':');
      const child = await this.tasks.enqueue('recognition', title, { mediaId: id, libraryId, mediaInstance: instance, mode, parentId: task.id }, key, true);
      task.items.push({ id: child.id, target: id, title, state: child.state, message: '识别子任务' });
    };
    if (task.data.ids?.length) {
      for (const id of task.data.ids) {
        const item = await this.jellyfin.item(id);
        if (item && (!task.data.libraryId || task.data.libraryId === item.libraryId)) {
          await insert(id, item.title, task.data.libraryId);
        }
      }
    } else {
      const scopes = task.data.libraries ?? [task.data.libraryId];
      const best = new Map<string, { id: string; title: string; libraryId: string; path: string; conflict?: boolean }>();
      for (const libraryId of scopes) {
        if (!libraryId) continue;
        for (let start = 0; ; start += PAGE) {
          const page = await this.jellyfin.list({ libraryId, start, limit: PAGE, sort: 'newest' });
          for (const item of page.items) {
            if (task.kind !== 'completed') {
              if (!confirmed.has(item.id)) await insert(item.id, item.title, libraryId);
              continue;
            }
            const path = item.path && normalizedRemotePath(item.path);
            if (!path) continue;
            for (const match of task.data.completedFiles ?? []) {
              if (match.libraryId !== libraryId || (item.type === 'Movie' ? path !== match.path : !within(path, match.path))) continue;
              const previous = best.get(match.path);
              if (!previous || path.length > previous.path.length) {
                best.set(match.path, { id: item.id, title: item.title, libraryId, path });
              } else if (path.length === previous.path.length && item.id !== previous.id) {
                previous.conflict = true;
              }
            }
          }
          await this.save(task);
          if (!page.items.length || start + page.items.length >= page.total) break;
        }
      }
      if (task.kind === 'completed') {
        if (!best.size) {
          const attempts = (task.data.attempts ?? 0) + 1;
          if (attempts >= 3) return this.finish(task, 'failed', '刷新后仍未找到对应媒体，可稍后重试');
          task.data.attempts = attempts;
          Object.assign(task, { state: 'queued', stage: '等待新媒体可见', availableAt: Date.now() + 10_000 });
          return this.save(task);
        }
        for (const item of best.values()) {
          if (!item.conflict && !confirmed.has(item.id)) await insert(item.id, item.title, item.libraryId);
        }
      }
    }
    await this.finish(task, 'completed', '已登记 ' + task.items.length + ' 个识别子任务');
  }

  private async requireItem(id: string) {
    const item = await this.jellyfin.item(id);
    if (!item) throw new NotFoundException('Jellyfin 媒体条目不存在');
    return item;
  }

  private async finish(task: WorkflowTask, state: 'review' | 'failed' | 'completed', message: string): Promise<void> {
    Object.assign(task, { state, message, stage: state === 'review' ? '待人工确认' : state === 'completed' ? '已完成' : '任务失败' });
    await this.save(task);
  }

  private async save(task: WorkflowTask): Promise<void> {
    await this.tasks.change(task.id, (current) => Object.assign(current, task));
  }
}
