/* eslint-disable @typescript-eslint/no-explicit-any */
// Delhivery (B2C) freight, pure parts (no network, no database): the settings from the environment, the request for the charges estimator,
// how its answer is read, and which number counts as the order's "Delivery Charges". Tested on their own.

export type RtoMode = "sum" | "replace";

export type DelhiveryConfig = {
  token: string;
  originPin: string;
  /** Weight of one piece in grams, used when Shopify has no weight for the product. */
  defaultWeightG: number;
  /** S = surface, E = express. */
  mode: "S" | "E";
  base: string;
  /** Which number of the answer is the charge: "total_amount" (default) or "gross_amount" (before tax), whatever the Delhivery contract shows on the bill. */
  amountField: string;
  /**
   * What the estimator's RTO answer means. "sum" (default): it is the return trip only, so an RTO order costs forward + RTO.
   * "replace": it already includes the forward trip, so an RTO order costs the RTO answer alone.
   */
  rtoMode: RtoMode;
};

type Env = Record<string, string | undefined>;

/** The settings, or the names of the missing ones. Nothing is read from the browser: the token lives only in the server's environment. */
export function delhiveryConfig(env: Env): { ok: true; cfg: DelhiveryConfig } | { ok: false; missing: string[] } {
  const token = (env.DELHIVERY_API_TOKEN ?? "").trim();
  const originPin = (env.DELHIVERY_ORIGIN_PIN ?? "").replace(/\D/g, "");
  const missing: string[] = [];
  if (!token) missing.push("DELHIVERY_API_TOKEN");
  if (originPin.length !== 6) missing.push("DELHIVERY_ORIGIN_PIN");
  if (missing.length) return { ok: false, missing };
  const w = Number(env.DELHIVERY_DEFAULT_WEIGHT_G);
  return {
    ok: true,
    cfg: {
      token,
      originPin,
      defaultWeightG: Number.isFinite(w) && w > 0 ? Math.round(w) : 500,
      mode: (env.DELHIVERY_MODE ?? "S").trim().toUpperCase() === "E" ? "E" : "S",
      base: (env.DELHIVERY_API_BASE ?? "https://track.delhivery.com").trim().replace(/\/+$/, ""),
      amountField: (env.DELHIVERY_AMOUNT_FIELD ?? "total_amount").trim() || "total_amount",
      rtoMode: (env.DELHIVERY_RTO_MODE ?? "sum").trim().toLowerCase() === "replace" ? "replace" : "sum",
    },
  };
}

// ---------- weight ----------

const GRAMS: Record<string, number> = { GRAMS: 1, KILOGRAMS: 1000, OUNCES: 28.3495, POUNDS: 453.592 };

/** Weight of the order in grams: each item's Shopify weight x quantity; a product without a weight counts as `defaultG` per piece. At least 1 g. */
export function orderWeightG(items: { quantity: number; weight?: { value: number; unit: string } | null }[], defaultG: number): number {
  let total = 0;
  for (const i of items) {
    const q = Math.max(0, Number(i.quantity) || 0);
    const v = Number(i.weight?.value);
    const per = Number.isFinite(v) && v > 0 ? v * (GRAMS[String(i.weight?.unit ?? "GRAMS").toUpperCase()] ?? 1) : defaultG;
    total += q * per;
  }
  return Math.max(1, Math.round(total));
}

// ---------- the request ----------

export type EstimateRequest = { destPin: string; weightG: number; status: "Delivered" | "RTO"; cod: boolean; codAmount: number };

/** GET <base>/api/kinko/v1/invoice/charges/.json?md=S&ss=Delivered&d_pin=..&o_pin=..&cgm=..&pt=COD|Pre-paid&cod=..  (header: Authorization: Token ...) */
export function estimateUrl(cfg: DelhiveryConfig, r: EstimateRequest): string {
  const q = new URLSearchParams({
    md: cfg.mode,
    ss: r.status,
    d_pin: r.destPin,
    o_pin: cfg.originPin,
    cgm: String(r.weightG),
    pt: r.cod ? "COD" : "Pre-paid",
    cod: String(r.cod ? Math.max(0, Math.round(r.codAmount)) : 0),
  });
  return `${cfg.base}/api/kinko/v1/invoice/charges/.json?${q.toString()}`;
}

const num = (v: unknown): number | null => {
  const n = typeof v === "string" ? Number(v.replace(/,/g, "")) : Number(v);
  return Number.isFinite(n) ? n : null;
};

export type EstimateResult = { amount: number; zone: string; parts: Record<string, number> };

/** Reads the estimator's answer (an object, or a list with one object). Returns null when no charge can be found in it. */
export function parseEstimate(json: unknown, amountField = "total_amount"): EstimateResult | null {
  const o: any = Array.isArray(json) ? json[0] : json; // eslint-disable-line @typescript-eslint/no-explicit-any
  if (!o || typeof o !== "object") return null;
  const parts: Record<string, number> = {};
  for (const [k, v] of Object.entries(o)) {
    if (/^charge_/i.test(k) && num(v) !== null) parts[k] = num(v)!;
  }
  const chosen = num(o[amountField]) ?? num(o.total_amount) ?? num(o.gross_amount);
  const fromParts = Object.values(parts).reduce((a, b) => a + b, 0);
  const amount = chosen ?? (Object.keys(parts).length ? fromParts : null);
  if (amount === null || amount < 0) return null;
  return { amount: Math.round(amount * 100) / 100, zone: String(o.zone ?? o.charged_zone ?? "").slice(0, 12), parts };
}

export type FreightOrder = { status: string; paymentType: string | null; amount: number | null; pinCode: string | null };

/**
 * Which estimates an order needs.
 *  - forward: the shipment to the customer. COD orders include the COD fee, unless the order came back (RTO): a returned COD parcel was
 *    never collected, so no COD fee is charged and it is estimated as prepaid.
 *  - rto: only for an RTO order, the return trip (status RTO).
 * Cancelled orders and orders without a 6 digit pincode need nothing (they get a note instead).
 */
export function freightPlan(o: FreightOrder, weightG: number): { forward: EstimateRequest | null; rto: EstimateRequest | null; skip?: string } {
  if (o.status === "Cancelled") return { forward: null, rto: null, skip: "cancelled" };
  const pin = String(o.pinCode ?? "").replace(/\D/g, "");
  if (pin.length !== 6) return { forward: null, rto: null, skip: "no 6 digit pincode on the order" };
  const isRto = o.status === "RTO";
  const cod = o.paymentType === "COD" && !isRto;
  return {
    forward: { destPin: pin, weightG, status: "Delivered", cod, codAmount: o.amount ?? 0 },
    rto: isRto ? { destPin: pin, weightG, status: "RTO", cod: false, codAmount: 0 } : null,
  };
}

// ---------- which number is the order's Delivery Charges ----------

export type ChargeRow = {
  status: string | null | undefined;
  deliveryCharges: number | null | undefined; // typed by a person
  shippingCharge: number | null | undefined; // what the CUSTOMER paid Shopify for shipping (not a cost; the last resort)
  freightForward: number | null | undefined;
  freightRto: number | null | undefined;
  /** One real total for the parcel (the Delhivery wallet): forward and return together. It replaces forward / RTO and is never added to them. */
  freightTotal?: number | null;
};

/** An order without any tracking id (Shopify tracking number, tracking numbers of several parcels, or one typed in the sheet) has no Delhivery charge: it is shown blank. */
export const hasTracking = (r: { trackingNo?: string | null; trackingNos?: string | null; awb?: string | null }) => !!(String(r.trackingNo ?? "").trim() || String(r.trackingNos ?? "").trim() || String(r.awb ?? "").trim());

export type DeliveryCharge = { value: number | null; source: "manual" | "delhivery" | "shopify" | "" };

const n2 = (x: number) => Math.round(x * 100) / 100;

/**
 * The Delivery Charges of an order, in this order of trust:
 *  1. what a person typed (always wins),
 *  2. Delhivery's freight: forward (+ RTO for a returned order; see `rtoMode`). An RTO order whose return charge is not fetched yet has no value
 *     (it never falls back to something wrong),
 *  3. nothing: the shipping line Shopify charged the customer is what the CUSTOMER paid, not a cost, so it is never shown as Delivery Charges.
 *     (Parcels sent with another courier stay empty until a person types the charge.)
 */
export function deliveryCharge(r: ChargeRow, rtoMode: RtoMode = "sum"): DeliveryCharge {
  if (typeof r.deliveryCharges === "number" && Number.isFinite(r.deliveryCharges)) return { value: r.deliveryCharges, source: "manual" };
  if (typeof r.freightTotal === "number" && Number.isFinite(r.freightTotal)) return { value: n2(r.freightTotal), source: "delhivery" };
  const fwd = typeof r.freightForward === "number" ? r.freightForward : null;
  const rto = typeof r.freightRto === "number" ? r.freightRto : null;
  if (fwd !== null || rto !== null) {
    if (r.status === "RTO") {
      if (rto === null) return { value: null, source: "" };
      return { value: n2(rtoMode === "replace" ? rto : (fwd ?? 0) + rto), source: "delhivery" };
    }
    return fwd === null ? { value: null, source: "" } : { value: fwd, source: "delhivery" };
  }
  return { value: null, source: "" };
}

// ---------- tracking status (RTO detection) ----------

export type CourierState = { awb: string; status: string; statusType: string; rto: boolean; /** The weight Delhivery charged for the parcel, in grams (null when its answer has none). */ chargedWeightG: number | null };

/** Delhivery's ChargedWeight in grams. A number under 20 cannot be grams for a parcel: it is kilograms. */
export function chargedWeightG(v: unknown): number | null {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n < 20 ? n * 1000 : n);
}

/** Tracking request for up to 50 waybills at once: GET <base>/api/v1/packages/json/?waybill=A,B,C (header: Authorization: Token ...). */
export const trackUrl = (cfg: Pick<DelhiveryConfig, "base">, awbs: string[]) => `${cfg.base}/api/v1/packages/json/?waybill=${awbs.map(encodeURIComponent).join(",")}`;

/**
 * Is this Delhivery status a return to origin? Delhivery calls it "RTO" (also "RTO-Delivered", "RTO In Transit", "Returned", "Return to origin")
 * and uses status type RT for a parcel on its way back. A customer-initiated reverse pickup ("RVP") is not an RTO.
 */
export function isRtoStatus(status: string | null | undefined, statusType?: string | null): boolean {
  const s = String(status ?? "");
  if (/rvp|reverse/i.test(s)) return false;
  return /(^|[^a-z])rto([^a-z]|$)|return(ed)?( to)? ?(origin|shipper|seller)?/i.test(s) || String(statusType ?? "").toUpperCase() === "RT";
}

/** Reads Delhivery's tracking answer: one entry per waybill it knows. Anything unreadable gives an empty list. */
export function parseTracking(json: unknown): CourierState[] {
  const data = (json as { ShipmentData?: unknown } | null)?.ShipmentData;
  if (!Array.isArray(data)) return [];
  const out: CourierState[] = [];
  for (const d of data as { Shipment?: Record<string, any> }[]) {
    const sh = d?.Shipment;
    const awb = String(sh?.AWB ?? sh?.Waybill ?? "").trim();
    const st = sh?.Status ?? {};
    const status = String(st.Status ?? "").trim();
    if (!awb || !status) continue;
    const statusType = String(st.StatusType ?? "").trim();
    out.push({ awb, status, statusType, rto: isRtoStatus(status, statusType), chargedWeightG: chargedWeightG(sh?.ChargedWeight) });
  }
  return out;
}
