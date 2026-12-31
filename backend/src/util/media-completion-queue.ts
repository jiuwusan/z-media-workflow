export const completionJobsKey = 'media-recognition:completion:jobs';
export const completionDueKey = 'media-recognition:completion:due';
export const manualDueKey = 'media-recognition:completion:manual-due';
export const completionHistoryKey = 'media-recognition:completion:history';
export const completionDoneKey = 'media-recognition:completion:done:';
export const categoryRelocationsKey = 'media-recognition:category-relocations';

/** 规则修改 qb_category 触发 Auto TMM 目录迁移后，供媒体识别检查统一清理旧条目与刷新新库的快照记录。 */
export interface CategoryRelocationRecord {
  torrentHash: string;
  ruleId: string;
  oldLibraryId: string;
  newLibraryId: string;
  oldSavePath: string;
  oldContentPath: string;
  updatedAt: string;
}

/** 库级任务共用的 Redis 执行锁。 */
export function mediaRecognitionLibraryLock(libraryId: string): string {
  return 'media-recognition:lock:' + libraryId;
}

/** 区分条目级手动提交和以种子哈希为标识的完成通知。 */
export function manualRecognitionMember(libraryId: string, itemId: string): string {
  return `manual:${libraryId}:${itemId}`;
}

/** 原子保留 RSS 通知，同时为完成通知登记独立的媒体识别任务。 */
export const receiveTorrentEvent = `
redis.call('HSETNX', KEYS[1], ARGV[1], ARGV[2])
if ARGV[3] ~= '' and redis.call('EXISTS', KEYS[4]) == 0
    and redis.call('HSETNX', KEYS[2], ARGV[3], ARGV[4]) == 1 then
  redis.call('ZADD', KEYS[3], ARGV[5], ARGV[3])
end
return 1
`;

/** 读取一项到期任务，任务留在 Redis，只有完成或延后才更新。 */
export const nextMediaCompletion = `
local due = redis.call('ZRANGE', KEYS[2], '-inf', ARGV[1], 'BYSCORE', 'LIMIT', 0, 1)
if #due == 0 then return false end
local value = redis.call('HGET', KEYS[1], due[1])
if not value then redis.call('ZREM', KEYS[2], due[1]) end
return value
`;

/** 保存任务阶段和下一次执行时间。 */
export const scheduleMediaCompletion = `
redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
redis.call('ZADD', KEYS[2], ARGV[3], ARGV[1])
`;

/** 记录结果并在短时间内去重迟到的重复完成通知。 */
export const finishMediaCompletion = `
redis.call('SET', KEYS[4], '1', 'EX', 600)
redis.call('HDEL', KEYS[1], ARGV[1])
redis.call('ZREM', KEYS[2], ARGV[1])
redis.call('LPUSH', KEYS[3], ARGV[2])
redis.call('LTRIM', KEYS[3], 0, 99)
`;
