// Credit ledger. MySQL in production (Hostinger writes DB_* / DATABASE_URL);
// an in-memory store only when no database is configured and NODE_ENV is not production.
import mysql from 'mysql2/promise';

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS tc_keys (
     hash CHAR(64) PRIMARY KEY,
     credits INT NOT NULL DEFAULT 0,
     email VARCHAR(255) NULL,
     created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`,
  `CREATE TABLE IF NOT EXISTS tc_grants (
     id VARCHAR(100) PRIMARY KEY,
     key_hash CHAR(64) NOT NULL,
     credits INT NOT NULL,
     source VARCHAR(20) NOT NULL,
     revoked TINYINT NOT NULL DEFAULT 0,
     created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`,
  `CREATE TABLE IF NOT EXISTS tc_trials (
     ip_hash CHAR(64) NOT NULL,
     day DATE NOT NULL,
     PRIMARY KEY (ip_hash, day))`,
  `CREATE TABLE IF NOT EXISTS tc_accounts (
     email VARCHAR(255) PRIMARY KEY,
     key_hash CHAR(64) NOT NULL UNIQUE,
     created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`,
  `CREATE TABLE IF NOT EXISTS tc_tokens (
     token_hash CHAR(64) PRIMARY KEY,
     key_hash CHAR(64) NOT NULL,
     email VARCHAR(255) NOT NULL,
     created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`,
  `CREATE TABLE IF NOT EXISTS tc_codes (
     email VARCHAR(255) PRIMARY KEY,
     code_hash CHAR(64) NOT NULL,
     expires_at BIGINT NOT NULL,
     attempts INT NOT NULL DEFAULT 0,
     last_sent BIGINT NOT NULL,
     window_start BIGINT NOT NULL,
     sent_in_window INT NOT NULL DEFAULT 1)`,
  `CREATE TABLE IF NOT EXISTS tc_usage (
     id BIGINT AUTO_INCREMENT PRIMARY KEY,
     key_hash CHAR(64) NOT NULL,
     kind VARCHAR(20) NOT NULL,
     cost_usd DECIMAL(10,5) NOT NULL,
     created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`,
];

export async function openStore() {
  const url = process.env.DATABASE_URL;
  const hasDb = url || process.env.DB_HOST;
  if (!hasDb) {
    if (process.env.NODE_ENV === 'production') throw new Error('No database configured (DATABASE_URL or DB_*)');
    console.warn('No database configured: using an in-memory store (data is lost on restart)');
    return memoryStore();
  }
  // Hostinger: connect over 127.0.0.1 — "localhost" can resolve to IPv6 (::1), which the DB user may not be granted.
  const v4 = h => (!h || h === 'localhost' ? '127.0.0.1' : h);
  let conf;
  if (process.env.DB_HOST) conf = { host: v4(process.env.DB_HOST), port: +(process.env.DB_PORT || 3306), user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME };
  else { const u = new URL(url); conf = { host: v4(u.hostname), port: +(u.port || 3306), user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), database: u.pathname.slice(1) }; }
  const pool = mysql.createPool({ ...conf, connectionLimit: 5 });
  for (const q of SCHEMA) await pool.query(q);
  const one = async (sql, args) => (await pool.query(sql, args))[0];
  return {
    kind: 'mysql',
    async createKey(h, credits) { await one('INSERT INTO tc_keys (hash, credits) VALUES (?, ?)', [h, credits]); },
    async balance(h) { const r = await one('SELECT credits FROM tc_keys WHERE hash = ?', [h]); return r.length ? r[0].credits : null; },
    async spend(h, n) { const r = await one('UPDATE tc_keys SET credits = credits - ? WHERE hash = ? AND credits >= ?', [n, h, n]); return r.affectedRows === 1; },
    async refund(h, n) { await one('UPDATE tc_keys SET credits = credits + ? WHERE hash = ?', [n, h]); },
    // idempotent: one grant per id, whether it comes from the webhook or the buyer's return
    async grant(id, h, n, source, email) {
      const c = await pool.getConnection();
      try {
        await c.beginTransaction();
        const [ins] = await c.query('INSERT IGNORE INTO tc_grants (id, key_hash, credits, source) VALUES (?, ?, ?, ?)', [id, h, n, source]);
        if (ins.affectedRows !== 1) { await c.rollback(); return false; }
        await c.query('INSERT INTO tc_keys (hash, credits, email) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE credits = credits + VALUES(credits), email = COALESCE(email, VALUES(email))', [h, n, email]);
        await c.commit(); return true;
      } catch (e) { await c.rollback(); throw e; } finally { c.release(); }
    },
    async revoke(id, h) {
      const r = await one('UPDATE tc_grants SET revoked = 1 WHERE id = ? AND revoked = 0', [id]);
      if (r.affectedRows === 1) await one('UPDATE tc_keys k JOIN tc_grants g ON g.id = ? SET k.credits = GREATEST(0, k.credits - g.credits) WHERE k.hash = ?', [id, h]);
    },
    async takeTrial(ipHash, dailyCap) {
      const [{ n }] = await one('SELECT COUNT(*) AS n FROM tc_trials WHERE day = CURRENT_DATE()');
      if (n >= dailyCap) return false;
      const r = await one('INSERT IGNORE INTO tc_trials (ip_hash, day) VALUES (?, CURRENT_DATE())', [ipHash]);
      return r.affectedRows === 1;
    },
    async logUsage(h, kind, cost) { await one('INSERT INTO tc_usage (key_hash, kind, cost_usd) VALUES (?, ?, ?)', [h, kind, cost.toFixed(5)]); },
    // a bearer value is either a guest key (its hash is the ledger) or a login token mapped to a ledger
    async resolve(th) {
      const k = await one('SELECT hash FROM tc_keys WHERE hash = ?', [th]); if (k.length) return { ledger: th, email: (await this.emailOf(th)) };
      const t = await one('SELECT key_hash, email FROM tc_tokens WHERE token_hash = ?', [th]); return t.length ? { ledger: t[0].key_hash, email: t[0].email, token: true } : null;
    },
    async emailOf(ledger) { const r = await one('SELECT email FROM tc_accounts WHERE key_hash = ?', [ledger]); return r.length ? r[0].email : null; },
    // one code per email; at most one send per 45 s and 6 per hour
    async putCode(email, codeHash, now, ttl) {
      const r = await one('SELECT last_sent, window_start, sent_in_window FROM tc_codes WHERE email = ?', [email]);
      if (r.length) {
        const c = r[0]; if (now - c.last_sent < 45000) return 'too_soon';
        const fresh = now - c.window_start > 3600000;
        if (!fresh && c.sent_in_window >= 6) return 'too_many';
        await one('UPDATE tc_codes SET code_hash=?, expires_at=?, attempts=0, last_sent=?, window_start=?, sent_in_window=? WHERE email=?',
          [codeHash, now + ttl, now, fresh ? now : c.window_start, fresh ? 1 : c.sent_in_window + 1, email]);
      } else await one('INSERT INTO tc_codes (email, code_hash, expires_at, last_sent, window_start) VALUES (?, ?, ?, ?, ?)', [email, codeHash, now + ttl, now, now]);
      return 'ok';
    },
    async checkCode(email, codeHash, now) {
      const r = await one('SELECT code_hash, expires_at, attempts FROM tc_codes WHERE email = ?', [email]);
      if (!r.length || r[0].expires_at < now) return 'expired';
      if (r[0].attempts >= 5) return 'locked';
      if (r[0].code_hash !== codeHash) { await one('UPDATE tc_codes SET attempts = attempts + 1 WHERE email = ?', [email]); return 'wrong'; }
      await one('UPDATE tc_codes SET expires_at = 0 WHERE email = ?', [email]); return 'ok';
    },
    // attach or merge the browser's guest ledger into the account, then issue a login token
    async login(email, guestLedger, tokenHash, newLedger) {
      const c = await pool.getConnection();
      try {
        await c.beginTransaction();
        const [acc] = await c.query('SELECT key_hash FROM tc_accounts WHERE email = ? FOR UPDATE', [email]);
        let ledger, moved = 0;
        const guestFree = async g => g && !(await c.query('SELECT 1 FROM tc_accounts WHERE key_hash = ?', [g]))[0].length
          && (await c.query('SELECT 1 FROM tc_keys WHERE hash = ?', [g]))[0].length;
        if (acc.length) {
          ledger = acc[0].key_hash;
          if (guestLedger && guestLedger !== ledger && await guestFree(guestLedger)) {
            const [[g]] = await c.query('SELECT credits FROM tc_keys WHERE hash = ? FOR UPDATE', [guestLedger]);
            moved = g.credits;
            if (moved > 0) {
              await c.query('UPDATE tc_keys SET credits = 0 WHERE hash = ?', [guestLedger]);
              await c.query('UPDATE tc_keys SET credits = credits + ? WHERE hash = ?', [moved, ledger]);
            }
          }
        } else {
          if (await guestFree(guestLedger)) ledger = guestLedger;
          else { ledger = newLedger; await c.query('INSERT INTO tc_keys (hash, credits) VALUES (?, 0)', [ledger]); }
          await c.query('INSERT INTO tc_accounts (email, key_hash) VALUES (?, ?)', [email, ledger]);
          await c.query('UPDATE tc_keys SET email = ? WHERE hash = ?', [email, ledger]);
        }
        await c.query('INSERT INTO tc_tokens (token_hash, key_hash, email) VALUES (?, ?, ?)', [tokenHash, ledger, email]);
        await c.commit();
        return { ledger, moved };
      } catch (e) { await c.rollback(); throw e; } finally { c.release(); }
    },
    async logout(th) { await one('DELETE FROM tc_tokens WHERE token_hash = ?', [th]); },
    async ledgerOfEmail(email) { const r = await one('SELECT key_hash FROM tc_accounts WHERE email = ?', [email]); return r.length ? r[0].key_hash : null; },
    async createAccount(email, ledger) {
      await one('INSERT INTO tc_keys (hash, credits, email) VALUES (?, 0, ?)', [ledger, email]);
      await one('INSERT INTO tc_accounts (email, key_hash) VALUES (?, ?)', [email, ledger]);
    },
    async stats() {
      const q1 = async (sql, a = []) => (await one(sql, a))[0];
      const usage = await one(`SELECT
          SUM(created_at > NOW() - INTERVAL 1 DAY) AS s1, SUM(CASE WHEN created_at > NOW() - INTERVAL 1 DAY THEN cost_usd ELSE 0 END) AS c1,
          SUM(created_at > NOW() - INTERVAL 7 DAY) AS s7, SUM(CASE WHEN created_at > NOW() - INTERVAL 7 DAY THEN cost_usd ELSE 0 END) AS c7,
          COUNT(*) AS sa, COALESCE(SUM(cost_usd), 0) AS ca FROM tc_usage`);
      const recent = await one(`SELECT g.created_at, g.credits, g.source, g.revoked, COALESCE(a.email, k.email) AS email
          FROM tc_grants g LEFT JOIN tc_keys k ON k.hash = g.key_hash LEFT JOIN tc_accounts a ON a.key_hash = g.key_hash
          ORDER BY g.created_at DESC LIMIT 15`);
      return {
        accounts: (await q1('SELECT COUNT(*) AS n FROM tc_accounts')).n,
        guests: (await q1('SELECT COUNT(*) AS n FROM tc_keys k LEFT JOIN tc_accounts a ON a.key_hash = k.hash WHERE a.email IS NULL')).n,
        purchases: (await q1("SELECT COUNT(*) AS n FROM tc_grants WHERE id LIKE 'checkout:%' AND revoked = 0")).n,
        refunds: (await q1("SELECT COUNT(*) AS n FROM tc_grants WHERE id LIKE 'checkout:%' AND revoked = 1")).n,
        outstanding: +(await q1('SELECT COALESCE(SUM(credits), 0) AS n FROM tc_keys')).n,
        trialsToday: (await q1('SELECT COUNT(*) AS n FROM tc_trials WHERE day = CURRENT_DATE()')).n,
        usage: { searches24h: +usage[0].s1 || 0, cost24h: +usage[0].c1 || 0, searches7d: +usage[0].s7 || 0, cost7d: +usage[0].c7 || 0, searches: +usage[0].sa || 0, cost: +usage[0].ca || 0 },
        recent: recent.map(r => ({ at: r.created_at, credits: r.credits, source: r.source, refunded: !!r.revoked, email: r.email })),
      };
    },
  };
}

function memoryStore() {
  const keys = new Map(), grants = new Map(), trials = new Set(), usage = [], accounts = new Map(), tokens = new Map(), codes = new Map();
  const day = () => new Date().toISOString().slice(0, 10);
  return {
    kind: 'memory', usage,
    async createKey(h, c) { keys.set(h, c); },
    async balance(h) { return keys.has(h) ? keys.get(h) : null; },
    async spend(h, n) { const b = keys.get(h); if (b == null || b < n) return false; keys.set(h, b - n); return true; },
    async refund(h, n) { if (keys.has(h)) keys.set(h, keys.get(h) + n); },
    async grant(id, h, n, src) { if (grants.has(id)) return false; grants.set(id, { h, n, src }); keys.set(h, (keys.get(h) || 0) + n); return true; },
    async revoke(id, h) { const g = grants.get(id); if (g && !g.r) { g.r = 1; keys.set(h, Math.max(0, (keys.get(h) || 0) - g.n)); } },
    async takeTrial(ip, cap) { const d = day(), k = d + ip; if ([...trials].filter(x => x.startsWith(d)).length >= cap || trials.has(k)) return false; trials.add(k); return true; },
    async logUsage(h, kind, cost) { usage.push({ h, kind, cost, t: Date.now() }); },
    async resolve(th) {
      if (keys.has(th)) return { ledger: th, email: this.emailOfSync(th) };
      const t = tokens.get(th); return t ? { ledger: t.ledger, email: t.email, token: true } : null;
    },
    emailOfSync(l) { for (const [e, v] of accounts) if (v === l) return e; return null; },
    async emailOf(l) { return this.emailOfSync(l); },
    async putCode(email, codeHash, now, ttl) {
      const c = codes.get(email);
      if (c) {
        if (now - c.last < 45000) return 'too_soon';
        const fresh = now - c.win > 3600000; if (!fresh && c.n >= 6) return 'too_many';
        Object.assign(c, { hash: codeHash, exp: now + ttl, tries: 0, last: now, win: fresh ? now : c.win, n: fresh ? 1 : c.n + 1 });
      } else codes.set(email, { hash: codeHash, exp: now + ttl, tries: 0, last: now, win: now, n: 1 });
      return 'ok';
    },
    async checkCode(email, codeHash, now) {
      const c = codes.get(email); if (!c || c.exp < now) return 'expired'; if (c.tries >= 5) return 'locked';
      if (c.hash !== codeHash) { c.tries++; return 'wrong'; } c.exp = 0; return 'ok';
    },
    async login(email, guest, tokenHash, newLedger) {
      const owned = l => [...accounts.values()].includes(l), free = g => g && keys.has(g) && !owned(g);
      let ledger = accounts.get(email), moved = 0;
      if (ledger) { if (guest !== ledger && free(guest)) { moved = keys.get(guest); keys.set(guest, 0); keys.set(ledger, keys.get(ledger) + moved); } }
      else { ledger = free(guest) ? guest : newLedger; if (!keys.has(ledger)) keys.set(ledger, 0); accounts.set(email, ledger); }
      tokens.set(tokenHash, { ledger, email });
      return { ledger, moved };
    },
    async logout(th) { tokens.delete(th); },
    async ledgerOfEmail(e) { return accounts.get(e) || null; },
    async createAccount(e, l) { keys.set(l, 0); accounts.set(e, l); },
    async stats() {
      const day = Date.now() - 864e5, week = Date.now() - 7 * 864e5, sum = a => a.reduce((x, u) => x + u.cost, 0);
      const pur = [...grants.entries()].filter(([id]) => id.startsWith('checkout:'));
      return { accounts: accounts.size, guests: [...keys.keys()].filter(k => ![...accounts.values()].includes(k)).length,
        purchases: pur.filter(([, g]) => !g.r).length, refunds: pur.filter(([, g]) => g.r).length,
        outstanding: [...keys.values()].reduce((a, b) => a + b, 0), trialsToday: trials.size,
        usage: { searches24h: usage.filter(u => (u.t || 0) > day).length, cost24h: sum(usage.filter(u => (u.t || 0) > day)),
          searches7d: usage.filter(u => (u.t || 0) > week).length, cost7d: sum(usage.filter(u => (u.t || 0) > week)), searches: usage.length, cost: sum(usage) },
        recent: [...grants.entries()].slice(-15).reverse().map(([id, g]) => ({ at: null, credits: g.n, source: g.src || 'checkout', refunded: !!g.r, email: this.emailOfSync(g.h) })) };
    },
  };
}
