import { createServer } from 'node:http';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomBytes, randomInt } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.API_PORT || process.env.PORT || 8787);
const HOST = process.env.API_HOST || '0.0.0.0';
const DATA_DIR = resolve(process.env.DRIFT_DATA_DIR || join(__dirname, '..', 'server-data'));
const DB_PATH = join(DATA_DIR, 'db.json');
const CORS_ORIGIN = process.env.CORS_ORIGIN || '*';
const RETURN_DEV_CODE = process.env.RETURN_DEV_CODE !== '0';
const BODY_LIMIT_BYTES = Number(process.env.BODY_LIMIT_BYTES || 2_000_000);
const CODE_TTL_MS = 10 * 60 * 1000;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const WINDOW_5H_MS = 5 * 60 * 60 * 1000;
const WINDOW_7D_MS = 7 * 24 * 60 * 60 * 1000;
const TOKEN_LIMIT_5H = 50_000;
const TOKEN_LIMIT_7D = 450_000;

const QQ_MAIL_REGEX = /^[a-zA-Z0-9._-]+@qq\.com$/i;

function createEmptyDb() {
  const now = new Date().toISOString();
  return {
    schema: 'drift-bottle-backend-v1',
    createdAt: now,
    updatedAt: now,
    usersByEmail: {},
    usersById: {},
    verificationCodes: {},
    sessions: {},
    quotas: {},
    demoStates: {},
    islandStates: {},
  };
}

async function readDb() {
  await mkdir(DATA_DIR, { recursive: true });
  if (!existsSync(DB_PATH)) return createEmptyDb();
  try {
    const raw = await readFile(DB_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    return { ...createEmptyDb(), ...parsed };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to read ${DB_PATH}: ${message}`);
  }
}

async function writeDb(db) {
  db.updatedAt = new Date().toISOString();
  await mkdir(DATA_DIR, { recursive: true });
  const tmpPath = `${DB_PATH}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmpPath, JSON.stringify(db, null, 2), 'utf8');
  await rename(tmpPath, DB_PATH);
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function assertQQEmail(email) {
  if (!QQ_MAIL_REGEX.test(email)) {
    const error = new Error('请输入有效的 QQ 邮箱');
    error.status = 400;
    throw error;
  }
}

function createUid() {
  return `u_${randomBytes(6).toString('hex')}${Date.now().toString(36)}`;
}

function createToken() {
  return randomBytes(32).toString('base64url');
}

function createCode() {
  return String(randomInt(100000, 1000000));
}

function publicUser(user) {
  return {
    uid: user.uid,
    email: user.email,
    registeredAt: user.registeredAt,
    lastLoginAt: user.lastLoginAt,
    isAdmin: !!user.isAdmin,
  };
}

function getBearerToken(req) {
  const value = req.headers.authorization || '';
  const match = /^Bearer\s+(.+)$/i.exec(value);
  return match?.[1] || null;
}

function rollQuota(state, now) {
  const next = {
    window5hStartedAt: Number(state?.window5hStartedAt) || 0,
    window5hUsed: Number(state?.window5hUsed) || 0,
    window7dStartedAt: Number(state?.window7dStartedAt) || 0,
    window7dUsed: Number(state?.window7dUsed) || 0,
  };
  if (next.window5hStartedAt > 0 && now - next.window5hStartedAt >= WINDOW_5H_MS) {
    next.window5hStartedAt = 0;
    next.window5hUsed = 0;
  }
  if (next.window7dStartedAt > 0 && now - next.window7dStartedAt >= WINDOW_7D_MS) {
    next.window7dStartedAt = 0;
    next.window7dUsed = 0;
  }
  return next;
}

function quotaSnapshot(state, now) {
  const start5h = state.window5hStartedAt > 0 ? state.window5hStartedAt : now;
  const start7d = state.window7dStartedAt > 0 ? state.window7dStartedAt : now;
  return {
    tokens5hUsed: state.window5hUsed,
    tokens5hLimit: TOKEN_LIMIT_5H,
    tokens5hWindowEndsAt: start5h + WINDOW_5H_MS,
    tokens7dUsed: state.window7dUsed,
    tokens7dLimit: TOKEN_LIMIT_7D,
    tokens7dWindowEndsAt: start7d + WINDOW_7D_MS,
  };
}

async function parseJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > BODY_LIMIT_BYTES) {
      const error = new Error('请求体太大');
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  const raw = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(raw);
  } catch {
    const error = new Error('请求体必须是 JSON');
    error.status = 400;
    throw error;
  }
}

function sendJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': CORS_ORIGIN,
    'access-control-allow-methods': 'GET,POST,PUT,DELETE,OPTIONS',
    'access-control-allow-headers': 'content-type,authorization',
    'access-control-max-age': '86400',
  });
  res.end(JSON.stringify(body));
}

function sendError(res, error) {
  const status = Number(error?.status) || 500;
  const message = status >= 500 ? '服务器内部错误' : error.message;
  if (status >= 500) console.error(error);
  sendJson(res, status, { ok: false, error: message });
}

async function requireSession(req, db) {
  const token = getBearerToken(req);
  if (!token || !db.sessions[token]) {
    const error = new Error('未登录或登录已过期');
    error.status = 401;
    throw error;
  }
  const session = db.sessions[token];
  if (session.expiresAt <= Date.now()) {
    delete db.sessions[token];
    await writeDb(db);
    const error = new Error('登录已过期');
    error.status = 401;
    throw error;
  }
  const user = db.usersById[session.uid];
  if (!user) {
    const error = new Error('用户不存在');
    error.status = 401;
    throw error;
  }
  return { token, session, user };
}

async function route(req, res) {
  if (req.method === 'OPTIONS') return sendJson(res, 204, {});

  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const path = url.pathname;
  const db = await readDb();

  if (req.method === 'GET' && path === '/api/health') {
    return sendJson(res, 200, {
      ok: true,
      service: 'drift-bottle-api',
      schema: db.schema,
      now: new Date().toISOString(),
    });
  }

  if (req.method === 'GET' && path === '/api') {
    return sendJson(res, 200, {
      ok: true,
      routes: [
        'GET /api/health',
        'POST /api/auth/send-code',
        'POST /api/auth/verify-code',
        'POST /api/auth/logout',
        'GET /api/session',
        'GET /api/quota',
        'POST /api/quota/spend',
        'GET /api/demo-state',
        'PUT /api/demo-state',
        'GET /api/island-state',
        'PUT /api/island-state',
      ],
    });
  }

  if (req.method === 'POST' && path === '/api/auth/send-code') {
    const body = await parseJsonBody(req);
    const email = normalizeEmail(body.email);
    assertQQEmail(email);
    const code = createCode();
    db.verificationCodes[email] = {
      code,
      email,
      expiresAt: Date.now() + CODE_TTL_MS,
      issuedAt: Date.now(),
    };
    await writeDb(db);
    return sendJson(res, 200, {
      ok: true,
      expiresAt: db.verificationCodes[email].expiresAt,
      devCode: RETURN_DEV_CODE ? code : undefined,
    });
  }

  if (req.method === 'POST' && path === '/api/auth/verify-code') {
    const body = await parseJsonBody(req);
    const email = normalizeEmail(body.email);
    const code = String(body.code || '').trim();
    assertQQEmail(email);
    const pending = db.verificationCodes[email];
    if (!pending) {
      const error = new Error('请先获取验证码');
      error.status = 400;
      throw error;
    }
    if (pending.expiresAt < Date.now()) {
      delete db.verificationCodes[email];
      await writeDb(db);
      const error = new Error('验证码已过期，请重新获取');
      error.status = 400;
      throw error;
    }
    if (pending.code !== code) {
      const error = new Error('验证码错误');
      error.status = 400;
      throw error;
    }

    const now = Date.now();
    const existingUid = db.usersByEmail[email];
    const uid = existingUid || createUid();
    const user = {
      uid,
      email,
      registeredAt: db.usersById[uid]?.registeredAt || now,
      lastLoginAt: now,
      isAdmin: email === 'admin@qq.com',
    };
    db.usersByEmail[email] = uid;
    db.usersById[uid] = user;
    delete db.verificationCodes[email];

    const token = createToken();
    db.sessions[token] = { uid, createdAt: now, expiresAt: now + SESSION_TTL_MS };
    await writeDb(db);

    return sendJson(res, 200, {
      ok: true,
      token,
      user: publicUser(user),
      expiresAt: db.sessions[token].expiresAt,
    });
  }

  if (req.method === 'POST' && path === '/api/auth/logout') {
    const token = getBearerToken(req);
    if (token && db.sessions[token]) {
      delete db.sessions[token];
      await writeDb(db);
    }
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === 'GET' && path === '/api/session') {
    const { user, session } = await requireSession(req, db);
    return sendJson(res, 200, { ok: true, user: publicUser(user), expiresAt: session.expiresAt });
  }

  if (req.method === 'GET' && path === '/api/quota') {
    const { user } = await requireSession(req, db);
    const now = Date.now();
    const state = rollQuota(db.quotas[user.uid], now);
    db.quotas[user.uid] = state;
    await writeDb(db);
    return sendJson(res, 200, { ok: true, quota: quotaSnapshot(state, now) });
  }

  if (req.method === 'POST' && path === '/api/quota/spend') {
    const { user } = await requireSession(req, db);
    const body = await parseJsonBody(req);
    const amount = Math.max(0, Math.floor(Number(body.amount) || 0));
    if (amount <= 0) {
      const error = new Error('amount 必须大于 0');
      error.status = 400;
      throw error;
    }
    const now = Date.now();
    let state = rollQuota(db.quotas[user.uid], now);
    if (!user.isAdmin) {
      const snap = quotaSnapshot(state, now);
      if (state.window5hUsed + amount > TOKEN_LIMIT_5H) {
        return sendJson(res, 429, { ok: false, error: '5h 配额不足', scope: '5h', resetAt: snap.tokens5hWindowEndsAt });
      }
      if (state.window7dUsed + amount > TOKEN_LIMIT_7D) {
        return sendJson(res, 429, { ok: false, error: '7d 配额不足', scope: '7d', resetAt: snap.tokens7dWindowEndsAt });
      }
      if (state.window5hStartedAt === 0) state.window5hStartedAt = now;
      if (state.window7dStartedAt === 0) state.window7dStartedAt = now;
      state.window5hUsed += amount;
      state.window7dUsed += amount;
      db.quotas[user.uid] = state;
      await writeDb(db);
    }
    return sendJson(res, 200, { ok: true, quota: quotaSnapshot(state, now) });
  }

  if (req.method === 'GET' && path === '/api/demo-state') {
    const { user } = await requireSession(req, db);
    return sendJson(res, 200, { ok: true, state: db.demoStates[user.uid] || {} });
  }

  if (req.method === 'PUT' && path === '/api/demo-state') {
    const { user } = await requireSession(req, db);
    const body = await parseJsonBody(req);
    if (!body || typeof body.state !== 'object' || Array.isArray(body.state)) {
      const error = new Error('state 必须是对象');
      error.status = 400;
      throw error;
    }
    db.demoStates[user.uid] = body.state;
    await writeDb(db);
    return sendJson(res, 200, { ok: true, state: db.demoStates[user.uid] });
  }

  if (req.method === 'GET' && path === '/api/island-state') {
    const { user } = await requireSession(req, db);
    return sendJson(res, 200, { ok: true, state: db.islandStates[user.uid] || { joinedIds: [], posts: [] } });
  }

  if (req.method === 'PUT' && path === '/api/island-state') {
    const { user } = await requireSession(req, db);
    const body = await parseJsonBody(req);
    if (!body || typeof body.state !== 'object' || Array.isArray(body.state)) {
      const error = new Error('state 必须是对象');
      error.status = 400;
      throw error;
    }
    db.islandStates[user.uid] = {
      joinedIds: Array.isArray(body.state.joinedIds) ? body.state.joinedIds : [],
      posts: Array.isArray(body.state.posts) ? body.state.posts : [],
    };
    await writeDb(db);
    return sendJson(res, 200, { ok: true, state: db.islandStates[user.uid] });
  }

  return sendJson(res, 404, { ok: false, error: '接口不存在' });
}

const server = createServer((req, res) => {
  route(req, res).catch(error => sendError(res, error));
});

server.listen(PORT, HOST, () => {
  console.log(`[api] drift-bottle-api listening on http://${HOST}:${PORT}`);
  console.log(`[api] data: ${DB_PATH}`);
});
