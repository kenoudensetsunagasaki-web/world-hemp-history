// ニュース取得・翻訳(Cloudflare Workers版)
// ------------------------------------------------------------------
// Workers無料プランは「1回の実行で外部へのリクエスト(サブリクエスト)最大50回」の
// 制限があるため、1記事の翻訳はタイトル+概要を1回のリクエストにまとめている
// (8記事×4言語=32回 + NewsData最大4回 + D1数回 ≒ 40回)。
// MyMemoryは1リクエスト500文字までなので、概要は長すぎる場合に切り詰めて翻訳する
// (英語原文は全文を保持する)。

// NewsData.io 無料プランは q が最大100文字。
export const QUERIES = [
  '"industrial hemp" OR hempcrete OR "hemp fiber" OR "hemp textile" OR "hemp plastic"',
  'hemp AND (farming OR farmers OR building OR construction OR processing OR fuel)',
];
const MAX_PAGES_PER_QUERY = 2;
const MAX_STORED_ARTICLES = 30;
const ARTICLES_PER_FETCH = 8;
export const TARGET_LANGS = ['ja', 'zh', 'ko', 'es'];
const MYMEMORY_ENDPOINT = 'https://api.mymemory.translated.net/get';
const MYMEMORY_MAX_CHARS = 480;
const SEP = '\n';

export const EXCLUDE_PATTERN = /\b(thc|marijuana|cannabis|dispensar\w*|delta-?\d|recreational|weed|psychoactive|cbd|joint|joints|rolling|smok\w*|vap\w*|pre-?rolls?|bongs?|edibles?|cagr)\b/i;
export const REQUIRE_PATTERN = /hemp/i;

export function normalizeTitle(t) {
  return String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

export function selectArticles(results) {
  const seen = new Set();
  const out = [];
  for (const a of results) {
    if (!a || !a.title || !a.link) continue;
    const text = `${a.title} ${a.description || ''}`;
    if (!REQUIRE_PATTERN.test(text)) continue;
    if (EXCLUDE_PATTERN.test(text)) continue;
    const key = normalizeTitle(a.title);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(a);
  }
  return out;
}

// タイトル + 改行 + 概要 を MYMEMORY_MAX_CHARS 以内に収める
export function buildTranslationSource(title, description) {
  const t = String(title || '').slice(0, 200);
  let d = String(description || '').replace(/\s+/g, ' ').trim();
  const room = MYMEMORY_MAX_CHARS - t.length - SEP.length;
  if (d.length > room) {
    d = room > 20 ? d.slice(0, room - 1).replace(/\s+\S*$/, '') + '…' : '';
  }
  return d ? t + SEP + d : t;
}

async function translateCombined(fetchImpl, source, lang, email) {
  const params = new URLSearchParams({ q: source, langpair: `en|${lang}` });
  if (email) params.set('de', email);
  const res = await fetchImpl(`${MYMEMORY_ENDPOINT}?${params.toString()}`);
  if (!res.ok) throw new Error(`MyMemory API error: ${res.status}`);
  const data = await res.json();
  if (data.responseStatus && Number(data.responseStatus) !== 200) {
    throw new Error(`MyMemory translation failed: ${JSON.stringify(data.responseDetails || data)}`);
  }
  return data.responseData ? String(data.responseData.translatedText || '') : '';
}

// 翻訳結果(タイトル\n概要)を分解する。分解できなければ全体をタイトル扱いにせず原文にフォールバック。
export function splitTranslation(text, hasDescription) {
  const parts = String(text || '').split(/\r?\n+/).map((s) => s.trim()).filter(Boolean);
  if (!hasDescription) return { title: parts.join(' '), description: '' };
  if (parts.length >= 2) return { title: parts[0], description: parts.slice(1).join(' ') };
  return null;
}

export async function translateArticle(fetchImpl, article, email) {
  const i18n = { en: { title: article.title, description: article.description || '' } };
  const source = buildTranslationSource(article.title, article.description);
  const hasDescription = source.includes(SEP);
  for (const lang of TARGET_LANGS) {
    try {
      const translated = await translateCombined(fetchImpl, source, lang, email);
      const split = splitTranslation(translated, hasDescription);
      if (split && split.title) {
        i18n[lang] = { title: split.title, description: split.description || (hasDescription ? '' : '') };
      } else {
        i18n[lang] = { title: article.title, description: article.description || '' };
      }
    } catch (e) {
      console.warn(`[translate] ${lang} failed:`, e.message);
      i18n[lang] = { title: article.title, description: article.description || '' };
    }
  }
  return i18n;
}

export async function fetchAndStoreNews(env, store, fetchImpl = fetch) {
  const apiKey = env.NEWSDATA_API_KEY;
  if (!apiKey) throw new Error('NEWSDATA_API_KEY が設定されていません');

  const collected = [];
  const errors = [];
  for (const q of QUERIES) {
    let page = null;
    for (let i = 0; i < MAX_PAGES_PER_QUERY; i++) {
      let url = `https://newsdata.io/api/1/news?apikey=${apiKey}&q=${encodeURIComponent(q)}&language=en`;
      if (page) url += `&page=${encodeURIComponent(page)}`;
      try {
        const res = await fetchImpl(url);
        if (!res.ok) {
          let detail = '';
          try { detail = (await res.text()).slice(0, 300); } catch (_) { /* ignore */ }
          throw new Error(`NewsData.io API error: ${res.status} ${detail}`);
        }
        const data = await res.json();
        if (data.status !== 'success') throw new Error(`NewsData.io returned error: ${JSON.stringify(data).slice(0, 300)}`);
        collected.push(...(data.results || []));
        page = data.nextPage || null;
      } catch (e) {
        console.warn(`[news] query failed:`, e.message);
        errors.push(e.message);
        break;
      }
      if (!page) break;
    }
  }
  if (collected.length === 0 && errors.length > 0) throw new Error(errors[0]);

  const existing = await store.getNews();
  const existingArticles = Array.isArray(existing.articles) ? existing.articles : [];
  const knownUrls = new Set(existingArticles.map((a) => a.url));
  const knownTitles = new Set(existingArticles.map((a) => normalizeTitle(a.title)));

  const newRaw = selectArticles(collected)
    .filter((a) => !knownUrls.has(a.link) && !knownTitles.has(normalizeTitle(a.title)))
    .sort((a, b) => new Date(b.pubDate || 0) - new Date(a.pubDate || 0))
    .slice(0, ARTICLES_PER_FETCH)
    .map((a) => ({
      title: a.title,
      description: a.description,
      url: a.link,
      source: a.source_id,
      publishedAt: a.pubDate,
      imageUrl: a.image_url || null,
    }));

  if (newRaw.length === 0 && existingArticles.length === 0) {
    throw new Error('条件に合う記事がありませんでした(既存のニュースはそのまま残しています)');
  }

  const newArticles = [];
  for (const article of newRaw) {
    const i18n = await translateArticle(fetchImpl, article, env.TRANSLATE_EMAIL);
    newArticles.push({ ...article, i18n });
  }

  const keptExisting = existingArticles.filter(
    (a) => REQUIRE_PATTERN.test(`${a.title} ${a.description || ''}`) &&
           !EXCLUDE_PATTERN.test(`${a.title} ${a.description || ''}`)
  );
  const articles = [...newArticles, ...keptExisting]
    .sort((a, b) => new Date(b.publishedAt || 0) - new Date(a.publishedAt || 0))
    .slice(0, MAX_STORED_ARTICLES);

  const intervalDays = parseInt(env.NEWS_FETCH_INTERVAL_DAYS || '1', 10);
  const now = new Date();
  const payload = {
    lastUpdated: now.toISOString(),
    nextScheduledUpdate: new Date(now.getTime() + intervalDays * 86400000).toISOString(),
    articles,
  };
  await store.setNews(payload);
  return payload;
}
