const { Pool } = require('pg');
const Application = require('@waline/vercel');

// ---------------------------------------------------------------------------
// Waline tables — aligned with the OFFICIAL schema (walinejs/waline
// assets/waline.pgsql). Non-destructive: CREATE TABLE IF NOT EXISTS +
// ALTER TABLE ADD COLUMN IF NOT EXISTS. Applied across EVERY DB connection the
// environment may expose (DATABASE_URL, POSTGRES_URL, and the discrete
// POSTGRES_* fields Waline's adapter actually uses), because they can point at
// different Neon endpoints/databases. Retries survive intermittent Neon drops.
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

async function applySchema(pool, label) {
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
      console.error(`[${label}] col-skip wl_comment.${col}:`, e.message);
    }
  }
  // Cleanup: an earlier deploy typo'd this column as "insertediat"; drop the stray column.
  await pool.query(`ALTER TABLE wl_comment DROP COLUMN IF EXISTS insertediat`).catch(() => {});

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
      console.error(`[${label}] col-skip wl_users.${col}:`, e.message);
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

async function runOnConn(config, label) {
  const MAX_ATTEMPTS = 3;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let pool;
    try {
      pool = new Pool({ ...config, connectionTimeoutMillis: 15000 });
      await pool.query('SELECT 1');
      const id = await pool.query(
        "SELECT current_user AS usr, current_database() AS db, inet_server_addr() AS addr, (SELECT setting FROM pg_settings WHERE name='search_path') AS sp"
      );
      console.log(
        `[${label}] connected user=${id.rows[0].usr} db=${id.rows[0].db} addr=${id.rows[0].addr} search_path=${id.rows[0].sp}`
      );
      await applySchema(pool, label);
      // DIAGNOSTIC: list EVERY schema containing wl_comment/wl_users and each one's columns,
      // to reveal duplicate tables across schemas (the prime suspect for
      // "column exists per information_schema, yet Waline queries miss it").
      const tables = await pool.query(
        "SELECT table_schema, table_name FROM information_schema.tables WHERE table_name IN ('wl_comment','wl_users') ORDER BY table_schema, table_name"
      );
      console.log(
        `[${label}] found tables: ${tables.rows.map((r) => r.table_schema + '.' + r.table_name).join(' | ') || '(none)'}`
      );
      for (const t of tables.rows) {
        const c = await pool.query(
          'SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2 ORDER BY ordinal_position',
          [t.table_schema, t.table_name]
        );
        console.log(
          `[${label}] ${t.table_schema}.${t.table_name} cols(${c.rows.length}): ${c.rows.map((r) => r.column_name).join(',')}`
        );
      }
      // DECISIVE TESTS:
      // (A) pg_tables = authoritative list of ALL wl_comment/wl_users tables in the
      //     whole database (every schema, regardless of information_schema visibility).
      const pgTables = await pool.query(
        "SELECT schemaname, tablename FROM pg_catalog.pg_tables WHERE tablename IN ('wl_comment','wl_users') ORDER BY schemaname, tablename"
      );
      console.log(
        `[${label}] pg_tables: ${pgTables.rows.map((r) => r.schemaname + '.' + r.tablename).join(' | ') || '(none)'}`
      );
      // (B) search_path + all schemas + where insertedat/status actually live
      const sp = await pool.query("SELECT current_setting('search_path') AS sp");
      console.log(`[${label}] search_path setting: ${sp.rows[0].sp}`);
      const schemas = await pool.query('SELECT schema_name FROM information_schema.schemata ORDER BY 1');
      console.log(`[${label}] all schemas: ${schemas.rows.map((r) => r.schema_name).join(', ')}`);
      const crossCols = await pool.query(
        "SELECT table_schema, column_name FROM information_schema.columns WHERE table_name='wl_comment' AND column_name IN ('insertedat','status') ORDER BY table_schema, column_name"
      );
      console.log(
        `[${label}] wl_comment has insertedat/status in schemas: ${crossCols.rows.map((r) => r.table_schema + '.' + r.column_name).join(', ') || '(NONE)'}`
      );
      // (C) QUALIFIED vs UNQUALIFIED select of insertedat — the crux
      try {
        await pool.query('SELECT insertedat FROM public.wl_comment LIMIT 1');
        console.log(`[${label}] QUALIFIED public.wl_comment.insertedat: OK`);
      } catch (e) {
        console.log(`[${label}] QUALIFIED public.wl_comment.insertedat FAILED: ${e.message}`);
      }
      try {
        await pool.query('SELECT insertedat FROM wl_comment LIMIT 1');
        console.log(`[${label}] UNQUALIFIED wl_comment.insertedat: OK`);
      } catch (e) {
        console.log(`[${label}] UNQUALIFIED wl_comment.insertedat FAILED: ${e.message}`);
      }
      // (D) connection identity
      const ident = await pool.query(
        'SELECT inet_server_addr() AS addr, inet_server_port() AS port, current_database() AS db, current_user() AS usr'
      );
      console.log(`[${label}] identity: ${JSON.stringify(ident.rows[0])}`);
      await pool.end();
      return;
    } catch (e) {
      console.error(`[${label}] attempt ${attempt}/${MAX_ATTEMPTS} error:`, e.message);
      if (pool) {
        try { await pool.end(); } catch (_) {}
      }
      if (attempt < MAX_ATTEMPTS) {
        await new Promise((r) => setTimeout(r, 1500 * attempt));
      }
    }
  }
}

async function ensureAllTables() {
  if (process.env.DATABASE_URL) {
    await runOnConn({ connectionString: process.env.DATABASE_URL }, 'DATABASE_URL');
  }
  if (process.env.POSTGRES_URL) {
    await runOnConn({ connectionString: process.env.POSTGRES_URL }, 'POSTGRES_URL');
  }
  const pgHost = process.env.PG_HOST || process.env.POSTGRES_HOST;
  const pgUser = process.env.PG_USER || process.env.POSTGRES_USER;
  if (pgHost && pgUser) {
    await runOnConn(
      {
        host: pgHost,
        port: parseInt(process.env.PG_PORT || process.env.POSTGRES_PORT || '5432', 10),
        user: pgUser,
        password: process.env.PG_PASSWORD || process.env.POSTGRES_PASSWORD,
        database: process.env.PG_DB || process.env.POSTGRES_DATABASE,
        // Matches Waline's own adapter (config/adapter.js), which sets
        // rejectUnauthorized:false for Neon connections — Neon's cert chain
        // needs it in the Vercel runtime. Connection is still encrypted (TLS),
        // only cert-chain verification is relaxed, same as upstream Waline.
        ssl: { rejectUnauthorized: false },
      },
      'POSTGRES_FIELDS'
    );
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