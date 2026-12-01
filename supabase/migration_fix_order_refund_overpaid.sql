-- ============================================================================
-- 修復：使用者自行改單（降低金額）時，已繳金額的差額未退還
-- ----------------------------------------------------------------------------
-- 根因：fn_settle_order 在「現金已繳」的舊單上改單時，會把 prior_paid 截斷到新總價，
--       多繳的現金差額被默默丟掉，既未退回錢包也未留下記錄。
-- 修正：計算出溢繳金額（新 prior_paid 超過新總價的部分）後，退回使用者錢包，
--       並寫入 transactions 作為「改單溢繳退回錢包」。
-- 本檔可重複執行（CREATE OR REPLACE FUNCTION），不刪任何資料。
-- 在 Supabase「SQL Editor」整段貼上執行即可。
-- ============================================================================

create or replace function public.fn_settle_order(
  p_class_id text,
  p_user_id bigint,
  p_session_id bigint,
  p_total numeric,
  p_wallet_paid numeric,
  p_cash_outstanding numeric,
  p_pure_mode boolean default false,
  p_prior_paid numeric default 0,
  p_order_id bigint default null,
  p_items jsonb default '[]',
  p_note text default '',
  p_treat_covered numeric default 0
) returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_balance numeric;
  v_status text;
  v_order_id bigint;
  v_wallet_paid numeric := 0;
  v_old_prior_paid numeric := 0;
  v_old_treat_covered numeric := 0;
  v_cash_paid numeric := 0;
  v_new_prior_paid numeric;
  v_new_cash_outstanding numeric;
  v_treat_covered numeric := 0;
  v_is_treat boolean := false;
  v_cap numeric := 0;
  v_used numeric := 0;
  v_remaining numeric;
  v_overpaid numeric := 0;
begin
  select wallet_balance into v_balance
  from users where id = p_user_id and class_id = p_class_id
  for update;
  if v_balance is null then
    raise exception 'USER_NOT_FOUND';
  end if;

  -- 場次請客資訊（若尚未執行 v3.2 遷移，這些欄位不存在，此處用 try 語法防護）
  begin
    select coalesce(is_treat, false), coalesce(treat_cap, 0), coalesce(treat_used, 0)
    into v_is_treat, v_cap, v_used
    from sessions where id = p_session_id and class_id = p_class_id
    for update;
  exception when undefined_column then
    v_is_treat := false; v_cap := 0; v_used := 0;
  end;

  -- 更新訂單：鎖定訂單列並讀取資料庫內的 wallet_paid/prior_paid/treat_covered
  if p_order_id is not null then
    select wallet_paid, coalesce(prior_paid, 0), coalesce(treat_covered, 0)
    into v_wallet_paid, v_old_prior_paid, v_old_treat_covered
    from orders
    where id = p_order_id and user_id = p_user_id and class_id = p_class_id
    for update;
    if v_wallet_paid is null then
      raise exception 'ORDER_NOT_FOUND';
    end if;
    -- 釋放舊請客額度
    if v_old_treat_covered > 0 and v_is_treat then
      update sessions set treat_used = greatest(0, treat_used - v_old_treat_covered) where id = p_session_id;
      v_used := greatest(0, v_used - v_old_treat_covered);
    end if;
  end if;

  -- 舊單已繳現金（先繳的現金不能因為改單而消失）
  v_cash_paid := v_old_prior_paid - v_wallet_paid - v_old_treat_covered;
  if v_cash_paid < 0 then v_cash_paid := 0; end if;

  -- 請客場次：免費額度 = min(需求, 剩餘額度, 訂單總額)
  if v_is_treat and v_cap > 0 then
    v_remaining := greatest(0, v_cap - v_used);
    v_treat_covered := least(coalesce(p_treat_covered, 0), v_remaining, p_total);
    if v_treat_covered < 0 then v_treat_covered := 0; end if;
    if v_treat_covered > 0 then
      update sessions set treat_used = treat_used + v_treat_covered where id = p_session_id;
    end if;
  end if;

  if p_pure_mode then
    if p_cash_outstanding > 0 then
      raise exception 'PURE_MODE_NO_CASH';
    end if;
    if v_balance + v_wallet_paid < p_wallet_paid then
      raise exception 'INSUFFICIENT_BALANCE';
    end if;
  end if;

  -- 退回舊單錢包已付，再重新扣款
  v_balance := v_balance + v_wallet_paid;
  if p_wallet_paid > 0 then
    if v_balance < p_wallet_paid then
      raise exception 'INSUFFICIENT_BALANCE';
    end if;
    v_balance := v_balance - p_wallet_paid;
  end if;

  -- 計算新 prior_paid；若現金溢繳（已繳總額超過新總價），把差額退回錢包
  v_new_prior_paid := p_wallet_paid + v_cash_paid + v_treat_covered;
  v_overpaid := 0;
  if v_new_prior_paid > p_total then
    v_overpaid := v_new_prior_paid - p_total;
    v_balance := v_balance + v_overpaid;
    v_new_prior_paid := p_total;
  end if;

  update users set wallet_balance = v_balance, updated_at = now() where id = p_user_id;

  v_new_cash_outstanding := p_total - v_new_prior_paid;

  if v_new_cash_outstanding <= 0 then
    if v_cash_paid > 0 or v_treat_covered > 0 then v_status := 'PaidCash'; else v_status := 'PaidWallet'; end if;
  elsif v_new_prior_paid > 0 then
    v_status := 'PartiallyPaid';
  else
    v_status := 'UnpaidCash';
  end if;

  if p_order_id is not null then
    update orders
       set items = p_items, total_price = p_total, prior_paid = v_new_prior_paid, wallet_paid = p_wallet_paid,
           payment_status = v_status, note = p_note, treat_covered = v_treat_covered, updated_at = now()
     where id = p_order_id
    returning id into v_order_id;
  else
    insert into orders (class_id, session_id, user_id, items, total_price, prior_paid, wallet_paid, payment_status, pickup_status, note, treat_covered)
    values (p_class_id, p_session_id, p_user_id, p_items, p_total, v_new_prior_paid, p_wallet_paid, v_status, 'Pending', p_note, v_treat_covered)
    returning id into v_order_id;
  end if;

  if v_wallet_paid > 0 then
    insert into transactions (class_id, user_id, order_id, amount, kind, note)
    values (p_class_id, p_user_id, v_order_id, v_wallet_paid, 'Refund', '訂單修改退款');
  end if;
  if p_wallet_paid > 0 then
    insert into transactions (class_id, user_id, order_id, amount, kind, note)
    values (p_class_id, p_user_id, v_order_id, -p_wallet_paid, 'Wallet', '訂餐扣款');
  end if;
  if v_treat_covered > 0 then
    insert into transactions (class_id, user_id, order_id, amount, kind, note)
    values (p_class_id, p_user_id, v_order_id, -v_treat_covered, 'Treat', '請客折抵');
  end if;
  if v_overpaid > 0 then
    insert into transactions (class_id, user_id, order_id, amount, kind, note)
    values (p_class_id, p_user_id, v_order_id, v_overpaid, 'Refund', '改單溢繳退回錢包');
  end if;
  if v_new_cash_outstanding > 0 then
    insert into transactions (class_id, user_id, order_id, amount, kind, note)
    values (p_class_id, p_user_id, v_order_id, v_new_cash_outstanding, 'Cash', '現金未繳');
  end if;

  return jsonb_build_object('order_id', v_order_id, 'wallet_balance', v_balance, 'payment_status', v_status);
end;
$$;
