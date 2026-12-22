// Money of one order for the Order Update sheet. Pure: no database, no Shopify.
//  - Landing price: from the Landing Sheet (price of one piece of each SKU x quantity), or the order's own typed number.
//  - Delhivery freight: orders that travel in ONE parcel (same tracking id) share its freight equally.
import { parseItems } from "./order-map.ts";

const cents = (n: number) => Math.round(n * 100);

/** The key of a product in the Landing Sheet: its SKU, or "~<product name>" when the product has no SKU. */
export const skuKeyOf = (sku: string | null | undefined, name: string | null | undefined): string => {
  const s = String(sku ?? "").trim();
  return s || `~${String(name ?? "").trim()}`;
};

/** The tracking id that decides which orders share a parcel (the first one). null: no tracking id, or an order sent in several parcels (never split). */
export function parcelKey(r: { awb?: string | null; trackingNo?: string | null; trackingNos?: string | null }): string | null {
  const list = String(r.awb ?? r.trackingNos ?? r.trackingNo ?? "").split(/[,;\s]+/).map((s) => s.trim()).filter(Boolean);
  const distinct = [...new Set(list)];
  return distinct.length === 1 ? distinct[0] : null;
}

/**
 * The share of a parcel's total that one order carries: equal parts in paise, the leftover paise go to the first orders (by id), so the
 * shares of the orders always add up to exactly the total (400 / 3 -> 133.34, 133.33, 133.33).
 */
export function parcelShare(total: number | null, ids: string[], id: string): number | null {
  if (total === null || !Number.isFinite(total)) return null;
  if (ids.length <= 1 || !ids.includes(id)) return total;
  const t = cents(total);
  const base = Math.floor(t / ids.length);
  const extra = t - base * ids.length;
  return (base + (ids.indexOf(id) < extra ? 1 : 0)) / 100;
}

export type LandingCtx = { prices: Map<string, number> };

/** Landing price of an order from the Landing Sheet. value null = cannot be worked out (no items, or an item whose price is not filled in): `missing` names them. */
export function autoLanding(itemsJson: string | null | undefined, prices: Map<string, number>): { value: number | null; missing: string[] } {
  const items = parseItems(itemsJson).filter((i) => i.quantity > 0);
  if (!items.length) return { value: null, missing: [] };
  let total = 0;
  const missing: string[] = [];
  for (const i of items) {
    const p = prices.get(skuKeyOf(i.sku, i.name));
    if (p === undefined) missing.push(String(i.sku ?? "").trim() || i.name);
    else total += p * i.quantity;
  }
  return { value: missing.length ? null : Math.round(total * 100) / 100, missing };
}

/**
 * A landing price typed for a whole order, turned into the price of ONE piece of a SKU of the Landing Sheet.
 * Possible when the order has one SKU (price = typed / pieces), or when only one SKU still has no price (it gets what is left).
 * Otherwise null: the number stays on the order only.
 */
export function pieceFromOrderTotal(itemsJson: string | null | undefined, typed: number, prices: Map<string, number>): { skuKey: string; sku: string | null; name: string; price: number } | null {
  const items = parseItems(itemsJson).filter((i) => i.quantity > 0);
  if (!items.length || !Number.isFinite(typed) || typed < 0) return null;
  const keys = [...new Set(items.map((i) => skuKeyOf(i.sku, i.name)))];
  const pick = (key: string, price: number) => {
    const it = items.find((i) => skuKeyOf(i.sku, i.name) === key)!;
    return { skuKey: key, sku: String(it.sku ?? "").trim() || null, name: it.name, price: Math.round(price * 10_000) / 10_000 };
  };
  if (keys.length === 1) return pick(keys[0], typed / items.reduce((a, i) => a + i.quantity, 0));
  const unknown = keys.filter((k) => !prices.has(k));
  if (unknown.length !== 1) return null;
  const known = items.filter((i) => prices.has(skuKeyOf(i.sku, i.name))).reduce((a, i) => a + prices.get(skuKeyOf(i.sku, i.name))! * i.quantity, 0);
  const pieces = items.filter((i) => skuKeyOf(i.sku, i.name) === unknown[0]).reduce((a, i) => a + i.quantity, 0);
  const left = typed - known;
  return left < 0 || pieces <= 0 ? null : pick(unknown[0], left / pieces);
}

export type MoneyInput = {
  id: string; status: string; isManual?: boolean;
  awb?: string | null; trackingNo?: string | null; trackingNos?: string | null;
  freightForward: number | null; freightRto: number | null;
  /** The real Delhivery bill of the parcel (invoice CSV / billing API); it replaces the estimate above. */
  billedForward?: number | null; billedRto?: number | null;
  /** csv | api | indiapost | wallet | wallet-pending (the wallet figure is one total for forward + return; "-pending": Delhivery has not weighed the parcel yet). */
  billedSource?: string | null;
  landingPrice: number | null; items?: string | null;
};
export type MoneyCtx = { parcels: Map<string, string[]>; prices: Map<string, number> };

/**
 * The order with its parcel share of the freight and its real landing price (typed on the order, else from the Landing Sheet).
 * `landingFrom` says where the number comes from; `landingMissing` lists the SKUs without a price when the order has none.
 */
export function applyMoney<T extends MoneyInput>(r: T, ctx: MoneyCtx): T & { landingFrom: "order" | "sheet" | ""; landingMissing: string[]; chargeBilled: boolean; chargePending: boolean; freightTotal: number | null } {
  const key = parcelKey(r);
  const ids = key && r.status !== "Cancelled" ? ctx.parcels.get(key) ?? [] : [];
  let landing = r.landingPrice;
  let from: "order" | "sheet" | "" = typeof landing === "number" ? "order" : "";
  let missing: string[] = [];
  if (typeof landing !== "number" && !r.isManual) {
    const a = autoLanding(r.items, ctx.prices);
    missing = a.missing;
    if (a.value !== null) {
      landing = a.value;
      from = "sheet";
    }
  }
  // the real bill (when there is one) replaces the estimate; either way the orders of one parcel share it equally
  const fwd = r.billedForward ?? r.freightForward;
  const rto = r.billedRto ?? r.freightRto;
  const chargeBilled = r.billedForward != null && (r.status !== "RTO" || r.billedRto != null);
  // the wallet gives ONE total per parcel (forward and return together): it is shown as it is, not split and not added to a return charge
  const wallet = typeof r.billedSource === "string" && (r.billedSource.startsWith("wallet") || r.billedSource === "indiapost") && r.billedForward != null;
  const total = wallet ? parcelShare(r.billedForward!, ids, r.id) : null;
  return {
    ...r, freightForward: wallet ? total : parcelShare(fwd, ids, r.id), freightRto: wallet ? null : parcelShare(rto, ids, r.id), freightTotal: total,
    landingPrice: landing, landingFrom: from, landingMissing: missing, chargeBilled, chargePending: wallet && r.billedSource === "wallet-pending",
  };
}

/** Builds the parcel table: tracking id -> ids of the orders (not cancelled) in that parcel, sorted so the shares are stable. */
export function buildParcels(rows: { id: string; status: string; awb?: string | null; trackingNo?: string | null; trackingNos?: string | null }[]): Map<string, string[]> {
  const m = new Map<string, string[]>();
  for (const r of rows) {
    const k = parcelKey(r);
    if (!k || r.status === "Cancelled") continue;
    (m.get(k) ?? m.set(k, []).get(k)!).push(r.id);
  }
  for (const ids of m.values()) ids.sort();
  return m;
}
