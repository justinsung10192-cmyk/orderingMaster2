// 序列化層：把資料庫列轉成前端 JSON（所有 id 字串化）
import { sid, num, round2, todayString } from './util.js';
import { supabase, findOne, listRowsIn, listMenuItemsForStoresAndDates } from './db.js';

// 安全取出訂單品項（items 可能為陣列，也可能是舊資料的 JSON 字串）
export function orderItems(order) {
  const raw = order?.items;
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try { const parsed = JSON.parse(raw); return Array.isArray(parsed) ? parsed : []; } catch (_) { return []; }
  }
  return [];
}

export function publicUser(user) {
  return {
    id: sid(user.id),
    name: user.student_name,
    studentName: user.student_name,
    studentNo: user.student_no,
    seatNo: user.seat_no,
    email: user.email || '',
    role: user.role,
    walletBalance: num(user.wallet_balance),
    mustChangePassword: Boolean(user.must_change_password),
    isDisabled: Boolean(user.is_disabled),
    dutyExempt: Boolean(user.duty_exempt),
  };
}

export function itemNameOf(order) {
  const items = orderItems(order);
  if (!items.length) return '（無餐點）';
  const label = (item) => `${Number(item.quantity) > 1 ? `${Number(item.quantity)}×` : ''}${item.itemName || ''}`;
  return items.map(label).join('、');
}

export function selectedOptionsOf(order) {
  const items = orderItems(order);
  if (items.length !== 1) return [];
  return (items[0].options || []).map((option) => ({ name: option.name, price: num(option.price) }));
}

// 完整訂單明細：每一列都包含品項、數量與其客製選項（供核銷條列式顯示，多品項不遺漏選項）
export function orderLinesOf(order) {
  return orderItems(order).map((item) => ({
    name: item.itemName || '',
    quantity: num(item.quantity),
    unitPrice: num(item.unitPrice),
    options: (item.options || []).map((option) => ({ name: option.name, price: num(option.price) })),
  }));
}

export function outstandingOf(order) {
  if (order.payment_status === 'PaidWallet' || order.payment_status === 'PaidCash') return 0;
  return round2(num(order.total_price) - num(order.prior_paid));
}

export function publicOrder(order) {
  return {
    orderId: sid(order.id),
    sessionId: sid(order.session_id),
    items: orderItems(order).map((item) => ({
      itemId: sid(item.itemId),
      itemName: item.itemName,
      quantity: num(item.quantity),
      unitPrice: num(item.unitPrice),
      options: (item.options || []).map((option) => ({ name: option.name, price: num(option.price) })),
    })),
    totalPrice: num(order.total_price),
    priorPaid: num(order.prior_paid),
    treatCovered: num(order.treat_covered),
    paymentStatus: order.payment_status,
    pickupStatus: order.pickup_status,
    note: order.note || '',
    createdAt: order.created_at,
  };
}

// 由資料庫重新計算訂單金額（不信任前端傳來的金額）
// menuItems: [{itemId, name, price, options:[{name,price}]}]
// selections: [{itemId, quantity, optionIndexes:[number]}]
export function computeOrderItems(menuItems, selections) {
  if (!Array.isArray(selections) || !selections.length) throw new Error('請至少選擇一項餐點。');
  if (selections.length > 20) throw new Error('單次最多可選擇 20 項餐點。');
  const byId = new Map(menuItems.map((item) => [String(item.itemId), item]));
  const used = new Set();
  const items = selections.map((selection) => {
    const itemId = String(selection?.itemId || '');
    const quantity = Number(selection?.quantity);
    const item = byId.get(itemId);
    if (!item) throw new Error('餐點資料不正確。');
    if (used.has(itemId)) throw new Error('相同餐點請直接調整數量。');
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) throw new Error('每項餐點數量須為 1–99。');
    used.add(itemId);
    const optionIndexes = Array.isArray(selection?.optionIndexes) ? selection.optionIndexes.map(Number) : [];
    if (new Set(optionIndexes).size !== optionIndexes.length) throw new Error('客製選項不可重複選擇。');
    const options = Array.isArray(item.options) ? item.options : [];
    // 必選群組：每組必須恰好選擇一項
    const requiredGroups = new Map();
    options.forEach((option, idx) => {
      if (option && option.required && option.group) {
        if (!requiredGroups.has(option.group)) requiredGroups.set(option.group, []);
        requiredGroups.get(option.group).push(idx);
      }
    });
    for (const [group, idxs] of requiredGroups) {
      const picked = idxs.filter((idx) => optionIndexes.includes(idx)).length;
      if (picked !== 1) throw new Error(`「${item.name}」的必選選項「${group}」請擇一。`);
    }
    const chosen = optionIndexes.map((idx) => {
      const option = options[idx];
      if (!option) throw new Error('客製選項資料不正確。');
      return { name: option.name, price: num(option.price) };
    });
    const unitPrice = round2(num(item.price) + chosen.reduce((sum, option) => sum + option.price, 0));
    if (unitPrice < 0) throw new Error('餐點金額不正確。');
    return {
      itemId,
      itemName: item.dish ? `${item.name}（${item.dish}）` : item.name,
      quantity,
      unitPrice,
      lineTotal: round2(unitPrice * quantity),
      options: chosen,
    };
  });
  return {
    items,
    totalQuantity: items.reduce((sum, item) => sum + item.quantity, 0),
    total: round2(items.reduce((sum, item) => sum + item.lineTotal, 0)),
  };
}

export async function loadSessionWithMenu(session) {
  // 並行：店家與菜單互不依賴（只撈「一般＋該場次日期」品項，不撈整家店所有月份）
  const [store, rawMenuItems] = await Promise.all([
    findOne('stores', { id: session.store_id }, session.class_id),
    listMenuItemsForStoresAndDates(session.class_id, [session.store_id], [session.order_date], { includeInactive: false }),
  ]);
  const menuItems = rawMenuItems
    .filter((item) => !item.menu_date || item.menu_date === '1970-01-01' || item.menu_date === session.order_date);
  return {
    session,
    storeName: store?.name || '未命名店家',
    menuItems: menuItems.map((item) => ({
      itemId: sid(item.id),
      name: item.name,
      dish: item.dish || '',
      vegetarian: Boolean(item.is_vegetarian),
      price: num(item.price),
      options: (Array.isArray(item.options) ? item.options : []).map((option, index) => ({
        index,
        name: option.name,
        price: num(option.price),
        required: Boolean(option.required),
        group: String(option.group || ''),
      })),
    })),
  };
}

export function publicSession(session, storeName, menuItems, existingOrder, pureBalanceMode, walletBalance) {
  return {
    sessionId: sid(session.id),
    storeId: sid(session.store_id),
    storeName,
    orderDate: session.order_date,
    cutoffTime: session.cutoff_time,
    weekLabel: session.week_label || '',
    isOpen: Boolean(session.is_open),
    isTreat: Boolean(session.is_treat),
    treatCap: num(session.treat_cap),
    treatUsed: num(session.treat_used),
    treatRemaining: Math.max(0, num(session.treat_cap) - num(session.treat_used)),
    pureBalanceMode,
    walletBalance: num(walletBalance),
    menuItems,
    existingOrder: existingOrder ? publicOrder(existingOrder) : null,
  };
}

// 讀取使用者可見的場次（今天與未來；已截止但已有訂單者仍顯示以便查看）
export async function loadOpenSessions(user, { pureBalanceMode = false } = {}) {
  const classId = user.class_id;
  // 只選用得到的欄位 + 資料庫端排除已刪除，減少回傳量
  const { data: rawSessions, error } = await supabase
    .from('sessions')
    .select('id, store_id, order_date, cutoff_time, week_label, is_open, is_treat, treat_cap, treat_used')
    .eq('class_id', classId)
    .eq('is_deleted', false)
    .gte('order_date', todayString())
    .order('order_date', { ascending: true })
    .order('cutoff_time', { ascending: true });
  if (error) throw new Error('讀取場次失敗。');
  const sessions = rawSessions || [];

  // 批次載入訂單、店家、菜單（三者互不依賴，一次並行，避免 N+1 且減少往返）。
  // 菜單只撈「一般品項＋這些場次日期」的品項，避免把整家店所有月份的每日菜單都撈回。
  const storeIds = [...new Set(sessions.map((session) => session.store_id))];
  const sessionIds = sessions.map((session) => session.id);
  const orderDates = [...new Set(sessions.map((session) => session.order_date))];
  // 訂單只撈「自己」的（而非該場次所有人再過濾），大幅降低每次 bootstrap 的資料量
  const [ordersResult, stores, allMenuItems] = await Promise.all([
    sessionIds.length
      ? supabase.from('orders').select('*').in('session_id', sessionIds).eq('class_id', classId).eq('user_id', user.id)
      : null,
    storeIds.length ? listRowsIn('stores', 'id', storeIds, { classId }) : [],
    storeIds.length ? listMenuItemsForStoresAndDates(classId, storeIds, orderDates, { includeInactive: false }) : [],
  ]);
  if (ordersResult && ordersResult.error) throw new Error('讀取訂單失敗。');
  const userOrders = (ordersResult && ordersResult.data) || [];
  const orderBySession = new Map(userOrders.map((order) => [String(order.session_id), order]));
  const storeById = new Map(stores.map((store) => [String(store.id), store]));
  const menuByStore = new Map();
  for (const item of allMenuItems) {
    if (!menuByStore.has(String(item.store_id))) menuByStore.set(String(item.store_id), []);
    menuByStore.get(String(item.store_id)).push(item);
  }

  const result = [];
  for (const session of sessions) {
    if (!session.is_open) continue; // 草稿場次學生不可見
    const existingOrder = orderBySession.get(String(session.id)) || null;
    const cutoffPassed = new Date(session.cutoff_time).getTime() < Date.now();
    if (cutoffPassed && !existingOrder) continue;
    const store = storeById.get(String(session.store_id));
    const menuItems = (menuByStore.get(String(session.store_id)) || [])
      .filter((item) => !item.menu_date || item.menu_date === '1970-01-01' || item.menu_date === session.order_date)
      .map((item) => ({
        itemId: sid(item.id),
        name: item.name,
        dish: item.dish || '',
        vegetarian: Boolean(item.is_vegetarian),
        price: num(item.price),
        options: (Array.isArray(item.options) ? item.options : []).map((option, index) => ({ index, name: option.name, price: num(option.price), required: Boolean(option.required), group: String(option.group || '') })),
      }));
    result.push(publicSession(session, store?.name || '未命名店家', menuItems, existingOrder, pureBalanceMode, user.wallet_balance));
  }
  return { sessions: result, orders: userOrders.map(publicOrder) };
}

// 管理員儀表板用的扁平訂單列
export function dashboardOrderRow(order, session, storeName, user) {
  return {
    orderId: sid(order.id),
    sessionId: sid(order.session_id),
    userId: user ? sid(user.id) : '',
    orderDate: session.order_date,
    storeName,
    seatNo: user ? user.seat_no : '',
    studentName: user ? user.student_name : '已刪除帳號',
    studentNo: user ? user.student_no : '',
    itemName: itemNameOf(order),
    selectedOptions: selectedOptionsOf(order),
    note: order.note || '',
    totalPrice: num(order.total_price),
    paymentStatus: order.payment_status,
    pickupStatus: order.pickup_status,
    outstandingAmount: outstandingOf(order),
  };
}
