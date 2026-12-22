// Delhivery's WALLET REPORT (Delhivery One -> Wallet -> Download report), an .xlsx with the sheets Summary, Deductions, Refunds, ...
//
// It is a ledger. For one parcel (AWB) Delhivery takes the charge of every stage and gives the previous one back:
//   Manifested  debit 113.18                                  (the guess made at pickup)
//   In Transit  debit 132.55, credit 113.18                   (weighed again: the new charge replaces the old one)
//   RTO         debit 129.59, credit 132.55                   (the return replaces it again)
// so what the parcel really costs is  (all debits) - (all credits)  = 129.59.  The column called "Miles" is the money.
//
// Rows that are not about one parcel (an NDR service fee, a bulk freight bill, a lost-parcel claim) are never added to an order:
// they are only counted in `other`, so nothing is hidden and nothing lands on a wrong order.
import { unzipSync, strFromU8 } from "fflate";

export type WalletSheet = { name: string; rows: string[][] };
export type WalletAwb = {
  awb: string;
  /** debits - credits, in rupees (claims left out). Never negative here. */
  net: number;
  debits: number;
  credits: number;
  /** The stage Delhivery last booked: Manifested, In Transit, RTO, Delivered, LOST ... */
  status: string;
  /** The last booking is still the pickup charge (Manifested). For a parcel that is still on its way it can change; for a delivered one it is final. */
  provisional: boolean;
  /** Money Delhivery paid back for a lost parcel (kept apart from the freight). */
  claims: number;
};
export type WalletParse = {
  awbs: WalletAwb[];
  /** AWBs whose credits are more than their debits (the report does not start early enough): not used. */
  negative: string[];
  /** Everything that is not about one parcel: NDR fees, bulk bills, and so on. net = debits - credits. */
  other: { rows: number; net: number };
  claimsTotal: number;
  rows: number;
  duplicates: number;
  from: string;
  to: string;
  problems: string[];
};

const norm = (s: unknown) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
/** A Delhivery waybill: digits only, 10 to 16 of them. (The bulk bills and NDR fees have other numbers.) */
export const isWaybill = (s: string) => /^\d{10,16}$/.test(s);
const paise = (n: number) => Math.round(n * 100);

function describe(raw: string): Record<string, unknown> {
  try {
    const j = JSON.parse(raw);
    return j && typeof j === "object" && !Array.isArray(j) ? (j as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function parseWalletSheets(sheets: WalletSheet[]): WalletParse {
  const out: WalletParse = { awbs: [], negative: [], other: { rows: 0, net: 0 }, claimsTotal: 0, rows: 0, duplicates: 0, from: "", to: "", problems: [] };
  const seen = new Set<string>();
  type Acc = { debit: number; credit: number; claims: number; status: string; statusAt: string };
  const by = new Map<string, Acc>();
  let otherPaise = 0;
  let claimsPaise = 0;
  let readAny = false;

  for (const sh of sheets) {
    const head = (sh.rows[0] ?? []).map(norm);
    const iAwb = head.indexOf("awb");
    const iAmt = head.includes("miles") ? head.indexOf("miles") : head.indexOf("amount");
    if (iAwb < 0 || iAmt < 0) continue; // Summary, Recharges ...: not about parcels
    readAny = true;
    const iTxn = head.indexOf("txnid");
    const iType = head.indexOf("type");
    const iDesc = head.indexOf("description");
    const iTime = head.findIndex((h) => h === "datetime" || h === "date");
    const iStatus = head.indexOf("status");
    const sheetIsCredit = /refund|credit/i.test(sh.name);
    for (const r of sh.rows.slice(1)) {
      if (!r || r.every((c) => !String(c ?? "").trim())) continue;
      if (iStatus >= 0 && String(r[iStatus] ?? "").trim() && !/^success/i.test(String(r[iStatus]).trim())) continue; // a failed or pending entry did not move money
      const amount = Number(String(r[iAmt] ?? "").replace(/[₹,\s]/g, ""));
      if (!Number.isFinite(amount)) continue;
      const t = norm(iType >= 0 ? r[iType] : "");
      const credit = t === "credit" ? true : t === "debit" ? false : sheetIsCredit;
      const time = String(iTime >= 0 ? r[iTime] ?? "" : "").trim();
      let awb = String(r[iAwb] ?? "").trim();
      // a tracking number that Excel turned into 6.7938110002144E+13 is the same number again
      if (/^\d+(\.\d+)?e\+?\d+$/i.test(awb) && Number.isSafeInteger(Number(awb))) awb = String(Number(awb));
      const txn = String(iTxn >= 0 ? r[iTxn] ?? "" : "").trim();
      // the same entry is on "Deductions" and on "AWB Deductions": counted once
      const key = txn ? `t:${txn}` : `r:${time}|${awb}|${amount}|${credit}`;
      if (seen.has(key)) {
        out.duplicates++;
        continue;
      }
      seen.add(key);
      out.rows++;
      if (time) {
        const day = time.slice(0, 10);
        if (!out.from || day < out.from) out.from = day;
        if (!out.to || day > out.to) out.to = day;
      }
      const p = paise(amount);
      const d = describe(String(iDesc >= 0 ? r[iDesc] ?? "" : ""));
      if (!isWaybill(awb)) {
        otherPaise += credit ? -p : p;
        out.other.rows++;
        continue;
      }
      const a = by.get(awb) ?? by.set(awb, { debit: 0, credit: 0, claims: 0, status: "", statusAt: "" }).get(awb)!;
      // "Claim settled": money for a lost parcel, a note instead of a shipment record. It is not freight.
      if ("notes" in d && !("cgm" in d) && !("st" in d)) {
        a.claims += credit ? p : -p;
        claimsPaise += credit ? p : -p;
        continue;
      }
      if (credit) a.credit += p;
      else a.debit += p;
      const st = typeof d.st === "string" ? d.st.trim() : "";
      if (st && time >= a.statusAt) {
        a.status = st;
        a.statusAt = time;
      }
    }
  }
  if (!readAny) {
    out.problems.push("This is not a Delhivery wallet report: no sheet has an AWB column and a Miles (amount) column. Download it from Delhivery One -> Wallet -> Download report.");
    return out;
  }
  for (const [awb, a] of by) {
    const net = a.debit - a.credit;
    if (net < 0) {
      out.negative.push(awb);
      continue;
    }
    out.awbs.push({
      awb, net: net / 100, debits: a.debit / 100, credits: a.credit / 100, status: a.status,
      provisional: /^manifested$/i.test(a.status), claims: a.claims / 100,
    });
  }
  out.other.net = otherPaise / 100;
  out.claimsTotal = claimsPaise / 100;
  if (!out.awbs.length) out.problems.push("No parcel charges found in this report.");
  if (out.negative.length) out.problems.push(`${out.negative.length} AWB${out.negative.length === 1 ? "" : "s"} have more refunds than charges (the report probably starts after their first charge). They were not used. Download the report from the first day.`);
  return out;
}

// ---------- reading the .xlsx (no library for it: an .xlsx is a zip of XML files) ----------

const MAX_ROWS = 300_000;
const unescapeXml = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) => {
    if (e[0] === "#") {
      const n = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : "";
    }
    return ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" } as Record<string, string>)[e.toLowerCase()] ?? "";
  });
const textOf = (xml: string) => [...xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => unescapeXml(m[1])).join("");
const colIndex = (ref: string) => {
  let n = 0;
  for (const ch of ref.replace(/[^A-Z]/gi, "").toUpperCase()) n = n * 26 + ch.charCodeAt(0) - 64;
  return n - 1;
};

/** The sheets of an .xlsx as rows of text. Throws a plain message when the file is not a readable .xlsx. */
export function readXlsx(bytes: Uint8Array): WalletSheet[] {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(bytes, { filter: (f) => f.originalSize < 80_000_000 && /^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/[^/]+\.xml)$/.test(f.name) });
  } catch {
    throw new Error("This file could not be opened. Upload the .xlsx file as Delhivery gave it (or a .csv).");
  }
  const wbXml = files["xl/workbook.xml"] ? strFromU8(files["xl/workbook.xml"]) : "";
  if (!wbXml) throw new Error("This is not an Excel (.xlsx) file.");
  const shared = files["xl/sharedStrings.xml"] ? [...strFromU8(files["xl/sharedStrings.xml"]).matchAll(/<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g)].map((m) => textOf(m[1])) : [];
  const rels = new Map<string, string>();
  if (files["xl/_rels/workbook.xml.rels"]) {
    for (const m of strFromU8(files["xl/_rels/workbook.xml.rels"]).matchAll(/<Relationship\b([^>]*)>/g)) {
      const id = /\bId="([^"]*)"/.exec(m[1])?.[1];
      const target = /\bTarget="([^"]*)"/.exec(m[1])?.[1];
      if (id && target) rels.set(id, target.replace(/^\/?(xl\/)?/, "xl/"));
    }
  }
  const sheets: WalletSheet[] = [];
  let order = 0;
  let budget = MAX_ROWS;
  for (const m of wbXml.matchAll(/<sheet\b([^>]*)>/g)) {
    order++;
    const name = unescapeXml(/\bname="([^"]*)"/.exec(m[1])?.[1] ?? `Sheet${order}`);
    const rid = /\br:id="([^"]*)"/.exec(m[1])?.[1];
    const file = (rid && rels.get(rid)) || `xl/worksheets/sheet${order}.xml`;
    const data = files[file];
    if (!data) continue;
    const rows: string[][] = [];
    // `<row .../>` (an empty row) has no body: it must not swallow the next row
    for (const rm of strFromU8(data).matchAll(/<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g)) {
      if (--budget < 0) throw new Error("This file has too many rows.");
      const cells: string[] = [];
      for (const cm of (rm[1] ?? "").matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = cm[1];
        const body = cm[2] ?? "";
        const ref = /\br="([^"]*)"/.exec(attrs)?.[1];
        const idx = ref ? colIndex(ref) : cells.length;
        const type = /\bt="([^"]*)"/.exec(attrs)?.[1];
        const v = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
        let val = "";
        if (type === "inlineStr") val = textOf(body);
        else if (v !== undefined) val = type === "s" ? shared[Number(v)] ?? "" : unescapeXml(v);
        while (cells.length < idx) cells.push("");
        cells[idx] = val;
      }
      rows.push(cells);
    }
    sheets.push({ name, rows });
  }
  return sheets;
}
