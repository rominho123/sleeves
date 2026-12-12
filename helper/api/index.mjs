// Sleeves sign-in helper: a Vercel Function that runs "Connect with Discogs" (OAuth 1.0a).
// It keeps the Discogs consumer secret off the public page and signs API calls for the app.
// (It first ran on Cloudflare Workers, but Discogs throttles Workers' shared IPs with 429s.)
//
// Vercel project > Settings > Environment Variables:
//   DISCOGS_KEY     Consumer Key from discogs.com/settings/developers
//   DISCOGS_SECRET  Consumer Secret (add it as a Secret)
//   APP_URL         Where Sleeves lives, e.g. https://rominho123.github.io/sleeves/
//
// Routes:
//   /login     sends the person to Discogs to approve Sleeves
//   /callback  Discogs sends them back here; we hand Sleeves its access token
//   /api/...   proxies GET requests to api.discogs.com, signed for that person
//   /covers    public: covers for the welcome screen (a fixed list of records from the collection)
//   /sync      saves History, Crate and Playlists to the signed-in Discogs account, so every device sees the same
//
// /sync needs a Redis store connected to this Vercel project (Storage tab): Upstash for Redis
// (KV_REST_API_URL + KV_REST_API_TOKEN) or Redis Cloud / any Redis (REDIS_URL).

const API = 'https://api.discogs.com';
const UA = 'Sleeves/1.0 +https://github.com/rominho123/sleeves';

const enc = encodeURIComponent;
const nonce = () => crypto.randomUUID().replace(/-/g, '');

// PLAINTEXT signatures are allowed by Discogs over HTTPS: "consumer_secret&token_secret".
function oauthHeader(env, extra = {}, tokenSecret = '') {
  const p = {
    oauth_consumer_key: env.DISCOGS_KEY,
    oauth_nonce: nonce(),
    oauth_signature_method: 'PLAINTEXT',
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_version: '1.0',
    ...extra,
    oauth_signature: enc(env.DISCOGS_SECRET) + '&' + enc(tokenSecret),
  };
  return 'OAuth ' + Object.entries(p).map(([k, v]) => `${k}="${k === 'oauth_signature' ? v : enc(v)}"`).join(', ');
}

const form = t => Object.fromEntries(new URLSearchParams(t));

function appUrl(env) {
  return new URL(env.APP_URL);
}

function cors(env, h = new Headers()) {
  h.set('Access-Control-Allow-Origin', appUrl(env).origin);
  h.set('Access-Control-Allow-Headers', 'X-Sleeves-Auth, Content-Type');
  h.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  h.set('Access-Control-Expose-Headers', 'X-Discogs-Ratelimit, X-Discogs-Ratelimit-Remaining');
  h.set('Vary', 'Origin');
  return h;
}

// Send the person back to Sleeves with a result in the URL fragment (never sent to any server).
function backToApp(env, params) {
  const u = appUrl(env);
  u.hash = new URLSearchParams(params).toString();
  return new Response(null, {
    status: 302,
    headers: { Location: u.toString(), 'Set-Cookie': 'rt=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax' },
  });
}

async function login(req, env) {
  const cb = new URL(req.url).origin + '/callback';
  const r = await fetch(API + '/oauth/request_token', {
    headers: {
      Authorization: oauthHeader(env, { oauth_callback: cb }),
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': UA,
    },
  });
  if (r.status === 429) return backToApp(env, { dc_error: 'Discogs is busy right now (429). Try again in a minute.' });
  if (!r.ok) return backToApp(env, { dc_error: 'Discogs refused the app (' + r.status + '). Check the key and secret.' });
  const t = form(await r.text());
  // The request-token secret waits in a short-lived cookie on this Worker's domain until Discogs sends the person back.
  return new Response(null, {
    status: 302,
    headers: {
      Location: 'https://www.discogs.com/oauth/authorize?oauth_token=' + enc(t.oauth_token),
      'Set-Cookie': `rt=${enc(t.oauth_token + ':' + t.oauth_token_secret)}; Path=/; Max-Age=900; HttpOnly; Secure; SameSite=Lax`,
    },
  });
}

async function callback(req, env) {
  const q = new URL(req.url).searchParams;
  q.delete('__p');
  const token = q.get('oauth_token'), verifier = q.get('oauth_verifier');
  if (!token || !verifier) return backToApp(env, { dc_error: 'Sign-in was cancelled.' });
  const m = (req.headers.get('Cookie') || '').match(/(?:^|;\s*)rt=([^;]+)/);
  const [ck, secret] = m ? decodeURIComponent(m[1]).split(':') : [];
  if (ck !== token) return backToApp(env, { dc_error: 'Sign-in took too long. Please try again.' });

  const r = await fetch(API + '/oauth/access_token', {
    method: 'POST',
    headers: {
      Authorization: oauthHeader(env, { oauth_token: token, oauth_verifier: verifier }, secret),
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': UA,
    },
  });
  if (!r.ok) return backToApp(env, { dc_error: 'Discogs didn’t confirm the sign-in (' + r.status + ').' });
  const a = form(await r.text());

  const me = await fetch(API + '/oauth/identity', {
    headers: { Authorization: oauthHeader(env, { oauth_token: a.oauth_token }, a.oauth_token_secret), 'User-Agent': UA },
  });
  const who = me.ok ? await me.json() : {};
  // The access token is useless without the consumer secret, which never leaves this Worker.
  return backToApp(env, { dc: a.oauth_token + ':' + a.oauth_token_secret, dc_user: who.username || '' });
}

async function proxy(req, env) {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(env) });
  const [tok, sec] = (req.headers.get('X-Sleeves-Auth') || '').split(':');
  if (!tok || !sec) return new Response('Not signed in', { status: 401, headers: cors(env) });
  const u = new URL(req.url);
  const path = u.searchParams.get('__p') || u.pathname;
  u.searchParams.delete('__p');
  // reads go through as they are; the only writes allowed are adding to and removing from the person's own Wantlist
  // (Discogs itself refuses a Wantlist that isn't the signed-in person's)
  const write = req.method === 'PUT' || req.method === 'DELETE';
  if (req.method !== 'GET' && !(write && /^\/api\/users\/[^/]+\/wants\/\d+$/.test(path)))
    return new Response('Not allowed', { status: 405, headers: cors(env) });
  const r = await fetch(API + path.slice(4) + u.search, {
    method: req.method,
    headers: { Authorization: oauthHeader(env, { oauth_token: tok }, sec), 'User-Agent': UA },
  });
  const h = cors(env);
  for (const k of ['Content-Type', 'X-Discogs-Ratelimit', 'X-Discogs-Ratelimit-Remaining']) {
    const v = r.headers.get(k);
    if (v) h.set(k, v);
  }
  return new Response(r.body, { status: r.status, headers: h });
}

// Welcome screen, before anyone signs in: these records from the owner's collection
// (the ones that have a cover show). First: Artesano Titer / B22 "Space Metaphysics" (Mephis), Noboot "Call & Pulsate".
// /covers?debug=1 says how Discogs answered.
const WELCOME_PICKS = [28247968, 38552295, 25085416, 37624605, 38782197, 31419086, 1357346, 13597181, 32527449, 15173480, 33135999, 248614, 33135363, 26650580, 318783, 135581, 17648062];

const artists = b => (b.artists || []).map(a => unesc(a.name).replace(/\s\(\d+\)$/, '')).join(', ');
// Discogs sends some titles HTML-escaped ("Call &amp; Pulsate"); the app shows plain text.
const unesc = s => String(s || '').replace(/&(amp|lt|gt|quot|#39);/g, (m, k) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[k]);
const realImg = u => (u && !/spacer\.gif/.test(u) ? u : '');

// /covers answers [{id, img, title, artist}], all public release data read with the app's own key.
// Vercel's CDN keeps the answer a day.
async function covers(req, env) {
  const h = cors(env);
  h.set('Content-Type', 'application/json; charset=utf-8');
  const headers = { Authorization: 'Discogs key=' + env.DISCOGS_KEY + ', secret=' + env.DISCOGS_SECRET, 'User-Agent': UA };
  const dbg = { statuses: [] };
  const release = async id => {
    try {
      const r = await fetch(API + '/releases/' + id, { headers });
      dbg.statuses.push(r.status);
      if (!r.ok) return null;
      const j = await r.json();
      const im = (j.images || []).find(x => x.type === 'primary') || (j.images || [])[0];
      const img = realImg(im && im.uri);
      return img ? { id: j.id, img, title: unesc(j.title), artist: artists(j) } : null;
    } catch (e) { dbg.statuses.push('error'); return null; }
  };

  const out = [];
  for (let i = 0; i < WELCOME_PICKS.length; i += 6)
    out.push(...(await Promise.all(WELCOME_PICKS.slice(i, i + 6).map(release))).filter(Boolean));
  if (new URL(req.url).searchParams.get('debug')) { h.set('Cache-Control', 'no-store'); return new Response(JSON.stringify({ ...dbg, shown: out.length }, null, 2), { headers: h }); }
  if (out.length) h.set('Cache-Control', 'public, s-maxage=86400, stale-while-revalidate=604800');
  return new Response(JSON.stringify(out), { headers: h });
}

// --- account sync: History, Crate and Playlists kept per Discogs user in Redis ---
// Keys: sl:<user>:d (crate, playlists, deletions, history-cleared time), sl:<user>:h (list of plays),
// sl:tok:<sha256 of the access token> (which Discogs user a token belongs to, cached 30 days).
const HMAX = 5000;
// Two kinds of store work: an Upstash REST store (KV_REST_API_URL + KV_REST_API_TOKEN, or UPSTASH_REDIS_REST_URL + _TOKEN),
// or any plain Redis server such as Redis Cloud from the Vercel Marketplace (REDIS_URL, or KV_URL).
const redisCfg = env => {
  const url = env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL, token = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN;
  if (url && token) return { url: url.replace(/\/$/, ''), token };
  // a store connected with a custom prefix names it e.g. MYSTORE_REDIS_URL, so any redis:// address will do
  const tcp = env.REDIS_URL || env.KV_URL || Object.entries(env).find(([k, v]) => /URL$/.test(k) && /^rediss?:\/\//.test(String(v)))?.[1];
  return tcp ? { tcp } : null;
};
// A plain Redis connection, kept open between requests while the function stays warm.
let tcpClient = null;
async function tcpRedis(url) {
  if (!tcpClient) {
    const { createClient } = await import('redis');
    const c = createClient({ url, socket: { connectTimeout: 5000, reconnectStrategy: false } });
    c.on('error', () => {});
    // give up after 6 s rather than hang the request
    const late = new Promise((_, no) => setTimeout(() => no(new Error('no answer in 6 s')), 6000).unref?.());
    tcpClient = Promise.race([c.connect(), late]).then(() => c).catch(e => { tcpClient = null; c.destroy?.(); throw e; });
  }
  return tcpClient;
}
async function redis(env, cmds) {
  const c = redisCfg(env);
  if (c.tcp) {
    let cl;
    try { cl = await tcpRedis(c.tcp); } catch (e) { throw new Error('Redis connection failed: ' + (e.message || e)); }
    const out = [];
    for (const cmd of cmds) {
      try { out.push(await cl.sendCommand(cmd.map(String))); }
      catch (e) { if (!cl.isOpen) tcpClient = null; throw new Error('Redis: ' + (e.message || e)); }
    }
    return out;
  }
  const r = await fetch(c.url + '/pipeline', { method: 'POST', headers: { Authorization: 'Bearer ' + c.token }, body: JSON.stringify(cmds) });
  if (!r.ok) throw new Error('Redis answered ' + r.status + ': ' + (await r.text()).slice(0, 120));
  const out = await r.json();
  for (const x of out) if (x.error) throw new Error('redis ' + x.error);
  return out.map(x => x.result);
}
const sha = async t => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)))].map(b => b.toString(16).padStart(2, '0')).join('');

// The Discogs username behind this access token: asked of Discogs once, then remembered.
// auth is "token:secret" from Connect with Discogs, or "pat:<personal token>" from the older token sign-in.
async function whoIs(env, auth) {
  const [tok, sec] = auth.split(':');
  if (!tok || !sec) return '';
  const k = 'sl:tok:' + await sha(auth);
  const [known] = await redis(env, [['GET', k]]);
  if (known) return known;
  const Authorization = tok === 'pat' ? 'Discogs token=' + sec : oauthHeader(env, { oauth_token: tok }, sec);
  const r = await fetch(API + '/oauth/identity', { headers: { Authorization, 'User-Agent': UA } });
  if (!r.ok) throw new Error('Discogs identity answered ' + r.status);
  const u = String((await r.json()).username || '').toLowerCase();
  if (u) await redis(env, [['SET', k, u, 'EX', 2592000]]);
  return u;
}

// Merging never loses anything: records and playlists from both sides are kept, the newer copy wins,
// and something deleted stays deleted unless it was added again later. The app uses the same rules.
const maxMap = (a, b) => { const o = { ...(a || {}) }; for (const [k, v] of Object.entries(b || {})) if (!(o[k] >= v)) o[k] = v; return o; };
function pick(arr, key, better) {
  const m = new Map();
  for (const x of arr) { if (!x || typeof x !== 'object') continue; const k = key(x); const y = m.get(k); m.set(k, y ? better(y, x) : x); }
  return [...m.values()];
}
const crateKey = r => (r.id ? 'i' + r.id : 't' + r.title + '|' + r.artist);
const plTime = p => p.u || p.t || 0;
function mergeDoc(a, b) {
  a = a || {}; b = b || {};
  const hclr = Math.max(+a.hclr || 0, +b.hclr || 0), cdel = maxMap(a.cdel, b.cdel), pdel = maxMap(a.pdel, b.pdel);
  const crate = pick([...(a.crate || []), ...(b.crate || [])], crateKey,
    (x, y) => ((y.t || 0) > (x.t || 0) || ((y.t || 0) === (x.t || 0) && y.tracks && !x.tracks) ? y : x)).filter(r => !(cdel[crateKey(r)] >= (r.t || 0)));
  const pl = pick([...(a.pl || []), ...(b.pl || [])], p => p.id, (x, y) => (plTime(y) > plTime(x) ? y : x)).filter(p => p.id && !(pdel[p.id] >= plTime(p)));
  // shops dug (one per seller name): the latest visit wins, visits and first visit are kept across devices
  const sdel = maxMap(a.sdel, b.sdel), low = x => String(x.u).toLowerCase();
  const shops = pick([...(a.shops || []), ...(b.shops || [])].filter(x => x && x.u), low, (x, y) => {
    const n = (y.t || 0) > (x.t || 0) ? { ...y } : { ...x };
    n.v = Math.max(x.v || 1, y.v || 1); n.f = Math.min(x.f || n.t, y.f || n.t); return n;
  }).filter(x => !(sdel[low(x)] >= (x.t || 0)));
  return { hclr, cdel, pdel, crate, pl, sdel, shops };
}

// POST /sync {hgen, hn, hadd: [new plays], doc: {crate, pl, cdel, pdel, hclr, shops, sdel}}
// Answers {doc, hgen, hn, h}: the merged doc and the plays this device hasn't seen yet.
// hgen changes when the history is cleared; hn counts the plays stored so far.
async function sync(req, env) {
  const h = cors(env);
  h.set('Content-Type', 'application/json; charset=utf-8');
  h.set('Cache-Control', 'no-store');
  const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: h });
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(env) });
  if (req.method !== 'POST') return json({ error: 'Only POST' }, 405);
  if (!redisCfg(env)) return json({ error: 'No Redis store connected to the helper' }, 503);
  const user = await whoIs(env, req.headers.get('X-Sleeves-Auth') || '');
  if (!user) return json({ error: 'Not signed in' }, 401);
  let body;
  try { body = JSON.parse(await req.text()); } catch (e) { return json({ error: 'Bad request' }, 400); }
  const dk = 'sl:' + user + ':d', hk = 'sl:' + user + ':h';
  const [raw] = await redis(env, [['GET', dk]]);
  const old = raw ? JSON.parse(raw) : { hgen: '' };
  const doc = mergeDoc(old, body.doc);
  let gen = old.hgen || crypto.randomUUID().slice(0, 8);
  const cmds = [];
  if (doc.hclr > (+old.hclr || 0)) { gen = crypto.randomUUID().slice(0, 8); cmds.push(['DEL', hk]); }
  const add = (Array.isArray(body.hadd) ? body.hadd : []).filter(e => e && +e.t > doc.hclr).slice(-HMAX);
  if (add.length) cmds.push(['RPUSH', hk, ...add.map(e => JSON.stringify(e))]);
  cmds.push(['SET', dk, JSON.stringify({ ...doc, hgen: gen })], ['LLEN', hk]);
  const len = (await redis(env, cmds)).pop();
  const from = body.hgen === gen ? Math.max(Math.min(+body.hn || 0, len), len - HMAX) : Math.max(0, len - HMAX);
  const plays = from < len ? (await redis(env, [['LRANGE', hk, from, -1]]))[0].map(s => JSON.parse(s)) : [];
  return json({ doc, hgen: gen, hn: len, h: plays });
}

// --- temporary diagnostics: /diag shows how Discogs answers this Worker (no secrets in the output) ---
async function diag(req, env) {
  const pick = h => Object.fromEntries([...h].filter(([k]) => /^(server|cf-ray|cf-mitigated|cf-cache-status|retry-after|x-discogs|content-type|set-cookie|ratelimit|x-ratelimit)/i.test(k)).map(([k, v]) => [k, k === 'set-cookie' ? v.slice(0, 60) : v]));
  const tries = [
    ['request_token signed (our UA)', API + '/oauth/request_token', { Authorization: oauthHeader(env, { oauth_callback: new URL(req.url).origin + '/callback' }), 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': UA }],
    ['request_token unsigned', API + '/oauth/request_token', { 'User-Agent': UA }],
    ['root, our UA', API + '/', { 'User-Agent': UA }],
    ['root, no UA', API + '/', {}],
    ['root, browser UA', API + '/', { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36' }],
    ['release 1, consumer key only', API + '/releases/1', { Authorization: 'Discogs key=' + env.DISCOGS_KEY + ', secret=' + env.DISCOGS_SECRET, 'User-Agent': UA }],
    ['www.discogs.com', 'https://www.discogs.com/robots.txt', { 'User-Agent': UA }],
  ];
  const out = { when: new Date().toISOString(), keySet: !!env.DISCOGS_KEY, secretSet: !!env.DISCOGS_SECRET };
  try { out.egress = (await (await fetch('https://cloudflare.com/cdn-cgi/trace')).text()).split('\n').filter(l => /^(ip|colo|loc|warp)=/.test(l)).join(' '); } catch (e) { out.egress = 'n/a'; }
  out.results = [];
  for (const [name, url, headers] of tries) {
    try {
      const r = await fetch(url, { headers });
      const body = (await r.text()).replace(/oauth_token_secret=[^&]+/, 'oauth_token_secret=…').slice(0, 300);
      out.results.push({ name, status: r.status, headers: pick(r.headers), body });
    } catch (e) { out.results.push({ name, error: String(e) }); }
  }
  return new Response(JSON.stringify(out, null, 2), { headers: { 'Content-Type': 'application/json; charset=utf-8' } });
}

export default {
  async fetch(req) {
    const env = globalThis.SLEEVES_TEST_ENV || process.env;
    // vercel.json rewrites every route to this one function and passes the original path as __p
    const u = new URL(req.url);
    const p = u.searchParams.get('__p') || u.pathname;
    try {
      if (p === '/diag') return await diag(req, env);
      if (p === '/covers') return await covers(req, env);
      if (p === '/login') return await login(req, env);
      if (p === '/callback') return await callback(req, env);
      if (p === '/sync') return await sync(req, env);
      if (p.startsWith('/api/')) return await proxy(req, env);
      // the home page also checks that the Redis store answers
      let store = 'off (no Redis store connected)';
      if (redisCfg(env)) {
        try { const [pong] = await redis(env, [['PING']]); store = 'on (store answers ' + pong + ')'; }
        catch (e) { store = 'connected, but the store fails: ' + String(e.message || e).slice(0, 200); }
      }
      return new Response('Sleeves sign-in helper is running. Account sync: ' + store + '.', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    } catch (e) {
      // /sync says what went wrong (never a secret: Redis and Discogs error messages only), so the app can show it
      if (p === '/sync') return new Response('Helper error: ' + String(e && e.message || e).slice(0, 200), { status: 502, headers: cors(env) });
      if (p.startsWith('/api/')) return new Response('Helper error', { status: 502, headers: cors(env) });
      return backToApp(env, { dc_error: 'Something went wrong signing in.' });
    }
  },
};
