/* eslint-disable @typescript-eslint/no-explicit-any */
import prisma from "../db.server";
import { delhiveryConfig, estimateUrl, freightPlan, orderWeightG, parseEstimate, type DelhiveryConfig, type EstimateRequest } from "./delhivery";
import { logEvent } from "./log.server";
import { scheduleSheetPush } from "./google-sheets.server";
import { gql, type GqlRunner } from "./shopify-data.server";

// Fetches the freight of dispatched orders from Delhivery's B2C charges estimator and stores it on the order (freightForward / freightRto).
// The token is read only from the server's environment (DELHIVERY_API_TOKEN) and is never saved in the database or sent to the browser.
// A background worker takes orders that have an AWB and no freight yet, 10 at a time; the Order Update page can also ask for all missing ones.

const BATCH = 10;
const TICK_MS = 10_000;
const RETRY_AFTER_MS = 30 * 60_000; // an order that failed is tried again after 30 minutes
const GAP_MS = 250; // between two Delhivery requests
const TIMEOUT_MS = 15_000;

type Fetch = typeof fetch;
type Deps = { fetchFn?: Fetch; run?: GqlRunner; env?: Record<string, string | undefined>; sleep?: (ms: number) => Promise<void>; /** only this shop's orders (tests) */ shop?: string };
const g = globalThis as unknown as { __delhiveryWorker?: { timer: NodeJS.Timeout | null; running: boolean } };
const worker = (g.__delhiveryWorker ??= { timer: null, running: false });
const sleepMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** For the page: is Delhivery set up, and which settings are missing (names only, never a value). */
export function delhiveryStatus(env: Record<string, string | undefined> = process.env) {
  const c = delhiveryConfig(env);
  return c.ok ? { configured: true as const, missing: [] as string[], mode: c.cfg.mode, rtoMode: c.cfg.rtoMode, defaultWeightG: c.cfg.defaultWeightG } : { configured: false as const, missing: c.missing, mode: "S" as const, rtoMode: "sum" as const, defaultWeightG: 500 };
}

type Estimate = { ok: true; amount: number; zone: string } | { ok: false; error: string };

/** One call to the estimator. Never throws. */
export async function fetchEstimate(cfg: DelhiveryConfig, req: EstimateRequest, doFetch: Fetch = fetch): Promise<Estimate> {
  try {
    const res = await doFetch(estimateUrl(cfg, req), { headers: { Authorization: `Token ${cfg.token}`, Accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    const text = await res.text();
    if (!res.ok) {
      const hint = res.status === 401 || res.status === 403 ? " (the API token was not accepted)" : "";
      return { ok: false, error: `Delhivery answered HTTP ${res.status}${hint}: ${text.replace(/\s+/g, " ").slice(0, 160)}` };
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return { ok: false, error: `Delhivery's answer was not readable: ${text.replace(/\s+/g, " ").slice(0, 120)}` };
    }
    const parsed = parseEstimate(json, cfg.amountField);
    if (!parsed) return { ok: false, error: `No charge in Delhivery's answer: ${JSON.stringify(json).slice(0, 160)}` };
    return { ok: true, amount: parsed.amount, zone: parsed.zone };
  } catch (e) {
    return { ok: false, error: (e as Error).name === "TimeoutError" ? "Delhivery did not answer in 15 seconds" : `Could not reach Delhivery: ${(e as Error).message}`.slice(0, 200) };
  }
}

/** The order's weight from Shopify (each variant's weight x quantity). Any problem gives the default weight per piece instead. */
async function weightOf(shopifyOrderId: string, shop: string, defaultG: number, run: GqlRunner): Promise<{ grams: number; note: string }> {
  try {
    const data = await run(shop, `query($id: ID!) { order(id: $id) { lineItems(first: 100) { nodes { quantity currentQuantity variant { inventoryItem { measurement { weight { value unit } } } } } } } }`, { id: `gid://shopify/Order/${shopifyOrderId}` });
    const nodes: any[] = data.order?.lineItems?.nodes ?? [];
    const items = nodes.map((n) => ({ quantity: Number(n.currentQuantity ?? n.quantity ?? 0), weight: n.variant?.inventoryItem?.measurement?.weight ?? null }));
    const known = items.filter((i) => i.quantity > 0);
    if (!known.length) return { grams: defaultG, note: "default weight" };
    const withWeight = known.some((i) => i.weight && Number(i.weight.value) > 0);
    return { grams: orderWeightG(known, defaultG), note: withWeight ? "" : "default weight" };
  } catch {
    return { grams: defaultG, note: "default weight" };
  }
}

type Row = { id: string; shop: string; shopifyOrderId: string; status: string; paymentType: string | null; amount: number | null; pinCode: string | null; freightForward: number | null; freightRto: number | null };

/** Fetches what this order still needs and stores it. Returns "updated", "failed" or "skipped". */
export async function fetchFreightForRow(row: Row, cfg: DelhiveryConfig, deps: Deps = {}): Promise<"updated" | "failed" | "skipped"> {
  const run = deps.run ?? gql;
  const w = await weightOf(row.shopifyOrderId, row.shop, cfg.defaultWeightG, run);
  const plan = freightPlan({ status: row.status, paymentType: row.paymentType, amount: row.amount, pinCode: row.pinCode }, w.grams);
  const now = new Date();
  if (!plan.forward) {
    await prisma.orderSheet.update({ where: { id: row.id }, data: { freightAt: now, freightNote: `not fetched: ${plan.skip}` } });
    return "skipped";
  }
  // a returned order has its forward charge recalculated without the COD fee, so both are asked together
  const needForward = row.freightForward === null || (plan.rto !== null && row.freightRto === null);
  const data: Record<string, unknown> = { freightAt: now, freightWeightG: w.grams };
  const notes: string[] = [];
  if (w.note) notes.push(w.note);
  if (needForward) {
    const f = await fetchEstimate(cfg, plan.forward, deps.fetchFn);
    if (!f.ok) {
      await prisma.orderSheet.update({ where: { id: row.id }, data: { freightAt: now, freightNote: f.error } });
      return "failed";
    }
    data.freightForward = f.amount;
    if (f.zone) notes.push(`zone ${f.zone}`);
    await (deps.sleep ?? sleepMs)(GAP_MS);
  }
  if (plan.rto && row.freightRto === null) {
    const r = await fetchEstimate(cfg, plan.rto, deps.fetchFn);
    if (!r.ok) {
      await prisma.orderSheet.update({ where: { id: row.id }, data: { ...data, freightNote: `RTO charge: ${r.error}` } });
      return "failed";
    }
    data.freightRto = r.amount;
    await (deps.sleep ?? sleepMs)(GAP_MS);
  }
  data.freightNote = notes.join(", ") || null;
  await prisma.orderSheet.update({ where: { id: row.id }, data });
  return "updated";
}

/** Only parcels sent with Delhivery have a Delhivery charge: the courier name Shopify has on the fulfilment must say Delhivery. */
const IS_DELHIVERY = { trackingCompany: { contains: "delhivery" } };

/** Orders sent with Delhivery (see IS_DELHIVERY) that have an AWB and still need a freight number (forward, or the RTO charge of a returned order), not tried in the last 30 minutes. */
function dueWhere(now: Date) {
  const retry = { OR: [{ freightAt: null }, { freightAt: { lt: new Date(now.getTime() - RETRY_AFTER_MS) } }] };
  return {
    isManual: false,
    status: { not: "Cancelled" },
    ...IS_DELHIVERY,
    AND: [
      { OR: [{ trackingNo: { not: null } }, { awb: { not: null } }] },
      retry,
      { OR: [{ freightForward: null }, { status: "RTO", freightRto: null }] },
    ],
  };
}

/** A charge that was fetched for an order another courier carried (or one with no courier name) is wrong: remove it. A number a person typed is never touched. */
async function clearForeignFreight(shop?: string) {
  await prisma.orderSheet.updateMany({
    where: { isManual: false, ...(shop ? { shop } : {}), OR: [{ freightForward: { not: null } }, { freightRto: { not: null } }], AND: [{ OR: [{ trackingCompany: null }, { NOT: IS_DELHIVERY }] }] },
    data: { freightForward: null, freightRto: null, freightWeightG: null, freightAt: null, freightNote: null },
  });
}

/** One round: up to 10 orders. Safe to call often; two rounds never overlap. */
export async function processFreightQueue(deps: Deps = {}): Promise<{ updated: number; failed: number; skipped: number; configured: boolean }> {
  const out = { updated: 0, failed: 0, skipped: 0, configured: true };
  const c = delhiveryConfig(deps.env ?? process.env);
  if (!c.ok) return { ...out, configured: false };
  if (worker.running) return out;
  worker.running = true;
  try {
    await clearForeignFreight(deps.shop);
    const rows = await prisma.orderSheet.findMany({ where: { ...(dueWhere(new Date()) as any), ...(deps.shop ? { shop: deps.shop } : {}) }, orderBy: { orderDate: "desc" }, take: BATCH });
    const shops = new Set<string>();
    for (const r of rows) {
      const res = await fetchFreightForRow(r as Row, c.cfg, deps).catch(() => "failed" as const);
      out[res]++;
      if (res === "updated") shops.add(r.shop);
    }
    for (const s of shops) scheduleSheetPush(s); // the Google Sheet gets the new charges
    if (out.failed) {
      const bad = await prisma.orderSheet.findFirst({ where: { freightNote: { not: null }, freightForward: null }, orderBy: { freightAt: "desc" }, select: { shop: true, orderName: true, freightNote: true } });
      if (bad && !bad.freightNote?.startsWith("not fetched")) await logEvent({ shop: bad.shop, source: "shopify", level: "error", event: "delhivery_freight_failed", detail: `${bad.orderName}: ${bad.freightNote}` });
    }
  } finally {
    worker.running = false;
  }
  return out;
}

/** How many orders are waiting for a freight number (shown on the page). */
export async function freightPending(shop?: string): Promise<number> {
  return prisma.orderSheet.count({ where: { ...(dueWhere(new Date(Date.now() + RETRY_AFTER_MS)) as any), ...(shop ? { shop } : {}) } });
}

/** "Fetch now": orders that failed before are tried again at once (not after 30 minutes). Returns how many are waiting. */
export async function requestFreightNow(shop: string): Promise<number> {
  await clearForeignFreight(shop);
  await prisma.orderSheet.updateMany({ where: { shop, isManual: false, freightForward: null, freightAt: { not: null } }, data: { freightAt: null } });
  await prisma.orderSheet.updateMany({ where: { shop, isManual: false, status: "RTO", freightRto: null, freightAt: { not: null } }, data: { freightAt: null } });
  return prisma.orderSheet.count({ where: { ...(dueWhere(new Date()) as any), shop } });
}

/** "Recalculate all": forgets the stored freight of dispatched orders (not the ones a person typed) so the worker fetches it again. */
export async function resetFreight(shop: string): Promise<number> {
  const r = await prisma.orderSheet.updateMany({
    where: { shop, isManual: false, ...IS_DELHIVERY, OR: [{ trackingNo: { not: null } }, { awb: { not: null } }] },
    data: { freightForward: null, freightRto: null, freightWeightG: null, freightAt: null, freightNote: null },
  });
  return r.count;
}

export function startDelhiveryWorker() {
  if (worker.timer) return;
  worker.timer = setInterval(() => void processFreightQueue().catch(() => undefined), TICK_MS);
  worker.timer.unref?.();
}
