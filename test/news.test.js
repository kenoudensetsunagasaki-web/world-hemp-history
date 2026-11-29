import test from 'node:test';
import assert from 'node:assert/strict';
import { translateArticle, isUntranslated, TRANSLATION_VERSION, LLM_MODELS } from '../src/news.js';

const article = { title: 'Hemp farming grows', description: 'Industrial hemp is returning.' };

test('translateArticle uses the LLM and tells it how to translate hemp', async () => {
  const calls = [];
  const ai = {
    async run(model, input) {
      calls.push({ model, input });
      return { response: input.messages ? '麻の栽培が拡大' : 'x' };
    },
  };
  const errors = [];
  const notes = {};
  const i18n = await translateArticle(fetch, article, null, errors, ai, notes);
  assert.equal(errors.length, 0);
  assert.equal(i18n.ja.title, '麻の栽培が拡大');
  assert.ok(calls.every((c) => c.model === LLM_MODELS[0]));
  assert.match(calls.find((c) => c.input.messages[0].content.includes('Japanese')).input.messages[0].content, /ヘンプ/);
  assert.equal(notes.fallback, undefined);
});

test('translateArticle falls back to m2m100 when the LLM fails', async () => {
  const ai = {
    async run(model) {
      if (LLM_MODELS.includes(model)) throw new Error('model unavailable');
      return { translated_text: '翻訳' };
    },
  };
  const errors = [];
  const notes = {};
  const i18n = await translateArticle(fetch, article, null, errors, ai, notes);
  assert.equal(errors.length, 0);
  assert.equal(i18n.zh.title, '翻訳');
  assert.match(notes.fallback, /model unavailable/);
});

test('isUntranslated: current version done, legacy true retried, English-only retried', () => {
  assert.equal(isUntranslated({ translated: TRANSLATION_VERSION, title: 'a', i18n: { ja: { title: 'a' } } }), false);
  assert.equal(isUntranslated({ translated: TRANSLATION_VERSION - 1, title: 'a', i18n: { ja: { title: 'あ' } } }), true);
  assert.equal(isUntranslated({ translated: true, title: 'a', i18n: { ja: { title: 'あ' } } }), true);
  assert.equal(isUntranslated({ title: 'a', i18n: { ja: { title: 'a' } } }), true);
  assert.equal(isUntranslated({ title: 'a', i18n: { ja: { title: 'あ' } } }), false);
});
