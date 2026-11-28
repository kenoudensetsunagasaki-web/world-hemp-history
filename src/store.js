// データストア(Cloudflare D1 / SQLite)
// 各レコードは完全なJSONを data 列(TEXT)に保存し、検索用に status / category /
// listing_end / created_at / payment_id を実カラムにも複製する(Postgres版と同じ設計)。
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS companies (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    category TEXT NOT NULL,
    created_at TEXT NOT NULL,
    listing_end TEXT,
    payment_id TEXT,
    data TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_companies_status ON companies(status)`,
  `CREATE INDEX IF NOT EXISTS idx_companies_payment ON companies(payment_id)`,
  `CREATE TABLE IF NOT EXISTS news_cache (id INTEGER PRIMARY KEY, data TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    uid TEXT NOT NULL,
    username TEXT,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS rate_limits (
    k TEXT PRIMARY KEY,
    count INTEGER NOT NULL,
    reset_at INTEGER NOT NULL
  )`,
];

const schemaByDb = new WeakMap();

export async function sha256Hex(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function createStore(db) {
  async function ensureSchema() {
    let p = schemaByDb.get(db);
    if (!p) {
      p = db.batch(SCHEMA.map((sql) => db.prepare(sql))).catch((e) => {
        schemaByDb.delete(db);
        throw e;
      });
      schemaByDb.set(db, p);
    }
    return p;
  }
  const parse = (row) => (row ? JSON.parse(row.data) : null);

  return {
    ensureSchema,

    // ---- companies ----
    async getAllCompanies() {
      const { results } = await db.prepare('SELECT data FROM companies ORDER BY created_at DESC').all();
      return results.map(parse);
    },
    async getActiveCompanies(category) {
      const now = new Date().toISOString();
      let stmt;
      if (category) {
        stmt = db.prepare(`SELECT data FROM companies WHERE status='active' AND listing_end IS NOT NULL AND listing_end > ?1 AND category = ?2 ORDER BY created_at DESC`).bind(now, category);
      } else {
        stmt = db.prepare(`SELECT data FROM companies WHERE status='active' AND listing_end IS NOT NULL AND listing_end > ?1 ORDER BY created_at DESC`).bind(now);
      }
      const { results } = await stmt.all();
      return results.map(parse);
    },
    async getCompanyById(id) {
      return parse(await db.prepare('SELECT data FROM companies WHERE id = ?1').bind(id).first());
    },
    async findCompanyByPaymentId(paymentId) {
      const { results } = await db.prepare('SELECT data FROM companies WHERE payment_id = ?1').bind(paymentId).all();
      return results.map(parse);
    },
    async insertCompany(l) {
      await db.prepare(
        `INSERT INTO companies (id, status, category, created_at, listing_end, payment_id, data) VALUES (?1,?2,?3,?4,?5,?6,?7)`
      ).bind(l.id, l.status, l.category, l.createdAt, l.listingEnd, l.paymentId || null, JSON.stringify(l)).run();
      return l;
    },
    async patchCompany(id, patchFn) {
      const listing = await this.getCompanyById(id);
      if (!listing) return null;
      patchFn(listing);
      await db.prepare(
        `UPDATE companies SET status=?2, category=?3, listing_end=?4, payment_id=?5, data=?6 WHERE id=?1`
      ).bind(id, listing.status, listing.category, listing.listingEnd, listing.paymentId || null, JSON.stringify(listing)).run();
      return listing;
    },
    async setCompanyStatus(id, status) {
      return this.patchCompany(id, (l) => { l.status = status; });
    },
    async deleteCompany(id) {
      const r = await db.prepare('DELETE FROM companies WHERE id = ?1').bind(id).run();
      return (r.meta && r.meta.changes > 0) || false;
    },
    async runMaintenance(pendingTtlHours) {
      const now = new Date();
      const cutoff = new Date(now.getTime() - pendingTtlHours * 3600000).toISOString();
      await db.batch([
        db.prepare(`UPDATE companies SET status='expired', data=json_set(data,'$.status','expired') WHERE status='active' AND listing_end IS NOT NULL AND listing_end <= ?1`).bind(now.toISOString()),
        db.prepare(`DELETE FROM companies WHERE status='pending_payment' AND created_at < ?1`).bind(cutoff),
        db.prepare(`DELETE FROM sessions WHERE expires_at <= ?1`).bind(now.getTime()),
        db.prepare(`DELETE FROM rate_limits WHERE reset_at <= ?1`).bind(now.getTime()),
      ]);
    },

    // ---- news ----
    async getNews() {
      const row = await db.prepare('SELECT data FROM news_cache WHERE id = 1').first();
      return row ? JSON.parse(row.data) : { lastUpdated: null, nextScheduledUpdate: null, articles: [] };
    },
    async setNews(payload) {
      await db.prepare(
        `INSERT INTO news_cache (id, data) VALUES (1, ?1) ON CONFLICT(id) DO UPDATE SET data = excluded.data`
      ).bind(JSON.stringify(payload)).run();
      return payload;
    },

    // ---- sessions (D1に保存: isolateが入れ替わってもサインインが維持される) ----
    async createSession(token, uid, username, ttlMs) {
      await db.prepare('INSERT INTO sessions (token_hash, uid, username, expires_at) VALUES (?1,?2,?3,?4)')
        .bind(await sha256Hex(token), uid, username, Date.now() + ttlMs).run();
    },
    async getSession(token) {
      if (typeof token !== 'string' || !token || token.length > 200) return null;
      const row = await db.prepare('SELECT uid, username, expires_at FROM sessions WHERE token_hash = ?1')
        .bind(await sha256Hex(token)).first();
      if (!row || row.expires_at <= Date.now()) return null;
      return { uid: row.uid, username: row.username };
    },

    // ---- rate limit (固定ウィンドウ。1クエリで加算して現在値を返す) ----
    async hit(key, windowMs) {
      const now = Date.now();
      const row = await db.prepare(
        `INSERT INTO rate_limits (k, count, reset_at) VALUES (?1, 1, ?2)
         ON CONFLICT(k) DO UPDATE SET
           count = CASE WHEN rate_limits.reset_at <= ?3 THEN 1 ELSE rate_limits.count + 1 END,
           reset_at = CASE WHEN rate_limits.reset_at <= ?3 THEN ?2 ELSE rate_limits.reset_at END
         RETURNING count`
      ).bind(key, now + windowMs, now).first();
      return row.count;
    },
  };
}
