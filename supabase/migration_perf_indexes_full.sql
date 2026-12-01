-- ============================================================================
-- 資料庫效能索引 — 完整整合版（純加法、可重複執行、絕不刪除任何資料）
-- ----------------------------------------------------------------------------
-- 本檔整合 v1 + v2 所有「缺失的查詢索引」，對應目前各熱路徑查詢。
-- 在 Supabase「SQL Editor」整段貼上執行即可；重複執行安全（IF NOT EXISTS）。
-- 若你已分別執行過 v1/v2，直接執行本檔也不會有任何副作用。
-- ============================================================================

-- ===== 登入／查帳（users） =====
create index if not exists idx_users_student_no on public.users (student_no);
create index if not exists idx_users_seat_no    on public.users (seat_no);

-- ===== 菜單（menu_items） =====
-- 依店家載入（listMenuItemsForStore / listMenuItemsForStores）
create index if not exists idx_menu_items_class_store on public.menu_items (class_id, store_id);
-- 精準載入（listMenuItemsForStoresAndDates：class_id + store_id + menu_date）
create index if not exists idx_menu_items_class_store_date on public.menu_items (class_id, store_id, menu_date);
-- 每日菜單依月份（adminGetDailyMenus：class_id + menu_date 範圍查詢）
create index if not exists idx_menu_items_class_date on public.menu_items (class_id, menu_date);

-- ===== 場次（sessions） =====
-- 啟動熱路徑（loadOpenSessions：class_id + is_deleted + order_date）
create index if not exists idx_sessions_class_deleted_date on public.sessions (class_id, is_deleted, order_date);

-- ===== 訂單（orders） =====
-- 個人未刪除訂單（resolveContext：class_id + user_id + is_deleted）
create index if not exists idx_orders_class_user_deleted on public.orders (class_id, user_id, is_deleted);
-- 單日彙總（loadDaySummary：class_id + session_id）
create index if not exists idx_orders_class_session on public.orders (class_id, session_id);
-- 歷程記錄（adminGetActivityLog：class_id 依 updated_at 排序取 limit）
create index if not exists idx_orders_class_updated on public.orders (class_id, updated_at desc);

-- ===== 交易（transactions） =====
-- 退款/取消場次的冪等檢查（fn_delete_session_and_refund 以 order_id 查 transactions）
create index if not exists idx_transactions_order on public.transactions (order_id);

-- ===== 登入 Token / 推播 =====
create index if not exists idx_auth_tokens_user on public.auth_tokens (user_id);
create index if not exists idx_push_subs_class on public.push_subscriptions (class_id);
create index if not exists idx_push_subs_user  on public.push_subscriptions (user_id);

-- ============================================================================
-- 完成。以上皆為「新增」索引，不影響既有資料與查詢結果。
-- 驗證是否建立成功：
--   select tablename, indexname from pg_indexes
--   where schemaname='public' and indexname like 'idx_%'
--   order by tablename, indexname;
-- ============================================================================
