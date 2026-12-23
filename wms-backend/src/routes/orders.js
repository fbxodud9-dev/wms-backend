const express = require("express");
const pool = require("../db");
const { requireAuth, requirePerm } = require("../middleware/auth");
const { ensureBrandColumn, mergeBrands } = require("../brandColumn");
const { ensureAccounts, audit } = require("../accounts");
const { shared } = require("../ordersCache");

const router = express.Router();
router.use(requireAuth);

function genOrderNo() {
  return `ORD-${Date.now().toString(36).toUpperCase().slice(-6)}`;
}
function genDocNo() {
  return `PICK-${Date.now().toString(36).toUpperCase().slice(-7)}`;
}

async function getOrderWithLines(client, orderId) {
  const oRes = await client.query("SELECT * FROM orders WHERE id = $1", [orderId]);
  if (oRes.rows.length === 0) return null;
  const lRes = await client.query("SELECT * FROM order_lines WHERE order_id = $1 ORDER BY sku", [orderId]);
  return { ...oRes.rows[0], lines: lRes.rows };
}

// ---------- 1. 발주정보 ----------

// GET /orders?status=NEW - 전체 발주 목록(라인 포함) 조회
// GET /orders - 발주 목록(라인 포함)
//   ?recent=2          : 화면 묶음(GS계열 / 이마트 / GS냉동 / 이마트냉동)마다 그 묶음의 최근 발주일 N개만 - 처음 받는 양을 줄임 (2026-10-22)
//                        (묶음 안에서는 날짜 단위로 통째로 → 일별 집계 스냅샷이 일부만 보고 저장되는 일 없음)
//   ?dates=2026-10-15,… : 그 날짜들의 발주 전부 (지난 날짜 불러오기)
//   ?status=NEW        : 예전과 같음. 아무것도 없으면 전부 (예전 화면·보조 서버 호환)
// 날짜 단위로는 항상 그날 "모든 채널"을 통째로 돌려줌 → 일별 집계 스냅샷이 일부만 보고 저장되는 일이 없음
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// 화면 묶음: 이마트·GS냉동·이마트냉동·세븐·세븐냉동은 따로, 나머지(GS·GS슈퍼 등)는 "GS" 하나 (화면이 발주를 나눠 담는 방식과 같음)
const GROUP_SQL = (col) => `(CASE WHEN ${col} IN ('EMART', 'GSFROZEN', 'EMARTFROZEN', 'SEVEN', 'SEVENFROZEN', 'BGF', 'BGFFROZEN', 'GSSUPER') THEN ${col} ELSE 'GS' END)`;
router.get("/", async (req, res) => {
  try {
    const status = req.query.status ? String(req.query.status) : "";
    const recent = Math.min(14, Math.max(0, parseInt(req.query.recent, 10) || 0));
    const dates = String(req.query.dates || "")
      .split(",")
      .map((x) => x.trim())
      .filter((x) => DATE_RE.test(x))
      .slice(0, 31);
    let filter = null;
    if (dates.length) filter = { dates: [...new Set(dates)].sort() };
    else if (recent) filter = { recent };
    const key = `orders:${status}:${filter ? (filter.dates ? "d" + filter.dates.join(",") : "r" + filter.recent) : "all"}`;
    const json = await shared(key, () => loadOrdersJson(status, filter));
    res.type("application/json").send(json);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "발주 목록 조회 중 오류가 발생했습니다." });
  }
});

// GET /orders/dates - 서버에 남아 있는 발주 날짜 요약 (날짜 × 채널: 발주 건수·상품 줄·수량·올린 사람). 지난 날짜 불러오기 목록용, 가벼움
router.get("/dates", async (req, res) => {
  try {
    const json = await shared("orders:dates", async () => {
      const r = await pool.query(
        `SELECT o.order_date::text AS date, COALESCE(o.channel, '') AS channel, COUNT(DISTINCT o.id)::int AS orders,
                COUNT(l.id)::int AS lines, COALESCE(SUM(COALESCE(l.changed_qty, l.qty)), 0)::int AS qty,
                COALESCE(array_remove(array_agg(DISTINCT o.created_by), NULL), '{}') AS uploaders
           FROM orders o LEFT JOIN order_lines l ON l.order_id = o.id
          GROUP BY o.order_date, COALESCE(o.channel, '')
          ORDER BY o.order_date DESC, 2`
      );
      return JSON.stringify({ dates: r.rows });
    });
    res.type("application/json").send(json);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "발주 날짜 목록을 불러오지 못했습니다." });
  }
});

// GET /orders/catalog - 서버에 남아 있는 발주(14일)에 나온 상품 목록 (채널·공급사·상품코드·상품명별 마지막 발주일·입수). 상품 정보 관리 화면용, 가벼움
router.get("/catalog", async (req, res) => {
  try {
    const json = await shared("orders:catalog", async () => {
      const r = await pool.query(
        `SELECT COALESCE(o.channel, '') AS channel, COALESCE(o.supplier, '') AS supplier, l.sku, l.name,
                MAX(o.order_date)::text AS date, MAX(l.pack_qty)::int AS pack,
                ((COALESCE(o.store_code, '') || ' ' || COALESCE(o.customer, '')) ~* '(^|\\s)VV[0-9]' OR COALESCE(o.customer, '') ~ '지에스리테일|GS리테일') AS gs_center
           FROM orders o JOIN order_lines l ON l.order_id = o.id
          GROUP BY 1, 2, 3, 4, 7`
      );
      return JSON.stringify({ products: r.rows });
    });
    res.type("application/json").send(json);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "상품 목록을 불러오지 못했습니다." });
  }
});

// 발주 목록 JSON을 DB에서 바로 글자 하나로 만들어 받음 (서버에서 10만 개 객체를 만들지 않아 메모리를 크게 아낌)
// 내용·순서는 예전과 같음: 발주 칸 전부 + lines(라인 칸 전부), 최근 올린 순
async function loadOrdersJson(status, filter) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await client.query("SET LOCAL TIME ZONE 'UTC'"); // 시간 글자를 예전처럼 UTC 기준으로
    const conds = [];
    const params = [];
    if (status) {
      params.push(status);
      conds.push(`o.status = $${params.length}`);
    }
    let windowDates = null;
    let windowByGroup = null;
    if (filter && filter.dates) {
      params.push(filter.dates);
      conds.push(`o.order_date = ANY($${params.length}::date[])`);
    } else if (filter && filter.recent) {
      // 묶음마다 최근 발주일 N개 (묶음 = 화면에서 따로 쓰는 단위: 이마트·GS냉동·이마트냉동, 나머지는 GS계열 하나)
      const w = await client.query(
        `SELECT grp, order_date::text AS d FROM (
           SELECT grp, order_date, DENSE_RANK() OVER (PARTITION BY grp ORDER BY order_date DESC) AS rk
             FROM (SELECT DISTINCT ${GROUP_SQL("channel")} AS grp, order_date FROM orders) x
         ) y WHERE rk <= $1 ORDER BY 1, 2`,
        [filter.recent]
      );
      windowByGroup = {};
      w.rows.forEach((r) => (windowByGroup[r.grp] = windowByGroup[r.grp] || []).push(r.d));
      windowDates = [...new Set(w.rows.map((r) => r.d))].sort();
      params.push(windowDates);
      conds.push(`o.order_date = ANY($${params.length}::date[])`);
      params.push(w.rows.map((r) => `${r.grp}|${r.d}`));
      conds.push(`(${GROUP_SQL("o.channel")} || '|' || o.order_date::text) = ANY($${params.length}::text[])`);
    }
    const where = conds.length ? "WHERE " + conds.join(" AND ") : "";
    const r = await client.query(
      `SELECT COALESCE(json_agg(t.j ORDER BY t.created_at DESC), '[]'::json)::text AS orders
         FROM (
           SELECT o.created_at,
                  to_jsonb(o) || jsonb_build_object('lines', COALESCE(l.lines, '[]'::jsonb)) AS j
             FROM orders o
             LEFT JOIN LATERAL (
               SELECT jsonb_agg(to_jsonb(x)) AS lines FROM order_lines x WHERE x.order_id = o.id
             ) l ON true
             ${where}
         ) t`,
      params
    );
    await client.query("COMMIT");
    const meta = filter ? `,"loadedDates":${JSON.stringify(windowDates || filter.dates)}${windowByGroup ? `,"loadedByGroup":${JSON.stringify(windowByGroup)}` : ""}` : "";
    return `{"orders":${r.rows[0].orders}${meta}}`;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// POST /orders - 발주 등록 (엑셀 업로드 파싱 결과 또는 수동 입력을 그대로 받음)
// body: { orderNo?, customer, storeCode?, supplier?, supplierCode?, channel?, lines: [{sku, name, qty, packQty, location, unit}] }
router.post("/", requirePerm("upload"), async (req, res) => {
  const { orderNo, orderDate, deliveryDate, customer, storeCode, supplier, supplierCode, channel, lines } = req.body || {};
  if (!customer || !Array.isArray(lines) || lines.length === 0) {
    return res.status(400).json({ error: "발주처(customer)와 최소 1개 이상의 품목 라인이 필요합니다." });
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const finalOrderNo = orderNo || genOrderNo();
    // 할당 단계 없이 등록과 동시에 100% 할당 완료 상태로 생성 (재고 체크 없음, 크로스도킹 정책)
    // 발주번호는 "날짜별로" 유일하면 됨 (같은 번호가 다른 날짜 파일에 다시 나와도 정상 등록됨)
    const oRes = await client.query(
      `INSERT INTO orders (order_no, order_date, customer, store_code, supplier, supplier_code, channel, status, delivery_date)
       VALUES ($1,COALESCE($2,CURRENT_DATE),$3,$4,$5,$6,$7,'ALLOCATED',$8::date) RETURNING *`,
      [finalOrderNo, orderDate || null, customer, storeCode || null, supplier || null, supplierCode || null, channel || null, deliveryDate || null]
    );
    const order = oRes.rows[0];
    for (const l of lines) {
      if (!l.sku || !l.qty || l.qty <= 0) continue;
      const itemRes = await client.query("SELECT location FROM items WHERE sku = $1", [l.sku]);
      const location = itemRes.rows[0] ? itemRes.rows[0].location : l.location || "-";
      await client.query(
        `INSERT INTO order_lines (order_id, sku, name, qty, changed_qty, allocated_qty, alloc_status, location, unit, pack_qty, picked)
         VALUES ($1,$2,$3,$4,$4,$4,'할당',$5,$6,$7,false)`,
        [order.id, l.sku, l.name || l.sku, l.qty, location, l.unit || "EA", l.packQty || 0]
      );
    }
    await client.query("COMMIT");
    const full = await getOrderWithLines(pool, order.id);
    res.status(201).json({ order: full });
  } catch (e) {
    await client.query("ROLLBACK");
    console.error(e);
    res.status(500).json({ error: "발주 등록 중 오류가 발생했습니다." });
  } finally {
    client.release();
  }
});

// POST /orders/bulk - 여러 발주를 한 번의 요청/트랜잭션으로 등록 (엑셀 업로드처럼 대량 등록 시 사용)
router.post("/bulk", requirePerm("upload"), async (req, res) => {
  const { orders } = req.body || {};
  const meta = (req.body && req.body.meta && typeof req.body.meta === "object" && req.body.meta) || {}; // 화면이 보내는 업로드 정보 (파일 이름·페이지)
  await ensureAccounts().catch(() => {});
  const uploader = (req.user && (req.user.name || req.user.username)) || null;
  if (!Array.isArray(orders) || orders.length === 0) {
    return res.status(400).json({ error: "orders 배열이 필요합니다." });
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const valid = orders.filter((o) => o && o.customer && Array.isArray(o.lines) && o.lines.length > 0);
    if (valid.length === 0) {
      await client.query("COMMIT");
      return res.status(201).json({ createdCount: 0, skippedCount: 0, skippedOrderNos: [] });
    }
    const orderRows = valid.map((o) => ({
      orderNo: o.orderNo || genOrderNo(),
      orderDate: o.orderDate || null,
      deliveryDate: /^\d{4}-\d{2}-\d{2}$/.test(String(o.deliveryDate || "")) ? o.deliveryDate : null,
      customer: o.customer,
      storeCode: o.storeCode || null,
      supplier: o.supplier || null,
      supplierCode: o.supplierCode || null,
      channel: o.channel || null,
    }));

    // 1) 필요한 모든 SKU의 현재 로케이션을 한 번의 쿼리로 조회 (건마다 조회하지 않음)
    const allSkus = [...new Set(valid.flatMap((o) => o.lines.filter((l) => l.sku && l.qty > 0).map((l) => l.sku)))];
    const locMap = new Map();
    if (allSkus.length > 0) {
      const itemsRes = await client.query("SELECT sku, location FROM items WHERE sku = ANY($1::text[])", [allSkus]);
      itemsRes.rows.forEach((r) => locMap.set(r.sku, r.location));
    }

    // 2) 발주(orders)를 여러 건씩 묶어서 multi-row INSERT (중복은 ON CONFLICT DO NOTHING으로 건너뜀)
    //    RETURNING은 "이번에 실제로 새로 들어간 행"만 돌려주므로, 이미 존재하던 발주는 절대 여기 안 잡힘
    const ORDER_CHUNK = 500;
    const createdOrderIds = new Array(orderRows.length).fill(null);
    const skipped = [];
    let createdCount = 0;
    for (let start = 0; start < orderRows.length; start += ORDER_CHUNK) {
      const chunk = orderRows.slice(start, start + ORDER_CHUNK);
      const values = [];
      const placeholders = chunk.map((o, i) => {
        const b = i * 9;
        values.push(o.orderNo, o.orderDate, o.customer, o.storeCode, o.supplier, o.supplierCode, o.channel, o.deliveryDate, uploader);
        return `($${b + 1},COALESCE($${b + 2}::date,CURRENT_DATE),$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7},'ALLOCATED',$${b + 8}::date,$${b + 9})`;
      });
      const insRes = await client.query(
        `INSERT INTO orders (order_no, order_date, customer, store_code, supplier, supplier_code, channel, status, delivery_date, created_by)
         VALUES ${placeholders.join(",")}
         ON CONFLICT (order_no, order_date) DO NOTHING
         RETURNING id, order_no`,
        values
      );
      // ON CONFLICT DO NOTHING + RETURNING은 입력 순서를 유지한 채 "실제로 들어간 행"만 돌려줌.
      // 같은 청크 안의 order_no는 서로 달라야 정상이므로, 포인터로 순서를 맞춰 정확히 매칭.
      let ptr = 0;
      chunk.forEach((o, iInChunk) => {
        const globalIdx = start + iInChunk;
        if (ptr < insRes.rows.length && insRes.rows[ptr].order_no === o.orderNo) {
          createdOrderIds[globalIdx] = insRes.rows[ptr].id;
          createdCount++;
          ptr++;
        } else {
          skipped.push(o.orderNo); // 이미 같은 발주번호+날짜가 존재해 건너뜀
        }
      });
    }

    // 3) 라인(order_lines)을 여러 건씩 묶어서 multi-row INSERT
    const allLines = [];
    valid.forEach((o, i) => {
      const orderId = createdOrderIds[i];
      if (!orderId) return; // 중복으로 건너뛴 발주는 라인도 넣지 않음
      o.lines.forEach((l) => {
        if (!l.sku || !l.qty || l.qty <= 0) return;
        const location = locMap.has(l.sku) ? locMap.get(l.sku) : l.location || "-";
        allLines.push([orderId, l.sku, l.name || l.sku, l.qty, location, l.unit || "EA", l.packQty || 0]);
      });
    });

    const LINE_CHUNK = 800;
    for (let start = 0; start < allLines.length; start += LINE_CHUNK) {
      const chunk = allLines.slice(start, start + LINE_CHUNK);
      const values = [];
      const placeholders = chunk.map((row, i) => {
        const b = i * 7;
        values.push(...row);
        return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 4},$${b + 4},'할당',$${b + 5},$${b + 6},$${b + 7},false)`;
      });
      await client.query(
        `INSERT INTO order_lines (order_id, sku, name, qty, changed_qty, allocated_qty, alloc_status, location, unit, pack_qty, picked)
         VALUES ${placeholders.join(",")}`,
        values
      );
    }

    await client.query("COMMIT");
    // 작업 기록: 누가 어떤 파일을 올렸는지 (날짜·채널·건수·수량)
    {
      const dates = Array.from(new Set(orderRows.map((o) => o.orderDate).filter(Boolean))).sort();
      const channels = Array.from(new Set(orderRows.map((o) => o.channel || "GS")));
      const qty = allLines.reduce((a, l) => a + (Number(l[3]) || 0), 0);
      await audit(req, "upload", (Array.isArray(meta.files) ? meta.files.join(", ") : "") || dates.join(", "), {
        files: Array.isArray(meta.files) ? meta.files.slice(0, 30) : [],
        fileIds: Array.isArray(meta.fileIds) ? meta.fileIds.filter((f) => f && Number(f.id) > 0).slice(0, 30).map((f) => ({ id: Number(f.id), name: String(f.name || "").slice(0, 255) })) : [], // 보관한 원본 파일 (작업 기록에서 내려받기)
        page: meta.page || null,
        dates,
        channels,
        created: createdCount,
        skipped: skipped.length,
        lines: allLines.length,
        qty,
        notes: meta.notes || null,
      });
    }
    res.status(201).json({ createdCount, skippedCount: skipped.length, skippedOrderNos: skipped });
  } catch (e) {
    await client.query("ROLLBACK");
    console.error(e);
    res.status(500).json({ error: "발주 일괄 등록 중 오류가 발생했습니다." });
  } finally {
    client.release();
  }
});

// POST /orders/bulk-register-items - 발주파일 업로드 시 상품마스터에 자동 등록
// items: [{ sku, name, brand?, boxQty? }]
//  - 새 상품: "미배정" 상태로 등록 (brand 없으면 GS)
//  - 이미 있는 상품 + brand 지정: 브랜드만 추가 (상품명/입수는 그대로)
//  - 이미 있는 상품 + brand 없음: 예전처럼 상품명만 갱신
router.post("/bulk-register-items", requirePerm("upload", "edit"), async (req, res) => {
  const { items } = req.body || {};
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: "items 배열이 필요합니다." });
  }
  const seen = new Map();
  items.forEach((it) => {
    const sku = String((it && it.sku) || "").trim();
    if (!sku) return;
    seen.set(sku, {
      sku,
      name: String(it.name || sku).trim() || sku,
      brand: String(it.brand || "").trim(),
      boxQty: Math.max(0, Math.round(Number(it.boxQty) || 0)),
    });
  });
  const rows = Array.from(seen.values());
  if (rows.length === 0) return res.json({ ok: true, inserted: 0, updated: 0 });
  try {
    await ensureBrandColumn();
  } catch (e) {
    console.error(e);
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const existing = new Map();
    const CHUNK = 500;
    for (let start = 0; start < rows.length; start += CHUNK) {
      const chunk = rows.slice(start, start + CHUNK);
      const ph = chunk.map((_, i) => `$${i + 1}`).join(",");
      const r = await client.query(`SELECT sku, brands FROM items WHERE sku IN (${ph})`, chunk.map((x) => x.sku));
      r.rows.forEach((x) => existing.set(x.sku, x.brands));
    }
    let inserted = 0;
    let updated = 0;
    for (const it of rows) {
      if (existing.has(it.sku)) {
        if (it.brand) {
          const merged = mergeBrands(existing.get(it.sku), it.brand);
          if (merged !== existing.get(it.sku)) {
            await client.query("UPDATE items SET brands = $2, updated_at = now() WHERE sku = $1", [it.sku, merged]);
            updated++;
          }
        } else {
          await client.query("UPDATE items SET name = $2, updated_at = now() WHERE sku = $1", [it.sku, it.name]);
          updated++;
        }
      } else {
        await client.query(
          `INSERT INTO items (sku, name, category, location, unit, qty, safety, temp_zone, work_type, unit_qty, box_qty, cbm, brands)
           VALUES ($1,$2,NULL,'미배정','EA',0,0,'상온','피킹',1,$3,0,$4)`,
          [it.sku, it.name, it.boxQty > 0 ? it.boxQty : 1, it.brand || "GS"]
        );
        inserted++;
      }
    }
    await client.query("COMMIT");
    res.json({ ok: true, inserted, updated });
  } catch (e) {
    await client.query("ROLLBACK");
    console.error(e);
    res.status(500).json({ error: "품목 일괄 등록 중 오류가 발생했습니다." });
  } finally {
    client.release();
  }
});

router.patch("/:id/lines/:sku", requirePerm("edit"), async (req, res) => {
  const { id, sku } = req.params;
  const { changedQty } = req.body || {};
  if (changedQty == null || changedQty < 0) return res.status(400).json({ error: "올바른 수량을 입력해주세요." });
  try {
    const oRes = await pool.query("SELECT status, order_no, order_date, customer, supplier FROM orders WHERE id = $1", [id]);
    if (oRes.rows.length === 0) return res.status(404).json({ error: "발주를 찾을 수 없습니다." });
    if (!["NEW", "ALLOCATED"].includes(oRes.rows[0].status)) {
      return res.status(400).json({ error: "피킹이 시작되기 전(할당 상태)까지만 수량을 수정할 수 있습니다." });
    }
    // 할당 단계가 없으므로 수량 변경 시 할당수량도 함께 100%로 재계산
    const before = await pool.query("SELECT name, qty, changed_qty FROM order_lines WHERE order_id = $1 AND sku = $2", [id, sku]);
    await pool.query("UPDATE order_lines SET changed_qty = $1, allocated_qty = $1, alloc_status = '할당' WHERE order_id = $2 AND sku = $3", [changedQty, id, sku]);
    const o = oRes.rows[0];
    const l = before.rows[0] || {};
    await audit(req, "qty_edit", `${l.name || sku} · ${o.customer}`, { orderNo: o.order_no, date: o.order_date, supplier: o.supplier, sku, from: l.changed_qty ?? l.qty, to: changedQty, original: l.qty });
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "수량 수정 중 오류가 발생했습니다." });
  }
});

// ---------- 2. 피킹지시서변환 (공급사 단위 일괄 할당) ----------

// POST /orders/convert-to-picking { supplierKey }  (supplierKey = supplier_code || supplier)
router.post("/convert-to-picking", async (req, res) => {
  const { supplierKey } = req.body || {};
  if (!supplierKey) return res.status(400).json({ error: "supplierKey가 필요합니다." });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const targets = await client.query(
      `SELECT * FROM orders WHERE status = 'NEW' AND (supplier_code = $1 OR supplier = $1)`,
      [supplierKey]
    );
    const convertedIds = [];
    for (const order of targets.rows) {
      const linesRes = await client.query("SELECT * FROM order_lines WHERE order_id = $1", [order.id]);
      for (const line of linesRes.rows) {
        const itemRes = await client.query("SELECT location FROM items WHERE sku = $1", [line.sku]);
        const location = itemRes.rows[0] ? itemRes.rows[0].location : line.location;
        // 재고 체크 없이 요청수량을 그대로 100% 할당 (크로스도킹: 당일 입고 후 바로 출고되는 품목이 많음)
        const allocatedQty = line.changed_qty;
        const allocStatus = "할당";
        await client.query("UPDATE order_lines SET allocated_qty = $1, alloc_status = $2, location = $3 WHERE id = $4", [allocatedQty, allocStatus, location, line.id]);
      }
      await client.query("UPDATE orders SET status = 'ALLOCATED' WHERE id = $1", [order.id]);
      convertedIds.push(order.id);
    }
    await client.query("COMMIT");
    res.json({ convertedCount: convertedIds.length, orderIds: convertedIds });
  } catch (e) {
    await client.query("ROLLBACK");
    console.error(e);
    res.status(500).json({ error: "피킹지시서 변환 중 오류가 발생했습니다." });
  } finally {
    client.release();
  }
});

// POST /orders/:id/allocate - 발주 1건 단위 할당 (필요 시 개별 사용)
router.post("/:id/allocate", async (req, res) => {
  const { id } = req.params;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const linesRes = await client.query("SELECT * FROM order_lines WHERE order_id = $1", [id]);
    if (linesRes.rows.length === 0) throw new Error("발주를 찾을 수 없습니다.");
    for (const line of linesRes.rows) {
      const itemRes = await client.query("SELECT location FROM items WHERE sku = $1", [line.sku]);
      const location = itemRes.rows[0] ? itemRes.rows[0].location : line.location;
      const allocatedQty = line.changed_qty;
      const allocStatus = "할당";
      await client.query("UPDATE order_lines SET allocated_qty = $1, alloc_status = $2, location = $3 WHERE id = $4", [allocatedQty, allocStatus, location, line.id]);
    }
    await client.query("UPDATE orders SET status = 'ALLOCATED' WHERE id = $1", [id]);
    await client.query("COMMIT");
    const full = await getOrderWithLines(pool, id);
    res.json({ order: full });
  } catch (e) {
    await client.query("ROLLBACK");
    res.status(400).json({ error: e.message });
  } finally {
    client.release();
  }
});

// POST /orders/:id/lines/:sku/cancel-allocation - 할당리스트에서 라인 단위 할당취소
router.post("/:id/lines/:sku/cancel-allocation", async (req, res) => {
  const { id, sku } = req.params;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "UPDATE order_lines SET allocated_qty = 0, alloc_status = '미할당' WHERE order_id = $1 AND sku = $2",
      [id, sku]
    );
    const linesRes = await client.query("SELECT allocated_qty FROM order_lines WHERE order_id = $1", [id]);
    const anyAllocated = linesRes.rows.some((l) => l.allocated_qty > 0);
    const orderRes = await client.query("SELECT status FROM orders WHERE id = $1", [id]);
    if (orderRes.rows[0] && orderRes.rows[0].status === "ALLOCATED" && !anyAllocated) {
      await client.query("UPDATE orders SET status = 'NEW' WHERE id = $1", [id]);
    }
    await client.query("COMMIT");
    res.json({ ok: true });
  } catch (e) {
    await client.query("ROLLBACK");
    res.status(400).json({ error: e.message });
  } finally {
    client.release();
  }
});

// ---------- 3. 피킹 ----------

// PATCH /orders/:id/lines/:sku/pick { picked }
router.patch("/:id/lines/:sku/pick", async (req, res) => {
  const { id, sku } = req.params;
  const { picked } = req.body || {};
  try {
    const oRes = await pool.query("SELECT status FROM orders WHERE id = $1", [id]);
    if (oRes.rows.length === 0) return res.status(404).json({ error: "발주를 찾을 수 없습니다." });
    if (oRes.rows[0].status !== "ALLOCATED") return res.status(400).json({ error: "할당된 발주만 피킹 체크가 가능합니다." });
    await pool.query("UPDATE order_lines SET picked = $1 WHERE order_id = $2 AND sku = $3", [!!picked, id, sku]);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "피킹 체크 중 오류가 발생했습니다." });
  }
});

// POST /orders/:id/confirm-pick - 피킹 확정 (지시서 문서번호 발급)
router.post("/:id/confirm-pick", async (req, res) => {
  const { id } = req.params;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const order = await getOrderWithLines(client, id);
    if (!order) throw new Error("발주를 찾을 수 없습니다.");
    if (order.status !== "ALLOCATED") throw new Error("할당된 발주만 확정할 수 있습니다.");
    const pickable = order.lines.filter((l) => l.allocated_qty > 0);
    if (pickable.length === 0) throw new Error("할당된 품목이 없어 확정할 수 없습니다.");
    if (!pickable.every((l) => l.picked)) throw new Error("모든 품목을 피킹 체크해야 확정할 수 있습니다.");

    const docNo = genDocNo();
    await client.query("UPDATE orders SET status = 'PICK_CONFIRMED', pick_doc_no = $1 WHERE id = $2", [docNo, id]);
    await client.query(
      `INSERT INTO picking_docs (doc_no, order_id, order_no, customer, status) VALUES ($1,$2,$3,$4,'확정')`,
      [docNo, id, order.order_no, order.customer]
    );
    await client.query("COMMIT");
    res.json({ docNo });
  } catch (e) {
    await client.query("ROLLBACK");
    res.status(400).json({ error: e.message });
  } finally {
    client.release();
  }
});

// POST /orders/:id/cancel-pick
router.post("/:id/cancel-pick", async (req, res) => {
  const { id } = req.params;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const oRes = await client.query("SELECT * FROM orders WHERE id = $1", [id]);
    if (oRes.rows.length === 0) throw new Error("발주를 찾을 수 없습니다.");
    const order = oRes.rows[0];
    if (order.status !== "PICK_CONFIRMED") throw new Error("피킹확정 상태의 발주만 취소할 수 있습니다.");
    await client.query("UPDATE orders SET status = 'ALLOCATED', pick_doc_no = NULL WHERE id = $1", [id]);
    if (order.pick_doc_no) {
      await client.query("UPDATE picking_docs SET status = '취소' WHERE doc_no = $1", [order.pick_doc_no]);
    }
    await client.query("COMMIT");
    res.json({ ok: true });
  } catch (e) {
    await client.query("ROLLBACK");
    res.status(400).json({ error: e.message });
  } finally {
    client.release();
  }
});

// GET /orders/picking-docs
router.get("/picking-docs", async (req, res) => {
  try {
    const { rows } = await pool.query("SELECT * FROM picking_docs ORDER BY doc_date DESC, doc_no DESC");
    res.json({ docs: rows });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "피킹지시서 목록 조회 중 오류가 발생했습니다." });
  }
});

// POST /orders/picking-docs/:docNo/reissue
router.post("/picking-docs/:docNo/reissue", async (req, res) => {
  const { docNo } = req.params;
  try {
    const { rows } = await pool.query("UPDATE picking_docs SET reprints = reprints + 1 WHERE doc_no = $1 RETURNING *", [docNo]);
    if (rows.length === 0) return res.status(404).json({ error: "지시서를 찾을 수 없습니다." });
    res.json({ doc: rows[0] });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "재발행 처리 중 오류가 발생했습니다." });
  }
});

// ---------- 4. 출고 ----------

// POST /orders/:id/ship
router.post("/:id/ship", async (req, res) => {
  const { id } = req.params;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const order = await getOrderWithLines(client, id);
    if (!order) throw new Error("발주를 찾을 수 없습니다.");
    if (order.status !== "PICK_CONFIRMED") throw new Error("피킹확정 상태의 발주만 출고할 수 있습니다.");

    for (const line of order.lines) {
      if (line.allocated_qty <= 0) continue;
      // 재고 부족(또는 0)이어도 출고를 막지 않음 — 당일 입고 후 바로 출고되는 크로스도킹 품목이 많음
      await client.query("UPDATE items SET qty = qty - $1, updated_at = now() WHERE sku = $2", [line.allocated_qty, line.sku]);
      await client.query(
        `INSERT INTO transactions (type, sku, name, qty, location, memo) VALUES ('OUT', $1, $2, $3, $4, $5)`,
        [line.sku, line.name, line.allocated_qty, line.location, `발주 ${order.order_no} 출고 (거래명세서 발행)`]
      );
    }
    await client.query(
      "UPDATE orders SET status = 'SHIPPED', invoice_issued = true, pms_status = '대기', completed_at = now() WHERE id = $1",
      [id]
    );
    await client.query("COMMIT");
    res.json({ ok: true });
  } catch (e) {
    await client.query("ROLLBACK");
    res.status(400).json({ error: e.message });
  } finally {
    client.release();
  }
});

// POST /orders/:id/cancel-ship
router.post("/:id/cancel-ship", async (req, res) => {
  const { id } = req.params;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const order = await getOrderWithLines(client, id);
    if (!order) throw new Error("발주를 찾을 수 없습니다.");
    if (order.status !== "SHIPPED") throw new Error("출고완료 상태의 발주만 취소할 수 있습니다.");
    if (order.pms_status === "전송완료") throw new Error("PMS 전송이 완료된 발주는 출고를 취소할 수 없습니다.");

    for (const line of order.lines) {
      if (line.allocated_qty <= 0) continue;
      await client.query("UPDATE items SET qty = qty + $1, updated_at = now() WHERE sku = $2", [line.allocated_qty, line.sku]);
      await client.query(
        `INSERT INTO transactions (type, sku, name, qty, location, memo) VALUES ('IN', $1, $2, $3, $4, $5)`,
        [line.sku, line.name, line.allocated_qty, line.location, `발주 ${order.order_no} 출고취소 재입고`]
      );
    }
    await client.query(
      "UPDATE orders SET status = 'PICK_CONFIRMED', invoice_issued = false, pms_status = NULL, completed_at = NULL WHERE id = $1",
      [id]
    );
    await client.query("COMMIT");
    res.json({ ok: true });
  } catch (e) {
    await client.query("ROLLBACK");
    res.status(400).json({ error: e.message });
  } finally {
    client.release();
  }
});

// POST /orders/:id/confirm-pms - 출고확정 (PMS 전송완료 처리)
router.post("/:id/confirm-pms", async (req, res) => {
  const { id } = req.params;
  try {
    const { rows } = await pool.query(
      "UPDATE orders SET status = 'DONE', pms_status = '전송완료' WHERE id = $1 AND status = 'SHIPPED' RETURNING *",
      [id]
    );
    if (rows.length === 0) return res.status(400).json({ error: "출고완료 상태의 발주만 PMS 전송 확정할 수 있습니다." });
    res.json({ order: rows[0] });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "PMS 전송 확정 중 오류가 발생했습니다." });
  }
});

// DELETE /orders/reset-all - 테스트 데이터 초기화 (모든 발주/라인/피킹지시서 삭제, 품목마스터/재고는 유지)
router.delete("/reset-all", requirePerm("delete"), async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("DELETE FROM picking_docs");
    await client.query("DELETE FROM order_lines");
    const r = await client.query("DELETE FROM orders");
    await client.query("COMMIT");
    await audit(req, "delete_all", "전체 발주", { deleted: r.rowCount });
    res.json({ ok: true });
  } catch (e) {
    await client.query("ROLLBACK");
    console.error(e);
    res.status(500).json({ error: "초기화 중 오류가 발생했습니다." });
  } finally {
    client.release();
  }
});

// DELETE /orders/by-date/:date/channel/:channel - 그 날짜의 그 채널 발주만 삭제 (예: GSFROZEN = GS 냉동)
router.delete("/by-date/:date/channel/:channel", requirePerm("delete"), async (req, res) => {
  const { date, channel } = req.params;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: "날짜 형식이 올바르지 않습니다 (YYYY-MM-DD)." });
  if (!/^[A-Z_]{2,20}$/.test(channel)) return res.status(400).json({ error: "채널 이름이 올바르지 않습니다." });
  try {
    const result = await pool.query("DELETE FROM orders WHERE order_date = $1 AND channel = $2", [date, channel]);
    await audit(req, "delete_date", `${date} ${channel}`, { date, channel, deleted: result.rowCount });
    res.json({ ok: true, deleted: result.rowCount });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "해당 날짜 삭제 중 오류가 발생했습니다." });
  }
});

// DELETE /orders/by-date/:date[?channel=EMART] - 특정 날짜(YYYY-MM-DD)의 발주만 삭제 (다른 날짜는 유지, 테스트 데이터 정리용)
router.delete("/by-date/:date", requirePerm("delete"), async (req, res) => {
  const { date } = req.params;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ error: "날짜 형식이 올바르지 않습니다 (YYYY-MM-DD)." });
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // ?channel=EMART 이면 이마트 발주만, 아니면 이마트·GS 냉동·이마트 냉동·세븐·BGF를 뺀 나머지(GS 일반)만 지운다 - 같은 날짜라도 서로 영향 없게 (세븐·BGF는 /channel/… 으로)
    const result =
      req.query.channel === "EMART"
        ? await client.query("DELETE FROM orders WHERE order_date = $1 AND channel = 'EMART'", [date])
        : await client.query("DELETE FROM orders WHERE order_date = $1 AND (channel IS NULL OR channel NOT IN ('EMART', 'GSFROZEN', 'EMARTFROZEN', 'SEVEN', 'SEVENFROZEN', 'BGF', 'BGFFROZEN', 'GSSUPER'))", [date]); // GS 냉동도 따로 지움
    await client.query("COMMIT");
    const ch = req.query.channel === "EMART" ? "EMART" : "GS";
    await audit(req, "delete_date", `${date} ${ch}`, { date, channel: ch, deleted: result.rowCount });
    res.json({ ok: true, deleted: result.rowCount });
  } catch (e) {
    await client.query("ROLLBACK");
    console.error(e);
    res.status(500).json({ error: "해당 날짜 삭제 중 오류가 발생했습니다." });
  } finally {
    client.release();
  }
});

module.exports = router;
