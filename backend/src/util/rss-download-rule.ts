import { BadRequestException } from '@nestjs/common';
import type { RssDownloadRule } from '../model/rss-download-rule.entity';
import type {
  RssDownloadRuleInput,
  RssDownloadRuleItem,
  RssRuleFeedRef,
  RssRuleLibraryType,
  RssRuleResourceType,
  RssRuleSelectedOptions,
} from '../model/rss-download-rule.model';
import { technicalCategories } from '../model/rss-media.model';
import type { TechnicalCategory, TechnicalOption } from '../model/rss-media.model';
import { jellyfinId } from '../service/jellyfin.service';
import {
  defaultRetentionDays,
  maxAllowedReleaseYear,
  maxRetentionDays,
  minAllowedReleaseYear,
  parseVarietyMode,
} from './rss-download-match';
import { isJsonObject } from './rss-items';

const controlCharPattern = /[\u0000-\u001f\u007f]/u;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const validResourceTypes = new Set<RssRuleResourceType>(['series', 'variety', 'movie', 'av']);
const categoryLabels: Record<TechnicalCategory, string> = {
  resolution: '分辨率',
  videoCodec: '视频编码',
  audioCodec: '音频编码',
  releaseGroup: '压制组',
  dynamicRange: '动态范围',
};

/** 校验不含控制字符的单行文本并裁剪首尾空白。 */
function cleanText(value: unknown, maxLength: number, label: string, allowEmpty = false): string {
  if (typeof value !== 'string' || controlCharPattern.test(value)) {
    throw new BadRequestException(`${label}格式无效`);
  }
  const trimmed = value.trim();
  if ((!allowEmpty && !trimmed) || trimmed.length > maxLength) {
    throw new BadRequestException(allowEmpty ? `${label}长度不能超过 ${maxLength} 字符` : `请填写有效的${label}`);
  }
  return trimmed;
}

/** 解析非必填关键词或屏蔽词列表，同时兼容字符串数组与换行分隔文本，保持原始大小写。 */
function parseWordList(value: unknown, label: string): string[] {
  if (value === undefined || value === null) return [];
  let rawItems: unknown[];
  if (typeof value === 'string') {
    if (value.length > 32000) throw new BadRequestException(`${label}内容过长`);
    rawItems = value.split(/\r\n|\n|\r/u);
  } else if (Array.isArray(value)) {
    rawItems = value;
  } else {
    throw new BadRequestException(`${label}格式无效`);
  }
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of rawItems) {
    if (typeof item !== 'string' || controlCharPattern.test(item)) {
      throw new BadRequestException(`${label}包含无效项`);
    }
    const word = item.trim();
    if (!word) continue;
    if (word.length > 128) throw new BadRequestException(`${label}单项最多 128 字符`);
    if (!seen.has(word)) {
      seen.add(word);
      result.push(word);
    }
  }
  if (result.length > 200) throw new BadRequestException(`${label}最多配置 200 项`);
  return result;
}

/** 校验显式绑定的 RSS 订阅源列表，至少包含 1 个有效订阅源并按 uid 去重。 */
function parseRuleFeeds(value: unknown): RssRuleFeedRef[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 200) {
    throw new BadRequestException('请至少选择 1 个 RSS 订阅源');
  }
  const feeds: RssRuleFeedRef[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isJsonObject(entry)) throw new BadRequestException('RSS 订阅源格式无效');
    const uid = cleanText(entry.uid, 255, 'RSS 订阅源标识');
    const name = cleanText(entry.name, 255, 'RSS 订阅源名称');
    if (name.includes('\\')) throw new BadRequestException('RSS 订阅源仅支持根目录订阅');
    if (!seen.has(uid)) {
      seen.add(uid);
      feeds.push({ uid, name });
    }
  }
  if (!feeds.length) throw new BadRequestException('请至少选择 1 个 RSS 订阅源');
  return feeds;
}

/** 校验资源类型数组本身为合法非空枚举值集合。 */
function parseResourceTypes(value: unknown): RssRuleResourceType[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 4) {
    throw new BadRequestException('请选择有效的 RSS 资源类型');
  }
  const result: RssRuleResourceType[] = [];
  const seen = new Set<RssRuleResourceType>();
  for (const entry of value) {
    if (typeof entry !== 'string' || !validResourceTypes.has(entry as RssRuleResourceType)) {
      throw new BadRequestException('RSS 资源类型无效');
    }
    const typed = entry as RssRuleResourceType;
    if (!seen.has(typed)) {
      seen.add(typed);
      result.push(typed);
    }
  }
  return result;
}

/** 解析单条规则在五类媒体技术参数上的已选有序标签数组（去重但严格保留原始先后顺序以决定版本择优优先级，空数组自动省略）。 */
function parseSelectedOptions(value: unknown): RssRuleSelectedOptions {
  if (value === undefined || value === null) return {};
  if (!isJsonObject(value)) throw new BadRequestException('媒体技术参数格式无效');
  const selected: RssRuleSelectedOptions = {};
  for (const category of technicalCategories) {
    const raw = value[category];
    if (raw === undefined) continue;
    if (!Array.isArray(raw) || raw.length > 500) {
      throw new BadRequestException(`${categoryLabels[category]}选项格式无效`);
    }
    const items = [...new Set(raw.map(item => cleanText(item, 255, categoryLabels[category])))];
    if (items.length) selected[category] = items;
  }
  return selected;
}

/** 解析并校验新建或更新下载规则的基础字段格式。 */
export function parseRssDownloadRuleInput(value: unknown): RssDownloadRuleInput {
  if (!isJsonObject(value)) throw new BadRequestException('下载规则参数格式无效');
  const name = cleanText(value.name, 128, '规则名称');
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') {
    throw new BadRequestException('规则启用开关格式无效');
  }
  const enabled = value.enabled ?? true;
  const normalizedLibraryId = jellyfinId(value.jellyfinLibraryId);
  if (!normalizedLibraryId) throw new BadRequestException('请选择有效的 Jellyfin 媒体库');
  const jellyfinLibraryName = value.jellyfinLibraryName === undefined || value.jellyfinLibraryName === null
    ? undefined
    : cleanText(value.jellyfinLibraryName, 255, 'Jellyfin 媒体库名称');
  const resourceTypes = parseResourceTypes(value.resourceTypes);
  const feeds = parseRuleFeeds(value.feeds);
  const qbCategory = cleanText(value.qbCategory, 255, 'qBittorrent 保存分类');
  const selectedOptions = parseSelectedOptions(value.selectedOptions);
  const requiredKeywords = parseWordList(value.requiredKeywords, '必含关键词');
  const blockedWords = parseWordList(value.blockedWords, '规则附加屏蔽词');

  let minReleaseYear: number | null = null;
  if (value.minReleaseYear !== undefined && value.minReleaseYear !== null) {
    if (typeof value.minReleaseYear !== 'number' || !Number.isInteger(value.minReleaseYear)
      || value.minReleaseYear < minAllowedReleaseYear || value.minReleaseYear > maxAllowedReleaseYear) {
      throw new BadRequestException(`最低发行年份必须为 ${minAllowedReleaseYear} 至 ${maxAllowedReleaseYear} 的整数`);
    }
    minReleaseYear = value.minReleaseYear;
  }

  const varietyMode = parseVarietyMode(value.varietyMode);
  let retentionDays = defaultRetentionDays;
  if (value.retentionDays !== undefined) {
    if (typeof value.retentionDays !== 'number' || !Number.isInteger(value.retentionDays)
      || value.retentionDays < 1 || value.retentionDays > maxRetentionDays) {
      throw new BadRequestException(`完结保留天数必须为 1 至 ${maxRetentionDays} 的整数`);
    }
    retentionDays = value.retentionDays;
  }

  return {
    name,
    enabled,
    jellyfinLibraryId: normalizedLibraryId,
    jellyfinLibraryName,
    resourceTypes,
    feeds,
    qbCategory,
    selectedOptions,
    requiredKeywords,
    blockedWords,
    minReleaseYear,
    varietyMode,
    retentionDays,
  };
}

/** 结合权威 Jellyfin 媒体库类型与当前全局技术参数字典做跨字段业务约束校验与归一化。 */
export function validateRuleAgainstContext(
  input: RssDownloadRuleInput,
  libraryType: RssRuleLibraryType,
  existingOptions: Array<Pick<TechnicalOption, 'category' | 'value'>>,
): RssDownloadRuleInput {
  if (libraryType === 'series') {
    if (input.resourceTypes.some(type => type !== 'series' && type !== 'variety')) {
      throw new BadRequestException('剧集库仅支持选择剧集或综艺资源类型');
    }
  } else if (libraryType === 'movie') {
    if (input.resourceTypes.some(type => type !== 'movie' && type !== 'av')) {
      throw new BadRequestException('电影库仅支持选择电影或成人(AV)资源类型');
    }
    if (input.resourceTypes.length !== 1) {
      throw new BadRequestException('电影库规则不支持同时混选电影与成人(AV)，请二选一单选');
    }
  } else {
    throw new BadRequestException('不支持的 Jellyfin 媒体库类型');
  }

  const available = new Set(
    existingOptions
      .filter(option => option.category !== 'blockedWord')
      .map(option => `${option.category}:${option.value}`),
  );
  let selectedCount = 0;
  for (const category of technicalCategories) {
    const items = input.selectedOptions[category] ?? [];
    for (const item of items) {
      if (!available.has(`${category}:${item}`)) {
        throw new BadRequestException('媒体技术参数已变化，请刷新后重新选择');
      }
      selectedCount++;
    }
  }

  const isAvOnly = input.resourceTypes.length === 1 && input.resourceTypes[0] === 'av';
  if (!isAvOnly && selectedCount === 0) {
    throw new BadRequestException('当前资源类型至少需要勾选 1 项媒体技术参数');
  }

  return {
    ...input,
    minReleaseYear: isAvOnly ? null : input.minReleaseYear,
    varietyMode: input.resourceTypes.includes('variety') ? input.varietyMode : 'candidate',
  };
}

/** 校验单条规则快速启停请求。 */
export function parseRuleStateInput(value: unknown): { enabled: boolean } {
  if (!isJsonObject(value) || typeof value.enabled !== 'boolean') {
    throw new BadRequestException('规则启用状态参数无效');
  }
  return { enabled: value.enabled };
}

/** 校验批量排序请求，要求为非空且不重复的规则 UUID 列表。 */
export function parseRuleOrderInput(value: unknown): { ruleIds: string[] } {
  if (!isJsonObject(value) || !Array.isArray(value.ruleIds) || value.ruleIds.length === 0 || value.ruleIds.length > 500) {
    throw new BadRequestException('规则排序参数格式无效');
  }
  const seen = new Set<string>();
  const ruleIds: string[] = [];
  for (const raw of value.ruleIds) {
    if (typeof raw !== 'string' || !uuidPattern.test(raw.trim())) {
      throw new BadRequestException('规则排序包含无效的规则标识');
    }
    const normalized = raw.trim().toLowerCase();
    if (seen.has(normalized)) {
      throw new BadRequestException('规则排序列表不能包含重复的规则标识');
    }
    seen.add(normalized);
    ruleIds.push(normalized);
  }
  return { ruleIds };
}

/** 将数据库实体转换为对外一致返回的规则对象。 */
export function formatRssDownloadRuleItem(row: RssDownloadRule): RssDownloadRuleItem {
  return {
    id: row.id,
    name: row.name,
    enabled: Boolean(row.enabled),
    sortOrder: row.sortOrder,
    jellyfinLibraryId: row.jellyfinLibraryId,
    jellyfinLibraryName: row.jellyfinLibraryName,
    jellyfinLibraryType: row.jellyfinLibraryType,
    resourceTypes: Array.isArray(row.resourceTypes) ? [...row.resourceTypes] : [],
    feeds: Array.isArray(row.feeds) ? row.feeds.map(feed => ({ uid: feed.uid, name: feed.name })) : [],
    qbCategory: row.qbCategory,
    selectedOptions: isJsonObject(row.selectedOptions) ? { ...row.selectedOptions } : {},
    requiredKeywords: Array.isArray(row.requiredKeywords) ? [...row.requiredKeywords] : [],
    blockedWords: Array.isArray(row.blockedWords) ? [...row.blockedWords] : [],
    minReleaseYear: row.minReleaseYear ?? null,
    varietyMode: row.varietyMode,
    retentionDays: row.retentionDays,
    createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
    updatedAt: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : String(row.updatedAt),
  };
}
