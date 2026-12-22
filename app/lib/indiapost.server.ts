import prisma from "../db.server";
import { logEvent } from "./log.server";
import { scheduleSheetPush } from "./google-sheets.server";
import { parcelKey, parcelShare } from "./order-money";
import { normArticle, parseIndiaPost, type IndiaPostItem } from "./indiapost";
import { readXlsx, type WalletSheet } from "./delhivery-wallet";
import { parseCsv } from "./seo/csv";

export type IndiaPostImport = {
  articles: number; matched: number; orders: number; delivered: number; rto: number; transit: number; charged: number;
  /** Matched orders where a typed Delivery Charge stays on top of India Post's tariff. */
  typed: number; unmatched: string[]; skippedRows: number; gemRows: number; problems: string[]; ok: boolean;
};

type Row = { id: string; status: string; isManual: boolean; awb: string | null; trackingNo: string | null; trackingNos: string | null; deliveryCharges: number | null; courierSource: string | null; courierStatus: string | null; courierRto: boolean };

/** What the report changes on one order: its status and, when the file has a tariff, the real delivery charge. */
function changes(row: Row, item: IndiaPostItem, tariff: number | null, now: Date) {
  // an older report uploaded later must not send a finished parcel back to "on the way"
  const finished = row.courierSource === "indiapost" && (row.courierRto || row.courierStatus === "Delivered");
  const data: Record<string, unknown> = {};
  if (tariff !== null) Object.assign(data, { billedForward: tariff, billedRto: 0, billedAt: now, billedCheckedAt: now, billedSource: "indiapost" });
  if (!item.event || (finished && item.state === "transit")) return data;
  const set = (status: string, remarks: string) => Object.assign(data, { status, remarks: row.isManual ? status : remarks });
  Object.assign(data, { courierSource: "indiapost", courierCheckedAt: now, courierRto: item.state === "rto", courierStatus: item.state === "delivered" ? "Delivered" : item.event });
  if (item.state === "rto") set("RTO", `RTO (${item.event})`);
  else if (row.status !== "Cancelled") {
    if (item.state === "delivered") set("Delivered", "Delivered");
    else set("Fulfilled", `Fulfilled · ${item.event}`);
  }
  return data;
}

/**
 * An uploaded India Post report: the orders whose tracking id is in it get India Post's status and tariff.
 * Every other order is left alone, and no order is created for an article that has none.
 */
export async function importIndiaPostReport(shop: string, file: { name: string; bytes: Uint8Array }): Promise<IndiaPostImport> {
  const out: IndiaPostImport = { articles: 0, matched: 0, orders: 0, delivered: 0, rto: 0, transit: 0, charged: 0, typed: 0, unmatched: [], skippedRows: 0, gemRows: 0, problems: [], ok: false };
  let sheets: WalletSheet[];
  try {
    sheets = /\.csv$/i.test(file.name) ? [{ name: file.name, rows: parseCsv(new TextDecoder().decode(file.bytes)) }] : readXlsx(file.bytes);
  } catch (e) {
    out.problems.push((e as Error).message);
    return out;
  }
  const parsed = parseIndiaPost(sheets);
  Object.assign(out, { articles: parsed.items.length, skippedRows: parsed.skippedRows, gemRows: parsed.gemRows, problems: parsed.problems });
  if (!parsed.items.length) return out;

  const rows: Row[] = await prisma.orderSheet.findMany({
    where: { shop, OR: [{ trackingNo: { not: null } }, { awb: { not: null } }, { trackingNos: { not: null } }] },
    select: { id: true, status: true, isManual: true, awb: true, trackingNo: true, trackingNos: true, deliveryCharges: true, courierSource: true, courierStatus: true, courierRto: true },
  });
  const byArticle = new Map<string, Row[]>();
  for (const r of rows) {
    const k = parcelKey(r);
    if (!k) continue; // several tracking ids on one order: never guessed
    const a = normArticle(k);
    (byArticle.get(a) ?? byArticle.set(a, []).get(a)!).push(r);
  }

  const now = new Date();
  for (const item of parsed.items) {
    const all = byArticle.get(item.article);
    if (!all?.length) {
      out.unmatched.push(item.article);
      continue;
    }
    // a Shopify order and a hand-added copy of it: only the Shopify order (the tariff is not counted twice)
    const shopify = all.filter((r) => !r.isManual);
    const hit = (shopify.length ? shopify : all).sort((a, b) => a.id.localeCompare(b.id));
    const ids = hit.map((r) => r.id);
    for (const r of hit) {
      // Shopify orders of one parcel all store the parcel total (it is shared when shown); hand-added rows store their share
      const tariff = item.tariff !== null && r.isManual ? parcelShare(item.tariff, ids, r.id) : item.tariff;
      const data = changes(r, item, tariff, now);
      if (Object.keys(data).length) await prisma.orderSheet.update({ where: { id: r.id }, data });
      if (r.deliveryCharges !== null) out.typed++;
    }
    out.matched++;
    out.orders += hit.length;
    out[item.state]++;
    if (item.tariff !== null) out.charged++;
  }
  out.ok = out.matched > 0;
  if (out.matched) {
    scheduleSheetPush(shop);
    await logEvent({ shop, source: "shopify", event: "indiapost_report", detail: `${out.matched} articles, ${out.orders} orders` });
  } else out.problems.push("No article number of this file is the tracking id of an order here.");
  return out;
}
