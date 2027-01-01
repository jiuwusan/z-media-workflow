const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { createConnection } = require('mysql2/promise');
const { DataSource } = require('typeorm');
const { databaseOptions } = require('../src/database/database-options');
const { JellyfinSubscriptionFeedback } = require('../src/model/jellyfin-subscription-feedback.entity');
const { JellyfinSubscriptionVersion } = require('../src/model/jellyfin-subscription-version.entity');
const { JellyfinSubscription } = require('../src/model/jellyfin-subscription.entity');
const { JellyfinUser } = require('../src/model/jellyfin-user.entity');
const { MediaRecognitionRecord } = require('../src/model/media-recognition.entity');
const { MediaTechnicalOption } = require('../src/model/media-technical-option.entity');
const { RssArticleEntity } = require('../src/model/rss-article.entity');
const { RssDownloadRule } = require('../src/model/rss-download-rule.entity');
const { RssFeed } = require('../src/model/rss-feed.entity');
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
      'CreateJellyfinSubscriptions1797938100000',
      'AddRssMovieSupport1798171406076',
      'ChangeRssMediaReleaseYearToString1798181473011',
      'AddDescriptionFallback1798191882119',
      'CreateScheduledTaskRuns1798257504269',
      'UpgradeRssDownloadMultiRules1798704510591',
      'DropMediaTechnicalOptionPriority1798732929595',
      'CreateSelfManagedRssTables1798816442797',
    ]);
    const [baseline, mediaRecognition, mediaTimestamps, mediaStatus, seasonList, downloadTitle, mixedDir, webhookConfigs, singleAdmin, jellyfinSubscriptions, rssMovieSupport, releaseYearString, descriptionFallback, scheduledTaskRuns, multiRules, dropOptionPriority, selfManagedRss] = migrations;
    assert.deepEqual(await source.runMigrations(), []);
    const tables = await source.query('SELECT TABLE_NAME name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME');
    assert.deepEqual(tables.map(row => row.name).sort(), [
      'jellyfin_subscription_feedbacks', 'jellyfin_subscription_versions', 'jellyfin_subscriptions', 'jellyfin_users',
      'media_recognition_records', 'media_technical_options', 'migrations', 'rss_articles', 'rss_download_rules', 'rss_downloads',
      'rss_feeds', 'rss_media', 'scheduled_task_runs', 'system_configs',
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

    // 验证 Jellyfin 订阅四张表的实体读写、唯一约束、RESTRICT/CASCADE 外键与迁移回退。
    const jfUserRepo = source.getRepository(JellyfinUser);
    const jfSubRepo = source.getRepository(JellyfinSubscription);
    const jfVerRepo = source.getRepository(JellyfinSubscriptionVersion);
    const jfFbRepo = source.getRepository(JellyfinSubscriptionFeedback);

    const savedJfUser = await jfUserRepo.save(jfUserRepo.create({
      jellyfinUserId: 'f'.repeat(32),
      jellyfinUsername: 'alice',
      jellyfinPassword: 'secret-password',
      note: '客厅电视',
    }));
    await assert.rejects(() => jfUserRepo.save(jfUserRepo.create({
      jellyfinUserId: 'f'.repeat(32),
      jellyfinUsername: 'alice-dup',
      jellyfinPassword: 'secret-password',
      note: null,
    })));

    const subId = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const subIdCase = 'c1b2c3d4e5f60718293a4b5c6d7e8f90';
    const token = 'Sample-Token-Value-123456';
    await jfSubRepo.save(jfSubRepo.create({
      id: subId,
      label: '客厅电视订阅',
      userId: savedJfUser.id,
      useProxy: false,
      resolution: '1080p',
      totalBitrateBps: 4_000_000,
      refreshIntervalSeconds: 900,
      minClientVersionCode: 72,
      enabled: true,
      currentRevision: 1,
      token,
    }));
    // 验证明文令牌唯一索引大小写敏感：相同大小写冲突，不同大小写允许共存。
    await assert.rejects(() => jfSubRepo.save(jfSubRepo.create({
      id: 'b1b2c3d4e5f60718293a4b5c6d7e8f90',
      label: '重复令牌',
      userId: savedJfUser.id,
      useProxy: false,
      resolution: '1080p',
      totalBitrateBps: 4_000_000,
      refreshIntervalSeconds: 900,
      minClientVersionCode: 72,
      enabled: true,
      currentRevision: 1,
      token,
    })));
    await jfSubRepo.save(jfSubRepo.create({
      id: subIdCase,
      label: '大小写区分令牌',
      userId: savedJfUser.id,
      useProxy: false,
      resolution: '1080p',
      totalBitrateBps: 4_000_000,
      refreshIntervalSeconds: 900,
      minClientVersionCode: 72,
      enabled: true,
      currentRevision: 1,
      token: token.toLowerCase(),
    }));
    await jfSubRepo.delete({ id: subIdCase });
    // 被订阅引用的托管用户受 ON DELETE RESTRICT 保护，不能直接删除。
    await assert.rejects(() => jfUserRepo.delete({ id: savedJfUser.id }));

    const summary = {
      useProxy: false,
      proxyHost: null,
      proxyPort: null,
      jellyfinBaseUrl: 'https://jf.example.com',
      jellyfinUsername: 'alice',
      resolution: '1080p',
      totalBitrateBps: 4_000_000,
      refreshIntervalSeconds: 900,
      minClientVersionCode: 72,
    };
    const savedVer = await jfVerRepo.save(jfVerRepo.create({
      subscriptionId: subId,
      revision: 1,
      snapshotJson: '{"schemaVersion":3}',
      summaryJson: summary,
      note: '首次创建',
    }));
    assert.deepEqual((await jfVerRepo.findOneByOrFail({ id: savedVer.id })).summaryJson, summary);
    await assert.rejects(() => jfVerRepo.save(jfVerRepo.create({
      subscriptionId: subId,
      revision: 1,
      snapshotJson: '{}',
      summaryJson: summary,
      note: '重复版本',
    })));

    const deviceId = 'device-living-room-tv-01';
    await jfFbRepo.save(jfFbRepo.create({
      subscriptionId: subId,
      deviceId,
      platform: 'android',
      versionCode: 72,
      revision: 1,
      status: 'applied',
      errorCode: '',
      seenAt: new Date('2026-12-22T12:00:00.000Z'),
    }));
    await assert.rejects(() => jfFbRepo.save(jfFbRepo.create({
      subscriptionId: subId,
      deviceId,
      platform: 'android',
      versionCode: 72,
      revision: 1,
      status: 'synced',
      errorCode: '',
      seenAt: new Date('2026-12-22T12:01:00.000Z'),
    })));

    // 删除订阅级联清理版本和反馈，之后可删除无引用的托管用户。
    await jfSubRepo.delete({ id: subId });
    assert.equal(await jfVerRepo.countBy({ subscriptionId: subId }), 0);
    assert.equal(await jfFbRepo.countBy({ subscriptionId: subId }), 0);
    await jfUserRepo.delete({ id: savedJfUser.id });

    // 验证电影媒体、电影合集起止年份串、root_dir / description 与 media_recognition_records.extra / match_method 读写及迁移回退。
    const movieMediaRepo = source.getRepository(RssMedia);
    const movieRecordRepo = source.getRepository(RssMediaRecord);
    const recognitionRepo = source.getRepository(MediaRecognitionRecord);
    const savedMovie = await movieMediaRepo.save(movieMediaRepo.create({
      type: 'movie', name: 'Without Remorse', nameZh: '无名火之歃血同盟', releaseYear: '2026', seasonNumber: '', isEnded: true,
      rootDir: '无名火之歃血同盟.Without.Remorse.2026', description: '<img src="https://img.example/p.jpg" />简介',
    }));
    const savedCollection = await movieMediaRepo.save(movieMediaRepo.create({
      type: 'movie', name: 'SAW', nameZh: null, releaseYear: '2004,2017', seasonNumber: '', isEnded: true,
    }));
    const savedMovieRecord = await movieRecordRepo.save(movieRecordRepo.create({
      mediaId: savedMovie.id, type: 'movie', episodes: '', title: '[电影]Without Remorse 2026', reason: 'movie fixture',
    }));
    const descRecId = 'd'.repeat(32);
    await recognitionRepo.save(recognitionRepo.create({
      jellyfinItemId: descRecId, jellyfinLibraryId: 'e'.repeat(32), mediaType: 'series',
      matchMethod: 'rss_desc', status: 'recognized',
      extra: { metadata: { posterUrl: 'https://img.example/p.jpg', posterStatus: 'failed', posterError: 'timeout', rssMediaId: savedMovie.id } },
    }));
    const fetchedMovie = await movieMediaRepo.findOneByOrFail({ id: savedMovie.id });
    assert.equal(fetchedMovie.type, 'movie');
    assert.equal(fetchedMovie.releaseYear, '2026');
    assert.equal(fetchedMovie.rootDir, '无名火之歃血同盟.Without.Remorse.2026');
    assert.equal(fetchedMovie.description, '<img src="https://img.example/p.jpg" />简介');
    assert.equal((await movieMediaRepo.findOneByOrFail({ id: savedCollection.id })).releaseYear, '2004,2017');
    assert.equal((await movieRecordRepo.findOneByOrFail({ id: savedMovieRecord.id })).type, 'movie');
    const fetchedDescRec = await recognitionRepo.findOneByOrFail({ jellyfinItemId: descRecId });
    assert.equal(fetchedDescRec.matchMethod, 'rss_desc');
    assert.deepEqual(fetchedDescRec.extra, {
      metadata: { posterUrl: 'https://img.example/p.jpg', posterStatus: 'failed', posterError: 'timeout', rssMediaId: savedMovie.id },
    });

    // 验证多规则表 rss_download_rules、成人(av)类型、唯一名称约束、ON DELETE SET NULL 外键解绑及迁移回退与重升。
    const ruleRepo = source.getRepository(RssDownloadRule);
    const savedAvRule = await ruleRepo.save(ruleRepo.create({
      name: 'M-Team 中字成人规则',
      enabled: true,
      sortOrder: 10,
      jellyfinLibraryId: '1'.repeat(32),
      jellyfinLibraryName: '私人电影',
      jellyfinLibraryType: 'movie',
      resourceTypes: ['av'],
      feeds: [{ uid: 'feed-mteam', name: 'M-Team - TP' }],
      qbCategory: 'adult',
      selectedOptions: {},
      requiredKeywords: ['中字'],
      blockedWords: ['有碼'],
      minReleaseYear: null,
      varietyMode: 'candidate',
      retentionDays: 30,
    }));
    await assert.rejects(() => ruleRepo.save(ruleRepo.create({
      name: 'M-Team 中字成人规则',
      enabled: false,
      sortOrder: 20,
      jellyfinLibraryId: '1'.repeat(32),
      jellyfinLibraryName: '私人电影',
      jellyfinLibraryType: 'movie',
      resourceTypes: ['av'],
      feeds: [{ uid: 'feed-mteam', name: 'M-Team - TP' }],
      qbCategory: 'adult',
      selectedOptions: {},
      requiredKeywords: [],
      blockedWords: [],
      minReleaseYear: null,
      varietyMode: 'candidate',
      retentionDays: 30,
    })));
    const savedAvMedia = await movieMediaRepo.save(movieMediaRepo.create({
      type: 'av',
      name: 'DSOD-151',
      nameZh: null,
      releaseYear: null,
      seasonNumber: '',
      isEnded: true,
      ruleId: savedAvRule.id,
      rootDir: 'DSOD-151',
    }));
    const savedAvRecord = await movieRecordRepo.save(movieRecordRepo.create({
      mediaId: savedAvMedia.id,
      type: 'av',
      episodes: '',
      title: '[AV(無碼)/HD Uncensored]DSOD-151 中文字幕',
      reason: 'av fixture',
    }));
    // 验证 v1.10 精简结构：rss_media 不含冗余媒体库快照列且不建外键，rss_downloads 不含 rule_id / qb_category 冗余列。
    const redundantCols = await source.query(`
      SELECT TABLE_NAME tbl, COLUMN_NAME col FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND ((TABLE_NAME = 'rss_media' AND COLUMN_NAME IN ('jellyfin_library_id', 'jellyfin_library_name'))
          OR (TABLE_NAME = 'rss_downloads' AND COLUMN_NAME IN ('rule_id', 'qb_category')))
    `);
    assert.deepEqual(redundantCols, []);
    const ruleFks = await source.query(`
      SELECT CONSTRAINT_NAME name FROM information_schema.TABLE_CONSTRAINTS
      WHERE TABLE_SCHEMA = DATABASE() AND CONSTRAINT_TYPE = 'FOREIGN KEY'
        AND CONSTRAINT_NAME IN ('FK_rss_media_rule', 'FK_rss_downloads_rule')
    `);
    assert.deepEqual(ruleFks, []);
    const fetchedAvMedia = await movieMediaRepo.findOneByOrFail({ id: savedAvMedia.id });
    const fetchedAvRecord = await movieRecordRepo.findOneByOrFail({ id: savedAvRecord.id });
    assert.equal(fetchedAvMedia.ruleId, savedAvRule.id);
    assert.equal(fetchedAvRecord.type, 'av');
    await movieRecordRepo.delete({ id: savedAvRecord.id });
    await movieMediaRepo.delete({ id: savedAvMedia.id });
    await ruleRepo.delete({ id: savedAvRule.id });

    // 验证自管 RSS 订阅表 rss_feeds（含默认 max_articles = 100 与唯一名称约束）与 rss_articles（联合唯一 GUID 与级联删除）及迁移回退。
    const feedRepo = source.getRepository(RssFeed);
    const articleRepo = source.getRepository(RssArticleEntity);
    const savedFeed = await feedRepo.save(feedRepo.create({
      name: 'M-Team - TP',
      url: 'https://rss.m-team.cc/api/rss/fetch?categories=410',
      siteTitle: 'M-Team - TP',
    }));
    assert.equal(savedFeed.maxArticles, 100);
    assert.equal(savedFeed.enabled, true);
    await assert.rejects(() => feedRepo.save(feedRepo.create({
      name: 'M-Team - TP',
      url: 'https://example.org/dup.xml',
    })));
    await articleRepo.save(articleRepo.create({
      feedId: savedFeed.id,
      articleGuid: '1325096',
      title: '[AV(無碼)/HD Uncensored]DSOD-151',
      torrentUrl: 'https://rss.m-team.cc/api/rss/dlv2?sign=abc&t=1798800000&tid=1325096&uid=1',
      canonicalTorrentUrl: 'https://rss.m-team.cc/api/rss/dlv2?tid=1325096&uid=1',
      fetchedAt: new Date('2027-01-01T12:00:00.000Z'),
    }));
    await assert.rejects(() => articleRepo.save(articleRepo.create({
      feedId: savedFeed.id,
      articleGuid: '1325096',
      title: 'Duplicate GUID',
      fetchedAt: new Date('2027-01-01T12:01:00.000Z'),
    })));
    await feedRepo.delete({ id: savedFeed.id });
    assert.equal(await articleRepo.countBy({ feedId: savedFeed.id }), 0);

    await source.undoLastMigration();
    assert.deepEqual(await source.query("SHOW TABLES LIKE 'rss_articles'"), []);
    assert.deepEqual(await source.query("SHOW TABLES LIKE 'rss_feeds'"), []);

    // 验证 v1.11 移除 media_technical_options.priority 列及回退恢复默认值 100。
    const priorityColAfterUp = await source.query(
      "SELECT COLUMN_NAME name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'media_technical_options' AND COLUMN_NAME = 'priority'",
    );
    assert.deepEqual(priorityColAfterUp, []);
    const optionRepo = source.getRepository(MediaTechnicalOption);
    await optionRepo.save(optionRepo.create({
      category: 'resolution',
      value: '2160p',
      displayName: '2160p',
      aliases: ['4K'],
      enabled: false,
    }));
    const savedOpt = await optionRepo.findOneByOrFail({ category: 'resolution', value: '2160p' });
    assert.equal('priority' in savedOpt, false);
    await source.undoLastMigration();
    const [revertedOpt] = await source.query(
      "SELECT priority FROM media_technical_options WHERE category = 'resolution' AND value = '2160p'",
    );
    assert.equal(Number(revertedOpt.priority), 100);
    await source.query("DELETE FROM media_technical_options WHERE category = 'resolution' AND value = '2160p'");

    // 先回退 multiRules 与 scheduledTaskRuns，再验证 descriptionFallback 迁移可逆回退并重新升级。
    await source.undoLastMigration();
    assert.deepEqual(await source.query("SHOW TABLES LIKE 'rss_download_rules'"), []);
    await source.undoLastMigration();
    assert.deepEqual(await source.query("SHOW TABLES LIKE 'scheduled_task_runs'"), []);

    await source.undoLastMigration();
    const extraCol = await source.query(
      "SELECT COLUMN_NAME name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'media_recognition_records' AND COLUMN_NAME = 'extra'",
    );
    assert.deepEqual(extraCol, []);
    const rootDirCol = await source.query(
      "SELECT COLUMN_NAME name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'rss_media' AND COLUMN_NAME IN ('root_dir', 'description')",
    );
    assert.deepEqual(rootDirCol, []);
    await recognitionRepo.delete({ jellyfinItemId: descRecId });

    // 验证 releaseYearString 迁移回退把 '2004,2017' 收敛为起始年 2004 并恢复 SMALLINT，再升级还原为 VARCHAR(16)。
    await source.undoLastMigration();
    const [revertedCollection] = await source.query('SELECT release_year FROM rss_media WHERE id = ?', [savedCollection.id]);
    assert.equal(Number(revertedCollection.release_year), 2004);
    assert.deepEqual((await source.runMigrations()).map(m => m.name), [
      releaseYearString.name, descriptionFallback.name, scheduledTaskRuns.name, multiRules.name, dropOptionPriority.name, selfManagedRss.name,
    ]);
    assert.equal((await movieMediaRepo.findOneByOrFail({ id: savedCollection.id })).releaseYear, '2004');

    await movieRecordRepo.delete({ id: savedMovieRecord.id });
    await movieMediaRepo.delete({ id: savedCollection.id });
    await movieMediaRepo.delete({ id: savedMovie.id });
    for (let i = 0; i < 7; i++) await source.undoLastMigration();
    const mediaTypeCol = await source.query(
      "SELECT COLUMN_NAME name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'rss_media' AND COLUMN_NAME = 'type'",
    );
    assert.deepEqual(mediaTypeCol, []);

    // 验证 Jellyfin 订阅迁移回退清理四张表及全局配置键，再回退 singleAdmin 验证旧管理员迁移。
    await source.query("INSERT INTO system_configs (name, `value`) VALUES ('jellyfin.subscription', '{\"serverInstanceId\":\"x\"}')");
    await source.undoLastMigration();
    assert.equal(await settings('jellyfin.subscription'), null);
    assert.deepEqual(await source.query("SHOW TABLES LIKE 'jellyfin_%'"), []);

    // 验证单管理员迁移在存在旧 users 表管理员时的升级与回退：忽略禁用/删除/普通用户，迁入首个可用管理员。
    await source.undoLastMigration();
    assert.equal((await source.query('SHOW TABLES LIKE ?', ['users'])).length, 1);
    await source.query(`INSERT INTO users (username, password_hash, password_salt, role, is_disabled, is_deleted, session_version)
      VALUES ('ordinary', ?, ?, 'user', 0, 0, 0),
             ('disabled_admin', ?, ?, 'admin', 1, 0, 2),
             ('real_admin', ?, ?, 'admin', 0, 0, 3)`,
      ['a'.repeat(64), '1'.repeat(32), 'b'.repeat(64), '2'.repeat(32), 'c'.repeat(64), '3'.repeat(32)]);
    assert.deepEqual((await source.runMigrations()).map(m => m.name), [
      singleAdmin.name, jellyfinSubscriptions.name, rssMovieSupport.name, releaseYearString.name,
      descriptionFallback.name, scheduledTaskRuns.name, multiRules.name, dropOptionPriority.name, selfManagedRss.name,
    ]);
    assert.deepEqual(await source.query('SHOW TABLES LIKE ?', ['users']), []);
    assert.deepEqual(await settings('auth.admin'), {
      username: 'real_admin',
      passwordHash: 'c'.repeat(64),
      passwordSalt: '3'.repeat(32),
      sessionVersion: 3,
    });

    // 回退后恢复 users 表中的管理员行并清理 auth.admin
    for (let i = 0; i < 9; i++) await source.undoLastMigration();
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
    assert.deepEqual((await source.runMigrations()).map(m => m.name), [
      singleAdmin.name, jellyfinSubscriptions.name, rssMovieSupport.name, releaseYearString.name,
      descriptionFallback.name, scheduledTaskRuns.name, multiRules.name, dropOptionPriority.name, selfManagedRss.name,
    ]);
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
      name: 'Status Fixture', seasonNumber: '01,02', releaseYear: '2026', mixedDir: 'Status.Fixture.S01.2026.Mixed',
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

    // 回退 selfManagedRss / dropOptionPriority / multiRules / scheduledTaskRuns / descriptionFallback / releaseYearString / rssMovieSupport / jellyfinSubscriptions / singleAdmin / webhookConfigs / mixedDir / title / seasonList 迁移并验证
    for (let i = 0; i < 10; i++) await source.undoLastMigration();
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
      seasonList.name, downloadTitle.name, mixedDir.name, webhookConfigs.name, singleAdmin.name, jellyfinSubscriptions.name,
      rssMovieSupport.name, releaseYearString.name, descriptionFallback.name, scheduledTaskRuns.name, multiRules.name, dropOptionPriority.name, selfManagedRss.name,
    ]);
    const migratedRows = await source.query('SELECT id, type, season_number FROM rss_media WHERE id IN (?, ?, ?)', [savedMedia.id, zeroId, twelveId]);
    const migratedById = new Map(migratedRows.map(row => [row.id, row]));
    assert.equal(migratedById.get(savedMedia.id).season_number, '01');
    assert.equal(migratedById.get(savedMedia.id).type, 'series');
    assert.equal(migratedById.get(zeroId).season_number, '00');
    assert.equal(migratedById.get(twelveId).season_number, '12');
    await mediaRepo.delete({ id: savedMedia.id });
    await mediaRepo.delete({ id: zeroId });
    await mediaRepo.delete({ id: twelveId });

    // 回退全部 16 项非基线迁移并验证基线不可回退
    for (let i = 0; i < 16; i++) await source.undoLastMigration();
    assert.deepEqual(await source.query('SHOW TABLES LIKE ?', ['media_recognition_records']), []);
    await assert.rejects(() => source.undoLastMigration(), /基线不可回退/);

    // 验证从基线重新完整迁移
    const nonBaseline = [
      mediaRecognition.name, mediaTimestamps.name, mediaStatus.name, seasonList.name,
      downloadTitle.name, mixedDir.name, webhookConfigs.name, singleAdmin.name, jellyfinSubscriptions.name,
      rssMovieSupport.name, releaseYearString.name, descriptionFallback.name, scheduledTaskRuns.name, multiRules.name,
      dropOptionPriority.name, selfManagedRss.name,
    ];
    assert.deepEqual((await source.runMigrations()).map(migration => migration.name), nonBaseline);
  } finally {
    if (source.isInitialized) await source.destroy();
    try {
      if (created) await connection.query('DROP DATABASE `' + database + '`');
    } finally { await connection.end(); }
  }
});
