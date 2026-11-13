-- ============================================================
-- 防重口径调整（2026-11-12 第二版）
--
-- 变更点：同 (门店, 商品, 需求, 库存, 备注, 紧急度, 上报人) 且未带确认标记的提交，
--         不再限制 5 秒，任何时间间隔都合并为已有那条（由服务端返回成功文案）。
-- 保持不变：请求号幂等、duplicate_confirmed 才允许新增、30 天未终态单弹窗校验。
-- ============================================================

CREATE OR REPLACE FUNCTION public.fn_reports_dedupe_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_dup  public.reports;
  v_open public.reports;
  v_day  date;
BEGIN
  IF NEW.store_id IS NULL OR COALESCE(NEW.product_code, '') = '' THEN
    RETURN NEW;
  END IF;

  -- 同店同商品串行化：并发插入也排队，保证查重结果可靠
  PERFORM pg_advisory_xact_lock(hashtext(NEW.store_id || '|' || NEW.product_code)::bigint);

  -- 1) 客户端请求号幂等：已存在则放弃插入（由服务端回查已存在那条）
  IF NEW.client_request_id IS NOT NULL THEN
    SELECT * INTO v_dup FROM public.reports
     WHERE client_request_id = NEW.client_request_id LIMIT 1;
    IF FOUND THEN RETURN NULL; END IF;
  END IF;

  -- 2) 门店已确认 / 恢复备份：跳过自动合并与弹窗校验
  IF COALESCE(NEW.duplicate_confirmed, false) THEN
    RETURN NEW;
  END IF;

  -- 3) 同内容重复提交：不限时间，一律合并（不新增、不报错）
  SELECT * INTO v_dup
    FROM public.reports r
   WHERE r.store_id = NEW.store_id
     AND r.product_code = NEW.product_code
     AND r.demand_quantity IS NOT DISTINCT FROM NEW.demand_quantity
     AND r.current_stock   IS NOT DISTINCT FROM NEW.current_stock
     AND r.remark          IS NOT DISTINCT FROM NEW.remark
     AND r.urgency_level   IS NOT DISTINCT FROM NEW.urgency_level
     AND r.reporter_name   IS NOT DISTINCT FROM NEW.reporter_name
   ORDER BY r.created_at DESC, r.id DESC
   LIMIT 1;
  IF FOUND THEN RETURN NULL; END IF;

  -- 4) 30 个北京自然日内存在未终态单 → 必须由门店二次确认
  v_day := (COALESCE(NEW.created_at, now()) + interval '8 hours')::date;
  SELECT * INTO v_open
    FROM public.reports r
   WHERE r.store_id = NEW.store_id
     AND r.product_code = NEW.product_code
     AND COALESCE(r.order_type, '缺货订购') = COALESCE(NEW.order_type, '缺货订购')
     AND r.replenish_status NOT IN ('已完成', '已关闭', '厂家断货')
     AND r.settled_at IS NULL
     AND (r.created_at + interval '8 hours')::date <= v_day
     AND v_day - (r.created_at + interval '8 hours')::date <= 30
   ORDER BY r.created_at DESC, r.id DESC
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'DUPLICATE_OPEN_REPORT'
      USING ERRCODE = 'P0001',
            DETAIL = json_build_object(
              'id', v_open.id,
              'report_date', to_char(v_open.created_at + interval '8 hours', 'YYYY-MM-DD'),
              'reporter_name', v_open.reporter_name,
              'demand_quantity', v_open.demand_quantity,
              'replenish_status', v_open.replenish_status
            )::text,
            HINT = '如需重复上报，请携带 duplicate_confirmed=true 重新提交';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_reports_dedupe_guard ON public.reports;
CREATE TRIGGER trg_reports_dedupe_guard
  BEFORE INSERT ON public.reports
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_reports_dedupe_guard();
