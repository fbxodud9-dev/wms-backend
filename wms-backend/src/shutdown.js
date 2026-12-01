// 업무시간 외 접속 차단(셧다운) + 야간 사용 번호(4자리) (2026-12-01)
// - 운영시간(기본 08:30~18:30, 한국 시간) 밖에는 예외 계정만 사용 가능. 나머지 직원은 서버가 모든 요청을 거절(403, code: SHUTDOWN)
// - 예외 계정이 직원·시간을 골라 4자리 번호를 발급 → 그 직원 계정에서만, 발급 후 10분 안에, 한 번만 쓸 수 있음
// - 번호를 넣으면 그때부터 정한 시간 동안 사용 가능 (서버가 시간을 셈, 화면 시계와 상관없음)
// - 번호는 DB에 그대로 저장하지 않고 서버 비밀키로 만든 지문(HMAC)만 저장
const crypto = require("crypto");
const pool = require("./db");

const CONFIG_KEY = "shutdown_config";
const CODE_TTL_MIN = 10; // 발급 후 이 시간 안에 입력해야 함
const MAX_FAILS = 5; // 번호를 이만큼 틀리면
const BLOCK_MIN = 10; // 이 시간 동안 입력 막음
const MAX_HOURS = 12;
const DEFAULT_EXEMPT_NAMES = ["직원1", "직원2", "김영주"]; // 처음 설정 저장 전 예외 계정 (이름 또는 아이디)

let ready = null;
function ensureTables() {
  if (!ready) {
    ready = (async () => {
      await pool.query(
        `CREATE TABLE IF NOT EXISTS app_settings (
           setting_key TEXT PRIMARY KEY,
           value JSONB NOT NULL DEFAULT '{}'::jsonb,
           updated_by TEXT,
           updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
         )`
      );
      await pool.query(
        `CREATE TABLE IF NOT EXISTS shutdown_codes (
           id BIGSERIAL PRIMARY KEY,
           user_id UUID NOT NULL,
           code_hash TEXT NOT NULL,
           hours NUMERIC(5,2) NOT NULL,
           issued_by TEXT,
           issued_by_name TEXT,
           issued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
           expires_at TIMESTAMPTZ NOT NULL,
           used_at TIMESTAMPTZ,
           valid_until TIMESTAMPTZ,
           revoked_at TIMESTAMPTZ,
           revoked_by TEXT
         )`
      );
      await pool.query("CREATE INDEX IF NOT EXISTS shutdown_codes_user_idx ON shutdown_codes (user_id, issued_at DESC)");
    })().catch((e) => {
      ready = null;
      throw e;
    });
  }
  return ready;
}

// ---------- 설정 ----------
const HM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const toMin = (hm) => {
  const m = HM_RE.exec(String(hm || ""));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};
function normConfig(v) {
  const c = v && typeof v === "object" ? v : {};
  return {
    saved: !!c.saved,
    enabled: !!c.saved && c.enabled !== false, // 보안 화면에서 예외 계정을 확인하고 처음 저장하기 전까지는 꺼짐 (잘못 잠기는 일 방지)
    open: toMin(c.open) != null ? c.open : "08:30",
    close: toMin(c.close) != null ? c.close : "18:30",
    exempt: Array.isArray(c.exempt) ? c.exempt.map(String) : null, // 사용자 id 목록 (저장 전이면 null → 기본 이름으로)
  };
}
let cfgCache = null;
async function getConfig(force) {
  if (!force && cfgCache && Date.now() - cfgCache.t < 15000) return cfgCache.v;
  await ensureTables();
  const { rows } = await pool.query("SELECT value FROM app_settings WHERE setting_key = $1", [CONFIG_KEY]);
  const v = normConfig(rows[0] && rows[0].value);
  cfgCache = { v, t: Date.now() };
  return v;
}
function forgetConfig() {
  cfgCache = null;
}
async function saveConfig(next, who) {
  await ensureTables();
  await pool.query(
    `INSERT INTO app_settings (setting_key, value, updated_by, updated_at) VALUES ($1, $2::jsonb, $3, now())
     ON CONFLICT (setting_key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [CONFIG_KEY, JSON.stringify(next), who || null]
  );
  forgetConfig();
}

// 예외 계정인가 (설정 저장 전이면 기본 이름/아이디로)
function isExempt(cfg, user) {
  if (!user) return false;
  if (cfg.exempt) return cfg.exempt.includes(String(user.id));
  return DEFAULT_EXEMPT_NAMES.includes(String(user.name || "").trim()) || DEFAULT_EXEMPT_NAMES.includes(String(user.username || "").trim());
}

// ---------- 시간 (한국 시간) ----------
function kstMinutesNow(now = Date.now()) {
  const d = new Date(now + 9 * 3600 * 1000);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}
function isClosedTime(cfg, now = Date.now()) {
  if (!cfg.enabled) return false;
  const o = toMin(cfg.open);
  const c = toMin(cfg.close);
  const m = kstMinutesNow(now);
  if (o === c) return false;
  const inside = o < c ? m >= o && m < c : m >= o || m < c; // 자정 넘기는 운영시간도 처리
  return !inside;
}
// 다음에 열리는/닫히는 시각 (ms)
function nextAt(hm, now = Date.now()) {
  const target = toMin(hm);
  const m = kstMinutesNow(now);
  let diff = target - m;
  if (diff <= 0) diff += 24 * 60;
  const d = new Date(now + diff * 60000);
  d.setUTCSeconds(0, 0);
  return d.getTime();
}

// ---------- 야간 사용 (번호로 받은 시간) ----------
const grantCache = new Map(); // userId -> { until, t }
function forgetGrant(userId) {
  grantCache.delete(String(userId));
}
async function activeGrantUntil(userId) {
  const k = String(userId);
  const c = grantCache.get(k);
  if (c && Date.now() - c.t < 15000) return c.until && c.until > Date.now() ? c.until : null;
  await ensureTables();
  const { rows } = await pool.query(
    "SELECT MAX(valid_until) AS u FROM shutdown_codes WHERE user_id = $1 AND used_at IS NOT NULL AND revoked_at IS NULL AND valid_until > now()",
    [userId]
  );
  const until = rows[0] && rows[0].u ? new Date(rows[0].u).getTime() : null;
  grantCache.set(k, { until, t: Date.now() });
  return until;
}

// 이 사용자가 지금 막혀야 하나
async function lockStateOf(user) {
  const cfg = await getConfig();
  const exempt = isExempt(cfg, user);
  const closed = isClosedTime(cfg);
  let grantUntil = null;
  if (closed && !exempt) grantUntil = await activeGrantUntil(user.id);
  return { cfg, exempt, closed, grantUntil, locked: closed && !exempt && !grantUntil };
}

// ---------- 번호 ----------
function codeHash(userId, code) {
  const key = process.env.JWT_SECRET || "wms";
  return crypto.createHmac("sha256", key).update(`${userId}:${code}`).digest("hex");
}
function newCode() {
  return String(crypto.randomInt(0, 10000)).padStart(4, "0");
}
// 틀린 횟수 (서버 메모리, 계정별)
const fails = new Map(); // userId -> { n, first, blockedUntil }
function failState(userId) {
  const f = fails.get(String(userId));
  if (!f) return { n: 0, blockedUntil: 0 };
  if (f.blockedUntil && f.blockedUntil <= Date.now()) {
    fails.delete(String(userId));
    return { n: 0, blockedUntil: 0 };
  }
  return f;
}
function addFail(userId) {
  const k = String(userId);
  const f = failState(userId);
  const n = (f.n || 0) + 1;
  const next = { n, blockedUntil: n >= MAX_FAILS ? Date.now() + BLOCK_MIN * 60000 : 0 };
  fails.set(k, next);
  return next;
}
function clearFails(userId) {
  fails.delete(String(userId));
}

module.exports = {
  CODE_TTL_MIN,
  MAX_FAILS,
  BLOCK_MIN,
  MAX_HOURS,
  DEFAULT_EXEMPT_NAMES,
  ensureTables,
  getConfig,
  saveConfig,
  forgetConfig,
  normConfig,
  toMin,
  isExempt,
  isClosedTime,
  nextAt,
  lockStateOf,
  activeGrantUntil,
  forgetGrant,
  codeHash,
  newCode,
  failState,
  addFail,
  clearFails,
};
