const { Pool } = require('pg');
const Application = require('@waline/vercel');

// Ensure counter table exists with correct schema
async function ensureCounterTable() {
  try {
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    await pool.query(`
      CREATE TABLE IF NOT EXISTS wl_counter (
        id SERIAL PRIMARY KEY,
        url VARCHAR(255) NOT NULL UNIQUE,
        views INTEGER DEFAULT 1,
        "createdAt" TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await pool.end();
    console.log('wl_counter table ready');
  } catch (e) {
    console.error('Table init error:', e.message);
  }
}

// ---------------------------------------------------------------------------
// Waline tables — aligned with the OFFICIAL schema (walinejs/waline
// assets/waline.pgsql). Non-destructive: CREATE TABLE IF NOT EXISTS creates
// missing tables, then ALTER TABLE ADD COLUMN IF NOT EXISTS adds any official
// column missing from tables created by an older/incorrect schema. Retries to
// survive intermittent Neon TLS/connection drops.
// ---------------------------------------------------------------------------
const COMMENT_COLUMNS = [
  'user_id int',
  'comment text',
  'anchor text',
  'insertediat timestamp(0) NOT NULL DEFAULT CURRENT_TIMESTAMP',
  "ip varchar(100) DEFAULT ''",
  'link varchar(255)',
  'mail varchar(255)',
  'nick varchar(255)',
  'pid int',
  'rid int',
  'sticky numeric',
  "status varchar(50) NOT NULL DEFAULT ''",
  '"like" int',
  'ua text',
  'url varchar(255)',
  'createdat timestamp(0) DEFAULT CURRENT_TIMESTAMP',
  'updatedat timestamp(0) DEFAULT CURRENT_TIMESTAMP',
];
const USER_COLUMNS = [
  "display_name varchar(255) NOT NULL DEFAULT ''",
  "email varchar(255) NOT NULL DEFAULT ''",
  "password varchar(255) NOT NULL DEFAULT ''",
  "type varchar(50) NOT NULL DEFAULT ''",
  'label varchar(255)',
  'url varchar(255)',
  'avatar text',
  'github varchar(255)',
  'twitter varchar(255)',
  'facebook varchar(255)',
  'google varchar(255)',
  'weibo varchar(255)',
  'qq varchar(255)',
  'oidc varchar(255)',
  'huawei varchar(255)',
  '"2fa" varchar(32)',
  'createdat timestamp(0) DEFAULT CURRENT_TIMESTAMP',
  'updatedat timestamp(0) DEFAULT CURRENT_TIMESTAMP',
];

async function addColumnsIfMissing(pool, table, columns) {
  for (const col of columns) {
    try {
      await pool.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${col}`);
    } catch (e) {
      console.error(`Column add skipped (${table}.${col}):`, e.message);
    }
  }
}

async function ensureAllTables() {
  const MAX_ATTEMPTS = 4;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let pool;
    try {
      pool = new Pool({
        connectionString: process.env.DATABASE_URL,
        connectionTimeoutMillis: 15000,
      });
      await pool.query('SELECT 1'); // fail fast if Neon is unreachable

      // Custom view-counter table (used by /api/total) — keep as-is.
      await pool.query(`CREATE TABLE IF NOT EXISTS wl_counter (
        id SERIAL PRIMARY KEY,
        url VARCHAR(255) NOT NULL UNIQUE,
        views INTEGER DEFAULT 1,
        "createdAt" TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )`);

      // wl_comment — official schema
      await pool.query(`CREATE TABLE IF NOT EXISTS wl_comment (
        id SERIAL PRIMARY KEY,
        user_id int,
        comment text,
        anchor text,
        insertedat timestamp(0) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        ip varchar(100) DEFAULT '',
        link varchar(255),
        mail varchar(255),
        nick varchar(255),
        pid int,
        rid int,
        sticky numeric,
        status varchar(50) NOT NULL DEFAULT '',
        "like" int,
        ua text,
        url varchar(255),
        createdat timestamp(0) DEFAULT CURRENT_TIMESTAMP,
        updatedat timestamp(0) DEFAULT CURRENT_TIMESTAMP
      )`);
      await addColumnsIfMissing(pool, 'wl_comment', COMMENT_COLUMNS);

      // wl_users — official schema
      await pool.query(`CREATE TABLE IF NOT EXISTS wl_users (
        id SERIAL PRIMARY KEY,
        display_name varchar(255) NOT NULL DEFAULT '',
        email varchar(255) NOT NULL DEFAULT '',
        password varchar(255) NOT NULL DEFAULT '',
        type varchar(50) NOT NULL DEFAULT '',
        label varchar(255),
        url varchar(255),
        avatar text,
        github varchar(255),
        twitter varchar(255),
        facebook varchar(255),
        google varchar(255),
        weibo varchar(255),
        qq varchar(255),
        oidc varchar(255),
        huawei varchar(255),
        "2fa" varchar(32),
        createdat timestamp(0) DEFAULT CURRENT_TIMESTAMP,
        updatedat timestamp(0) DEFAULT CURRENT_TIMESTAMP
      )`);
      await addColumnsIfMissing(pool, 'wl_users', USER_COLUMNS);

      // Custom meta table (kept).
      await pool.query(`CREATE TABLE IF NOT EXISTS wl_meta (
        id SERIAL PRIMARY KEY,
        key VARCHAR(100) UNIQUE,
        value TEXT,
        "createdAt" TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )`);

      await pool.end();
      console.log('All Waline tables ensured (official schema)');
      return;
    } catch (e) {
      console.error(`Table init error (attempt ${attempt}/${MAX_ATTEMPTS}):`, e.message);
      if (pool) {
        try { await pool.end(); } catch (_) {}
      }
      if (attempt < MAX_ATTEMPTS) {
        await new Promise((r) => setTimeout(r, 1500 * attempt));
      }
    }
  }
}
ensureAllTables();

// Custom handler for total stats
function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

async function handleTotal(req, res) {
  setCorsHeaders(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  try {
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    const result = await pool.query(
      "SELECT COALESCE(SUM(views), 0) AS total_views, COUNT(*) AS total_pages FROM wl_counter"
    );
    await pool.end();
    return res.status(200).json({
      total_views: parseInt(result.rows[0].total_views),
      total_pages: parseInt(result.rows[0].total_pages),
    });
  } catch (e) {
    return res.status(200).json({ total_views: 0, total_pages: 0 });
  }
}

const walineApp = Application({
  plugins: [],
  async postSave(comment) {
    // do what ever you want after comment saved
  },
});

module.exports = async (req, res) => {
  setCorsHeaders(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname === '/api/total') return handleTotal(req, res);
  return walineApp(req, res);
};