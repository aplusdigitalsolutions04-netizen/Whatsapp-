import prisma from "../db.server.ts";
import { parseItems, sheetRemarks, statusLabel, SHEET_STATUSES, type SheetStatus } from "./order-map.ts";
import { addPeriod, bucketOrders, dayParam, earliestStart, parseDay, PERIOD_COUNT, PERIOD_KINDS, type PeriodKind } from "./order-periods.ts";
import { statusCounts } from "./order-store.server.ts";
import { profitLoss } from "./profit.ts";
import { deliveryCharge, hasTracking, type RtoMode } from "./delhivery.ts";
import { applyMoney, type MoneyCtx } from "./order-money.ts";
import { loadMoneyCtx } from "./order-money.server.ts";

const PAGE_SIZE = 50;
const rtoMode = (): RtoMode => ((process.env.DELHIVERY_RTO_MODE ?? "sum").trim().toLowerCase() === "replace" ? "replace" : "sum");
type ChargeInput = { status: string; deliveryCharges: number | null; shippingCharge: number | null; freightForward: number | null; freightRto: number | null; freightTotal?: number | null; trackingNo: string | null; trackingNos: string | null; awb: string | null };
// no tracking id: no Delhivery charge (a charge a person typed still counts)
const charge = (r: ChargeInput) => deliveryCharge(hasTracking(r) ? r : { ...r, freightForward: null, freightRto: null, freightTotal: null }, rtoMode());

/**
 * The money cards: what delivery costs, what the returned (RTO) orders cost, and the profit / loss, for the orders the page is showing
 * (the same filter: status, search, dates), all pages. `ctx` shares the freight of orders in one parcel and gives the Landing Sheet prices.
 *  - Delivery: dispatched orders (with a tracking id) that are not cancelled. `missing` are those without a number yet.
 *  - RTO: every returned order: its items, its value, and what Delhivery charged (the trip to the customer + the trip back).
 *  - Profit / loss: sent orders (Delivered, Fulfilled, RTO). Order value - landing price - freight. An order whose landing price or freight is not known
 *    is left out (`pnlSkipped`) instead of guessing; a returned order only costs its freight.
 */
export async function deliverySummary(where: Record<string, unknown>, ctx: MoneyCtx) {
  const rows = await prisma.orderSheet.findMany({
    where: { ...where, isManual: false },
    select: {
      id: true, status: true, amount: true, qty: true, items: true, landingPrice: true, isManual: true,
      deliveryCharges: true, shippingCharge: true, freightForward: true, freightRto: true, billedForward: true, billedRto: true, billedSource: true, trackingNo: true, trackingNos: true, awb: true,
    },
    take: 50_000,
  });
  const mode = rtoMode();
  const out = {
    total: 0, forward: 0, rto: 0, typed: 0, shopify: 0, orders: 0, withCharge: 0, missing: 0, billed: 0, billedPending: 0, estimated: 0,
    rtoOrders: 0, rtoItems: 0, rtoValue: 0, rtoCost: 0, rtoCostOrders: 0, rtoNoCharge: 0,
    pnlOrders: 0, pnlSkipped: 0, pnlNoLanding: 0, pnlNoFreight: 0, orderValue: 0, landing: 0, freight: 0, profit: 0,
  };
  for (const raw of rows) {
    if (raw.status === "Cancelled") continue;
    const r = applyMoney(raw, ctx);
    const c = charge(r);
    const tracked = hasTracking(r);
    if (r.status === "RTO") {
      out.rtoOrders++;
      out.rtoItems += parseItems(r.items).reduce((a, i) => a + i.quantity, 0) || r.qty || 0;
      out.rtoValue += r.amount ?? 0;
      if (c.value === null) out.rtoNoCharge++;
      else {
        out.rtoCost += c.value;
        out.rtoCostOrders++;
      }
    }
    if (tracked) {
      out.orders++;
      if (c.value === null) out.missing++;
      else {
        out.withCharge++;
        out.total += c.value;
        if (c.source === "manual") out.typed += c.value;
        else if (c.source === "shopify") out.shopify += c.value; // the shipping line the customer paid: no Delhivery number yet, not a Delhivery cost
        else {
          // a Delhivery number: the real bill when there is one, else the estimate
          if (r.chargeBilled) {
            out.billed++;
            if (r.chargePending) out.billedPending++;
          }
          else out.estimated++;
          if (r.status === "RTO") {
            const rto = r.freightRto ?? 0;
            out.rto += mode === "replace" ? c.value : rto;
            out.forward += mode === "replace" ? 0 : c.value - rto;
          } else out.forward += c.value;
        }
      }
    }
    if (r.status === "Delivered" || r.status === "Fulfilled" || r.status === "RTO") {
      const p = profitLoss({ status: r.status, amount: r.amount, landingPrice: r.landingPrice, deliveryCharges: c.value });
      if (p === null) {
        out.pnlSkipped++;
        if (c.value === null) out.pnlNoFreight++;
        else out.pnlNoLanding++;
      } else {
        out.pnlOrders++;
        out.profit += p;
        out.freight += c.value ?? 0;
        if (r.status !== "RTO") {
          out.orderValue += r.amount ?? 0;
          out.landing += r.landingPrice ?? 0;
        }
      }
    }
  }
  const r2 = (n: number) => Math.round(n * 100) / 100;
  return {
    ...out,
    total: r2(out.total), forward: r2(out.forward), rto: r2(out.rto), typed: r2(out.typed), shopify: r2(out.shopify),
    average: out.withCharge ? r2(out.total / out.withCharge) : 0,
    rtoValue: r2(out.rtoValue), rtoCost: r2(out.rtoCost), orderValue: r2(out.orderValue), landing: r2(out.landing), freight: r2(out.freight), profit: r2(out.profit),
  };
}

const EXPORT_MAX = 20_000;
const NO_DELIVERY = {
  total: 0, forward: 0, rto: 0, typed: 0, shopify: 0, orders: 0, withCharge: 0, missing: 0, billed: 0, billedPending: 0, estimated: 0, average: 0,
  rtoOrders: 0, rtoItems: 0, rtoValue: 0, rtoCost: 0, rtoCostOrders: 0, rtoNoCharge: 0,
  pnlOrders: 0, pnlSkipped: 0, pnlNoLanding: 0, pnlNoFreight: 0, orderValue: 0, landing: 0, freight: 0, profit: 0,
};

/** What the address asks for: search, status, dates. `base` is the same without the status (the counters ignore it). */
function parseSheetUrl(shop: string, url: URL) {
  const q = (url.searchParams.get("q") ?? "").trim().slice(0, 60);
  const status = SHEET_STATUSES.includes(url.searchParams.get("status") as SheetStatus) ? (url.searchParams.get("status") as SheetStatus) : "";
  const page = Math.max(1, Number(url.searchParams.get("page")) || 1);
  const kind: PeriodKind = PERIOD_KINDS.includes(url.searchParams.get("period") as PeriodKind) ? (url.searchParams.get("period") as PeriodKind) : "week";
  const from = parseDay(url.searchParams.get("from"));
  const to = parseDay(url.searchParams.get("to"));

  const tab = url.searchParams.get("tab") === "sheet" ? "sheet" : "overview";
  const base: Record<string, unknown> = { shop };
  // an optional date range (set by clicking a period below): orders placed from the first day to the end of the last day
  if (from || to) base.orderDate = { ...(from ? { gte: from } : {}), ...(to ? { lt: addPeriod(to, "day") } : {}) };
  if (q) {
    base.OR = ["orderName", "customerName", "primaryMobile", "altMobile", "productName", "awb", "trackingNo", "trackingNos", "employeeName", "city", "manualRemark", "employeeRemark"].map((f) => ({ [f]: { contains: q } }));
  }
  const where = status ? { ...base, status } : base;
  return { q, status, page, kind, from, to, tab, base, where };
}

const orderBy = [{ orderDate: "desc" as const }, { createdAt: "desc" as const }];

/** The orders the address asks for, as the CSV download needs them: all pages (up to 20,000 orders) or just the page on screen. */
export async function exportOrderSheet(shop: string, url: URL, scope: "all" | "page") {
  const { where, page } = parseSheetUrl(shop, url);
  const total = await prisma.orderSheet.count({ where });
  const rows = await prisma.orderSheet.findMany({ where, orderBy, take: scope === "page" ? PAGE_SIZE : EXPORT_MAX, skip: scope === "page" ? (page - 1) * PAGE_SIZE : 0 });
  const ctx = await loadMoneyCtx(shop);
  // the ✎ of a remark typed by hand is part of the downloaded file too
  const list = rows.map((r) => toSheetRow(r, ctx)).map((r) => (r.v.remarkManual ? { ...r, v: { ...r.v, remarks: `✎ ${r.v.remarks}` } } : r));
  return { total, truncated: scope === "all" && total > EXPORT_MAX, rows: list };
}

/** Everything the Order Update page needs: rows, counters, the counters by period, filters. */
export async function loadOrderSheet(shop: string, url: URL) {
  const { q, status, page, kind, from, to, tab, base, where } = parseSheetUrl(shop, url);

  const ctx = await loadMoneyCtx(shop);
  const [rows, listed, counts, sync, everything, gs, windowOrders, delivery, handAdded, shopifyTotal] = await Promise.all([
    // the table rows are only needed on the Sheet tab
    tab === "sheet" ? prisma.orderSheet.findMany({ where, orderBy, take: PAGE_SIZE, skip: (page - 1) * PAGE_SIZE }) : Promise.resolve([]),
    prisma.orderSheet.count({ where }),
    statusCounts({ ...base, isManual: false }), // the counters are Shopify orders; rows added by hand are not orders
    prisma.orderSyncState.findUnique({ where: { shop } }),
    prisma.orderSheet.count({ where: { shop } }),
    prisma.googleSheetConfig.findUnique({ where: { shop } }),
    // the counters by period and the Delivery Charges card are only on the Overview tab
    tab === "overview" ? prisma.orderSheet.findMany({ where: { shop, isManual: false, orderDate: { gte: earliestStart(kind) } }, select: { orderDate: true, status: true }, take: 100_000 }) : Promise.resolve([]),
    tab === "overview" ? deliverySummary(where, ctx) : Promise.resolve(NO_DELIVERY),
    prisma.orderSheet.count({ where: { ...base, isManual: true } }),
    tab === "overview" ? shopifyOrderTotal(shop) : Promise.resolve(null),
  ]);

  return {
    tab, kind, from: from ? dayParam(from) : "", to: to ? dayParam(to) : "",
    periods: bucketOrders(windowOrders, kind, PERIOD_COUNT[kind]).map((r) => ({
      key: r.key, label: r.label, current: r.current, total: r.total, Delivered: r.Delivered, Unfulfilled: r.Unfulfilled, Fulfilled: r.Fulfilled,
      Cancelled: r.Cancelled, RTO: r.RTO, from: dayParam(r.start), to: dayParam(addPeriod(r.end, "day", -1)),
    })),
    q, status, page, listed, pages: Math.max(1, Math.ceil(listed / PAGE_SIZE)), counts, everything, delivery, handAdded, shopifyTotal, shopifyRows: tab === "overview" ? await prisma.orderSheet.count({ where: { shop, isManual: false } }) : 0,
    gsheet: gs && {
      mode: gs.mode, id: gs.spreadsheetId, url: gs.scriptUrl, title: gs.spreadsheetTitle, email: gs.saEmail, enabled: gs.enabled,
      lastPushAt: iso(gs.lastPushAt), rows: gs.lastPushRows, lastError: gs.lastError,
    },
    sync: sync && { lastSyncAt: iso(sync.lastSyncAt), lastFullSyncAt: iso(sync.lastFullSyncAt), lastError: sync.lastError, lastCount: sync.lastCount },
    rows: rows.map((r) => toSheetRow(r, ctx)),
  };
}

// How many orders Shopify itself has (asked at most every 10 minutes), to show next to the sheet's own total.
const totalCache = new Map<string, { at: number; n: number | null }>();
async function shopifyOrderTotal(shop: string): Promise<number | null> {
  const hit = totalCache.get(shop);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.n;
  let n: number | null = null;
  try {
    const { gql } = await import("./shopify-data.server.ts"); // loaded only when asked: it needs the Shopify app
    const data = (await Promise.race([
      gql(shop, "query { ordersCount(limit: null) { count } }", {}),
      new Promise((_, no) => setTimeout(() => no(new Error("timeout")), 4_000)),
    ])) as { ordersCount?: { count?: unknown } };
    const c = Number(data?.ordersCount?.count);
    n = Number.isFinite(c) ? c : null;
  } catch {
    n = null;
  }
  totalCache.set(shop, { at: Date.now(), n });
  return n;
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

/** One order row as the sheet shows it (and the CSV exports it). */
function toSheetRow(row: Awaited<ReturnType<typeof prisma.orderSheet.findMany>>[number], ctx: MoneyCtx) {
  const r = applyMoney(row, ctx); // this order's share of its parcel's freight, and its landing price (typed, or from the Landing Sheet)
  const dc = charge(r);
  return {
      id: r.id, isManual: r.isManual, status: r.status,
      // one table row per item; an order without stored items (hand-added row, or not read yet) is one row
      items: parseItems(r.items),
      v: {
        callDate: iso(r.callDate), employeeName: r.employeeName, orderName: r.orderName, orderDate: iso(r.orderDate), customerName: r.customerName,
        productName: r.productName, qty: r.qty, amount: r.amount, paymentType: r.paymentType, primaryMobile: r.primaryMobile,
        altMobile: r.altMobile ?? r.altMobileShopify, fullAddress: r.fullAddress, landmark: r.landmark, city: r.city, state: r.state, pinCode: r.pinCode,
        addressConfirmed: r.addressConfirmed, codConfirmed: r.codConfirmed, deliveryAvailable: r.deliveryAvailable, customerWants: r.customerWants,
        callStatus: r.callStatus, finalDecision: r.finalDecision, remarks: r.manualRemark ?? (r.isManual ? statusLabel(r.status) : sheetRemarks(r.status, r.remarks)), remarkManual: r.manualRemark ? "1" : "", employeeRemark: r.employeeRemark,
        dispatchDate: iso(r.dispatchDate ?? r.dispatchDateShopify), awb: r.awb ?? r.trackingNos ?? r.trackingNo,
        // Delivery Charges: what a person typed, else Delhivery's freight (forward + RTO for a returned order), else Shopify's shipping line (see lib/delhivery.ts)
        deliveryCharges: dc.value,
        deliverySource: r.chargeBilled && dc.source === "delhivery" ? (r.chargePending ? "bill-pending" : r.billedSource === "indiapost" ? "indiapost" : "bill") : dc.source,
        freightRto: hasTracking(r) ? r.freightRto : null, freightNote: hasTracking(r) ? r.freightNote : null,
        landingPrice: r.landingPrice,
        landingFrom: r.landingFrom,
        landingMissing: r.landingMissing.join(", "),
        // filled in by the app: amount - landing price - delivery charges (RTO: minus the delivery charges only; see lib/profit.ts)
        profitLoss: profitLoss({ status: r.status, amount: r.amount, landingPrice: r.landingPrice, deliveryCharges: dc.value }),
      } as Record<string, string | number | null>,
  };
}
