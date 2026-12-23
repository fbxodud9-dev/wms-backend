// GS 일반: 한 날짜의 한 공급사 발주만 통째로 삭제 (2026-12-07)
// 잘못 들어간 공급사만 지우고 같은 발주파일을 다시 올리면, 이미 있는 다른 공급사 줄은 중복 방지로 건너뛰고 지운 공급사만 다시 들어감
// 안전장치: 화면이 보낸 발주 id 목록이 "그 날짜 + 그 공급사 이름 + GS 일반 채널"과 하나라도 안 맞으면 아무것도 안 지움
const express = require("express");
const pool = require("../db");
const { requireAuth, requirePerm } = require("../middleware/auth");
const { audit } = require("../accounts");

const router = express.Router();
router.use(requireAuth);

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NOT_GS = ["EMART", "GSFROZEN", "EMARTFROZEN", "SEVEN", "SEVENFROZEN", "BGF", "BGFFROZEN", "GSSUPER"]; // GSSUPER: GS슈퍼 (2026-12-23)

// POST /order-supplier/delete { date, supplierKey, suppliers: [발주파일 공급사 이름], ids: [발주 id] }
router.post("/delete", requirePerm("delete"), async (req, res) => {
  const b = req.body || {};
  const date = String(b.date || "");
  const supplierKey = String(b.supplierKey || "").slice(0, 100);
  const suppliers = Array.isArray(b.suppliers) ? Array.from(new Set(b.suppliers.map((s) => String(s)))) : [];
  const ids = Array.isArray(b.ids) ? Array.from(new Set(b.ids.map((s) => String(s)))) : [];
  if (!DATE_RE.test(date)) return res.status(400).json({ error: "날짜 형식이 올바르지 않습니다 (YYYY-MM-DD)." });
  if (!supplierKey || !suppliers.length || suppliers.length > 20 || suppliers.some((s) => !s || s.length > 200)) return res.status(400).json({ error: "공급사 정보가 올바르지 않습니다." });
  if (!ids.length || ids.length > 5000 || !ids.every((x) => UUID_RE.test(x))) return res.status(400).json({ error: "지울 발주 목록이 올바르지 않습니다." });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const r = await client.query(
      `DELETE FROM orders
        WHERE id = ANY($1::uuid[]) AND order_date = $2 AND supplier = ANY($3::text[])
          AND (channel IS NULL OR channel <> ALL($4::text[]))
      RETURNING id`,
      [ids, date, suppliers, NOT_GS]
    );
    if (r.rowCount !== ids.length) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: `화면의 발주와 서버 발주가 달라서 지우지 않았어요 (${ids.length}건 중 ${r.rowCount}건만 맞음). 새로고침 후 다시 해주세요.` });
    }
    await client.query("COMMIT");
    await audit(req, "delete_supplier_date", `${date} ${supplierKey}`, { date, supplierKey, suppliers, deleted: r.rowCount });
    res.json({ ok: true, deleted: r.rowCount });
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    console.error(e);
    res.status(500).json({ error: "공급사 발주 삭제 중 오류가 발생했습니다." });
  } finally {
    client.release();
  }
});

module.exports = router;
