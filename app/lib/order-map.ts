/* eslint-disable @typescript-eslint/no-explicit-any */
// Pure helpers: turn a Shopify Admin GraphQL order into the Order Calling Sheet's Shopify-managed fields.

export const ORDER_SHEET_FIELDS = `
  id legacyResourceId name createdAt updatedAt cancelledAt phone email tags
  displayFinancialStatus displayFulfillmentStatus returnStatus paymentGatewayNames
  currentTotalPriceSet { shopMoney { amount currencyCode } }
  customer { firstName lastName defaultPhoneNumber { phoneNumber } }
  shippingAddress { name address1 address2 city province zip phone }
  billingAddress { name phone }
  shippingLine { originalPriceSet { shopMoney { amount } } }
  lineItems(first: 50) { nodes { title variantTitle quantity currentQuantity sku discountedUnitPriceSet { shopMoney { amount } } } }
  fulfillments(first: 10) { createdAt updatedAt displayStatus deliveredAt estimatedDeliveryAt trackingInfo(first: 3) { company number url } }
`;

export type SheetStatus = "Cancelled" | "RTO" | "Delivered" | "Fulfilled" | "Unfulfilled";

/** The buckets used by the dashboard counters. Each order falls in exactly one status. */
export const SHEET_STATUSES: SheetStatus[] = ["Unfulfilled", "Fulfilled", "Delivered", "Cancelled", "RTO"];

/** The name people see. The stored status stays "Fulfilled" (sent, not yet delivered); it is shown as "In-Transit". */
export const statusLabel = (s: string): string => (s === "Fulfilled" ? "In-Transit" : s);

/**
 * The Remarks cell of an order always starts with the order's own status, so the Google Sheet counters (which read this text) can never
 * disagree with the status the app counts. An old or odd stored remark that does not start with the status is replaced by the status.
 */
export function sheetRemarks(status: string, remarks: string | null | undefined): string {
  const label = statusLabel(status);
  const rl = remarkLabel(remarks).trim();
  if (status === "Unfulfilled") return /^(Unfulfilled|Partially|On hold|Scheduled)/i.test(rl) ? rl : label;
  return rl.toLowerCase().startsWith(label.toLowerCase()) ? rl : label;
}

/** A remark for display: "Fulfilled · Out for Delivery" -> "In-Transit · Out for Delivery"; "Fulfilled · In transit" -> "In-Transit" (not said twice). */
export function remarkLabel(r: string | null | undefined): string {
  const t = String(r ?? "");
  if (!/^Fulfilled/.test(t)) return t;
  return t.replace(/^Fulfilled/, "In-Transit").replace(/^In-Transit · in[ -]?transit$/i, "In-Transit");
}

const human = (s: string) => s.toLowerCase().replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());

/**
 * Status rules (highest priority first):
 *  Cancelled  - order has cancelledAt
 *  RTO        - NEVER decided here. An order is RTO only when the courier's own tracking (Delhivery, looked up by the tracking id) says the parcel
 *               is returned: see lib/delhivery.server.ts (processTrackingQueue) and lib/order-store.server.ts. A Shopify tag or Shopify's customer-return
 *               status is not proof of an RTO, so they no longer make an order RTO.
 *  Delivered  - fully fulfilled AND every live fulfillment reports DELIVERED (fulfilled != delivered)
 *  Fulfilled  - fully fulfilled, not (yet) delivered
 *  Unfulfilled- everything else (not fulfilled, partially fulfilled, on hold, payment pending...)
 */
export function computeStatus(o: any): { status: SheetStatus; remarks: string } {
  const fulfillments: any[] = (o.fulfillments ?? []).filter((f: any) => f?.displayStatus !== "CANCELED");
  const ful: string = o.displayFulfillmentStatus ?? "UNFULFILLED";
  const fin: string = o.displayFinancialStatus ?? "";

  if (o.cancelledAt) return { status: "Cancelled", remarks: "Cancelled" };
  const delivered = fulfillments.length > 0 && fulfillments.every((f) => f.displayStatus === "DELIVERED" || !!f.deliveredAt);
  if (ful === "FULFILLED") {
    if (delivered) return { status: "Delivered", remarks: "Delivered" };
    // the shipment still on its way tells the story (the last one may already be delivered while another is not)
    const open = fulfillments.find((f) => !(f.displayStatus === "DELIVERED" || f.deliveredAt)) ?? fulfillments[fulfillments.length - 1];
    const last = open?.displayStatus;
    return { status: "Fulfilled", remarks: `Fulfilled${last && last !== "FULFILLED" ? ` · ${human(last)}` : ""}` };
  }
  const parts = ["Unfulfilled"];
  if (ful === "PARTIALLY_FULFILLED") parts[0] = "Partially fulfilled";
  else if (ful === "ON_HOLD") parts[0] = "On hold";
  else if (ful === "SCHEDULED") parts[0] = "Scheduled";
  if (fin === "PENDING" || fin === "AUTHORIZED") parts.push("Payment pending");
  return { status: "Unfulfilled", remarks: parts.join(" · ") };
}

/** One item of an order as the sheet shows it (one row each). `unitPrice` is what the customer pays per piece, after discounts. */
export type SheetItem = { name: string; quantity: number; unitPrice: number | null; sku: string | null };

const itemName = (i: any) => (i.variantTitle && i.variantTitle !== "Default Title" ? `${i.title} (${i.variantTitle})` : String(i.title ?? ""));

/** The items still in the order (a fully removed / refunded item has quantity 0 and is left out). */
export function orderItems(o: any): SheetItem[] {
  const items: any[] = o?.lineItems?.nodes ?? [];
  return items
    .filter((i) => (i.currentQuantity ?? i.quantity) > 0)
    .map((i) => {
      const p = Number(i.discountedUnitPriceSet?.shopMoney?.amount);
      return { name: itemName(i), quantity: Number(i.currentQuantity ?? i.quantity ?? 0), unitPrice: Number.isFinite(p) ? Math.round(p * 100) / 100 : null, sku: i.sku ?? null };
    });
}

/** Reads the stored JSON back; anything unreadable gives an empty list (the sheet then falls back to the joined product name). */
export function parseItems(json: string | null | undefined): SheetItem[] {
  if (!json) return [];
  try {
    const a = JSON.parse(json);
    return Array.isArray(a)
      ? a.map((i) => ({ name: String(i?.name ?? ""), quantity: Number(i?.quantity) || 0, unitPrice: Number.isFinite(Number(i?.unitPrice)) && i?.unitPrice !== null ? Number(i.unitPrice) : null, sku: i?.sku ?? null }))
      : [];
  } catch {
    return [];
  }
}

const digits = (s: string | null | undefined) => String(s ?? "").replace(/\D/g, "");
const last10 = (s: string | null | undefined) => digits(s).slice(-10);

export type MappedOrder = {
  shopifyOrderId: string;
  orderName: string | null;
  orderDate: Date | null;
  customerName: string | null;
  productName: string | null;
  qty: number;
  /** JSON of orderItems(): one sheet row per item. */
  items: string;
  amount: number | null;
  currency: string | null;
  paymentType: string | null;
  primaryMobile: string | null;
  altMobileShopify: string | null;
  fullAddress: string | null;
  city: string | null;
  state: string | null;
  pinCode: string | null;
  financialStatus: string | null;
  fulfillmentStatus: string | null;
  deliveryStatus: string | null;
  returnStatus: string | null;
  tags: string | null;
  cancelledAt: Date | null;
  status: SheetStatus;
  remarks: string;
  trackingNo: string | null;
  /** every parcel's tracking number, comma separated ("A, B"); trackingNo is the first one */
  trackingNos: string | null;
  trackingCompany: string | null;
  dispatchDateShopify: Date | null;
  shippingCharge: number | null;
  shopifyUpdatedAt: Date | null;
};

export function paymentType(o: any): string {
  const gateways: string[] = o.paymentGatewayNames ?? [];
  if (gateways.some((g) => /cod|cash on delivery/i.test(g))) return "COD";
  if (["PAID", "PARTIALLY_PAID", "PARTIALLY_REFUNDED", "REFUNDED"].includes(o.displayFinancialStatus)) return "Prepaid";
  return "Payment pending";
}

export function mapShopifyOrder(o: any): MappedOrder {
  const ship = o.shippingAddress ?? {};
  const { status, remarks } = computeStatus(o);
  const fulfillments: any[] = (o.fulfillments ?? []).filter((f: any) => f?.displayStatus !== "CANCELED"); // a cancelled shipment is not a parcel of this order
  const trackings = fulfillments.flatMap((f) => f.trackingInfo ?? []).filter((t: any) => t?.number);
  const tracking = trackings[0];
  const trackingNos = [...new Set(trackings.map((t: any) => String(t.number).trim()))].join(", ");
  const items: any[] = o.lineItems?.nodes ?? [];
  const live = items.filter((i) => (i.currentQuantity ?? i.quantity) > 0);
  const phones = [ship.phone, o.phone, o.customer?.defaultPhoneNumber?.phoneNumber, o.billingAddress?.phone].filter(Boolean) as string[];
  const primary = phones[0] ?? null;
  const alt = phones.find((p) => last10(p) && last10(p) !== last10(primary)) ?? null;
  const dispatched = fulfillments.map((f) => f.createdAt).filter(Boolean).sort()[0];
  const money = o.currentTotalPriceSet?.shopMoney;
  const shipCharge = o.shippingLine?.originalPriceSet?.shopMoney?.amount;
  const deliveryStatus = fulfillments[fulfillments.length - 1]?.displayStatus ?? null;

  return {
    shopifyOrderId: String(o.legacyResourceId ?? String(o.id).split("/").pop()),
    orderName: o.name ?? null,
    orderDate: o.createdAt ? new Date(o.createdAt) : null,
    customerName: ship.name || [o.customer?.firstName, o.customer?.lastName].filter(Boolean).join(" ") || o.billingAddress?.name || null,
    productName: live.map((i) => (i.variantTitle && i.variantTitle !== "Default Title" ? `${i.title} (${i.variantTitle})` : i.title)).join(", ") || null,
    qty: live.reduce((n, i) => n + (i.currentQuantity ?? i.quantity ?? 0), 0),
    items: JSON.stringify(orderItems(o)),
    amount: money ? Number(money.amount) : null,
    currency: money?.currencyCode ?? null,
    paymentType: paymentType(o),
    primaryMobile: primary,
    altMobileShopify: alt,
    fullAddress: [ship.address1, ship.address2].filter(Boolean).join(", ") || null,
    city: ship.city ?? null,
    state: ship.province ?? null,
    pinCode: ship.zip ?? null,
    financialStatus: o.displayFinancialStatus ?? null,
    fulfillmentStatus: o.displayFulfillmentStatus ?? null,
    deliveryStatus,
    returnStatus: o.returnStatus ?? null,
    tags: (o.tags ?? []).join(", ") || null,
    cancelledAt: o.cancelledAt ? new Date(o.cancelledAt) : null,
    status,
    remarks,
    trackingNo: tracking?.number ?? null,
    trackingNos: trackingNos || null,
    trackingCompany: tracking?.company ?? null,
    dispatchDateShopify: dispatched ? new Date(dispatched) : null,
    shippingCharge: shipCharge != null ? Number(shipCharge) : null,
    shopifyUpdatedAt: o.updatedAt ? new Date(o.updatedAt) : null,
  };
}
