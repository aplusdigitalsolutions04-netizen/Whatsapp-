import prisma from "../db.server.ts";
import { parseItems, SHEET_STATUSES, type SheetStatus } from "./order-map.ts";
import { addPeriod, bucketOrders, dayParam, earliestStart, parseDay, PERIOD_COUNT, PERIOD_KINDS, type PeriodKind } from "./order-periods.ts";
import { statusCounts } from "./order-store.server.ts";
import { profitLoss } from "./profit.ts";
import { deliveryCharge, hasTracking, type RtoMode } from "./delhivery.ts";

const PAGE_SIZE = 50;
const rtoMode = (): RtoMode => ((process.env.DELHIVERY_RTO_MODE ?? "sum").trim().toLowerCase() === "replace" ? "replace" : "sum");
type ChargeInput = { status: string; deliveryCharges: number | null; shippingCharge: number | null; freightForward: number | null; freightRto: number | null; trackingNo: string | null; trackingNos: string | null; awb: string | null };
// no tracking id: no Delhivery charge (a charge a person typed still counts)
const charge = (r: ChargeInput) => deliveryCharge(hasTracking(r) ? r : { ...r, freightForward: null, freightRto: null }, rtoMode());

/**
 * The "Delivery Charges" card: what delivery costs for the orders the page is showing (the same filter: status, search, dates), all pages.
 * Only dispatched orders (with an AWB) that are not cancelled have a delivery cost; `missing` are those without a number yet.
 */
export async function deliverySummary(where: Record<string, unknown>) {
  const rows = await prisma.orderSheet.findMany({
    where: { ...where, isManual: false },
    select: { status: true, deliveryCharges: true, shippingCharge: true, freightForward: true, freightRto: true, trackingNo: true, trackingNos: true, awb: true },
    take: 50_000,
  });
  const mode = rtoMode();
  const out = { total: 0, forward: 0, rto: 0, typed: 0, shopify: 0, orders: 0, withCharge: 0, missing: 0, rtoOrders: 0 };
  for (const r of rows) {
    if (r.status === "Cancelled" || !(r.trackingNo || r.awb)) continue;
    out.orders++;
    const c = charge(r);
    if (c.value === null) {
      out.missing++;
      continue;
    }
    out.withCharge++;
    out.total += c.value;
    if (c.source === "manual") out.typed += c.value;
    else if (c.source === "shopify") out.shopify += c.value; // the shipping line the customer paid: no Delhivery number yet, not a Delhivery cost
    else if (r.status === "RTO") {
      out.rtoOrders++;
      const rto = r.freightRto ?? 0;
      out.rto += mode === "replace" ? c.value : rto;
      out.forward += mode === "replace" ? 0 : c.value - rto;
    } else out.forward += c.value;
  }
  const r2 = (n: number) => Math.round(n * 100) / 100;
  return { ...out, total: r2(out.total), forward: r2(out.forward), rto: r2(out.rto), typed: r2(out.typed), shopify: r2(out.shopify), average: out.withCharge ? r2(out.total / out.withCharge) : 0 };
}

const EXPORT_MAX = 20_000;
const NO_DELIVERY = { total: 0, forward: 0, rto: 0, typed: 0, shopify: 0, orders: 0, withCharge: 0, missing: 0, rtoOrders: 0, average: 0 };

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
    base.OR = ["orderName", "customerName", "primaryMobile", "altMobile", "productName", "awb", "trackingNo", "trackingNos", "employeeName", "city"].map((f) => ({ [f]: { contains: q } }));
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
  return { total, truncated: scope === "all" && total > EXPORT_MAX, rows: rows.map(toSheetRow) };
}

/** Everything the Order Update page needs: rows, counters, the counters by period, filters. */
export async function loadOrderSheet(shop: string, url: URL) {
  const { q, status, page, kind, from, to, tab, base, where } = parseSheetUrl(shop, url);

  const [rows, listed, counts, sync, everything, gs, windowOrders, delivery] = await Promise.all([
    // the table rows are only needed on the Sheet tab
    tab === "sheet" ? prisma.orderSheet.findMany({ where, orderBy, take: PAGE_SIZE, skip: (page - 1) * PAGE_SIZE }) : Promise.resolve([]),
    prisma.orderSheet.count({ where }),
    statusCounts(base),
    prisma.orderSyncState.findUnique({ where: { shop } }),
    prisma.orderSheet.count({ where: { shop } }),
    prisma.googleSheetConfig.findUnique({ where: { shop } }),
    // the counters by period and the Delivery Charges card are only on the Overview tab
    tab === "overview" ? prisma.orderSheet.findMany({ where: { shop, orderDate: { gte: earliestStart(kind) } }, select: { orderDate: true, status: true }, take: 100_000 }) : Promise.resolve([]),
    tab === "overview" ? deliverySummary(where) : Promise.resolve(NO_DELIVERY),
  ]);

  return {
    tab, kind, from: from ? dayParam(from) : "", to: to ? dayParam(to) : "",
    periods: bucketOrders(windowOrders, kind, PERIOD_COUNT[kind]).map((r) => ({
      key: r.key, label: r.label, current: r.current, total: r.total, Delivered: r.Delivered, Unfulfilled: r.Unfulfilled, Fulfilled: r.Fulfilled,
      Cancelled: r.Cancelled, RTO: r.RTO, from: dayParam(r.start), to: dayParam(addPeriod(r.end, "day", -1)),
    })),
    q, status, page, listed, pages: Math.max(1, Math.ceil(listed / PAGE_SIZE)), counts, everything, delivery,
    gsheet: gs && {
      mode: gs.mode, id: gs.spreadsheetId, url: gs.scriptUrl, title: gs.spreadsheetTitle, email: gs.saEmail, enabled: gs.enabled,
      lastPushAt: iso(gs.lastPushAt), rows: gs.lastPushRows, lastError: gs.lastError,
    },
    sync: sync && { lastSyncAt: iso(sync.lastSyncAt), lastFullSyncAt: iso(sync.lastFullSyncAt), lastError: sync.lastError, lastCount: sync.lastCount },
    rows: rows.map(toSheetRow),
  };
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

/** One order row as the sheet shows it (and the CSV exports it). */
function toSheetRow(r: Awaited<ReturnType<typeof prisma.orderSheet.findMany>>[number]) {
  return {
      id: r.id, isManual: r.isManual, status: r.status,
      // one table row per item; an order without stored items (hand-added row, or not read yet) is one row
      items: parseItems(r.items),
      v: {
        callDate: iso(r.callDate), employeeName: r.employeeName, orderName: r.orderName, orderDate: iso(r.orderDate), customerName: r.customerName,
        productName: r.productName, qty: r.qty, amount: r.amount, paymentType: r.paymentType, primaryMobile: r.primaryMobile,
        altMobile: r.altMobile ?? r.altMobileShopify, fullAddress: r.fullAddress, landmark: r.landmark, city: r.city, state: r.state, pinCode: r.pinCode,
        addressConfirmed: r.addressConfirmed, codConfirmed: r.codConfirmed, deliveryAvailable: r.deliveryAvailable, customerWants: r.customerWants,
        callStatus: r.callStatus, finalDecision: r.finalDecision, remarks: r.isManual ? r.status : r.remarks, employeeRemark: r.employeeRemark,
        dispatchDate: iso(r.dispatchDate ?? r.dispatchDateShopify), awb: r.awb ?? r.trackingNos ?? r.trackingNo,
        // Delivery Charges: what a person typed, else Delhivery's freight (forward + RTO for a returned order), else Shopify's shipping line (see lib/delhivery.ts)
        deliveryCharges: charge(r).value,
        deliverySource: charge(r).source,
        freightForward: hasTracking(r) ? r.freightForward : null, freightRto: hasTracking(r) ? r.freightRto : null, freightNote: hasTracking(r) ? r.freightNote : null,
        landingPrice: r.landingPrice,
        // filled in by the app: amount - landing price - delivery charges (RTO: minus the delivery charges only; see lib/profit.ts)
        profitLoss: profitLoss({ status: r.status, amount: r.amount, landingPrice: r.landingPrice, deliveryCharges: charge(r).value }),
      } as Record<string, string | number | null>,
  };
}
