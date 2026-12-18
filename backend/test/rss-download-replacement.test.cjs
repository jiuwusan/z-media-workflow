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

test('cleanup retains the recorded episode selection and waits for active old downloads', async () => {
  const h = replacementHarness();
  h.whole.episodes = '01,03';
  h.whole.torrentFiles = [1,3];
  h.contents.get(h.whole.torrentHash)[1].priority = 0;
  h.contents.get(h.old.torrentHash)[0].progress = 0.9;
  await h.service.runOnce();
  assert.equal(h.cached.get(h.old.id).status,'waiting');
  assert.deepEqual(h.deleted,[]);

  h.contents.get(h.old.torrentHash)[0].progress = 1;
  await h.service.runOnce();
  assert.deepEqual(h.updates,[]);
  assert.equal(h.whole.episodes,'01,03');
  assert.equal(h.old.episodes,'01');
  assert.deepEqual(h.deleted,[h.old.torrentHash]);
});

test('cleanup keeps episode records linked to another media ID', async () => {
  const h = replacementHarness();
  h.old.mediaId = 'unrelated-media';
  await h.service.runOnce();
  assert.equal(h.cached.get(h.whole.id).status,'verified');
  assert.deepEqual(h.records,[h.whole,h.old]);
  assert.deepEqual(h.deleted,[]);
});
