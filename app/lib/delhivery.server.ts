/* eslint-disable @typescript-eslint/no-explicit-any */
import prisma from "../db.server";
import { delhiveryConfig, estimateUrl, freightPlan, orderWeightG, parseEstimate, parseTracking, trackUrl, type DelhiveryConfig, type EstimateRequest } from "./delhivery";
import { logEvent } from "./log.server";
import { scheduleSheetPush } from "./google-sheets.server";
import { gql, type GqlRunner } from "./shopify-data.server";
import { ORDER_SHEET_FIELDS } from "./order-map";
import { parcelKey, skuKeyOf } from "./order-money";
import { processBillingQueue } from "./delhivery-bill.server";
import { notifyOrder } from "./order-notify.server";

// Fetches the freight of dispatched orders from Delhivery's B2C charges estimator and stores it on the order (freightForward / freightRto).
// The token is read only from the server's environment (DELHIVERY_API_TOKEN) and is never saved in the database or sent to the browser.
// A background worker takes orders that have an AWB and no freight yet, 10 at a time; the Order Update page can also ask for all missing ones.

const BATCH = 10;
const TICK_MS = 10_000;
const RETRY_AFTER_MS = 30 * 60_000; // an order that failed is tried again after 30 minutes
const REFRESH_AFTER_MS = 24 * 3_600_000; // every charge is fetched again once a day (orders dispatched in the last 60 days)
const REFRESH_WINDOW_MS = 60 * 86_400_000;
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

/**
 * The order's weight: each item's Shopify weight x quantity; when Shopify has none for a product, the weight typed in the Landing Sheet (grams per piece);
 * else the default weight per piece. Any problem reading Shopify gives the default weight per piece.
 */
async function weightOf(shopifyOrderId: string, shop: string, defaultG: number, run: GqlRunner): Promise<{ grams: number; note: string }> {
  try {
    const data = await run(shop, `query($id: ID!) { order(id: $id) { lineItems(first: 100) { nodes { name sku quantity currentQuantity variant { inventoryItem { measurement { weight { value unit } } } } } } } }`, { id: `gid://shopify/Order/${shopifyOrderId}` });
    const nodes: any[] = data.order?.lineItems?.nodes ?? [];
    const sheet = new Map((await prisma.landingPrice.findMany({ where: { shop, weightG: { gt: 0 } }, select: { skuKey: true, weightG: true } })).map((w) => [w.skuKey, w.weightG as number]));
    const items = nodes.map((n) => {
      const shopify = n.variant?.inventoryItem?.measurement?.weight ?? null;
      const own = Number(shopify?.value) > 0;
      const typed = sheet.get(skuKeyOf(n.sku, n.name));
      return { quantity: Number(n.currentQuantity ?? n.quantity ?? 0), weight: own ? shopify : typed ? { value: typed, unit: "GRAMS" } : null };
    });
    const known = items.filter((i) => i.quantity > 0);
    if (!known.length) return { grams: defaultG, note: "default weight" };
    const withWeight = known.every((i) => i.weight && Number(i.weight.value) > 0);
    return { grams: orderWeightG(known, defaultG), note: withWeight ? "" : "default weight for some items" };
  } catch {
    return { grams: defaultG, note: "default weight" };
  }
}

type Row = {
  id: string; shop: string; shopifyOrderId: string; status: string; paymentType: string | null; amount: number | null; pinCode: string | null;
  freightForward: number | null; freightRto: number | null; freightAt?: Date | null;
  awb?: string | null; trackingNo?: string | null; trackingNos?: string | null; courierWeightG?: number | null;
};

/** The other orders that travel in the same parcel (same tracking id), the order itself included. Orders without a shared id are alone. */
async function parcelOf(row: Row): Promise<Row[]> {
  const key = parcelKey(row);
  if (!key) return [row];
  const mates = (await prisma.orderSheet.findMany({
    where: { shop: row.shop, isManual: false, status: { not: "Cancelled" }, OR: [{ trackingNo: key }, { awb: key }, { trackingNos: key }] },
  })) as Row[];
  const same = mates.filter((m) => parcelKey(m) === key);
  return same.some((m) => m.id === row.id) ? same : [row, ...same];
}

/**
 * Fetches what this order still needs and stores it. Orders in ONE parcel (same tracking id) are fetched together: Delhivery charges the parcel
 * once (their weights and amounts added), the same number is stored on each order, and the sheet shows each order its equal share (see lib/order-money.ts).
 * Returns "updated", "failed" or "skipped".
 */
export async function fetchFreightForRow(row: Row, cfg: DelhiveryConfig, deps: Deps = {}): Promise<"updated" | "failed" | "skipped"> {
  const run = deps.run ?? gql;
  const parcel = await parcelOf(row);
  const ids = parcel.map((p) => p.id);
  const weights = await Promise.all(parcel.map((p) => weightOf(p.shopifyOrderId, p.shop, cfg.defaultWeightG, run)));
  // the weight Delhivery itself charged for the parcel (from its tracking answer) beats our own sum
  const charged = Math.max(0, ...parcel.map((p) => p.courierWeightG ?? 0));
  const grams = charged > 0 ? charged : Math.max(1, weights.reduce((a, w) => a + w.grams, 0));
  const isRto = parcel.some((p) => p.status === "RTO");
  const cod = parcel.some((p) => p.paymentType === "COD");
  const plan = freightPlan(
    { status: isRto ? "RTO" : row.status, paymentType: cod ? "COD" : row.paymentType, amount: parcel.reduce((a, p) => a + (p.amount ?? 0), 0), pinCode: row.pinCode },
    grams,
  );
  const now = new Date();
  const save = (data: Record<string, unknown>) => prisma.orderSheet.updateMany({ where: { id: { in: ids } }, data });
  if (!plan.forward) {
    await save({ freightAt: now, freightNote: `not fetched: ${plan.skip}` });
    return "skipped";
  }
  // a returned order has its forward charge recalculated without the COD fee, so both are asked together
  // the daily refresh: a charge older than a day is asked again (the old number stays if Delhivery cannot answer now)
  const refresh = !!row.freightAt && Date.now() - row.freightAt.getTime() >= REFRESH_AFTER_MS - 60_000 && row.freightForward !== null;
  const needForward = refresh || row.freightForward === null || (plan.rto !== null && row.freightRto === null);
  const data: Record<string, unknown> = { freightAt: now, freightWeightG: grams };
  const notes: string[] = [];
  if (charged > 0) notes.push("charged weight");
  else for (const w of weights) if (w.note && !notes.includes(w.note)) notes.push(w.note);
  if (parcel.length > 1) notes.push(`${parcel.length} orders in one parcel`);
  if (needForward) {
    const f = await fetchEstimate(cfg, plan.forward, deps.fetchFn);
    if (!f.ok) {
      await save({ freightAt: now, freightNote: f.error });
      return "failed";
    }
    data.freightForward = f.amount;
    if (f.zone) notes.push(`zone ${f.zone}`);
    await (deps.sleep ?? sleepMs)(GAP_MS);
  }
  if (plan.rto && (refresh || row.freightRto === null)) {
    const r = await fetchEstimate(cfg, plan.rto, deps.fetchFn);
    if (!r.ok) {
      await save({ ...data, freightNote: `RTO charge: ${r.error}` });
      return "failed";
    }
    data.freightRto = r.amount;
    await (deps.sleep ?? sleepMs)(GAP_MS);
  }
  data.freightNote = notes.join(", ") || null;
  await save(data);
  return "updated";
}

/** Only parcels sent with Delhivery have a Delhivery charge: the courier name Shopify has on the fulfilment must say Delhivery. */
const IS_DELHIVERY = { trackingCompany: { contains: "delhivery" } };

/** Orders sent with Delhivery (see IS_DELHIVERY) that have an AWB and still need a freight number (forward, or the RTO charge of a returned order), not tried in the last 30 minutes. */
function dueWhere(now: Date) {
  const retry = { OR: [{ freightAt: null }, { freightAt: { lt: new Date(now.getTime() - RETRY_AFTER_MS) } }] };
  // once a day every charge is fetched again, for parcels dispatched in the last 60 days
  const daily = { freightForward: { not: null }, freightAt: { lt: new Date(now.getTime() - REFRESH_AFTER_MS) }, orderDate: { gte: new Date(now.getTime() - REFRESH_WINDOW_MS) } };
  return {
    isManual: false,
    status: { not: "Cancelled" },
    ...IS_DELHIVERY,
    AND: [
      { OR: [{ trackingNo: { not: null } }, { awb: { not: null } }] },
      retry,
      { OR: [{ freightForward: null }, { status: "RTO", freightRto: null }, daily] },
      // a parcel with its real bill is not estimated any more (an RTO one still waits for the bill of its return trip)
      { OR: [{ billedForward: null }, { status: "RTO", billedRto: null }] },
    ],
  };
}

/** A charge that was fetched for an order another courier carried (or one with no courier name) is wrong: remove it. A number a person typed is never touched. */
async function clearForeignFreight(shop?: string) {
  await prisma.orderSheet.updateMany({
    where: {
      isManual: false, ...(shop ? { shop } : {}), OR: [{ freightForward: { not: null } }, { freightRto: { not: null } }],
      // another courier, no courier name, or no tracking id at all: there is no Delhivery charge for it, leave it blank
      AND: [{ OR: [{ trackingCompany: null }, { NOT: IS_DELHIVERY }, { AND: [{ trackingNo: null }, { awb: null }] }] }],
    },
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
    const doneParcels = new Set<string>(); // orders of one parcel are fetched together: the others of this round are already done
    for (const r of rows) {
      const key = parcelKey(r);
      if (key && doneParcels.has(`${r.shop}:${key}`)) continue;
      if (key) doneParcels.add(`${r.shop}:${key}`);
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

// ---------- Delhivery's own tracking status: the courier decides RTO and Delivered ----------

const TRACK_BATCH = 25;
const TRACK_RECHECK_MS = 2 * 3_600_000; // a parcel still on its way is asked again after 2 hours
const TRACK_UNKNOWN_RECHECK_MS = 24 * 3_600_000; // a tracking id Delhivery does not know is tried again after a day
const trackWorker = (g as unknown as { __delhiveryTrack?: { running: boolean; pauseUntil: number } }).__delhiveryTrack ??= { running: false, pauseUntil: 0 };
const TRACK_PAUSE_MS = 5 * 60_000; // after a Delhivery error nothing is asked for 5 minutes (the orders stay due: nothing is marked as checked)

/**
 * Orders that have a tracking id (sent with Delhivery, or a number typed in the sheet) and are not yet known to be RTO or delivered by Delhivery:
 * never asked, or asked before and due again (every 2 hours; 24 hours when Delhivery did not know the id). Cancelled orders are included: an order
 * cancelled after dispatch whose parcel comes back is an RTO, not a cancellation. Hand-added rows are never asked.
 */
function trackDueWhere(now: Date) {
  const before = (ms: number) => new Date(now.getTime() - ms);
  return {
    isManual: false,
    courierRto: false,
    courierSource: null, // parcels an India Post report speaks for are not asked from Delhivery
    status: { in: ["Fulfilled", "Delivered", "Cancelled"] },
    AND: [
      { OR: [{ trackingCompany: { contains: "delhivery" } }, { awb: { not: null } }] },
      { OR: [{ trackingNo: { not: null } }, { awb: { not: null } }] },
      {
        OR: [
          { courierCheckedAt: null },
          { courierStatus: null, courierCheckedAt: { lt: before(TRACK_UNKNOWN_RECHECK_MS) } },
          { AND: [{ courierStatus: { not: null } }, { courierStatus: { not: "Delivered" } }], courierCheckedAt: { lt: before(TRACK_RECHECK_MS) } },
        ],
      },
    ],
  };
}

/** One round: asks Delhivery for the status of up to 25 parcels. Returned parcels become RTO, delivered ones Delivered. Never throws. */
export async function processTrackingQueue(deps: Deps = {}): Promise<{ checked: number; rto: number; delivered: number; failed: number; configured: boolean }> {
  const out = { checked: 0, rto: 0, delivered: 0, failed: 0, configured: true };
  const c = delhiveryConfig(deps.env ?? process.env);
  if (!c.ok) return { ...out, configured: false };
  if (trackWorker.running || Date.now() < trackWorker.pauseUntil) return out;
  trackWorker.running = true;
  try {
    const rows = await prisma.orderSheet.findMany({ where: { ...(trackDueWhere(new Date()) as any), ...(deps.shop ? { shop: deps.shop } : {}) }, orderBy: { orderDate: "desc" }, take: TRACK_BATCH });
    if (!rows.length) return out;
    const awbOf = (r: { awb: string | null; trackingNo: string | null }) => String(r.awb ?? r.trackingNo ?? "").trim();
    const awbs = [...new Set(rows.map(awbOf).filter((a) => /^[A-Za-z0-9-]{6,30}$/.test(a)))];
    const now = new Date();
    const found = new Map<string, ReturnType<typeof parseTracking>[number]>();
    if (awbs.length) {
      try {
        const res = await (deps.fetchFn ?? fetch)(trackUrl(c.cfg, awbs), { headers: { Authorization: `Token ${c.cfg.token}`, Accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
        if (!res.ok) throw new Error(`Delhivery answered HTTP ${res.status}`);
        for (const s of parseTracking(await res.json())) found.set(s.awb, s);
      } catch (e) {
        out.failed = rows.length;
        await logEvent({ shop: rows[0].shop, source: "shopify", level: "error", event: "delhivery_track_failed", detail: (e as Error).message.slice(0, 200) });
        trackWorker.pauseUntil = Date.now() + TRACK_PAUSE_MS;
        return out;
      }
    }
    const shops = new Set<string>();
    const promoted: { shop: string; shopifyOrderId: string }[] = [];
    for (const r of rows) {
      const s = found.get(awbOf(r));
      out.checked++;
      if (!s) {
        await prisma.orderSheet.update({ where: { id: r.id }, data: { courierCheckedAt: now } }); // Delhivery does not know this id: Shopify's word is used
        continue;
      }
      const data: Record<string, unknown> = { courierStatus: s.status, courierCheckedAt: now };
      if (s.chargedWeightG && s.chargedWeightG !== r.courierWeightG) {
        // Delhivery bills this weight: the freight is fetched again with it (the old number stays until the new one arrives)
        data.courierWeightG = s.chargedWeightG;
        if (r.freightForward !== null) data.freightAt = new Date(now.getTime() - REFRESH_AFTER_MS);
      }
      if (s.rto) {
        // confirmed by the courier's tracking: RTO, whatever Shopify says (Delivered, or cancelled afterwards)
        Object.assign(data, { courierRto: true, status: "RTO", remarks: `RTO (${s.status})`, freightAt: null });
        out.rto++;
        shops.add(r.shop);
      } else if (/^delivered$/i.test(s.status)) {
        data.courierStatus = "Delivered";
        if (r.status !== "Cancelled" && r.status !== "Delivered") {
          Object.assign(data, { status: "Delivered", remarks: "Delivered" });
          out.delivered++;
          shops.add(r.shop);
          promoted.push({ shop: r.shop, shopifyOrderId: r.shopifyOrderId });
        }
      } else if (r.status === "Delivered") {
        // Shopify says delivered but the courier says it is still on its way: not delivered
        Object.assign(data, { status: "Fulfilled", remarks: `Fulfilled · ${s.status}` });
        shops.add(r.shop);
      } else if (r.status === "Fulfilled") {
        data.remarks = `Fulfilled · ${s.status}`;
      }
      await prisma.orderSheet.update({ where: { id: r.id }, data });
    }
    for (const sh of shops) scheduleSheetPush(sh);
    // the customer hears "delivered" now that Delhivery has confirmed it (it was held back until then); sent once, never twice
    if (!deps.env) {
      for (const p of promoted) {
        try {
          const data: any = await gql(p.shop, `query($id: ID!) { order(id: $id) { ${ORDER_SHEET_FIELDS} } }`, { id: `gid://shopify/Order/${p.shopifyOrderId}` });
          if (data.order) await notifyOrder(p.shop, data.order, { windowMs: 7 * 86_400_000 });
        } catch {
          /* the message is optional; the order is already Delivered */
        }
      }
    }
  } finally {
    trackWorker.running = false;
  }
  return out;
}

export function startDelhiveryWorker() {
  if (worker.timer) return;
  worker.timer = setInterval(() => {
    void processFreightQueue().catch(() => undefined);
    void processTrackingQueue().catch(() => undefined);
    void processBillingQueue().catch(() => undefined);
  }, TICK_MS);
  worker.timer.unref?.();
}
