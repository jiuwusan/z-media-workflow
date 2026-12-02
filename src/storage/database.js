import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync, existsSync, openSync, closeSync } from 'node:fs';
import path from 'node:path';

export function openWorkflowDatabase(filename) {
  if (filename !== ':memory:') {
    const directory = path.dirname(filename);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    // Protect existing installations before any configuration secrets are written.
    // Windows uses the containing directory's inherited ACLs rather than POSIX modes.
    if (process.platform !== 'win32') chmodSync(directory, 0o700);
    try { closeSync(openSync(filename, 'wx', 0o600)); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    if (process.platform !== 'win32') for (const file of [filename, `${filename}-wal`, `${filename}-shm`]) {
      if (existsSync(file)) chmodSync(file, 0o600);
    }
  }
  const connection = new DatabaseSync(filename);
  const transaction = fn => {
    if (connection.isTransaction) return fn();
    connection.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      if (value?.then) throw new Error('数据库事务不支持异步回调');
      connection.exec('COMMIT'); return value;
    } catch (error) { connection.exec('ROLLBACK'); throw error; }
  };
  try {
    const version = connection.prepare('PRAGMA user_version').get().user_version;
    if (version > 3) throw new Error('工作流数据库版本高于当前程序支持版本');
    connection.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000');
    if (!version) transaction(() => connection.exec(`
      CREATE TABLE workflow_jobs (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL, stage TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        source_scope TEXT NOT NULL, dedupe_key TEXT, item_count INTEGER NOT NULL DEFAULT 0,
        protected INTEGER NOT NULL DEFAULT 0, payload TEXT NOT NULL
      );
      CREATE INDEX workflow_jobs_status ON workflow_jobs(status, updated_at);
      CREATE INDEX workflow_jobs_dedupe ON workflow_jobs(dedupe_key);
      CREATE TABLE workflow_items (
        job_id TEXT NOT NULL REFERENCES workflow_jobs(id) ON DELETE CASCADE,
        entry_key TEXT NOT NULL, position INTEGER NOT NULL, status TEXT NOT NULL, phase TEXT,
        payload TEXT NOT NULL, PRIMARY KEY(job_id, entry_key)
      );
      CREATE TABLE workflow_actions (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
        job_id TEXT NOT NULL REFERENCES workflow_jobs(id) ON DELETE CASCADE,
        kind TEXT NOT NULL, status TEXT NOT NULL, payload TEXT NOT NULL,
        created_at TEXT NOT NULL, started_at TEXT, completed_at TEXT
      );
      CREATE INDEX workflow_actions_queue ON workflow_actions(status, sequence);
      PRAGMA user_version=1;
    `));
    if (version < 2) transaction(() => connection.exec(`
      CREATE TABLE application_config(id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE credentials(id INTEGER PRIMARY KEY CHECK(id=1), username TEXT NOT NULL, password TEXT NOT NULL, version INTEGER NOT NULL, passkey_digest TEXT NOT NULL);
      CREATE TABLE auth_attempts(namespace TEXT NOT NULL, ip TEXT NOT NULL, count INTEGER NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY(namespace,ip));
      CREATE TABLE recovery_tokens(digest TEXT PRIMARY KEY, version INTEGER NOT NULL, expires INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE configuration_audit(id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL, source TEXT NOT NULL, revision TEXT NOT NULL, changes TEXT NOT NULL);
      CREATE TABLE media_cursors(scope TEXT PRIMARY KEY, date TEXT);
      CREATE TABLE media_cursor_ids(scope TEXT NOT NULL REFERENCES media_cursors(scope) ON DELETE CASCADE, kind TEXT NOT NULL, item_id TEXT NOT NULL, PRIMARY KEY(scope,kind,item_id));
      CREATE TABLE cleanup_runs(id INTEGER PRIMARY KEY AUTOINCREMENT, status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, source_url TEXT NOT NULL, payload TEXT NOT NULL);
      CREATE INDEX cleanup_runs_status ON cleanup_runs(status,updated_at);
      CREATE TABLE cleanup_items(run_id INTEGER NOT NULL REFERENCES cleanup_runs(id) ON DELETE CASCADE, hash TEXT NOT NULL, position INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(run_id,hash));
      PRAGMA user_version=2;
    `));
    if (version < 3) transaction(() => connection.exec(`
      CREATE TABLE rss_rules (
        sequence INTEGER PRIMARY KEY, scope TEXT NOT NULL, id TEXT NOT NULL,
        payload TEXT NOT NULL, UNIQUE(scope, id)
      );
      CREATE INDEX rss_rules_order ON rss_rules(scope, sequence);
      CREATE TABLE rss_settings (
        scope TEXT PRIMARY KEY, interval_minutes INTEGER NOT NULL
      );
      CREATE TABLE rss_articles (
        scope TEXT NOT NULL, rule_id TEXT NOT NULL, article_key TEXT NOT NULL,
        item_id TEXT, status TEXT NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY(scope, rule_id, article_key),
        FOREIGN KEY(scope, rule_id) REFERENCES rss_rules(scope, id) ON DELETE CASCADE
      );
      CREATE INDEX rss_articles_pending ON rss_articles(scope, status, rule_id);
      CREATE INDEX rss_articles_review ON rss_articles(scope, item_id) WHERE status='review';
      CREATE TABLE rss_recognition_cache (
        scope TEXT NOT NULL, kind TEXT NOT NULL, cache_key TEXT NOT NULL,
        saved_at INTEGER NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY(scope, kind, cache_key)
      );
      CREATE INDEX rss_cache_expiry ON rss_recognition_cache(scope, kind, saved_at);
      CREATE TABLE rss_runs (
        sequence INTEGER PRIMARY KEY, scope TEXT NOT NULL, payload TEXT NOT NULL
      );
      CREATE INDEX rss_runs_order ON rss_runs(scope, sequence);
      CREATE TABLE rss_intents (
        scope TEXT NOT NULL, id TEXT NOT NULL, status TEXT NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY(scope, id)
      );
      CREATE INDEX rss_intents_unresolved ON rss_intents(scope) WHERE status NOT IN ('submitted', 'released');
      CREATE INDEX rss_intents_active_delivery ON rss_intents(scope)
        WHERE status='submitted' AND COALESCE(json_extract(payload, '$.delivery'), '') NOT IN ('completed', 'failed');
      CREATE INDEX rss_intents_failed_delivery ON rss_intents(scope)
        WHERE status='submitted' AND json_extract(payload, '$.delivery')='failed';
      CREATE TABLE rss_episodes (
        scope TEXT NOT NULL, episode_key TEXT NOT NULL, intent_id TEXT NOT NULL,
        PRIMARY KEY(scope, episode_key),
        FOREIGN KEY(scope, intent_id) REFERENCES rss_intents(scope, id)
      );
      CREATE INDEX rss_episodes_intent ON rss_episodes(scope, intent_id);
      PRAGMA user_version=3;
    `));
    let closed = false;
    return { connection, transaction, close() { if (!closed) { connection.close(); closed = true; } } };
  } catch (error) { connection.close(); throw error; }
}
