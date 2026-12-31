const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { test } = require('node:test');
const { QBittorrentDownloadClient } = require('../src/service/qbittorrent-download.service.ts');
const { RssDownloadQueueService } = require('../src/service/rss-download-queue.service.ts');
const { RssDownloadSyncService } = require('../src/service/rss-download-sync.service.ts');
const { episodeSaveDirectoryName, extractTorrentRootDir, planEpisodeDirectoryRename, planSeasonDirectoryRename, planTorrentFiles, hasExpectedFilePriorities } = require('../src/util/rss-download-files.ts');
const { inferManualTvRecordType, manualMovieSelection, manualTorrentSelection, observedTorrentStatus, resolveManualCategoryRule } = require('../src/util/rss-torrent-sync.ts');

function file(index, name, priority = 1) { return { index, name, priority }; }
const recordId = 'ae7b923a-1a22-4d47-aa76-cad645773f4a';

test('the overlapping B torrent keeps only episode 07 and excludes non-video and built-in extra/sample files when enabled', () => {
  const files = [file(8,'root/Show.S01E05.mkv'),file(15,'root/Show.S01E06.mkv'),file(21,'root/Show.S01E07.mkv'),
    file(22,'root/Show.S01E07.ass'),file(25,'root/Show.S01E07.Sample.mp4')];
  const result = planTorrentFiles(files,{seasonNumber:1,episodes:'07',type:'episode'}, true);
  assert.deepEqual(result,{enabled:[21],disabled:[8,15,22,25],episodes:'07'});
  assert.equal(hasExpectedFilePriorities(files,result.enabled),false);
  assert.equal(hasExpectedFilePriorities(files.map(entry=>({...entry,priority:entry.index===21?1:0})),result.enabled),true);
});

test('ambiguous mappings cannot start and physical files shared by wanted and unwanted episodes stay excluded', () => {
  assert.throws(()=>planTorrentFiles([file(0,'Show.S01E06-E07.mkv')],{seasonNumber:1,episodes:'07',type:'episode'}),/唯一/);
  assert.throws(()=>planTorrentFiles([file(9,'Show.S01E07.mkv'),file(13,'Show.EP07.mp4')],{seasonNumber:1,episodes:'07',type:'episode'}),/唯一/);
  assert.throws(()=>planTorrentFiles([file(14,'Show.2160p.2026.mkv')],{seasonNumber:1,episodes:'07',type:'episode'}),/唯一/);
  assert.throws(()=>planTorrentFiles([file(1,'Show.S02E07.mkv')],{seasonNumber:1,episodes:'07',type:'episode'}),/唯一/);
});

test('excludeExtraVideos switch controls built-in trailer/sample/extra filtering while always excluding non-video files', () => {
  const withSample = [file(4,'Show.S01E01.mkv'),file(5,'Show.S01E02.mkv'),file(8,'Show.S01E02.sample.mkv'),file(9,'Show.S01E02.srt')];
  assert.deepEqual(planTorrentFiles(withSample,{seasonNumber:1,episodes:'',type:'season'}, true),
    {enabled:[4,5],disabled:[8,9],episodes:'01,02'});
  // 关闭非正片过滤后，sample 视频参与选集并与正片 S01E02 冲突，但非视频 .srt 仍被排除。
  assert.throws(()=>planTorrentFiles(withSample,{seasonNumber:1,episodes:'',type:'season'}, false), /唯一/);

  const extraNamedShow = [file(1,'Extra.S01E01.mkv'),file(2,'Extra.S01E01.ass'),file(3,'Sample.S01E02.mkv')];
  assert.throws(()=>planTorrentFiles(extraNamedShow,{seasonNumber:1,episodes:'',type:'season'}, true), /唯一/);
  assert.deepEqual(planTorrentFiles(extraNamedShow,{seasonNumber:1,episodes:'',type:'season'}, false),
    {enabled:[1,3],disabled:[2],episodes:'01,02'});
  assert.equal(manualTorrentSelection(extraNamedShow, '01', true), undefined);
  assert.deepEqual(manualTorrentSelection(extraNamedShow, '01', false), { torrentFiles: [1, 3], episodes: '01,02' });
});

test('selects the overlap when a torrent lists different episodes from its title', () => {
  const files = [file(4,'Show.S01E04.mkv'),file(6,'Show.S01E06.mkv'),file(7,'Show.S01E07.mkv')];
  for (const type of ['episode','season']) {
    assert.deepEqual(planTorrentFiles(files,{seasonNumber:1,episodes:'05,06,07',type}),
      {enabled:[6,7],disabled:[4],episodes:'06,07'});
  }
});

async function queueHarness(t) {
  const settings = { enabled:true, queueAddIntervalSeconds:10 };
  const torrent = {hash:'a'.repeat(40),tags:'',state:'stoppedDL',category:'episodes',progress:0};
  const files = [file(8,'North.Shore.S01E05.mkv'),file(15,'North.Shore.S01E06.mkv'),file(21,'North.Shore.S01E07.mkv')];
  const requests = [];
  const remote = { metadata: true, dropAddReply: false, ignorePriority: false, rejectAdd: false, asyncReply: false, directHash: false, failDeleteTag: false,
    episodesAtStart: undefined, failSelectionWrite: false, rejectRenameStatus: null, deferRenameApply: false, pendingRename: null };
  const checks = [];
  const readTags = () => torrent.tags.split(',').map(tag => tag.trim()).filter(Boolean);
  const mock = createServer(async (req,res) => {
    const url = new URL(req.url,'http://127.0.0.1');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const json = value => res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(value));
    switch (url.pathname) {
      case '/qbt/api/v2/app/version': return res.end('v5.2.3');
      case '/qbt/api/v2/torrents/categories': return json({ episodes: {name:'episodes'}, seasons: {name:'seasons'}, movies: {name:'movies'} });
      case '/qbt/api/v2/torrents/info':
        if (url.searchParams.has('hashes')) checks.push('info');
        return json(torrent.tags && (readTags().includes(url.searchParams.get('tag')) || url.searchParams.get('hashes') === torrent.hash) ? [torrent] : []);
      case '/qbt/api/v2/torrents/tags': return json(readTags());
      case '/qbt/api/v2/torrents/add': {
        const request = new Request('http://127.0.0.1', {method:'POST',headers:{'Content-Type':req.headers['content-type']},body:raw});
        const fields = Object.fromEntries(await request.formData());
        requests.push({ action:'add', ...fields });
        if (remote.rejectAdd) return res.end('Fails.');
        torrent.tags = fields.tags;
        if (remote.dropAddReply) { res.destroy(); return; }
        if (remote.asyncReply) return res.writeHead(202,{'Content-Type':'application/json'}).end(JSON.stringify({
          added_torrent_ids: [], failure_count: 0, pending_count: 1, success_count: 0,
        }));
        if (remote.directHash) return json({added_torrent_ids:[torrent.hash],failure_count:0,pending_count:0,success_count:1});
        return res.end('Ok.');
      }
      case '/qbt/api/v2/torrents/addTags': {
        const fields = new URLSearchParams(raw.toString());
        assert.equal(fields.get('hashes'),torrent.hash);
        assert.equal(row.torrentHash,torrent.hash);
        const tag = fields.get('tags');
        requests.push({action:'addTags',tag});
        torrent.tags = [...new Set([...readTags(),tag])].join(',');
        return res.end();
      }
      case '/qbt/api/v2/torrents/deleteTags': {
        if (remote.failDeleteTag) return res.writeHead(503).end();
        const tag = new URLSearchParams(raw.toString()).get('tags');
        requests.push({action:'deleteTags',tag});
        torrent.tags = readTags().filter(existing=>existing!==tag).join(',');
        return res.end();
      }
      case '/qbt/api/v2/torrents/files': checks.push('files'); return json(remote.metadata ? files : []);
      case '/qbt/api/v2/torrents/renameFolder': {
        const fields = new URLSearchParams(raw.toString());
        const oldPath = fields.get('oldPath');
        const newPath = fields.get('newPath');
        requests.push({ action: 'renameFolder', hash: fields.get('hash'), oldPath, newPath });
        if (remote.rejectRenameStatus) return res.writeHead(remote.rejectRenameStatus).end();
        const apply = () => {
          for (const entry of files) {
            if (entry.name.startsWith(oldPath + '/')) entry.name = newPath + entry.name.slice(oldPath.length);
          }
          if (torrent.content_path && torrent.content_path.endsWith('/' + oldPath)) {
            torrent.content_path = torrent.content_path.slice(0, -oldPath.length) + newPath;
          }
        };
        if (remote.deferRenameApply) remote.pendingRename = apply;
        else apply();
        return res.end();
      }
      case '/qbt/api/v2/torrents/renameFile': {
        const fields = new URLSearchParams(raw.toString());
        const oldPath = fields.get('oldPath');
        const newPath = fields.get('newPath');
        requests.push({ action: 'renameFile', hash: fields.get('hash'), oldPath, newPath });
        if (remote.rejectRenameStatus) return res.writeHead(remote.rejectRenameStatus).end();
        const apply = () => {
          for (const entry of files) {
            if (entry.name === oldPath) entry.name = newPath;
          }
          const dir = newPath.includes('/') ? newPath.slice(0, newPath.indexOf('/')) : '';
          if (dir && torrent.save_path && torrent.content_path) {
            torrent.content_path = torrent.save_path.replace(/\/+$/u, '') + '/' + dir;
          }
        };
        if (remote.deferRenameApply) remote.pendingRename = apply;
        else apply();
        return res.end();
      }
      case '/qbt/api/v2/torrents/stop':
        requests.push({ action:'stop' });
        torrent.state = 'stoppedDL';
        return res.end();
      case '/qbt/api/v2/torrents/filePrio': {
        const fields = new URLSearchParams(raw.toString());
        requests.push({ action:'filePrio', ...Object.fromEntries(fields) });
        const ids = fields.get('id').split('|').map(Number);
        if (!remote.ignorePriority) for (const entry of files) if (ids.includes(entry.index)) entry.priority = Number(fields.get('priority'));
        if (remote.stateAfterSelection && fields.get('priority') === '1') torrent.state = remote.stateAfterSelection;
        return res.end();
      }
      case '/qbt/api/v2/torrents/start':
        remote.episodesAtStart = row.episodes;
        requests.push({ action:'start' });
        torrent.state = 'downloading';
        torrent.progress = 0.3;
        return res.end();
      default: return res.writeHead(404).end();
    }
  });
  await new Promise(resolve => mock.listen(0,'127.0.0.1',resolve));
  t.after(() => new Promise(resolve => { mock.closeAllConnections(); mock.close(resolve); }));
  const qb = new QBittorrentDownloadClient('http://127.0.0.1:' + mock.address().port + '/qbt','mock-key');
  const rule = {
    id: 'rule-default',
    name: '默认规则',
    qbCategory: 'episodes',
    retentionDays: 60,
    jellyfinLibraryId: 'a'.repeat(32),
    jellyfinLibraryName: '剧集',
  };
  const row = { id:recordId,mediaId:'media',media:{id:'media',ruleId:rule.id,name:'North Shore',nameZh:null,seasonNumber:1,releaseYear:null,mixedDir:null},
    type:'episode',episodes:'07',rssName:'Feed',source:'rss',
    torrentURL:'https://example.invalid/b.torrent',torrentHash:null,torrentFiles:null,status:'pending',message:null };
  const rows = [row];
  const mediaUpdates = [];
  const jobs = new Map();
  const redisClock = { last: null, now: 0 };
  let nextId;
  const queueStore = {
    async claim() {
      const job = [...jobs.values()].find(entry => (!nextId || entry.id === nextId) && entry.due <= redisClock.now);
      return job ?? null;
    },
    async fileCheckWindow(id) {
      const job = jobs.get(id);
      job.hashBoundAt ??= redisClock.now;
      const firstCheckAt = job.hashBoundAt + 5000;
      return { firstCheckAt, waitMs: firstCheckAt - redisClock.now, remainingMs: job.hashBoundAt + 300000 - redisClock.now };
    },
    async renew() { return true; },
    async reserveAddition(lease, interval) {
      const now = Date.now();
      if (redisClock.last !== null && redisClock.last + interval > now) return redisClock.last + interval;
      redisClock.last = now;
      lease.attempts++;
      return 0;
    },
    async finish({id}) { jobs.delete(id); return true; },
    async reschedule(lease, next) {
      Object.assign(lease, { ...next, due: next.delayMs === '+inf' ? Infinity : redisClock.now + next.delayMs,
        probes: lease.probes + Number(next.probe ?? false) });
      return true;
    },
    async view(id) { return jobs.get(id); },
  };
  const repository = {
    find: async () => rows,
    findOne: async ({where}) => structuredClone(rows.find(record=>record.id===where.id) ?? null),
    findOneBy: async ({id}) => rows.find(record=>record.id===id) ?? null,
    existsBy: async ({torrentHash}) => rows.some(record => record.torrentHash === torrentHash),
    update: async (criteria, changes) => {
      if (remote.failSelectionWrite && Object.hasOwn(changes,'episodes')) return {affected:0};
      const record = rows.find(entry => entry.id === criteria.id && (!criteria.status || entry.status === criteria.status));
      if (!record) return {affected:0};
      Object.assign(record,structuredClone(changes));
      return {affected:1};
    },
  };
  const mediaRepository = {
    findOneBy: async ({ id }) => rows.find(record => record.media?.id === id)?.media ?? null,
    update: async (criteria, changes) => {
      const target = rows.find(record => record.media?.id === criteria.id)?.media;
      if (!target) return { affected: 0 };
      if (Object.hasOwn(criteria, 'mixedDir') && target.mixedDir != null) return { affected: 0 };
      Object.assign(target, structuredClone(changes));
      mediaUpdates.push({ id: target.id, ...changes });
      return { affected: 1 };
    },
  };
  const ruleRepository = {
    find: async () => [rule],
    findOneBy: async ({ id }) => (id === rule.id ? rule : null),
  };
  const restart = () => new RssDownloadQueueService(
    {
      withAdvisoryLock: async (_key,work)=>work(),
      getRepository: async entity => entity?.name === 'RssMedia'
        ? mediaRepository
        : entity?.name === 'RssDownloadRule'
          ? ruleRepository
          : repository,
    },
    {get:async()=>settings},
    {snapshot:async()=>({settings,options:[]})},
    {connect:async()=>qb},
    {getMany:async()=>new Map()},
    {queue:queueStore},
  );
  const queue = restart();
  function ready(target) {
    let job = jobs.get(target.id);
    if (!job) {
      job = { id:target.id, attempts:0, probes:0 };
      jobs.set(target.id, job);
    }
    job.delayMs = 0;
    job.due = redisClock.now;
  }
  ready(row);
  return { queue, restart, rule, row, rows, mediaUpdates, torrent, files, remote, requests, checks, settings, qb, redisClock, jobs,
    next: async (target=row) => {
      ready(target);
      redisClock.now += 5000;
      nextId = target.id;
      try { return await queue.runOnce(); }
      finally { nextId = undefined; }
    },
    advance: ms => { redisClock.now += ms; },
    callback: () => {
      row.torrentHash = torrent.hash;
      ready(row);
      const job = jobs.get(row.id);
      job.hashBoundAt ??= redisClock.now;
      job.due = job.hashBoundAt + 5000;
    },
  };
}

test('an ambiguous add waits for its callback, then verifies files before starting', async t => {
  const h = await queueHarness(t);
  h.remote.dropAddReply = true;
  await h.queue.runOnce();
  assert.equal(h.row.status,'submitting');
  assert.equal(h.jobs.get(h.row.id).delayMs, '+inf');
  assert.equal(h.requests[0].stopped,'true');
  assert.equal(h.requests[0].tags,'rss-' + h.row.id);
  assert.equal(h.requests[0].urls,'https://example.invalid/b.torrent');
  assert.equal(await h.restart().runOnce(), false);
  h.remote.metadata = false;
  h.callback();
  h.advance(5000);
  await h.restart().runOnce();
  assert.deepEqual(h.requests.map(request=>request.action),['add']);
  h.remote.metadata = true;
  await h.next();
  assert.deepEqual(h.row.torrentFiles,[21]);
  assert.deepEqual(h.requests.slice(1).map(request=>request.action),['renameFile','renameFile','renameFile','filePrio','filePrio','addTags','deleteTags','start']);
  await h.next();
  assert.equal(h.row.status,'downloading');
  const [listed] = (await h.queue.list()).items;
  assert.equal(listed.downloadProgress,0.3);
  assert.equal(listed.type,'episode');
  assert.equal(listed.seasonNumber,1);
  assert.equal(listed.torrentHash,h.torrent.hash);
  assert.equal(h.requests.filter(request=>request.action==='add').length,1);
});

test('direct hash waits five seconds, then transient torrent states keep waiting without stopping', async t => {
  const h = await queueHarness(t);
  h.remote.directHash = true;
  await h.queue.runOnce();
  assert.equal(h.row.torrentHash, h.torrent.hash);
  assert.equal(h.jobs.get(h.row.id).delayMs, 5000);
  h.advance(4999);
  assert.equal(await h.restart().runOnce(), false);
  assert.deepEqual(h.checks, []);
  h.torrent.state = 'moving';
  h.advance(1);
  await h.restart().runOnce();
  assert.deepEqual(h.checks, ['info']);
  assert.equal(h.row.status, 'submitting');
  h.torrent.state = 'checkingResumeData';
  h.advance(4999);
  assert.equal(await h.queue.runOnce(), false);
  h.advance(1);
  await h.queue.runOnce();
  assert.deepEqual(h.requests.map(r => r.action), ['add']);
  h.torrent.state = 'stoppedDL';
  h.advance(5000);
  await h.queue.runOnce();
  assert.deepEqual(h.row.torrentFiles, [21]);
  assert.ok(h.requests.some(r => r.action === 'start'));
});

test('file readiness expires five minutes after the hash was bound', async t => {
  const h = await queueHarness(t);
  h.remote.directHash = true;
  h.remote.metadata = false;
  await h.queue.runOnce();
  h.advance(5000);
  await h.queue.runOnce();
  assert.match(h.jobs.get(h.row.id).message, /文件清单/);
  h.advance(294999);
  await h.restart().runOnce();
  assert.equal(h.row.status, 'submitting');
  assert.equal(h.jobs.get(h.row.id).delayMs, 1);
  h.advance(1);
  await h.restart().runOnce();
  assert.equal(h.row.status, 'needs_review');
  assert.match(h.row.message, /超时.*文件清单/);
  assert.deepEqual(h.requests.map(r => r.action), ['add']);
});

test('a task moving after file selection keeps the original readiness deadline', async t => {
  const h = await queueHarness(t);
  h.remote.directHash = true;
  h.remote.stateAfterSelection = 'moving';
  await h.queue.runOnce();
  h.advance(295000);
  await h.queue.runOnce();
  assert.deepEqual(h.row.torrentFiles, [21]);
  assert.equal(h.jobs.get(h.row.id).delayMs, 5000);
  h.advance(5000);
  await h.queue.runOnce();
  assert.equal(h.row.status, 'needs_review');
  assert.match(h.row.message, /超时.*moving/);
  assert.equal(h.requests.some(r => r.action === 'stop' || r.action === 'start'), false);
});

test('a torrent already downloading before file selection still triggers the stop safeguard', async t => {
  const h = await queueHarness(t);
  h.remote.directHash = true;
  await h.queue.runOnce();
  h.torrent.state = 'downloading';
  h.advance(5000);
  await h.queue.runOnce();
  assert.equal(h.row.status, 'needs_review');
  assert.equal(h.torrent.state, 'stoppedDL');
  assert.deepEqual(h.requests.map(r => r.action), ['add', 'stop']);
});

test('HTTP 202 waits for a hash and resumes if temporary tag cleanup fails', async t => {
  const h = await queueHarness(t);
  h.remote.asyncReply = true;
  h.remote.failDeleteTag = true;
  await h.queue.runOnce();
  const temporary = h.requests[0].tags;
  assert.match(temporary,/^rss-[a-f0-9-]{36}$/u);
  assert.equal(h.row.torrentHash,null);
  h.torrent.tags += ',manual';
  h.callback();
  await h.next();
  assert.equal(h.row.torrentHash,h.torrent.hash);
  assert.equal(h.torrent.tags,temporary + ',manual,Feed');
  assert.equal(h.requests.some(request=>request.action==='start'),false);
  h.remote.failDeleteTag = false;
  await h.next();
  await h.next();
  assert.equal(h.row.status,'downloading');
  assert.equal(h.torrent.tags,'manual,Feed');
  assert.equal(h.requests.filter(request=>request.action==='addTags').length,1);
  assert.equal(h.requests.filter(request=>request.action==='add').length,1);
});

test('an outstanding record resumes by its UUID tag without resubmitting', async t => {
  const h = await queueHarness(t);
  const tag = 'rss-' + h.row.id;
  h.row.status = 'submitting';
  h.torrent.tags = tag;
  h.callback();
  await h.next();
  assert.equal(h.row.torrentHash,h.torrent.hash);
  assert.ok(h.requests.some(request=>request.action==='deleteTags' && request.tag===tag));
  assert.equal(h.requests.some(request=>request.action==='add'),false);
  assert.equal(h.row.message,null);
  assert.equal(h.torrent.tags,'Feed');
});

test('a subscription name containing the qBittorrent tag delimiter does not submit a torrent', async t => {
  const h = await queueHarness(t);
  h.row.rssName = 'Feed,Second';
  await h.queue.runOnce();
  assert.equal(h.row.status,'failed');
  assert.match(h.row.message,/单个 qBittorrent 标签/);
  assert.deepEqual(h.requests,[]);
});

test('queue applies the Redis add interval across tasks and never starts on a bad priority readback', async t => {
  const h = await queueHarness(t);
  h.remote.ignorePriority = true;
  await h.queue.runOnce();
  h.callback();
  await h.next();
  assert.equal(h.row.status,'submitting');
  assert.match(h.jobs.get(h.row.id).message,/优先级/);
  assert.equal(h.requests.some(request=>request.action==='start'),false);
  const other = {...h.row,id:'c04ac693-5218-405e-9088-48368bc3657b', status:'pending', torrentHash:null, torrentFiles:null};
  h.rows.push(other);
  await h.next(other);
  assert.equal(h.requests.filter(request=>request.action==='add').length,1);
  h.redisClock.last = Date.now() - 11000;
  await h.next(other);
  assert.equal(h.requests.filter(request=>request.action==='add').length,2);
});

test('an explicit rejection retries the original record and observes the configured interval', async t => {
  const h = await queueHarness(t);
  h.remote.rejectAdd = true;
  await h.queue.runOnce();
  assert.equal(h.row.status,'pending');
  await h.next();
  assert.equal(h.requests.filter(request=>request.action==='add').length,1);
  h.redisClock.last = Date.now() - 11000;
  h.remote.rejectAdd = false;
  await h.next();
  assert.equal(h.requests.filter(request=>request.action==='add').length,2);
  assert.equal(h.requests[0].tags,h.requests[1].tags);
  assert.equal(h.jobs.get(h.row.id).attempts,2);
});

test('writes only the verified overlap before starting and keeps the planned episodes on a failed write', async t => {
  for (const fail of [false,true]) {
    const h = await queueHarness(t);
    h.row.episodes = '05,06,07';
    h.files[0].name = 'North.Shore.S01E04.mkv';
    h.remote.failSelectionWrite = fail;
    await h.queue.runOnce();
    h.callback();
    await h.next();
    assert.equal(h.remote.episodesAtStart,fail ? undefined : '06,07');
    assert.equal(h.row.episodes,fail ? '05,06,07' : '06,07');
    assert.equal(h.files[0].priority,0);
  }
});

test('keeps episodes 05,06,07 and skips extra episode 04 in the file list', async t => {
  const h = await queueHarness(t);
  h.row.episodes = '05,06,07';
  const extraFile = file(4, 'North.Shore.S01E04.mkv');
  h.files.unshift(extraFile);

  await h.queue.runOnce();
  h.callback();
  await h.next();
  assert.equal(extraFile.priority, 0);
  assert.deepEqual(h.files.slice(1).map(entry => entry.priority), [1, 1, 1]);
  assert.equal(h.remote.episodesAtStart, '05,06,07');

  await h.next();
  assert.equal(h.row.status, 'downloading');
  assert.equal(h.row.episodes, '05,06,07');
});

test('stores each available episode in a 200-episode season and skips the missing file', () => {
  const episodes = Array.from({length:200},(_,index)=>String(index+1).padStart(2,'0')).filter(episode=>episode!=='57');
  const files = episodes.map((episode,index)=>file(index,'Series.S01E'+episode+'.mkv'));
  const result = planTorrentFiles(files,{seasonNumber:1,episodes:'',type:'season'});
  assert.equal(result.episodes,episodes.join(','));
  assert.equal(result.enabled.length,199);
});

test('deleting the last season record clears the media flag', async () => {
  const media = {id:'media',type:'season'};
  const records = [
    {id:'first',mediaId:media.id,type:'season',status:'failed',createdAt:new Date('2026-12-01T00:00:00Z')},
    {id:'second',mediaId:media.id,type:'season',status:'added',createdAt:new Date('2026-12-02T00:00:00Z')},
    {id:'episode',mediaId:media.id,type:'episode',status:'added'},
  ];
  const matches = (row, criteria) => Object.entries(criteria).every(([key, value]) =>
    value && typeof value === 'object' && value._type === 'not' ? row[key] !== value.value : row[key] === value);
  const downloads = {
    findOneBy: async criteria=>records.find(row=>matches(row,criteria)),
    delete: async criteria=>records.splice(records.findIndex(row=>matches(row,criteria)),1),
    findOne: async ({where})=>records.filter(row=>matches(row,where)).sort((a,b)=>a.createdAt-b.createdAt)[0],
  };
  const cacheDeletes = [];
  const service = new RssDownloadQueueService(
    {withAdvisoryLock:async(_key,work)=>work(),transaction:async work=>work({getRepository:entity=>{
      if (entity.name==='RssMediaRecord') return downloads;
      if (entity.name==='SystemConfig') return {findOne:async({lock})=>assert.equal(lock.mode,'pessimistic_write')};
      return {update:async({id},fields)=>{assert.equal(id,media.id);Object.assign(media,fields);}};
    }})},
    {},
    {},
    {connect:async()=>{throw new Error('record deletion must not modify qBittorrent');}},
    {delete:async id=>{cacheDeletes.push(id);}},
    {queue:{discard:async () => {}}},
  );
  await service.deleteSeasonRecord('first');
  assert.equal(media.isEnded,true);
  assert.equal(media.endedAt.getTime(),Date.parse('2026-12-02T00:00:00Z'));
  await service.deleteSeasonRecord('second');
  assert.equal(media.isEnded,false);
  assert.equal(media.endedAt,null);
  assert.deepEqual(records.map(row=>row.id),['episode']);
  assert.deepEqual(cacheDeletes,['first','second']);
  await assert.rejects(service.deleteSeasonRecord('episode'),/不存在/);
});

test('lists media ordered by createdAt descending without querying torrents and loads only the selected media records', async () => {
  const media = [
    { id: 'second-season', name: 'Weekend Theater', nameZh: '周末剧场', releaseYear: 2026, seasonNumber: 2,
      createdAt: new Date('2026-12-15T10:30:00.000Z'), isEnded: false, endedAt: null, status: 'active', statusUpdatedAt: null, cleanupNote: null },
    { id: 'first-season', name: 'Weekend Theater', nameZh: '周末剧场', releaseYear: 2026, seasonNumber: 1,
      createdAt: new Date('2026-12-10T08:00:00.000Z'), isEnded: true, endedAt: new Date('2026-12-11T09:00:00.000Z'), status: 'keep_forever',
      statusUpdatedAt: new Date('2026-12-12T00:00:00.000Z'), cleanupNote: null },
  ];
  const downloads = [
    { id: 'episode', mediaId: 'first-season', type: 'episode', episodes: '05,06', title: 'Weekend Theater S01E05-E06 2026', createdAt: new Date('2026-12-12T09:00:00.000Z') },
    { id: 'season', mediaId: 'first-season', type: 'season', episodes: '', title: null, createdAt: new Date('2026-12-11T09:00:00.000Z') },
    { id: 'another-episode', mediaId: 'second-season', type: 'episode', episodes: '01', title: 'Weekend Theater S02E01 2026', createdAt: new Date('2026-12-15T10:30:00.000Z') },
  ];
  const reads = [];
  let mediaFindOptions;
  const service = new RssDownloadQueueService({
    getRepository: async entity => ({
      RssMedia: {
        find: async options => { mediaFindOptions = options; reads.push('media list'); return media; },
        findOneBy: async ({id}) => { reads.push(id); return media.find(row => row.id === id); },
      },
      RssMediaRecord: {
        find: async ({where}) => { reads.push(where); return downloads.filter(row => row.mediaId === where.mediaId); },
      },
    })[entity.name],
  }, {}, {}, { connect: async () => { throw new Error('records without hashes need no qBittorrent lookup'); } },
  { getMany: async ids => { reads.push(ids); return new Map(); } }, {queue:{view:async()=>undefined}});

  const list = await service.listMedia();
  assert.equal(mediaFindOptions.order.createdAt, 'DESC');
  assert.deepEqual(list.items.map(row => [row.id, row.displayName, row.seasonNumber, row.createdAt, row.status, row.isEnded]), [
    ['second-season', '周末剧场', 2, media[0].createdAt, 'active', false],
    ['first-season', '周末剧场', 1, media[1].createdAt, 'keep_forever', true],
  ]);
  assert.deepEqual(reads, ['media list']);
  const records = await service.listMediaRecords('first-season');
  assert.equal(records.media.id, 'first-season');
  assert.equal(records.media.displayName, '周末剧场');
  assert.equal(records.media.status, 'keep_forever');
  assert.equal(records.media.rootDir, null);
  assert.equal(records.media.mixedDir, null);
  assert.equal(records.media.descriptionText, null);
  assert.equal(records.media.descriptionImageCount, 0);
  assert.deepEqual(records.items.map(row => [row.id, row.type, row.seasonNumber, row.title, row.createdAt]), [
    ['episode', 'episode', 1, 'Weekend Theater S01E05-E06 2026', downloads[0].createdAt],
    ['season', 'season', 1, null, downloads[1].createdAt],
  ]);
  assert.deepEqual(reads.slice(1), ['first-season', {mediaId:'first-season'}, ['episode','season']]);
  await assert.rejects(service.listMediaRecords('missing'), /媒体记录不存在/);

  // 验证详情返回 rootDir、mixedDir 与清洗后的 RSS 简介纯文本及海报图片数量。
  media[1].rootDir = '周末剧场.Weekend.Theater.S01.2026';
  media[1].mixedDir = '周末剧场.Weekend.Theater.S01.2026.Mixed';
  media[1].description = '<fieldset>免责声明</fieldset><img src="https://img.example.com/a.jpg" /><p>◎片　名 周末剧场<br/>◎简　介 第一季简介</p>';
  const enriched = await service.listMediaRecords('first-season');
  assert.equal(enriched.media.rootDir, '周末剧场.Weekend.Theater.S01.2026');
  assert.equal(enriched.media.mixedDir, '周末剧场.Weekend.Theater.S01.2026.Mixed');
  assert.match(enriched.media.descriptionText, /周末剧场/);
  assert.match(enriched.media.descriptionText, /第一季简介/);
  assert.doesNotMatch(enriched.media.descriptionText, /免责声明|<p>|<img/i);
  assert.equal(enriched.media.descriptionImageCount, 1);
});

test('toggles keep_forever retention, blocks invalid state transitions, and unblocks media cleanly', async () => {
  const media = new Map([
    ['active-id', { id: 'active-id', status: 'active', statusUpdatedAt: null, cleanupNote: 'old note', isEnded: true, endedAt: new Date('2026-12-01T00:00:00.000Z') }],
    ['cleaned-id', { id: 'cleaned-id', status: 'cleaned', statusUpdatedAt: new Date('2026-12-10T00:00:00.000Z'), cleanupNote: null, isEnded: true, endedAt: new Date('2026-10-01T00:00:00.000Z') }],
    ['blocked-id', { id: 'blocked-id', status: 'blocked', statusUpdatedAt: new Date('2026-12-15T00:00:00.000Z'), cleanupNote: '残留原因', isEnded: false, endedAt: null }],
  ]);
  const mediaRepo = {
    findOneBy: async ({ id }) => media.get(id) ?? null,
    update: async ({ id }, fields) => { Object.assign(media.get(id), fields); },
  };
  const seasonRecords = [];
  const database = {
    withAdvisoryLock: async (_key, work) => work(),
    getRepository: async entity => entity.name === 'RssMedia' ? mediaRepo : assert.fail('unexpected repo ' + entity.name),
    transaction: async work => work({
      getRepository: entity => {
        if (entity.name === 'SystemConfig') return { findOne: async () => ({}) };
        if (entity.name === 'RssMedia') return mediaRepo;
        if (entity.name === 'RssMediaRecord') return { findOne: async ({ where }) => seasonRecords.find(row => row.mediaId === where.mediaId && row.type === 'season') ?? null };
        assert.fail('unexpected repo ' + entity.name);
      },
    }),
  };
  const service = new RssDownloadQueueService(database, {}, {}, {}, {}, {});

  await assert.rejects(() => service.updateMediaRetention('active-id', { keepForever: 'true' }), /参数无效/);
  await assert.rejects(() => service.updateMediaRetention('missing', { keepForever: true }), /不存在/);
  await assert.rejects(() => service.updateMediaRetention('cleaned-id', { keepForever: true }), /已到期删除/);
  await assert.rejects(() => service.updateMediaRetention('blocked-id', { keepForever: true }), /已屏蔽/);

  const kept = await service.updateMediaRetention('active-id', { keepForever: true });
  assert.equal(kept.status, 'keep_forever');
  assert.ok(kept.statusUpdatedAt instanceof Date);
  assert.equal(media.get('active-id').cleanupNote, null);
  assert.equal(media.get('active-id').isEnded, true);

  const restored = await service.updateMediaRetention('active-id', { keepForever: false });
  assert.equal(restored.status, 'active');
  assert.equal(restored.statusUpdatedAt, null);
  assert.equal(media.get('active-id').isEnded, true);

  await assert.rejects(() => service.unblockMedia('active-id'), /未处于屏蔽状态/);
  await assert.rejects(() => service.unblockMedia('missing'), /不存在/);
  const unblocked = await service.unblockMedia('blocked-id');
  assert.deepEqual(unblocked, { id: 'blocked-id', status: 'active', statusUpdatedAt: null, cleanupNote: null, isEnded: false, endedAt: null });
  assert.equal(media.get('blocked-id').status, 'active');
  assert.equal(media.get('blocked-id').cleanupNote, null);
});

test('queue skips pending records belonging to blocked media without touching qBittorrent', async t => {
  const h = await queueHarness(t);
  h.row.media.status = 'blocked';
  await h.next();
  assert.equal(h.row.status, 'skipped');
  assert.match(h.row.message, /已屏蔽/);
  assert.deepEqual(h.requests, []);
});

test('manual torrent import refuses blocked media matched by either name with season and compatible year', async () => {
  const hash = 'b'.repeat(40);
  const manual = new Map([[hash, JSON.stringify({ torrentHash: hash, category: 'episodes', receivedAt: '2026-12-16T00:00:00.000Z' })]]);
  const inserted = [];
  const blockedMedia = { id: 'blocked-m', name: 'North Shore', nameZh: '北海岸', releaseYear: '2026', seasonNumber: '01,02', status: 'blocked' };
  const tvRule = {
    id: 'rule-tv', name: '剧集规则', enabled: true, sortOrder: 10, qbCategory: 'episodes',
    jellyfinLibraryId: 'a'.repeat(32), jellyfinLibraryName: '剧集', jellyfinLibraryType: 'series', resourceTypes: ['series'],
  };
  const redis = {
    evaluate: async (script, _keys, args) => {
      if (script.includes('HGET')) return manual.get(args[0]) ?? null;
      if (script.includes('HSET')) { manual.set(args[0], args[1]); return 1; }
      if (script.includes('HDEL')) { manual.delete(args[0]); return 1; }
      return null;
    },
  };
  const database = {
    withAdvisoryLock: async (_key, work) => work(),
    getRepository: async entity => entity?.name === 'RssDownloadRule'
      ? { find: async () => [tvRule] }
      : ({ findBy: async () => [] }),
    transaction: async work => work({
      getRepository: entity => {
        if (entity.name === 'SystemConfig') return { findOne: async () => ({}) };
        if (entity.name === 'RssMedia') return {
          findBy: async () => [blockedMedia],
          insert: async row => { inserted.push(row); return { identifiers: [{ id: 'new' }] }; },
        };
        if (entity.name === 'RssMediaRecord') return {
          findOneBy: async () => null,
          insert: async row => { inserted.push(row); return { identifiers: [{ id: 'rec' }] }; },
        };
      },
    }),
  };
  const qb = {
    torrents: async () => [{ hash, tags: [], state: 'downloading', category: 'episodes', progress: 0.5, contentPath: '/tv/North.Shore.S01E01.mkv' }],
    files: async () => [{ index: 0, name: 'North.Shore.S01E01.mkv', priority: 1, progress: 0.5 }],
  };
  const sync = new RssDownloadSyncService(
    database, redis, { connect: async () => qb }, { get: async () => ({ excludeExtraVideos: true }) },
    {}, { inspect: async () => ({ mediaType: 'series', name: 'north shore', nameZh: '不同译名', releaseYear: '2026', seasonNumber: '01', episodes: '01', parseStatus: 'parsed', parseError: null }) }, {},
  );
  const result = await sync.onEvent({ event: 'completed', torrentHash: hash });
  assert.deepEqual(result, { accepted: true });
  assert.deepEqual(inserted, []);
  const pending = JSON.parse(manual.get(hash));
  assert.equal(pending.message, '媒体已屏蔽，禁止入库');
});

test('manual movie import accepts cross-year collections and rejects needs_review or yearless titles', async () => {
  const hashPack = 'c'.repeat(40);
  const hashNoYear = 'd'.repeat(40);
  const manual = new Map([
    [hashPack, JSON.stringify({ torrentHash: hashPack, category: 'movies', receivedAt: '2026-12-25T00:00:00.000Z' })],
    [hashNoYear, JSON.stringify({ torrentHash: hashNoYear, category: 'movies', receivedAt: '2026-12-25T00:00:00.000Z' })],
  ]);
  const insertedMedia = [];
  const insertedRecords = [];
  const movieRule = {
    id: 'rule-movie', name: '电影规则', enabled: true, sortOrder: 10, qbCategory: 'movies',
    jellyfinLibraryId: 'b'.repeat(32), jellyfinLibraryName: '电影', jellyfinLibraryType: 'movie', resourceTypes: ['movie'],
  };
  const redis = {
    evaluate: async (script, _keys, args) => {
      if (script.includes('HGET')) return manual.get(args[0]) ?? null;
      if (script.includes('HSET')) { manual.set(args[0], args[1]); return 1; }
      if (script.includes('HDEL')) { manual.delete(args[0]); return 1; }
      return null;
    },
  };
  const database = {
    withAdvisoryLock: async (_key, work) => work(),
    getRepository: async entity => entity?.name === 'RssDownloadRule'
      ? { find: async () => [movieRule] }
      : ({ findBy: async () => [] }),
    transaction: async work => work({
      getRepository: entity => {
        if (entity.name === 'SystemConfig') return { findOne: async () => ({}) };
        if (entity.name === 'RssMedia') return {
          findBy: async () => [],
          insert: async row => { insertedMedia.push(row); return { identifiers: [{ id: 'media-pack' }] }; },
        };
        if (entity.name === 'RssMediaRecord') return {
          findOneBy: async () => null,
          insert: async row => { insertedRecords.push(row); return { identifiers: [{ id: 'rec-pack' }] }; },
        };
      },
    }),
  };
  const qb = {
    torrents: async ({ hashes }) => hashes === hashPack
      ? [{ hash: hashPack, tags: [], state: 'stalledUP', category: 'movies', progress: 1, contentPath: '/movies/SAW.1-8.2004-2017.BluRay.1080p.x265-BeiTai' }]
      : [{ hash: hashNoYear, tags: [], state: 'stalledUP', category: 'movies', progress: 1, contentPath: '/movies/LOTR.Trilogy.1080p.x265-Group' }],
    files: async hash => hash === hashPack
      ? [
          { index: 0, name: 'SAW.1-8.2004-2017.BluRay.1080p.x265-BeiTai/Saw.2004.mkv', priority: 1, progress: 1 },
          { index: 1, name: 'SAW.1-8.2004-2017.BluRay.1080p.x265-BeiTai/Jigsaw.2017.mkv', priority: 1, progress: 1 },
        ]
      : [{ index: 0, name: 'LOTR.Trilogy.1080p.x265-Group/Part1.mkv', priority: 1, progress: 1 }],
  };
  const sync = new RssDownloadSyncService(
    database, redis, { connect: async () => qb }, { get: async () => ({ episodeCategory: 'episodes', seasonCategory: 'seasons', movieCategory: 'movies' }) },
    {}, {
      inspect: async title => title.includes('SAW')
        ? { mediaType: 'movie', name: 'SAW', nameZh: null, releaseYear: '2004,2017', seasonNumber: null, episodes: '', isSeasonPackCandidate: false, parseStatus: 'parsed', parseError: null }
        : { mediaType: 'movie', name: 'LOTR', nameZh: null, releaseYear: null, seasonNumber: null, episodes: '', isSeasonPackCandidate: false, parseStatus: 'needs_review', parseError: '电影合集缺少明确起止年份区间' },
    }, {},
  );

  // 合法跨年电影合集正常导入，全文件入库且不在回调修改年份。
  await sync.onEvent({ event: 'completed', torrentHash: hashPack });
  assert.equal(insertedMedia.length, 1);
  assert.equal(insertedMedia[0].type, 'movie');
  assert.equal(insertedMedia[0].releaseYear, '2004,2017');
  assert.equal(insertedMedia[0].rootDir, 'SAW.1-8.2004-2017.BluRay.1080p.x265-BeiTai');
  assert.deepEqual(insertedRecords[0].torrentFiles, [0, 1]);
  assert.equal(manual.has(hashPack), false);

  // 无年份区间 / needs_review 电影合集拒绝入库并保留待核对原因。
  await sync.onEvent({ event: 'completed', torrentHash: hashNoYear });
  assert.equal(insertedMedia.length, 1);
  assert.equal(JSON.parse(manual.get(hashNoYear)).message, '电影合集缺少明确起止年份区间');
});

test('multi-season pack selects flat S01-S02 files and per-season subfolders with semicolon-delimited episodes', () => {
  const flatFiles = [];
  let idx = 0;
  for (let ep = 1; ep <= 24; ep++) {
    const pad = String(ep).padStart(2, '0');
    flatFiles.push(file(idx++, `贵妃生存法则.Gui.Fei.Sheng.Cun.Fa.Ze.S01E${pad}.2023.2160p.WEB-DL.AAC.H265-HDSWEB.mp4`));
  }
  for (let ep = 1; ep <= 24; ep++) {
    const pad = String(ep).padStart(2, '0');
    flatFiles.push(file(idx++, `贵妃生存法则.Gui.Fei.Sheng.Cun.Fa.Ze.S02E${pad}.2023.2160p.WEB-DL.AAC.H265-HDSWEB.mp4`));
  }
  flatFiles.push(file(idx++, '贵妃生存法则.Trailer.mp4'));
  const expectedOne = Array.from({ length: 24 }, (_, i) => String(i + 1).padStart(2, '0')).join(',');
  const flatPlan = planTorrentFiles(flatFiles, { seasonNumber: '01,02', episodes: '', type: 'season' });
  assert.equal(flatPlan.enabled.length, 48);
  assert.deepEqual(flatPlan.disabled, [48]);
  assert.equal(flatPlan.episodes, `${expectedOne};${expectedOne}`);

  const subfolderFiles = [
    file(0, '贵妃生存法则 S01-S02/Season 01/01.mp4'),
    file(1, '贵妃生存法则 S01-S02/Season 01/02.mp4'),
    file(2, '贵妃生存法则 S01-S02/第2季/E01.mp4'),
    file(3, '贵妃生存法则 S01-S02/第2季/E02.mp4'),
    file(4, '贵妃生存法则 S01-S02/S03/01.mp4'),
  ];
  const folderPlan = planTorrentFiles(subfolderFiles, { seasonNumber: '01,02', episodes: '', type: 'season' });
  assert.deepEqual(folderPlan, { enabled: [0, 1, 2, 3], disabled: [4], episodes: '01,02;01,02' });

  const manual = manualTorrentSelection(subfolderFiles.slice(0, 4), '01,02');
  assert.deepEqual(manual, { torrentFiles: [0, 1, 2, 3], episodes: '01,02;01,02' });

  // 缺失目标季中任一季的正片时拒绝选集，防止分号段错位。
  assert.throws(() => planTorrentFiles(subfolderFiles.slice(0, 2), { seasonNumber: '01,02', episodes: '', type: 'season' }), /唯一/);
});

test('episodeSaveDirectoryName builds Mixed directory names from rss_media and sanitizes illegal characters', () => {
  assert.equal(
    episodeSaveDirectoryName({ nameZh: '家在澳门', name: 'Here We Belong', seasonNumber: '01', releaseYear: '2026' }),
    '家在澳门.Here.We.Belong.S01.2026.Mixed',
  );
  assert.equal(
    episodeSaveDirectoryName({ nameZh: '我推的歌', name: null, seasonNumber: '01', releaseYear: '2026' }),
    '我推的歌.S01.2026.Mixed',
  );
  assert.equal(
    episodeSaveDirectoryName({ nameZh: null, name: 'North Shore', seasonNumber: 1, releaseYear: null }),
    'North.Shore.S01.Mixed',
  );
  assert.equal(
    episodeSaveDirectoryName({ nameZh: '碰撞搜查线2：愤怒之路', name: 'Crash 2: Fury / Road?', seasonNumber: '02', releaseYear: '2026' }),
    '碰撞搜查线2.愤怒之路.Crash.2.Fury.Road.S02.2026.Mixed',
  );
  assert.equal(
    episodeSaveDirectoryName({ nameZh: null, name: null, seasonNumber: '01', releaseYear: '2026' }),
    null,
  );
  const longDir = episodeSaveDirectoryName({ nameZh: '极长标题'.repeat(60), name: null, seasonNumber: '01', releaseYear: '2026' });
  assert.ok(longDir.length <= 200);
  assert.ok(longDir.endsWith('.S01.2026.Mixed'));
});

test('planEpisodeDirectoryRename distinguishes folder rename, flat file rename, contentPath lag, and aligned state', () => {
  const target = '家在澳门.Here.We.Belong.S01.2026.Mixed';
  assert.deepEqual(
    planEpisodeDirectoryRename(
      { savePath: '/MediasVol3/episodes', downloadPath: '/MediasVol3/incomplete/episodes',
        contentPath: '/MediasVol3/incomplete/episodes/家在澳门.Pure@HDSWEB' },
      [file(0, '家在澳门.Pure@HDSWEB/E01.mp4'), file(1, '家在澳门.Pure@HDSWEB/E02.mp4')],
      target,
    ),
    { status: 'rename', kind: 'folder', oldPath: '家在澳门.Pure@HDSWEB', newPath: target },
  );
  // 文件清单已变更但 contentPath 仍未刷新时，等待种子信息更新。
  assert.deepEqual(
    planEpisodeDirectoryRename(
      { savePath: '/MediasVol3/episodes', downloadPath: '/MediasVol3/incomplete/episodes',
        contentPath: '/MediasVol3/incomplete/episodes/家在澳门.Pure@HDSWEB' },
      [file(0, `${target}/E01.mp4`)],
      target,
    ),
    { status: 'wait' },
  );
  // contentPath 已更新到 incomplete 或最终保存目录下的目标目录时视为就绪。
  assert.deepEqual(
    planEpisodeDirectoryRename(
      { savePath: '/MediasVol3/episodes', downloadPath: '/MediasVol3/incomplete/episodes',
        contentPath: `/MediasVol3/incomplete/episodes/${target}` },
      [file(0, `${target}/E01.mp4`), file(1, `${target}/E02.mp4`)],
      target,
    ),
    { status: 'aligned' },
  );
  assert.deepEqual(
    planEpisodeDirectoryRename(
      { savePath: '/MediasVol3/episodes', contentPath: `/MediasVol3/episodes/${target}/E01.mp4` },
      [file(0, `${target}/E01.mp4`)],
      target,
    ),
    { status: 'aligned' },
  );
});

test('episode torrent renames root folder first, waits for torrent info confirmation, then selects files and starts', async t => {
  const h = await queueHarness(t);
  const oldRoot = '家在澳门.Here.We.Belong.S01.2026.1080p.WEB-DL.DDP5.1.H264-Pure@HDSWEB';
  const expectedDir = '家在澳门.Here.We.Belong.S01.2026.Mixed';
  h.row.media = { id: 'media', ruleId: h.rule.id, name: 'Here We Belong', nameZh: '家在澳门', seasonNumber: '01', releaseYear: 2026, mixedDir: null };
  h.row.episodes = '03,04';
  h.torrent.save_path = '/MediasVol3/episodes';
  h.torrent.download_path = '/MediasVol3/incomplete/episodes';
  h.torrent.content_path = `/MediasVol3/incomplete/episodes/${oldRoot}`;
  h.files.splice(0, h.files.length,
    file(0, `${oldRoot}/家在澳门.S01E03.mp4`),
    file(1, `${oldRoot}/家在澳门.S01E04.mp4`),
    file(2, `${oldRoot}/家在澳门.S01E05.mp4`),
  );
  h.remote.deferRenameApply = true;

  await h.queue.runOnce();
  h.callback();
  // 第一轮：触发重命名后因目录变更尚未在回查中生效，暂不设置文件优先级也不启动。
  await h.next();
  assert.deepEqual(h.requests.map(r => r.action), ['add', 'renameFolder']);
  assert.deepEqual(h.requests[1], { action: 'renameFolder', hash: h.torrent.hash, oldPath: oldRoot, newPath: expectedDir });
  assert.equal(h.row.media.mixedDir, expectedDir);
  assert.deepEqual(h.mediaUpdates, [{ id: 'media', mixedDir: expectedDir }]);
  assert.equal(h.row.torrentFiles, null);
  assert.match(h.jobs.get(h.row.id).message, /分集保存目录/);

  // 模拟 qBittorrent 异步完成目录重命名并反映在种子信息与文件清单中。
  h.remote.pendingRename();
  await h.next();
  assert.deepEqual(h.row.torrentFiles, [0, 1]);
  assert.equal(h.row.episodes, '03,04');
  assert.deepEqual(h.files.map(entry => entry.name), [
    `${expectedDir}/家在澳门.S01E03.mp4`,
    `${expectedDir}/家在澳门.S01E04.mp4`,
    `${expectedDir}/家在澳门.S01E05.mp4`,
  ]);
  assert.deepEqual(h.requests.map(r => r.action), ['add', 'renameFolder', 'filePrio', 'filePrio', 'addTags', 'deleteTags', 'start']);
});

test('season torrent keeps its original folder when the media is not marked ended', async t => {
  const h = await queueHarness(t);
  const oldRoot = 'Here.We.Belong.S01.2026.1080p.WEB-DL-HHWEB';
  h.row.type = 'season';
  h.rule.qbCategory = 'seasons';
  h.row.episodes = '';
  h.row.media = { id: 'media', ruleId: h.rule.id, name: 'Here We Belong', nameZh: '家在澳门', seasonNumber: '01', releaseYear: 2026, isEnded: false };
  h.torrent.category = 'seasons';
  h.torrent.save_path = '/MediasVol3/series';
  h.torrent.content_path = `/MediasVol3/series/${oldRoot}`;
  h.files.splice(0, h.files.length, file(0, `${oldRoot}/家在澳门.S01E01.mp4`), file(1, `${oldRoot}/家在澳门.S01E02.mp4`));

  await h.queue.runOnce();
  h.callback();
  await h.next();
  assert.deepEqual(h.row.torrentFiles, [0, 1]);
  assert.equal(h.requests.some(r => r.action === 'renameFolder' || r.action === 'renameFile'), false);
  assert.deepEqual(h.files.map(entry => entry.name), [`${oldRoot}/家在澳门.S01E01.mp4`, `${oldRoot}/家在澳门.S01E02.mp4`]);
});

for (const { name, nameZh, release, oldPrefix, releaseYear } of [
  { name: 'Against the Blade of Honour', nameZh: '圆月弯刀', releaseYear: 1997, oldPrefix: '',
    release: 'Against.the.Blade.of.Honour.S01.1997.1080p.MyTVSuper.WEB-DL.H.265.AAC2.0-HHWEB' },
  { name: 'The Sect of Blood and Iron', nameZh: '铁血大旗门', releaseYear: 1989, oldPrefix: '[旧剧名].',
    release: 'The.Sect.of.Blood.and.Iron.S01.1989.1080p.MyTVSuper.WEB-DL.H.265.AAC2.0-HHWEB' },
]) {
  test(`ended RSS season ${nameZh} keeps the release name and starts only after both paths agree`, async t => {
    const h = await queueHarness(t);
    const oldRoot = oldPrefix + release;
    const newRoot = `${nameZh}.${release}`;
    h.row.type = 'season';
    h.rule.qbCategory = 'seasons';
    h.row.episodes = '';
    h.row.media = { id: 'media', ruleId: h.rule.id, name, nameZh, seasonNumber: '01', releaseYear, isEnded: true };
    h.torrent.category = 'seasons';
    h.torrent.save_path = '/media/series';
    h.torrent.download_path = '/media/incomplete';
    h.torrent.content_path = `/media/incomplete/${oldRoot}`;
    h.files.splice(0, h.files.length, file(0, `${oldRoot}/S01E01.mkv`), file(1, `${oldRoot}/S01E02.mkv`));
    h.remote.deferRenameApply = true;

    await h.queue.runOnce();
    h.callback();
    await h.next();
    assert.deepEqual(h.requests.slice(1), [{ action: 'renameFolder', hash: h.torrent.hash, oldPath: oldRoot, newPath: newRoot }]);
    assert.match(h.jobs.get(h.row.id).message, /全集保存目录/);

    h.remote.pendingRename();
    h.torrent.content_path = `/media/incomplete/${oldRoot}`;
    await h.next();
    assert.deepEqual(h.requests.map(request => request.action), ['add', 'renameFolder']);

    h.torrent.content_path = `/media/incomplete/${newRoot}`;
    await h.next();
    assert.deepEqual(h.row.torrentFiles, [0, 1]);
    assert.deepEqual(h.files.map(entry => entry.name), [`${newRoot}/S01E01.mkv`, `${newRoot}/S01E02.mkv`]);
    assert.deepEqual(h.requests.map(request => request.action),
      ['add', 'renameFolder', 'filePrio', 'addTags', 'deleteTags', 'start']);
  });
}

test('season directory planning is idempotent and skips ambiguous prefixes or flat torrents', () => {
  const media = { name: 'The Sect of Blood and Iron', nameZh: '铁血大旗门' };
  const release = 'The.Sect.of.Blood.and.Iron.S01.1989.1080p.MyTVSuper.WEB-DL.H.265.AAC2.0-HHWEB';
  const inspect = root => planSeasonDirectoryRename({ savePath: '/series', contentPath: `/series/${root}` },
    [file(0, `${root}/S01E01.mkv`)], media);
  assert.deepEqual(inspect(release),
    { status: 'rename', kind: 'folder', oldPath: release, newPath: `铁血大旗门.${release}` });
  assert.deepEqual(inspect(`铁血大旗门.${release}`), { status: 'aligned', root: `铁血大旗门.${release}` });
  assert.deepEqual(inspect(`［铁血大旗门］ ${release}`), { status: 'aligned', root: `［铁血大旗门］ ${release}` });
  assert.deepEqual(inspect(`舊劇名.${release}`),
    { status: 'rename', kind: 'folder', oldPath: `舊劇名.${release}`, newPath: `铁血大旗门.${release}` });
  assert.equal(inspect('其他作品.Unrelated.S01.1989').status, 'skip');
  assert.equal(planSeasonDirectoryRename({ savePath: '/series', contentPath: '/series' }, [file(0, 'S01E01.mkv')], media).status, 'skip');
});

test('episode torrent falls back to original folder and continues file selection when qBittorrent rejects rename with 409', async t => {
  const h = await queueHarness(t);
  const oldRoot = '我推的歌.S01.2026.2160p-HHWEB';
  h.row.media = { id: 'media', ruleId: h.rule.id, name: null, nameZh: '我推的歌', seasonNumber: '01', releaseYear: 2026 };
  h.row.episodes = '05';
  h.torrent.save_path = '/MediasVol3/episodes';
  h.torrent.content_path = `/MediasVol3/episodes/${oldRoot}`;
  h.files.splice(0, h.files.length, file(0, `${oldRoot}/我推的歌.S01E05.mp4`));
  h.remote.rejectRenameStatus = 409;

  await h.queue.runOnce();
  h.callback();
  await h.next();
  assert.deepEqual(h.row.torrentFiles, [0]);
  assert.equal(h.files[0].name, `${oldRoot}/我推的歌.S01E05.mp4`);
  assert.deepEqual(h.requests.map(r => r.action), ['add', 'renameFolder', 'filePrio', 'addTags', 'deleteTags', 'start']);
});

test('persisted rss_media.mixed_dir stays stable for later episodes even after missing name or year is backfilled', async t => {
  const h = await queueHarness(t);
  const firstRoot = '我推的歌.S01.2026.2160p-HHWEB';
  const expectedMixedDir = '我推的歌.S01.2026.Mixed';
  // 首条分集入库时仅有中文名，生成并固化 mixed_dir。
  h.row.media = { id: 'media', ruleId: h.rule.id, name: null, nameZh: '我推的歌', seasonNumber: '01', releaseYear: 2026, mixedDir: null };
  h.row.episodes = '05';
  h.torrent.save_path = '/MediasVol3/episodes';
  h.torrent.content_path = `/MediasVol3/episodes/${firstRoot}`;
  h.files.splice(0, h.files.length, file(0, `${firstRoot}/我推的歌.S01E05.mp4`));

  await h.queue.runOnce();
  h.callback();
  await h.next();
  assert.equal(h.row.media.mixedDir, expectedMixedDir);
  assert.equal(h.mediaUpdates.length, 1);

  // 后续分集补齐了英文名，但仍应复用已固化的 mixed_dir，不再漂移成新目录。
  const secondRoot = '我推的歌.Wo.Tui.De.Ge.S01.2026.1080p-Pure@HDSWEB';
  h.row.media.name = 'Wo Tui De Ge';
  h.row.status = 'submitting';
  h.row.torrentFiles = null;
  h.row.episodes = '06';
  h.torrent.state = 'stoppedDL';
  h.torrent.tags = 'rss-' + h.row.id;
  h.torrent.content_path = `/MediasVol3/episodes/${secondRoot}`;
  h.files.splice(0, h.files.length, file(0, `${secondRoot}/我推的歌.S01E06.mp4`));

  await h.next();
  const renames = h.requests.filter(r => r.action === 'renameFolder');
  assert.equal(renames.length, 2);
  assert.equal(renames[1].oldPath, secondRoot);
  assert.equal(renames[1].newPath, expectedMixedDir);
  assert.equal(h.mediaUpdates.length, 1);
  assert.equal(h.files[0].name, `${expectedMixedDir}/我推的歌.S01E06.mp4`);
});

test('QBittorrentDownloadClient parses realtime size, amount_left, dlspeed and normalizes sentinel eta', async t => {
  const hashA = '1'.repeat(40);
  const hashB = '2'.repeat(40);
  const hashC = '3'.repeat(40);
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/api/v2/torrents/info') {
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify([
        { hash: hashA, state: 'downloading', category: 'episodes', tags: 'feed-a', progress: 0.5, size: 2_000_000, amount_left: 1_000_000, dlspeed: 500_000, eta: 120.9 },
        { hash: hashB, state: 'stalledDL', category: 'episodes', tags: 'feed-a', progress: 0.25, size: 4_000_000, amount_left: 3_000_000, dlspeed: 0, eta: 8640000 },
        { hash: hashC, state: 'queuedDL', category: 'seasons', tags: 'feed-b', progress: 0, size: 10_000_000, amount_left: 10_000_000, dlspeed: 0, eta: -1 },
      ]));
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const client = new QBittorrentDownloadClient(`http://127.0.0.1:${server.address().port}`, 'token');
  const items = await client.torrents({ hashes: [hashA, hashB, hashC].join('|') });
  assert.equal(items.length, 3);
  assert.deepEqual(
    { size: items[0].size, amountLeft: items[0].amountLeft, dlSpeed: items[0].dlSpeed, eta: items[0].eta },
    { size: 2_000_000, amountLeft: 1_000_000, dlSpeed: 500_000, eta: 120 },
  );
  assert.equal(items[1].eta, null);
  assert.equal(items[2].eta, null);
});

test('listActive aggregates managed active/needs_review tasks read-only, checks ownership, and degrades gracefully when qBittorrent is offline', async () => {
  const hashDownloading = 'a'.repeat(40);
  const hashManual = 'b'.repeat(40);
  const hashForeign = 'c'.repeat(40);
  const records = [
    {
      id: '11111111-1111-4111-8111-111111111111', mediaId: 'm1', type: 'episode', episodes: '05',
      title: 'Show.A.S01E05.1080p', rssName: '默认订阅', source: 'rss', status: 'downloading',
      torrentHash: hashDownloading, torrentFiles: [0], reason: '规则命中', message: null, createdAt: new Date('2026-12-24T01:00:00Z'),
      media: { id: 'm1', name: 'Show A', nameZh: '剧集甲', releaseYear: 2026, seasonNumber: '01' },
    },
    {
      id: '22222222-2222-4222-8222-222222222222', mediaId: 'm2', type: 'season', episodes: '01,02',
      title: 'Show.B.S02.Complete', rssName: null, source: 'manual', status: 'added',
      torrentHash: hashManual, torrentFiles: [0, 1], reason: '手动导入', message: null, createdAt: new Date('2026-12-24T00:50:00Z'),
      media: { id: 'm2', name: 'Show B', nameZh: null, releaseYear: 2025, seasonNumber: '02' },
    },
    {
      id: '33333333-3333-4333-8333-333333333333', mediaId: 'm3', type: 'episode', episodes: '03',
      title: 'Show.C.S01E03', rssName: '默认订阅', source: 'rss', status: 'submitting',
      torrentHash: null, torrentFiles: null, reason: '规则命中', message: null, createdAt: new Date('2026-12-24T00:40:00Z'),
      media: { id: 'm3', name: null, nameZh: '剧集丙', releaseYear: 2026, seasonNumber: '01' },
    },
    {
      id: '44444444-4444-4444-8444-444444444444', mediaId: 'm4', type: 'season', episodes: '',
      title: 'Show.D.S01', rssName: '默认订阅', source: 'rss', status: 'needs_review',
      torrentHash: hashForeign, torrentFiles: null, reason: '规则命中', message: '等待文件检查超时', createdAt: new Date('2026-12-24T00:30:00Z'),
      media: { id: 'm4', name: 'Show D', nameZh: '剧集丁', releaseYear: 2026, seasonNumber: '01' },
    },
    {
      id: '55555555-5555-4555-8555-555555555555', mediaId: 'm5', type: 'episode', episodes: '01',
      title: 'Finished.S01E01', rssName: '默认订阅', source: 'rss', status: 'completed',
      torrentHash: 'd'.repeat(40), torrentFiles: [0], reason: '规则命中', message: null, createdAt: new Date('2026-12-24T00:20:00Z'),
      media: { id: 'm5', name: 'Done', nameZh: '已完成', releaseYear: 2026, seasonNumber: '01' },
    },
  ];

  let updateCalls = 0;
  let lockCalls = 0;
  let qbConnectCalls = 0;
  let qbOnline = true;
  let activeDataset = records;

  const repository = {
    find: async ({ where }) => {
      const allowed = where?.status?._value ?? [];
      return activeDataset.filter(row => allowed.includes(row.status));
    },
    update: async () => { updateCalls += 1; return { affected: 1 }; },
  };
  const database = {
    getRepository: async () => repository,
    withAdvisoryLock: async () => { lockCalls += 1; return null; },
  };
  const qbittorrent = {
    connect: async () => {
      qbConnectCalls += 1;
      if (!qbOnline) throw new Error('qBittorrent offline');
      return {
        torrents: async () => [
          { hash: hashDownloading, state: 'downloading', category: 'episodes', tags: ['默认订阅'], progress: 0.6, size: 1_000_000, amountLeft: 400_000, dlSpeed: 200_000, eta: 2 },
          { hash: hashManual, state: 'stalledDL', category: 'seasons', tags: [], progress: 0.25, size: 2_000_000, dlSpeed: 0, eta: null },
          // 不带该记录临时标签且未核对选集/未启动，归属核对应拒绝合并其进度。
          { hash: hashForeign, state: 'downloading', category: 'seasons', tags: ['other-tag'], progress: 0.9, size: 5_000_000, amountLeft: 500_000, dlSpeed: 999_999, eta: 1 },
        ],
      };
    },
  };
  const delivery = {
    queue: {
      view: async id => (id === '33333333-3333-4333-8333-333333333333'
        ? { phase: 'awaiting_add', message: '等待 qBittorrent 新增回调', nextAttemptAt: null }
        : undefined),
    },
  };

  const service = new RssDownloadQueueService(database, {}, {}, qbittorrent, {}, delivery);

  // 1. 正常在线聚合：只读不写库、不加锁，过滤 completed，拒绝归属不符的种子指标。
  const online = await service.listActive();
  assert.equal(online.qbAvailable, true);
  assert.deepEqual(online.summary, {
    totalCount: 4, downloadingCount: 2, preparingCount: 1, needsReviewCount: 1, totalDlSpeed: 200_000,
  });
  assert.equal(online.items.length, 4);
  assert.equal(online.items[0].downloadedSize, 600_000);
  assert.equal(online.items[0].totalSize, 1_000_000);
  assert.equal(online.items[0].dlSpeed, 200_000);
  assert.equal(online.items[0].eta, 2);
  // 手动任务缺少 amountLeft 时按 progress 回退计算已下载字节。
  assert.equal(online.items[1].downloadedSize, 500_000);
  assert.equal(online.items[1].torrentState, 'stalledDL');
  // submitting 任务合并 Redis 队列阶段和消息。
  assert.equal(online.items[2].phase, 'awaiting_add');
  assert.equal(online.items[2].message, '等待 qBittorrent 新增回调');
  // 归属不符的 needs_review 任务不采信远端进度与速度。
  assert.equal(online.items[3].downloadProgress, null);
  assert.equal(online.items[3].dlSpeed, null);
  assert.equal(updateCalls, 0);
  assert.equal(lockCalls, 0);

  // 2. qBittorrent 离线时优雅降级返回数据库与 Redis 阶段信息。
  qbOnline = false;
  const offline = await service.listActive();
  assert.equal(offline.qbAvailable, false);
  assert.equal(offline.summary.totalCount, 4);
  assert.equal(offline.summary.totalDlSpeed, 0);
  assert.equal(offline.items[0].downloadProgress, null);
  assert.equal(offline.items[2].message, '等待 qBittorrent 新增回调');

  // 3. 无活跃记录时直接返回空列表且不连接 qBittorrent。
  const connectsBeforeEmpty = qbConnectCalls;
  activeDataset = [records[4]];
  const empty = await service.listActive();
  assert.equal(empty.qbAvailable, true);
  assert.deepEqual(empty.summary, {
    totalCount: 0, downloadingCount: 0, preparingCount: 0, needsReviewCount: 0, totalDlSpeed: 0,
  });
  assert.deepEqual(empty.items, []);
  assert.equal(qbConnectCalls, connectsBeforeEmpty);
});

test('movie queue downloads all files without filePrio or folder rename and persists original root_dir', async t => {
  const h = await queueHarness(t);
  const root = 'Without.Remorse.2026.2160p.WEB-DL.H265-HHWEB';
  h.row.type = 'movie';
  h.rule.qbCategory = 'movies';
  h.row.episodes = '';
  h.row.media = { id: 'media', ruleId: h.rule.id, type: 'movie', name: 'Without Remorse', nameZh: '无名火之歃血同盟', seasonNumber: '', releaseYear: '2026', mixedDir: null, rootDir: null };
  h.torrent.category = 'movies';
  h.torrent.save_path = '/Medias/movies';
  h.torrent.content_path = `/Medias/movies/${root}`;
  // 模拟多文件（视频 + 字幕 + NFO + 花絮），电影分支默认全下载，不调用 filePrio 也不修改原目录名。
  h.files.splice(0, h.files.length,
    file(0, `${root}/Without.Remorse.2026.mkv`, 1),
    file(1, `${root}/Without.Remorse.2026.ass`, 1),
    file(2, `${root}/Sample.mkv`, 1),
    file(3, `${root}/README.nfo`, 1),
  );

  await h.queue.runOnce();
  h.callback();
  await h.next();

  assert.equal(h.requests.some(r => r.action === 'filePrio'), false);
  assert.equal(h.requests.some(r => r.action === 'renameFolder' || r.action === 'renameFile'), false);
  assert.deepEqual(h.requests.map(r => r.action), ['add', 'addTags', 'deleteTags', 'start']);
  assert.equal(h.requests[0].category, 'movies');
  assert.deepEqual(h.row.torrentFiles, [0, 1, 2, 3]);
  assert.equal(h.row.episodes, '');
  // 电影保留原始顶层目录名并固化到 rss_media.root_dir，供媒体识别反查。
  assert.deepEqual(h.mediaUpdates, [{ id: 'media', rootDir: root }]);

  // 单文件电影不生成 .Mixed 目录也不改名，同样不调用 filePrio，但固化单文件名到 root_dir。
  const single = await queueHarness(t);
  single.row.type = 'movie';
  single.rule.qbCategory = 'movies';
  single.row.episodes = '';
  single.row.media = { id: 'media', ruleId: single.rule.id, type: 'movie', name: null, nameZh: '幕后之眼', seasonNumber: '', releaseYear: '2026', mixedDir: null, rootDir: null };
  single.torrent.category = 'movies';
  single.torrent.save_path = '/Medias/movies';
  single.torrent.content_path = '/Medias/movies/Mu.Hou.Zhi.Yan.2026.mkv';
  single.files.splice(0, single.files.length, file(0, 'Mu.Hou.Zhi.Yan.2026.mkv', 1));

  await single.queue.runOnce();
  single.callback();
  await single.next();

  assert.equal(single.requests.some(r => r.action === 'filePrio'), false);
  assert.equal(single.requests.some(r => r.action === 'renameFolder' || r.action === 'renameFile'), false);
  assert.deepEqual(single.row.torrentFiles, [0]);
  assert.deepEqual(single.mediaUpdates, [{ id: 'media', rootDir: 'Mu.Hou.Zhi.Yan.2026.mkv' }]);
});

test('planSeasonDirectoryRename accepts single-file-in-subfolder contentPath pointing to the file itself', () => {
  const alignedRoot = '无名火之歃血同盟.Without.Remorse.2026.1080p.WEB-DL.AAC.H264.2Audio-HDSWEB';
  const alignedFile = `${alignedRoot}/${alignedRoot}.mkv`;
  assert.deepEqual(
    planSeasonDirectoryRename(
      {
        savePath: '/MediasVol3/movies',
        downloadPath: '/MediasVol3/incomplete/movies',
        contentPath: `/MediasVol3/incomplete/movies/${alignedFile}`,
      },
      [file(0, alignedFile, 1)],
      { name: 'Without Remorse', nameZh: '无名火之歃血同盟' },
    ),
    { status: 'aligned', root: alignedRoot },
  );

  // 未带中文前缀的目录内单文件种子应返回文件夹重命名计划，且重命名后 contentPath 指向新目录内的文件仍能回读对齐。
  const unprefixedRoot = 'Without.Remorse.2026.1080p.WEB-DL.AAC.H264-HDSWEB';
  const unprefixedFile = `${unprefixedRoot}/${unprefixedRoot}.mkv`;
  assert.deepEqual(
    planSeasonDirectoryRename(
      {
        savePath: '/MediasVol3/movies',
        downloadPath: '/MediasVol3/incomplete/movies',
        contentPath: `/MediasVol3/incomplete/movies/${unprefixedFile}`,
      },
      [file(0, unprefixedFile, 1)],
      { name: 'Without Remorse', nameZh: '无名火之歃血同盟' },
    ),
    { status: 'rename', kind: 'folder', oldPath: unprefixedRoot, newPath: `无名火之歃血同盟.${unprefixedRoot}` },
  );
  // 重命名尚未同步到 contentPath 时仍继续等待。
  assert.deepEqual(
    planSeasonDirectoryRename(
      {
        savePath: '/MediasVol3/movies',
        downloadPath: '/MediasVol3/incomplete/movies',
        contentPath: `/MediasVol3/incomplete/movies/${unprefixedFile}`,
      },
      [file(0, `无名火之歃血同盟.${unprefixedRoot}/${unprefixedRoot}.mkv`, 1)],
      { name: 'Without Remorse', nameZh: '无名火之歃血同盟' },
    ),
    { status: 'wait' },
  );
});

test('extractTorrentRootDir returns unique top folder or single filename and null for loose multi-file torrents', () => {
  assert.equal(extractTorrentRootDir([file(0, 'Movie.2026/Movie.2026.mkv'), file(1, 'Movie.2026/Movie.2026.ass')]), 'Movie.2026');
  assert.equal(extractTorrentRootDir([file(0, 'Movie.2026.mkv')]), 'Movie.2026.mkv');
  assert.equal(extractTorrentRootDir([file(0, 'ep01.mkv'), file(1, 'ep02.mkv')]), null);
  assert.equal(extractTorrentRootDir([]), null);
});

test('manual single-category helpers support multi-rule sharing, detect cross-library conflicts, and protect partial episode selection', () => {
  const rules = [
    { id: 'r1', name: '剧集A', enabled: true, sortOrder: 10, qbCategory: 'tv', jellyfinLibraryId: 'lib-tv', jellyfinLibraryName: '剧集', jellyfinLibraryType: 'series', resourceTypes: ['series'] },
    { id: 'r2', name: '剧集B', enabled: true, sortOrder: 20, qbCategory: 'tv', jellyfinLibraryId: 'lib-tv', jellyfinLibraryName: '剧集', jellyfinLibraryType: 'series', resourceTypes: ['series', 'variety'] },
    { id: 'r3', name: '电影', enabled: true, sortOrder: 30, qbCategory: 'movies', jellyfinLibraryId: 'lib-mv', jellyfinLibraryName: '电影', jellyfinLibraryType: 'movie', resourceTypes: ['movie'] },
    { id: 'r4', name: '成人', enabled: true, sortOrder: 40, qbCategory: 'adult', jellyfinLibraryId: 'lib-av', jellyfinLibraryName: '私人', jellyfinLibraryType: 'movie', resourceTypes: ['av'] },
  ];
  const matchedTv = resolveManualCategoryRule('tv', rules);
  assert.equal(matchedTv.status, 'matched');
  assert.equal(matchedTv.family, 'tvshows');
  assert.equal(matchedTv.rule.id, 'r1');

  assert.equal(resolveManualCategoryRule('movies', rules).family, 'movie');
  assert.equal(resolveManualCategoryRule('adult', rules).family, 'av');
  assert.equal(resolveManualCategoryRule('unknown', rules).status, 'ignore');

  const conflicting = resolveManualCategoryRule('shared', [
    { ...rules[2], qbCategory: 'shared' },
    { ...rules[3], qbCategory: 'shared' },
  ]);
  assert.equal(conflicting.status, 'conflict');

  const partialSeasonFiles = [
    { index: 0, name: 'Show.S01.Complete/Show.S01E01.mkv', priority: 0, progress: 0 },
    { index: 1, name: 'Show.S01.Complete/Show.S01E02.mkv', priority: 1, progress: 1 },
  ];
  assert.equal(
    inferManualTvRecordType(partialSeasonFiles, { episodes: '', isSeasonPackCandidate: true, seasonNumber: '01' }, true),
    'episode',
  );
  const fullSeasonFiles = partialSeasonFiles.map(item => ({ ...item, priority: 1 }));
  assert.equal(
    inferManualTvRecordType(fullSeasonFiles, { episodes: '', isSeasonPackCandidate: true, seasonNumber: '01' }, true),
    'season',
  );

  const bdmvFiles = [
    { index: 0, name: 'Movie/BDMV/index.bdmv', priority: 1, progress: 1 },
    { index: 1, name: 'Movie/BDMV/STREAM/00001.m2ts', priority: 1, progress: 1 },
    { index: 2, name: 'Movie/Extras/trailer.mkv', priority: 0, progress: 0 },
  ];
  assert.deepEqual(manualMovieSelection(bdmvFiles), { torrentFiles: [0, 1], episodes: '' });
  assert.equal(
    observedTorrentStatus({ state: 'uploading', progress: 1 }, bdmvFiles, [0, 1], true),
    'completed',
  );
  assert.equal(
    observedTorrentStatus({ state: 'downloading', progress: 0.5 }, bdmvFiles, [0, 1], true),
    'downloading',
  );
});

test('manual season import falls back cleanly for bare or Sxx-only series folders while still rejecting real movies and conflicts', async () => {
  const hashBare = '1'.repeat(40);
  const hashS01Only = '2'.repeat(40);
  const hashRealMovie = '3'.repeat(40);
  const hashConflict = '4'.repeat(40);
  const manual = new Map([
    [hashBare, JSON.stringify({ torrentHash: hashBare, category: 'series', receivedAt: '2026-12-29T00:00:00.000Z' })],
    [hashS01Only, JSON.stringify({ torrentHash: hashS01Only, category: 'series', receivedAt: '2026-12-29T00:00:00.000Z' })],
    [hashRealMovie, JSON.stringify({ torrentHash: hashRealMovie, category: 'series', receivedAt: '2026-12-29T00:00:00.000Z' })],
    [hashConflict, JSON.stringify({ torrentHash: hashConflict, category: 'series', receivedAt: '2026-12-29T00:00:00.000Z' })],
  ]);
  const insertedMedia = [];
  const insertedRecords = [];
  const seriesRule = {
    id: 'rule-series', name: '剧集规则', enabled: true, sortOrder: 10, qbCategory: 'series',
    jellyfinLibraryId: 'a'.repeat(32), jellyfinLibraryName: '剧集', jellyfinLibraryType: 'series', resourceTypes: ['series'],
  };
  let seq = 0;
  const redis = {
    evaluate: async (script, _keys, args) => {
      if (script.includes('HGET')) return manual.get(args[0]) ?? null;
      if (script.includes('HSET')) { manual.set(args[0], args[1]); return 1; }
      if (script.includes('HDEL')) { manual.delete(args[0]); return 1; }
      return null;
    },
  };
  const database = {
    withAdvisoryLock: async (_key, work) => work(),
    getRepository: async entity => entity?.name === 'RssDownloadRule'
      ? { find: async () => [seriesRule] }
      : ({ findBy: async () => [] }),
    transaction: async work => work({
      getRepository: entity => {
        if (entity.name === 'SystemConfig') return { findOne: async () => ({}) };
        if (entity.name === 'RssMedia') return {
          findBy: async () => [],
          insert: async row => { const id = 'm-' + (++seq); insertedMedia.push({ id, ...row }); return { identifiers: [{ id }] }; },
        };
        if (entity.name === 'RssMediaRecord') return {
          findOneBy: async () => null,
          insert: async row => { const id = 'r-' + (++seq); insertedRecords.push({ id, ...row }); return { identifiers: [{ id }] }; },
        };
      },
    }),
  };
  const torrents = new Map([
    [hashBare, { hash: hashBare, tags: [], state: 'downloading', category: 'series', progress: 0.2, contentPath: '/series/龙珠超.Dragon.Ball.Super.2015.WEB-DL.1080p.H264.AAC-HDSWEB' }],
    [hashS01Only, { hash: hashS01Only, tags: [], state: 'downloading', category: 'series', progress: 0.2, contentPath: '/series/某剧.Some.Show.S02.2026.1080p.WEB-DL' }],
    [hashRealMovie, { hash: hashRealMovie, tags: [], state: 'downloading', category: 'series', progress: 0.2, contentPath: '/series/Inception.2010.1080p.BluRay.x265' }],
    [hashConflict, { hash: hashConflict, tags: [], state: 'downloading', category: 'series', progress: 0.2, contentPath: '/series/冲突剧.Conflict.S01.2026.1080p' }],
  ]);
  const filesByHash = new Map([
    [hashBare, [
      { index: 0, name: '龙珠超.Dragon.Ball.Super.2015.WEB-DL.1080p.H264.AAC-HDSWEB/Dragon.Ball.Super.2015.E001.mp4', priority: 1, progress: 1 },
      { index: 1, name: '龙珠超.Dragon.Ball.Super.2015.WEB-DL.1080p.H264.AAC-HDSWEB/Dragon.Ball.Super.2015.E002.mp4', priority: 1, progress: 0.2 },
    ]],
    [hashS01Only, [
      { index: 0, name: '某剧.Some.Show.S02.2026.1080p.WEB-DL/Some.Show.S02E01.mkv', priority: 1, progress: 1 },
      { index: 1, name: '某剧.Some.Show.S02.2026.1080p.WEB-DL/Some.Show.S02E02.mkv', priority: 1, progress: 0.2 },
    ]],
    [hashRealMovie, [
      { index: 0, name: 'Inception.2010.1080p.BluRay.x265/Inception.2010.1080p.BluRay.x265.mkv', priority: 1, progress: 0.2 },
    ]],
    [hashConflict, [
      { index: 0, name: '冲突剧.Conflict.S01.2026.1080p/Conflict.S01E01.mkv', priority: 1, progress: 0.2 },
    ]],
  ]);
  const qb = {
    torrents: async ({ hashes }) => torrents.has(hashes) ? [torrents.get(hashes)] : [],
    files: async hash => filesByHash.get(hash) ?? [],
  };
  const sync = new RssDownloadSyncService(
    database, redis, { connect: async () => qb },
    { get: async () => ({ episodeCategory: 'episodes', seasonCategory: 'series', movieCategory: 'movies', excludeExtraVideos: true }) },
    {},
    {
      inspect: async title => {
        if (title.includes('Dragon.Ball.Super')) {
          return { mediaType: 'movie', name: 'Dragon Ball Super', nameZh: '龙珠超', releaseYear: '2015', seasonNumber: null, episodes: '', isSeasonPackCandidate: false, parseStatus: 'parsed', parseError: null };
        }
        if (title.includes('Some.Show')) {
          return { mediaType: 'series', name: 'Some Show', nameZh: '某剧', releaseYear: '2026', seasonNumber: '02', episodes: '', isSeasonPackCandidate: false, parseStatus: 'needs_review', parseError: '剧集缺少分集号且未明确为全集' };
        }
        if (title.includes('Inception')) {
          return { mediaType: 'movie', name: 'Inception', nameZh: null, releaseYear: '2010', seasonNumber: null, episodes: '', isSeasonPackCandidate: false, parseStatus: 'parsed', parseError: null };
        }
        return { mediaType: 'series', name: 'Conflict', nameZh: '冲突剧', releaseYear: '2026', seasonNumber: '01', episodes: '', isSeasonPackCandidate: false, parseStatus: 'needs_review', parseError: '发布名与说明集号不一致' };
      },
    },
    {},
  );

  // 1. 全集目录无 S01/Complete 被误判为电影，但文件清单明确含 E001-E002：自动按 S01 剧集全集入库。
  await sync.onEvent({ event: 'completed', torrentHash: hashBare });
  assert.equal(manual.has(hashBare), false);
  assert.equal(insertedMedia[0].type, 'series');
  assert.equal(insertedMedia[0].nameZh, '龙珠超');
  assert.equal(insertedMedia[0].seasonNumber, '01');
  assert.equal(insertedRecords[0].episodes, '01,02');

  // 2. 全集目录带 S02 但未写 Complete 被降级为 needs_review：文件清单验证通过后正常按 S02 入库。
  await sync.onEvent({ event: 'completed', torrentHash: hashS01Only });
  assert.equal(manual.has(hashS01Only), false);
  assert.equal(insertedMedia[1].type, 'series');
  assert.equal(insertedMedia[1].seasonNumber, '02');
  assert.equal(insertedRecords[1].episodes, '01,02');

  // 3. 真实电影误放入剧集分类（文件无分集号）：仍被拦截并提示放入电影规则保存分类。
  await sync.onEvent({ event: 'completed', torrentHash: hashRealMovie });
  assert.match(JSON.parse(manual.get(hashRealMovie)).message, /电影请放入电影/);

  // 4. 存在明确冲突/不一致告警的 needs_review：不放行，保留待核对。
  await sync.onEvent({ event: 'completed', torrentHash: hashConflict });
  assert.equal(JSON.parse(manual.get(hashConflict)).message, '发布名与说明集号不一致');
});

test('updateMediaMetadata validates 4 elements, normalizes ranges, rejects duplicates, and preserves dirs', async () => {
  const rows = new Map([
    ['s1', {
      id: 's1', type: 'series', name: 'Dragon Ball Z', nameZh: null, releaseYear: '1989', seasonNumber: '01',
      isEnded: true, createdAt: new Date('2026-12-28T00:00:00.000Z'), endedAt: new Date('2026-12-28T00:00:00.000Z'),
      status: 'active', statusUpdatedAt: null, cleanupNote: null,
      rootDir: 'Dragon.Ball.Z.1989.Complete', mixedDir: null, description: null,
    }],
    ['s2', {
      id: 's2', type: 'series', name: 'Other Show', nameZh: '另一部剧', releaseYear: '2026', seasonNumber: '01',
      isEnded: false, createdAt: new Date('2026-12-28T00:00:00.000Z'), endedAt: null,
      status: 'active', statusUpdatedAt: null, cleanupNote: null,
      rootDir: null, mixedDir: '另一部剧.S01.2026.Mixed', description: null,
    }],
    ['m1', {
      id: 'm1', type: 'movie', name: 'SAW', nameZh: null, releaseYear: '2004', seasonNumber: '',
      isEnded: true, createdAt: new Date('2026-12-28T00:00:00.000Z'), endedAt: new Date('2026-12-28T00:00:00.000Z'),
      status: 'active', statusUpdatedAt: null, cleanupNote: null,
      rootDir: 'SAW.1-8.2004-2017', mixedDir: null, description: null,
    }],
  ]);
  const mediaRepo = {
    findOneBy: async ({ id }) => rows.get(id) ?? null,
    find: async ({ where } = {}) => [...rows.values()].filter(row => !where?.type || row.type === where.type),
    update: async ({ id }, patch) => { Object.assign(rows.get(id), patch); },
  };
  const database = {
    withAdvisoryLock: async (_lock, work) => work(),
    transaction: async work => work({
      getRepository: entity => entity.name === 'SystemConfig'
        ? { findOne: async () => ({}) }
        : mediaRepo,
    }),
  };
  const service = new RssDownloadQueueService(database, {}, {}, {}, {}, {});

  // 1. 剧集补中文名并将 S01-S09 归一化展开，同时保留原 rootDir 不变。
  const updatedSeries = await service.updateMediaMetadata('s1', {
    nameZh: ' 龙珠Z ', name: 'Dragon Ball Z', releaseYear: '1989', seasonNumber: 'S01-S09',
  });
  assert.equal(updatedSeries.nameZh, '龙珠Z');
  assert.equal(updatedSeries.displayName, '龙珠Z');
  assert.equal(updatedSeries.seasonNumber, '01,02,03,04,05,06,07,08,09');
  assert.equal(updatedSeries.rootDir, 'Dragon.Ball.Z.1989.Complete');

  // 2. 电影支持跨年合集区间归一化（2004-2017 -> 2004,2017），禁止设置季号。
  const updatedMovie = await service.updateMediaMetadata('m1', {
    nameZh: '电锯惊魂合集', name: 'SAW', releaseYear: '2004-2017',
  });
  assert.equal(updatedMovie.releaseYear, '2004,2017');
  assert.equal(updatedMovie.seasonNumber, '');
  await assert.rejects(() => service.updateMediaMetadata('m1', {
    nameZh: '电锯惊魂合集', name: 'SAW', releaseYear: '2004-2017', seasonNumber: '01',
  }), /电影不支持设置季号/);

  // 3. 校验拦截：中英文双空、剧集年份区间、非法季号、与既有记录重复冲突、不存在 ID。
  await assert.rejects(() => service.updateMediaMetadata('s1', {
    nameZh: '  ', name: '', releaseYear: '1989', seasonNumber: '01',
  }), /至少填写一项/);
  await assert.rejects(() => service.updateMediaMetadata('s1', {
    nameZh: '龙珠Z', name: 'Dragon Ball Z', releaseYear: '1989-1996', seasonNumber: '01',
  }), /剧集不支持年份区间/);
  await assert.rejects(() => service.updateMediaMetadata('s1', {
    nameZh: '龙珠Z', name: 'Dragon Ball Z', releaseYear: '1989', seasonNumber: 'bad',
  }), /季号无效/);
  await assert.rejects(() => service.updateMediaMetadata('s1', {
    nameZh: '另一部剧', name: 'Other Show', releaseYear: '2026', seasonNumber: '01',
  }), /已存在相同/);
  await assert.rejects(() => service.updateMediaMetadata('missing', {
    nameZh: '不存在', name: null, releaseYear: '2026', seasonNumber: '01',
  }), /媒体记录不存在/);
});

test('followMedia promotes episode or season candidates to pending, validates categories, and guards retention/delete/list boundaries', async () => {
  const rules = [
    { id: 'rule-ep', name: '分集规则', qbCategory: 'episodes', retentionDays: 60, jellyfinLibraryId: 'a'.repeat(32), jellyfinLibraryName: '综艺库' },
    { id: 'rule-season', name: '全集规则', qbCategory: 'seasons', retentionDays: 60, jellyfinLibraryId: 'a'.repeat(32), jellyfinLibraryName: '综艺库' },
  ];
  const mediaMap = new Map([
    ['v-ep', {
      id: 'v-ep', ruleId: 'rule-ep', type: 'variety', name: 'Hello Saturday', nameZh: '你好，星期六', releaseYear: '2026', seasonNumber: '01',
      isEnded: false, createdAt: new Date('2026-12-20T00:00:00.000Z'), endedAt: null,
      status: 'candidate', statusUpdatedAt: null, cleanupNote: null, rootDir: null, mixedDir: null, description: null,
    }],
    ['v-season', {
      id: 'v-season', ruleId: 'rule-season', type: 'variety', name: 'Singer', nameZh: '歌手', releaseYear: '2026', seasonNumber: '01',
      isEnded: false, createdAt: new Date('2026-12-20T00:00:00.000Z'), endedAt: null,
      status: 'candidate', statusUpdatedAt: null, cleanupNote: null, rootDir: null, mixedDir: null, description: null,
    }],
    ['v-empty', {
      id: 'v-empty', ruleId: 'rule-ep', type: 'variety', name: 'Empty Show', nameZh: '空候选', releaseYear: '2026', seasonNumber: '01',
      isEnded: false, createdAt: new Date('2026-12-20T00:00:00.000Z'), endedAt: null,
      status: 'candidate', statusUpdatedAt: null, cleanupNote: null, rootDir: null, mixedDir: null, description: null,
    }],
  ]);
  const downloads = [
    { id: 'c-ep-1', mediaId: 'v-ep', type: 'episode', episodes: '01', title: 'EP1', rssName: 'FeedA', rssLink: 'https://example.invalid/p1', torrentURL: 'https://example.invalid/1.torrent', torrentHash: null, source: 'rss', status: 'candidate', message: null, reason: 'r1', createdAt: new Date('2026-12-21T00:00:00.000Z') },
    { id: 'c-ep-2', mediaId: 'v-ep', type: 'episode', episodes: '02', title: 'EP2', rssName: 'FeedA', rssLink: 'https://example.invalid/p2', torrentURL: 'https://example.invalid/2.torrent', torrentHash: null, source: 'rss', status: 'candidate', message: null, reason: 'r2', createdAt: new Date('2026-12-22T00:00:00.000Z') },
    { id: 'c-s-ep1', mediaId: 'v-season', type: 'episode', episodes: '01', title: 'S-EP1', rssName: 'FeedA', rssLink: null, torrentURL: 'https://example.invalid/s1.torrent', torrentHash: null, source: 'rss', status: 'candidate', message: null, reason: 'r3', createdAt: new Date('2026-12-21T00:00:00.000Z') },
    { id: 'c-s-pack', mediaId: 'v-season', type: 'season', episodes: '', title: 'S-PACK', rssName: 'FeedA', rssLink: null, torrentURL: 'https://example.invalid/spack.torrent', torrentHash: null, source: 'rss', status: 'candidate', message: null, reason: 'r4', createdAt: new Date('2026-12-25T00:00:00.000Z') },
  ];
  let qbCategories = ['episodes', 'seasons'];
  let prefSettings = {};
  const deliveredUrls = [];

  const matchesWhere = (row, where) => Object.entries(where ?? {}).every(([key, value]) => {
    if (value && typeof value === 'object' && value._type === 'in') return value.value.includes(row[key]);
    if (value && typeof value === 'object' && value._type === 'not') return row[key] !== value.value;
    return row[key] === value;
  });
  const mediaRepo = {
    find: async () => [...mediaMap.values()],
    findOneBy: async ({ id }) => mediaMap.get(id) ?? null,
    update: async ({ id }, patch) => { Object.assign(mediaMap.get(id), patch); },
  };
  const recordRepo = {
    find: async ({ where } = {}) => downloads.filter(row => matchesWhere(row, where)),
    findOneBy: async ({ id }) => downloads.find(row => row.id === id) ?? null,
    update: async (where, patch) => {
      downloads.filter(row => matchesWhere(row, where)).forEach(row => Object.assign(row, patch));
    },
    delete: async where => {
      for (let i = downloads.length - 1; i >= 0; i--) {
        if (matchesWhere(downloads[i], where)) downloads.splice(i, 1);
      }
    },
    createQueryBuilder: () => {
      const counts = new Map();
      for (const row of downloads) {
        if (row.status === 'candidate') counts.set(row.mediaId, (counts.get(row.mediaId) ?? 0) + 1);
      }
      return {
        select: function () { return this; },
        addSelect: function () { return this; },
        where: function () { return this; },
        andWhere: function () { return this; },
        groupBy: function () { return this; },
        getRawMany: async () => [...counts.entries()].map(([mediaId, count]) => ({ mediaId, count: String(count) })),
      };
    },
  };
  const getRepository = entity => entity.name === 'SystemConfig'
    ? { findOne: async () => ({}) }
    : entity.name === 'RssDownloadRule'
      ? { find: async () => rules, findOneBy: async ({ id }) => rules.find(r => r.id === id) ?? null }
      : entity.name === 'RssMedia' ? mediaRepo : recordRepo;
  const database = {
    getRepository: async entity => getRepository(entity),
    withAdvisoryLock: async (_lock, work) => work(),
    transaction: async work => work({ getRepository }),
  };
  const service = new RssDownloadQueueService(
    database,
    {},
    { snapshot: async () => ({ settings: prefSettings, options: [] }) },
    { connect: async () => ({ categories: async () => qbCategories, torrents: async () => assert.fail('candidate should not query torrents') }) },
    { getMany: async () => new Map(), delete: async () => {} },
    { deliver: async urls => { deliveredUrls.push(...urls); return new Set(); }, queue: { view: async () => undefined, discard: async () => {} } },
  );

  // 1. listMedia 聚合 candidateCount；list() 排除 candidate；listMediaRecords() 跳过 qB 查进度并带回 rssLink。
  const listed = await service.listMedia();
  assert.equal(listed.items.find(item => item.id === 'v-ep').candidateCount, 2);
  assert.equal(listed.items.find(item => item.id === 'v-season').candidateCount, 2);
  assert.equal(listed.items.find(item => item.id === 'v-empty').candidateCount, 0);
  assert.deepEqual((await service.list()).items, []);
  const detail = await service.listMediaRecords('v-ep');
  assert.equal(detail.items.length, 2);
  assert.equal(detail.items[0].rssLink, 'https://example.invalid/p1');

  // 2. candidate 状态不允许设永久保留、不允许单条删全集候选。
  await assert.rejects(() => service.updateMediaRetention('v-ep', { keepForever: true }), /待追更/);
  await assert.rejects(() => service.deleteSeasonRecord('c-s-pack'), /待追更候选/);

  // 3. 分类失效时拦截追更，媒体与候选状态保持不变。
  qbCategories = ['seasons'];
  await assert.rejects(() => service.followMedia('v-ep'), /保存分类「episodes」/);
  assert.equal(mediaMap.get('v-ep').status, 'candidate');
  assert.equal(downloads.find(row => row.id === 'c-ep-1').status, 'candidate');

  // 4. 分集候选追更：全部晋升为 pending 并投递 Redis；重复追更返回 409。
  qbCategories = ['episodes', 'seasons'];
  const followedEp = await service.followMedia('v-ep');
  assert.equal(followedEp.media.status, 'active');
  assert.equal(followedEp.queuedCount, 2);
  assert.equal(followedEp.skippedCount, 0);
  assert.deepEqual(deliveredUrls, ['https://example.invalid/1.torrent', 'https://example.invalid/2.torrent']);
  assert.ok(downloads.filter(row => row.mediaId === 'v-ep').every(row => row.status === 'pending'));
  await assert.rejects(() => service.followMedia('v-ep'), /不处于待追更状态/);

  // 5. 全季候选优先追更：仅保留全季记录并置 isEnded=true / endedAt，删掉旧单期候选。
  deliveredUrls.length = 0;
  const followedSeason = await service.followMedia('v-season');
  assert.equal(followedSeason.media.status, 'active');
  assert.equal(followedSeason.media.isEnded, true);
  assert.ok(followedSeason.media.endedAt instanceof Date);
  assert.equal(followedSeason.queuedCount, 1);
  assert.equal(followedSeason.skippedCount, 1);
  assert.deepEqual(deliveredUrls, ['https://example.invalid/spack.torrent']);
  assert.deepEqual(downloads.filter(row => row.mediaId === 'v-season').map(row => [row.id, row.status]), [['c-s-pack', 'pending']]);

  // 6. 无候选的待追更媒体仍可转为 active 等待后续新期自动下载。
  const followedEmpty = await service.followMedia('v-empty');
  assert.equal(followedEmpty.media.status, 'active');
  assert.equal(followedEmpty.queuedCount, 0);
});
