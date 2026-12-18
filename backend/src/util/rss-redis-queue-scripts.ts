// Redis 的时钟负责租约和限速，以免不同执行进程的时钟偏差放行旧令牌。
const clock = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
`;

// KEYS: 待执行集合、租约集合、任务哈希、序号、上次提交时间。
export const enqueueRssJob = `
local existing = redis.call('HGET', KEYS[3], 'queueMember')
if existing then
  if redis.call('ZSCORE', KEYS[2], ARGV[1]) then return 0 end
  if redis.call('ZSCORE', KEYS[1], existing) then
    if ARGV[4] == '1' or (ARGV[4] == 'files' and redis.call('HGET', KEYS[3], 'phase') == 'awaiting_add') then
      redis.call('HSET', KEYS[3], 'phase', ARGV[2], 'probes', 0, 'message', '')
      redis.call('ZADD', KEYS[1], ARGV[3], existing)
    end
    return 0
  end
  redis.call('HDEL', KEYS[3], 'leaseToken')
  redis.call('ZADD', KEYS[1], ARGV[3], existing)
  return 1
end
local seq = redis.call('INCR', KEYS[4])
local member = string.format('%016.0f', seq) .. ':' .. ARGV[1]
redis.call('HSET', KEYS[3], 'queueMember', member, 'phase', ARGV[2],
  'attempts', 0, 'probes', 0, 'message', '')
redis.call('ZADD', KEYS[1], ARGV[3], member)
return 1
`;

// 首次确认哈希后记录检查起点，重复通知和租约重领沿用同一个时间窗口。
export const rssFileCheckWindow = clock + `
redis.call('HSETNX', KEYS[1], 'hashBoundAt', now)
local bound = tonumber(redis.call('HGET', KEYS[1], 'hashBoundAt'))
return {bound, now}
`;

export const peekRssJob = clock + `
local expired = redis.call('ZRANGE', KEYS[2], '-inf', now, 'BYSCORE', 'LIMIT', 0, 1)
if #expired > 0 then return {expired[1], ''} end
local due = redis.call('ZRANGE', KEYS[1], '-inf', now, 'BYSCORE', 'LIMIT', 0, 1)
if #due == 0 then return {} end
return {string.sub(due[1], 18), due[1]}
`;

export const claimRssJob = clock + `
local member = redis.call('HGET', KEYS[3], 'queueMember')
if ARGV[2] == '' then
  local expiry = redis.call('ZSCORE', KEYS[2], ARGV[1])
  if not expiry or tonumber(expiry) > now then return {} end
  if not member then redis.call('ZREM', KEYS[2], ARGV[1]); return {} end
else
  local due = redis.call('ZSCORE', KEYS[1], ARGV[2])
  if not due or tonumber(due) > now or redis.call('ZSCORE', KEYS[2], ARGV[1]) then return {} end
  if member ~= ARGV[2] then redis.call('ZREM', KEYS[1], ARGV[2]); return {} end
end
redis.call('ZREM', KEYS[1], member)
redis.call('ZADD', KEYS[2], now + tonumber(ARGV[4]), ARGV[1])
redis.call('HSET', KEYS[3], 'leaseToken', ARGV[3])
return redis.call('HMGET', KEYS[3], 'phase', 'attempts', 'probes', 'message')
`;

const ownership = clock + `
local expiry = redis.call('ZSCORE', KEYS[2], ARGV[1])
local owns = expiry and tonumber(expiry) > now and redis.call('HGET', KEYS[3], 'leaseToken') == ARGV[2]
`;

export const renewRssJob = ownership + `
if not owns then return 0 end
redis.call('ZADD', KEYS[2], now + tonumber(ARGV[3]), ARGV[1])
return 1
`;

export const rescheduleRssJob = ownership + `
if not owns then return 0 end
local member = redis.call('HGET', KEYS[3], 'queueMember')
local phase = redis.call('HGET', KEYS[3], 'phase')
redis.call('HSET', KEYS[3], 'phase', ARGV[4], 'message', ARGV[5])
redis.call('HDEL', KEYS[3], 'leaseToken')
if phase ~= ARGV[4] then redis.call('HSET', KEYS[3], 'probes', 0) end
if ARGV[6] == '1' then redis.call('HINCRBY', KEYS[3], 'probes', 1) end
redis.call('ZREM', KEYS[2], ARGV[1])
local due = ARGV[3] == '+inf' and '+inf' or now + tonumber(ARGV[3])
redis.call('ZADD', KEYS[1], due, member)
return 1
`;

export const removeRssJob = ownership + `
if ARGV[2] ~= '' and not owns then return 0 end
local member = redis.call('HGET', KEYS[3], 'queueMember')
if member then redis.call('ZREM', KEYS[1], member) end
redis.call('ZREM', KEYS[2], ARGV[1])
return redis.call('DEL', KEYS[3])
`;

export const reserveRssAddition = ownership + `
if not owns then return -1 end
local interval = tonumber(ARGV[3])
local last = redis.call('GET', KEYS[5])
-- Redis 重建时，先等待完整间隔再允许首次下发。
if not last and interval > 0 then
  redis.call('SET', KEYS[5], now)
  return now + interval
end
if last and tonumber(last) + interval > now then return tonumber(last) + interval end
redis.call('SET', KEYS[5], now)
redis.call('HINCRBY', KEYS[3], 'attempts', 1)
return 0
`;

export const readRssJob = `
local member = redis.call('HGET', KEYS[3], 'queueMember')
if not member then return {} end
local task = redis.call('HMGET', KEYS[3], 'phase', 'message')
return {task[1], task[2], redis.call('ZSCORE', KEYS[1], member) or ''}
`;
