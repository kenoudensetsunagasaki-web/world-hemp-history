// World Hemp History — Cloudflare Workers 版バックエンド
// 静的ファイル(public/)とAPI(/api/*)を1つのWorkerで配信する。
import { createStore } from './store.js';
import { fetchAndStoreNews, isUntranslated } from './news.js';
import { loginWithAccessToken } from './piAuth.js';

const LISTING_PRICE_PI = 10;
const LISTING_DURATION_DAYS = 60;
const PENDING_TTL_HOURS = 24;
const PI_PLATFORM_BASE = 'https://api.minepi.com/v2';

const CATEGORIES = [
  { id: 'textile', label: '繊維・アパレル' },
  { id: 'food', label: '食品(種子・オイル・プロテイン)' },
  { id: 'construction', label: '建材(ヘンプクリート等)' },
  { id: 'cosmetics', label: '化粧品・スキンケア' },
  { id: 'cbd_wellness', label: 'CBD・ウェルネス製品' },
  { id: 'bioplastic', label: 'バイオプラスチック・工業素材' },
];
const MAX_LEN = { name: 120, country: 80, description: 1000, website: 300, logoUrl: 300, contactEmail: 200 };
const tooLong = (v, k) => typeof v === 'string' && v.length > MAX_LEN[k];

function isSafeUrl(url) {
  if (!url) return true;
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch (e) {
    return false;
  }
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  // X-Frame-Options は付けない(Pi Browser は iframe で表示する)。親は frame-ancestors で制限。
  'Content-Security-Policy':
    "default-src 'self'; " +
    "script-src 'self' 'unsafe-inline' https://sdk.minepi.com https://*.minepi.com; " +
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
    "font-src 'self' https://fonts.gstatic.com; " +
    "img-src 'self' data: https:; " +
    "connect-src 'self' https://socialchain.app https://api.minepi.com https://*.minepi.com; " +
    "frame-src https://*.minepi.com https://*.pinet.com; " +
    "frame-ancestors 'self' https://*.minepi.com https://*.pinet.com https://*.piappengine.com https://socialchain.app",
};

function withHeaders(res, extra = {}) {
  const r = new Response(res.body, res);
  for (const [k, v] of Object.entries({ ...SECURITY_HEADERS, ...extra })) r.headers.set(k, v);
  return r;
}

function json(data, status = 200) {
  return withHeaders(new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  }));
}

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function readBody(request) {
  try { return await request.json(); } catch (e) { return {}; }
}

async function limit(store, request, name, max, windowMs, message) {
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  const count = await store.hit(`${name}:${ip}`, windowMs);
  if (count > max) throw new HttpError(429, message || 'リクエストが多すぎます。しばらくしてから再度お試しください。');
}

async function requireAdmin(request, env) {
  const token = request.headers.get('x-admin-token') || '';
  if (!env.ADMIN_TOKEN || token.length !== env.ADMIN_TOKEN.length) throw new HttpError(401, 'unauthorized');
  let diff = 0;
  for (let i = 0; i < token.length; i++) diff |= token.charCodeAt(i) ^ env.ADMIN_TOKEN.charCodeAt(i);
  if (diff !== 0) throw new HttpError(401, 'unauthorized');
}

async function piApiRequest(env, pathSuffix, options = {}, fetchImpl = fetch) {
  if (!env.PI_API_KEY) throw new Error('PI_API_KEY が設定されていません');
  const res = await fetchImpl(`${PI_PLATFORM_BASE}${pathSuffix}`, {
    ...options,
    headers: { Authorization: `Key ${String(env.PI_API_KEY).trim()}`, 'Content-Type': 'application/json', ...(options.headers || {}) },
  });
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch (e) { data = { raw: text }; }
  if (!res.ok) throw new Error(`Pi Platform API error (${res.status}): ${JSON.stringify(data)}`);
  return data;
}

async function verifyPiPayment(env, store, paymentId, listing, fetchImpl) {
  const payment = await piApiRequest(env, `/payments/${encodeURIComponent(paymentId)}`, { method: 'GET' }, fetchImpl);
  const paid = Number(payment.amount);
  if (!Number.isFinite(paid) || Math.abs(paid - LISTING_PRICE_PI) > 1e-6) {
    throw new Error(`支払い金額が一致しません(期待値: ${LISTING_PRICE_PI}π, 実際: ${payment.amount}π)`);
  }
  if (!payment.metadata || payment.metadata.listingId !== listing.id) {
    throw new Error('この支払いは指定された掲載のものではありません(metadata不一致)');
  }
  const others = await store.findCompanyByPaymentId(paymentId);
  if (others.some((c) => c.id !== listing.id)) throw new Error('この支払いは既に別の掲載で使用されています');
  if (listing.creatorUid && payment.user_uid && payment.user_uid !== listing.creatorUid) {
    throw new Error('この支払いを行ったPiユーザーは、この掲載を申し込んだユーザーと一致しません');
  }
  return payment;
}

let initialNewsTried = false;

export async function handleApi(request, env, ctx, deps = {}) {
  const fetchImpl = deps.fetch || fetch;
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;
  const store = createStore(env.DB);
  await store.ensureSchema();

  if (path === '/healthz') {
    await store.getNews();
    return json({ ok: true });
  }

  if (path === '/api/news' && method === 'GET') {
    const news = await store.getNews();
    // まだ一度も取得していなければ、バックグラウンドで初回取得を試みる(1 isolate につき1回)
    const stale = news.lastUpdated && Date.now() - new Date(news.lastUpdated).getTime() > 60 * 60 * 1000 &&
      (news.articles || []).some(isUntranslated); // 翻訳できていない記事が残っていれば再試行(1時間以上空ける)
    if ((!news.lastUpdated || stale) && env.NEWSDATA_API_KEY && !initialNewsTried && ctx && ctx.waitUntil) {
      initialNewsTried = true;
      ctx.waitUntil(fetchAndStoreNews(env, store, fetchImpl).catch((e) => console.error('[news] initial fetch failed:', e.message)));
    }
    return json(news);
  }
  if (path === '/api/news/refresh' && method === 'POST') {
    await limit(store, request, 'admin', 60, 15 * 60 * 1000);
    await requireAdmin(request, env);
    const news = await fetchAndStoreNews(env, store, fetchImpl);
    return json({ ok: true, count: news.articles.length });
  }

  if (path === '/api/categories' && method === 'GET') return json(CATEGORIES);
  if (path === '/api/config' && method === 'GET') return json({ sandbox: env.PI_SANDBOX !== 'false' });

  if (path === '/api/auth/pi' && method === 'POST') {
    await limit(store, request, 'auth', 30, 15 * 60 * 1000, '認証リクエストが多すぎます。しばらくしてから再度お試しください。');
    const { accessToken } = await readBody(request);
    try {
      const result = await loginWithAccessToken({ accessToken, origin: url.origin, store, fetchImpl });
      return json(result);
    } catch (e) {
      console.warn('[auth/pi] failed:', e.message);
      return json({ error: e.message }, e.status || 502);
    }
  }

  if (path === '/api/companies' && method === 'GET') {
    return json(await store.getActiveCompanies(url.searchParams.get('category') || null));
  }

  if (path === '/api/companies' && method === 'POST') {
    await limit(store, request, 'listing', 8, 15 * 60 * 1000, '掲載申込みが多すぎます。しばらくしてから再度お試しください。');
    const { name, category, country, description, website, logoUrl, contactEmail } = await readBody(request);
    if (!name || !category || !description) throw new HttpError(400, 'name, category, description は必須です');
    if (!CATEGORIES.find((c) => c.id === category)) throw new HttpError(400, '不正なカテゴリーです');
    if (tooLong(name, 'name') || tooLong(country, 'country') || tooLong(description, 'description') ||
        tooLong(website, 'website') || tooLong(logoUrl, 'logoUrl') || tooLong(contactEmail, 'contactEmail')) {
      throw new HttpError(400, '入力内容が長すぎます');
    }
    if (!isSafeUrl(website)) throw new HttpError(400, 'ウェブサイトURLはhttp(s)形式で入力してください');
    if (!isSafeUrl(logoUrl)) throw new HttpError(400, 'ロゴ画像URLはhttp(s)形式で入力してください');
    const session = await store.getSession(request.headers.get('x-pi-session'));
    if (!session) throw new HttpError(401, 'Piでのサインインが必要です。サインインしてからもう一度お試しください。');

    const listing = {
      id: crypto.randomUUID(),
      name, category,
      country: country || '',
      description,
      website: website || '',
      logoUrl: logoUrl || '',
      contactEmail: contactEmail || '',
      status: 'pending_payment',
      priceP: LISTING_PRICE_PI,
      createdAt: new Date().toISOString(),
      listingStart: null,
      listingEnd: null,
      paymentId: null,
      creatorUid: session.uid,
      creatorUsername: session.username,
    };
    await store.insertCompany(listing);
    return json({ listingId: listing.id, priceP: LISTING_PRICE_PI });
  }

  if (path === '/api/payments/approve' && method === 'POST') {
    const { paymentId, listingId } = await readBody(request);
    if (!paymentId || !listingId) throw new HttpError(400, 'paymentId, listingId は必須です');
    const listing = await store.getCompanyById(listingId);
    if (!listing) throw new HttpError(404, '該当する掲載が見つかりません');
    if (listing.status !== 'pending_payment') throw new HttpError(400, 'この掲載は支払い待ち状態ではありません');
    await verifyPiPayment(env, store, paymentId, listing, fetchImpl);
    await piApiRequest(env, `/payments/${encodeURIComponent(paymentId)}/approve`, { method: 'POST' }, fetchImpl);
    await store.patchCompany(listingId, (l) => { l.paymentId = paymentId; });
    return json({ ok: true });
  }

  if (path === '/api/payments/complete' && method === 'POST') {
    const { paymentId, txid, listingId } = await readBody(request);
    if (!paymentId || !txid || !listingId) throw new HttpError(400, 'paymentId, txid, listingId は必須です');
    const listing = await store.getCompanyById(listingId);
    if (!listing) throw new HttpError(404, '該当する掲載が見つかりません');
    if (listing.status !== 'pending_payment') throw new HttpError(400, 'この掲載は支払い待ち状態ではありません(既に処理済みの可能性があります)');
    if (listing.paymentId && listing.paymentId !== paymentId) throw new HttpError(400, 'approve時と異なる支払いIDです');
    await verifyPiPayment(env, store, paymentId, listing, fetchImpl);
    await piApiRequest(env, `/payments/${encodeURIComponent(paymentId)}/complete`, {
      method: 'POST', body: JSON.stringify({ txid }),
    }, fetchImpl);
    const updated = await store.patchCompany(listingId, (l) => {
      const now = new Date();
      l.status = 'active';
      l.listingStart = now.toISOString();
      l.listingEnd = new Date(now.getTime() + LISTING_DURATION_DAYS * 86400000).toISOString();
      l.paymentId = paymentId;
      l.txid = txid;
    });
    return json({ ok: true, listing: updated });
  }

  // ---- Admin ----
  if (path === '/api/admin/companies' && method === 'GET') {
    await limit(store, request, 'admin', 60, 15 * 60 * 1000);
    await requireAdmin(request, env);
    return json(await store.getAllCompanies());
  }
  const m = path.match(/^\/api\/admin\/companies\/([^/]+)(\/status)?$/);
  if (m) {
    await limit(store, request, 'admin', 60, 15 * 60 * 1000);
    await requireAdmin(request, env);
    const id = decodeURIComponent(m[1]);
    if (m[2] && method === 'POST') {
      const { status } = await readBody(request);
      const allowed = ['pending_payment', 'active', 'expired', 'suspended'];
      if (!allowed.includes(status)) throw new HttpError(400, `status は ${allowed.join(', ')} のいずれかである必要があります`);
      const updated = await store.setCompanyStatus(id, status);
      if (!updated) throw new HttpError(404, '該当する掲載が見つかりません');
      return json({ ok: true, listing: updated });
    }
    if (!m[2] && method === 'DELETE') {
      return json({ ok: await store.deleteCompany(id) });
    }
  }

  return json({ error: 'not found' }, 404);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/') || url.pathname === '/healthz') {
      try {
        return await handleApi(request, env, ctx);
      } catch (e) {
        if (!(e instanceof HttpError)) console.error('[api] error:', e.message);
        return json({ error: e.message }, e.status || 500);
      }
    }
    // Mainnet用: Piのドメイン所有確認キー(公開前提の文字列)を環境変数から返す。Testnetは public/validation-key.txt を使う。
    if (url.pathname === '/validation-key.txt' && env.VALIDATION_KEY) {
      return withHeaders(new Response(String(env.VALIDATION_KEY).trim(), { headers: { 'content-type': 'text/plain; charset=utf-8' } }));
    }
    // 静的ファイル(public/)にもセキュリティヘッダーを付けて返す
    return withHeaders(await env.ASSETS.fetch(request));
  },

  async scheduled(event, env, ctx) {
    const store = createStore(env.DB);
    await store.ensureSchema();
    if (event.cron === '30 18 * * *') {
      ctx.waitUntil(store.runMaintenance(PENDING_TTL_HOURS).catch((e) => console.error('[maintenance] failed:', e.message)));
      return;
    }
    if (!env.NEWSDATA_API_KEY) return;
    ctx.waitUntil((async () => {
      try {
        const news = await store.getNews();
        const last = news.lastUpdated ? new Date(news.lastUpdated).getTime() : 0;
        const dueMs = parseInt(env.NEWS_FETCH_INTERVAL_DAYS || '1', 10) * 86400000;
        if (Date.now() - last >= dueMs - 60 * 60 * 1000 || (news.articles || []).some(isUntranslated)) {
          await fetchAndStoreNews(env, store);
          console.log('[cron] news updated');
        }
      } catch (e) {
        console.error('[cron] news fetch failed:', e.message);
      }
    })());
  },
};
