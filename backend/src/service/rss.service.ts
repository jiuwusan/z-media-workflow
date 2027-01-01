import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { In } from 'typeorm';
import type { EntityManager } from 'typeorm';
import { RssArticleEntity } from '../model/rss-article.entity';
import { RssDownloadRule } from '../model/rss-download-rule.entity';
import { RssFeed } from '../model/rss-feed.entity';
import {
  defaultRssMaxArticles,
  maxRssMaxArticles,
  minRssMaxArticles,
  rssSyncCooldownMs,
} from '../model/rss.model';
import type {
  CreateRssFeedInput,
  RssArticle,
  RssItem,
  RssSyncItemResult,
  RssSyncSummary,
  UpdateRssFeedInput,
} from '../model/rss.model';
import { normalizeIndexedRssKey, parseRssFeedXml, redactFeedUrl, RssXmlParseError, sanitizeExtractedFeedName } from '../util/rss-xml';
import type { ParsedRssXmlArticle, ParsedRssXmlFeed } from '../util/rss-xml';
import { DatabaseService } from './database.service';

const maxFeedXmlBytes = 8 * 1024 * 1024;
const defaultFetchTimeoutMs = 15_000;
const maxRedirects = 3;
const syncConcurrency = 2;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const rssUserAgent = 'Z-Media-Workflow-RSS/2.0';

/** 校验订阅源 UUID 格式。 */
export function parseRssFeedId(raw: unknown): string {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!uuidPattern.test(value)) {
    throw new BadRequestException('订阅标识无效');
  }
  return value;
}

/** 校验订阅源 URL：必须为有效 HTTP/HTTPS 地址且不含空白或反斜杠。 */
export function parseRssFeedUrl(raw: unknown): string {
  const url = typeof raw === 'string' ? raw.trim() : '';
  if (!url || url.length > 2048 || !/^https?:\/\//iu.test(url) || /[\u0000-\u0020\u007f\\]/u.test(url) || !URL.canParse(url)) {
    throw new BadRequestException('请填写有效的 HTTP 或 HTTPS 订阅地址');
  }
  return url;
}

/** 校验管理员填写的订阅名称：长度 1-128，禁止控制字符及英文逗号（兼容 qBittorrent 标签分隔符）。 */
export function parseRssFeedName(raw: unknown): string {
  if (typeof raw !== 'string') throw new BadRequestException('请填写有效的订阅名称');
  if (/[\u0000-\u001f\u007f]/u.test(raw)) throw new BadRequestException('订阅名称包含无效字符');
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) {
    throw new BadRequestException('订阅名称长度须为 1 至 128 字符');
  }
  if (trimmed.includes(',')) {
    throw new BadRequestException('订阅名称不能包含英文逗号 ,');
  }
  return trimmed;
}

/** 校验单源保留篇数上限（10-1000 整数）。 */
export function parseRssMaxArticles(raw: unknown, fallback = defaultRssMaxArticles): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < minRssMaxArticles || raw > maxRssMaxArticles) {
    throw new BadRequestException(`单源保留篇数须为 ${minRssMaxArticles} 至 ${maxRssMaxArticles} 的整数`);
  }
  return raw;
}

/** 读取有体积上限的 XML 响应文本，防止超大流耗尽进程内存。 */
async function readBoundedText(response: Response): Promise<string> {
  const contentLength = Number(response.headers.get('content-length') ?? '0');
  if (Number.isFinite(contentLength) && contentLength > maxFeedXmlBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new ServiceUnavailableException('订阅源响应体积超出 8 MB 上限');
  }
  const reader = response.body?.getReader();
  if (!reader) throw new ServiceUnavailableException('订阅源响应内容为空');
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxFeedXmlBytes) {
        await reader.cancel();
        throw new ServiceUnavailableException('订阅源响应体积超出 8 MB 上限');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, length).toString('utf8');
}

/** 按发布时间倒序排列本地缓存文章，缺失有效发布时间的文章排在末尾。 */
function sortCachedArticles(rows: RssArticleEntity[]): RssArticleEntity[] {
  return [...rows].sort((a, b) => {
    const aHasPub = a.publishedAt instanceof Date && Number.isFinite(a.publishedAt.getTime());
    const bHasPub = b.publishedAt instanceof Date && Number.isFinite(b.publishedAt.getTime());
    if (aHasPub !== bHasPub) return aHasPub ? -1 : 1;
    if (aHasPub && bHasPub) {
      const diff = b.publishedAt!.getTime() - a.publishedAt!.getTime();
      if (diff !== 0) return diff;
    }
    const createdDiff = (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0);
    if (createdDiff !== 0) return createdDiff;
    return b.id.localeCompare(a.id);
  });
}

/** 将数据库缓存文章实体映射为对外一致的 RssArticle 结构。 */
function toArticleView(row: RssArticleEntity): RssArticle {
  const dateText = row.rawDate ?? (row.publishedAt ? row.publishedAt.toISOString() : '');
  return {
    id: row.articleGuid,
    title: row.title,
    ...(dateText ? { date: dateText } : {}),
    ...(row.link ? { link: row.link } : {}),
    ...(row.author ? { author: row.author } : {}),
    ...(row.category ? { category: row.category } : {}),
    ...(row.comments ? { comments: row.comments } : {}),
    ...(row.description ? { description: row.description } : {}),
    ...(row.torrentUrl ? { torrentURL: row.torrentUrl } : {}),
    ...(row.isRead ? { isRead: true } : {}),
  };
}

@Injectable()
export class RssService {
  private readonly logger = new Logger(RssService.name);
  // 进程内单飞合并表：同一订阅源并发触发同步时复用同一次上游请求，避免并发刷站。
  private readonly inflightSyncs = new Map<string, Promise<RssSyncItemResult>>();
  private fetchTimeoutMs = defaultFetchTimeoutMs;
  private cooldownMs = rssSyncCooldownMs;

  constructor(private readonly database: DatabaseService) {}

  /** 仅供测试按需覆盖上游请求超时与冷却窗口。 */
  configureRuntimeLimits(options: { fetchTimeoutMs?: number; cooldownMs?: number }): void {
    if (typeof options.fetchTimeoutMs === 'number' && options.fetchTimeoutMs > 0) {
      this.fetchTimeoutMs = options.fetchTimeoutMs;
    }
    if (typeof options.cooldownMs === 'number' && options.cooldownMs >= 0) {
      this.cooldownMs = options.cooldownMs;
    }
  }

  /** 纯本地只读查询全部订阅源及缓存文章列表，绝不发起任何上游 HTTP 请求。 */
  async readSnapshot(): Promise<{ items: RssItem[] }> {
    const [feedRepo, articleRepo] = await Promise.all([
      this.database.getRepository(RssFeed),
      this.database.getRepository(RssArticleEntity),
    ]);
    const feeds = await feedRepo.find({
      order: { createdAt: 'ASC', id: 'ASC' },
    });
    if (!feeds.length) return { items: [] };

    const allArticles = await articleRepo.find({
      where: { feedId: In(feeds.map(feed => feed.id)) },
    });
    const articlesByFeed = new Map<string, RssArticleEntity[]>();
    for (const article of allArticles) {
      const bucket = articlesByFeed.get(article.feedId) ?? [];
      bucket.push(article);
      articlesByFeed.set(article.feedId, bucket);
    }

    return {
      items: feeds.map(feed => this.toFeedItem(feed, sortCachedArticles(articlesByFeed.get(feed.id) ?? []))),
    };
  }

  /** 仅查询本地订阅源摘要列表（不含文章大字段），供规则配置快速加载。 */
  async listFeeds(): Promise<Array<{ id: string; uid: string; name: string; enabled: boolean; maxArticles: number; lastSyncedAt: Date | null }>> {
    const feedRepo = await this.database.getRepository(RssFeed);
    const feeds = await feedRepo.find({
      select: { id: true, name: true, enabled: true, maxArticles: true, lastSyncedAt: true, createdAt: true },
      order: { createdAt: 'ASC', id: 'ASC' },
    });
    return feeds.map(feed => ({
      id: feed.id,
      uid: feed.id,
      name: feed.name,
      enabled: Boolean(feed.enabled),
      maxArticles: feed.maxArticles,
      lastSyncedAt: feed.lastSyncedAt ?? null,
    }));
  }

  /** 按订阅名称与规范化种子键纯本地查询当前已缓存的最新种子链接、文章标识与订阅同步时间（不发任何网络请求）。 */
  async lookupCachedTorrentUrl(rssName: string | null | undefined, canonicalUrl: string): Promise<{
    feedFound: boolean;
    feedId: string | null;
    articleGuid: string | null;
    articleTitle: string | null;
    lastSyncedAt: Date | null;
    torrentUrl: string | null;
  }> {
    const name = rssName?.trim();
    if (!name || !canonicalUrl) {
      return { feedFound: false, feedId: null, articleGuid: null, articleTitle: null, lastSyncedAt: null, torrentUrl: null };
    }
    const [feedRepo, articleRepo] = await Promise.all([
      this.database.getRepository(RssFeed),
      this.database.getRepository(RssArticleEntity),
    ]);
    const feed = await feedRepo.findOneBy({ name });
    if (!feed) {
      return { feedFound: false, feedId: null, articleGuid: null, articleTitle: null, lastSyncedAt: null, torrentUrl: null };
    }
    const key = normalizeIndexedRssKey(canonicalUrl);
    const article = await articleRepo.findOne({
      where: { feedId: feed.id, canonicalTorrentUrl: key },
      order: { fetchedAt: 'DESC', createdAt: 'DESC' },
    });
    return {
      feedFound: true,
      feedId: feed.id,
      articleGuid: article?.articleGuid ?? null,
      articleTitle: article?.title ?? null,
      lastSyncedAt: feed.lastSyncedAt ?? null,
      torrentUrl: article?.torrentUrl ?? null,
    };
  }

  /** 新增订阅源：先预检冲突并拉取校验一次上游 RSS/Atom XML，自动补全留空名称后将订阅与首批文章一并入库。 */
  async addFeed(input: CreateRssFeedInput) {
    const url = parseRssFeedUrl(input.url);
    const explicitName = input.name !== undefined && input.name !== ''
      ? parseRssFeedName(input.name)
      : undefined;
    const maxArticles = parseRssMaxArticles(input.maxArticles, defaultRssMaxArticles);
    const enabled = input.enabled ?? true;
    if (typeof enabled !== 'boolean') throw new BadRequestException('订阅启用开关格式无效');

    const feedRepo = await this.database.getRepository(RssFeed);
    const existingFeeds = await feedRepo.find({ select: { id: true, name: true, url: true } });
    if (existingFeeds.some(item => item.url.trim() === url)) {
      throw new ConflictException('订阅地址或名称已存在');
    }
    if (explicitName && existingFeeds.some(item => item.name.toLowerCase() === explicitName.toLowerCase())) {
      throw new ConflictException('订阅地址或名称已存在');
    }

    const parsed = await this.fetchAndParseXml(url);
    const resolvedName = explicitName ?? sanitizeExtractedFeedName(parsed.siteTitle, url);
    parseRssFeedName(resolvedName);
    if (existingFeeds.some(item => item.name.toLowerCase() === resolvedName.toLowerCase())) {
      throw new ConflictException('订阅地址或名称已存在');
    }

    const now = new Date();
    try {
      return await this.database.transaction(async manager => {
        const txFeeds = manager.getRepository(RssFeed);
        const allCurrent = await txFeeds.find({ select: { id: true, name: true, url: true } });
        if (allCurrent.some(item => item.url.trim() === url || item.name.toLowerCase() === resolvedName.toLowerCase())) {
          throw new ConflictException('订阅地址或名称已存在');
        }
        const savedFeed = await txFeeds.save(txFeeds.create({
          name: resolvedName,
          url,
          siteTitle: parsed.siteTitle,
          enabled,
          maxArticles,
          lastBuildDate: parsed.lastBuildDate,
          lastSyncedAt: now,
          lastAttemptAt: now,
          lastError: null,
        }));
        const articleCount = await this.upsertAndTrimArticles(manager, savedFeed.id, parsed.articles, maxArticles, now);
        return {
          id: savedFeed.id,
          uid: savedFeed.id,
          name: savedFeed.name,
          url: savedFeed.url,
          title: savedFeed.siteTitle,
          enabled: Boolean(savedFeed.enabled),
          maxArticles: savedFeed.maxArticles,
          lastSyncedAt: now.toISOString(),
          articleCount,
        };
      });
    } catch (error) {
      if (this.isUniqueConstraintError(error)) {
        throw new ConflictException('订阅地址或名称已存在');
      }
      throw error;
    }
  }

  /** 编辑订阅源：支持修改名称（同步刷新关联下载规则显示名）、地址（即时拉取校验）、保留篇数上限（调小时即时裁剪）与启停状态。 */
  async updateFeed(rawId: string, input: UpdateRssFeedInput) {
    const id = parseRssFeedId(rawId);
    const hasName = input.name !== undefined;
    const hasUrl = input.url !== undefined;
    const hasMaxArticles = input.maxArticles !== undefined;
    const hasEnabled = input.enabled !== undefined;
    if (!hasName && !hasUrl && !hasMaxArticles && !hasEnabled) {
      throw new BadRequestException('请提供需要修改的订阅字段');
    }
    if (hasEnabled && typeof input.enabled !== 'boolean') {
      throw new BadRequestException('订阅启用开关格式无效');
    }

    const feedRepo = await this.database.getRepository(RssFeed);
    const current = await feedRepo.findOneBy({ id });
    if (!current) throw new NotFoundException('RSS 订阅不存在');

    const nextName = hasName ? parseRssFeedName(input.name) : current.name;
    const nextUrl = hasUrl ? parseRssFeedUrl(input.url) : current.url;
    const nextMaxArticles = hasMaxArticles ? parseRssMaxArticles(input.maxArticles, current.maxArticles) : current.maxArticles;
    const nextEnabled = hasEnabled ? Boolean(input.enabled) : Boolean(current.enabled);

    const others = (await feedRepo.find({ select: { id: true, name: true, url: true } }))
      .filter(item => item.id !== id);
    if (others.some(item => item.url.trim() === nextUrl || item.name.toLowerCase() === nextName.toLowerCase())) {
      throw new ConflictException('订阅地址或名称已存在');
    }

    const urlChanged = nextUrl !== current.url;
    const parsed = urlChanged ? await this.fetchAndParseXml(nextUrl) : null;
    const now = new Date();

    try {
      return await this.database.transaction(async manager => {
        const txFeeds = manager.getRepository(RssFeed);
        const locked = await txFeeds.findOneBy({ id });
        if (!locked) throw new NotFoundException('RSS 订阅不存在');

        const txOthers = (await txFeeds.find({ select: { id: true, name: true, url: true } }))
          .filter(item => item.id !== id);
        if (txOthers.some(item => item.url.trim() === nextUrl || item.name.toLowerCase() === nextName.toLowerCase())) {
          throw new ConflictException('订阅地址或名称已存在');
        }

        const oldName = locked.name;
        const patch: Partial<RssFeed> = {
          name: nextName,
          url: nextUrl,
          maxArticles: nextMaxArticles,
          enabled: nextEnabled,
          ...(parsed ? {
            siteTitle: parsed.siteTitle,
            lastBuildDate: parsed.lastBuildDate,
            lastSyncedAt: now,
            lastAttemptAt: now,
            lastError: null,
          } : {}),
        };
        await txFeeds.update({ id }, patch);

        let articleCount: number;
        if (parsed) {
          articleCount = await this.upsertAndTrimArticles(manager, id, parsed.articles, nextMaxArticles, now);
        } else if (nextMaxArticles < locked.maxArticles) {
          articleCount = await this.trimFeedArticles(manager, id, nextMaxArticles);
        } else {
          articleCount = await manager.getRepository(RssArticleEntity).countBy({ feedId: id });
        }

        if (nextName !== oldName) {
          await this.syncRuleFeedDisplayNames(manager, id, oldName, nextName);
        }

        const finalSyncedAt = parsed ? now : locked.lastSyncedAt;
        return {
          id,
          uid: id,
          name: nextName,
          url: nextUrl,
          title: parsed ? parsed.siteTitle : locked.siteTitle,
          enabled: nextEnabled,
          maxArticles: nextMaxArticles,
          lastSyncedAt: finalSyncedAt ? finalSyncedAt.toISOString() : null,
          articleCount,
        };
      });
    } catch (error) {
      if (this.isUniqueConstraintError(error)) {
        throw new ConflictException('订阅地址或名称已存在');
      }
      throw error;
    }
  }

  /** 删除订阅源：若已被任何下载规则引用则拒绝删除并提示规则名称，未引用时级联清理缓存文章。 */
  async removeFeed(rawId: string): Promise<void> {
    const id = parseRssFeedId(rawId);
    await this.database.transaction(async manager => {
      const txFeeds = manager.getRepository(RssFeed);
      const feed = await txFeeds.findOneBy({ id });
      if (!feed) throw new NotFoundException('RSS 订阅不存在');

      const rules = await manager.getRepository(RssDownloadRule).find({
        select: { id: true, name: true, feeds: true },
        order: { sortOrder: 'ASC', createdAt: 'ASC' },
      });
      const referencingRules = rules
        .filter(rule => Array.isArray(rule.feeds) && rule.feeds.some(ref => ref.uid === feed.id || ref.name === feed.name))
        .map(rule => rule.name);
      if (referencingRules.length > 0) {
        throw new ConflictException(
          `该订阅源已被下载规则「${referencingRules.join('」「')}」绑定，请先在规则中移除后再删除`,
        );
      }

      await manager.getRepository(RssArticleEntity).delete({ feedId: id });
      await txFeeds.delete({ id });
    });
  }

  /** 显式同步单源或全部已启用订阅源（内置单源 60 秒冷却与单飞锁保护）。 */
  async sync(options?: { feedId?: string; force?: boolean }): Promise<RssSyncSummary> {
    const feedRepo = await this.database.getRepository(RssFeed);
    let targets: RssFeed[];
    if (options?.feedId !== undefined) {
      const id = parseRssFeedId(options.feedId);
      const feed = await feedRepo.findOneBy({ id });
      if (!feed) throw new NotFoundException('RSS 订阅不存在');
      targets = [feed];
    } else {
      targets = await feedRepo.find({
        where: { enabled: true },
        order: { createdAt: 'ASC', id: 'ASC' },
      });
    }

    if (!targets.length) {
      return { total: 0, synced: 0, skippedCooldown: 0, failed: 0, items: [] };
    }

    const items: RssSyncItemResult[] = [];
    for (let offset = 0; offset < targets.length; offset += syncConcurrency) {
      const batch = targets.slice(offset, offset + syncConcurrency);
      const batchResults = await Promise.all(
        batch.map(feed => this.syncSingleFeed(feed.id, Boolean(options?.force))),
      );
      items.push(...batchResults);
    }

    return {
      total: items.length,
      synced: items.filter(item => item.status === 'synced').length,
      skippedCooldown: items.filter(item => item.status === 'skipped_cooldown').length,
      failed: items.filter(item => item.status === 'failed').length,
      items,
    };
  }

  /** 标记本地单篇文章或指定订阅源的全部缓存文章为已读。 */
  async markAsRead(input: { feedId?: string; name?: string; articleId?: string }): Promise<void> {
    const feedRepo = await this.database.getRepository(RssFeed);
    let feed: RssFeed | null = null;
    if (input.feedId !== undefined) {
      feed = await feedRepo.findOneBy({ id: parseRssFeedId(input.feedId) });
    } else if (input.name !== undefined) {
      feed = await feedRepo.findOneBy({ name: parseRssFeedName(input.name) });
    } else {
      throw new BadRequestException('请指定订阅源标识');
    }
    if (!feed) throw new NotFoundException('RSS 订阅不存在');

    const articleRepo = await this.database.getRepository(RssArticleEntity);
    if (input.articleId !== undefined) {
      const guid = normalizeIndexedRssKey(input.articleId);
      const existing = await articleRepo.findOneBy({ feedId: feed.id, articleGuid: guid });
      if (!existing) throw new NotFoundException('RSS 文章不存在');
      if (!existing.isRead) {
        await articleRepo.update({ id: existing.id }, { isRead: true });
      }
      return;
    }
    await articleRepo.update({ feedId: feed.id, isRead: false }, { isRead: true });
  }

  /** 单源同步单飞包装，合并同一进程内并发触发的相同订阅源拉取。 */
  private syncSingleFeed(feedId: string, force: boolean): Promise<RssSyncItemResult> {
    const existing = this.inflightSyncs.get(feedId);
    if (existing) return existing;
    const task = this.executeSingleFeedSync(feedId, force).finally(() => {
      this.inflightSyncs.delete(feedId);
    });
    this.inflightSyncs.set(feedId, task);
    return task;
  }

  /** 执行单源冷却判断、上游 XML 拉取、原地覆盖更新与滚动上限裁剪。 */
  private async executeSingleFeedSync(feedId: string, force: boolean): Promise<RssSyncItemResult> {
    const [feedRepo, articleRepo] = await Promise.all([
      this.database.getRepository(RssFeed),
      this.database.getRepository(RssArticleEntity),
    ]);
    const feed = await feedRepo.findOneBy({ id: feedId });
    if (!feed) throw new NotFoundException('RSS 订阅不存在');

    const nowMs = Date.now();
    if (!force && feed.lastSyncedAt && nowMs - feed.lastSyncedAt.getTime() < this.cooldownMs) {
      const count = await articleRepo.countBy({ feedId: feed.id });
      return {
        feedId: feed.id,
        name: feed.name,
        status: 'skipped_cooldown',
        articleCount: count,
        lastSyncedAt: feed.lastSyncedAt.toISOString(),
        message: '已在 60 秒内同步，已跳过重复拉取',
      };
    }

    const attemptAt = new Date();
    try {
      const parsed = await this.fetchAndParseXml(feed.url);
      const syncedAt = new Date();
      const articleCount = await this.database.transaction(async manager => {
        const txFeeds = manager.getRepository(RssFeed);
        const latestFeed = await txFeeds.findOneBy({ id: feed.id });
        if (!latestFeed) return 0;
        await txFeeds.update({ id: feed.id }, {
          siteTitle: parsed.siteTitle ?? latestFeed.siteTitle,
          lastBuildDate: parsed.lastBuildDate ?? latestFeed.lastBuildDate,
          lastSyncedAt: syncedAt,
          lastAttemptAt: attemptAt,
          lastError: null,
        });
        return this.upsertAndTrimArticles(manager, feed.id, parsed.articles, latestFeed.maxArticles, syncedAt);
      });
      return {
        feedId: feed.id,
        name: feed.name,
        status: 'synced',
        articleCount,
        lastSyncedAt: syncedAt.toISOString(),
        message: null,
      };
    } catch (error) {
      const reason = (error instanceof Error ? error.message : '拉取订阅源失败').slice(0, 255);
      this.logger.warn(`RSS 订阅「${feed.name}」（${redactFeedUrl(feed.url)}）同步失败：${reason}`);
      await feedRepo.update({ id: feed.id }, {
        lastAttemptAt: attemptAt,
        lastError: reason,
      }).catch(() => undefined);
      const count = await articleRepo.countBy({ feedId: feed.id }).catch(() => 0);
      return {
        feedId: feed.id,
        name: feed.name,
        status: 'failed',
        articleCount: count,
        lastSyncedAt: feed.lastSyncedAt ? feed.lastSyncedAt.toISOString() : null,
        message: reason,
      };
    }
  }

  /** 请求上游订阅链接并解析 RSS 2.0 / Atom XML，严格限制重定向次数、响应体积并脱敏错误消息。 */
  private async fetchAndParseXml(targetUrl: string): Promise<ParsedRssXmlFeed> {
    const signal = AbortSignal.timeout(this.fetchTimeoutMs);
    let currentUrl = targetUrl;
    let response: Response | undefined;

    for (let hop = 0; hop <= maxRedirects; hop++) {
      try {
        response = await fetch(currentUrl, {
          method: 'GET',
          headers: {
            'User-Agent': rssUserAgent,
            Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.5',
          },
          redirect: 'manual',
          signal,
        });
      } catch {
        throw new ServiceUnavailableException(
          signal.aborted ? '拉取订阅源超时' : `无法连接订阅源（${redactFeedUrl(targetUrl)}）`,
        );
      }

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location')?.trim();
        await response.body?.cancel().catch(() => undefined);
        if (!location || hop === maxRedirects) {
          throw new ServiceUnavailableException('订阅源重定向次数过多或目标地址无效');
        }
        const resolved = URL.parse(location, currentUrl);
        if (!resolved || !/^https?:$/iu.test(resolved.protocol)) {
          throw new ServiceUnavailableException('订阅源重定向目标协议不受支持');
        }
        currentUrl = resolved.toString();
        continue;
      }
      break;
    }

    if (!response) {
      throw new ServiceUnavailableException(`无法连接订阅源（${redactFeedUrl(targetUrl)}）`);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new ServiceUnavailableException(`订阅源返回 HTTP ${response.status}`);
    }

    const xmlText = await readBoundedText(response);
    try {
      return parseRssFeedXml(xmlText);
    } catch (error) {
      if (error instanceof RssXmlParseError) {
        throw new BadRequestException(error.message);
      }
      throw new BadRequestException('订阅地址返回的不是有效的 RSS 或 Atom XML');
    }
  }

  /** 按 (feed_id, article_guid) 原地覆盖更新文章元数据与最新动态签名链接（保留已读状态），再按上限裁剪。 */
  private async upsertAndTrimArticles(
    manager: EntityManager,
    feedId: string,
    parsedArticles: ParsedRssXmlArticle[],
    maxArticles: number,
    fetchedAt: Date,
  ): Promise<number> {
    const repo = manager.getRepository(RssArticleEntity);
    if (parsedArticles.length > 0) {
      const guids = parsedArticles.map(item => item.articleGuid);
      const existing = await repo.find({
        where: { feedId, articleGuid: In(guids) },
      });
      const existingByGuid = new Map(existing.map(row => [row.articleGuid, row]));
      const toInsert: RssArticleEntity[] = [];

      for (const [index, item] of parsedArticles.entries()) {
        const prev = existingByGuid.get(item.articleGuid);
        if (prev) {
          await repo.update({ id: prev.id }, {
            title: item.title,
            link: item.link,
            torrentUrl: item.torrentUrl,
            canonicalTorrentUrl: item.canonicalTorrentUrl,
            category: item.category,
            author: item.author,
            comments: item.comments,
            description: item.description,
            publishedAt: item.publishedAt,
            rawDate: item.rawDate,
            fetchedAt,
          });
        } else {
          // 保持无发布时间或相同毫秒文章与上游列表相对顺序一致。
          const createdAt = new Date(fetchedAt.getTime() - index);
          toInsert.push(repo.create({
            feedId,
            articleGuid: item.articleGuid,
            title: item.title,
            link: item.link,
            torrentUrl: item.torrentUrl,
            canonicalTorrentUrl: item.canonicalTorrentUrl,
            category: item.category,
            author: item.author,
            comments: item.comments,
            description: item.description,
            publishedAt: item.publishedAt,
            rawDate: item.rawDate,
            isRead: false,
            fetchedAt,
            createdAt,
          }));
        }
      }

      if (toInsert.length > 0) {
        await repo.insert(toInsert);
      }
    }

    return this.trimFeedArticles(manager, feedId, maxArticles);
  }

  /** 按发布时间与入库时间保留排名前 maxArticles 的文章，物理删除超出上限的陈旧缓存。 */
  private async trimFeedArticles(manager: EntityManager, feedId: string, maxArticles: number): Promise<number> {
    const repo = manager.getRepository(RssArticleEntity);
    const allRows = await repo.find({
      select: { id: true, publishedAt: true, createdAt: true },
      where: { feedId },
    });
    if (allRows.length <= maxArticles) return allRows.length;
    const sorted = sortCachedArticles(allRows);
    const removeIds = sorted.slice(maxArticles).map(row => row.id);
    if (removeIds.length > 0) {
      await repo.delete({ id: In(removeIds) });
    }
    return maxArticles;
  }

  /** 当订阅源重命名时，在同一事务内同步刷新已绑定下载规则中的冗余订阅显示名。 */
  private async syncRuleFeedDisplayNames(
    manager: EntityManager,
    feedId: string,
    oldName: string,
    newName: string,
  ): Promise<void> {
    const ruleRepo = manager.getRepository(RssDownloadRule);
    const rules = await ruleRepo.find();
    for (const rule of rules) {
      if (!Array.isArray(rule.feeds)) continue;
      let changed = false;
      const updatedFeeds = rule.feeds.map(ref => {
        if (ref.uid === feedId || ref.name === oldName) {
          changed = true;
          return { uid: feedId, name: newName };
        }
        return ref;
      });
      if (changed) {
        await ruleRepo.update({ id: rule.id }, { feeds: updatedFeeds });
      }
    }
  }

  /** 组装单条订阅源及缓存文章的响应视图。 */
  private toFeedItem(feed: RssFeed, sortedArticles: RssArticleEntity[]): RssItem {
    return {
      id: feed.id,
      uid: feed.id,
      name: feed.name,
      url: feed.url,
      ...(feed.siteTitle ? { title: feed.siteTitle } : {}),
      enabled: Boolean(feed.enabled),
      maxArticles: feed.maxArticles,
      lastBuildDate: feed.lastBuildDate ?? '',
      lastSyncedAt: feed.lastSyncedAt ? feed.lastSyncedAt.toISOString() : null,
      isLoading: this.inflightSyncs.has(feed.id),
      hasError: Boolean(feed.lastError),
      lastError: feed.lastError ?? null,
      articles: sortedArticles.map(toArticleView),
    };
  }

  /** 识别数据库唯一键冲突异常。 */
  private isUniqueConstraintError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const code = (error as { code?: unknown }).code;
    return code === 'ER_DUP_ENTRY';
  }
}
