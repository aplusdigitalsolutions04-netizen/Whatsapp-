import prisma from "../db.server.ts";
import { delhiveryConfig } from "./delhivery.ts";
import { SHEET_STATUSES, type MappedOrder, type SheetStatus } from "./order-map.ts";

/** What an India Post report stored on an order: dropped when the order gets another tracking id (it was about the old parcel). */
export const NO_INDIAPOST = {
  courierSource: null, courierStatus: null, courierRto: false, courierCheckedAt: null,
  billedForward: null, billedRto: null, billedAt: null, billedCheckedAt: null, billedSource: null,
};
const trackingOf = (r: { trackingNo?: string | null; trackingNos?: string | null }) => String(r.trackingNos ?? r.trackingNo ?? "").replace(/[\s,;]+/g, "").toUpperCase();

type Known = { courierRto: boolean; courierStatus: string | null; courierCheckedAt: Date | null; courierSource?: string | null } | null;

/**
 * The status an order really has, given what the courier's own tracking said (see processTrackingQueue in delhivery.server.ts).
 *  - Delhivery says the parcel is returned (RTO): the order is RTO, even if Shopify says Delivered or the order was cancelled afterwards.
 *  - A parcel sent with Delhivery is Delivered only when Delhivery says Delivered (Shopify alone is not trusted, it can show a returned parcel as delivered).
 *    Until Delhivery has answered it stays Fulfilled. If Delhivery does not know the tracking id at all, Shopify's word is used.
 *  - Everything else is Shopify's status. Cancelled, Unfulfilled: untouched.
 * Only active when Delhivery is set up on the server (token + origin pin); otherwise the order keeps Shopify's status.
 */
export function applyCourier<T extends { status: SheetStatus; remarks: string; trackingCompany: string | null }>(data: T, known: Known, env: Record<string, string | undefined> = process.env): T {
  if (known?.courierRto) return { ...data, status: "RTO", remarks: `RTO (${known.courierStatus ?? "Delhivery"})` };
  // India Post's uploaded report is the courier's word for its parcels: a Shopify sync does not undo it
  if (known?.courierSource === "indiapost" && known.courierStatus && data.status !== "Cancelled") {
    return known.courierStatus === "Delivered" ? { ...data, status: "Delivered", remarks: "Delivered" } : { ...data, status: "Fulfilled", remarks: `Fulfilled · ${known.courierStatus}` };
  }
  if (!delhiveryConfig(env).ok || !/delhivery/i.test(data.trackingCompany ?? "")) return data;
  if (known?.courierStatus === "Delivered" && (data.status === "Delivered" || data.status === "Fulfilled")) return { ...data, status: "Delivered", remarks: "Delivered" };
  const unknownToDelhivery = !!known?.courierCheckedAt && !known.courierStatus;
  if (data.status === "Delivered" && !unknownToDelhivery) {
    return { ...data, status: "Fulfilled", remarks: known?.courierStatus ? `Fulfilled · ${known.courierStatus}` : "Fulfilled · Waiting for Delhivery to confirm delivery" };
  }
  return data;
}

/**
 * Writes the Shopify-managed columns of one order. One row per (shop, shopifyOrderId): the unique index
 * makes duplicates impossible, and the create/update race between a webhook and the scheduled sync is
 * settled by the database, not by application checks. Manual (employee) columns are never in `data`,
 * so they survive every sync. An older snapshot never overwrites a newer one.
 */
export async function upsertOrder(shop: string, m: MappedOrder): Promise<"created" | "updated" | "skipped"> {
  const { shopifyOrderId, ...fields } = m;
  const stale = m.shopifyUpdatedAt
    ? { OR: [{ shopifyUpdatedAt: null }, { shopifyUpdatedAt: { lte: m.shopifyUpdatedAt } }] }
    : {};
  try {
    await prisma.orderSheet.create({ data: { shop, shopifyOrderId, ...applyCourier(fields, null), syncedAt: new Date() } });
    return "created";
  } catch (e) {
    if ((e as { code?: string }).code !== "P2002") throw e; // anything but "already exists" is a real failure
  }
  const known = await prisma.orderSheet.findUnique({ where: { shop_shopifyOrderId: { shop, shopifyOrderId } }, select: { courierRto: true, courierStatus: true, courierCheckedAt: true, courierSource: true, awb: true, trackingNo: true, trackingNos: true } });
  const r = await prisma.orderSheet.updateMany({ where: { shop, shopifyOrderId, ...stale }, data: {
    // re-shipped with another tracking id (and no AWB typed by hand that would still point to the old parcel): India Post's word no longer applies
    ...(known?.courierSource === "indiapost" && !known.awb && trackingOf(known) !== trackingOf(fields)
      ? { ...NO_INDIAPOST, ...applyCourier(fields, null) }
      : applyCourier(fields, known)),
    syncedAt: new Date(),
  } });
  return r.count ? "updated" : "skipped";
}

/** Counters for the dashboard: every order sits in exactly one status bucket, so nothing is counted twice. */
export async function statusCounts(where: Record<string, unknown>): Promise<Record<SheetStatus | "total", number>> {
  const rows = await prisma.orderSheet.groupBy({ by: ["status"], where, _count: { _all: true } });
  const by = Object.fromEntries(SHEET_STATUSES.map((s) => [s, 0])) as Record<SheetStatus, number>;
  for (const r of rows) by[r.status as SheetStatus] = r._count._all;
  return { total: Object.values(by).reduce((a, b) => a + b, 0), ...by };
}
