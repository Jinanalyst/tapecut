// Tapecut API: credit keys, Polar one-time credit packs, and AI stock search
// (Claude Opus picks the shots, Pexels supplies the footage).
// Runs as a Node.js app on Hostinger. Secrets come from environment variables only.
import express from 'express';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import nodemailer from 'nodemailer';
import { openStore } from './store.js';

const env = (k, d = '') => process.env[k] ?? d;
const CFG = {
  port: +env('PORT', 3000),
  origins: env('ALLOWED_ORIGINS', 'https://tapecut.reframepost.net').split(',').map(s => s.trim()).filter(Boolean),
  site: env('SITE_URL', 'https://tapecut.reframepost.net'),
  // Polar: one product, one-time price
  polarToken: env('POLAR_ACCESS_TOKEN'),
  polarApi: env('POLAR_API', 'https://api.polar.sh'),           // https://sandbox-api.polar.sh for testing
  polarProduct: env('POLAR_PRODUCT_ID'),
  polarWebhookSecret: env('POLAR_WEBHOOK_SECRET'),
  packCredits: +env('PACK_CREDITS', 400),
  packPrice: env('PACK_PRICE_LABEL', '$29'),
  // AI + footage
  anthropicKey: env('ANTHROPIC_API_KEY'),
  anthropicApi: env('ANTHROPIC_API', 'https://api.anthropic.com'),
  model: env('CLAUDE_MODEL', 'claude-opus-5-5'),
  pixabayKey: env('PIXABAY_API_KEY'),
  pixabayApi: env('PIXABAY_API', 'https://pixabay.com'),
  pexelsKey: env('PEXELS_API_KEY'),
  pexelsApi: env('PEXELS_API', 'https://api.pexels.com'),
  // free trial
  trialCredits: +env('TRIAL_CREDITS', 3),
  trialDailyCap: +env('TRIAL_DAILY_CAP', 300),      // bounds the cost of free credits per day
  ipSalt: env('IP_SALT', 'tapecut'),
  // login codes by email (Hostinger mailbox)
  smtpHost: env('SMTP_HOST', 'smtp.hostinger.com'),
  smtpPort: +env('SMTP_PORT', 465),
  smtpUser: env('SMTP_USER'),
  smtpPass: env('SMTP_PASS'),
  mailFrom: env('MAIL_FROM', ''),
  // admins: unlimited searches, dashboard, can grant credits. Comma-separated emails.
  admins: env('ADMIN_EMAILS').split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
};
// Opus 5.5 list prices, USD per token (for the usage log)
const PRICE = { in: 4 / 1e6, out: 20 / 1e6, cacheRead: 0.2 / 1e6, cacheWrite: 5 / 1e6 };

// No top-level await: Hostinger's LiteSpeed runner loads the app with require().
let store = null;
const storeReady = openStore().then(s => { store = s; console.log('store ready:', s.kind); })
  .catch(e => console.error('store failed:', e.message));
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);

/* ---------- CORS ---------- */
app.use((req, res, next) => {
  const o = req.headers.origin;
  if (o && (CFG.origins.includes(o) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o))) {
    res.setHeader('Access-Control-Allow-Origin', o);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Max-Age', '600');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
app.use(async (req, res, next) => {
  if (!store) await storeReady;
  if (!store) return res.status(503).json({ error: 'db_unavailable' });
  next();
});

/* ---------- helpers ---------- */
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const newKey = () => 'tc_' + crypto.randomBytes(18).toString('base64url');
const bearer = req => {
  const m = /^Bearer\s+(tc_[A-Za-z0-9_-]{16,64})$/.exec(req.headers.authorization || '');
  return m ? sha(m[1]) : null;
};
// who is calling: a guest key or a login token, resolved to the credit ledger (and email when logged in)
async function who(req) {
  const th = bearer(req); if (!th) return null;
  const r = await store.resolve(th);
  return r ? { ...r, th, admin: !!(r.email && CFG.admins.includes(r.email)) } : { unknown: true, th };
}
const fail = (res, code, error, extra = {}) => res.status(code).json({ error, ...extra });
const ipHash = req => sha(CFG.ipSalt + '|' + (req.ip || ''));
// tiny per-key rate limit: 12 searches a minute
const hits = new Map();
function limited(id, max = 12) {
  const now = Date.now(), arr = (hits.get(id) || []).filter(t => now - t < 60000);
  arr.push(now); hits.set(id, arr);
  return arr.length > max;
}

app.get('/api/health', (req, res) => res.json({
  ok: true, store: store.kind,
  ready: { polar: !!(CFG.polarToken && CFG.polarProduct), webhook: !!CFG.polarWebhookSecret, claude: !!CFG.anthropicKey, footage: !!provider(), email: !!(CFG.smtpUser && CFG.smtpPass) },
  footage: provider() ? { name: provider().name, site: provider().site } : null,
  pack: { credits: CFG.packCredits, price: CFG.packPrice },
}));

/* ---------- Polar webhook (raw body; registered before the JSON parser) ---------- */
// Standard Webhooks: v1,<base64 HMAC-SHA256 of "id.timestamp.body">. Polar secrets made before
// 8 Sep 2026 use the UTF-8 bytes of the whole whsec_ string as the key; newer ones the base64-decoded part.
function verifyPolar(raw, h, secret) {
  const id = h['webhook-id'], ts = h['webhook-timestamp'], sig = h['webhook-signature'];
  if (!secret || !id || !ts || !sig) return false;
  const t = Number(ts);
  if (!Number.isFinite(t) || Math.abs(Date.now() / 1000 - t) > 300) return false;
  const content = Buffer.from(`${id}.${Math.floor(t)}.${raw.toString('utf8')}`);
  const keys = [Buffer.from(secret, 'utf8')];
  const rest = secret.startsWith('whsec_') ? secret.slice(6) : secret;
  try { const d = Buffer.from(rest, 'base64'); if (d.length && !d.equals(keys[0])) keys.push(d); } catch {}
  for (const part of String(sig).split(' ')) {
    const [v, s] = part.split(',', 2);
    if (v !== 'v1' || !s) continue;
    const got = Buffer.from(s, 'base64');
    for (const k of keys) {
      const want = crypto.createHmac('sha256', k).update(content).digest();
      if (got.length === want.length && crypto.timingSafeEqual(got, want)) return true;
    }
  }
  return false;
}
async function polar(path, init = {}) {
  const r = await fetch(CFG.polarApi + path, {
    ...init, headers: { Authorization: 'Bearer ' + CFG.polarToken, 'Content-Type': 'application/json', ...(init.headers || {}) },
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error('polar ' + r.status), { status: r.status, body });
  return body;
}
// Credit a paid checkout once, whichever arrives first: the webhook or the buyer's return.
async function grantForCheckout(checkout, source) {
  if (!checkout || checkout.status !== 'succeeded') return { granted: false, reason: 'not_paid' };
  const kh = checkout.metadata && checkout.metadata.tc_key;
  if (!kh || !/^[a-f0-9]{64}$/.test(kh)) return { granted: false, reason: 'no_key' };
  if (CFG.polarProduct && checkout.product_id && checkout.product_id !== CFG.polarProduct) return { granted: false, reason: 'other_product' };
  const granted = await store.grant('checkout:' + checkout.id, kh, CFG.packCredits, source, checkout.customer_email || null);
  return { granted, keyHash: kh };
}
app.post('/api/polar/webhook', express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
  if (!verifyPolar(req.body, req.headers, CFG.polarWebhookSecret)) return res.sendStatus(403);
  let ev; try { ev = JSON.parse(req.body.toString('utf8')); } catch { return res.sendStatus(400); }
  try {
    if (ev.type === 'order.paid') {
      const order = ev.data || {};
      let checkout = null;
      if (order.checkout_id) checkout = await polar('/v1/checkouts/' + encodeURIComponent(order.checkout_id));
      if (checkout) {
        const r = await grantForCheckout(checkout, 'webhook');
        console.log('order.paid', order.id, JSON.stringify({ granted: r.granted, reason: r.reason }));
      }
    } else if (ev.type === 'order.refunded') {
      const order = ev.data || {};
      if (order.checkout_id) {
        const checkout = await polar('/v1/checkouts/' + encodeURIComponent(order.checkout_id));
        const kh = checkout.metadata && checkout.metadata.tc_key;
        if (kh) await store.revoke('checkout:' + checkout.id, kh);
      }
    }
    res.sendStatus(202);
  } catch (e) {
    console.error('webhook', e.message);
    res.sendStatus(500); // Polar retries
  }
});

app.use(express.json({ limit: '32kb' }));

/* ---------- credit keys ---------- */
// A key is a bearer token kept in the browser. New keys get a small free trial, once per IP per day.
app.post('/api/key/new', async (req, res) => {
  const key = newKey(), kh = sha(key);
  let credits = 0;
  if (CFG.trialCredits > 0 && await store.takeTrial(ipHash(req), CFG.trialDailyCap)) credits = CFG.trialCredits;
  await store.createKey(kh, credits);
  res.json({ key, credits, trial: credits > 0 });
});
const me = async (req, res) => {
  const w = await who(req); if (!w) return fail(res, 401, 'missing_key');
  if (w.unknown) return fail(res, 404, 'unknown_key');
  res.json({ credits: await store.balance(w.ledger), email: w.email || null, admin: w.admin });
};
app.get('/api/credits', me);
app.get('/api/me', me);

/* ---------- login with an emailed 6-digit code (no passwords, no Google) ---------- */
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/;
const normEmail = e => String(e || '').trim().toLowerCase().slice(0, 254);
const codeHash = (email, code) => sha(CFG.ipSalt + '|code|' + email + '|' + code);
let mailer = null;
const getMailer = () => mailer || (mailer = nodemailer.createTransport({
  host: CFG.smtpHost, port: CFG.smtpPort, secure: CFG.smtpPort === 465, auth: { user: CFG.smtpUser, pass: CFG.smtpPass },
}));
app.post('/api/auth/start', async (req, res) => {
  const email = normEmail(req.body && req.body.email);
  if (!EMAIL_RE.test(email)) return fail(res, 400, 'bad_email');
  if (limited('ip:' + ipHash(req), 10)) return fail(res, 429, 'slow_down');
  const smtp = !!(CFG.smtpUser && CFG.smtpPass), dev = !smtp && process.env.NODE_ENV !== 'production';
  if (!smtp && !dev) return fail(res, 503, 'email_not_configured');
  const code = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
  const r = await store.putCode(email, codeHash(email, code), Date.now(), 10 * 60000);
  if (r !== 'ok') return fail(res, 429, r);
  if (dev) { console.log('DEV login code', email, code); return res.json({ ok: true, ...(env('DEV_EXPOSE_CODES') === '1' ? { dev_code: code } : {}) }); }
  try {
    await getMailer().sendMail({
      from: CFG.mailFrom || `Tapecut <${CFG.smtpUser}>`, to: email,
      subject: `${code} is your Tapecut login code`,
      text: `Your Tapecut login code is ${code}\n\nIt expires in 10 minutes. If you didn't ask for it, you can ignore this email.\n\nTapecut, a free video editor in your browser: ${CFG.site}`,
      html: `<div style="font-family:system-ui,sans-serif;max-width:420px;margin:auto;padding:24px;color:#111"><p style="font-size:15px">Your Tapecut login code</p><p style="font-size:36px;font-weight:800;letter-spacing:6px;margin:8px 0 16px">${code}</p><p style="font-size:14px;color:#555">It expires in 10 minutes. If you didn't ask for it, you can ignore this email.</p><p style="font-size:13px;color:#888;margin-top:24px">Tapecut · <a href="${CFG.site}" style="color:#888">${CFG.site.replace(/^https?:\/\//, '')}</a></p></div>`,
    });
    res.json({ ok: true });
  } catch (e) { console.error('mail', e.message); fail(res, 502, 'email_failed'); }
});
app.post('/api/auth/verify', async (req, res) => {
  const email = normEmail(req.body && req.body.email), code = String((req.body && req.body.code) || '').replace(/\D/g, '');
  if (!EMAIL_RE.test(email) || code.length !== 6) return fail(res, 400, 'bad_code');
  if (limited('ipv:' + ipHash(req), 20)) return fail(res, 429, 'slow_down');
  const st = await store.checkCode(email, codeHash(email, code), Date.now());
  if (st !== 'ok') return fail(res, st === 'wrong' ? 401 : 410, 'code_' + st);
  const w = await who(req);
  const guest = w && !w.unknown && !w.email ? w.ledger : null;   // only an unowned guest key is merged
  const token = newKey();
  const r = await store.login(email, guest, sha(token), sha('ledger|' + crypto.randomBytes(16).toString('hex')));
  res.json({ token, email, credits: await store.balance(r.ledger), moved: r.moved, admin: CFG.admins.includes(email) });
});
app.post('/api/auth/logout', async (req, res) => {
  const th = bearer(req); if (th) await store.logout(th);
  res.json({ ok: true });
});

/* ---------- admin ---------- */
async function admin(req, res) {
  const w = await who(req);
  if (!w || w.unknown || !w.admin) { fail(res, 403, 'not_admin'); return null; }
  return w;
}
app.get('/api/admin/stats', async (req, res) => {
  if (!await admin(req, res)) return;
  const st = await store.stats();
  const price = parseFloat(String(CFG.packPrice).replace(/[^\d.]/g, '')) || 0;
  res.json({ ...st, pack: { credits: CFG.packCredits, price: CFG.packPrice }, revenueEstimate: +(st.purchases * price).toFixed(2), model: CFG.model,
    ready: { polar: !!(CFG.polarToken && CFG.polarProduct), webhook: !!CFG.polarWebhookSecret, claude: !!CFG.anthropicKey, footage: !!provider(), email: !!(CFG.smtpUser && CFG.smtpPass) } });
});
// give credits to anyone by email (support, giveaways); creates the account if needed
app.post('/api/admin/grant', async (req, res) => {
  if (!await admin(req, res)) return;
  const email = normEmail(req.body && req.body.email), n = Math.trunc(+(req.body && req.body.credits));
  if (!EMAIL_RE.test(email)) return fail(res, 400, 'bad_email');
  if (!Number.isFinite(n) || n < 1 || n > 100000) return fail(res, 400, 'bad_amount');
  let ledger = await store.ledgerOfEmail(email);
  if (!ledger) { ledger = sha('ledger|' + crypto.randomBytes(16).toString('hex')); await store.createAccount(email, ledger); }
  await store.grant('admin:' + crypto.randomBytes(8).toString('hex'), ledger, n, 'admin', email);
  console.log('admin grant', n, 'credits');
  res.json({ ok: true, email, credits: await store.balance(ledger) });
});

/* ---------- checkout ---------- */
app.post('/api/checkout', async (req, res) => {
  const w = await who(req); if (!w) return fail(res, 401, 'missing_key');
  if (w.unknown) return fail(res, 404, 'unknown_key');
  const kh = w.ledger;
  if (!CFG.polarToken || !CFG.polarProduct) return fail(res, 503, 'payments_not_configured');
  try {
    const c = await polar('/v1/checkouts/', {
      method: 'POST',
      body: JSON.stringify({
        products: [CFG.polarProduct],
        success_url: CFG.site + '/?checkout_id={CHECKOUT_ID}',
        return_url: CFG.site + '/',
        metadata: { tc_key: kh },   // the ledger's hash, never the key itself
        ...(w.email ? { customer_email: w.email } : {}),
      }),
    });
    res.json({ url: c.url });
  } catch (e) {
    console.error('checkout', e.message, JSON.stringify(e.body || {}).slice(0, 300));
    fail(res, 502, 'checkout_failed');
  }
});
// The buyer lands back with ?checkout_id=… ; credit right away instead of waiting for the webhook.
app.get('/api/checkout/confirm', async (req, res) => {
  const id = String(req.query.checkout_id || '');
  if (!/^[A-Za-z0-9_-]{6,80}$/.test(id)) return fail(res, 400, 'bad_checkout');
  if (!CFG.polarToken) return fail(res, 503, 'payments_not_configured');
  try {
    const c = await polar('/v1/checkouts/' + encodeURIComponent(id));
    const r = await grantForCheckout(c, 'return');
    const w = await who(req);
    const credits = w && !w.unknown && r.keyHash === w.ledger ? await store.balance(w.ledger) : null;
    res.json({ status: c.status, credited: r.granted || r.reason === undefined, credits });
  } catch (e) {
    fail(res, e.status === 404 ? 404 : 502, 'confirm_failed');
  }
});

/* ---------- AI stock search ---------- */
async function claude(system, user, maxTokens) {
  const r = await fetch(CFG.anthropicApi + '/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': CFG.anthropicKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({
      model: CFG.model, max_tokens: maxTokens,
      system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: user }],
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('claude ' + r.status + ' ' + (j.error && j.error.type || ''));
  const text = (j.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
  const u = j.usage || {};
  const cost = (u.input_tokens || 0) * PRICE.in + (u.output_tokens || 0) * PRICE.out
    + (u.cache_read_input_tokens || 0) * PRICE.cacheRead + (u.cache_creation_input_tokens || 0) * PRICE.cacheWrite;
  return { text, usage: u, cost };
}
function json(text) {
  const s = text.indexOf('{'), e = text.lastIndexOf('}');
  if (s < 0 || e <= s) throw new Error('no json');
  return JSON.parse(text.slice(s, e + 1));
}
const SYS_QUERIES = `You turn a video creator's description of a shot into searches for a free stock video library.
Return only JSON: {"queries":["...","...","..."],"orientation":"landscape|portrait|square|any"}.
Rules: 3 queries, each 2 to 4 plain English words that a stock videographer would tag the clip with (concrete subjects, actions, places, light). Vary them: one literal, one broader, one alternative angle. Translate non-English input. No brand names, no real people's names. Use "any" unless the user asks for vertical or square.`;
const SYS_PICK = `You are a video editor choosing B-roll. You get the creator's request and numbered candidate stock clips (title or tags, length, size).
Return only JSON: {"picks":[{"n":<candidate number>,"why":"<max 12 words>"}]} with the best 6 candidates, best first, that literally show what was asked. Prefer clips long enough to cut (5 s or more) and the requested orientation. Skip candidates that do not match.`;

/* Footage sources, normalised to:
   {id,title,duration,width,height,thumb,preview,file,author,authorUrl,pageUrl} */
const DAY = 864e5, cache = new Map();          // Pixabay asks API results to be cached for 24 hours
function cached(key, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < DAY) return hit.p;
  const p = fn().catch(e => { cache.delete(key); throw e; });
  cache.set(key, { t: Date.now(), p });
  if (cache.size > 3000) for (const k of [...cache.keys()].slice(0, 500)) cache.delete(k);
  return p;
}
const shapeOk = (o, w, h) => !o || !w || !h || (o === 'landscape' ? w > h * 1.1 : o === 'portrait' ? h > w * 1.1 : Math.abs(w - h) <= Math.max(w, h) * 0.12);
const fits = f => f && f.url && (f.width || 0) <= 1920 && (f.height || 0) <= 1920;
const PROVIDERS = {
  pixabay: {
    name: 'Pixabay', site: 'https://pixabay.com', on: () => !!CFG.pixabayKey,
    async search(q, o) {
      const u = new URL(CFG.pixabayApi + '/api/videos/');
      u.searchParams.set('key', CFG.pixabayKey); u.searchParams.set('q', q.slice(0, 100));
      u.searchParams.set('per_page', '20'); u.searchParams.set('safesearch', 'true'); u.searchParams.set('video_type', 'film');
      const j = await cached('pb:' + q.toLowerCase(), async () => {
        const r = await fetch(u); if (!r.ok) throw new Error('pixabay ' + r.status); return r.json();
      });
      return (j.hits || []).map(v => {
        const vs = v.videos || {};
        const hd = [vs.large, vs.medium, vs.small].find(fits) || vs.medium || vs.small;
        const sd = [vs.small, vs.tiny].find(x => x && x.url) || hd;
        return { id: 'pb' + v.id, title: String(v.tags || '').split(',').map(s => s.trim()).filter(Boolean).slice(0, 4).join(', '),
          duration: v.duration, width: hd && hd.width, height: hd && hd.height,
          thumb: (hd && hd.thumbnail) || (sd && sd.thumbnail) || '', preview: sd && sd.url, file: hd && hd.url,
          author: v.user, authorUrl: v.user ? `https://pixabay.com/users/${encodeURIComponent(v.user)}-${v.user_id}/` : v.pageURL, pageUrl: v.pageURL };
      }).filter(c => c.file && shapeOk(o, c.width, c.height));
    },
  },
  pexels: {
    name: 'Pexels', site: 'https://www.pexels.com', on: () => !!CFG.pexelsKey,
    async search(q, o) {
      const u = new URL(CFG.pexelsApi + '/v1/videos/search');
      u.searchParams.set('query', q); u.searchParams.set('per_page', '10'); u.searchParams.set('size', 'medium');
      if (o) u.searchParams.set('orientation', o);
      const j = await cached('px:' + o + ':' + q.toLowerCase(), async () => {
        const r = await fetch(u, { headers: { Authorization: CFG.pexelsKey } }); if (!r.ok) throw new Error('pexels ' + r.status); return r.json();
      });
      return (j.videos || []).map(v => {
        const mp4 = (v.video_files || []).filter(f => /mp4/.test(f.file_type || '') && f.link).map(f => ({ url: f.link, width: f.width, height: f.height }));
        const by = (a, b) => (a.width || 0) - (b.width || 0);
        const sd = mp4.filter(f => (f.width || 0) <= 960).sort(by).pop() || mp4.sort(by)[0];
        const hd = mp4.filter(fits).sort(by).pop() || sd;
        const m = /\/video\/([a-z0-9-]+?)-\d+\/?$/.exec(v.url || '');
        return { id: 'px' + v.id, title: m ? m[1].replace(/-/g, ' ') : '', duration: v.duration, width: (hd && hd.width) || v.width, height: (hd && hd.height) || v.height,
          thumb: v.image, preview: sd && sd.url, file: hd && hd.url, author: v.user && v.user.name, authorUrl: v.user && v.user.url, pageUrl: v.url };
      }).filter(c => c.file);
    },
  },
};
const provider = () => PROVIDERS.pixabay.on() ? PROVIDERS.pixabay : PROVIDERS.pexels.on() ? PROVIDERS.pexels : null;

app.post('/api/stock/search', async (req, res) => {
  const w = await who(req); if (!w) return fail(res, 401, 'missing_key');
  if (w.unknown) return fail(res, 404, 'unknown_key');
  const kh = w.ledger;
  const prompt = String((req.body && req.body.prompt) || '').trim().slice(0, 400);
  const orient = String((req.body && req.body.orientation) || 'any');
  if (prompt.length < 2) return fail(res, 400, 'empty_prompt');
  const src = provider();
  if (!CFG.anthropicKey || !src) return fail(res, 503, 'search_not_configured');
  if (limited(kh, w.admin ? 30 : 12)) return fail(res, 429, 'slow_down');
  // reserve one credit (admins search free); refunded if anything below fails
  if (!w.admin && !await store.spend(kh, 1)) {
    const bal = await store.balance(kh);
    return fail(res, bal === null ? 404 : 402, bal === null ? 'unknown_key' : 'no_credits', { credits: bal || 0 });
  }
  let cost = 0;
  try {
    const q = await claude(SYS_QUERIES, `Shot: ${prompt}\nProject orientation: ${orient}`, 300);
    cost += q.cost;
    const plan = json(q.text);
    const queries = (plan.queries || []).map(String).filter(Boolean).slice(0, 3);
    if (!queries.length) throw new Error('no queries');
    const o = ['landscape', 'portrait', 'square'].includes(plan.orientation) ? plan.orientation
      : ['landscape', 'portrait', 'square'].includes(orient) ? orient : '';
    const seen = new Map();
    const lists = await Promise.all(queries.map(qq => src.search(qq, o)));
    for (const l of lists) for (const c of l.slice(0, 10)) if (!seen.has(c.id)) seen.set(c.id, c);
    const cands = [...seen.values()].slice(0, 24);
    if (!cands.length) {
      if (!w.admin) await store.refund(kh, 1);
      return res.json({ results: [], queries, source: src.name, credits: await store.balance(kh), refunded: true });
    }
    const list = cands.map((c, i) => `${i + 1}. ${c.title || 'untitled'} | ${Math.round(c.duration)}s | ${c.width}x${c.height}`).join('\n');
    const p = await claude(SYS_PICK, `Request: ${prompt}\nOrientation wanted: ${o || 'any'}\nCandidates:\n${list}`, 500);
    cost += p.cost;
    let picks = [];
    try { picks = (json(p.text).picks || []).filter(x => cands[x.n - 1]); } catch {}
    if (!picks.length) picks = cands.slice(0, 6).map((_, i) => ({ n: i + 1, why: '' }));
    const results = picks.slice(0, 6).map(x => ({ ...cands[x.n - 1], why: String(x.why || '').slice(0, 120) }));
    await store.logUsage(kh, w.admin ? 'stock_admin' : 'stock', cost);
    res.json({ results, queries, source: src.name, credits: await store.balance(kh) });
  } catch (e) {
    if (!w.admin) await store.refund(kh, 1);
    if (cost) await store.logUsage(kh, 'stock_failed', cost);
    console.error('search', e.message);
    fail(res, 502, 'search_failed', { credits: await store.balance(kh) });
  }
});

// Footage proxy so the browser can load stock files into the editor (CORS). Stock hosts only.
const FILE_HOSTS = new Set(['cdn.pixabay.com', 'videos.pexels.com', 'player.vimeo.com']);
const okFinal = h => FILE_HOSTS.has(h) || h.endsWith('.pixabay.com') || h.endsWith('.pexels.com') || h.endsWith('.vimeocdn.com');
const TEST_HOST = process.env.NODE_ENV !== 'production' ? env('TEST_FILE_HOST') : ''; // local tests only
app.get('/api/stock/file', async (req, res) => {
  let u; try { u = new URL(String(req.query.u || '')); } catch { return fail(res, 400, 'bad_url'); }
  const testOk = TEST_HOST && u.host === TEST_HOST;
  if (!testOk && (u.protocol !== 'https:' || !FILE_HOSTS.has(u.hostname))) return fail(res, 400, 'host_not_allowed');
  try {
    const r = await fetch(u, { redirect: 'follow' });
    const finalHost = new URL(r.url).hostname;
    if (!r.ok || !(testOk || okFinal(finalHost))) return fail(res, 502, 'fetch_failed');
    res.setHeader('Content-Type', r.headers.get('content-type') || 'video/mp4');
    const len = r.headers.get('content-length'); if (len) res.setHeader('Content-Length', len);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    Readable.fromWeb(r.body).pipe(res);
  } catch (e) { fail(res, 502, 'fetch_failed'); }
});

app.use((req, res) => fail(res, 404, 'not_found'));
app.listen(CFG.port, () => console.log(`tapecut-api on :${CFG.port}`));
