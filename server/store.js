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
  };
}

function memoryStore() {
  const keys = new Map(), grants = new Map(), trials = new Set(), usage = [];
  const day = () => new Date().toISOString().slice(0, 10);
  return {
    kind: 'memory', usage,
    async createKey(h, c) { keys.set(h, c); },
    async balance(h) { return keys.has(h) ? keys.get(h) : null; },
    async spend(h, n) { const b = keys.get(h); if (b == null || b < n) return false; keys.set(h, b - n); return true; },
    async refund(h, n) { if (keys.has(h)) keys.set(h, keys.get(h) + n); },
    async grant(id, h, n) { if (grants.has(id)) return false; grants.set(id, { h, n }); keys.set(h, (keys.get(h) || 0) + n); return true; },
    async revoke(id, h) { const g = grants.get(id); if (g && !g.r) { g.r = 1; keys.set(h, Math.max(0, (keys.get(h) || 0) - g.n)); } },
    async takeTrial(ip, cap) { const d = day(), k = d + ip; if ([...trials].filter(x => x.startsWith(d)).length >= cap || trials.has(k)) return false; trials.add(k); return true; },
    async logUsage(h, kind, cost) { usage.push({ h, kind, cost }); },
  };
}
