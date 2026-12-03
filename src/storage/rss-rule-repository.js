function readPayload(row) {
  return row ? JSON.parse(row.payload) : null;
}

function timestamp(value) {
  return typeof value === 'number' ? value : new Date(value).getTime();
}

export class RssRuleRepository {
  constructor(database, scope) {
    this.database = database;
    this.db = database.connection;
    this.scope = scope;
  }

  listRules() {
    return this.db.prepare('SELECT payload FROM rss_rules WHERE scope=? ORDER BY sequence').all(this.scope).map(readPayload);
  }

  saveRule(rule) {
    this.db.prepare(`
      INSERT INTO rss_rules(scope, id, payload) VALUES (?, ?, ?)
      ON CONFLICT(scope, id) DO UPDATE SET payload=excluded.payload
    `).run(this.scope, rule.id, JSON.stringify(rule));
    return rule;
  }

  deleteRule(id) {
    return this.db.prepare('DELETE FROM rss_rules WHERE scope=? AND id=?').run(this.scope, id).changes > 0;
  }

  getSettings() {
    const row = this.db.prepare('SELECT interval_minutes FROM rss_settings WHERE scope=?').get(this.scope);
    return { intervalMinutes: row?.interval_minutes ?? 15 };
  }

  setSettings(intervalMinutes) {
    this.db.prepare(`
      INSERT INTO rss_settings(scope, interval_minutes) VALUES (?, ?)
      ON CONFLICT(scope) DO UPDATE SET interval_minutes=excluded.interval_minutes
    `).run(this.scope, intervalMinutes);
    return { intervalMinutes };
  }

  getArticle(ruleId, key) {
    return readPayload(this.db.prepare(`
      SELECT payload FROM rss_articles WHERE scope=? AND rule_id=? AND article_key=?
    `).get(this.scope, ruleId, key));
  }

  saveArticle(ruleId, key, item) {
    this.db.prepare(`
      INSERT INTO rss_articles(scope, rule_id, article_key, item_id, status, payload) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope, rule_id, article_key) DO UPDATE SET
        item_id=excluded.item_id, status=excluded.status, payload=excluded.payload
    `).run(this.scope, ruleId, key, item.id ?? null, item.status, JSON.stringify(item));
    return item;
  }

  pending(ruleId) {
    const rows = ruleId == null
      ? this.db.prepare("SELECT payload FROM rss_articles WHERE scope=? AND status IN ('retry', 'review') ORDER BY rowid").all(this.scope)
      : this.db.prepare("SELECT payload FROM rss_articles WHERE scope=? AND rule_id=? AND status IN ('retry', 'review') ORDER BY rowid").all(this.scope, ruleId);
    return rows.map(readPayload);
  }

  getReview(id) {
    return readPayload(this.db.prepare(`
      SELECT payload FROM rss_articles WHERE scope=? AND item_id=? AND status='review'
    `).get(this.scope, id));
  }

  getCache(kind, key) {
    return readPayload(this.db.prepare(`
      SELECT payload FROM rss_recognition_cache WHERE scope=? AND kind=? AND cache_key=?
    `).get(this.scope, kind, key));
  }

  setCache(kind, key, value, savedAt = Date.now()) {
    this.db.prepare(`
      INSERT INTO rss_recognition_cache(scope, kind, cache_key, saved_at, payload) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(scope, kind, cache_key) DO UPDATE SET saved_at=excluded.saved_at, payload=excluded.payload
    `).run(this.scope, kind, key, timestamp(savedAt), JSON.stringify(value));
    return value;
  }

  pruneCache({ articleBefore, templateBefore, presentKeys = [], now = Date.now() }) {
    const presentAt = timestamp(now);
    this.database.transaction(() => {
      this.db.prepare(`
        UPDATE rss_recognition_cache SET saved_at=?
        WHERE scope=? AND kind='article' AND saved_at<? AND cache_key IN (SELECT value FROM json_each(?))
      `).run(presentAt, this.scope, presentAt, JSON.stringify([...presentKeys]));
      this.db.prepare("DELETE FROM rss_recognition_cache WHERE scope=? AND kind='article' AND saved_at<?")
        .run(this.scope, timestamp(articleBefore));
      this.db.prepare("DELETE FROM rss_recognition_cache WHERE scope=? AND kind='template' AND saved_at<?")
        .run(this.scope, timestamp(templateBefore));
    });
  }

  addHistory(run) {
    this.db.prepare('INSERT INTO rss_runs(scope, payload) VALUES (?, ?)').run(this.scope, JSON.stringify(run));
    return run;
  }

  history() {
    const runs = this.db.prepare('SELECT payload FROM rss_runs WHERE scope=? ORDER BY sequence DESC LIMIT 50').all(this.scope).map(readPayload);
    return { runs, pending: this.pending() };
  }

  getIntent(id) {
    return readPayload(this.db.prepare('SELECT payload FROM rss_intents WHERE scope=? AND id=?').get(this.scope, id));
  }

  updateIntentDetails(id, changes) {
    return this.database.transaction(() => {
      const intent = this.getIntent(id);
      if (!intent) return null;
      const updated = { ...intent, ...changes };
      this.db.prepare('UPDATE rss_intents SET payload=? WHERE scope=? AND id=?').run(JSON.stringify(updated), this.scope, id);
      return updated;
    });
  }

  seasonIntents(workId, season) {
    return this.db.prepare(`SELECT payload FROM rss_intents WHERE scope=? AND status IN ('submitted','starting','selecting')
      AND json_extract(payload, '$.workId')=? AND json_extract(payload, '$.item.season')=? ORDER BY rowid`).all(this.scope, workId, season).map(readPayload);
  }

  hasSubmittedPack(workId, season) {
    return Boolean(this.db.prepare(`SELECT 1 FROM rss_intents WHERE scope=? AND status='submitted'
      AND json_extract(payload, '$.kind')='pack' AND json_extract(payload, '$.workId')=?
      AND json_extract(payload, '$.item.season')=? LIMIT 1`).get(this.scope, workId, season));
  }

  packIntents(hash = null) {
    return this.db.prepare(`SELECT payload FROM rss_intents WHERE scope=? AND status NOT IN ('released')
      AND json_extract(payload, '$.kind')='pack' AND COALESCE(json_extract(payload, '$.replacementDone'), 0)=0
      AND json_extract(payload, '$.hash') IS NOT NULL AND (? IS NULL OR json_extract(payload, '$.hash')=?) ORDER BY rowid`).all(this.scope, hash, hash).map(readPayload);
  }

  intents() {
    return this.db.prepare(`
      SELECT payload FROM rss_intents WHERE scope=? AND status NOT IN ('submitted', 'released') ORDER BY rowid
    `).all(this.scope).map(readPayload);
  }

  submittedIntents() {
    return this.db.prepare(`
      SELECT payload FROM rss_intents WHERE scope=? AND status='submitted'
        AND COALESCE(json_extract(payload, '$.delivery'), '') NOT IN ('completed', 'failed')
      ORDER BY rowid
    `).all(this.scope).map(readPayload);
  }

  setDelivery(id, delivery) {
    if (!['downloading', 'completed', 'failed'].includes(delivery)) throw new TypeError('无效的 RSS 下载状态');
    return readPayload(this.db.prepare(`
      UPDATE rss_intents SET payload=json_set(payload, '$.delivery', ?)
      WHERE scope=? AND id=? AND status='submitted' RETURNING payload
    `).get(delivery, this.scope, id));
  }

  failedIntents() {
    return this.db.prepare(`
      SELECT payload FROM rss_intents WHERE scope=? AND status='submitted'
        AND json_extract(payload, '$.delivery')='failed' ORDER BY rowid
    `).all(this.scope).map(readPayload);
  }

  releaseFailed(id) {
    return this.database.transaction(() => {
      const receipt = this.db.prepare(`
        UPDATE rss_intents SET status='released', payload=json_set(payload, '$.status', 'released')
        WHERE scope=? AND id=? AND status='submitted' AND json_extract(payload, '$.delivery')='failed'
        RETURNING payload
      `).get(this.scope, id);
      if (receipt) this.db.prepare('DELETE FROM rss_episodes WHERE scope=? AND intent_id=?').run(this.scope, id);
      return readPayload(receipt);
    });
  }

  reserve(intent) {
    const episodes = [...new Set(intent.episodes)];
    return this.database.transaction(() => {
      if (this.getIntent(intent.id) || episodes.some(key => this.covered(key))) return false;
      this.db.prepare('INSERT INTO rss_intents(scope, id, status, payload) VALUES (?, ?, ?, ?)')
        .run(this.scope, intent.id, intent.status, JSON.stringify(intent));
      const insert = this.db.prepare('INSERT INTO rss_episodes(scope, episode_key, intent_id) VALUES (?, ?, ?)');
      for (const key of episodes) insert.run(this.scope, key, intent.id);
      return true;
    });
  }

  finishIntent(id, status, changes = {}) {
    return this.database.transaction(() => {
      const intent = this.getIntent(id);
      if (!intent || intent.status === 'submitted' || intent.status === 'released') return intent;
      const updated = { ...intent, ...changes, status };
      this.db.prepare('UPDATE rss_intents SET status=?, payload=? WHERE scope=? AND id=?')
        .run(status, JSON.stringify(updated), this.scope, id);
      if (status === 'released') this.db.prepare('DELETE FROM rss_episodes WHERE scope=? AND intent_id=?').run(this.scope, id);
      return updated;
    });
  }

  covered(episodeKey) {
    return Boolean(this.db.prepare('SELECT 1 FROM rss_episodes WHERE scope=? AND episode_key=?').get(this.scope, episodeKey));
  }
}
