// 出货记录路由（需登录）：出货列表 + 出货详情（关联订单快照）+ 回款拆分 + 退单管理
const express = require('express');
const pool = require('../db');
const { authRequired } = require('../middleware/auth');
const { effectiveCost, sumCategoryCounts } = require('../utils/shipment');

const router = express.Router();
router.use(authRequired);

// 家庭范围兜底值
const scopeOf = (req) => req.familyScope || '00000000-0000-0000-0000-000000000000';
// 两位小数
const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
// 回款金额校验：数字且 >= 0，空/null 表示清空，非法返回 NaN
function toAmt(v) {
  if (v === null || v === '' || v === undefined) return null;
  const n = Number(v);
  if (isNaN(n) || n < 0) return NaN;
  return Math.round(n * 100) / 100;
}
// 回款基准：本金/利润款两笔都未填时按「总回收」预估，任一笔填了用两笔合计
function paidBase(principal, profit, fallbackRecovered) {
  if (principal === null && profit === null) return Number(fallbackRecovered) || 0;
  return round2((Number(principal) || 0) + (Number(profit) || 0));
}

// GET /api/shipments?express_no=&date_from=&date_to=&page=&pageSize=
router.get('/', async (req, res) => {
  try {
    const { express_no, date_from, date_to } = req.query;
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const pageSize = Math.min(10000, Math.max(1, parseInt(req.query.pageSize) || 20));

    const where = ['s.family_id = $1'];
    const params = [req.familyScope || '00000000-0000-0000-0000-000000000000'];
    if (express_no) {
      params.push(`%${String(express_no).trim()}%`);
      where.push(`s.express_no ILIKE $${params.length}`);
    }
    if (date_from) {
      params.push(`${date_from} 00:00:00`);
      where.push(`s.created_at >= $${params.length}`);
    }
    if (date_to) {
      params.push(`${date_to} 23:59:59`);
      where.push(`s.created_at <= $${params.length}`);
    }
    const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';

    const countRes = await pool.query(`SELECT COUNT(*) AS total FROM shipments s ${whereSql}`, params);
    const total = Number(countRes.rows[0].total);

    // 合计（当前筛选下的全部记录，非当前页）：回款两笔/快递费/订单数/成本/回收/利润/代收
    const sumRes = await pool.query(
      `SELECT COALESCE(SUM(COALESCE(s.paid_principal, 0) + COALESCE(s.paid_profit, 0)), 0) AS actual_amount,
              COALESCE(SUM(s.express_fee), 0) AS express_fee,
              COALESCE(SUM(s.order_count), 0) AS order_count,
              COALESCE(SUM(s.total_cost), 0) AS total_cost,
              COALESCE(SUM(s.total_recovered), 0) AS total_recovered,
              COALESCE(SUM(s.total_profit), 0) AS total_profit,
              COALESCE(SUM(s.proxy_cost), 0) AS proxy_cost,
              COALESCE(SUM(s.proxy_recovered), 0) AS proxy_recovered,
              COALESCE(SUM(s.proxy_profit), 0) AS proxy_profit
       FROM shipments s ${whereSql}`,
      params
    );
    const sum = sumRes.rows[0];

    params.push(pageSize, (page - 1) * pageSize);
    const { rows } = await pool.query(
      `SELECT s.* FROM shipments s ${whereSql}
       ORDER BY s.created_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    res.json({ code: 0, data: { list: rows, total, page, pageSize, sums: sum } });
  } catch (err) {
    console.error('查询出货记录失败:', err.message);
    res.status(500).json({ code: 500, msg: '服务器内部错误' });
  }
});

// GET /api/shipments/:id  出货详情（含关联订单快照）
router.get('/:id', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM shipments WHERE id = $1 AND family_id = $2', [
      req.params.id,
      req.familyScope || '00000000-0000-0000-0000-000000000000',
    ]);
    if (rows.length === 0) {
      return res.status(404).json({ code: 404, msg: '出货记录不存在' });
    }
    const shipment = rows[0];
    const { rows: orders } = await pool.query(
      `SELECT so.id, so.order_id, so.data, so.refunded,
              o.created_by, u.name AS created_by_name, o.status AS order_status
       FROM shipment_orders so
       LEFT JOIN orders o ON o.id = so.order_id
       LEFT JOIN users u ON u.id = o.created_by
       WHERE so.shipment_id = $1`,
      [req.params.id]
    );
    res.json({ code: 0, data: { shipment, orders } });
  } catch (err) {
    console.error('查询出货详情失败:', err.message);
    res.status(500).json({ code: 500, msg: '服务器内部错误' });
  }
});

// PUT /api/shipments/:id/payment  修改回款信息（发货时不填，回款后在出货记录里标记）
// { payment_received?: boolean, principal?: number|null, profit?: number|null, actual_amount?: number|null(旧参数，视作本金一笔) }
// 回款拆两笔：paid_principal 本金 + paid_profit 利润款（商家分开给或一起给，一起给可只填一笔）
// actual_amount 为两笔合计的冗余展示列（后端自动同步）
// 利润口径：利润 = (本金 + 利润款) - 总成本 - 快递费
router.put('/:id/payment', async (req, res) => {
  try {
    const { payment_received, principal, profit, actual_amount } = req.body || {};
    const hasPrincipal = principal !== undefined || actual_amount !== undefined;
    if (payment_received === undefined && !hasPrincipal && profit === undefined) {
      return res.status(400).json({ code: 400, msg: '请提供要修改的回款信息' });
    }
    const scope = scopeOf(req);
    const { rows: cur } = await pool.query(
      'SELECT payment_received, paid_principal, paid_profit, total_recovered, total_cost, express_fee FROM shipments WHERE id = $1 AND family_id = $2',
      [req.params.id, scope]
    );
    if (cur.length === 0) return res.status(404).json({ code: 404, msg: '出货记录不存在' });
    const old = cur[0];

    // 本金/利润款：未传则保持原值；actual_amount 旧参数视作本金一笔
    const newPrincipal = toAmt(hasPrincipal ? (principal !== undefined ? principal : actual_amount) : old.paid_principal);
    const newProfit = toAmt(profit !== undefined ? profit : old.paid_profit);
    if (Number.isNaN(newPrincipal)) return res.status(400).json({ code: 400, msg: '本金回款金额不正确' });
    if (Number.isNaN(newProfit)) return res.status(400).json({ code: 400, msg: '利润款回款金额不正确' });

    const actual = newPrincipal === null && newProfit === null ? null : paidBase(newPrincipal, newProfit, 0);
    const total_profit = round2(paidBase(newPrincipal, newProfit, old.total_recovered) - old.total_cost - old.express_fee);
    const paidFlag = payment_received === undefined ? old.payment_received : payment_received === true;

    const { rows } = await pool.query(
      `UPDATE shipments
       SET payment_received = $1, paid_principal = $2, paid_profit = $3, actual_amount = $4,
           total_profit = $5
       WHERE id = $6 AND family_id = $7
       RETURNING id, payment_received, paid_principal, paid_profit, actual_amount, total_profit`,
      [paidFlag, newPrincipal, newProfit, actual, total_profit, req.params.id, scope]
    );
    res.json({ code: 0, msg: '修改成功', data: rows[0] });
  } catch (err) {
    console.error('修改回款信息失败:', err.message);
    res.status(500).json({ code: 500, msg: '服务器内部错误' });
  }
});

// PUT /api/shipments/:id/fee  修改快递费（总利润联动重算 = 本金 + 利润款 - 总成本 - 快递费）
router.put('/:id/fee', async (req, res) => {
  try {
    const fee = Number(req.body?.express_fee);
    if (isNaN(fee) || fee < 0) {
      return res.status(400).json({ code: 400, msg: '快递费金额不正确' });
    }
    const feeVal = Math.round(fee * 100) / 100;
    const { rows } = await pool.query(
      `UPDATE shipments
       SET express_fee = $1,
           total_profit = ROUND(CASE WHEN paid_principal IS NULL AND paid_profit IS NULL THEN total_recovered
                                     ELSE COALESCE(paid_principal, 0) + COALESCE(paid_profit, 0) END
                               - total_cost - $1, 2)
       WHERE id = $2 AND family_id = $3
       RETURNING id, express_fee, total_profit`,
      [feeVal, req.params.id, scopeOf(req)]
    );
    if (rows.length === 0) return res.status(404).json({ code: 404, msg: '出货记录不存在' });
    res.json({ code: 0, msg: '修改成功', data: rows[0] });
  } catch (err) {
    console.error('修改快递费失败:', err.message);
    res.status(500).json({ code: 500, msg: '服务器内部错误' });
  }
});

// PUT /api/shipments/:id/info  修改出货信息（快递公司/快递单号/出货商家/备注/快递费/回款信息）
// 编辑弹窗统一入口：快递费或回款变动时总利润重算 = (本金 + 利润款) - 总成本 - 快递费
router.put('/:id/info', async (req, res) => {
  try {
    const scope = scopeOf(req);
    const { rows: cur } = await pool.query('SELECT * FROM shipments WHERE id = $1 AND family_id = $2', [
      req.params.id,
      scope,
    ]);
    if (cur.length === 0) return res.status(404).json({ code: 404, msg: '出货记录不存在' });
    const old = cur[0];
    const body = req.body || {};

    // 文本字段：快递公司/快递单号/出货商家/备注
    const next = {
      express_company: old.express_company,
      express_no: old.express_no,
      shipper: old.shipper,
      remark: old.remark,
    };
    for (const key of Object.keys(next)) {
      if (body[key] !== undefined) next[key] = String(body[key]).trim();
    }

    // 快递费：数字校验，未传保持原值
    let express_fee = old.express_fee;
    if (body.express_fee !== undefined) {
      const fee = Number(body.express_fee);
      if (isNaN(fee) || fee < 0) return res.status(400).json({ code: 400, msg: '快递费金额不正确' });
      express_fee = Math.round(fee * 100) / 100;
    }

    // 是否回款
    const payment_received = body.payment_received === undefined ? old.payment_received : body.payment_received === true;

    // 回款拆两笔：principal 本金 / profit 利润款（null 清空；actual_amount 旧参数视作本金一笔）
    const hasPrincipal = body.principal !== undefined || body.actual_amount !== undefined;
    const newPrincipal = toAmt(hasPrincipal ? (body.principal !== undefined ? body.principal : body.actual_amount) : old.paid_principal);
    const newProfit = toAmt(body.profit !== undefined ? body.profit : old.paid_profit);
    if (Number.isNaN(newPrincipal)) return res.status(400).json({ code: 400, msg: '本金回款金额不正确' });
    if (Number.isNaN(newProfit)) return res.status(400).json({ code: 400, msg: '利润款回款金额不正确' });
    const paidTotal = round2((newPrincipal || 0) + (newProfit || 0));
    const actual_amount = newPrincipal === null && newProfit === null ? null : paidTotal;

    // 利润统一重算：两笔都未填按总回收预估，否则按回款合计 - 总成本 - 快递费
    const total_profit = round2(paidBase(newPrincipal, newProfit, old.total_recovered) - old.total_cost - express_fee);

    const { rows } = await pool.query(
      `UPDATE shipments
       SET express_company = $1, express_no = $2, shipper = $3, remark = $4,
           express_fee = $5, payment_received = $6,
           paid_principal = $7, paid_profit = $8, actual_amount = $9, total_profit = $10
       WHERE id = $11 AND family_id = $12
       RETURNING *`,
      [
        next.express_company, next.express_no, next.shipper, next.remark,
        express_fee, payment_received,
        newPrincipal, newProfit, actual_amount, total_profit,
        req.params.id, scope,
      ]
    );
    res.json({ code: 0, msg: '修改成功', data: rows[0] });
  } catch (err) {
    console.error('修改出货信息失败:', err.message);
    res.status(500).json({ code: 500, msg: '服务器内部错误' });
  }
});

// PUT /api/shipments/:id/order-lines/:lineId  出货订单管理：标记退单 / 取消退单
// { refunded: boolean }
// 退单：快照标记 refunded，出货单的成本/回收/代收/订单数/商品明细/利润重算（扣除该笔），订单状态改为 refunded
router.put('/:id/order-lines/:lineId', async (req, res) => {
  const client = await pool.connect();
  try {
    const refunded = req.body?.refunded === true;
    const scope = scopeOf(req);
    await client.query('BEGIN');
    const { rows: shipRows } = await client.query(
      'SELECT * FROM shipments WHERE id = $1 AND family_id = $2 FOR UPDATE',
      [req.params.id, scope]
    );
    if (shipRows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ code: 404, msg: '出货记录不存在' });
    }
    const { rows: lineRows } = await client.query(
      'SELECT * FROM shipment_orders WHERE id = $1 AND shipment_id = $2',
      [req.params.lineId, req.params.id]
    );
    if (lineRows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ code: 404, msg: '出货订单不存在' });
    }
    if (lineRows[0].refunded === refunded) {
      await client.query('COMMIT');
      return res.json({ code: 0, msg: refunded ? '该订单已是退单状态' : '该订单未退单', data: shipRows[0] });
    }

    await client.query('UPDATE shipment_orders SET refunded = $1 WHERE id = $2', [refunded, req.params.lineId]);

    // 重算出货单：仅未退单的快照参与合计
    const { rows: activeLines } = await client.query(
      'SELECT data FROM shipment_orders WHERE shipment_id = $1 AND refunded = false',
      [req.params.id]
    );
    let totalCost = 0;
    let totalRecovered = 0;
    let proxyCost = 0;
    let proxyRecovered = 0;
    for (const l of activeLines) {
      const isProxy = l.data.is_proxy === '1' || l.data.is_proxy === true;
      const cost = effectiveCost(l.data);
      const rec = parseFloat(l.data.recycle_amount) || 0;
      if (isProxy) {
        proxyCost += cost;
        proxyRecovered += rec;
      } else {
        totalCost += cost;
        totalRecovered += rec;
      }
    }
    totalCost = round2(totalCost);
    totalRecovered = round2(totalRecovered);
    proxyCost = round2(proxyCost);
    proxyRecovered = round2(proxyRecovered);
    const proxyProfit = round2(proxyRecovered - proxyCost);

    // 商品种类数量明细重算（单位来自回收商品配置）
    const { rows: unitRows } = await client.query('SELECT name, unit FROM recycle_items WHERE family_id = $1', [scope]);
    const counts = sumCategoryCounts(activeLines, new Map(unitRows.map((r) => [r.name, r.unit])));

    // 利润 = 回款基准（两笔都未填按新总回收预估）- 新总成本 - 快递费
    const ship = shipRows[0];
    const totalProfit = round2(
      paidBase(ship.paid_principal, ship.paid_profit, totalRecovered) - totalCost - (Number(ship.express_fee) || 0)
    );

    const { rows: updated } = await client.query(
      `UPDATE shipments
       SET total_cost = $1, total_recovered = $2, total_profit = $3, order_count = $4,
           category_counts = $5, proxy_cost = $6, proxy_recovered = $7, proxy_profit = $8
       WHERE id = $9 RETURNING *`,
      [
        totalCost, totalRecovered, totalProfit, activeLines.length,
        JSON.stringify(counts), proxyCost, proxyRecovered, proxyProfit,
        req.params.id,
      ]
    );

    // 订单状态联动：退单 → refunded；取消退单 → 恢复已出库
    if (lineRows[0].order_id) {
      await client.query(
        `UPDATE orders SET status = $1, updated_at = NOW() WHERE id = $2`,
        [refunded ? 'refunded' : 'shipped', lineRows[0].order_id]
      );
    }
    await client.query('COMMIT');
    res.json({
      code: 0,
      msg: refunded ? '已标记退单，出货单已扣除该订单成本' : '已取消退单，出货单已恢复该订单成本',
      data: updated[0],
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('退单操作失败:', err.message);
    res.status(500).json({ code: 500, msg: '服务器内部错误' });
  } finally {
    client.release();
  }
});

module.exports = router;
