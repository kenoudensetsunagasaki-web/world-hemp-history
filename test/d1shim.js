// node:sqlite で Cloudflare D1 の最小互換(prepare/bind/first/all/run/batch)を再現するテスト用シム
import { DatabaseSync } from 'node:sqlite';
export function createD1() {
  const sqlite = new DatabaseSync(':memory:');
  function stmt(sql, params = []) {
    return {
      bind: (...p) => stmt(sql, p),
      async first() { const r = sqlite.prepare(sql).get(...params); return r ? { ...r } : null; },
      async all() { return { results: sqlite.prepare(sql).all(...params).map((r) => ({ ...r })) }; },
      async run() { const r = sqlite.prepare(sql).run(...params); return { meta: { changes: Number(r.changes) } }; },
      _run() { const s = sqlite.prepare(sql); return /^\s*(select|insert.*returning)/i.test(sql) ? s.all(...params) : s.run(...params); },
    };
  }
  return {
    prepare: (sql) => stmt(sql),
    async batch(list) { return list.map((s) => s._run()); },
    raw: sqlite,
  };
}
