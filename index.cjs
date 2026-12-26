const { Pool } = require('pg');
const Application = require('@waline/vercel');

// ---------------------------------------------------------------------------
// Waline schema bootstrap (Neon PostgreSQL).
//
// Non-destructive: CREATE TABLE IF NOT EXISTS + ALTER TABLE ADD COLUMN IF NOT
// EXISTS. Existing data is never touched; missing columns (e.g. after a Waline
// version upgrade) are added automatically. Column definitions follow the
// official Waline PostgreSQL schema (walinejs/waline assets/waline.pgsql).
//
// NOTE: Waline's ORM queries lowercase identifiers (insertedat, createdat,
// updatedat). Keep the column names in COMMENT_COLUMNS / USER_COLUMNS spelled
// exactly like that — a typo there silently creates a wrongly-named column and
// breaks every comment query.
// ---------------------------------------------------------------------------

const COMMENT_COLUMNS = [
  'user_id int',
  'comment text',
  'anchor text',
  'insertedat timestamp(0) NOT NULL DEFAULT CURRENT_TIMESTAMP',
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

// Resolve the DB connection the same way Waline's adapter does: prefer
// DATABASE_URL, fall back to the discrete POSTGRES_* fields.
function dbConfig() {
  if (process.env.DATABASE_URL) {
    return { connectionString: process.env.DATABASE_URL };
  }
  const host = process.env.PG_HOST || process.env.POSTGRES_HOST;
  const user = process.env.PG_USER || process.env.POSTGRES_USER;
  if (host && user) {
    return {
      host,
      port: parseInt(process.env.PG_PORT || process.env.POSTGRES_PORT || '5432', 10),
      user,
      password: process.env.PG_PASSWORD || process.env.POSTGRES_PASSWORD,
      database: process.env.PG_DB || process.env.POSTGRES_DATABASE,
      // Neon's cert chain needs relaxed verification in the Vercel runtime
      // (the connection stays encrypted via TLS), matching upstream Waline.
      ssl: { rejectUnauthorized: false },
    };
  }
  return null;
}

async function applySchema(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS wl_counter (
    id SERIAL PRIMARY KEY,
    url VARCHAR(255) NOT NULL UNIQUE,
    views INTEGER DEFAULT 1,
    "createdAt" TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`);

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
  for (const col of COMMENT_COLUMNS) {
    try {
      await pool.query(`ALTER TABLE wl_comment ADD COLUMN IF NOT EXISTS ${col}`);
    } catch (e) {
      console.error('[waline] wl_comment column skipped:', e.message);
    }
  }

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
  for (const col of USER_COLUMNS) {
    try {
      await pool.query(`ALTER TABLE wl_users ADD COLUMN IF NOT EXISTS ${col}`);
    } catch (e) {
      console.error('[waline] wl_users column skipped:', e.message);
    }
  }

  await pool.query(`CREATE TABLE IF NOT EXISTS wl_meta (
    id SERIAL PRIMARY KEY,
    key VARCHAR(100) UNIQUE,
    value TEXT,
    "createdAt" TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`);
}

// Ensure tables/columns exist on cold start. Retries survive intermittent Neon
// connection drops. Fire-and-forget: after the first run the tables already
// exist, so incoming requests are never blocked on this.
async function ensureTables() {
  const config = dbConfig();
  if (!config) {
    console.error('[waline] no DB config found (set DATABASE_URL or POSTGRES_* env vars)');
    return;
  }
  const MAX_ATTEMPTS = 3;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let pool;
    try {
      pool = new Pool({ ...config, connectionTimeoutMillis: 15000 });
      await pool.query('SELECT 1');
      await applySchema(pool);
      console.log('[waline] schema ensured');
      await pool.end();
      return;
    } catch (e) {
      console.error(`[waline] schema attempt ${attempt}/${MAX_ATTEMPTS}:`, e.message);
      if (pool) {
        try {
          await pool.end();
        } catch (_) {}
      }
      if (attempt < MAX_ATTEMPTS) {
        await new Promise((r) => setTimeout(r, 1500 * attempt));
      }
    }
  }
}
ensureTables();

// --- Custom view-counter endpoint (/api/total), used by the blog ------------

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
      'SELECT COALESCE(SUM(views), 0) AS total_views, COUNT(*) AS total_pages FROM wl_counter'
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
    // hook: do whatever you want after a comment is saved
  },
});

module.exports = async (req, res) => {
  setCorsHeaders(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname === '/api/total') return handleTotal(req, res);
  return walineApp(req, res);
};