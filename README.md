# m-port

Personal portfolio monolith: Express BFF + static frontend + SQLite (`node:sqlite`).
Zerodha Kite holdings, a heatmap, and day-wise news sentiment.

News sources: Google News RSS (always on, no key), plus NewsAPI and Marketaux when their keys are in `.env`.
Each paid source is called until its free daily quota (100/day) is used, then skipped until the next UTC day.
Articles are de-duplicated across sources, kept 30 days, and scored with AFINN + a finance word list.

```sh
npm install
cp .env.example .env     # change APP_PASS; API keys can go here or in the Settings page
npm start                # http://localhost:3000
DEMO=1 npm start         # sample holdings, no Zerodha needed
```

In the Kite developer console, set the Redirect URL to `http://localhost:3000/api/kite/callback`.
Kite access tokens expire daily (~6 AM IST); click "Connect Zerodha" again when prompted.

Settings page (`#settings`): Kite API key/secret, news source on/off toggles and keys, news retention (1–365 days).
Saved values live in `portfolio.db` and override `.env`. Secrets are write-only in the UI and stored unencrypted.

Watchlist: follow NSE stocks you don't own. They get the same news, sentiment, price chart, "Pull today's news" and news heatmap (marked ★). Up to 50 symbols; each is checked against Yahoo's NSE prices when added.

## Docker

```sh
cp .env.example .env     # optional; settings can also be set in the UI
docker compose up -d --build   # http://localhost:3000
```

The database lives in the `m-port-data` volume at `/data/portfolio.db`, so settings and news survive rebuilds.
