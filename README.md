# World Hemp History (Cloudflare Workers + D1)

Pi Network アプリ。産業用ヘンプのニュース(ja/en/zh/ko/es 自動翻訳)・歴史タイムライン・企業ディレクトリ(10π/2か月)。

- `public/` … フロントエンド(静的ファイル)
- `src/worker.js` … API(`/api/*`)と静的配信、Cron(ニュース取得 03:00 JST / メンテナンス 03:30 JST)
- `src/store.js` … D1 アクセス(テーブルは初回アクセス時に自動作成)
- `legacy-render/` … 旧Render版(Express + Postgres)。参照用。使用しない。

## Cloudflare 設定
- D1 データベース名 `world_hemp_history`(バインディング名 `DB`)。`wrangler.jsonc` の `database_id` を実IDに置き換える
- Secrets(ダッシュボードで直接入力。チャットやGitに書かない): `PI_API_KEY`, `ADMIN_TOKEN`, `NEWSDATA_API_KEY`, (任意)`TRANSLATE_EMAIL`
- 変数: `PI_SANDBOX`(Mainnetでは "false"), `NEWS_FETCH_INTERVAL_DAYS`

## テスト
`npm test`(Node 22。D1 は node:sqlite で代替)
