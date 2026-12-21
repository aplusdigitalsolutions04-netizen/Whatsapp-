// The REAL Delhivery bill of a parcel, as opposed to the estimate from the charges calculator. Pure functions: no database, no network.
// Two sources: an invoice CSV the owner uploads (Delhivery One -> Finances -> Invoice Management -> transactions CSV), or Delhivery's billing API
// when the owner has one (its address and the place of the amounts in its answer are set in the server environment).
import { parseCsv } from "./seo/csv.ts";

export type BillLine = { awb: string; forward: number | null; rto: number | null };
export type BillParse = { lines: BillLine[]; format: "columns" | "typed" | ""; skippedRows: number; problems: string[] };

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
const AWB_HEADERS = new Set(["awb", "awbno", "awbnumber", "waybill", "waybillno", "waybillnumber", "trackingno", "trackingnumber", "trackingid", "lrno", "lrnumber"]);
const TYPE_HEADERS = new Set(["type", "chargetype", "chargename", "charge", "description", "particular", "particulars", "category", "transactiontype", "shipmenttype", "status"]);
const AMOUNT_HEADERS = new Set(["amount", "totalamount", "chargeamount", "grossamount", "netamount", "value", "total", "totalcharges", "charges"]);
const FORWARD_HEADERS = new Set(["forward", "forwardcharge", "forwardcharges", "freight", "freightcharge", "freightcharges", "deliverycharge", "deliverycharges", "shippingcharge", "shippingcharges", "forwardfreight", "totalfreight"]);

/** "₹1,234.50", "1234.5", "(80)" -> number; anything else -> null. */
export function parseMoney(v: string | null | undefined): number | null {
  let s = String(v ?? "").trim();
  if (!s) return null;
  const neg = /^\(.*\)$/.test(s) || /^-/.test(s);
  s = s.replace(/[^0-9.]/g, "");
  if (!s || s === ".") return null;
  const n = Number(s);
  return Number.isFinite(n) ? (neg ? -n : n) : null;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Reads an invoice CSV. Two layouts are understood (the header names are matched loosely: capital letters, spaces and signs do not matter):
 *  - columns: AWB, a forward / freight / delivery charge column and (optional) an RTO column: one row per parcel;
 *  - typed:   AWB, a charge type (anything with "rto" or "return" in it is the way back, the rest is the way to the customer) and an amount:
 *             one row per charge, so a parcel with several rows is added up.
 * Rows of the same AWB are added up in both layouts.
 */
export function parseBillCsv(text: string): BillParse {
  const rows = parseCsv(text).filter((r) => r.some((c) => c.trim()));
  const out: BillParse = { lines: [], format: "", skippedRows: 0, problems: [] };
  if (rows.length < 2) {
    out.problems.push("The file has no rows. The first row must be the column names.");
    return out;
  }
  const head = rows[0].map(norm);
  const awbCol = head.findIndex((h) => AWB_HEADERS.has(h));
  if (awbCol < 0) {
    out.problems.push("No AWB column found. Name the column AWB (or Waybill / Tracking No).");
    return out;
  }
  const rtoCol = head.findIndex((h, i) => i !== awbCol && /rto|return/.test(h));
  const typeCol = head.findIndex((h, i) => i !== awbCol && i !== rtoCol && TYPE_HEADERS.has(h));
  const fwdCol = head.findIndex((h, i) => i !== awbCol && i !== rtoCol && FORWARD_HEADERS.has(h));
  const amountCol = head.findIndex((h, i) => i !== awbCol && i !== rtoCol && i !== typeCol && i !== fwdCol && AMOUNT_HEADERS.has(h));
  const typed = typeCol >= 0 && amountCol >= 0 && rtoCol < 0 && fwdCol < 0;
  if (!typed && fwdCol < 0 && rtoCol < 0 && amountCol < 0) {
    out.problems.push("No charge column found. Use the columns AWB, Forward Charge, RTO Charge (or AWB, Charge Type, Amount).");
    return out;
  }
  out.format = typed ? "typed" : "columns";
  const sums = new Map<string, { forward: number | null; rto: number | null }>();
  for (const r of rows.slice(1)) {
    const awb = String(r[awbCol] ?? "").trim().replace(/^'/, "");
    if (!awb) {
      out.skippedRows++;
      continue;
    }
    if (/e\+/i.test(awb)) {
      out.problems.push(`AWB ${awb} was turned into a short number by Excel. Format the AWB column as Text and save the CSV again.`);
      out.skippedRows++;
      continue;
    }
    let forward: number | null = null;
    let rto: number | null = null;
    if (typed) {
      const amount = parseMoney(r[amountCol]);
      if (amount === null) {
        out.skippedRows++;
        continue;
      }
      if (/rto|return/i.test(String(r[typeCol] ?? ""))) rto = amount;
      else forward = amount;
    } else {
      forward = fwdCol >= 0 ? parseMoney(r[fwdCol]) : amountCol >= 0 ? parseMoney(r[amountCol]) : null;
      rto = rtoCol >= 0 ? parseMoney(r[rtoCol]) : null;
      if (forward === null && rto === null) {
        out.skippedRows++;
        continue;
      }
    }
    const cur = sums.get(awb) ?? { forward: null, rto: null };
    if (forward !== null) cur.forward = (cur.forward ?? 0) + forward;
    if (rto !== null) cur.rto = (cur.rto ?? 0) + rto;
    sums.set(awb, cur);
  }
  out.lines = [...sums].map(([awb, v]) => ({ awb, forward: v.forward === null ? null : r2(v.forward), rto: v.rto === null ? null : r2(v.rto) }));
  if (!out.lines.length) out.problems.push("No row with an AWB and a charge was found.");
  return out;
}

// ---------- billing API (only when the owner has one) ----------

export type BillingApiConfig = { ok: true; url: string; token: string; forwardPath: string; rtoPath: string } | { ok: false; missing: string[] };

/**
 * DELHIVERY_BILLING_URL          the address, with {awb} where the tracking number goes, e.g. https://example.delhivery.com/charges?waybill={awb}
 * DELHIVERY_BILLING_FORWARD_PATH where the amount of the trip to the customer is in the JSON answer, e.g. data.0.freight_total
 * DELHIVERY_BILLING_RTO_PATH     (optional) the same for the return trip
 * DELHIVERY_BILLING_TOKEN        (optional) its token; DELHIVERY_API_TOKEN is used when it is not set
 */
export function billingApiConfig(env: Record<string, string | undefined> = process.env): BillingApiConfig {
  const url = (env.DELHIVERY_BILLING_URL ?? "").trim();
  const forwardPath = (env.DELHIVERY_BILLING_FORWARD_PATH ?? "").trim();
  const token = (env.DELHIVERY_BILLING_TOKEN ?? env.DELHIVERY_API_TOKEN ?? "").trim();
  const missing: string[] = [];
  if (!url) missing.push("DELHIVERY_BILLING_URL");
  else if (!/^https:\/\/[^\s]+$/.test(url) || !url.includes("{awb}")) missing.push("DELHIVERY_BILLING_URL (must start with https:// and contain {awb})");
  if (!forwardPath) missing.push("DELHIVERY_BILLING_FORWARD_PATH");
  if (!token) missing.push("DELHIVERY_BILLING_TOKEN");
  return missing.length ? { ok: false, missing } : { ok: true, url, token, forwardPath, rtoPath: (env.DELHIVERY_BILLING_RTO_PATH ?? "").trim() };
}

export const billingUrl = (cfg: { url: string }, awb: string) => cfg.url.split("{awb}").join(encodeURIComponent(awb));

/** Reads a value from JSON by a dotted path ("data.0.freight"): numbers and numeric text become a number, anything else null. */
export function readPath(json: unknown, path: string): number | null {
  if (!path) return null;
  let cur: any = json; // eslint-disable-line @typescript-eslint/no-explicit-any
  for (const part of path.split(".").filter(Boolean)) {
    if (cur === null || cur === undefined) return null;
    cur = Array.isArray(cur) && /^\d+$/.test(part) ? cur[Number(part)] : cur[part];
  }
  if (typeof cur === "number") return Number.isFinite(cur) ? r2(cur) : null;
  return typeof cur === "string" ? (parseMoney(cur) === null ? null : r2(parseMoney(cur)!)) : null;
}
