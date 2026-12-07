import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import {
  BadGatewayException, BadRequestException, ConflictException, GatewayTimeoutException, HttpException, Injectable,
  NotFoundException, ServiceUnavailableException, UnprocessableEntityException,
} from '@nestjs/common';
import { SettingsRepository } from '../persistence/settings.repository';
import { mediaBasename, providerEntries } from '../util/media-recognition';
import { isRecord, webUrl } from '../util/rss-items';

export type JellyfinMediaType = 'Movie' | 'Series';
export type JellyfinSort = 'newest' | 'oldest' | 'name' | 'year';
export type JellyfinLibrary = { id: string; name: string; type: JellyfinMediaType; paths: string[] };
export type JellyfinMedia = {
  id: string;
  title: string;
  year?: number;
  type: JellyfinMediaType;
  libraryId?: string;
  path?: string;
  fileName?: string;
  hasImage?: boolean;
  providerIds: Record<string, string>;
  createdAt?: string;
};
export type JellyfinCandidate = { id: string; title: string; year?: number; providerIds: Record<string, string> };

export class JellyfinPreflightError extends ConflictException {}

type Query = Record<string, string>;
type ItemDto = Record<string, unknown>;
type Connection = { url: URL; apiKey: string; libraries?: Promise<JellyfinLibrary[]> };
type ListInput = { libraryId?: string; type?: JellyfinMediaType; search?: string; sort?: JellyfinSort; start: number; limit: number };

const ITEM_ID = /^[a-z0-9_-]{1,100}$/iu;
const ITEM_FIELDS = 'Path,ParentId,ProviderIds,DateCreated';
const EDIT_FIELDS = `${ITEM_FIELDS},OriginalTitle,CustomRating,Genres,Overview,People,ProductionLocations,Settings,SortName,Studios,Taglines,Tags,AirTime`;
const SORT: Record<JellyfinSort, [by: string, order: string]> = {
  newest: ['DateCreated', 'Descending'], oldest: ['DateCreated', 'Ascending'],
  name: ['SortName', 'Ascending'], year: ['ProductionYear', 'Descending'],
};
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const IMAGE_TYPE = /^image\/(?:jpeg|png|gif|webp|avif|bmp)$/iu;

function cleanText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function requireId(value: string): string {
  if (!ITEM_ID.test(value)) throw new BadRequestException('Jellyfin 条目标识无效');
  return value;
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function providerIds(value: unknown): Record<string, string> {
  return isRecord(value) ? Object.fromEntries(providerEntries(value as Record<string, string>)) : {};
}

function providerSignature(ids: Record<string, string>): string[][] {
  return Object.entries(ids).map(([key, value]) => [key.toLowerCase(), value]).sort((first, second) =>
    first[0].localeCompare(second[0]) || first[1].localeCompare(second[1]));
}

function readYear(dto: ItemDto): number | undefined {
  const year = dto.ProductionYear;
  if (typeof year === 'number' && Number.isInteger(year) && year >= 1800 && year <= 2199) return year;
  const premiere = cleanText(dto.PremiereDate);
  const dateYear = premiere ? new Date(premiere).getUTCFullYear() : NaN;
  return dateYear >= 1800 && dateYear <= 2199 ? dateYear : undefined;
}

function readMedia(dto: ItemDto): JellyfinMedia {
  const { Id: id, Type: type } = dto;
  const title = cleanText(dto.Name);
  if (typeof id !== 'string' || !ITEM_ID.test(id) || !title || (type !== 'Movie' && type !== 'Series')) {
    throw new BadGatewayException('Jellyfin 返回的媒体条目信息无效');
  }
  const path = typeof dto.Path === 'string' && dto.Path.trim() ? dto.Path : undefined;
  const year = readYear(dto);
  const createdAt = cleanText(dto.DateCreated);
  return {
    id, type, title, providerIds: providerIds(dto.ProviderIds),
    hasImage: isRecord(dto.ImageTags) && !!cleanText(dto.ImageTags.Primary),
    ...(year !== undefined ? { year } : {}),
    ...(path ? { path, fileName: mediaBasename(path) } : {}),
    ...(createdAt && Number.isFinite(Date.parse(createdAt)) ? { createdAt } : {}),
  };
}

function pathKey(path: string): string {
  const normalized = posix.normalize(path.replace(/\\/gu, '/')).replace(/\/+$/u, '');
  return /^[a-z]:/iu.test(normalized) || /^\\\\/u.test(path) ? normalized.toLowerCase() : normalized;
}

function findLibrary(dto: ItemDto, media: JellyfinMedia, libraries: JellyfinLibrary[]): string | undefined {
  if (typeof dto.ParentId === 'string' && libraries.some((entry) => entry.id === dto.ParentId)) {
    return dto.ParentId;
  }
  if (!media.path) return undefined;
  const path = pathKey(media.path);
  let libraryId: string | undefined;
  let length = -1;
  for (const library of libraries) {
    if (library.type !== media.type) continue;
    for (const location of library.paths) {
      const root = pathKey(location);
      if (root.length < length || !(path === root || path.startsWith(`${root}/`))) continue;
      if (root.length > length) {
        length = root.length;
        libraryId = library.id;
      } else if (libraryId !== library.id) {
        libraryId = undefined;
      }
    }
  }
  return libraryId;
}

function limitBody(response: Response): ReadableStream<Uint8Array> {
  if (!response.body || Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES) {
    void response.body?.cancel().catch(() => undefined);
    throw new BadGatewayException('Jellyfin 返回的响应大小无效');
  }
  let size = 0;
  return response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      size += chunk.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new BadGatewayException('Jellyfin 返回的响应超过大小限制');
      controller.enqueue(chunk);
    },
  }));
}

@Injectable()
export class JellyfinService {
  private readonly context = new AsyncLocalStorage<Connection>();

  constructor(private readonly settings: SettingsRepository) {}

  async withConnection<T>(work: (instance: string) => Promise<T>): Promise<T> {
    const connection = this.context.getStore() ?? await this.readConnection();
    return this.context.run(connection, () => work(digest(connection.url.href)));
  }

  async libraries(): Promise<JellyfinLibrary[]> {
    const connection = this.context.getStore();
    if (!connection) return this.withConnection(() => this.libraries());
    connection.libraries ??= this.readLibraries().catch((error: unknown) => {
      connection.libraries = undefined;
      throw error;
    });
    return connection.libraries;
  }

  async list(input: ListInput): Promise<{ items: JellyfinMedia[]; total: number }> {
    return this.withConnection(async () => {
      const { libraryId, type, search, sort = 'newest', start, limit } = input;
      if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
        throw new BadRequestException('媒体分页参数无效');
      }
      const libraries = await this.libraries();
      const library = libraryId === undefined ? undefined : libraries.find((entry) => entry.id === libraryId);
      if (libraryId !== undefined && !library) throw new NotFoundException('Jellyfin 媒体库不存在');
      if (library && type && type !== library.type) return { items: [], total: 0 };
      const [sortBy, sortOrder] = SORT[sort];
      const result = await this.queryItems({
        Recursive: 'true', IncludeItemTypes: type ?? library?.type ?? 'Movie,Series', Fields: ITEM_FIELDS,
        ...(library ? { ParentId: library.id } : {}), ...(search ? { SearchTerm: search } : {}),
        SortBy: sortBy, SortOrder: sortOrder, StartIndex: String(start), Limit: String(limit),
      });
      return { total: result.total, items: result.items.map((dto) => this.withLibrary(dto, libraries, library?.id)) };
    });
  }

  async item(id: string): Promise<JellyfinMedia | null> {
    return this.withConnection(async () => {
      const dto = await this.readItem(id);
      return dto ? this.withLibrary(dto, await this.libraries()) : null;
    });
  }

  async search(item: JellyfinMedia, title: string, year?: number): Promise<JellyfinCandidate[]> {
    if (item.type !== 'Movie' && item.type !== 'Series') throw new BadRequestException('Jellyfin 媒体类型无效');
    const results = await this.json(`Items/RemoteSearch/${item.type}`, undefined, {
      ItemId: requireId(item.id), SearchInfo: { Name: title, ...(year !== undefined ? { Year: year } : {}) },
      IncludeDisabledProviders: false,
    }, 15_000);
    if (!Array.isArray(results)) throw new BadGatewayException('Jellyfin 返回的候选列表无效');
    const candidates = results.flatMap((result: unknown) => {
      if (!isRecord(result)) return [];
      const candidateTitle = cleanText(result.Name);
      if (!candidateTitle) return [];
      const candidateYear = readYear(result);
      const ids = providerIds(result.ProviderIds);
      const id = digest(JSON.stringify([candidateTitle, candidateYear, providerSignature(ids)]));
      return [{ id, title: candidateTitle, ...(candidateYear !== undefined ? { year: candidateYear } : {}), providerIds: ids }];
    });
    return [...new Map(candidates.map((candidate) => [candidate.id, candidate])).values()];
  }

  async apply(item: JellyfinMedia, candidate: JellyfinCandidate, title?: string, year?: number): Promise<void> {
    return this.withConnection(async () => {
      const { update, ids, selectedTitle, selectedYear } = await this.prepareUpdate(item, candidate, title, year).catch((error: unknown) => {
        const message = error instanceof HttpException ? error.message : '暂时无法核验 Jellyfin 元数据，尚未发送保存请求';
        throw new JellyfinPreflightError(message);
      });
      await this.post(`Items/${item.id}`, undefined, update);
      const saved = await this.readItem(item.id);
      const actual = saved && readMedia(saved);
      const actualIds = new Map(actual ? providerSignature(actual.providerIds).map(([key, value]) => [key, value]) : []);
      if (!actual || actual.path !== item.path || actual.type !== item.type || actual.title !== selectedTitle ||
        (selectedYear !== undefined && actual.year !== selectedYear) ||
        !providerSignature(ids).every(([key, value]) => actualIds.get(key) === value)) {
        throw new BadGatewayException('Jellyfin 保存请求已提交，回读未能确认所选元数据');
      }
    });
  }

  async refreshItem(id: string): Promise<void> {
    await this.refresh(requireId(id));
  }

  async refreshLibrary(id: string): Promise<void> {
    return this.withConnection(async () => {
      if (!(await this.libraries()).some((library) => library.id === id)) throw new NotFoundException('Jellyfin 媒体库不存在');
      await this.refresh(id);
    });
  }

  async poster(id: string): Promise<Response> {
    const { response } = await this.request(`Items/${requireId(id)}/Images/Primary`, { MaxWidth: '400', Quality: '85' });
    const contentType = response.headers.get('content-type')?.split(';')[0]?.trim();
    if (!contentType || !IMAGE_TYPE.test(contentType)) {
      await response.body?.cancel().catch(() => undefined);
      throw new BadGatewayException('Jellyfin 返回的海报格式无效');
    }
    return new Response(limitBody(response), { headers: { 'Content-Type': contentType } });
  }

  private async readLibraries(): Promise<JellyfinLibrary[]> {
    const response = await this.json('Library/VirtualFolders');
    if (!Array.isArray(response)) throw new BadGatewayException('Jellyfin 返回的媒体库列表无效');
    return response.flatMap((dto: unknown) => {
      if (!isRecord(dto)) return [];
      const { ItemId: id, CollectionType, Locations } = dto;
      const type = CollectionType === 'movies' ? 'Movie' : CollectionType === 'tvshows' ? 'Series' : undefined;
      const name = cleanText(dto.Name);
      if (typeof id !== 'string' || !ITEM_ID.test(id) || !name || !type) return [];
      const paths = Array.isArray(Locations) ? Locations.filter((path): path is string => typeof path === 'string' && !!path.trim()) : [];
      return [{ id, name, type, paths }];
    });
  }

  private withLibrary(dto: ItemDto, libraries: JellyfinLibrary[], scopedId?: string): JellyfinMedia {
    const media = readMedia(dto);
    const libraryId = scopedId ?? findLibrary(dto, media, libraries);
    return libraryId ? { ...media, libraryId } : media;
  }

  private async readItem(id: string, editable = false): Promise<ItemDto | null> {
    const { items } = await this.queryItems({ Ids: requireId(id), Fields: editable ? EDIT_FIELDS : ITEM_FIELDS, Limit: '1' });
    const dto = items[0];
    if (!dto) return null;
    if (dto.Id !== id) throw new BadGatewayException('Jellyfin 返回了不同的媒体条目标识');
    return dto.Type === 'Movie' || dto.Type === 'Series' ? dto : null;
  }

  private async prepareUpdate(item: JellyfinMedia, candidate: JellyfinCandidate, title?: string, year?: number) {
    const ids = providerIds(candidate.providerIds);
    const selectedTitle = cleanText(candidate.title) ?? cleanText(title);
    const selectedYear = candidate.year ?? year;
    if (!selectedTitle || !Object.keys(ids).length) throw new UnprocessableEntityException('候选缺少媒体名称或有效的提供方 ID');
    const expected = await this.editableItem(item);
    if (item.type === 'Series') await this.checkSeriesRatings(item.id, expected);
    const dto = item.type === 'Series' ? await this.editableItem(item) : expected;
    if (dto.OfficialRating !== expected.OfficialRating || dto.CustomRating !== expected.CustomRating) {
      throw new ConflictException('Jellyfin 剧集评级已变化，请重新识别');
    }
    const update = {
      ...dto, Name: selectedTitle, ProviderIds: ids,
      ...(selectedYear !== undefined ? { ProductionYear: selectedYear } : {}),
    };
    return { update, ids, selectedTitle, selectedYear };
  }

  private async editableItem(item: JellyfinMedia): Promise<ItemDto> {
    const update = await this.readItem(item.id, true);
    if (!update) throw new NotFoundException('Jellyfin 媒体条目不存在');
    const current = readMedia(update);
    if (!item.path || current.path !== item.path || current.type !== item.type || current.title !== item.title || current.year !== item.year ||
      JSON.stringify(providerSignature(current.providerIds)) !== JSON.stringify(providerSignature(item.providerIds))) {
      throw new ConflictException('Jellyfin 媒体路径或识别信息已变化，请重新识别');
    }
    if (typeof update.LockData !== 'boolean' || !Array.isArray(update.Tags)) {
      throw new BadGatewayException('Jellyfin 未返回完整编辑设置，无法安全保存识别结果');
    }
    return update;
  }

  private async checkSeriesRatings(id: string, series: ItemDto): Promise<void> {
    // Jellyfin 10.11 sends the series ratings to its seasons and episodes when UpdateItem runs.
    for (let start = 0; start < 10_000;) {
      const { items, total } = await this.queryItems({
        ParentId: id, Recursive: 'true', IncludeItemTypes: 'Season,Episode', Fields: 'CustomRating,Settings',
        StartIndex: String(start), Limit: '200',
      });
      for (const child of items) {
        if ((child.CustomRating ?? null) !== (series.CustomRating ?? null) ||
          (!(Array.isArray(child.LockedFields) && child.LockedFields.includes('OfficialRating')) &&
            (child.OfficialRating ?? null) !== (series.OfficialRating ?? null))) {
          throw new ConflictException('季或集存在独立评级，无法安全保存节目识别结果');
        }
      }
      start += items.length;
      if (start >= total) return;
      if (!items.length) break;
    }
    throw new BadGatewayException('无法核验 Jellyfin 剧集子条目的评级');
  }

  private async queryItems(query: Query): Promise<{ items: ItemDto[]; total: number }> {
    const data = await this.json('Items', { ...query, EnableTotalRecordCount: 'true' });
    if (!isRecord(data) || !Array.isArray(data.Items) || !data.Items.every(isRecord) ||
      typeof data.TotalRecordCount !== 'number' || !Number.isSafeInteger(data.TotalRecordCount) || data.TotalRecordCount < data.Items.length) {
      throw new BadGatewayException('Jellyfin 返回的媒体分页数据无效');
    }
    return { items: data.Items, total: data.TotalRecordCount };
  }

  private async refresh(id: string): Promise<void> {
    await this.post(`Items/${id}/Refresh`, {
      MetadataRefreshMode: 'Default', ImageRefreshMode: 'Default', ReplaceAllMetadata: 'false', ReplaceAllImages: 'false',
    });
  }

  private async readConnection(): Promise<Connection> {
    const [config] = await this.settings.read(['jellyfin']).catch(() => {
      throw new ServiceUnavailableException('暂时无法读取 Jellyfin 配置');
    });
    const url = webUrl(config?.value?.url);
    const apiKey = config?.value?.apiKey;
    if (!url || url.search || url.hash || typeof apiKey !== 'string' || !apiKey.trim() || /[\r\n]/u.test(apiKey)) {
      throw new ServiceUnavailableException('请先在「配置」中保存 Jellyfin 地址和 API Key');
    }
    url.pathname = `${url.pathname.replace(/\/+$/u, '')}/`;
    return { url, apiKey };
  }

  private async json(path: string, query?: Query, body?: ItemDto, timeoutMs?: number): Promise<unknown> {
    const { response, timeout } = await this.request(path, query, body, body ? 'POST' : 'GET', timeoutMs);
    const stream = limitBody(response);
    try {
      return await new Response(stream).json();
    } catch {
      if (timeout.aborted) throw new GatewayTimeoutException('Jellyfin 响应超时');
      throw new BadGatewayException('Jellyfin 返回了无效的响应数据');
    }
  }

  private async post(path: string, query?: Query, body?: ItemDto): Promise<void> {
    const { response } = await this.request(path, query, body, 'POST');
    await response.body?.cancel().catch(() => undefined);
  }

  private async request(path: string, query?: Query, body?: ItemDto, method = 'GET', timeoutMs = 8_000) {
    const { url, apiKey } = this.context.getStore() ?? await this.readConnection();
    const target = new URL(path, url);
    if (query) target.search = new URLSearchParams(query).toString();
    const timeout = AbortSignal.timeout(timeoutMs);
    let response: Response;
    try {
      response = await fetch(target, {
        method, redirect: 'error', signal: timeout,
        headers: { 'X-Emby-Token': apiKey, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      if (timeout.aborted) throw new GatewayTimeoutException('Jellyfin 响应超时');
      throw new BadGatewayException('暂时无法连接 Jellyfin');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 404) throw new NotFoundException('Jellyfin 资源不存在');
      if (response.status === 401 || response.status === 403) throw new BadGatewayException('Jellyfin 拒绝访问，请检查 API Key');
      throw new BadGatewayException('Jellyfin 暂时无法处理请求');
    }
    return { response, timeout };
  }
}
