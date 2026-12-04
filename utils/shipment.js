// 出货相关公共计算（orders.js / shipments.js 共用）

// 订单出货成本：优先使用「最终成本」(latest_cost)；未填时按（订单成本，未填则用订单金额）− 返利 现算
function effectiveCost(d) {
  const lc = parseFloat(d.latest_cost);
  if (!isNaN(lc)) return lc;
  const base = parseFloat(d.order_cost) > 0 ? parseFloat(d.order_cost) : parseFloat(d.recharge_full) || 0;
  return base - (parseFloat(d.rebate) || 0);
}

// 商品种类数量明细 [{name, quantity, unit}]（同一种类合并累加数量；unit 来自回收商品配置）
function sumCategoryCounts(orders, unitMap) {
  const m = new Map();
  for (const o of orders) {
    const name = String(o.data.category_name || '未分类').trim() || '未分类';
    const qty = parseFloat(o.data.quantity) || 0;
    m.set(name, (m.get(name) || 0) + qty);
  }
  return [...m.entries()].map(([name, quantity]) => ({
    name,
    quantity: Math.round(quantity * 100) / 100,
    unit: (unitMap && unitMap.get(name)) || '',
  }));
}

module.exports = { effectiveCost, sumCategoryCounts };
