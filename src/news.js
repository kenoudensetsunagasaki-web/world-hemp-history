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
const MAX_PAGES_PER_QUERY = 1;
const MAX_STORED_ARTICLES = 30;
// 無料プランのサブリクエスト上限(50)に収めるため、1回で翻訳する記事は5件まで(5×8=40 + NewsData 2 + D1)。
// 残りは次回以降(翌日のCronや手動更新)に回る。
const ARTICLES_PER_FETCH = 4; // モデル切替時の失敗リクエスト分の余裕を見て4件
export const TARGET_LANGS = ['ja', 'zh', 'ko', 'es'];
const MYMEMORY_ENDPOINT = 'https://api.mymemory.translated.net/get';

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

// MyMemory は1リクエスト500文字まで。概要は長い場合に切り詰めて翻訳する(英語原文は全文保持)。
export function clip(text, max) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  return t.slice(0, max - 1).replace(/\s+\S*$/, '') + '…';
}

// Cloudflare Workers AI(env.AI)があれば使う。MyMemoryはCloudflare上から403になるため最後の予備。
// 品質重視: 汎用LLM(Gemma 3)で翻訳し、失敗したときだけ専用翻訳モデル(m2m100)に切り替える。
export const TRANSLATION_VERSION = 3;
// 先頭から順に試す。アカウントで使えない/エラーのモデルは、そのisolateの間は飛ばす(サブリクエスト節約)。
export const LLM_MODELS = [
  '@cf/qwen/qwen3-30b-a3b-fp8',
  '@cf/mistralai/mistral-small-3.1-24b-instruct',
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
];
const badModels = new Set();
const MT_MODEL = '@cf/meta/m2m100-1.2b';
const LANG_RULES = {
  ja: 'Japanese. Translate "hemp" as ヘンプ(産業用の麻). Use natural Japanese news style.',
  zh: 'Simplified Chinese. Translate "hemp" as 工业大麻 (or 大麻纤维 when about fiber).',
  ko: 'Korean. Translate "hemp" as 헴프(대마).',
  es: 'Spanish. Translate "hemp" as cáñamo.',
};

function llmText(r) {
  const v = r && (r.response ?? (r.result && r.result.response) ?? (r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content));
  return typeof v === 'string' ? v : '';
}

async function translateWithLlm(ai, text, lang, notes) {
  const system =
    'You are a professional news translator. The text is from industrial hemp news (the hemp plant, fiber, building materials, farming, policy). ' +
    `Translate the user's English text into ${LANG_RULES[lang]} ` +
    'Keep proper nouns and numbers. Output ONLY the translation, with no quotes, notes, or explanations.';
  let lastErr = null;
  for (const model of LLM_MODELS) {
    if (badModels.has(model)) continue;
    try {
      const body = {
        messages: [{ role: 'system', content: system }, { role: 'user', content: text }],
        max_tokens: 900,
        temperature: 0,
      };
      if (/qwen3/.test(model)) body.chat_template_kwargs = { enable_thinking: false }; // 思考過程を出さない
      const r = await ai.run(model, body);
      let out = llmText(r).replace(/<think>[\s\S]*?<\/think>/gi, '').trim().replace(/^["「『“]+|["」』”]+$/g, '').replace(/^(Translation|翻訳|翻译|번역)\s*[::]\s*/i, '').trim();
      if (!out) throw new Error('empty result');
      if (lang !== 'es' && !/[^\x00-\x7f]/.test(out)) throw new Error('output not translated');
      return out;
    } catch (e) {
      lastErr = new Error(`${model.split('/').pop()}: ${e.message}`);
      if (/5018|not allowed|not found|No such model|5007|3040|capacity|8007|chat_template/i.test(String(e.message))) badModels.add(model);
    }
  }
  throw lastErr || new Error('no LLM available');
}

async function translateText(fetchImpl, text, lang, email, ai, notes) {
  if (!text) return '';
  if (ai) {
    try {
      return await translateWithLlm(ai, text, lang, notes);
    } catch (e) {
      if (notes && !notes.fallback) notes.fallback = e.message;
      const r = await ai.run(MT_MODEL, { text, source_lang: 'en', target_lang: lang });
      const out = r && r.translated_text ? String(r.translated_text) : '';
      if (!out) throw new Error('WorkersAI empty result');
      // 機械翻訳(m2m100)が "hemp" を誤訳する分を用語集で補正
      return lang === 'ja' ? out.replace(/ハンパー|ハンパ|ハンプ/g, 'ヘンプ') : out;
    }
  }
  const params = new URLSearchParams({ q: text, langpair: `en|${lang}` });
  if (email) params.set('de', email);
  const res = await fetchImpl(`${MYMEMORY_ENDPOINT}?${params.toString()}`);
  if (!res.ok) throw new Error(`MyMemory HTTP ${res.status}`);
  const data = await res.json();
  if (data.responseStatus && Number(data.responseStatus) !== 200) {
    throw new Error(`MyMemory ${data.responseStatus}: ${String(data.responseDetails || '').slice(0, 120)}`);
  }
  const out = data.responseData ? String(data.responseData.translatedText || '') : '';
  if (/^MYMEMORY WARNING/i.test(out)) throw new Error(`MyMemory warning: ${out.slice(0, 120)}`);
  return out;
}

// 1記事 = 4言語 × 2リクエスト(タイトル・概要)= 8サブリクエスト。失敗した言語は英語原文で埋める。
export async function translateArticle(fetchImpl, article, email, errors = [], ai = null, notes = null) {
  const i18n = { en: { title: article.title, description: article.description || '' } };
  const desc = clip(article.description, 450);
  for (const lang of TARGET_LANGS) {
    try {
      const [title, description] = await Promise.all([
        translateText(fetchImpl, clip(article.title, 300), lang, email, ai, notes),
        translateText(fetchImpl, desc, lang, email, ai, notes),
      ]);
      i18n[lang] = { title: title || article.title, description: description || article.description || '' };
    } catch (e) {
      errors.push(`${lang}: ${e.message}`);
      i18n[lang] = { title: article.title, description: article.description || '' };
    }
  }
  return i18n;
}

// 翻訳が実際には行われていない(全言語が英語のまま)記事か
export function isUntranslated(a) {
  if (a && a.translated === TRANSLATION_VERSION) return false;
  if (a && a.translated === true) return true; // 旧版(m2m100)の低品質な翻訳は訳し直す
  if (a && typeof a.translated === 'number' && a.translated < TRANSLATION_VERSION) return true; // 簡易翻訳(フォールバック)で保存された記事は、AIが使えるようになったら訳し直す
  const j = a && a.i18n && a.i18n.ja;
  return !j || j.title === a.title;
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

  const freshRaw = selectArticles(collected)
    .filter((a) => !knownUrls.has(a.link) && !knownTitles.has(normalizeTitle(a.title)))
    .sort((a, b) => new Date(b.pubDate || 0) - new Date(a.pubDate || 0))
    .map((a) => ({
      title: a.title,
      description: a.description,
      url: a.link,
      source: a.source_id,
      publishedAt: a.pubDate,
      imageUrl: a.image_url || null,
    }));

  const valid = (a) => REQUIRE_PATTERN.test(`${a.title} ${a.description || ''}`) &&
                       !EXCLUDE_PATTERN.test(`${a.title} ${a.description || ''}`);
  const keptExisting = existingArticles.filter(valid);
  // 以前に翻訳できなかった記事は、今回あらためて翻訳を試みる(新着が先)
  const retry = keptExisting.filter(isUntranslated).map(({ i18n, ...rest }) => rest);
  const doneExisting = keptExisting.filter((a) => !isUntranslated(a));

  const queue = [...freshRaw, ...retry].slice(0, ARTICLES_PER_FETCH);
  const leftover = retry.filter((r) => !queue.includes(r)); // 今回は翻訳しない(英語のまま保持)

  if (queue.length === 0 && existingArticles.length === 0) {
    throw new Error('条件に合う記事がありませんでした(既存のニュースはそのまま残しています)');
  }

  const translateErrors = [];
  const translated = [];
  for (const article of queue) {
    const before = translateErrors.length;
    const notes = {};
    const i18n = await translateArticle(fetchImpl, article, env.TRANSLATE_EMAIL, translateErrors, env.AI || null, notes);
    translated.push({ ...article, i18n, translated: translateErrors.length === before ? (notes.fallback ? TRANSLATION_VERSION - 1 : TRANSLATION_VERSION) : false, ...(notes.fallback ? { translateNote: notes.fallback } : {}) });
  }
  const leftoverWithI18n = leftover.map((a) => ({
    ...a,
    i18n: Object.fromEntries(['en', ...TARGET_LANGS].map((l) => [l, { title: a.title, description: a.description || '' }])),
  }));

  const articles = [...translated, ...leftoverWithI18n, ...doneExisting]
    .sort((a, b) => new Date(b.publishedAt || 0) - new Date(a.publishedAt || 0))
    .slice(0, MAX_STORED_ARTICLES);

  const intervalDays = parseInt(env.NEWS_FETCH_INTERVAL_DAYS || '1', 10);
  const now = new Date();
  const payload = {
    lastUpdated: now.toISOString(),
    nextScheduledUpdate: new Date(now.getTime() + intervalDays * 86400000).toISOString(),
    articles,
    translateErrors: [...new Set(translateErrors)].slice(0, 5),
  };
  await store.setNews(payload);
  return payload;
}
