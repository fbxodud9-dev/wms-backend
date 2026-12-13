// 업로드한 발주파일 원본 보관 (2026-12-13): 작업 기록에서 파일 이름을 눌러 그때 올린 파일을 그대로 내려받기
//  - POST /upload-files  (본문 = 파일 그대로, 헤더 X-File-Name = encodeURIComponent(파일명))  권한: 발주파일 업로드
//  - GET  /upload-files/:id  내려받기  권한: 작업 기록 보기
//  - 같은 파일(내용이 같으면)은 한 번만 저장, 180일 지난 파일은 자동 정리
const express = require("express");
const crypto = require("crypto");
const pool = require("../db");
const { requireAuth, requirePerm } = require("../middleware/auth");

const router = express.Router();
router.use(requireAuth);

const KEEP_DAYS = 180;
let ready = null;
function ensureTable() {
  if (!ready) {
    ready = pool
      .query(
        `CREATE TABLE IF NOT EXISTS upload_files (
           id BIGSERIAL PRIMARY KEY,
           at TIMESTAMPTZ NOT NULL DEFAULT now(),
           user_id UUID,
           username TEXT,
           name TEXT NOT NULL,
           mime TEXT,
           size INTEGER NOT NULL,
           sha256 TEXT NOT NULL,
           data BYTEA NOT NULL
         )`
      )
      .then(() => pool.query("CREATE INDEX IF NOT EXISTS upload_files_sha_idx ON upload_files (sha256)"))
      .catch((e) => {
        ready = null;
        throw e;
      });
  }
  return ready;
}

router.post("/", requirePerm("upload"), express.raw({ type: () => true, limit: "30mb" }), async (req, res) => {
  try {
    await ensureTable();
    const buf = Buffer.isBuffer(req.body) ? req.body : null;
    if (!buf || !buf.length) return res.status(400).json({ error: "파일 내용이 없습니다." });
    let name = "파일";
    try {
      name = decodeURIComponent(String(req.get("X-File-Name") || "파일")).slice(0, 255) || "파일";
    } catch (e) {}
    const sha = crypto.createHash("sha256").update(buf).digest("hex");
    const same = await pool.query("SELECT id FROM upload_files WHERE sha256 = $1 AND name = $2 ORDER BY id DESC LIMIT 1", [sha, name]);
    if (same.rows.length) return res.json({ id: Number(same.rows[0].id), name, size: buf.length, existed: true });
    const u = req.user || {};
    const r = await pool.query("INSERT INTO upload_files (user_id, username, name, mime, size, sha256, data) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id", [
      u.id || null,
      u.username || null,
      name,
      String(req.get("Content-Type") || "").slice(0, 120) || null,
      buf.length,
      sha,
      buf,
    ]);
    res.status(201).json({ id: Number(r.rows[0].id), name, size: buf.length });
    // 오래된 파일 정리 (실패해도 무시)
    pool.query(`DELETE FROM upload_files WHERE at < now() - interval '${KEEP_DAYS} days'`).catch(() => {});
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "파일을 보관하지 못했습니다." });
  }
});

router.get("/:id", requirePerm("logs"), async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!(id > 0)) return res.status(400).json({ error: "파일 번호가 올바르지 않습니다." });
  try {
    await ensureTable();
    const r = await pool.query("SELECT name, mime, data FROM upload_files WHERE id = $1", [id]);
    if (!r.rows.length) return res.status(404).json({ error: `보관 기간(${KEEP_DAYS}일)이 지났거나 없는 파일이에요.` });
    const f = r.rows[0];
    res.setHeader("Content-Type", f.mime || "application/octet-stream");
    res.setHeader("Content-Disposition", `attachment; filename="file"; filename*=UTF-8''${encodeURIComponent(f.name)}`);
    res.send(f.data);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "파일을 불러오지 못했습니다." });
  }
});

module.exports = router;
