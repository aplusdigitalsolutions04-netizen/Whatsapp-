/* eslint-disable @typescript-eslint/no-explicit-any */
import prisma from "../db.server";
import { logEvent } from "./log.server";
import { scheduleSheetPush } from "./google-sheets.server";
import { parcelKey } from "./order-money";
import { billingApiConfig, billingUrl, parseBillCsv, readPath, type BillLine } from "./delhivery-bill";
import { parseWalletSheets, readXlsx, type WalletSheet } from "./delhivery-wallet";
import { parseCsv } from "./seo/csv";

const g = globalThis as unknown as { __delhiveryBill?: { running: boolean; pauseUntil: number } };
const state = (g.__delhiveryBill ??= { running: false, pauseUntil: 0 });
const CHUNK = 200;
const BILL_BATCH = 10;
const RECHECK_MS = 24 * 3_600_000;
const TIMEOUT_MS = 15_000;
const PAUSE_MS = 5 * 60_000;

/** The orders of each parcel (tracking id) of a shop: orders with several tracking ids are never matched. */
async function ordersByAwb(shop: string, awbs: string[]): Promise<Map<string, { id: string; status: string }[]>> {
  const out = new Map<string, { id: string; status: string }[]>();
  for (let i = 0; i < awbs.length; i += CHUNK) {
    const chunk = awbs.slice(i, i + CHUNK);
    const rows = await prisma.orderSheet.findMany({
      where: { shop, isManual: false, OR: [{ trackingNo: { in: chunk } }, { awb: { in: chunk } }, { trackingNos: { in: chunk } }] },
      select: { id: true, status: true, awb: true, trackingNo: true, trackingNos: true },
    });
    for (const r of rows) {
      const k = parcelKey(r);
      if (k && chunk.includes(k)) (out.get(k) ?? out.set(k, []).get(k)!).push({ id: r.id, status: r.status });
    }
  }
  return out;
}

/** Stores the real bill of a parcel on each of its orders. A missing side (forward / RTO) keeps what is already stored. */
async function storeBill(ids: string[], line: BillLine, source: "csv" | "api", now: Date) {
  const data: Record<string, unknown> = { billedAt: now, billedCheckedAt: now, billedSource: source };
  if (line.forward !== null) data.billedForward = line.forward;
  if (line.rto !== null) data.billedRto = line.rto;
  await prisma.orderSheet.updateMany({ where: { id: { in: ids } }, data });
}

export type BillImport = { awbs: number; matched: number; orders: number; unmatched: string[]; skippedRows: number; problems: string[]; ok: boolean };

/** An uploaded invoice CSV: every AWB found in it gets its real bill; AWBs this shop has no order for are listed. */
export async function importBillCsv(shop: string, text: string): Promise<BillImport> {
  const parsed = parseBillCsv(text.slice(0, 20_000_000));
  const out: BillImport = { awbs: parsed.lines.length, matched: 0, orders: 0, unmatched: [], skippedRows: parsed.skippedRows, problems: parsed.problems, ok: false };
  if (!parsed.lines.length) return out;
  const found = await ordersByAwb(shop, parsed.lines.map((l) => l.awb));
  const now = new Date();
  for (const line of parsed.lines) {
    const orders = found.get(line.awb);
    if (!orders?.length) {
      out.unmatched.push(line.awb);
      continue;
    }
    await storeBill(orders.map((o) => o.id), line, "csv", now);
    out.matched++;
    out.orders += orders.length;
  }
  out.ok = out.matched > 0;
  if (out.matched) {
    scheduleSheetPush(shop);
    await logEvent({ shop, source: "shopify", event: "delhivery_bill_csv", detail: `${out.matched} parcels, ${out.orders} orders` });
  }
  return out;
}

export type WalletImport = {
  awbs: number; matched: number; orders: number; unmatched: string[]; pending: number; negative: string[];
  other: { rows: number; net: number }; claimsTotal: number; rows: number; from: string; to: string; problems: string[]; ok: boolean;
};

/**
 * An uploaded Delhivery wallet report (.xlsx, or its Deductions/Refunds as .csv). The real charge of a parcel = its debits - its credits.
 * Only orders whose tracking id is in the report change; every other order, and every report row without a tracking id, is left alone.
 */
export async function importWalletReport(shop: string, file: { name: string; bytes: Uint8Array }): Promise<WalletImport> {
  const empty: WalletImport = { awbs: 0, matched: 0, orders: 0, unmatched: [], pending: 0, negative: [], other: { rows: 0, net: 0 }, claimsTotal: 0, rows: 0, from: "", to: "", problems: [], ok: false };
  let sheets: WalletSheet[];
  try {
    if (/\.csv$/i.test(file.name)) sheets = [{ name: file.name, rows: parseCsv(new TextDecoder().decode(file.bytes)) }];
    else sheets = readXlsx(file.bytes);
  } catch (e) {
    return { ...empty, problems: [(e as Error).message] };
  }
  const parsed = parseWalletSheets(sheets);
  const out: WalletImport = { ...empty, awbs: parsed.awbs.length, negative: parsed.negative, other: parsed.other, claimsTotal: parsed.claimsTotal, rows: parsed.rows, from: parsed.from, to: parsed.to, problems: parsed.problems };
  if (!parsed.awbs.length) return out;
  const found = await ordersByAwb(shop, parsed.awbs.map((a) => a.awb));
  const now = new Date();
  for (const a of parsed.awbs) {
    const orders = found.get(a.awb);
    if (!orders?.length) {
      out.unmatched.push(a.awb);
      continue;
    }
    // Delhivery books the pickup charge ("Manifested") first and replaces it only when the weight differs. For a parcel that is already
    // delivered or returned that charge is final; only a parcel still on its way can still change.
    const pending = a.provisional && !orders.some((o) => o.status === "Delivered" || o.status === "RTO");
    // one total for forward + return: billedRto 0 only says "no separate return part" (the sheet shows the total)
    await prisma.orderSheet.updateMany({
      where: { id: { in: orders.map((o) => o.id) } },
      data: { billedForward: a.net, billedRto: 0, billedAt: now, billedCheckedAt: now, billedSource: pending ? "wallet-pending" : "wallet" },
    });
    out.matched++;
    out.orders += orders.length;
    if (pending) out.pending++;
  }
  out.ok = out.matched > 0;
  if (out.matched) {
    scheduleSheetPush(shop);
    await logEvent({ shop, source: "shopify", event: "delhivery_wallet_report", detail: `${out.matched} parcels, ${out.orders} orders, ${out.pending} not weighed yet` });
  } else out.problems.push("No parcel of this report matched an order of this store.");
  return out;
}

/** What the Order Update page shows about the billing API. */
export function billingApiStatus(env: Record<string, string | undefined> = process.env) {
  const c = billingApiConfig(env);
  return c.ok ? { configured: true as const, missing: [] as string[] } : { configured: false as const, missing: c.missing };
}

type Deps = { fetchFn?: typeof fetch; env?: Record<string, string | undefined>; shop?: string };

/**
 * One round of the billing API (only when DELHIVERY_BILLING_* are set): up to 10 parcels that are Delivered or RTO and have no real bill yet
 * (each tried at most once a day). Never throws. A Delhivery error pauses the API for 5 minutes and marks nothing as checked.
 */
export async function processBillingQueue(deps: Deps = {}): Promise<{ checked: number; billed: number; failed: number; configured: boolean }> {
  const out = { checked: 0, billed: 0, failed: 0, configured: true };
  const c = billingApiConfig(deps.env ?? process.env);
  if (!c.ok) return { ...out, configured: false };
  if (state.running || Date.now() < state.pauseUntil) return out;
  state.running = true;
  try {
    const now = new Date();
    const rows = await prisma.orderSheet.findMany({
      where: {
        isManual: false, billedAt: null, status: { in: ["Delivered", "RTO"] }, trackingCompany: { contains: "delhivery" },
        OR: [{ trackingNo: { not: null } }, { awb: { not: null } }],
        AND: [{ OR: [{ billedCheckedAt: null }, { billedCheckedAt: { lt: new Date(now.getTime() - RECHECK_MS) } }] }],
        ...(deps.shop ? { shop: deps.shop } : {}),
      },
      orderBy: { orderDate: "desc" },
      take: BILL_BATCH * 3,
      select: { id: true, shop: true, awb: true, trackingNo: true, trackingNos: true },
    });
    const parcels = new Map<string, { shop: string; ids: string[] }>();
    for (const r of rows) {
      const k = parcelKey(r);
      if (!k) continue;
      const key = `${r.shop}\n${k}`;
      (parcels.get(key) ?? parcels.set(key, { shop: r.shop, ids: [] }).get(key)!).ids.push(r.id);
      if (parcels.size >= BILL_BATCH) break;
    }
    for (const [key, p] of parcels) {
      const awb = key.split("\n")[1];
      out.checked++;
      try {
        const res = await (deps.fetchFn ?? fetch)(billingUrl(c, awb), { headers: { Authorization: `Token ${c.token}`, Accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
        if (!res.ok) throw new Error(`Delhivery billing answered HTTP ${res.status}`);
        const json = await res.json();
        const forward = readPath(json, c.forwardPath);
        const rto = c.rtoPath ? readPath(json, c.rtoPath) : null;
        const all = (await ordersByAwb(p.shop, [awb])).get(awb)?.map((o) => o.id) ?? p.ids;
        if (forward === null && rto === null) {
          await prisma.orderSheet.updateMany({ where: { id: { in: all } }, data: { billedCheckedAt: now } }); // no bill for this parcel yet: asked again tomorrow
          continue;
        }
        await storeBill(all, { awb, forward, rto }, "api", now);
        out.billed++;
        scheduleSheetPush(p.shop);
      } catch (e) {
        out.failed++;
        await logEvent({ shop: p.shop, source: "shopify", level: "error", event: "delhivery_billing_failed", detail: `${awb}: ${(e as Error).message}`.slice(0, 200) });
        state.pauseUntil = Date.now() + PAUSE_MS;
        break;
      }
    }
  } finally {
    state.running = false;
  }
  return out;
}
