-- ============================================================
-- 连点防重 + 30 天重复上报确认
-- 创建时间: 2026-11-12
--
-- 1) reports 增加 client_request_id（客户端请求号）/ duplicate_confirmed（门店已确认重复）
-- 2) client_request_id 部分唯一索引 —— 并发也插不进第二条
-- 3) BEFORE INSERT 触发器：
--    同店同商品事务级咨询锁 → 请求号幂等 → 5 秒内同内容静默合并
--    → 30 天内存在未终态单且未确认则 P0001 DUPLICATE_OPEN_REPORT
--
-- 注意：不加 (门店+商品+日期) 唯一约束，门店当天真实补报不受影响
-- ============================================================

ALTER TABLE public.reports ADD COLUMN IF NOT EXISTS client_request_id uuid;
ALTER TABLE public.reports ADD COLUMN IF NOT EXISTS duplicate_confirmed boolean NOT NULL DEFAULT false;

CREATE UNIQUE INDEX IF NOT EXISTS ux_reports_client_request_id
  ON public.reports (client_request_id)
  WHERE client_request_id IS NOT NULL;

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

  -- 3) 老客户端兼容：5 秒内同店同商品同内容 → 静默合并
  SELECT * INTO v_dup
    FROM public.reports r
   WHERE r.store_id = NEW.store_id
     AND r.product_code = NEW.product_code
     AND r.created_at >= COALESCE(NEW.created_at, now()) - interval '5 seconds'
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

-- 验证：
-- SELECT column_name, data_type FROM information_schema.columns
--  WHERE table_name='reports' AND column_name IN ('client_request_id','duplicate_confirmed');
-- SELECT indexdef FROM pg_indexes WHERE indexname='ux_reports_client_request_id';
-- SELECT tgname FROM pg_trigger WHERE tgrelid='reports'::regclass AND NOT tgisinternal;
