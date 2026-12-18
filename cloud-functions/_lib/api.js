import pg from 'pg';
import {
  randomBytes,
  pbkdf2 as pbkdf2Callback,
  createHmac,
  timingSafeEqual,
} from 'node:crypto';
import { promisify } from 'node:util';

const { Pool } = pg;
const pbkdf2 = promisify(pbkdf2Callback);
const SESSION_COOKIE = 'lean_session';
const SESSION_SECONDS = 7 * 24 * 60 * 60;
const PBKDF2_ITERATIONS = 310_000;
const PBKDF2_BYTES = 32;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const ALLOWED_GOALS = new Set(['leanGain', 'recomp', 'maintain', 'fatLoss', 'custom']);
const ALLOWED_EXPERIENCES = new Set(['beginner', 'intermediate', 'returning']);
let poolCache = new Map();

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function json(data, status = 200, headers = {}) {
  const body = status === 204 ? null : JSON.stringify(data);
  return new Response(body, {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...headers,
    },
  });
}
function ok(data, status = 200, headers = {}) { return json({ ok: true, data }, status, headers); }
function fail(status, code, message, headers = {}) { return json({ ok: false, error: { code, message } }, status, headers); }
function requireEnv(env, name) {
  const value = env?.[name] ?? process.env[name];
  if (typeof value !== 'string' || !value.trim()) throw new ApiError(503, 'SERVER_CONFIG', `服务端尚未配置 ${name}。`);
  return value.trim();
}
function getPool(env) {
  const connectionString = requireEnv(env, 'DATABASE_URL');
  let pool = poolCache.get(connectionString);
  if (!pool) {
    pool = new Pool({
      connectionString,
      max: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      query_timeout: 15_000,
      application_name: 'lean-muscle-tracker',
    });
    pool.on('error', (err) => console.error('[lean-tracker] idle PostgreSQL client error:', err?.message || 'unknown'));
    poolCache.set(connectionString, pool);
  }
  return pool;
}
function authSecret(env) {
  const secret = requireEnv(env, 'AUTH_SECRET');
  if (Buffer.byteLength(secret, 'utf8') < 32) throw new ApiError(503, 'SERVER_CONFIG', 'AUTH_SECRET 至少需要 32 字节随机密钥。');
  return secret;
}
function safeEqualText(a, b) {
  const aa = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return aa.length === bb.length && timingSafeEqual(aa, bb);
}
function normalizeNickname(input) {
  if (typeof input !== 'string') throw new ApiError(400, 'INVALID_NICKNAME', '请输入昵称。');
  const value = input.normalize('NFC').trim();
  if (value.length < 2 || value.length > 24 || !/^[\p{L}\p{N}_-]+$/u.test(value)) {
    throw new ApiError(400, 'INVALID_NICKNAME', '昵称须为 2–24 个字符，只能包含中文、字母、数字、下划线或短横线。');
  }
  return value;
}
function validatePassword(input) {
  if (typeof input !== 'string' || input.length < 6 || input.length > 128) {
    throw new ApiError(400, 'INVALID_PASSWORD', '密码长度须为 6–128 个字符。');
  }
  return input;
}
async function hashPassword(password, saltHex) {
  const salt = saltHex ? Buffer.from(saltHex, 'hex') : randomBytes(16);
  const digest = await pbkdf2(password, salt, PBKDF2_ITERATIONS, PBKDF2_BYTES, 'sha256');
  return { salt: salt.toString('hex'), passwordHash: digest.toString('hex') };
}
function signToken(user, secret) {
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(JSON.stringify({ sub: user.id, nickname: user.nickname, iat: now, exp: now + SESSION_SECONDS })).toString('base64url');
  const signature = createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}
function verifyToken(token, secret) {
  if (typeof token !== 'string' || token.length > 4096) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const expected = createHmac('sha256', secret).update(parts[0]).digest();
  let supplied;
  try { supplied = Buffer.from(parts[1], 'base64url'); } catch { return null; }
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    if (!payload?.sub || !Number.isInteger(payload.exp) || payload.exp <= Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch { return null; }
}
function getCookie(request, name) {
  const header = request.headers.get('cookie') || '';
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
  }
  return null;
}
function cookieHeader(token, env, clear = false) {
  const secureValue = (env?.COOKIE_SECURE ?? process.env.COOKIE_SECURE ?? 'true').toString().toLowerCase();
  const secure = secureValue !== 'false';
  return `${SESSION_COOKIE}=${clear ? '' : encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${clear ? 0 : SESSION_SECONDS}${secure ? '; Secure' : ''}`;
}
function originAllowed(request, env) {
  const origin = request.headers.get('origin');
  if (!origin) return true; // non-browser clients; cookies still use SameSite=Lax
  let expected = '';
  try { expected = new URL(request.url).origin; } catch { return false; }
  const siteOrigin = (env?.SITE_ORIGIN ?? process.env.SITE_ORIGIN ?? '').toString().trim();
  if (siteOrigin && origin !== siteOrigin) return false;
  return origin === expected;
}
async function readJson(request) {
  const contentLength = Number(request.headers.get('content-length') || 0);
  if (contentLength > MAX_BODY_BYTES) throw new ApiError(413, 'BODY_TOO_LARGE', '请求内容过大。');
  let text;
  try { text = await request.text(); } catch { throw new ApiError(400, 'INVALID_BODY', '无法读取请求内容。'); }
  if (Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) throw new ApiError(413, 'BODY_TOO_LARGE', '请求内容过大。');
  try {
    const value = JSON.parse(text || '{}');
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not-object');
    return value;
  } catch { throw new ApiError(400, 'INVALID_JSON', '请求内容必须是有效的 JSON 对象。'); }
}
function dateKey(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new ApiError(400, 'INVALID_DATE', '日期格式必须为 YYYY-MM-DD。');
  const d = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(d.getTime()) || d.toISOString().slice(0, 10) !== value) throw new ApiError(400, 'INVALID_DATE', '日期无效。');
  return value;
}
function finiteNumber(value, min, max, field, optional = true) {
  if (value === '' || value === null || value === undefined) {
    if (optional) return null;
    throw new ApiError(400, 'INVALID_FIELD', `${field} 为必填项。`);
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) throw new ApiError(400, 'INVALID_FIELD', `${field} 数值须在 ${min}–${max} 之间。`);
  return n;
}
function shortString(value, max, field, optional = true) {
  if (value === undefined || value === null || value === '') {
    if (optional) return '';
    throw new ApiError(400, 'INVALID_FIELD', `${field} 为必填项。`);
  }
  if (typeof value !== 'string' && typeof value !== 'number') throw new ApiError(400, 'INVALID_FIELD', `${field} 格式不正确。`);
  const out = String(value).trim();
  if (!out && optional) return '';
  if (out.length > max) throw new ApiError(400, 'INVALID_FIELD', `${field} 不能超过 ${max} 个字符。`);
  return out;
}
function plainObject(value) { return value && typeof value === 'object' && !Array.isArray(value); }
function cleanObjectBooleans(source, maxKeys = 400) {
  if (!plainObject(source)) return {};
  const result = {};
  for (const [key, value] of Object.entries(source).slice(0, maxKeys)) {
    if (typeof key !== 'string' || key.length > 160) continue;
    result[key] = value === true || value === 1 || value === 'true';
  }
  return result;
}
function sanitizeLog(log) {
  if (!plainObject(log)) return {};
  const out = {};
  if (log.weight !== undefined) {
    if (log.weight === 'bw' || log.weight === '自重') out.weight = 'bw';
    else if (log.weight === '' || log.weight === null) out.weight = '';
    else {
      const n = Number(log.weight);
      if (Number.isFinite(n) && n >= 0 && n <= 500) out.weight = n;
      else out.weight = shortString(log.weight, 32, '工作重量');
    }
  }
  if (log.reps !== undefined) out.reps = shortString(log.reps, 64, '次数');
  if (log.sets !== undefined) out.sets = finiteNumber(log.sets, 1, 30, '组数');
  return out;
}
function sanitizeExerciseItem(it) {
  if (!plainObject(it)) return null;
  const id = shortString(it.id, 120, '动作 ID');
  const name = shortString(it.name, 120, '动作名称');
  if (!id || !name) return null;
  const out = {
    id,
    name,
    meta: shortString(it.meta, 500, '动作备注'),
    sets: it.sets === '' || it.sets === undefined || it.sets === null ? null : finiteNumber(it.sets, 1, 30, '计划组数'),
    reps: shortString(it.reps, 64, '目标次数'),
    rest: shortString(it.rest, 64, '组间休息'),
    role: ['compound','accessory','activation'].includes(it.role) ? it.role : 'accessory',
    badge: shortString(it.badge, 40, '动作标记'),
    bodyweight: !!it.bodyweight,
    activation: !!it.activation,
    custom: !!it.custom,
    measure: ['time','count'].includes(it.measure) ? it.measure : undefined,
    loadType: it.loadType === 'bodyweight' ? 'bodyweight' : 'weighted',
    weightUnit: it.weightUnit === 'single' ? 'single' : undefined,
  };
  if (it.targetReps !== undefined && it.targetReps !== null && it.targetReps !== '') out.targetReps = finiteNumber(it.targetReps, 1, 3600, '目标次数');
  if (it.targetKey !== undefined) out.targetKey = shortString(it.targetKey, 40, '目标次数键');
  if (Array.isArray(it.weightOptions)) out.weightOptions = it.weightOptions.slice(0, 100).map(Number).filter(n => Number.isFinite(n) && n >= 0 && n <= 500);
  if (typeof it.pair === 'string') out.pair = shortString(it.pair, 200, '训练提示');
  return out;
}
function sanitizeProfile(value) {
  const p = plainObject(value) ? value : {};
  const height = p.height === '' || p.height === null || p.height === undefined ? '' : finiteNumber(p.height, 100, 230, '身高');
  if (p.goal !== undefined && p.goal !== null && p.goal !== '' && !ALLOWED_GOALS.has(p.goal)) throw new ApiError(400, 'INVALID_GOAL', '训练目标不在允许的选项中。');
  if (p.experience !== undefined && p.experience !== null && p.experience !== '' && !ALLOWED_EXPERIENCES.has(p.experience)) throw new ApiError(400, 'INVALID_EXPERIENCE', '训练经验不在允许的选项中。');
  const goal = ALLOWED_GOALS.has(p.goal) ? p.goal : 'leanGain';
  const experience = ALLOWED_EXPERIENCES.has(p.experience) ? p.experience : 'beginner';
  const customGoal = shortString(p.customGoal, 120, '自定义目标');
  return { height: height === '' ? '' : height, goal, experience, customGoal };
}
function sanitizeDaily(source) {
  if (!plainObject(source)) return {};
  const entries = Object.entries(source);
  if (entries.length > 2000) throw new ApiError(413, 'TOO_MANY_DAYS', '训练历史日期过多，请先导出备份并分批处理。');
  const daily = {};
  for (const [date, raw] of entries) {
    try { dateKey(date); } catch { continue; }
    if (!plainObject(raw)) continue;
    const day = {
      checks: cleanObjectBooleans(raw.checks),
      logs: {},
      sleep: raw.sleep === '' || raw.sleep === null || raw.sleep === undefined ? '' : finiteNumber(raw.sleep, 0, 16, '睡眠时长'),
      fatigue: Math.max(1, Math.min(5, Math.round(Number(raw.fatigue) || 2))),
      soreness: Math.max(1, Math.min(5, Math.round(Number(raw.soreness) || 1))),
      pain: !!raw.pain,
      weight: raw.weight === '' || raw.weight === null || raw.weight === undefined ? '' : finiteNumber(raw.weight, 25, 300, '体重'),
      customExercises: [],
      planSnapshot: [],
    };
    if (plainObject(raw.logs)) {
      for (const [id, log] of Object.entries(raw.logs).slice(0, 300)) {
        if (id.length > 120) continue;
        day.logs[id] = sanitizeLog(log);
      }
    }
    if (Array.isArray(raw.customExercises)) day.customExercises = raw.customExercises.slice(0, 80).map(sanitizeExerciseItem).filter(Boolean).map(it => ({ ...it, custom: true }));
    if (Array.isArray(raw.planSnapshot)) day.planSnapshot = raw.planSnapshot.slice(0, 120).map(sanitizeExerciseItem).filter(Boolean);
    if (typeof raw.updatedAt === 'string' && raw.updatedAt.length < 64) day.updatedAt = raw.updatedAt;
    daily[date] = day;
  }
  return daily;
}
function sanitizeDefaultPlans(value) {
  if (!plainObject(value)) return {};
  const result = {};
  for (const day of [1, 2, 4, 6]) {
    const raw = value[day];
    if (!plainObject(raw) || !Array.isArray(raw.items)) continue;
    const items = raw.items.slice(0, 120).map(sanitizeExerciseItem).filter(Boolean);
    if (items.length) result[day] = { items };
  }
  return result;
}
function sanitizeDefaultExercises(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 1000).map((raw, index) => {
    if (!plainObject(raw)) return null;
    const trainingDay = Number(raw.trainingDay ?? raw.day);
    if (!Number.isInteger(trainingDay) || trainingDay < 0 || trainingDay > 6) return null;
    const meta = sanitizeExerciseItem(raw.metadata || raw.item || raw);
    if (!meta) return null;
    const exerciseKey = shortString(raw.exerciseKey || raw.id || meta.id, 120, '动作键', false);
    return { trainingDay, exerciseKey, name: shortString(raw.name || meta.name, 120, '动作名称', false), sortOrder: Number.isInteger(Number(raw.sortOrder)) ? Math.max(0, Math.min(999, Number(raw.sortOrder))) : index, metadata: meta };
  }).filter(Boolean);
}
function sanitizeState(raw) {
  if (!plainObject(raw)) throw new ApiError(400, 'INVALID_STATE', '云端数据格式不正确。');
  const state = {
    version: 1,
    profile: sanitizeProfile(raw.profile),
    daily: sanitizeDaily(raw.daily),
    defaultPlans: sanitizeDefaultPlans(raw.defaultPlans),
    defaultExercises: sanitizeDefaultExercises(raw.defaultExercises),
    soundEnabled: raw.soundEnabled !== false,
  };
  const size = Buffer.byteLength(JSON.stringify(state), 'utf8');
  if (size > MAX_BODY_BYTES) throw new ApiError(413, 'STATE_TOO_LARGE', '训练历史数据过大，请导出备份后分批整理。');
  return state;
}
function blankState() {
  return { version: 1, profile: { height: '', goal: 'leanGain', experience: 'beginner', customGoal: '' }, daily: {}, defaultPlans: {}, defaultExercises: [], soundEnabled: true };
}
function hasRecordedLog(log) {
  return plainObject(log) && ((log.weight !== undefined && log.weight !== '' && log.weight !== null) || (log.reps !== undefined && log.reps !== '' && log.reps !== null));
}
function latestWeight(state) {
  for (const date of Object.keys(state.daily || {}).sort().reverse()) {
    const value = state.daily[date]?.weight;
    if (value !== '' && value !== undefined && value !== null) {
      const n = Number(value);
      if (Number.isFinite(n) && n >= 25 && n <= 300) return n;
    }
  }
  return null;
}
async function withUserTransaction(env, userId, callback) {
  const pool = getPool(env);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.user_id', $1, true)", [userId]);
    const result = await callback(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { /* ignore rollback error */ }
    throw error;
  } finally {
    client.release();
  }
}
async function updateProfileRow(client, userId, state) {
  const weight = latestWeight(state);
  await client.query(
    `INSERT INTO user_profiles(user_id,height,weight,goal,experience,custom_goal,updated_at)
     VALUES($1,$2,$3,$4,$5,$6,now())
     ON CONFLICT(user_id) DO UPDATE SET height=EXCLUDED.height, weight=COALESCE(EXCLUDED.weight,user_profiles.weight), goal=EXCLUDED.goal, experience=EXCLUDED.experience, custom_goal=EXCLUDED.custom_goal, updated_at=now()`,
    [userId, state.profile.height === '' ? null : state.profile.height, weight, state.profile.goal, state.profile.experience, state.profile.customGoal || null]
  );
}
async function syncDayRows(client, userId, date, day) {
  await client.query('DELETE FROM workout_logs WHERE user_id=$1 AND date=$2::date', [userId, date]);
  await client.query('DELETE FROM body_stats WHERE user_id=$1 AND date=$2::date', [userId, date]);
  if (!day) return;
  const weight = day.weight === '' || day.weight === null || day.weight === undefined ? null : Number(day.weight);
  if (Number.isFinite(weight) && weight >= 25 && weight <= 300) {
    await client.query('INSERT INTO body_stats(user_id,date,weight) VALUES($1,$2::date,$3) ON CONFLICT(user_id,date) DO UPDATE SET weight=EXCLUDED.weight', [userId, date, weight]);
  }
  const items = Array.isArray(day.planSnapshot) ? day.planSnapshot : [];
  const byId = new Map();
  for (const item of [...items, ...(Array.isArray(day.customExercises) ? day.customExercises : [])]) if (item?.id && item?.name) byId.set(item.id, item);
  for (const [id, item] of byId.entries()) {
    const log = day.logs?.[id] || {};
    const completed = day.checks?.[`ex:${id}`] === true;
    if (!completed && !hasRecordedLog(log)) continue;
    const rawWeight = log.weight === 'bw' ? '自重' : (log.weight === '' || log.weight === undefined || log.weight === null ? null : String(log.weight));
    const sets = Number.isInteger(Number(item.sets)) && Number(item.sets) >= 1 && Number(item.sets) <= 30 ? Number(item.sets) : null;
    const reps = log.reps === undefined || log.reps === '' ? (item.reps || null) : String(log.reps).slice(0, 64);
    const notes = String(item.meta || '').slice(0, 500);
    await client.query(
      `INSERT INTO workout_logs(user_id,date,exercise,weight,sets,reps,notes,exercise_key,completed,updated_at)
       VALUES($1,$2::date,$3,$4,$5,$6,$7,$8,$9,now())
       ON CONFLICT(user_id,date,exercise_key) DO UPDATE SET exercise=EXCLUDED.exercise,weight=EXCLUDED.weight,sets=EXCLUDED.sets,reps=EXCLUDED.reps,notes=EXCLUDED.notes,completed=EXCLUDED.completed,updated_at=now()`,
      [userId, date, item.name.slice(0, 120), rawWeight, sets, reps, notes, id.slice(0, 120), completed]
    );
  }
}
async function syncDefaultExercises(client, userId, exercises) {
  const currentResult = await client.query('SELECT training_day, exercise_key FROM default_exercises WHERE user_id=$1', [userId]);
  const desiredKeys = new Set(exercises.map(it => `${it.trainingDay}|${it.exerciseKey}`));
  for (const row of currentResult.rows) {
    const k = `${row.training_day}|${row.exercise_key}`;
    if (!desiredKeys.has(k)) await client.query('DELETE FROM default_exercises WHERE user_id=$1 AND training_day=$2 AND exercise_key=$3', [userId, row.training_day, row.exercise_key]);
  }
  for (const item of exercises) {
    await client.query(
      `INSERT INTO default_exercises(user_id,training_day,exercise_key,name,sort_order,metadata)
       VALUES($1,$2,$3,$4,$5,$6::jsonb)
       ON CONFLICT(user_id,training_day,exercise_key) DO UPDATE SET name=EXCLUDED.name,sort_order=EXCLUDED.sort_order,metadata=EXCLUDED.metadata`,
      [userId, item.trainingDay, item.exerciseKey, item.name, item.sortOrder, JSON.stringify(item.metadata)]
    );
  }
}
async function readStateTx(client, userId) {
  const result = await client.query('SELECT state_json,updated_at FROM user_app_state WHERE user_id=$1', [userId]);
  if (!result.rows.length) return { exists: false, state: null, updatedAt: null };
  let state;
  try { state = sanitizeState(result.rows[0].state_json); } catch { state = blankState(); }
  return { exists: true, state, updatedAt: result.rows[0].updated_at };
}
async function writeStateTx(client, userId, rawState) {
  const oldResult = await readStateTx(client, userId);
  const oldState = oldResult.state || blankState();
  const state = sanitizeState(rawState);
  await client.query(
    `INSERT INTO user_app_state(user_id,state_json,updated_at) VALUES($1,$2::jsonb,now())
     ON CONFLICT(user_id) DO UPDATE SET state_json=EXCLUDED.state_json,updated_at=now()`,
    [userId, JSON.stringify(state)]
  );
  await updateProfileRow(client, userId, state);
  const allDates = new Set([...Object.keys(oldState.daily || {}), ...Object.keys(state.daily || {})]);
  for (const date of allDates) {
    if (JSON.stringify(oldState.daily?.[date] ?? null) !== JSON.stringify(state.daily?.[date] ?? null)) {
      await syncDayRows(client, userId, date, state.daily?.[date] || null);
    }
  }
  if (JSON.stringify(oldState.defaultExercises || []) !== JSON.stringify(state.defaultExercises || [])) {
    await syncDefaultExercises(client, userId, state.defaultExercises || []);
  }
  return state;
}
function mergeStates(existingRaw, incomingRaw) {
  const existing = sanitizeState(existingRaw || blankState());
  const incoming = sanitizeState(incomingRaw || blankState());
  const mergedProfile = { ...incoming.profile, ...existing.profile };
  // Cloud non-empty fields win, but blank/default server fields must not block legacy profile import.
  for (const key of ['height', 'customGoal']) {
    if (mergedProfile[key] === '' || mergedProfile[key] === null || mergedProfile[key] === undefined) mergedProfile[key] = incoming.profile?.[key] ?? '';
  }
  for (const key of ['goal', 'experience']) {
    const existingValue = existing.profile?.[key];
    const defaultValue = key === 'goal' ? 'leanGain' : 'beginner';
    if (!existingValue || existingValue === defaultValue) mergedProfile[key] = incoming.profile?.[key] || existingValue || defaultValue;
  }
  const result = { ...existing, profile: mergedProfile, daily: { ...existing.daily }, defaultPlans: { ...incoming.defaultPlans, ...existing.defaultPlans }, defaultExercises: [...(existing.defaultExercises || [])], soundEnabled: existing.soundEnabled };
  for (const [date, localDay] of Object.entries(incoming.daily)) {
    const cloudDay = result.daily[date];
    if (!cloudDay) { result.daily[date] = localDay; continue; }
    result.daily[date] = {
      ...localDay,
      ...cloudDay,
      checks: { ...(localDay.checks || {}), ...(cloudDay.checks || {}) },
      logs: { ...(localDay.logs || {}), ...(cloudDay.logs || {}) },
      customExercises: Array.from(new Map([...(localDay.customExercises || []), ...(cloudDay.customExercises || [])].map(x => [x.id, x])).values()),
      planSnapshot: (Array.isArray(cloudDay.planSnapshot) && cloudDay.planSnapshot.length) ? cloudDay.planSnapshot : localDay.planSnapshot,
      // Local body metrics fill gaps; cloud value wins when both contain a valid weight.
      weight: cloudDay.weight !== '' && cloudDay.weight !== undefined ? cloudDay.weight : localDay.weight,
    };
  }
  const keyOf = x => `${x.trainingDay}|${x.exerciseKey}`;
  const defaults = new Map((incoming.defaultExercises || []).map(x => [keyOf(x), x]));
  for (const x of result.defaultExercises) defaults.set(keyOf(x), x);
  result.defaultExercises = [...defaults.values()];
  return sanitizeState(result);
}
async function updateStateWorkoutTx(client, userId, rows) {
  const current = await readStateTx(client, userId);
  const state = current.state || blankState();
  for (const row of rows) {
    const date = row.date;
    const day = state.daily[date] || { checks: {}, logs: {}, sleep: '', fatigue: 2, soreness: 1, pain: false, weight: '', customExercises: [], planSnapshot: [] };
    day.checks ||= {}; day.logs ||= {}; day.planSnapshot ||= [];
    const key = row.exerciseKey;
    let item = day.planSnapshot.find(it => it.id === key);
    if (!item) {
      item = { id: key, name: row.exercise, meta: row.notes || '', sets: row.sets, reps: row.reps || '', role: 'accessory' };
      day.planSnapshot.push(item);
    }
    day.logs[key] = { ...(day.logs[key] || {}), weight: row.weight === '自重' ? 'bw' : (row.weight ?? ''), reps: row.reps ?? '' };
    if (row.completed !== undefined) day.checks[`ex:${key}`] = !!row.completed;
    day.updatedAt = new Date().toISOString();
    state.daily[date] = day;
  }
  await writeStateTx(client, userId, state);
}
async function updateStateBodyStatsTx(client, userId, rows) {
  const current = await readStateTx(client, userId);
  const state = current.state || blankState();
  for (const row of rows) {
    const day = state.daily[row.date] || { checks: {}, logs: {}, sleep: '', fatigue: 2, soreness: 1, pain: false, weight: '', customExercises: [], planSnapshot: [] };
    day.weight = row.weight;
    day.updatedAt = new Date().toISOString();
    state.daily[row.date] = day;
  }
  await writeStateTx(client, userId, state);
}
async function updateStateExercisesTx(client, userId) {
  const current = await readStateTx(client, userId);
  const state = current.state || blankState();
  const rows = await client.query('SELECT training_day,exercise_key,name,sort_order,metadata FROM default_exercises WHERE user_id=$1 ORDER BY training_day,sort_order,name', [userId]);
  state.defaultExercises = rows.rows.map(r => ({ trainingDay: r.training_day, exerciseKey: r.exercise_key, name: r.name, sortOrder: r.sort_order, metadata: r.metadata || { id: r.exercise_key, name: r.name } }));
  const byDay = {};
  for (const r of rows.rows) {
    (byDay[r.training_day] ||= []).push(r.metadata && r.metadata.id ? r.metadata : { id: r.exercise_key, name: r.name, role: 'accessory', sets: 2, reps: '8–12 次' });
  }
  for (const day of [1, 2, 4, 6]) {
    if (byDay[day]?.length) state.defaultPlans[day] = { items: byDay[day] };
  }
  await writeStateTx(client, userId, state);
}
async function getSessionUser(request, env) {
  const token = getCookie(request, SESSION_COOKIE);
  if (!token) return null;
  let secret;
  try { secret = authSecret(env); } catch { return null; }
  let decodedToken;
  try { decodedToken = decodeURIComponent(token); } catch { return null; }
  const payload = verifyToken(decodedToken, secret);
  if (!payload) return null;
  const pool = getPool(env);
  const result = await pool.query('SELECT id,nickname,created_at FROM users WHERE id=$1', [payload.sub]);
  if (!result.rows.length) return null;
  return { id: result.rows[0].id, nickname: result.rows[0].nickname, createdAt: result.rows[0].created_at, exp: payload.exp };
}
async function requireUser(request, env) {
  const user = await getSessionUser(request, env);
  if (!user) throw new ApiError(401, 'UNAUTHENTICATED', '请先登录再保存或打卡。');
  return user;
}
async function rateLimit(pool, env, action, context, identifier = '') {
  const secret = authSecret(env);
  // EdgeOne Cloud Functions provides context.clientIp; do not trust arbitrary X-Forwarded-For input.
  const ip = context.clientIp || context.request.headers.get('cf-connecting-ip') || context.request.headers.get('x-real-ip') || 'unknown';
  // Apply both per-IP and per-nickname limits so attackers cannot evade the IP bucket by varying nicknames,
  // or evade the account bucket by rotating source IPs. Only keyed HMAC digests are stored in the DB.
  const digests = [createHmac('sha256', secret).update(`${action}|ip|${ip}`).digest('hex')];
  if (identifier) digests.push(createHmac('sha256', secret).update(`${action}|nickname|${String(identifier).normalize('NFC').toLowerCase()}`).digest('hex'));
  for (const bucket of digests) {
    const result = await pool.query("SELECT count(*)::int AS n FROM auth_attempts WHERE bucket_hash=$1 AND attempted_at > now() - interval '15 minutes'", [bucket]);
    if (result.rows[0].n >= 20) throw new ApiError(429, 'RATE_LIMITED', '尝试次数过多，请 15 分钟后再试。');
  }
  for (const bucket of digests) await pool.query('INSERT INTO auth_attempts(bucket_hash) VALUES($1)', [bucket]);
  // Keep the private rate-limit table bounded without needing a scheduled job.
  if (Math.random() < 0.03) await pool.query("DELETE FROM auth_attempts WHERE attempted_at < now() - interval '2 days'").catch(() => {});
}
async function handleRegister(context, body, env) {
  // Validate all required auth configuration before inserting a user. Otherwise a missing
  // AUTH_SECRET could insert the nickname but fail before issuing the session cookie.
  const secret = authSecret(env);
  const pool = getPool(env);
  const nickname = normalizeNickname(body.nickname);
  await rateLimit(pool, env, 'register', context, nickname);
  const password = validatePassword(body.password);
  if (typeof body.confirmPassword !== 'string' || body.confirmPassword !== password) {
    throw new ApiError(400, 'PASSWORD_MISMATCH', '两次输入的密码不一致，请重新确认。');
  }
  const { salt, passwordHash } = await hashPassword(password);
  const client = await pool.connect();
  let user;
  try {
    await client.query('BEGIN');
    const insert = await client.query('INSERT INTO users(nickname,password_hash,salt) VALUES($1,$2,$3) RETURNING id,nickname,created_at', [nickname, passwordHash, salt]);
    user = insert.rows[0];
    await client.query("SELECT set_config('app.user_id', $1, true)", [user.id]);
    await client.query("INSERT INTO user_profiles(user_id,goal,experience) VALUES($1,'leanGain','beginner') ON CONFLICT(user_id) DO NOTHING", [user.id]);
    await client.query('COMMIT');
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    if (error?.code === '23505') throw new ApiError(409, 'NICKNAME_TAKEN', '这个昵称已经被注册，请换一个昵称。');
    throw error;
  } finally { client.release(); }
  const token = signToken(user, secret);
  return ok({ user: { id: user.id, nickname: user.nickname, createdAt: user.created_at }, sessionExpiresIn: SESSION_SECONDS }, 201, { 'set-cookie': cookieHeader(token, env) });
}
async function handleLogin(context, body, env) {
  const secret = authSecret(env);
  const pool = getPool(env);
  const nickname = normalizeNickname(body.nickname);
  await rateLimit(pool, env, 'login', context, nickname);
  const password = validatePassword(body.password);
  const result = await pool.query('SELECT id,nickname,password_hash,salt,created_at FROM users WHERE lower(nickname)=lower($1) LIMIT 1', [nickname]);
  const row = result.rows[0];
  if (!row) {
    const fakeSalt = Buffer.alloc(16, 7).toString('hex');
    await hashPassword(password, fakeSalt);
    throw new ApiError(401, 'LOGIN_FAILED', '昵称或密码不正确。');
  }
  const calculated = await hashPassword(password, row.salt);
  if (!safeEqualText(calculated.passwordHash, row.password_hash)) throw new ApiError(401, 'LOGIN_FAILED', '昵称或密码不正确。');
  const user = { id: row.id, nickname: row.nickname, created_at: row.created_at };
  const token = signToken(user, secret);
  return ok({ user: { id: user.id, nickname: user.nickname, createdAt: user.created_at }, sessionExpiresIn: SESSION_SECONDS }, 200, { 'set-cookie': cookieHeader(token, env) });
}
function profilePublic(row) {
  if (!row) return { height: '', weight: '', goal: 'leanGain', experience: 'beginner', customGoal: '' };
  return { height: row.height === null ? '' : Number(row.height), weight: row.weight === null ? '' : Number(row.weight), goal: row.goal, experience: row.experience, customGoal: row.custom_goal || '', updatedAt: row.updated_at };
}
async function handleMe(request, env) {
  const user = await requireUser(request, env);
  const data = await withUserTransaction(env, user.id, async client => {
    const p = await client.query('SELECT height,weight,goal,experience,custom_goal,updated_at FROM user_profiles WHERE user_id=$1', [user.id]);
    const s = await readStateTx(client, user.id);
    return { profile: profilePublic(p.rows[0]), hasState: s.exists };
  });
  return ok({ user: { id: user.id, nickname: user.nickname }, profile: data.profile, hasState: data.hasState, sessionExpiresAt: new Date(user.exp * 1000).toISOString() });
}
async function handleProfile(request, env, method) {
  const user = await requireUser(request, env);
  if (method === 'GET') {
    const profile = await withUserTransaction(env, user.id, async client => {
      const result = await client.query('SELECT height,weight,goal,experience,custom_goal,updated_at FROM user_profiles WHERE user_id=$1', [user.id]);
      return profilePublic(result.rows[0]);
    });
    return ok({ profile });
  }
  const body = await readJson(request);
  const p = sanitizeProfile(body);
  const weight = body.weight === '' || body.weight === null || body.weight === undefined ? null : finiteNumber(body.weight, 25, 300, '体重');
  const updated = await withUserTransaction(env, user.id, async client => {
    const existing = await readStateTx(client, user.id);
    const state = existing.state || blankState();
    state.profile = p;
    if (body.date && weight !== null) {
      const date = dateKey(body.date);
      const day = state.daily[date] || { checks: {}, logs: {}, sleep: '', fatigue: 2, soreness: 1, pain: false, weight: '', customExercises: [], planSnapshot: [] };
      day.weight = weight; state.daily[date] = day;
    }
    await writeStateTx(client, user.id, state);
    const result = await client.query('SELECT height,weight,goal,experience,custom_goal,updated_at FROM user_profiles WHERE user_id=$1', [user.id]);
    return profilePublic(result.rows[0]);
  });
  return ok({ profile: updated });
}
function validateWorkout(raw) {
  if (!plainObject(raw)) throw new ApiError(400, 'INVALID_WORKOUT', '每条训练记录必须是对象。');
  const date = dateKey(raw.date);
  const exercise = shortString(raw.exercise, 120, '动作名称', false);
  const exerciseKey = shortString(raw.exerciseKey || raw.exercise_key || exercise, 120, '动作键', false);
  let weight = raw.weight;
  if (weight === '' || weight === undefined || weight === null) weight = null;
  else weight = shortString(weight, 32, '工作重量');
  const sets = raw.sets === '' || raw.sets === undefined || raw.sets === null ? null : finiteNumber(raw.sets, 1, 30, '组数');
  if (sets !== null && !Number.isInteger(sets)) throw new ApiError(400, 'INVALID_WORKOUT', '组数必须为整数。');
  const reps = raw.reps === '' || raw.reps === undefined || raw.reps === null ? null : shortString(raw.reps, 64, '完成次数');
  const notes = shortString(raw.notes, 500, '备注');
  const result = { date, exercise, exerciseKey, weight, sets, reps, notes };
  if (raw.completed !== undefined) {
    if (typeof raw.completed !== 'boolean') throw new ApiError(400, 'INVALID_WORKOUT', 'completed 必须是布尔值。');
    result.completed = raw.completed;
  }
  return result;
}
async function handleWorkouts(request, context, env, method, url) {
  const user = await requireUser(request, env);
  if (method === 'GET') {
    const from = url.searchParams.get('from');
    const to = url.searchParams.get('to');
    const limitRaw = Number(url.searchParams.get('limit') || 500);
    const limit = Number.isInteger(limitRaw) ? Math.max(1, Math.min(2000, limitRaw)) : 500;
    const rows = await withUserTransaction(env, user.id, async client => {
      const conditions = ['user_id=$1']; const params = [user.id];
      if (from) { params.push(dateKey(from)); conditions.push(`date >= $${params.length}::date`); }
      if (to) { params.push(dateKey(to)); conditions.push(`date <= $${params.length}::date`); }
      params.push(limit);
      const q = await client.query(`SELECT id,date::text,exercise,weight,sets,reps,notes,exercise_key AS "exerciseKey",completed,created_at,updated_at FROM workout_logs WHERE ${conditions.join(' AND ')} ORDER BY date DESC,created_at DESC LIMIT $${params.length}`, params);
      return q.rows;
    });
    return ok({ items: rows });
  }
  if (method === 'POST') {
    const body = await readJson(request);
    const rawItems = Array.isArray(body.items) ? body.items : [body];
    if (rawItems.length > 200) throw new ApiError(413, 'TOO_MANY_ITEMS', '单次最多保存 200 条训练记录。');
    const items = rawItems.map(validateWorkout);
    const saved = await withUserTransaction(env, user.id, async client => {
      const rows = [];
      for (const item of items) {
        const r = await client.query(
          `INSERT INTO workout_logs(user_id,date,exercise,weight,sets,reps,notes,exercise_key,completed,updated_at)
           VALUES($1,$2::date,$3,$4,$5,$6,$7,$8,COALESCE($9,false),now())
           ON CONFLICT(user_id,date,exercise_key) DO UPDATE SET exercise=EXCLUDED.exercise,weight=EXCLUDED.weight,sets=EXCLUDED.sets,reps=EXCLUDED.reps,notes=EXCLUDED.notes,completed=CASE WHEN $9::boolean IS NULL THEN workout_logs.completed ELSE EXCLUDED.completed END,updated_at=now()
           RETURNING id,date::text,exercise,weight,sets,reps,notes,exercise_key AS "exerciseKey",completed,created_at,updated_at`,
          [user.id, item.date, item.exercise, item.weight, item.sets, item.reps, item.notes, item.exerciseKey, item.completed ?? null]
        );
        rows.push(r.rows[0]);
      }
      await updateStateWorkoutTx(client, user.id, items);
      return rows;
    });
    return ok({ items: saved }, 201);
  }
  if (method === 'DELETE') {
    const body = await readJson(request);
    const deleted = await withUserTransaction(env, user.id, async client => {
      let result;
      if (body.id) result = await client.query('DELETE FROM workout_logs WHERE id=$1 AND user_id=$2 RETURNING date::text,exercise_key', [String(body.id), user.id]);
      else if (body.date && (body.exerciseKey || body.exercise_key)) result = await client.query('DELETE FROM workout_logs WHERE date=$1::date AND exercise_key=$2 AND user_id=$3 RETURNING date::text,exercise_key', [dateKey(body.date), shortString(body.exerciseKey || body.exercise_key,120,'动作键',false), user.id]);
      else throw new ApiError(400, 'DELETE_TARGET_REQUIRED', '删除训练记录需要 id，或 date + exerciseKey。');
      if (result.rowCount) {
        const current = await readStateTx(client, user.id); const state = current.state || blankState();
        for (const row of result.rows) {
          const day = state.daily[row.date]; if (!day) continue;
          delete day.logs?.[row.exercise_key]; delete day.checks?.[`ex:${row.exercise_key}`];
        }
        await writeStateTx(client, user.id, state);
      }
      return result.rowCount;
    });
    return ok({ deleted });
  }
  throw new ApiError(405, 'METHOD_NOT_ALLOWED', '此接口不支持该请求方法。');
}
function validateBodyStat(raw) {
  if (!plainObject(raw)) throw new ApiError(400, 'INVALID_BODY_STAT', '体重记录格式不正确。');
  return { date: dateKey(raw.date), weight: finiteNumber(raw.weight, 25, 300, '体重', false) };
}
async function handleBodyStats(request, env, method, url) {
  const user = await requireUser(request, env);
  if (method === 'GET') {
    const from = url.searchParams.get('from'), to = url.searchParams.get('to');
    const rows = await withUserTransaction(env, user.id, async client => {
      const where = ['user_id=$1']; const args = [user.id];
      if (from) { args.push(dateKey(from)); where.push(`date >= $${args.length}::date`); }
      if (to) { args.push(dateKey(to)); where.push(`date <= $${args.length}::date`); }
      return (await client.query(`SELECT id,date::text,weight,created_at FROM body_stats WHERE ${where.join(' AND ')} ORDER BY date DESC`, args)).rows;
    });
    return ok({ items: rows });
  }
  if (method === 'POST') {
    const body = await readJson(request);
    const rawItems = Array.isArray(body.items) ? body.items : [body];
    if (rawItems.length > 500) throw new ApiError(413, 'TOO_MANY_ITEMS', '单次最多保存 500 条体重记录。');
    const items = rawItems.map(validateBodyStat);
    const rows = await withUserTransaction(env, user.id, async client => {
      const out=[];
      for (const item of items) {
        const r=await client.query(`INSERT INTO body_stats(user_id,date,weight) VALUES($1,$2::date,$3) ON CONFLICT(user_id,date) DO UPDATE SET weight=EXCLUDED.weight RETURNING id,date::text,weight,created_at`,[user.id,item.date,item.weight]); out.push(r.rows[0]);
      }
      await updateStateBodyStatsTx(client,user.id,items);
      return out;
    });
    return ok({ items: rows }, 201);
  }
  if (method === 'DELETE') {
    const body = await readJson(request);
    const deleted = await withUserTransaction(env, user.id, async client => {
      let result;
      if (body.id) result=await client.query('DELETE FROM body_stats WHERE id=$1 AND user_id=$2 RETURNING date::text',[String(body.id),user.id]);
      else if (body.date) result=await client.query('DELETE FROM body_stats WHERE date=$1::date AND user_id=$2 RETURNING date::text',[dateKey(body.date),user.id]);
      else throw new ApiError(400,'DELETE_TARGET_REQUIRED','删除体重记录需要 id 或 date。');
      if (result.rowCount) {
        const current=await readStateTx(client,user.id);const state=current.state||blankState();
        for(const row of result.rows) if(state.daily[row.date]) state.daily[row.date].weight='';
        await writeStateTx(client,user.id,state);
      }
      return result.rowCount;
    });
    return ok({ deleted });
  }
  throw new ApiError(405, 'METHOD_NOT_ALLOWED', '此接口不支持该请求方法。');
}
function validateDefaultExercise(raw) {
  if (!plainObject(raw)) throw new ApiError(400,'INVALID_EXERCISE','默认动作格式不正确。');
  const day = Number(raw.trainingDay ?? raw.day);
  if (!Number.isInteger(day) || day < 0 || day > 6) throw new ApiError(400,'INVALID_EXERCISE','trainingDay 须为 0–6。');
  const name = shortString(raw.name,120,'动作名称',false);
  const exerciseKey = shortString(raw.exerciseKey || raw.exercise_key || raw.id || name,120,'动作键',false);
  const sortOrder = raw.sortOrder === undefined ? 0 : Number(raw.sortOrder);
  if (!Number.isInteger(sortOrder) || sortOrder < 0 || sortOrder > 999) throw new ApiError(400,'INVALID_EXERCISE','动作顺序须为 0–999 的整数。');
  const metadata = sanitizeExerciseItem(raw.metadata || raw.item || { id: exerciseKey, name });
  return { trainingDay: day, name, exerciseKey, sortOrder, metadata: metadata || { id: exerciseKey, name } };
}
async function handleExercises(request, env, method) {
  const user=await requireUser(request,env);
  if(method==='GET'){
    const rows=await withUserTransaction(env,user.id,async client=>{
      const r=await client.query('SELECT id,training_day AS "trainingDay",exercise_key AS "exerciseKey",name,sort_order AS "sortOrder",metadata,created_at FROM default_exercises WHERE user_id=$1 ORDER BY training_day,sort_order,name',[user.id]);return r.rows;
    });return ok({items:rows});
  }
  if(method==='POST'){
    const body=await readJson(request);const raw=Array.isArray(body.items)?body.items:[body];if(raw.length>500)throw new ApiError(413,'TOO_MANY_ITEMS','单次最多保存 500 个默认动作。');const items=raw.map(validateDefaultExercise);
    const rows=await withUserTransaction(env,user.id,async client=>{
      const out=[];for(const item of items){const r=await client.query(`INSERT INTO default_exercises(user_id,training_day,exercise_key,name,sort_order,metadata) VALUES($1,$2,$3,$4,$5,$6::jsonb) ON CONFLICT(user_id,training_day,exercise_key) DO UPDATE SET name=EXCLUDED.name,sort_order=EXCLUDED.sort_order,metadata=EXCLUDED.metadata RETURNING id,training_day AS "trainingDay",exercise_key AS "exerciseKey",name,sort_order AS "sortOrder",metadata,created_at`,[user.id,item.trainingDay,item.exerciseKey,item.name,item.sortOrder,JSON.stringify(item.metadata)]);out.push(r.rows[0]);}
      await updateStateExercisesTx(client,user.id);return out;
    });return ok({items:rows},201);
  }
  if(method==='DELETE'){
    const body=await readJson(request);
    const deleted=await withUserTransaction(env,user.id,async client=>{
      let result;if(body.id)result=await client.query('DELETE FROM default_exercises WHERE id=$1 AND user_id=$2 RETURNING id',[String(body.id),user.id]);else if(body.trainingDay!==undefined&&(body.exerciseKey||body.exercise_key))result=await client.query('DELETE FROM default_exercises WHERE user_id=$1 AND training_day=$2 AND exercise_key=$3 RETURNING id',[user.id,Number(body.trainingDay),shortString(body.exerciseKey||body.exercise_key,120,'动作键',false)]);else throw new ApiError(400,'DELETE_TARGET_REQUIRED','删除默认动作需要 id，或 trainingDay + exerciseKey。');
      if(result.rowCount)await updateStateExercisesTx(client,user.id);return result.rowCount;
    });return ok({deleted});
  }
  throw new ApiError(405,'METHOD_NOT_ALLOWED','此接口不支持该请求方法。');
}
async function handleState(request, env, method, action) {
  const user = await requireUser(request, env);
  if (method === 'GET') {
    const result = await withUserTransaction(env, user.id, client => readStateTx(client, user.id));
    return ok(result);
  }
  const body = await readJson(request);
  if (method === 'PUT' && action === 'state') {
    const state = sanitizeState(body.state || body);
    const saved = await withUserTransaction(env, user.id, async client => writeStateTx(client, user.id, state));
    return ok({ saved: true, updatedAt: new Date().toISOString(), state: saved });
  }
  if (method === 'POST' && action === 'import') {
    const incoming = sanitizeState(body.state || {});
    const merged = await withUserTransaction(env, user.id, async client => {
      const existing = await readStateTx(client, user.id);
      const result = mergeStates(existing.state || blankState(), incoming);
      return writeStateTx(client, user.id, result);
    });
    return ok({ imported: true, state: merged, updatedAt: new Date().toISOString() });
  }
  throw new ApiError(405, 'METHOD_NOT_ALLOWED', '此接口不支持该请求方法。');
}

export async function handleApi(context) {
  const request = context.request;
  const env = context.env || process.env;
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method.toUpperCase();
  try {
    if (!path.startsWith('/api/')) return fail(404, 'NOT_FOUND', '接口不存在。');
    if (['POST','PUT','DELETE','PATCH'].includes(method) && !originAllowed(request, env)) throw new ApiError(403, 'BAD_ORIGIN', '请求来源不匹配，请刷新网页后重试。');

    if (path === '/api/register' && method === 'POST') return await handleRegister(context, await readJson(request), env);
    if (path === '/api/login' && method === 'POST') return await handleLogin(context, await readJson(request), env);
    if (path === '/api/logout' && method === 'POST') return ok({ loggedOut: true }, 200, { 'set-cookie': cookieHeader('', env, true) });
    if (path === '/api/me' && method === 'GET') return await handleMe(request, env);
    if (path === '/api/profile' && ['GET','PUT'].includes(method)) return await handleProfile(request, env, method);
    if (path === '/api/workouts' && ['GET','POST','DELETE'].includes(method)) return await handleWorkouts(request, context, env, method, url);
    if (path === '/api/body-stats' && ['GET','POST','DELETE'].includes(method)) return await handleBodyStats(request, env, method, url);
    if (path === '/api/exercises' && ['GET','POST','DELETE'].includes(method)) return await handleExercises(request, env, method);
    if (path === '/api/state' && ['GET','PUT'].includes(method)) return await handleState(request, env, method, 'state');
    if (path === '/api/state/import' && method === 'POST') return await handleState(request, env, method, 'import');
    return fail(405, 'METHOD_NOT_ALLOWED', '接口不存在或不支持该请求方法。');
  } catch (error) {
    if (error instanceof ApiError) return fail(error.status, error.code, error.message);
    if (error?.code === '23505') return fail(409, 'CONFLICT', '数据已存在，请刷新后重试。');
    console.error('[lean-tracker API]', { path, method, code: error?.code, message: error?.message });
    if (error?.code === 'ECONNREFUSED' || error?.code === 'ETIMEDOUT' || error?.code === 'ENOTFOUND' || error?.code === 'ECONNRESET') {
      return fail(503, 'DATABASE_UNAVAILABLE', '暂时无法连接数据库。数据仍保留在本地，请稍后重试。');
    }
    return fail(500, 'INTERNAL_ERROR', '服务器处理失败。请稍后重试；如持续发生，请查看 EdgeOne Cloud Function 日志。');
  }
}
