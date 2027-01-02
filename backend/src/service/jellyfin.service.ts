import { BadRequestException, ConflictException, Injectable, NotFoundException, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { ApiCode } from '../model/api-response.model';
import type { JellyfinMedia, RecognitionLibrary } from '../model/media-recognition.model';
import { SystemConfigServiceName } from '../model/system-config.entity';
import { jellyfinAuthHeader, jellyfinClientHeader } from '../util/jellyfin-auth';
import { isJsonObject } from '../util/rss-items';
import { SystemConfigService } from './system-config.service';

export { jellyfinAuthHeader };

export type JellyfinCandidate = { name: string; year: number | null; providerIds: Record<string, string>; raw: Record<string, unknown> };
export type JellyfinItemSummary = { name: string; year: number | null; providerIds: Record<string, string> };
export type JellyfinPosterImage = { contentType: string; buffer: Buffer };
export type JellyfinPosterSize = 'thumb' | 'detail';
export type JellyfinMetadataUpdate = {
  name: string;
  originalTitle: string | null;
  productionYear: number | null;
  premiereDate: string | null;
  genres: string[];
  overview: string | null;
  people: Array<{ name: string; role: 'Director' | 'Writer' | 'Actor' }>;
};
export type JellyfinSeriesSummary = { id: string; name: string; path: string | null };
export type JellyfinMovieSummary = { id: string; name: string; path: string | null };
export type JellyfinSeasonSummary = { id: string; seasonNumber: number | null; path: string | null };
export type JellyfinEpisodeSummary = {
  id: string;
  seriesId: string | null;
  parentIndexNumber: number | null;
  indexNumber: number | null;
  indexNumberEnd: number | null;
  path: string | null;
  addedAt: string | null;
};
export type JellyfinLibrarySummary = { id: string; name: string; title?: string | null; collectionType: string | null };
export type JellyfinRemoteUser = {
  id: string;
  name: string;
  isAdministrator: boolean;
  isDisabled: boolean;
  enableAllFolders: boolean;
  enabledFolders: string[];
  policy: Record<string, unknown>;
};

const maxPosterBytes = 5 * 1024 * 1024;
const allowedPosterTypes = /^image\/(?:jpeg|jpg|png|webp|gif|avif)$/u;

/** 解析 Jellyfin 用户对象并保留原始 Policy，供后续安全合并写回。 */
function parseRemoteUser(item: Record<string, unknown>): JellyfinRemoteUser {
  const id = jellyfinId(item.Id);
  const name = typeof item.Name === 'string' ? item.Name.trim() : '';
  if (!id || !name) throw new ServiceUnavailableException('Jellyfin 用户响应格式无效');
  const policy = isJsonObject(item.Policy) ? { ...item.Policy } : {};
  const rawFolders = Array.isArray(policy.EnabledFolders) ? policy.EnabledFolders : [];
  const enabledFolders = Array.from(new Set(rawFolders.map(jellyfinId).filter((folder): folder is string => folder !== null)));
  return {
    id,
    name,
    isAdministrator: Boolean(policy.IsAdministrator),
    isDisabled: Boolean(policy.IsDisabled),
    enableAllFolders: Boolean(policy.EnableAllFolders),
    enabledFolders,
    policy,
  };
}

/** 以 VirtualFolders 名称为主、MediaFolders 标题为辅组合显示名称；相同或标题缺失时去重仅保留一个。 */
export function formatJellyfinLibraryName(virtualName: string, mediaTitle?: string | null): string {
  const primary = virtualName.trim() || virtualName;
  const secondary = typeof mediaTitle === 'string' ? mediaTitle.trim() : '';
  return secondary && secondary !== primary ? `${primary} ${secondary}` : primary;
}

/** 原样提取候选中的远端海报链接。 */
export function candidatePosterUrl(raw: Record<string, unknown>): string | null {
  return typeof raw.ImageUrl === 'string' ? raw.ImageUrl.trim() || null : null;
}

/** 保留 Jellyfin 返回的 HTTP 状态，供调用方判断提交结果。 */
export class JellyfinHttpError extends ServiceUnavailableException {
  constructor(readonly upstreamStatus: number) {
    super(`Jellyfin 返回 HTTP ${upstreamStatus}`);
  }
}

/** 将 Jellyfin 紧凑或带连字符的标识统一为小写紧凑格式。 */
export function jellyfinId(value: unknown): string | null {
  if (typeof value !== 'string' || !/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(value)) return null;
  return value.replaceAll('-', '').toLowerCase();
}

/** 保留 Jellyfin 时间戳的七位小数，避免将同一毫秒内的条目合并。 */
function addedAt(value: unknown): string | null {
  if (typeof value !== 'string' || !/(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) return null;
  const instant = Date.parse(value);
  if (!Number.isFinite(instant)) return null;
  const fraction = /\.(\d{1,7})(?:Z|[+-]\d{2}:\d{2})$/i.exec(value)?.[1] ?? '';
  return new Date(instant).toISOString().replace(/\.\d{3}Z$/, `.${fraction.padEnd(7, '0')}Z`);
}

export class JellyfinClient {
  private cachedAdminUserId?: string;

  /** 固定一次检查使用的服务地址和 API Key。 */
  constructor(private readonly baseUrl: string, private readonly apiKey: string) {}

  /** 获取任意可用管理员用户 ID，用于读取完整条目 DTO 以安全合并写回元数据。 */
  private async adminUserId(): Promise<string> {
    if (this.cachedAdminUserId) return this.cachedAdminUserId;
    const users = await this.users();
    const admin = users.find(user => user.isAdministrator && !user.isDisabled) ?? users.find(user => user.isAdministrator);
    if (!admin) throw new ServiceUnavailableException('Jellyfin 未找到可用的管理员账号');
    this.cachedAdminUserId = admin.id;
    return admin.id;
  }

  /** 读取 /Library/MediaFolders 中的媒体库补充显示标题，异常或缺失时返回空映射以仅保留 VirtualFolders.Name。 */
  private async mediaFolderNames(): Promise<Map<string, string>> {
    const names = new Map<string, string>();
    try {
      const payload = await this.request('/Library/MediaFolders');
      if (!isJsonObject(payload) || !Array.isArray(payload.Items)) return names;
      for (const item of payload.Items) {
        if (!isJsonObject(item)) continue;
        const id = jellyfinId(item.Id);
        const name = typeof item.Name === 'string' ? item.Name.trim() : '';
        if (id && name) names.set(id, name);
      }
    } catch {
      // 上游接口不可用时自动回退仅使用 VirtualFolders 中的主名称。
    }
    return names;
  }

  /** 读取电影和剧集媒体库，以 VirtualFolders 为主保留目录名称与挂载路径，以 MediaFolders 为辅补充显示标题。 */
  async libraries(): Promise<RecognitionLibrary[]> {
    const [result, displayNames] = await Promise.all([
      this.request('/Library/VirtualFolders'),
      this.mediaFolderNames(),
    ]);
    if (!Array.isArray(result) || !result.every(isJsonObject)) throw new ServiceUnavailableException('Jellyfin 媒体库响应格式无效');
    return result.flatMap(item => {
      const mediaType = item.CollectionType === 'movies' ? 'movie' : item.CollectionType === 'tvshows' ? 'series' : null;
      if (!mediaType) return [];
      const id = jellyfinId(item.ItemId);
      if (!id || typeof item.Name !== 'string' || !Array.isArray(item.Locations) || !item.Locations.every(path => typeof path === 'string')) {
        throw new ServiceUnavailableException('Jellyfin 媒体库响应格式无效');
      }
      const name = item.Name.trim() || item.Name;
      const title = displayNames.get(id) ?? null;
      return [{ id, name, title, mediaType, locations: item.Locations }];
    });
  }

  /** 读取 Jellyfin 全部媒体库（以 VirtualFolders 为主、MediaFolders 补充标题并同名去重），供用户可访问媒体库授权勾选。 */
  async allLibraries(): Promise<JellyfinLibrarySummary[]> {
    const [result, displayNames] = await Promise.all([
      this.request('/Library/VirtualFolders'),
      this.mediaFolderNames(),
    ]);
    if (!Array.isArray(result) || !result.every(isJsonObject)) throw new ServiceUnavailableException('Jellyfin 媒体库响应格式无效');
    return result.map(item => {
      const id = jellyfinId(item.ItemId);
      if (!id || typeof item.Name !== 'string') throw new ServiceUnavailableException('Jellyfin 媒体库响应格式无效');
      const collectionType = typeof item.CollectionType === 'string' && item.CollectionType.trim() ? item.CollectionType.trim() : null;
      const primaryName = item.Name.trim() || item.Name;
      const title = displayNames.get(id) ?? null;
      const name = formatJellyfinLibraryName(primaryName, title);
      return { id, name, title, collectionType };
    });
  }

  /** 读取 Jellyfin 全部用户及其权限策略摘要。 */
  async users(): Promise<JellyfinRemoteUser[]> {
    const result = await this.request('/Users');
    if (!Array.isArray(result) || !result.every(isJsonObject)) throw new ServiceUnavailableException('Jellyfin 用户列表响应格式无效');
    return result.map(parseRemoteUser);
  }

  /** 读取单个 Jellyfin 用户的完整信息与 Policy；用户不存在时返回 null。 */
  async user(userId: string): Promise<JellyfinRemoteUser | null> {
    try {
      const result = await this.request('/Users/' + encodeURIComponent(userId));
      if (!isJsonObject(result)) throw new ServiceUnavailableException('Jellyfin 用户响应格式无效');
      return parseRemoteUser(result);
    } catch (error) {
      if (error instanceof JellyfinHttpError && error.upstreamStatus === 404) return null;
      throw error;
    }
  }

  /** 在 Jellyfin 中新建普通用户并返回其完整信息。 */
  async createUser(name: string, password: string): Promise<JellyfinRemoteUser> {
    try {
      const result = await this.request('/Users/New', { Name: name, Password: password });
      if (!isJsonObject(result)) throw new ServiceUnavailableException('Jellyfin 新建用户响应格式无效');
      return parseRemoteUser(result);
    } catch (error) {
      if (error instanceof JellyfinHttpError && (error.upstreamStatus === 400 || error.upstreamStatus === 409)) {
        throw new ConflictException('Jellyfin 用户名已存在或格式不被接受');
      }
      throw error;
    }
  }

  /** 使用普通用户名与密码校验 Jellyfin 登录凭据，不携带管理员 API Key。 */
  async authenticateUser(username: string, password: string): Promise<{ id: string; name: string }> {
    const signal = AbortSignal.timeout(8_000);
    try {
      const response = await fetch(this.baseUrl + '/Users/AuthenticateByName', {
        method: 'POST',
        headers: {
          Authorization: jellyfinClientHeader,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ Username: username, Pw: password }),
        redirect: 'error',
        signal,
      });
      if (response.status === 401) {
        await response.body?.cancel().catch(() => undefined);
        throw new UnauthorizedException({ code: ApiCode.InvalidCredentials, message: 'Jellyfin 用户名或密码错误' });
      }
      if (response.status === 403) {
        await response.body?.cancel().catch(() => undefined);
        throw new BadRequestException('该 Jellyfin 用户已被禁用，无法校验密码');
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new JellyfinHttpError(response.status);
      }
      const payload = await response.json() as unknown;
      if (!isJsonObject(payload) || !isJsonObject(payload.User)) {
        throw new ServiceUnavailableException('Jellyfin 登录校验响应格式无效');
      }
      const user = parseRemoteUser(payload.User);
      return { id: user.id, name: user.name };
    } catch (error) {
      if (error instanceof UnauthorizedException || error instanceof BadRequestException || error instanceof ServiceUnavailableException) {
        throw error;
      }
      throw new ServiceUnavailableException(signal.aborted ? '校验 Jellyfin 用户超时' : '无法连接 Jellyfin，请检查服务地址');
    }
  }

  /** 以管理员凭据重置指定 Jellyfin 用户密码，兼容 10.9+ 查询参数路由与旧路径参数路由。 */
  async resetUserPassword(userId: string, newPassword: string): Promise<void> {
    const body = { NewPw: newPassword, ResetPassword: false };
    try {
      await this.request('/Users/Password?userId=' + encodeURIComponent(userId), body);
    } catch (error) {
      if (error instanceof JellyfinHttpError && error.upstreamStatus === 404) {
        try {
          await this.request('/Users/' + encodeURIComponent(userId) + '/Password', body);
          return;
        } catch (fallbackError) {
          if (fallbackError instanceof JellyfinHttpError && fallbackError.upstreamStatus === 404) {
            throw new NotFoundException('Jellyfin 中不存在该用户');
          }
          throw fallbackError;
        }
      }
      throw error;
    }
  }

  /** 先读取用户完整 Policy，仅合并更新 EnableAllFolders 与 EnabledFolders 两项后写回。 */
  async updateUserLibraryPolicy(userId: string, enableAllFolders: boolean, enabledFolders: string[]): Promise<JellyfinRemoteUser> {
    const current = await this.user(userId);
    if (!current) throw new NotFoundException('Jellyfin 中不存在该用户');
    const normalizedFolders = enableAllFolders ? [] : Array.from(new Set(enabledFolders));
    // 必须保留 Jellyfin 原始 Policy 的其余权限字段，避免写回时意外重置转码、播放或管理员开关。
    const mergedPolicy: Record<string, unknown> = {
      ...current.policy,
      EnableAllFolders: enableAllFolders,
      EnabledFolders: normalizedFolders,
    };
    await this.request('/Users/' + encodeURIComponent(userId) + '/Policy', mergedPolicy);
    return {
      ...current,
      enableAllFolders,
      enabledFolders: normalizedFolders,
      policy: mergedPolicy,
    };
  }

  /** 刷新指定媒体库条目及其目录，不发起全局库扫描。 */
  async refreshLibrary(libraryId: string): Promise<void> {
    await this.request('/Items/' + libraryId + '/Refresh?metadataRefreshMode=ValidationOnly&imageRefreshMode=None&replaceAllMetadata=false&replaceAllImages=false', {});
  }

  /** 对单个剧集条目执行轻量目录验证刷新，用于补齐缺失季号后归季，不触发远程刮削覆盖。 */
  async refreshSeriesValidation(seriesId: string): Promise<void> {
    await this.refreshLibrary(encodeURIComponent(seriesId));
  }

  /** 按关键词搜索剧集条目及其路径，供清理和屏蔽联动定位目标。 */
  async searchSeries(keyword: string): Promise<JellyfinSeriesSummary[]> {
    return this.searchMediaItems('Series', keyword);
  }

  /** 按关键词搜索电影条目及其路径，供清理和屏蔽联动定位目标。 */
  async searchMovies(keyword: string): Promise<JellyfinMovieSummary[]> {
    return this.searchMediaItems('Movie', keyword);
  }

  /** 按类型与关键词搜索 Jellyfin 作品条目及其路径。 */
  private async searchMediaItems(itemType: 'Series' | 'Movie', keyword: string): Promise<JellyfinSeriesSummary[]> {
    const term = keyword.trim();
    if (!term) return [];
    const items = await this.items({
      Recursive: 'true', IncludeItemTypes: itemType, SearchTerm: term, Fields: 'Path', Limit: '50',
    });
    return items.flatMap(item => {
      const id = jellyfinId(item.Id);
      if (!id || typeof item.Name !== 'string') return [];
      return [{ id, name: item.Name, path: typeof item.Path === 'string' ? item.Path : null }];
    });
  }

  /** 分页读取指定剧集媒体库下的全部剧集条目及其路径，供搜索因译名或简繁差异未命中时按路径兜底核对。 */
  async listSeries(libraryId: string): Promise<JellyfinSeriesSummary[]> {
    return this.listMediaItems(libraryId, 'Series');
  }

  /** 分页读取指定电影媒体库下的全部电影条目及其路径，供搜索未命中时按路径兜底核对。 */
  async listMovies(libraryId: string): Promise<JellyfinMovieSummary[]> {
    return this.listMediaItems(libraryId, 'Movie');
  }

  /** 分页读取指定媒体库下某一类型的全部作品条目及其路径。 */
  private async listMediaItems(libraryId: string, itemType: 'Series' | 'Movie'): Promise<JellyfinSeriesSummary[]> {
    const result: JellyfinSeriesSummary[] = [];
    const seen = new Set<string>();
    const limit = 200;
    for (let offset = 0; offset < 10_000; offset += limit) {
      const items = await this.items({
        ParentId: libraryId, Recursive: 'true', IncludeItemTypes: itemType,
        SortBy: 'SortName', SortOrder: 'Ascending', Fields: 'Path',
        StartIndex: String(offset), Limit: String(limit), CollapseBoxSetItems: 'false',
      });
      for (const item of items) {
        const id = jellyfinId(item.Id);
        if (!id || seen.has(id) || typeof item.Name !== 'string') continue;
        seen.add(id);
        result.push({ id, name: item.Name, path: typeof item.Path === 'string' ? item.Path : null });
      }
      if (items.length < limit) break;
    }
    return result;
  }

  /** 分页读取指定剧集库或单部剧集下的实体分集（自动排除缺失集虚拟占位）。 */
  async episodePage(parentId: string, offset: number, limit: number, sortByDateCreatedDesc = false): Promise<JellyfinEpisodeSummary[]> {
    const items = await this.items({
      ParentId: parentId,
      Recursive: 'true',
      IncludeItemTypes: 'Episode',
      IsMissing: 'false',
      Fields: 'DateCreated,Path',
      StartIndex: String(offset),
      Limit: String(limit),
      CollapseBoxSetItems: 'false',
      ...(sortByDateCreatedDesc ? { SortBy: 'DateCreated,SortName', SortOrder: 'Descending,Ascending' } : {}),
    });
    const toInt = (value: unknown): number | null => (typeof value === 'number' && Number.isInteger(value) ? value : null);
    return items.flatMap(item => {
      const id = jellyfinId(item.Id);
      if (!id) return [];
      return [{
        id,
        seriesId: jellyfinId(item.SeriesId),
        parentIndexNumber: toInt(item.ParentIndexNumber),
        indexNumber: toInt(item.IndexNumber),
        indexNumberEnd: toInt(item.IndexNumberEnd),
        path: typeof item.Path === 'string' && item.Path.trim() ? item.Path : null,
        addedAt: addedAt(item.DateCreated),
      }];
    });
  }

  /** 读取单部剧集下的全部实体分集，供手动纠正集号与刚确认识别后的定向检查使用。 */
  async listSeriesEpisodes(seriesId: string): Promise<JellyfinEpisodeSummary[]> {
    const result: JellyfinEpisodeSummary[] = [];
    const seen = new Set<string>();
    const limit = 200;
    for (let offset = 0; offset < 10_000; offset += limit) {
      const page = await this.episodePage(seriesId, offset, limit, false);
      for (const item of page) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        result.push(item);
      }
      if (page.length < limit) break;
    }
    return result;
  }

  /** 增量写回分集缺失的季号与集号，保留其余元数据与原 LockData 状态。 */
  async updateEpisodeNumbers(
    itemId: string,
    fields: { parentIndexNumber?: number; indexNumber?: number; indexNumberEnd?: number | null },
  ): Promise<void> {
    const current = await this.getItem(itemId);
    const merged: Record<string, unknown> = { ...current };
    if (fields.parentIndexNumber !== undefined) merged.ParentIndexNumber = fields.parentIndexNumber;
    if (fields.indexNumber !== undefined) merged.IndexNumber = fields.indexNumber;
    if (fields.indexNumberEnd !== undefined && fields.indexNumberEnd !== null) merged.IndexNumberEnd = fields.indexNumberEnd;
    await this.request('/Items/' + encodeURIComponent(itemId), merged, 30_000, 'POST');
  }

  /** 读取指定剧集下的全部季条目，供合目录按季隔离删除时核对。 */
  async seriesSeasons(seriesId: string): Promise<JellyfinSeasonSummary[]> {
    const items = await this.items({
      ParentId: seriesId, IncludeItemTypes: 'Season', Fields: 'Path', Limit: '100',
    });
    return items.flatMap(item => {
      const id = jellyfinId(item.Id);
      if (!id) return [];
      const seasonNumber = typeof item.IndexNumber === 'number' && Number.isInteger(item.IndexNumber)
        ? item.IndexNumber : null;
      return [{ id, seasonNumber, path: typeof item.Path === 'string' ? item.Path : null }];
    });
  }

  /** 删除指定 Jellyfin 媒体条目（含磁盘目录）；404 视为已删除，超时后单次回查确认避免误报。 */
  async deleteItem(itemId: string, timeoutMs = 60_000): Promise<void> {
    try {
      await this.request('/Items/' + itemId, undefined, timeoutMs, 'DELETE');
    } catch (error) {
      if (error instanceof JellyfinHttpError && error.upstreamStatus === 404) return;
      // NAS 删除大目录偶尔超出客户端等待时间，单次回查该条目是否已消失即可确认结果，不做轮询。
      if (error instanceof ServiceUnavailableException && !(error instanceof JellyfinHttpError) && error.message.includes('超时')) {
        const remaining = await this.mediaPaths([itemId]).catch(() => null);
        if (remaining && !remaining.has(itemId)) return;
      }
      throw error;
    }
  }

  /** 按创建时间倒序分页读取指定媒体库的作品条目。 */
  async page(library: RecognitionLibrary, offset: number, limit: number): Promise<JellyfinMedia[]> {
    const items = await this.items({ ParentId: library.id, Recursive: 'true', IncludeItemTypes: library.mediaType === 'movie' ? 'Movie' : 'Series',
      SortBy: 'DateCreated,SortName', SortOrder: 'Descending,Ascending', Fields: 'DateCreated,Path',
      StartIndex: String(offset), Limit: String(limit), CollapseBoxSetItems: 'false' });
    const page = items.map(item => {
      const id = jellyfinId(item.Id);
      const date = addedAt(item.DateCreated);
      if (!id || !date) throw new ServiceUnavailableException('Jellyfin 条目缺少有效 ID 或添加时间');
      return { id, addedAt: date, path: typeof item.Path === 'string' ? item.Path : null };
    });
    if (page.length > limit || new Set(page.map(item => item.id)).size !== page.length
        || page.some((item, index) => index > 0 && item.addedAt > page[index - 1].addedAt)) {
      throw new ServiceUnavailableException('Jellyfin 返回了无效的分页结果');
    }
    return page;
  }

  /** 按已登记条目 ID 批量核对是否仍存在，并获取当前路径；未在批量列表返回的条目回退单条接口复核以兼容 Jellyfin 12 多版本从属条目。 */
  async mediaPaths(ids: string[]): Promise<Map<string, string | null>> {
    if (!ids.length) return new Map();
    const items = await this.items({ Ids: ids.join(','), Recursive: 'true', Limit: String(ids.length), Fields: 'Path' });
    const result = new Map<string, string | null>();
    const recordItem = (item: Record<string, unknown>) => {
      const id = jellyfinId(item.Id);
      if (!id || !ids.includes(id) || result.has(id)) {
        throw new ServiceUnavailableException('Jellyfin 返回了无法核对的条目 ID');
      }
      result.set(id, typeof item.Path === 'string' ? item.Path : null);
    };
    for (const item of items) recordItem(item);
    for (const item of await this.recoverAlternateItems(ids, result)) recordItem(item);
    return result;
  }

  /** 按条目 ID 批量读取 Jellyfin 当前保存的外部影视数据库标识。 */
  async mediaProviderIds(ids: string[]): Promise<Map<string, Record<string, string>>> {
    if (!ids.length) return new Map();
    const items = await this.items({ Ids: ids.join(','), Recursive: 'true', Limit: String(ids.length), Fields: 'ProviderIds' });
    const result = new Map<string, Record<string, string>>();
    const recordItem = (item: Record<string, unknown>) => {
      const id = jellyfinId(item.Id);
      if (!id || !ids.includes(id) || result.has(id)) {
        throw new ServiceUnavailableException('Jellyfin 返回了无法核对的条目 ID');
      }
      const providerIds = isJsonObject(item.ProviderIds) ? item.ProviderIds : {};
      result.set(id, Object.fromEntries(Object.entries(providerIds).filter((entry): entry is [string, string] =>
        typeof entry[1] === 'string' && Boolean(entry[1].trim()))));
    };
    for (const item of items) recordItem(item);
    for (const item of await this.recoverAlternateItems(ids, result)) recordItem(item);
    return result;
  }

  /** 按条目 ID 批量读取 Jellyfin 当前保存的名称、年份与外部标识，供已由 MetaTube 刮削的成人条目直接确认复用。 */
  async mediaItemsSummary(ids: string[]): Promise<Map<string, JellyfinItemSummary>> {
    if (!ids.length) return new Map();
    const items = await this.items({
      Ids: ids.join(','), Recursive: 'true', Limit: String(ids.length), Fields: 'ProviderIds,ProductionYear,PremiereDate',
    });
    const result = new Map<string, JellyfinItemSummary>();
    const recordItem = (item: Record<string, unknown>) => {
      const id = jellyfinId(item.Id);
      if (!id || !ids.includes(id) || result.has(id)) {
        throw new ServiceUnavailableException('Jellyfin 返回了无法核对的条目 ID');
      }
      const rawProviderIds = isJsonObject(item.ProviderIds) ? item.ProviderIds : {};
      const providerIds = Object.fromEntries(Object.entries(rawProviderIds).filter((entry): entry is [string, string] =>
        typeof entry[1] === 'string' && Boolean(entry[1].trim())));
      const premiered = addedAt(item.PremiereDate);
      const publicationYear = typeof item.ProductionYear === 'number' && Number.isInteger(item.ProductionYear)
        && item.ProductionYear >= 1800 && item.ProductionYear <= 2199 ? item.ProductionYear : null;
      const premiereYear = premiered ? Number(premiered.slice(0, 4)) : 0;
      const year = publicationYear ?? (premiereYear >= 1800 && premiereYear <= 2199 ? premiereYear : null);
      const name = typeof item.Name === 'string' ? item.Name.trim() : '';
      result.set(id, { name, year, providerIds });
    };
    for (const item of items) recordItem(item);
    for (const item of await this.recoverAlternateItems(ids, result)) recordItem(item);
    return result;
  }

  /** 按媒体类型查询候选，保留 Jellyfin 返回的原始对象供最终提交。 */
  async candidates(library: Pick<RecognitionLibrary, 'mediaType'>, itemId: string, name: string, year: number | null): Promise<JellyfinCandidate[]> {
    const type = library.mediaType === 'movie' ? 'Movie' : 'Series';
    const result = await this.request('/Items/RemoteSearch/' + type, { ItemId: itemId, SearchInfo: { Name: name, ...(year === null ? {} : { Year: year }) } });
    if (!Array.isArray(result) || !result.every(isJsonObject) || result.length > 100) {
      throw new ServiceUnavailableException('Jellyfin 识别候选响应格式无效');
    }
    return result.flatMap(raw => {
      if (typeof raw.Name !== 'string' || !raw.Name.trim() || raw.Name.length > 255 || !isJsonObject(raw.ProviderIds)) return [];
      const providerIds = Object.fromEntries(Object.entries(raw.ProviderIds).filter((entry): entry is [string, string] =>
        typeof entry[1] === 'string' && Boolean(entry[1].trim())));
      if (!Object.keys(providerIds).length) return [];
      const premiered = addedAt(raw.PremiereDate);
      const publicationYear = typeof raw.ProductionYear === 'number' && Number.isInteger(raw.ProductionYear)
        && raw.ProductionYear >= 1800 && raw.ProductionYear <= 2199 ? raw.ProductionYear : null;
      const premiereYear = premiered ? Number(premiered.slice(0, 4)) : 0;
      return [{ name: raw.Name.trim(), year: publicationYear ?? (premiereYear >= 1800 && premiereYear <= 2199 ? premiereYear : null), providerIds, raw }];
    });
  }

  /** 提交原始候选，HTTP 成功表示已响应，候选是否应用由后续检查确认。 */
  async apply(itemId: string, candidate: JellyfinCandidate): Promise<void> {
    await this.request('/Items/RemoteSearch/Apply/' + itemId + '?replaceAllImages=false', candidate.raw, 45_000);
  }

  /** 读取单个 Jellyfin 条目的完整 BaseItemDto，确保后续局部更新不会清空既有字段。 */
  async getItem(itemId: string): Promise<Record<string, unknown>> {
    const adminId = await this.adminUserId();
    const result = await this.request(`/Items/${encodeURIComponent(itemId)}?userId=${encodeURIComponent(adminId)}`);
    if (!isJsonObject(result)) throw new ServiceUnavailableException('Jellyfin 条目详情响应格式无效');
    return result;
  }

  /** 按单条目路由读取 BaseItemDto，条目已不存在（404）时返回 null，其余上游异常原样抛出避免误判移除。 */
  private async getItemOrNull(itemId: string): Promise<Record<string, unknown> | null> {
    try {
      return await this.getItem(itemId);
    } catch (error) {
      if (error instanceof JellyfinHttpError && error.upstreamStatus === 404) return null;
      throw error;
    }
  }

  /** 对 /Items?Ids= 未返回的条目逐一按单条目接口复核，兼容 Jellyfin 12 默认隐藏多版本从属条目（OwnerId != null）的行为。 */
  private async recoverAlternateItems(requestedIds: string[], foundIds: { has(id: string): boolean }): Promise<Record<string, unknown>[]> {
    const missingIds = Array.from(new Set(requestedIds)).filter(id => !foundIds.has(id));
    if (!missingIds.length) return [];
    const recovered: Record<string, unknown>[] = [];
    for (const missingId of missingIds) {
      const item = await this.getItemOrNull(missingId);
      if (!item) continue;
      if (jellyfinId(item.Id) !== missingId) {
        throw new ServiceUnavailableException('Jellyfin 返回了无法核对的条目 ID');
      }
      recovered.push(item);
    }
    return recovered;
  }

  /** 读取并安全合并 RSS 简介元数据写回 Jellyfin，同时启用 LockData 防止定时刷新覆盖。 */
  async updateItemMetadata(itemId: string, metadata: JellyfinMetadataUpdate): Promise<void> {
    const current = await this.getItem(itemId);
    const merged: Record<string, unknown> = {
      ...current,
      Name: metadata.name,
      LockData: true,
    };
    if (metadata.originalTitle) merged.OriginalTitle = metadata.originalTitle;
    if (metadata.overview) merged.Overview = metadata.overview;
    if (metadata.productionYear !== null) merged.ProductionYear = metadata.productionYear;
    if (metadata.premiereDate) merged.PremiereDate = `${metadata.premiereDate}T00:00:00.0000000Z`;
    if (metadata.genres.length) merged.Genres = metadata.genres;
    if (metadata.people.length) {
      merged.People = metadata.people.map(person => ({ Name: person.name, Type: person.role }));
    }
    await this.request('/Items/' + encodeURIComponent(itemId), merged, 30_000, 'POST');
  }

  /** 在手动改选 TMDB 等远程候选前解除 LockData，避免 Jellyfin 忽略后续远程刮削结果。 */
  async unlockItem(itemId: string): Promise<void> {
    const current = await this.getItem(itemId);
    if (current.LockData !== true && (!Array.isArray(current.LockedFields) || !current.LockedFields.length)) return;
    await this.request('/Items/' + encodeURIComponent(itemId), { ...current, LockData: false, LockedFields: [] }, 30_000, 'POST');
  }

  /** 按 Jellyfin 规范将海报位图以 Base64 文本上传为条目主海报（Primary）。 */
  async uploadPrimaryPoster(itemId: string, image: JellyfinPosterImage): Promise<void> {
    const signal = AbortSignal.timeout(30_000);
    let response: Response;
    try {
      response = await fetch(
        this.baseUrl + '/Items/' + encodeURIComponent(itemId) + '/Images/Primary',
        {
          method: 'POST',
          headers: {
            Authorization: jellyfinAuthHeader(this.apiKey),
            'Content-Type': image.contentType,
          },
          body: image.buffer.toString('base64'),
          redirect: 'error',
          signal,
        },
      );
    } catch {
      throw new ServiceUnavailableException(signal.aborted ? '上传 Jellyfin 海报超时' : '无法上传 Jellyfin 海报');
    }
    await response.body?.cancel().catch(() => undefined);
    if (!response.ok) throw new JellyfinHttpError(response.status);
  }

  /** 读取条目在 Jellyfin 中实际生效的主海报；支持 thumb（海报墙缩略图）与 detail（详情高清图），无主海报（404）时返回 null。 */
  async primaryPoster(itemId: string, size: JellyfinPosterSize = 'detail'): Promise<JellyfinPosterImage | null> {
    const signal = AbortSignal.timeout(8_000);
    const query = size === 'thumb' ? 'fillWidth=240&quality=82' : 'fillWidth=360&quality=90';
    let response: Response;
    try {
      response = await fetch(
        this.baseUrl + '/Items/' + encodeURIComponent(itemId) + '/Images/Primary?' + query,
        { method: 'GET', headers: { Authorization: jellyfinAuthHeader(this.apiKey) }, redirect: 'error', signal },
      );
    } catch {
      throw new ServiceUnavailableException(signal.aborted ? '读取 Jellyfin 海报超时' : '无法读取 Jellyfin 海报');
    }

    if (response.status === 404) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new JellyfinHttpError(response.status);
    }

    const contentType = (response.headers.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase();
    // 严格限定位图类型，避免同源代理透传 SVG 等可执行内容。
    if (!allowedPosterTypes.test(contentType)) {
      await response.body?.cancel().catch(() => undefined);
      throw new ServiceUnavailableException('Jellyfin 海报格式无效');
    }

    const declaredLength = Number(response.headers.get('content-length') ?? '0');
    if (Number.isFinite(declaredLength) && declaredLength > maxPosterBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new ServiceUnavailableException('Jellyfin 海报体积超出限制');
    }

    if (!response.body) return null;
    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value?.byteLength) continue;
        total += value.byteLength;
        if (total > maxPosterBytes) {
          await reader.cancel().catch(() => undefined);
          throw new ServiceUnavailableException('Jellyfin 海报体积超出限制');
        }
        chunks.push(value);
      }
    } catch (error) {
      if (error instanceof ServiceUnavailableException) throw error;
      throw new ServiceUnavailableException(signal.aborted ? '读取 Jellyfin 海报超时' : '无法读取 Jellyfin 海报');
    }
    if (!total) return null;
    return { contentType, buffer: Buffer.concat(chunks, total) };
  }

  /** 读取条目列表，检查 JSON 结构后再交给调用方处理。 */
  private async items(query: Record<string, string>) {
    const response = await this.request('/Items?' + new URLSearchParams({ ...query, EnableImages: 'false', EnableUserData: 'false',
      EnableTotalRecordCount: 'false' }));
    if (!isJsonObject(response) || !Array.isArray(response.Items) || !response.Items.every(isJsonObject)) {
      throw new ServiceUnavailableException('Jellyfin 条目列表响应格式无效');
    }
    return response.Items;
  }

  /** 限制接口调用时长，保留部署子路径并禁止带凭据跟随跳转。 */
  private async request(path: string, body?: unknown, timeoutMs = 8_000, method?: 'GET' | 'POST' | 'DELETE'): Promise<unknown> {
    const signal = AbortSignal.timeout(timeoutMs);
    const httpMethod = method ?? (body === undefined ? 'GET' : 'POST');
    try {
      const response = await fetch(this.baseUrl + path, { method: httpMethod,
        headers: { Authorization: jellyfinAuthHeader(this.apiKey), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body), redirect: 'error', signal });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new JellyfinHttpError(response.status);
      }
      if (response.status === 204) return null;
      return await response.json() as unknown;
    } catch (error) {
      if (error instanceof ServiceUnavailableException) throw error;
      throw new ServiceUnavailableException(signal.aborted ? '读取 Jellyfin 超时' : '无法读取 Jellyfin，请检查服务地址与 API Key');
    }
  }
}

@Injectable()
export class JellyfinService {
  /** 复用系统配置及其缓存。 */
  constructor(private readonly configs: SystemConfigService) {}

  /** 读取系统配置中全局 Jellyfin 的地址与就绪状态，不抛出未配置异常。 */
  async readConfig(): Promise<{ baseUrl: string | null; configured: boolean }> {
    const config = await this.configs.get<{ baseUrl: string | null; apiKey: string | null }>('integration.' + SystemConfigServiceName.Jellyfin);
    const baseUrl = typeof config?.baseUrl === 'string' && config.baseUrl.trim() ? config.baseUrl.trim().replace(/\/+$/u, '') : null;
    return { baseUrl, configured: Boolean(baseUrl && config?.apiKey) };
  }

  /** 为当前操作建立使用已配置服务地址的客户端。 */
  async connect(): Promise<JellyfinClient> {
    const config = await this.configs.get<{ baseUrl: string | null; apiKey: string | null }>('integration.' + SystemConfigServiceName.Jellyfin);
    if (!config?.baseUrl || !config.apiKey) throw new ServiceUnavailableException('请先配置 Jellyfin 服务地址和 API Key');
    return new JellyfinClient(config.baseUrl.replace(/\/+$/u, ''), config.apiKey);
  }
}
