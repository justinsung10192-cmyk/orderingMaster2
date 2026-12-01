-- ============================================================================
-- 資料庫效能優化遷移 v2（純加法、可重複執行、絕不刪除任何資料）
-- ----------------------------------------------------------------------------
-- 補上 v1 之後仍缺少的「複合索引」，對應新的精準查詢熱路徑。
-- 在 Supabase「SQL Editor」整段貼上執行即可（與 v1 不衝突）。
-- ============================================================================

-- 1) 菜單精準載入：listMenuItemsForStoresAndDates 以 class_id + store_id + menu_date 查詢
--    （原 idx_menu_items_class_store 只有 class_id + store_id，缺 menu_date）
create index if not exists idx_menu_items_class_store_date
  on public.menu_items (class_id, store_id, menu_date);

-- 1b) 每日菜單依月份查詢：adminGetDailyMenus 以 class_id + menu_date 範圍查詢
--     （v2 的 (class_id, store_id, menu_date) 因 store_id 夾在中間，無法服務此範圍查詢）
create index if not exists idx_menu_items_class_date
  on public.menu_items (class_id, menu_date);

-- 2) 核銷／啟動查「個人未刪除訂單」：resolveContext、loadOpenSessions 以 class_id + user_id + is_deleted 查詢
create index if not exists idx_orders_class_user_deleted
  on public.orders (class_id, user_id, is_deleted);

-- 3) 啟動熱路徑場次：loadOpenSessions 以 class_id + is_deleted + order_date 查詢
--    （原 idx_sessions_class_date 只有 class_id + order_date，缺 is_deleted 前置）
create index if not exists idx_sessions_class_deleted_date
  on public.sessions (class_id, is_deleted, order_date);

-- 4) 單日彙總（儀表板）：loadDaySummary 以 class_id + session_id 查詢訂單
create index if not exists idx_orders_class_session
  on public.orders (class_id, session_id);

-- ============================================================================
-- 完成。以上皆為「新增」索引，不影響既有資料與查詢結果。
-- 若要確認索引已建立，可執行：
--   select tablename, indexname from pg_indexes
--   where schemaname='public' and indexname like 'idx_%'
--   order by tablename, indexname;
-- ============================================================================
