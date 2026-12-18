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
      'MigrateSingleAdminToSystemConfigs1797558000000',
    ]);
    const [baseline, mediaRecognition, mediaTimestamps, mediaStatus, seasonList, downloadTitle, mixedDir, webhookConfigs, singleAdmin] = migrations;
    assert.deepEqual(await source.runMigrations(), []);
    const tables = await source.query('SELECT TABLE_NAME name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME');
    assert.deepEqual(tables.map(row => row.name).sort(), [
      'media_recognition_records', 'media_technical_options', 'migrations', 'rss_downloads', 'rss_media', 'system_configs',
    ]);

    const settings = async name => {
      const [row] = await source.query('SELECT `value` FROM system_configs WHERE name = ?', [name]);
      return row ? JSON.parse(row.value) : null;
    };
    assert.deepEqual(await settings('rss.download'), {
      enabled: false, scanIntervalMinutes: 15, queueAddIntervalSeconds: 10,
      syncFallbackEnabled: false, episodeCategory: null, seasonCategory: null,
    });
    assert.deepEqual(await settings('rss.download.notifications'), { autoConfigure: false });
    assert.deepEqual(await settings('media.recognition'), { refreshWaitSeconds: 30 });
    assert.deepEqual(await settings('integration.feishu'), { webhookUrl: null, secret: null });
    assert.deepEqual(await settings('integration.dingtalk'), { webhookUrl: null, secret: null });
    // 空库迁移后不应自动创建 auth.admin，保留首次 /setup 引导。
    assert.equal(await settings('auth.admin'), null);

    // 验证单管理员迁移在存在旧 users 表管理员时的升级与回退：忽略禁用/删除/普通用户，迁入首个可用管理员。
    await source.undoLastMigration();
    assert.equal((await source.query('SHOW TABLES LIKE ?', ['users'])).length, 1);
    await source.query(`INSERT INTO users (username, password_hash, password_salt, role, is_disabled, is_deleted, session_version)
      VALUES ('ordinary', ?, ?, 'user', 0, 0, 0),
             ('disabled_admin', ?, ?, 'admin', 1, 0, 2),
             ('real_admin', ?, ?, 'admin', 0, 0, 3)`,
      ['a'.repeat(64), '1'.repeat(32), 'b'.repeat(64), '2'.repeat(32), 'c'.repeat(64), '3'.repeat(32)]);
    assert.deepEqual((await source.runMigrations()).map(m => m.name), [singleAdmin.name]);
    assert.deepEqual(await source.query('SHOW TABLES LIKE ?', ['users']), []);
    assert.deepEqual(await settings('auth.admin'), {
      username: 'real_admin',
      passwordHash: 'c'.repeat(64),
      passwordSalt: '3'.repeat(32),
      sessionVersion: 3,
    });

    // 回退后恢复 users 表中的管理员行并清理 auth.admin
    await source.undoLastMigration();
    assert.equal(await settings('auth.admin'), null);
    const restoredUsers = await source.query('SELECT username, password_hash, password_salt, role, session_version FROM users');
    assert.deepEqual(restoredUsers.map(r => ({ ...r })), [{
      username: 'real_admin',
      password_hash: 'c'.repeat(64),
      password_salt: '3'.repeat(32),
      role: 'admin',
      session_version: 3,
    }]);
    await source.query('DELETE FROM users');
    assert.deepEqual((await source.runMigrations()).map(m => m.name), [singleAdmin.name]);
    assert.equal(await settings('auth.admin'), null);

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

    // 回退 singleAdmin / webhookConfigs / mixedDir / title / seasonList 迁移并验证
    await source.undoLastMigration();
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
      seasonList.name, downloadTitle.name, mixedDir.name, webhookConfigs.name, singleAdmin.name,
    ]);
    const migratedRows = await source.query('SELECT id, season_number FROM rss_media WHERE id IN (?, ?, ?)', [savedMedia.id, zeroId, twelveId]);
    const migratedById = new Map(migratedRows.map(row => [row.id, row.season_number]));
    assert.equal(migratedById.get(savedMedia.id), '01');
    assert.equal(migratedById.get(zeroId), '00');
    assert.equal(migratedById.get(twelveId), '12');
    await mediaRepo.delete({ id: savedMedia.id });
    await mediaRepo.delete({ id: zeroId });
    await mediaRepo.delete({ id: twelveId });

    // 回退全部 8 项非基线迁移并验证基线不可回退
    for (let i = 0; i < 8; i++) await source.undoLastMigration();
    assert.deepEqual(await source.query('SHOW TABLES LIKE ?', ['media_recognition_records']), []);
    await assert.rejects(() => source.undoLastMigration(), /基线不可回退/);

    // 验证从基线重新完整迁移
    const nonBaseline = [mediaRecognition.name, mediaTimestamps.name, mediaStatus.name, seasonList.name, downloadTitle.name, mixedDir.name, webhookConfigs.name, singleAdmin.name];
    assert.deepEqual((await source.runMigrations()).map(migration => migration.name), nonBaseline);
  } finally {
    if (source.isInitialized) await source.destroy();
    try {
      if (created) await connection.query('DROP DATABASE `' + database + '`');
    } finally { await connection.end(); }
  }
});
