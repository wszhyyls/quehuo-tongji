// Supabase Edge Function - 定时任务
// v4.0: 使用 _shared/fifo.ts 共享 FIFO 判定（与 query-shortage-data 完全一致的新口径）
// 每条 report 独立 anchor = 自己的 created_at，eligible pool = BillDate >= created_at
// 2026-11-09: 替换旧"总账模式"（anchor=最早上报日）为 per-report FIFO

import { serve } from "https://deno.land/std@0.192.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import sql from "https://esm.sh/mssql@9";
// 【关键】import 共享 FIFO 逻辑，保证与 query-shortage-data 判定结果完全一致
import { runFIFO, toBjDate, isPurchaseEligible, queryPurchaseInPool } from "../_shared/fifo.ts";
// 【2026-11-13】配送满足判定与 query-shortage-data 同一口径（唯一来源）
import { computeD } from "../_shared/deliveryD.ts";

// ========== 环境变量配置 ==========
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const SQL_SERVER_HOST = Deno.env.get("SQL_SERVER_HOST")!;
const SQL_SERVER_PORT = parseInt(Deno.env.get("SQL_SERVER_PORT") || "1311");
const SQL_SERVER_USER = Deno.env.get("SQL_SERVER_USER")!;
const SQL_SERVER_PWD = Deno.env.get("SQL_SERVER_PASSWORD")!;
const SQL_SERVER_DB = Deno.env.get("SQL_SERVER_DATABASE") || "RQZT";

const sqlConfig = {
  server: SQL_SERVER_HOST, port: SQL_SERVER_PORT, user: SQL_SERVER_USER,
  password: SQL_SERVER_PWD, database: SQL_SERVER_DB,
  connectionTimeout: 60000, requestTimeout: 120000,
  options: { encrypt: false, trustServerCertificate: true, enableArithAbort: true },
};

interface PoolCache { pool: sql.ConnectionPool; lastUsed: number; inUse: boolean; }
const poolCache: Map<string, PoolCache> = new Map();

async function getPool(dbName: string = SQL_SERVER_DB): Promise<sql.ConnectionPool> {
  const cacheKey = dbName;
  const now = Date.now();
  for (const [key, cache] of poolCache.entries()) {
    if (now - cache.lastUsed > 300000 && !cache.inUse) {
      try { await cache.pool.close(); } catch (e) {}
      poolCache.delete(key);
    }
  }
  const existing = poolCache.get(cacheKey);
  if (existing) { existing.lastUsed = now; return existing.pool; }
  const cfg = { ...sqlConfig, database: dbName };
  // 【2026-11-13 修复】改用 sql.connect（与 query-shortage-data / test-sql-connection 同一方式）
  // 原 new sql.ConnectionPool(cfg).connect() 在本 Edge 运行时会 60s 连接超时，导致夜间任务从未写库
  const pool = await sql.connect(cfg);
  poolCache.set(cacheKey, { pool, lastUsed: Date.now(), inUse: false });
  return pool;
}

function releasePool(pool: sql.ConnectionPool) {
  for (const [key, cache] of poolCache.entries()) {
    if (cache.pool === pool) cache.lastUsed = Date.now();
  }
}

function getCorsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get("origin") || "";
  const allowed = ["http://localhost:5173", "http://localhost:3000", "https://wszhyy.pages.dev", "https://wszhyy.com", "null"];
  const isAllowed = allowed.includes(origin);
  return {
    "Access-Control-Allow-Origin": isAllowed ? origin : allowed[0],
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-task-secret",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
  };
}

const TASK_SECRET = Deno.env.get("TASK_SECRET") || "wszh_auto_sync_2026";

function checkSecret(req: Request): boolean {
  const provided = req.headers.get("x-task-secret") || req.headers.get("x-sync-secret") || "";
  const auth = req.headers.get("authorization") || "";
  return provided.trim() === TASK_SECRET.trim() || auth.startsWith("Bearer " + TASK_SECRET.trim()) || auth.startsWith("Bearer eyJ");
}

// ========== 核心自动判定：用共享 runFIFO（新口径，每条独立 anchor）==========
async function preciseAutoDetectStatusV2(dryRun = false) {
  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
  const pool = await getPool();
  try {
    const now = new Date().toISOString();

    // Step 1: 拉所有"非终态"缺货（待处理/已订购/待付款/已到货）
    const { data: pendingReports, error: qErr } = await supabase
      .from("reports")
      .select("id, product_code, store_id, store_name, demand_quantity, created_at, replenish_status")
      .eq("order_type", "缺货订购")
      .gt("demand_quantity", 0)
      .in("replenish_status", ["待处理", "已订购", "待付款", "已到货"])
      .order("created_at", { ascending: true });
    if (qErr) throw qErr;
    if (!pendingReports || pendingReports.length === 0) {
      return { success: true, auto_completed: 0, message: "无待判定缺货" };
    }

    // Step 2: 批量查采购入库明细
    const codes = [...new Set(pendingReports.map((r: any) => r.product_code).filter(Boolean))];
    const purchaseByCode = await queryPurchaseInPool(pool, codes);

    // ★ 2026-11-12 修复：把已经由 FIFO 自动判定完成的 report 也带上，
    //   先把它们占用的采购量从池里扣掉，否则同一张入库单会被每次任务重复使用
    const fifoDoneReports: any[] = [];
    for (let i = 0; i < codes.length; i += 150) {
      const batch = codes.slice(i, i + 150);
      const { data: doneRows } = await supabase
        .from("reports")
        .select("id, product_code, demand_quantity, created_at")
        .eq("order_type", "缺货订购")
        .eq("replenish_status", "已完成")
        .ilike("status_remark", "%采购入库满足%")
        .gt("demand_quantity", 0)
        .in("product_code", batch);
      if (doneRows) fifoDoneReports.push(...doneRows);
    }

    // Step 3: 调共享 runFIFO（新口径，每条 report 独立 anchor）
    const fifoRes = runFIFO(pendingReports as any[], purchaseByCode, true, fifoDoneReports as any[]);

    // Step 4: 批量 UPDATE 判定完成的 reports（dryRun 只统计不写）
    let updated = 0;
    const remark = '自动判定：仓库采购入库满足（FIFO 先上报先满足）';
    if (!dryRun && fifoRes.toCompleteIds.length > 0) {
      const { error: updErr } = await supabase.from("reports").update({
        replenish_status: '已完成',
        status_remark: remark,
        status_changed_at: now,
        status_changed_by: '系统自动',
        settled_at: now,
      }).in("id", fifoRes.toCompleteIds).neq("replenish_status", "已完成").neq("replenish_status", "已配送");
      if (updErr) throw updErr;
      updated = fifoRes.toCompleteIds.length;

      // 更新 product_completion
      const doneCodes = [...new Set(pendingReports.filter((r: any) => fifoRes.toCompleteIds.includes(r.id)).map((r: any) => r.product_code))];
      for (const code of doneCodes) {
        try {
          await supabase.from("product_completion").upsert(
            { product_code: code, last_completed_at: now, updated_at: now, fail_count: 0 },
            { onConflict: 'product_code' }
          );
        } catch {}
      }
    }

    return {
      success: true,
      auto_completed: dryRun ? fifoRes.toCompleteIds.length : updated,
      dry_run: dryRun,
      would_complete_ids: fifoRes.toCompleteIds,
      total_checked: pendingReports.length,
      details: fifoRes.details,
    };
  } finally {
    releasePool(pool);
  }
}

// ========== 配送满足归档（与 query-shortage-data 同一口径）==========
// 判定：D（本单窗口内 704 出库量）≥ 本单需求 → 已配送；终态（已完成/已配送/已关闭/厂家断货）不覆盖
async function autoDeliverSatisfied(pool: any, supabase: any, dryRun = false) {
  const SELECT = "id, product_code, store_id, store_name, demand_quantity, created_at, replenish_status, status_remark";
  const targets: any[] = [];
  for (let from = 0; from < 20000; from += 1000) {
    const { data, error } = await supabase
      .from("reports")
      .select(SELECT)
      .eq("order_type", "缺货订购")
      .gt("demand_quantity", 0)
      .not("replenish_status", "in", "(已完成,已配送,已关闭,厂家断货)")
      .order("id", { ascending: true })
      .range(from, from + 999);
    if (error) throw error;
    if (!data || data.length === 0) break;
    targets.push(...data);
    if (data.length < 1000) break;
  }
  if (targets.length === 0) return { checked: 0, satisfied: 0, updated: 0, items: [] };

  const dRes = await computeD(pool, supabase, targets.map((t: any) => Number(t.id)));
  const toUpgrade: number[] = [];
  const items: any[] = [];
  for (const t of targets) {
    const w = dRes.windows[String(t.id)];
    if (!w || w.demand <= 0) continue;
    const delivered = dRes.values[String(t.id)] ?? 0;
    if (delivered < w.demand) continue;
    toUpgrade.push(Number(t.id));
    items.push({
      id: Number(t.id), product_code: t.product_code, store_name: t.store_name,
      since: w.since, until: w.until, demand: w.demand, D: delivered,
      status: t.replenish_status, remark: t.status_remark || ''
    });
  }

  let updated = 0;
  if (!dryRun && toUpgrade.length > 0) {
    const now = new Date().toISOString();
    for (let i = 0; i < toUpgrade.length; i += 500) {
      const batch = toUpgrade.slice(i, i + 500);
      const { error } = await supabase.from("reports").update({
        replenish_status: "已配送",
        status_remark: "自动判定：配送已满足（本单配送量≥需求）",
        status_changed_at: now,
        status_changed_by: "系统自动"
      }).in("id", batch)
        .not("replenish_status", "in", "(已完成,已配送,已关闭,厂家断货)");
      if (error) throw error;
      updated += batch.length;
    }
  }

  return { checked: targets.length, satisfied: toUpgrade.length, updated, items };
}

// ========== full_sync：完整同步入口 ==========
async function fullSync(dryRun = false) {
  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
  const pool = await getPool();
  const now = new Date().toISOString();
  try {
    // Step 1: 跑 FIFO 自动判定（采购入库满足 → 已完成）
    const detectResult = await preciseAutoDetectStatusV2(dryRun);

    // Step 2: 配送满足归档（D ≥ 需求 → 已配送），与 FIFO 同一套口径
    let deliverResult: any = { checked: 0, satisfied: 0, updated: 0, items: [] };
    try {
      deliverResult = await autoDeliverSatisfied(pool, supabase, dryRun);
    } catch (dErr: any) {
      console.error('[full_sync] 配送满足归档失败:', dErr?.message || dErr);
      deliverResult = { error: dErr?.message || String(dErr) };
    }

    // Step 3: 90 天超期自动关闭（dryRun 只统计不写）
    const cutoff = new Date(Date.now() - 90 * 24 * 3600 * 1000).toISOString();
    const { data: expired, error: eErr } = await supabase
      .from("reports")
      .select("id")
      .eq("order_type", "缺货订购")
      .lt("created_at", cutoff)
      .in("replenish_status", ["待处理", "已订购", "待付款", "已到货"]);
    let closedCount = 0;
    if (dryRun) {
      closedCount = (!eErr && expired) ? expired.length : 0;
    } else if (!eErr && expired && expired.length > 0) {
      const ids = expired.map((r: any) => r.id);
      // v5.15.14 终态白名单守卫：只允许关闭 待处理/已订购/待付款/已到货
      // 已关闭、厂家断货 必须原样保留；已完成(=已入库) 不在 90 天关闭范围内（等门店重新上报）
      const { error } = await supabase.from("reports").update({
        replenish_status: '已关闭',
        status_remark: '90天超期自动关闭',
        status_changed_at: now,
        status_changed_by: '系统自动',
        close_reason: '90天超期未处理',
      }).in("id", ids)
        .in("replenish_status", ["待处理", "已订购", "待付款", "已到货"]);
      if (!error) closedCount = ids.length;
    }

    return {
      success: true,
      dry_run: dryRun,
      auto_completed: detectResult.auto_completed,
      would_complete_ids: detectResult.would_complete_ids || [],
      delivered_satisfied: deliverResult.satisfied ?? 0,
      delivered_updated: deliverResult.updated ?? 0,
      delivered_items: deliverResult.items || [],
      closed_expired: closedCount,
      details: detectResult.details,
      ran_at: now,
    };
  } finally {
    releasePool(pool);
  }
}

// ========== HTTP Server ==========
serve(async (req) => {
  const corsHeaders = getCorsHeaders(req);
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  let reqBody: any = {};
  try { reqBody = await req.json(); } catch {
    return new Response(JSON.stringify({ error: "请使用 POST + JSON" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } });
  }
  const { action } = reqBody;

  const PUBLIC_ACTIONS = ["health", "debug_check_code", "run_detect_only", "db_ping"];
  if (!PUBLIC_ACTIONS.includes(action || "") && !checkSecret(req)) {
    return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } });
  }

  try {
    let result: any;
    switch (action) {
      case "health": {
        result = { ok: true, ts: new Date().toISOString(), version: "v4.1-fullsync-d" };
        break;
      }
      case "debug_check_code": {
        result = { ok: true, ts: new Date().toISOString(), msg: "scheduled-task alive (uses _shared/fifo.ts new per-report anchor)" };
        break;
      }
      case "db_ping": {
        // 只读连通性探针：用短超时对比 env 配置与硬编码配置
        const out: any = { ts: new Date().toISOString() };
        const t0 = Date.now();
        try {
          const p = await sql.connect({ ...sqlConfig, connectionTimeout: 8000, pool: { max: 1, min: 0 } });
          await p.request().query("SELECT 1 AS ok");
          out.via_env_ms = Date.now() - t0; out.env_connect = "ok";
        } catch (e: any) { out.env_connect = "fail"; out.env_error = e?.message || String(e); }
        const t2 = Date.now();
        try {
          const p3 = await sql.connect({
            server: "221.6.168.13", port: 1311,
            user: SQL_SERVER_USER, password: SQL_SERVER_PWD, database: "RQZT",
            connectionTimeout: 5000, requestTimeout: 15000,
            options: { encrypt: false, trustServerCertificate: true },
          });
          await p3.request().query("SELECT 1 AS ok");
          out.via_hardcoded_ms = Date.now() - t2; out.hardcoded = "ok";
        } catch (e: any) { out.hardcoded = "fail"; out.hardcoded_error = e?.message || String(e); }
        out.env = { host: SQL_SERVER_HOST, port: SQL_SERVER_PORT, db: SQL_SERVER_DB, user_set: !!SQL_SERVER_USER, pwd_set: !!SQL_SERVER_PWD };
        // 出网探针：HTTP + 裸 TCP，判断是否整体出网异常
        try {
          const t3 = Date.now();
          const rr = await fetch("https://example.com", { signal: AbortSignal.timeout(8000) });
          out.http_example = { status: rr.status, ms: Date.now() - t3 };
        } catch (e: any) { out.http_example = { error: e?.message || String(e) }; }
        try {
          const t4 = Date.now();
          const conn = await Deno.connect({ hostname: "221.6.168.13", port: 1311 });
          out.tcp_sql = { ok: true, ms: Date.now() - t4 };
          try { conn.close(); } catch {}
        } catch (e: any) { out.tcp_sql = { ok: false, error: e?.message || String(e) }; }
        result = out;
        break;
      }
      case "run_detect_only": {
        // 默认只读预演；需要写入时显式传 confirm_write:true
        result = await preciseAutoDetectStatusV2(reqBody.dry_run !== false && reqBody.confirm_write !== true);
        break;
      }
      case "full_sync": {
        // 默认写库（定时任务）；手动预演传 dry_run:true
        result = await fullSync(reqBody.dry_run === true);
        break;
      }
      default: {
        result = { error: "unknown action", action };
      }
    }
    return new Response(JSON.stringify({ success: true, data: result }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (e: any) {
    return new Response(JSON.stringify({ success: false, error: e?.message || String(e), stack: e?.stack }), {
      status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
