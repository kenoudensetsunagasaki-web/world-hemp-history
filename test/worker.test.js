import test from 'node:test';
import assert from 'node:assert/strict';
import { createD1 } from './d1shim.js';
import { handleApi } from '../src/worker.js';
import { fetchAndStoreNews } from '../src/news.js';
import { createStore } from '../src/store.js';

const calls = [];
function mockFetch(handlers) {
  return async (url, opts = {}) => {
    calls.push(String(url));
    for (const [re, fn] of handlers) {
      if (re.test(String(url))) return fn(String(url), opts);
    }
    return new Response('{}', { status: 404 });
  };
}
const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s });

function mkEnv(over = {}) {
  return { DB: createD1(), PI_API_KEY: 'k', ADMIN_TOKEN: 'adm', NEWSDATA_API_KEY: 'n', ...over };
}
const req = (path, init = {}) => new Request('https://x.example' + path, init);

test('healthz, config, categories', async () => {
  const env = mkEnv();
  assert.equal((await (await handleApi(req('/healthz'), env, null)).json()).ok, true);
  assert.equal((await (await handleApi(req('/api/config'), env, null)).json()).sandbox, true);
  assert.equal((await (await handleApi(req('/api/categories'), env, null)).json()).length, 6);
});

test('auth falls back to /v2/me and session creates listing', async () => {
  const env = mkEnv();
  const f = mockFetch([
    [/piappengine/, () => J({ error: 'x' }, 404)],
    [/api\.minepi\.com\/v2\/me/, () => J({ uid: 'u1', username: 'akinori' })],
  ]);
  const r = await handleApi(req('/api/auth/pi', { method: 'POST', body: JSON.stringify({ accessToken: 'tok' }) }), env, null, { fetch: f });
  const body = await r.json();
  assert.equal(r.status, 200);
  assert.equal(body.user.uid, 'u1');
  // 未サインインでは作成不可
  await assert.rejects(() => handleApi(req('/api/companies', { method: 'POST', body: JSON.stringify({ name: 'a', category: 'food', description: 'd' }) }), env, null), /サインイン/);
  const c = await handleApi(req('/api/companies', { method: 'POST', headers: { 'x-pi-session': body.sessionToken }, body: JSON.stringify({ name: 'a', category: 'food', description: 'd' }) }), env, null);
  const cb = await c.json();
  assert.ok(cb.listingId);
  assert.equal(cb.priceP, 10);
  // 支払い待ちは公開一覧に出ない
  assert.equal((await (await handleApi(req('/api/companies'), env, null)).json()).length, 0);

  // 支払いフロー
  const pay = mockFetch([
    [/\/payments\/p1$/, () => J({ amount: 10, metadata: { listingId: cb.listingId }, user_uid: 'u1' })],
    [/\/payments\/p1\/approve/, () => J({ ok: 1 })],
    [/\/payments\/p1\/complete/, () => J({ ok: 1 })],
  ]);
  let a = await handleApi(req('/api/payments/approve', { method: 'POST', body: JSON.stringify({ paymentId: 'p1', listingId: cb.listingId }) }), env, null, { fetch: pay });
  assert.equal(a.status, 200);
  a = await handleApi(req('/api/payments/complete', { method: 'POST', body: JSON.stringify({ paymentId: 'p1', txid: 't', listingId: cb.listingId }) }), env, null, { fetch: pay });
  const done = await a.json();
  assert.equal(done.listing.status, 'active');
  const list = await (await handleApi(req('/api/companies?category=food'), env, null)).json();
  assert.equal(list.length, 1);
  // 金額違い・別ユーザーは拒否
  const bad = mockFetch([[/\/payments\/p2$/, () => J({ amount: 1, metadata: { listingId: 'zz' }, user_uid: 'u1' })]]);
  await assert.rejects(() => handleApi(req('/api/payments/approve', { method: 'POST', body: JSON.stringify({ paymentId: 'p2', listingId: cb.listingId }) }), env, null, { fetch: bad }), /pending|待ち/);
});

test('admin auth and status/delete, maintenance', async () => {
  const env = mkEnv();
  await assert.rejects(() => handleApi(req('/api/admin/companies'), env, null), /unauthorized/);
  const store = createStore(env.DB);
  await store.ensureSchema();
  await store.insertCompany({ id: 'a1', status: 'active', category: 'food', createdAt: new Date().toISOString(), listingEnd: new Date(Date.now() - 1000).toISOString(), paymentId: null });
  await store.insertCompany({ id: 'a2', status: 'pending_payment', category: 'food', createdAt: new Date(Date.now() - 48 * 3600000).toISOString(), listingEnd: null, paymentId: null });
  await store.runMaintenance(24);
  const all = await (await handleApi(req('/api/admin/companies', { headers: { 'x-admin-token': 'adm' } }), env, null)).json();
  assert.equal(all.length, 1);
  assert.equal(all[0].status, 'expired');
  const st = await handleApi(req('/api/admin/companies/a1/status', { method: 'POST', headers: { 'x-admin-token': 'adm' }, body: JSON.stringify({ status: 'suspended' }) }), env, null);
  assert.equal((await st.json()).listing.status, 'suspended');
  const d = await handleApi(req('/api/admin/companies/a1', { method: 'DELETE', headers: { 'x-admin-token': 'adm' } }), env, null);
  assert.equal((await d.json()).ok, true);
});

test('rate limit', async () => {
  const env = mkEnv();
  const f = mockFetch([[/.*/, () => J({}, 401)]]);
  let last;
  for (let i = 0; i < 31; i++) last = await handleApi(req('/api/auth/pi', { method: 'POST', body: '{"accessToken":"t"}' }), env, null, { fetch: f }).catch((e) => e);
  assert.equal(last.status, 429);
});

test('news fetch: subrequests under 50, separate title/desc translation, retry of untranslated', async () => {
  calls.length = 0;
  const env = mkEnv();
  const store = createStore(env.DB);
  await store.ensureSchema();
  const mk = (i) => ({ title: `Hemp news ${i}`, description: `Industrial hemp story ${i} `.repeat(40), link: `https://e.com/${i}`, source_id: 's', pubDate: `2026-11-0${(i % 9) + 1} 00:00:00`, image_url: null });
  let fail = false;
  const f = mockFetch([
    [/newsdata/, () => J({ status: 'success', results: [1, 2, 3, 4, 5, 6, 7].map(mk), nextPage: 'p2' })],
    [/mymemory/, (u) => {
      const q = new URL(u).searchParams.get('q');
      assert.ok(q.length <= 500);
      if (fail) return J({ responseStatus: 429, responseDetails: 'QUOTA' }, 200);
      return J({ responseStatus: 200, responseData: { translatedText: 'T:' + q } });
    }],
  ]);
  // 1回目: 翻訳が失敗 → 英語のまま保存され、エラーが記録される
  fail = true;
  let p = await fetchAndStoreNews(env, store, f);
  assert.equal(p.articles.length, 5);
  assert.ok(p.translateErrors.length > 0);
  assert.ok(calls.length <= 46, 'calls=' + calls.length);
  // 2回目: 翻訳成功 → 未翻訳の既存記事が再翻訳される
  fail = false; calls.length = 0;
  p = await fetchAndStoreNews(env, store, f);
  assert.ok(calls.length <= 46, 'calls=' + calls.length);
  const done = p.articles.filter((a) => a.translated);
  assert.equal(done.length, 5);
  assert.ok(done[0].i18n.ja.title.startsWith('T:Hemp'));
  assert.ok(done[0].i18n.ja.description.length > 0 && done[0].i18n.ja.description.length <= 460);
  assert.deepEqual(Object.keys(done[0].i18n).sort(), ['en', 'es', 'ja', 'ko', 'zh']);
  console.log('subrequests (news only):', calls.length);
});

