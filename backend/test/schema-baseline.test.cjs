const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { createConnection } = require('mysql2/promise');
const { DataSource } = require('typeorm');
const { databaseOptions } = require('../src/database/database-options');
const { RssMedia } = require('../src/model/rss-media.entity');
const { RssMediaRecord } = require('../src/model/rss-media-record.entity');

test('database baseline initializes new schemas and preserves existing development data', {
  skip: process.env.SCHEMA_BASELINE_TEST !== '1' && 'Run with an isolated MariaDB schema using SCHEMA_BASELINE_TEST=1',
}, async () => {
  const options = databaseOptions();
  const database = 'media_workflow_baseline_test_' + randomUUID().replaceAll('-', '');
  const connection = await createConnection({
    host: options.host, port: options.port, user: options.username, password: options.password, connectTimeout: 3000,
  });
  const source = new DataSource({ ...options, database });
  let created = false;
  try {
    await connection.query('CREATE DATABASE `' + database + '`');
    created = true;
    await source.initialize();
    const migrations = await source.runMigrations();
    assert.deepEqual(migrations.map(migration => migration.name), [
      'InitializeSchema1796774420000',
      'CreateMediaRecognitionRecords1797004800000',
      'AddRssMediaTimestamps1797177600000',
      'AddRssMediaStatus1797382800000',
      'ChangeRssMediaSeasonNumberToList1797406200000',
      'AddRssDownloadsTitle1797408200000',
      'AddRssMediaMixedDir1797482400000',
      'AddWebhookSystemConfigs1797487200000',
    ]);
    const [baseline, mediaRecognition, mediaTimestamps, mediaStatus, seasonList, downloadTitle, mixedDir, webhookConfigs] = migrations;
    assert.deepEqual(await source.runMigrations(), []);
    const tables = await source.query('SELECT TABLE_NAME name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME');
    assert.deepEqual(tables.map(row => row.name).sort(), [
      'media_recognition_records', 'media_technical_options', 'migrations', 'rss_downloads', 'rss_media', 'system_configs', 'users',
    ]);

    const settings = async name => {
      const [row] = await source.query('SELECT `value` FROM system_configs WHERE name = ?', [name]);
      return JSON.parse(row.value);
    };
    assert.deepEqual(await settings('rss.download'), {
      enabled: false, scanIntervalMinutes: 15, queueAddIntervalSeconds: 10,
      syncFallbackEnabled: false, episodeCategory: null, seasonCategory: null,
    });
    assert.deepEqual(await settings('rss.download.notifications'), { autoConfigure: false });
    assert.deepEqual(await settings('media.recognition'), { refreshWaitSeconds: 30 });
    assert.deepEqual(await settings('integration.feishu'), { webhookUrl: null, secret: null });
    assert.deepEqual(await settings('integration.dingtalk'), { webhookUrl: null, secret: null });

    const jellyfinItemId = 'a'.repeat(32);
    await source.query(`INSERT INTO media_recognition_records (jellyfin_item_id, jellyfin_library_id, media_type)
      VALUES (?, ?, 'movie')`, [jellyfinItemId, 'b'.repeat(32)]);
    const taskId = randomUUID();
    const readTaskId = async () => (await source.query(
      'SELECT last_task_id FROM media_recognition_records WHERE jellyfin_item_id = ?', [jellyfinItemId],
    ))[0].last_task_id;
    assert.equal(await readTaskId(), null);
    await source.query('UPDATE media_recognition_records SET last_task_id = ? WHERE jellyfin_item_id = ?', [taskId, jellyfinItemId]);
    assert.equal(await readTaskId(), taskId);

    // 验证 rss_media 多季字符串、状态列、mixed_dir 与 rss_downloads.title 读写及回退
    const mediaRepo = source.getRepository(RssMedia);
    const recordRepo = source.getRepository(RssMediaRecord);
    const savedMedia = await mediaRepo.save(mediaRepo.create({
      name: 'Status Fixture', seasonNumber: '01,02', releaseYear: 2026, mixedDir: 'Status.Fixture.S01.2026.Mixed',
    }));
    const savedRecord = await recordRepo.save(recordRepo.create({
      mediaId: savedMedia.id, type: 'season', episodes: '01;01', title: '贵妃生存法则 S01-S02 2023', reason: 'title fixture',
    }));
    assert.equal((await recordRepo.findOneByOrFail({ id: savedRecord.id })).title, '贵妃生存法则 S01-S02 2023');
    await recordRepo.delete({ id: savedRecord.id });
    const fetchedMedia = await mediaRepo.findOneByOrFail({ id: savedMedia.id });
    assert.equal(fetchedMedia.seasonNumber, '01,02');
    assert.equal(fetchedMedia.mixedDir, 'Status.Fixture.S01.2026.Mixed');
    assert.equal(fetchedMedia.status, 'active');
    assert.equal(fetchedMedia.statusUpdatedAt, null);
    assert.equal(fetchedMedia.cleanupNote, null);
    await mediaRepo.update({ id: savedMedia.id }, { status: 'blocked', statusUpdatedAt: new Date('2026-12-16T00:00:00.000Z'), cleanupNote: '已屏蔽' });
    const updatedMedia = await mediaRepo.findOneByOrFail({ id: savedMedia.id });
    assert.equal(updatedMedia.status, 'blocked');
    assert.equal(updatedMedia.cleanupNote, '已屏蔽');

    // 回退 webhookConfigs 与 mixedDir 迁移并验证列与配置清理
    await source.undoLastMigration();
    const webhookRows = await source.query("SELECT name FROM system_configs WHERE name IN ('integration.feishu', 'integration.dingtalk')");
    assert.deepEqual(webhookRows, []);

    await source.undoLastMigration();
    const mixedDirColumn = await source.query(
      "SELECT COLUMN_NAME name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'rss_media' AND COLUMN_NAME = 'mixed_dir'",
    );
    assert.deepEqual(mixedDirColumn, []);

    await source.undoLastMigration();
    const titleColumn = await source.query(
      "SELECT COLUMN_NAME name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'rss_downloads' AND COLUMN_NAME = 'title'",
    );
    assert.deepEqual(titleColumn, []);

    await source.undoLastMigration();
    const [revertedRow] = await source.query('SELECT season_number FROM rss_media WHERE id = ?', [savedMedia.id]);
    assert.equal(Number(revertedRow.season_number), 1);
    const [zeroId, twelveId] = [randomUUID(), randomUUID()];
    await source.query("INSERT INTO rss_media (id, name, season_number) VALUES (?, 'Zero', 0), (?, 'Twelve', 12)", [zeroId, twelveId]);
    assert.deepEqual((await source.runMigrations()).map(migration => migration.name), [
      seasonList.name, downloadTitle.name, mixedDir.name, webhookConfigs.name,
    ]);
    const migratedRows = await source.query('SELECT id, season_number FROM rss_media WHERE id IN (?, ?, ?)', [savedMedia.id, zeroId, twelveId]);
    const migratedById = new Map(migratedRows.map(row => [row.id, row.season_number]));
    assert.equal(migratedById.get(savedMedia.id), '01');
    assert.equal(migratedById.get(zeroId), '00');
    assert.equal(migratedById.get(twelveId), '12');
    await mediaRepo.delete({ id: savedMedia.id });
    await mediaRepo.delete({ id: zeroId });
    await mediaRepo.delete({ id: twelveId });

    // 回退至 timestamps 之前并验证回填逻辑
    for (let i = 0; i < 6; i++) await source.undoLastMigration();
    const statusColumns = await source.query(
      "SELECT COLUMN_NAME name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'rss_media' AND COLUMN_NAME IN ('status', 'status_updated_at', 'cleanup_note')",
    );
    assert.deepEqual(statusColumns, []);

    const [seasonMediaId, episodeMediaId, emptyMediaId, existingMediaId] = Array.from({ length: 4 }, () => randomUUID());
    for (const id of [seasonMediaId, episodeMediaId, emptyMediaId, existingMediaId]) {
      await source.query('INSERT INTO rss_media (id, season_number) VALUES (?, 1)', [id]);
    }
    for (const [id, type, date] of [
      [seasonMediaId, 'episode', '2026-01-01'], [seasonMediaId, 'season', '2026-01-05'], [seasonMediaId, 'season', '2026-01-03'],
      [episodeMediaId, 'episode', '2026-01-04'], [episodeMediaId, 'episode', '2026-01-02'],
      [existingMediaId, 'season', '2026-01-06'],
    ]) {
      await source.query(`INSERT INTO rss_downloads (id, media_id, type, episodes, reason, created_at)
        VALUES (?, ?, ?, '01', 'time fixture', ?)`, [randomUUID(), id, type, date]);
    }
    await source.query('ALTER TABLE rss_media ADD COLUMN created_at DATETIME(3) NULL');
    await source.query("UPDATE rss_media SET created_at = '2025-12-31' WHERE id = ?", [existingMediaId]);
    const dates = async id => {
      const [row] = await source.query(`SELECT DATE_FORMAT(created_at, '%Y-%m-%d') AS createdAt,
        DATE_FORMAT(ended_at, '%Y-%m-%d') AS endedAt FROM rss_media WHERE id = ?`, [id]);
      return { ...row };
    };
    const tailMigrations = [mediaTimestamps.name, mediaStatus.name, seasonList.name, downloadTitle.name, mixedDir.name, webhookConfigs.name];
    assert.deepEqual((await source.runMigrations()).map(migration => migration.name), tailMigrations);
    assert.deepEqual(await dates(seasonMediaId), { createdAt: '2026-01-03', endedAt: '2026-01-03' });
    assert.deepEqual(await dates(episodeMediaId), { createdAt: '2026-01-02', endedAt: null });
    assert.deepEqual(await dates(emptyMediaId), { createdAt: null, endedAt: null });
    assert.deepEqual(await dates(existingMediaId), { createdAt: '2025-12-31', endedAt: '2026-01-06' });

    // 回退全部非基线迁移并验证基线不可回退
    for (let i = 0; i < 7; i++) await source.undoLastMigration();
    assert.deepEqual(await source.query('SHOW TABLES LIKE ?', ['media_recognition_records']), []);
    const [index] = await source.query(
      "SELECT SUB_PART size FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'rss_downloads' AND INDEX_NAME = 'IX_rss_downloads_torrent_url'",
    );
    assert.equal(Number(index.size), 191);

    const mediaId = randomUUID(), downloadId = randomUUID();
    await source.query("INSERT INTO rss_media (id, name, season_number) VALUES (?, 'Example', 1)", [mediaId]);
    await source.query(`
      INSERT INTO rss_downloads (id, media_id, type, episodes, reason, torrent_files)
      VALUES (?, ?, 'episode', '07', 'existing fixture', '[2]')
    `, [downloadId, mediaId]);
    const existingSettings = { autoConfigure: true, callbackToken: 'fixture-token' };
    await source.query('UPDATE system_configs SET `value` = ? WHERE name = ?',
      [JSON.stringify(existingSettings), 'rss.download.notifications']);
    const previousName = 'ExistingDevelopmentSchema1796774419000';
    await source.query('UPDATE migrations SET name = ?, timestamp = ? WHERE name = ?',
      [previousName, 1796774419000, baseline.name]);
    const allMigrations = [baseline.name, mediaRecognition.name, ...tailMigrations];
    assert.deepEqual((await source.runMigrations()).map(migration => migration.name), allMigrations);
    assert.deepEqual((await source.query('SELECT name FROM migrations ORDER BY id')).map(row => row.name),
      [previousName, ...allMigrations]);
    assert.deepEqual(await settings('rss.download.notifications'), existingSettings);
    const [preserved] = await source.query('SELECT media_id, episodes, torrent_files FROM rss_downloads WHERE id = ?', [downloadId]);
    assert.deepEqual({ ...preserved }, { media_id: mediaId, episodes: '07', torrent_files: [2] });
    const [downloadDate] = await source.query("SELECT DATE_FORMAT(created_at, '%Y-%m-%d') AS createdAt FROM rss_downloads WHERE id = ?", [downloadId]);
    assert.deepEqual(await dates(mediaId), { createdAt: downloadDate.createdAt, endedAt: null });
    const [migratedSeason] = await source.query('SELECT season_number FROM rss_media WHERE id = ?', [mediaId]);
    assert.equal(migratedSeason.season_number, '01');
    for (let i = 0; i < 7; i++) await source.undoLastMigration();
    await assert.rejects(() => source.undoLastMigration(), /基线不可回退/);
  } finally {
    if (source.isInitialized) await source.destroy();
    try {
      if (created) await connection.query('DROP DATABASE `' + database + '`');
    } finally { await connection.end(); }
  }
});
