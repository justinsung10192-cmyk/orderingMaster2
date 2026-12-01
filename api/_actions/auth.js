// 動作：登入、首次設定（強制改密碼與姓名）、改密碼、Bootstrap
import { appError, sid, num, nextWeekLabel } from '../_lib/util.js';
import { findOne, updateRows, deleteRows, getClass, isPureBalanceMode, listStoresForClass, listRows, listRowsIn, getAppSetting } from '../_lib/db.js';
import { verifyPassword, createPassword, createSession, destroySession, bumpAuthVersion, DEFAULT_PASSWORD } from '../_lib/auth.js';
import { getVapidPublicKey } from '../_lib/push.js';
import { publicUser, publicOrder, loadOpenSessions, loadSessionWithMenu, publicSession } from '../_lib/serialize.js';

function cleanStudentNo(value) {
  return String(value || '').trim();
}

export const actions = {
  async getPublicConfig() {
    let className = '三年甲班';
    let pureBalanceMode = false;
    try {
      const classRow = await getClass('demo');
      className = classRow.name;
      pureBalanceMode = Boolean(classRow.pure_balance_mode);
    } catch (_) { /* 預設值 */ }
    return {
      appName: '班級訂餐管理系統',
      className,
      pureBalanceMode,
      vapidPublicKey: getVapidPublicKey(),
      defaultPasswordHint: true, // 首次登入前提示預設密碼
    };
  },

  async login(data) {
    const user = await findOne('users', { student_no: cleanStudentNo(data.studentNo) });
    if (!user) throw appError('INVALID_CREDENTIALS', '座號或密碼不正確。');
    if (user.is_disabled) throw appError('DISABLED', '此帳號已停用，請聯絡管理者。');
    if (!verifyPassword(user, String(data.password || ''))) throw appError('INVALID_CREDENTIALS', '座號或密碼不正確。');
    const token = await createSession(user);
    return { token, user: publicUser(user) };
  },

  // 首次登入：強制設定姓名與新密碼（僅在 must_change_password 狀態下允許，避免繞過「改密碼需舊密碼」）
  async completeSetup(data, ctx) {
    const studentName = String(data.studentName || '').trim();
    const password = String(data.password || '');
    if (!ctx.user.must_change_password) throw appError('FORBIDDEN', '請使用「修改密碼」功能，並輸入目前密碼。');
    if (!studentName) throw appError('INVALID_INPUT', '請填寫你的姓名。');
    if (!password || password.length < 8) throw appError('WEAK_PASSWORD', '密碼至少須為 8 個字元。');
    if (password === DEFAULT_PASSWORD) throw appError('WEAK_PASSWORD', '新密碼不可與預設密碼相同，請改用其他密碼。');

    const { salt, hash } = createPassword(password);
    await updateRows('users', { id: ctx.user.id }, {
      student_name: studentName,
      password_hash: hash,
      salt,
      must_change_password: false,
      updated_at: new Date().toISOString(),
    });
    const fresh = await findOne('users', { id: ctx.user.id });
    return { user: publicUser(fresh) };
  },

  // 修改個人姓名（登入後）
  async updateProfile(data, ctx) {
    const studentName = String(data.studentName || '').trim();
    if (!studentName) throw appError('INVALID_INPUT', '請填寫你的姓名。');
    if (studentName.length > 24) throw appError('INVALID_INPUT', '姓名過長，請在 24 字以內。');
    await updateRows('users', { id: ctx.user.id }, { student_name: studentName, updated_at: new Date().toISOString() });
    const fresh = await findOne('users', { id: ctx.user.id });
    return { user: publicUser(fresh) };
  },

  // 自願修改密碼（登入後）
  async changePassword(data, ctx) {
    const oldPassword = String(data.oldPassword || '');
    const newPassword = String(data.newPassword || '');
    if (!verifyPassword(ctx.user, oldPassword)) throw appError('INVALID_CREDENTIALS', '目前密碼不正確。');
    if (!newPassword || newPassword.length < 8) throw appError('WEAK_PASSWORD', '新密碼至少須為 8 個字元。');
    if (newPassword === DEFAULT_PASSWORD) throw appError('WEAK_PASSWORD', '新密碼不可與預設密碼相同，請改用其他密碼。');

    const { salt, hash } = createPassword(newPassword);
    await updateRows('users', { id: ctx.user.id }, { password_hash: hash, salt, updated_at: new Date().toISOString() });
    await deleteRows('auth_tokens', { user_id: ctx.user.id });

    const fresh = await findOne('users', { id: ctx.user.id });
    const token = await createSession(fresh);
    return { token, user: publicUser(fresh) };
  },

  async logout(_data, ctx) {
    await destroySession(ctx.token);
    return { ok: true };
  },

  // 輕量：只回傳目前登入者的最新資料＋班級設定（後台動作後更新 header 用，不重抓整包 bootstrap）
  async getMe(_data, ctx) {
    const [classRow, announcement] = await Promise.all([
      getClass(ctx.classId),
      getAppSetting(ctx.classId, 'announcement', ''),
    ]);
    return {
      user: publicUser(ctx.user),
      isAdmin: ctx.user.role === 'Admin',
      pureBalanceMode: Boolean(classRow.pure_balance_mode),
      announcement,
    };
  },

  // 登入後一次性載入所有需要的資料
  async getBootstrap(_data, ctx) {
    const user = ctx.user;
    const classId = user.class_id;
    const classRow = await getClass(classId);
    const pureBalanceMode = Boolean(classRow.pure_balance_mode);
    const voteWeek = nextWeekLabel();

    // 效能：把彼此獨立的查詢並行化，避免「一個等一個」的串列往返
    const [sessionData, storeRows, myVotes, allVotes, holidays, announcement] = await Promise.all([
      loadOpenSessions(user, { pureBalanceMode }),
      listStoresForClass(classId, { includeInactive: false }),
      listRows('votes', { classId, filters: { user_id: user.id, week_label: voteWeek } }),
      listRows('votes', { classId, filters: { week_label: voteWeek } }),
      listRows('holidays', { classId }),
      getAppSetting(classId, 'announcement', ''),
    ]);
    const { sessions, orders } = sessionData;
    const stores = storeRows.map((store) => ({
      storeId: sid(store.id),
      name: store.name,
      isActive: Boolean(store.is_active),
    }));
    const tally = {};
    allVotes.forEach((vote) => {
      tally[String(vote.store_id)] = (tally[String(vote.store_id)] || 0) + 1;
    });

    return {
      user: publicUser(user),
      isAdmin: user.role === 'Admin',
      pureBalanceMode,
      announcement,
      sessions,
      orders,
      stores,
      voteWeek,
      votesPerWeek: 3,
      myVotes: myVotes.map((vote) => String(vote.store_id)),
      voteTally: tally,
      holidays: holidays.map((holiday) => holiday.holiday_date),
    };
  },

  // 讀取單一場次詳情（含菜單）
  async getSession(data, ctx) {
    const session = await findOne('sessions', { id: Number(data.sessionId) }, ctx.classId);
    if (!session) throw appError('NOT_FOUND', '找不到場次。');
    if (!session.is_open && ctx.user.role !== 'Admin') throw appError('CLOSED', '此場次尚未開放。');
    // 並行：班級設定、店家＋菜單、既有訂單（三組互不依賴，減少往返）
    const [classRow, menuInfo, existingOrder] = await Promise.all([
      getClass(ctx.classId),
      loadSessionWithMenu(session),
      findOne('orders', { session_id: session.id, user_id: ctx.user.id }, ctx.classId),
    ]);
    const pureBalanceMode = Boolean(classRow.pure_balance_mode);
    return publicSession(session, menuInfo.storeName, menuInfo.menuItems, existingOrder, pureBalanceMode, ctx.user.wallet_balance);
  },
};
