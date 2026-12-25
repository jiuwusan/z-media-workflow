const assert = require('node:assert/strict');
const { test } = require('node:test');
const { reviewSeasonCompletion, storageOverlaps } = require('../src/util/rss-download-replacement.ts');
const { RssDownloadReplacementService } = require('../src/service/rss-download-replacement.service.ts');

const file = (index, episode, progress = 1, priority = 1) => ({ index, name: 'Series/S02E' + episode + '.mkv', progress, priority });
const season = {seasonNumber:2,episodes:'01,02,03',torrentFiles:[1,2,3]};

test('season completion checks selected file priorities and progress', () => {
  const files = [file(1,'01'),file(2,'02'),file(3,'03')];
  assert.equal(reviewSeasonCompletion(season.torrentFiles,files).status,'verified');
  assert.equal(reviewSeasonCompletion(season.torrentFiles,[file(1,'01'),file(2,'02',0.9),file(3,'03')]).status,'waiting');
  assert.equal(reviewSeasonCompletion(season.torrentFiles,[...files,file(4,'04',0,0)]).status,'verified');
  assert.equal(reviewSeasonCompletion(season.torrentFiles,[...files,file(4,'04')]).status,'review');
  assert.equal(reviewSeasonCompletion([1,2], [file(1,'01',1,6),file(2,'02'),file(3,'03')], true).status,'verified');
});

test('storage checks detect shared and unverifiable paths', () => {
  assert.equal(storageOverlaps('/downloads/season', '/downloads/season/ep01.mkv'),true);
  assert.equal(storageOverlaps('/downloads//season', '/downloads/season/ep01.mkv'),true);
  assert.equal(storageOverlaps('/downloads/season', '/downloads/season-old'),false);
  assert.equal(storageOverlaps('D:\\Media\\Show', 'd:/media/show/E01.mkv'),true);
  assert.equal(storageOverlaps('/downloads/season', '/downloads/../other'),true);
});

function replacementHarness() {
  const seasonHash = 'a'.repeat(40);
  const episodeHash = 'b'.repeat(40);
  const externalHash = 'c'.repeat(40);
  const settings = {enabled:true};
  const common = {mediaId:'media',status:'completed'};
  const whole = {...common,...season,id:'season',type:'season',media:{id:'media',releaseYear:2026},torrentHash:seasonHash,
    torrentFiles:[1,2,3],rssName:'Feed',source:'rss'};
  const old = {...common,id:'old',type:'episode',torrentHash:episodeHash,episodes:'01',
    torrentFiles:[1],rssName:'Feed',source:'rss'};
  const torrents = [
    {hash:seasonHash, tags:['Feed'], progress:1, state:'stalledUP', contentPath:'/media/season',savePath:'/media',category:'seasons'},
    {hash:episodeHash,tags:['Feed'],progress:1,state:'stoppedUP',contentPath:'/media/episodes',savePath:'/media',category:'episodes'},
  ];
  const contents = new Map([
    [seasonHash,[file(1,'01'),file(2,'02'),file(3,'03')].map(entry=>({...entry,name:entry.name.replace('Series/','season/')}))],
    [episodeHash,[{...file(1,'01'),name:'episodes/S02E01.mkv'}]],
    [externalHash,[{...file(1,'01'),name:'external/S02E01.mkv'}]],
  ]);
  const deleted = [];
  const records = [whole,old];
  const cached = new Map();
  const updates = [];
  const faults = {lostResponse:false, deleteRecord:false, keepTorrent:false};
  const filter = criteria => records.filter(row=>Object.entries(criteria).every(([key,value])=>
    value?.type === 'in' ? value.value.includes(row[key]) : typeof value === 'object' ? Boolean(row[key]) : row[key]===value));
  const repository = {find:async({where})=>filter(where),findBy:async where=>filter(where),
    countBy:async where=>filter(where).length,update:async({id},change)=>{
    updates.push({id,...change});
    Object.assign(records.find(row=>row.id===id),change);
    return {affected:1};
  },delete:async(criteria)=>{
    const target = records.find(row => row.id === criteria.id);
    assert.ok(target); assert.equal(criteria.type,'episode'); assert.equal(criteria.torrentHash,target.torrentHash);
    assert.equal(torrents.some(task=>task.hash===target.torrentHash),false);
    if (faults.deleteRecord) throw new Error('database unavailable');
    records.splice(records.indexOf(target),1);
    return {affected:1};
  }};
  const client = {clientKey:'client',
    torrents:async filter=>filter?.hashes?torrents.filter(task=>task.hash===filter.hashes):[...torrents],
    files:async hash=>contents.get(hash),
    deleteTorrentWithFiles:async hash=>{
      const target = records.find(row => row.torrentHash === hash);
      assert.equal(cached.get(target.id).status,'deleting');
      const index=torrents.findIndex(task=>task.hash===hash);
      deleted.push(hash);
      if (!faults.keepTorrent) torrents.splice(index,1);
      if(faults.lostResponse) throw new Error('response lost');
    },
  };
  const service = new RssDownloadReplacementService(
    {getRepository:async()=>repository,withAdvisoryLock:async(_key,work)=>work()},
    {get:async()=>settings},{snapshot:async()=>({settings})},{connect:async()=>client},
    {getMany:async ids=>new Map([...cached].filter(([id])=>ids.includes(id))),save:async(id,state)=>{cached.set(id,structuredClone(state));},
      delete:async id=>{cached.delete(id);}},
  );
  return {service,whole,old,torrents,contents,externalHash,deleted,settings,faults,cached,updates,records};
}

test('recovers an ambiguous response after deleting an owned old torrent', async () => {
  const h = replacementHarness();
  h.faults.lostResponse = true;
  await h.service.runOnce();
  assert.deepEqual(h.deleted,[h.old.torrentHash]);
  assert.equal(h.cached.get(h.whole.id).status,'verified');
  assert.equal(h.cached.get(h.old.id).status,'failed');
  await h.service.runOnce();
  assert.equal(h.cached.get(h.old.id).status,'removed');
  assert.match(h.cached.get(h.old.id).reason,/文件删除结果未能确认/);
  assert.equal(h.deleted.length,1);
  assert.deepEqual(h.records,[h.whole,h.old]);
});

test('retains old tasks overlapping with the new season directory or missing ownership tags, while deleting sibling episodes sharing a show folder', async () => {
  const h = replacementHarness();
  // 与整季新目录重叠时仍坚决保留，防止误删新全集。
  h.torrents[1].contentPath = '/media/season/S02E01.mkv';
  h.contents.set(h.old.torrentHash, [{ ...file(1, '01'), name: 'season/S02E01.mkv' }]);
  await h.service.runOnce();
  assert.match(h.cached.get(h.old.id).reason, /路径重叠/);
  assert.deepEqual(h.deleted, []);

  // 恢复独立分集路径后，无归属标签仍被拦截。
  h.torrents[1].contentPath = '/media/episodes/Show.S02/S02E01.mkv';
  h.contents.set(h.old.torrentHash, [{ ...file(1, '01'), name: 'episodes/Show.S02/S02E01.mkv' }]);
  h.torrents[1].tags = [];
  await h.service.runOnce();
  assert.match(h.cached.get(h.old.id).reason, /归属/);
  assert.deepEqual(h.deleted, []);

  // 同剧同季多个旧分集共用同一个剧集子目录时，不再互相锁死，全部清理。
  h.torrents[1].tags = ['Feed'];
  const secondHash = 'd'.repeat(40);
  const old2 = {
    mediaId: 'media', status: 'completed', id: 'old-2', type: 'episode',
    torrentHash: secondHash, episodes: '02,03', torrentFiles: [1, 2], rssName: 'Feed', source: 'rss',
  };
  h.records.push(old2);
  h.torrents.push({
    hash: secondHash, tags: ['Feed'], progress: 1, state: 'stoppedUP',
    contentPath: '/media/episodes/Show.S02', savePath: '/media', category: 'episodes',
  });
  h.contents.set(secondHash, [
    { ...file(1, '02'), name: 'episodes/Show.S02/S02E02.mkv' },
    { ...file(2, '03'), name: 'episodes/Show.S02/S02E03.mkv' },
  ]);
  await h.service.runOnce();
  assert.deepEqual(h.deleted, [h.old.torrentHash, secondHash]);
  assert.deepEqual(h.records, [h.whole]);
});

test('a completed season removes an old same-season torrent without comparing episode numbers', async () => {
  const h = replacementHarness();
  h.whole.episodes = '02,03';
  h.whole.torrentFiles = [2,3];
  h.contents.get(h.whole.torrentHash)[0].priority = 0;
  h.contents.get(h.old.torrentHash)[0].name = 'episodes/Video.mkv';
  await h.service.runOnce();
  assert.equal(h.cached.get(h.whole.id).status,'verified');
  assert.equal(h.cached.has(h.old.id),false);
  assert.deepEqual(h.deleted,[h.old.torrentHash]);
  assert.deepEqual(h.records,[h.whole]);
});

test('retains the database row until qBittorrent removes the torrent and retries a failed database deletion', async () => {
  const h = replacementHarness();
  h.faults.keepTorrent = true;
  await h.service.runOnce();
  assert.deepEqual(h.records,[h.whole,h.old]);
  assert.equal(h.cached.get(h.old.id).submitted,true);

  h.torrents.pop();
  h.faults.deleteRecord = true;
  await h.service.runOnce();
  assert.deepEqual(h.records,[h.whole,h.old]);

  h.faults.deleteRecord = false;
  await h.service.runOnce();
  assert.deepEqual(h.records,[h.whole]);
  assert.deepEqual(h.deleted,[h.old.torrentHash]);
});

test('cleanup retains the recorded episode selection and directly cleans stalled or incomplete old downloads in downloadPath', async () => {
  const h = replacementHarness();
  h.whole.episodes = '01,03';
  h.whole.torrentFiles = [1,3];
  h.contents.get(h.whole.torrentHash)[1].priority = 0;
  h.old.status = 'added';
  h.torrents[1].progress = 0.9977;
  h.torrents[1].state = 'stalledDL';
  h.torrents[1].downloadPath = '/media/incomplete/episodes';
  h.torrents[1].contentPath = '/media/incomplete/episodes/Show.Mixed/S02E01.mkv';
  h.contents.get(h.old.torrentHash)[0].progress = 0.9977;
  await h.service.runOnce();
  assert.deepEqual(h.updates,[]);
  assert.equal(h.whole.episodes,'01,03');
  assert.equal(h.old.episodes,'01');
  assert.deepEqual(h.deleted,[h.old.torrentHash]);
  assert.deepEqual(h.records,[h.whole]);
});

test('cleanup keeps episode records linked to another media ID', async () => {
  const h = replacementHarness();
  h.old.mediaId = 'unrelated-media';
  await h.service.runOnce();
  assert.equal(h.cached.get(h.whole.id).status,'verified');
  assert.deepEqual(h.records,[h.whole,h.old]);
  assert.deepEqual(h.deleted,[]);
});

function jellyfinReplacementHarness(options = {}) {
  const seasonHash = 'a'.repeat(40);
  const episodeHash = 'b'.repeat(40);
  const settings = { enabled: true };
  const whole = {
    id: 'season', mediaId: 'media', status: 'completed', type: 'season',
    seasonNumber: '01', episodes: '01,02,03', torrentFiles: [1, 2, 3],
    media: {
      id: 'media', name: 'Flowers Bloom', nameZh: '花落花开', releaseYear: 1995, seasonNumber: '01',
      mixedDir: '花落花开.Flowers.Bloom.S01.1995.Mixed',
    },
    torrentHash: seasonHash, rssName: 'Feed', source: 'rss',
  };
  const old = {
    id: 'old', mediaId: 'media', status: 'completed', type: 'episode',
    episodes: '01', torrentFiles: [1], torrentHash: episodeHash, rssName: 'Feed', source: 'rss',
  };
  const torrents = [
    {
      hash: seasonHash, tags: ['Feed'], progress: 1, state: 'stalledUP',
      contentPath: '/MediasVol3/series/花落花开.Hua.Luo.Hua.Kai.S01.1995.2160p',
      savePath: '/MediasVol3/series', category: 'seasons',
    },
    {
      hash: episodeHash, tags: ['Feed'], progress: 1, state: 'stoppedUP',
      contentPath: '/MediasVol3/episodes/花落花开.Flowers.Bloom.S01.1995.Mixed',
      savePath: '/MediasVol3/episodes', category: 'episodes',
    },
  ];
  const contents = new Map([
    [seasonHash, [file(1, '01'), file(2, '02'), file(3, '03')].map(entry => ({
      ...entry, name: '花落花开.Hua.Luo.Hua.Kai.S01.1995.2160p/S01E' + entry.name.slice(-6),
    }))],
    [episodeHash, [{ ...file(1, '01'), name: '花落花开.Flowers.Bloom.S01.1995.Mixed/S01E01.mkv' }]],
  ]);
  const records = [whole, old];
  const recognitionUpdates = [];
  const cached = new Map();
  const filter = criteria => records.filter(row => Object.entries(criteria).every(([key, value]) =>
    value?.type === 'in' ? value.value.includes(row[key]) : typeof value === 'object' ? Boolean(row[key]) : row[key] === value));
  const recordRepo = {
    find: async ({ where }) => filter(where),
    findBy: async where => filter(where),
    countBy: async where => filter(where).length,
    delete: async criteria => {
      const target = records.find(row => row.id === criteria.id);
      records.splice(records.indexOf(target), 1);
      return { affected: 1 };
    },
  };
  const recognitionRepo = {
    update: async (where, change) => {
      recognitionUpdates.push({ where, change });
      return { affected: 1 };
    },
  };
  const qbClient = {
    clientKey: 'client',
    torrents: async q => q?.hashes ? torrents.filter(task => task.hash === q.hashes) : [...torrents],
    files: async hash => contents.get(hash),
    deleteTorrentWithFiles: async hash => {
      const idx = torrents.findIndex(task => task.hash === hash);
      if (idx >= 0) torrents.splice(idx, 1);
    },
  };
  const jfDeleted = [];
  const jfRefreshed = [];
  const jfLibraries = [{
    id: 'lib-tv', name: 'series', mediaType: 'series',
    locations: ['/MediasVol3/episodes', '/MediasVol3/series'],
  }];
  const jfSeries = options.jfSeries ?? [
    { id: 'jf-season', name: '花落花开', path: '/MediasVol3/series/花落花开.Hua.Luo.Hua.Kai.S01.1995.2160p' },
    { id: 'jf-old-mixed', name: '花落花开', path: '/MediasVol3/episodes/花落花开.Flowers.Bloom.S01.1995.Mixed' },
  ];
  const jfClient = {
    libraries: async () => jfLibraries,
    searchSeries: async term => options.emptySearch ? [] : jfSeries.filter(item => item.name.includes(term)),
    listSeries: async () => jfSeries,
    deleteItem: async id => {
      if (options.failDelete) throw new Error('jellyfin delete failed');
      jfDeleted.push(id);
    },
    refreshLibrary: async id => { jfRefreshed.push(id); },
  };
  const jellyfinService = {
    connect: async () => {
      if (options.unconfigured) throw new Error('请先配置 Jellyfin 服务地址和 API Key');
      return jfClient;
    },
  };
  const service = new RssDownloadReplacementService(
    {
      getRepository: async entity => entity?.name === 'MediaRecognitionRecord' ? recognitionRepo : recordRepo,
      withAdvisoryLock: async (_key, work) => work(),
    },
    { get: async () => settings },
    { snapshot: async () => ({ settings }) },
    { connect: async () => qbClient },
    {
      getMany: async ids => new Map([...cached].filter(([id]) => ids.includes(id))),
      save: async (id, state) => { cached.set(id, structuredClone(state)); },
      delete: async id => { cached.delete(id); },
    },
    undefined,
    jellyfinService,
  );
  return { service, whole, old, torrents, contents, records, jfDeleted, jfRefreshed, recognitionUpdates };
}

test('deletes the old episode Jellyfin series and marks recognition removed after all old episodes are cleaned', async () => {
  const h = jellyfinReplacementHarness();
  await h.service.runOnce();
  assert.deepEqual(h.records, [h.whole]);
  assert.deepEqual(h.jfDeleted, ['jf-old-mixed']);
  assert.deepEqual(h.recognitionUpdates, [{
    where: { jellyfinItemId: 'jf-old-mixed' },
    change: { status: 'removed', message: '整季替换已清理旧分集并从 Jellyfin 删除' },
  }]);
  assert.deepEqual(h.jfRefreshed, []);
});

test('falls back to listSeries when searchSeries misses due to title mismatch', async () => {
  const h = jellyfinReplacementHarness({ emptySearch: true });
  await h.service.runOnce();
  assert.deepEqual(h.jfDeleted, ['jf-old-mixed']);
  assert.equal(h.recognitionUpdates.length, 1);
});

test('waits until all old episode records for the media are removed before deleting the Jellyfin episode directory', async () => {
  const h = jellyfinReplacementHarness();
  const secondHash = 'd'.repeat(40);
  h.records.push({
    id: 'old-2', mediaId: 'media', status: 'downloading', type: 'episode',
    episodes: '02', torrentFiles: [1], torrentHash: secondHash, rssName: 'Feed', source: 'rss',
  });
  h.torrents.push({
    hash: secondHash, tags: ['OtherTag'], progress: 0.5, state: 'downloading',
    contentPath: '/MediasVol3/episodes/花落花开.Flowers.Bloom.S01.1995.Mixed',
    savePath: '/MediasVol3/episodes', category: 'episodes',
  });
  h.contents.set(secondHash, [{ ...file(1, '02', 0.5), name: '花落花开.Flowers.Bloom.S01.1995.Mixed/S01E02.mkv' }]);

  await h.service.runOnce();
  assert.equal(h.records.length, 2);
  assert.deepEqual(h.jfDeleted, []);

  h.torrents[1].tags = ['Feed'];
  await h.service.runOnce();
  assert.deepEqual(h.records, [h.whole]);
  assert.deepEqual(h.jfDeleted, ['jf-old-mixed']);
});

test('skips Jellyfin deletion if another torrent still occupies the old episode directory and degrades gracefully on delete failure', async () => {
  const occupied = jellyfinReplacementHarness();
  occupied.torrents.push({
    hash: 'e'.repeat(40), tags: ['Manual'], progress: 1, state: 'stalledUP',
    contentPath: '/MediasVol3/episodes/花落花开.Flowers.Bloom.S01.1995.Mixed',
    savePath: '/MediasVol3/episodes', category: 'episodes',
  });
  await occupied.service.runOnce();
  assert.deepEqual(occupied.records, [occupied.whole]);
  assert.deepEqual(occupied.jfDeleted, []);

  const failing = jellyfinReplacementHarness({ failDelete: true });
  await failing.service.runOnce();
  assert.deepEqual(failing.records, [failing.whole]);
  assert.deepEqual(failing.jfDeleted, []);
  assert.deepEqual(failing.jfRefreshed, ['lib-tv']);
});
