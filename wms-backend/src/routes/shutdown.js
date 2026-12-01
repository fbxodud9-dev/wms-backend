// 보안 센터: 업무시간 외 차단(셧다운) 상태·설정, 야간 사용 번호 발급·입력·취소 (2026-12-01)
// 이 주소들은 셧다운 중에도 열려 있음 (잠긴 직원이 번호를 넣어야 하니까). 발급·설정은 예외 계정만.
const express = require("express");
const pool = require("../db");
const { requireAuth } = require("../middleware/auth");
const { audit } = require("../accounts");
const S = require("../shutdown");

const router = express.Router();
router.use(requireAuth);

async function requireExempt(req, res, next) {
  try {
    const cfg = await S.getConfig();
    // 설정을 한 번도 저장하지 않았으면 관리자도 들어올 수 있음 (처음 설정용)
    if (S.isExempt(cfg, req.user) || (!cfg.saved && req.user.role === "admin")) return next();
    res.status(403).json({ error: "보안 센터는 셧다운 예외 계정만 쓸 수 있어요." });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "보안 설정을 확인하지 못했어요." });
  }
}

// GET /shutdown/status - 지금 내 계정이 잠겼는지 (모든 직원)
router.get("/status", async (req, res) => {
  try {
    const st = await S.lockStateOf(req.user);
    const f = S.failState(req.user.id);
    res.json({
      now: Date.now(),
      enabled: st.cfg.enabled,
      open: st.cfg.open,
      close: st.cfg.close,
      closed: st.closed,
      exempt: st.exempt,
      canManage: st.exempt || (!st.cfg.saved && req.user.role === "admin"),
      locked: st.locked,
      grantUntil: st.grantUntil,
      nextClose: st.cfg.enabled ? S.nextAt(st.cfg.close) : null,
      nextOpen: st.cfg.enabled ? S.nextAt(st.cfg.open) : null,
      blockedUntil: f.blockedUntil || null,
      triesLeft: Math.max(0, S.MAX_FAILS - (f.n || 0)),
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "보안 상태를 확인하지 못했어요." });
  }
});

// POST /shutdown/redeem { code } - 받은 4자리 번호 넣기 (번호를 받은 그 계정만)
router.post("/redeem", async (req, res) => {
  const code = String((req.body && req.body.code) || "").trim();
  const uid = req.user.id;
  try {
    const f = S.failState(uid);
    if (f.blockedUntil && f.blockedUntil > Date.now()) {
      return res.status(429).json({ error: `번호를 ${S.MAX_FAILS}번 틀려서 잠시 막혔어요. ${Math.ceil((f.blockedUntil - Date.now()) / 60000)}분 뒤에 다시 넣어주세요.`, blockedUntil: f.blockedUntil, triesLeft: 0 });
    }
    if (!/^\d{4}$/.test(code)) return res.status(400).json({ error: "숫자 4자리를 넣어주세요.", triesLeft: S.MAX_FAILS - (f.n || 0) });
    await S.ensureTables();
    const { rows } = await pool.query(
      `UPDATE shutdown_codes
         SET used_at = now(), valid_until = now() + (hours * interval '1 hour')
       WHERE id = (
         SELECT id FROM shutdown_codes
          WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > now()
          ORDER BY issued_at DESC LIMIT 1
          FOR UPDATE)
       RETURNING id, hours, valid_until, issued_by_name`,
      [uid, S.codeHash(uid, code)]
    );
    if (!rows.length) {
      const nf = S.addFail(uid);
      await audit(req, "shutdown_code_fail", req.user.username, { tries: nf.n, blocked: !!nf.blockedUntil });
      const left = Math.max(0, S.MAX_FAILS - nf.n);
      return res.status(nf.blockedUntil ? 429 : 400).json({
        error: nf.blockedUntil ? `번호를 ${S.MAX_FAILS}번 틀려서 ${S.BLOCK_MIN}분 동안 막혔어요.` : `번호가 맞지 않거나 시간이 지났어요. (남은 기회 ${left}번)`,
        triesLeft: left,
        blockedUntil: nf.blockedUntil || null,
      });
    }
    S.clearFails(uid);
    S.forgetGrant(uid);
    await audit(req, "shutdown_code_use", req.user.username, { codeId: rows[0].id, hours: Number(rows[0].hours), until: rows[0].valid_until, issuedBy: rows[0].issued_by_name });
    res.json({ ok: true, grantUntil: new Date(rows[0].valid_until).getTime(), hours: Number(rows[0].hours) });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "번호를 확인하지 못했어요." });
  }
});

// ---------- 여기부터 예외 계정(보안 센터)만 ----------

// GET /shutdown/config - 설정 + 직원 목록(예외 체크용)
router.get("/config", requireExempt, async (req, res) => {
  try {
    const cfg = await S.getConfig(true);
    const { rows } = await pool.query("SELECT id, username, name, role, active FROM users ORDER BY active DESC, name");
    res.json({
      config: { saved: cfg.saved, enabled: cfg.enabled, open: cfg.open, close: cfg.close },
      users: rows.map((u) => ({ id: u.id, username: u.username, name: u.name, role: u.role || "staff", active: u.active !== false, exempt: S.isExempt(cfg, u) })),
      defaults: S.DEFAULT_EXEMPT_NAMES,
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "보안 설정을 불러오지 못했어요." });
  }
});

// PUT /shutdown/config { enabled, open, close, exempt: [userId] }
router.put("/config", requireExempt, async (req, res) => {
  const b = req.body || {};
  const open = String(b.open || "");
  const close = String(b.close || "");
  if (S.toMin(open) == null || S.toMin(close) == null) return res.status(400).json({ error: "시간은 08:30처럼 넣어주세요." });
  if (open === close) return res.status(400).json({ error: "여는 시간과 닫는 시간이 같아요." });
  const exempt = Array.isArray(b.exempt) ? Array.from(new Set(b.exempt.map(String))) : [];
  // 저장하는 사람이 예외에서 빠지면 스스로 잠길 수 있으니 막음
  if (!exempt.includes(String(req.user.id))) return res.status(400).json({ error: "저장하는 내 계정은 예외 계정에 꼭 들어 있어야 해요 (스스로 잠기지 않게)." });
  if (exempt.length > 10) return res.status(400).json({ error: "예외 계정이 너무 많아요." });
  if (!exempt.every((x) => /^[0-9a-f-]{36}$/i.test(x))) return res.status(400).json({ error: "계정 정보가 올바르지 않아요." });
  try {
    const { rows } = await pool.query("SELECT id FROM users WHERE id = ANY($1::uuid[])", [exempt]);
    if (rows.length !== exempt.length) return res.status(400).json({ error: "없는 계정이 들어 있어요. 새로고침 후 다시 해주세요." });
    const prev = await S.getConfig(true);
    const next = { saved: true, enabled: b.enabled !== false, open, close, exempt };
    await S.saveConfig(next, req.user.username);
    await audit(req, "shutdown_config", "셧다운 설정", { before: { enabled: prev.enabled, open: prev.open, close: prev.close, exempt: prev.exempt }, after: next });
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "보안 설정을 저장하지 못했어요." });
  }
});

// GET /shutdown/codes - 최근 3일 발급 내역 (번호 자체는 다시 보여주지 않음)
router.get("/codes", requireExempt, async (req, res) => {
  try {
    await S.ensureTables();
    const { rows } = await pool.query(
      `SELECT c.id, c.user_id, u.username, u.name, c.hours, c.issued_by_name, c.issued_at, c.expires_at, c.used_at, c.valid_until, c.revoked_at, c.revoked_by
         FROM shutdown_codes c LEFT JOIN users u ON u.id = c.user_id
        WHERE c.issued_at > now() - interval '3 days'
        ORDER BY c.issued_at DESC LIMIT 100`
    );
    const now = Date.now();
    res.json({
      now,
      codes: rows.map((r) => {
        const t = (x) => (x ? new Date(x).getTime() : null);
        let status = "waiting";
        if (r.revoked_at) status = "revoked";
        else if (r.used_at) status = t(r.valid_until) > now ? "active" : "ended";
        else if (t(r.expires_at) <= now) status = "expired";
        return { id: r.id, userId: r.user_id, username: r.username, name: r.name, hours: Number(r.hours), issuedBy: r.issued_by_name, issuedAt: t(r.issued_at), expiresAt: t(r.expires_at), usedAt: t(r.used_at), validUntil: t(r.valid_until), revokedAt: t(r.revoked_at), revokedBy: r.revoked_by, status };
      }),
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "발급 내역을 불러오지 못했어요." });
  }
});

// POST /shutdown/codes { userId, hours } - 번호 발급. 응답에만 번호가 한 번 나옴
router.post("/codes", requireExempt, async (req, res) => {
  const userId = String((req.body && req.body.userId) || "");
  if (!/^[0-9a-f-]{36}$/i.test(userId)) return res.status(400).json({ error: "직원을 골라주세요." });
  const hours = Number(req.body && req.body.hours);
  if (!(hours > 0 && hours <= S.MAX_HOURS) || Math.round(hours * 2) !== hours * 2) return res.status(400).json({ error: `사용 시간은 0.5~${S.MAX_HOURS}시간(30분 단위)이에요.` });
  try {
    const { rows: us } = await pool.query("SELECT id, username, name, active FROM users WHERE id = $1", [userId]);
    const u = us[0];
    if (!u) return res.status(400).json({ error: "직원 계정을 찾지 못했어요." });
    if (u.active === false) return res.status(400).json({ error: "사용이 중지된 계정이에요." });
    await S.ensureTables();
    // 그 직원에게 이미 발급했지만 아직 안 쓴 번호는 취소 (번호는 항상 하나만 살아 있게)
    await pool.query("UPDATE shutdown_codes SET revoked_at = now(), revoked_by = $2 WHERE user_id = $1 AND used_at IS NULL AND revoked_at IS NULL", [u.id, `${req.user.name} (새 번호 발급)`]);
    const code = S.newCode();
    const { rows } = await pool.query(
      `INSERT INTO shutdown_codes (user_id, code_hash, hours, issued_by, issued_by_name, expires_at)
       VALUES ($1, $2, $3, $4, $5, now() + ($6 * interval '1 minute')) RETURNING id, issued_at, expires_at`,
      [u.id, S.codeHash(u.id, code), hours, req.user.username, req.user.name, S.CODE_TTL_MIN]
    );
    await audit(req, "shutdown_code_issue", u.username, { codeId: rows[0].id, to: u.name, hours });
    res.json({ ok: true, id: rows[0].id, code, user: { id: u.id, username: u.username, name: u.name }, hours, expiresAt: new Date(rows[0].expires_at).getTime() });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "번호를 발급하지 못했어요." });
  }
});

// POST /shutdown/codes/:id/revoke - 번호 취소 (이미 쓰는 중이면 바로 다시 잠김)
router.post("/codes/:id/revoke", requireExempt, async (req, res) => {
  if (!/^\d{1,15}$/.test(String(req.params.id))) return res.status(400).json({ error: "번호 기록을 찾지 못했어요." });
  try {
    await S.ensureTables();
    const { rows } = await pool.query(
      "UPDATE shutdown_codes SET revoked_at = now(), revoked_by = $2 WHERE id = $1 AND revoked_at IS NULL RETURNING user_id",
      [req.params.id, req.user.name]
    );
    if (!rows.length) return res.status(404).json({ error: "이미 취소됐거나 없는 번호예요." });
    S.forgetGrant(rows[0].user_id);
    await audit(req, "shutdown_code_revoke", String(req.params.id), { userId: rows[0].user_id });
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "번호를 취소하지 못했어요." });
  }
});

module.exports = router;
