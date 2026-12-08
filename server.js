import express from 'express';
import session from 'express-session';
import Sentiment from 'sentiment';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const {
  PORT = 3000,
  APP_USER = 'admin',
  APP_PASS = 'admin123',
  KITE_API_KEY,
  KITE_API_SECRET,
  SESSION_SECRET = randomBytes(32).toString('hex'),
  DEMO,
  NEWSAPI_KEY,
  MARKETAUX_KEY,
  DB_PATH = 'portfolio.db',
} = process.env;

const db = new DatabaseSync(DB_PATH);
db.exec(`
  CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
  DROP TABLE IF EXISTS news; -- old single-source cache, replaced by articles
  CREATE TABLE IF NOT EXISTS articles (
    symbol TEXT, key TEXT, provider TEXT, source TEXT, title TEXT, link TEXT,
    published TEXT, day TEXT, score REAL, PRIMARY KEY (symbol, key)
  );
  CREATE TABLE IF NOT EXISTS usage (provider TEXT, day TEXT, n INTEGER, PRIMARY KEY (provider, day));
  CREATE TABLE IF NOT EXISTS fetched (symbol TEXT, provider TEXT, at INTEGER, PRIMARY KEY (symbol, provider));
  CREATE TABLE IF NOT EXISTS watchlist (symbol TEXT PRIMARY KEY, added_at INTEGER);
`);
const kvGet = k => db.prepare('SELECT v FROM kv WHERE k = ?').get(k)?.v;
const kvSet = (k, v) => db.prepare('INSERT OR REPLACE INTO kv VALUES (?, ?)').run(k, v);

// ---- settings: saved in kv as cfg:<name>; .env values are only the defaults.
// ponytail: secrets are stored in plain text in portfolio.db. Fine for a local single-user app; encrypt if it's ever hosted.
const DEFAULTS = {
  kite_api_key: KITE_API_KEY ?? '', kite_api_secret: KITE_API_SECRET ?? '',
  newsapi_key: NEWSAPI_KEY ?? '', marketaux_key: MARKETAUX_KEY ?? '',
  news_google: '1', news_newsapi: '1', news_marketaux: '1', news_retention_days: '30',
};
const SECRETS = ['kite_api_secret', 'newsapi_key', 'marketaux_key'];
const VALID = {
  toggle: v => v === '0' || v === '1',
  key: v => /^[\w-]{0,200}$/.test(v), // keys go into URLs, so no free text
  days: v => /^\d+$/.test(v) && +v >= 1 && +v <= 365,
};
const RULE = k => k === 'news_retention_days' ? 'days' : k.startsWith('news_') ? 'toggle' : 'key';
const cfg = k => kvGet(`cfg:${k}`) ?? DEFAULTS[k];
const retentionDays = () => +cfg('news_retention_days');

const app = express();
app.use(express.json());
app.use(session({
  secret: SESSION_SECRET, resave: false, saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax' },
}));

// ---- auth (ponytail: single hardcoded user from env; swap for a users table when there's a second user)
const safeEq = (a = '', b = '') => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};
app.post('/api/login', (req, res) => {
  const { username, password } = req.body ?? {};
  if (safeEq(username, APP_USER) & safeEq(password, APP_PASS)) {
    return req.session.regenerate(() => { req.session.user = username; res.json({ ok: true }); });
  }
  res.status(401).json({ error: 'Invalid credentials' });
});
app.post('/api/logout', (req, res) => req.session.destroy(() => res.json({ ok: true })));
app.get('/api/me', (req, res) => res.json({ user: req.session.user ?? null }));

const auth = (req, res, next) => req.session.user ? next() : res.status(401).json({ error: 'Login required' });

// ---- Zerodha Kite Connect
const kite = async (path, opts = {}) => {
  const r = await fetch(`https://api.kite.trade${path}`, {
    ...opts,
    headers: { 'X-Kite-Version': '3', ...opts.headers },
  });
  const body = await r.json();
  if (!r.ok) throw Object.assign(new Error(body.message || 'Kite error'), { status: r.status, kiteType: body.error_type });
  return body.data;
};

app.get('/api/kite/login', auth, (req, res) => {
  if (!cfg('kite_api_key')) return res.status(400).send('Set your Kite API key in Settings first');
  res.redirect(`https://kite.zerodha.com/connect/login?v=3&api_key=${encodeURIComponent(cfg('kite_api_key'))}`);
});

// Set this as the Redirect URL in the Kite developer console: http://localhost:3000/api/kite/callback
app.get('/api/kite/callback', auth, async (req, res) => {
  const { request_token } = req.query;
  if (!request_token) return res.status(400).send('Missing request_token');
  try {
    const api_key = cfg('kite_api_key');
    const checksum = createHash('sha256').update(api_key + request_token + cfg('kite_api_secret')).digest('hex');
    const data = await kite('/session/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ api_key, request_token, checksum }),
    });
    kvSet('kite_access_token', data.access_token); // expires daily ~6 AM IST, re-login then
    res.redirect('/');
  } catch (e) {
    res.status(502).send(`Kite login failed: ${e.message}`);
  }
});

const DEMO_HOLDINGS = [
  ['RELIANCE', 20, 2400, 2950, 1.2], ['TCS', 10, 3300, 4100, -0.8], ['INFY', 30, 1400, 1850, 2.1],
  ['HDFCBANK', 25, 1500, 1650, -1.5], ['ITC', 100, 320, 470, 0.4], ['TATAMOTORS', 40, 600, 980, -3.2],
  ['SBIN', 50, 550, 820, 0.9], ['WIPRO', 60, 420, 510, -0.3],
].map(([tradingsymbol, quantity, average_price, last_price, day_change_percentage]) => ({
  tradingsymbol, exchange: 'NSE', quantity, average_price, last_price, day_change_percentage,
  pnl: (last_price - average_price) * quantity,
}));

app.get('/api/holdings', auth, async (req, res) => {
  if (DEMO) return res.json({ connected: true, demo: true, holdings: DEMO_HOLDINGS });
  const token = kvGet('kite_access_token');
  if (!token) return res.json({ connected: false, holdings: [] });
  try {
    const holdings = await kite('/portfolio/holdings', { headers: { Authorization: `token ${cfg('kite_api_key')}:${token}` } });
    res.json({ connected: true, holdings });
  } catch (e) {
    if (e.kiteType === 'TokenException') { kvSet('kite_access_token', ''); return res.json({ connected: false, holdings: [] }); }
    res.status(502).json({ error: e.message });
  }
});

// ---- News (multi-source, quota-aware) + sentiment
// ponytail: AFINN lexicon sentiment on headlines. Upgrade path: an LLM (e.g. Claude) for finance-aware scoring.
const sentiment = new Sentiment();
// Market words AFINN lacks or scores wrong ("profit plunges" read positive). Tune as misreads show up.
const FIN = {
  surge: 3, surges: 3, soar: 3, soars: 3, rally: 3, rallies: 3, jump: 2, jumps: 2, gain: 2, gains: 2, rise: 2, rises: 2,
  climb: 2, climbs: 2, upgrade: 3, upgrades: 3, outperform: 2, beat: 2, beats: 2, bullish: 3, high: 1, buy: 1, record: 1,
  fall: -2, falls: -2, drop: -2, drops: -2, plunge: -3, plunges: -3, slump: -3, slumps: -3, crash: -4, tumble: -3, tumbles: -3,
  slide: -2, slides: -2, decline: -2, declines: -2, downgrade: -3, downgrades: -3, miss: -2, misses: -2, bearish: -3,
  low: -1, sell: -1, cracking: -2, cracks: -2, cut: -1, cuts: -1, profit: 0, loss: -2, losses: -2, penalty: -2, probe: -2, default: -3,
};
const score = text => sentiment.analyze(text, { extras: FIN }).comparative;
const NEWS_TTL = 30 * 60 * 1000;
const decode = s => s.replace(/<!\[CDATA\[|\]\]>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"')
  .replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
const utcDay = () => new Date().toISOString().slice(0, 10); // provider quotas reset on UTC days
const istDay = iso => new Date(iso).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
// ponytail: title heuristic for live-quote/listing pages that aren't news; extend the list as junk shows up
const NOT_NEWS = /price today|live (nse|bse)|stock price, news, quote|share price - live|share price & chart|stock forecast|price target & analyst/i;
const getJson = async url => {
  const r = await fetch(url);
  const body = await r.json();
  if (!r.ok) throw new Error(body.message || body.error?.message || `HTTP ${r.status}`);
  return body;
};

// Each provider returns [{ source, title, link, published }]. Active = toggled on in Settings and, if it needs one, has a key.
const providers = [
  {
    name: 'google', limit: Infinity,
    async fetch(sym) {
      const q = encodeURIComponent(`${sym} shares when:${retentionDays()}d`);
      const xml = await (await fetch(`https://news.google.com/rss/search?q=${q}&hl=en-IN&gl=IN&ceid=IN:en`)).text();
      return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, 50).map(([, it]) => {
        const tag = t => decode(it.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`))?.[1] ?? '');
        const source = tag('source');
        return { source, title: tag('title').replace(` - ${source}`, ''), link: tag('link'), published: tag('pubDate') };
      });
    },
  },
  {
    name: 'newsapi', limit: 100, key: 'newsapi_key', // free developer plan: 100 req/day, localhost only
    async fetch(sym) {
      const q = encodeURIComponent(`"${sym}" AND (NSE OR BSE OR shares OR stock)`);
      const { articles } = await getJson(`https://newsapi.org/v2/everything?q=${q}&language=en&sortBy=publishedAt&pageSize=30&apiKey=${cfg('newsapi_key')}`);
      return articles.map(a => ({ source: a.source?.name, title: a.title, link: a.url, published: a.publishedAt }));
    },
  },
  {
    name: 'marketaux', limit: 100, key: 'marketaux_key', // free plan: 100 req/day, 3 articles/req
    async fetch(sym) {
      const { data } = await getJson(`https://api.marketaux.com/v1/news/all?search=${encodeURIComponent(sym)}&countries=in&language=en&api_token=${cfg('marketaux_key')}`);
      return data.map(a => ({ source: a.source, title: a.title, link: a.url, published: a.published_at }));
    },
  },
];
const active = () => providers.filter(p => cfg(`news_${p.name}`) === '1' && (!p.key || cfg(p.key)));

const used = name => db.prepare('SELECT n FROM usage WHERE provider = ? AND day = ?').get(name, utcDay())?.n ?? 0;
const usageReport = (list = active()) => list.map(p => ({ name: p.name, used: used(p.name), limit: p.limit === Infinity ? null : p.limit }));

// force: the "Pull today's news" button skips the 30-min cache, down to a 1-min floor so repeated clicks don't burn quota.
async function refresh(symbol, force = false) {
  const due = active().filter(p => {
    const at = db.prepare('SELECT at FROM fetched WHERE symbol = ? AND provider = ?').get(symbol, p.name)?.at ?? 0;
    return Date.now() - at > (force ? 60_000 : NEWS_TTL) && used(p.name) < p.limit;
  });
  const results = await Promise.allSettled(due.map(p => p.fetch(symbol)));

  const ins = db.prepare('INSERT OR IGNORE INTO articles VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  db.exec('BEGIN');
  due.forEach((p, i) => {
    // count the call even if it failed: the provider still charged it
    db.prepare('INSERT INTO usage VALUES (?, ?, 1) ON CONFLICT DO UPDATE SET n = n + 1').run(p.name, utcDay());
    db.prepare('INSERT OR REPLACE INTO fetched VALUES (?, ?, ?)').run(symbol, p.name, Date.now());
    if (results[i].status === 'rejected') return console.warn(`news ${p.name} ${symbol}: ${results[i].reason.message}`);
    for (const a of results[i].value) {
      const t = new Date(a.published);
      if (!a.title || isNaN(t) || !a.link?.startsWith('https://') || NOT_NEWS.test(a.title)) continue;
      // same headline from two providers → one row (first wins)
      const key = a.title.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 80);
      ins.run(symbol, key, p.name, a.source ?? '', a.title, a.link, t.toISOString(), istDay(t), score(a.title));
    }
  });
  db.exec('COMMIT');
  prune();
}

// keep N days including today
const prune = () => db.prepare("DELETE FROM articles WHERE day <= date('now', ?)").run(`-${retentionDays()} days`);

const avg = xs => xs.length ? xs.reduce((s, x) => s + x.score, 0) / xs.length : 0;
const indicator = s => s > 0.05 ? 'Bullish' : s < -0.05 ? 'Bearish' : 'Neutral';
// Per-headline lean. It's headline tone, not advice.
const signal = s => s > 0.05 ? 'Buy' : s < -0.05 ? 'Sell' : 'Hold';

// Daily closes for the news-vs-price chart.
// ponytail: Yahoo's unofficial chart API (free, no key); Kite historical data needs a paid add-on.
// In-memory cache, lost on restart, which is fine for a 30-min TTL.
const priceCache = new Map();
async function dailyCloses(symbol) {
  const days = retentionDays(), ck = `${symbol}:${days}`, hit = priceCache.get(ck);
  if (hit && Date.now() - hit.at < NEWS_TTL) return hit.data;
  const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}.NS?range=${days}d&interval=1d`,
    { headers: { 'User-Agent': 'Mozilla/5.0' } });
  const res = (await r.json()).chart?.result?.[0];
  const closes = res?.indicators?.quote?.[0]?.close ?? [];
  const data = (res?.timestamp ?? []).map((t, i) => ({ day: istDay(t * 1000), close: closes[i] })).filter(p => p.close != null);
  priceCache.set(ck, { at: Date.now(), data });
  return data;
}

app.get('/api/news/:symbol', auth, async (req, res) => {
  const symbol = req.params.symbol.toUpperCase();
  if (!SYMBOL.test(symbol)) return res.status(400).json({ error: 'Bad symbol' });
  const [, prices] = await Promise.all([refresh(symbol), dailyCloses(symbol).catch(() => [])]);
  const items = db.prepare('SELECT provider, source, title, link, published, day, score FROM articles WHERE symbol = ? ORDER BY published DESC').all(symbol)
    .map(a => ({ ...a, signal: signal(a.score) }));
  const days = Object.entries(Object.groupBy(items, a => a.day))
    .map(([day, items]) => ({ day, score: avg(items), indicator: indicator(avg(items)), items }));
  const overall = avg(items);
  res.json({ symbol, score: overall, indicator: indicator(overall), days, prices, usage: usageReport() });
});

// News mood per stock for the news heatmap: the last 24 hours, or, when a stock has nothing that recent
// (weekends, quiet names), its latest news day, flagged with asOf so the UI can say how old it is.
const SYMBOL = /^[A-Z0-9&-]{1,30}$/;
const parseSymbols = list => {
  const syms = [...new Set((Array.isArray(list) ? list : []).map(x => String(x).toUpperCase()))];
  return syms.length && syms.length <= 100 && syms.every(x => SYMBOL.test(x)) ? syms : null;
};
function todaySummary(symbols) {
  const since = new Date(Date.now() - 24 * 36e5).toISOString();
  const rows = db.prepare(`SELECT symbol, AVG(score) score, COUNT(*) n FROM articles WHERE published >= ? AND symbol IN (${symbols.map(() => '?').join()}) GROUP BY symbol`)
    .all(since, ...symbols);
  const by = Object.fromEntries(rows.map(r => [r.symbol, r]));
  const latestDay = db.prepare(`SELECT day asOf, AVG(score) score, COUNT(*) n FROM articles
    WHERE symbol = ? AND day = (SELECT MAX(day) FROM articles WHERE symbol = ?)`);
  return {
    since,
    items: symbols.map(symbol => {
      let r = by[symbol];
      if (!r) { r = latestDay.get(symbol, symbol); if (!r?.n) return { symbol, score: 0, count: 0, signal: null }; }
      return { symbol, score: r.score, count: r.n, signal: signal(r.score), asOf: r.asOf ?? null };
    }),
  };
}

app.post('/api/news/summary', auth, (req, res) => {
  const symbols = parseSymbols(req.body?.symbols);
  if (!symbols) return res.status(400).json({ error: 'Bad symbols' });
  res.json(todaySummary(symbols));
});

// "Pull today's news": refresh every holding now, one stock at a time to stay polite to the free feeds.
app.post('/api/news/pull', auth, async (req, res) => {
  const symbols = parseSymbols(req.body?.symbols);
  if (!symbols) return res.status(400).json({ error: 'Bad symbols' });
  for (const sym of symbols) await refresh(sym, true);
  res.json({ ...todaySummary(symbols), usage: usageReport() });
});

// ---- Watchlist: stocks followed for news but not owned. NSE symbols only (prices come from Yahoo's .NS feed).
const WATCH_MAX = 50;
async function quote(symbol) {
  const closes = await dailyCloses(symbol).catch(() => []);
  const [prev, last] = closes.slice(-2);
  return { symbol, close: (last ?? prev)?.close ?? null, change: prev && last ? (last.close - prev.close) / prev.close * 100 : null };
}

app.get('/api/watchlist', auth, async (req, res) => {
  const rows = db.prepare('SELECT symbol FROM watchlist ORDER BY added_at').all();
  res.json(await Promise.all(rows.map(r => quote(r.symbol))));
});

app.post('/api/watchlist', auth, async (req, res) => {
  const symbol = String(req.body?.symbol ?? '').trim().toUpperCase();
  if (!SYMBOL.test(symbol)) return res.status(400).json({ error: 'Enter an NSE trading symbol, e.g. IRCTC' });
  if (db.prepare('SELECT COUNT(*) n FROM watchlist').get().n >= WATCH_MAX) return res.status(400).json({ error: `Watchlist is limited to ${WATCH_MAX} stocks` });
  const q = await quote(symbol);
  if (q.close == null) return res.status(404).json({ error: `${symbol} not found on NSE` });
  db.prepare('INSERT OR IGNORE INTO watchlist VALUES (?, ?)').run(symbol, Date.now());
  res.json(q);
});

app.delete('/api/watchlist/:symbol', auth, (req, res) => {
  db.prepare('DELETE FROM watchlist WHERE symbol = ?').run(req.params.symbol.toUpperCase());
  res.json({ ok: true });
});

app.get('/api/settings', auth, (req, res) => {
  const out = Object.fromEntries(Object.keys(DEFAULTS).map(k => [k, SECRETS.includes(k) ? '' : cfg(k)]));
  for (const k of SECRETS) out[`${k}_set`] = !!cfg(k); // secrets are write-only
  res.json({
    ...out,
    kite_connected: !!kvGet('kite_access_token'),
    redirect_url: `${req.protocol}://${req.get('host')}/api/kite/callback`,
    usage: usageReport(providers),
  });
});

app.put('/api/settings', auth, (req, res) => {
  const body = req.body ?? {};
  const changes = Object.keys(DEFAULTS).filter(k => body[k] !== undefined)
    .map(k => [k, String(body[k]).trim()])
    .filter(([k, v]) => !(SECRETS.includes(k) && v === '')); // blank secret field = keep the saved one
  const bad = changes.find(([k, v]) => !VALID[RULE(k)](v));
  if (bad) return res.status(400).json({ error: `Invalid value for ${bad[0]}` });

  const kiteBefore = cfg('kite_api_key') + cfg('kite_api_secret');
  db.exec('BEGIN');
  for (const [k, v] of changes) kvSet(`cfg:${k}`, v);
  db.exec('COMMIT');
  if (cfg('kite_api_key') + cfg('kite_api_secret') !== kiteBefore) kvSet('kite_access_token', ''); // old session belongs to the old app
  prune(); // a shorter retention applies straight away
  res.json({ ok: true });
});

app.use(express.static('public'));
app.listen(PORT, () => console.log(`m-port on http://localhost:${PORT}${DEMO ? ' (demo data)' : ''}`));
