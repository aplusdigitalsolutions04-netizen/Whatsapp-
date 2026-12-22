import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { Form, Link, useActionData, useFetcher, useLoaderData, useNavigation } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { Download, ExternalLink, LayoutDashboard, Pin, PinOff, Plus, RefreshCw, Sheet, Table2, X } from "lucide-react";
import prisma from "../db.server";
import { authenticate } from "../shopify.server";
import { SHEET_STATUSES, statusLabel, type SheetStatus } from "../lib/order-map";
import { profitTone } from "../lib/profit";
import { pieceFromOrderTotal } from "../lib/order-money";
import { exportOrderSheet, loadOrderSheet } from "../lib/order-sheet-data.server";
import { toCsv } from "../lib/seo/csv";
import { istDay } from "../lib/ist-day";
import { encryptSecret } from "../lib/secret.server";
import { appsScriptCode, isScriptUrl, parseServiceAccount, spreadsheetIdFrom } from "../lib/google-sheet-format";
import { callScript, prepareSheet, pushOrders, scheduleSheetPush, scriptToken } from "../lib/google-sheets.server";
import { runSync } from "../lib/order-sync.server";
import { delhiveryStatus, freightPending, requestFreightNow, resetFreight } from "../lib/delhivery.server";
import { importWalletReport, type WalletImport } from "../lib/delhivery-bill.server";
import { NO_INDIAPOST } from "../lib/order-store.server";
import { importIndiaPostReport, type IndiaPostImport } from "../lib/indiapost.server";
import { useAutoRefresh } from "../components/useAutoRefresh";
import { Badge, Banner, Card, Page } from "../components/ui";
import { ProgressBar } from "../components/ProgressBar";
import { getTask, startTask } from "../lib/progress.server";

const YESNO = ["Yes", "No", "Pending"];
const CALL_STATUS = ["Connected", "Not Picked", "Busy", "Switched Off", "Wrong Number", "Call Back Later"];
const FINAL = ["Confirmed", "Cancelled", "On Hold", "Reschedule", "Pending"];

// Columns live in the exact order requested. `kind` drives the editor; `src` says who owns the value.
type Col = { key: string; label: string; kind: "text" | "date" | "number" | "select" | "readonly" | "remark"; opts?: string[]; src: "manual" | "shopify"; w?: number };
const COLS: Col[] = [
  { key: "orderName", label: "Order ID", kind: "text", src: "shopify", w: 90 },
  { key: "callDate", label: "Call Date", kind: "date", src: "manual", w: 118 },
  { key: "employeeName", label: "Employee Name", kind: "text", src: "manual", w: 130 },
  { key: "orderDate", label: "Order Date", kind: "date", src: "shopify", w: 118 },
  { key: "customerName", label: "Customer Name", kind: "text", src: "shopify", w: 150 },
  { key: "productName", label: "Item Name", kind: "text", src: "shopify", w: 240 },
  { key: "qty", label: "Qty", kind: "number", src: "shopify", w: 60 },
  { key: "unitPrice", label: "Unit Price", kind: "readonly", src: "shopify", w: 90 },
  { key: "amount", label: "Order Amount", kind: "number", src: "shopify", w: 110 },
  { key: "paymentType", label: "Payment Type", kind: "text", src: "shopify", w: 110 },
  { key: "primaryMobile", label: "Primary Mobile", kind: "text", src: "shopify", w: 130 },
  { key: "altMobile", label: "Alternate Mobile", kind: "text", src: "manual", w: 130 },
  { key: "fullAddress", label: "Full Address", kind: "text", src: "shopify", w: 280 },
  { key: "landmark", label: "Landmark", kind: "text", src: "manual", w: 140 },
  { key: "city", label: "City", kind: "text", src: "shopify", w: 110 },
  { key: "state", label: "State", kind: "text", src: "shopify", w: 110 },
  { key: "pinCode", label: "PIN Code", kind: "text", src: "shopify", w: 90 },
  { key: "addressConfirmed", label: "Address Confirmed", kind: "select", opts: YESNO, src: "manual", w: 120 },
  { key: "codConfirmed", label: "COD Amount Confirmed", kind: "select", opts: YESNO, src: "manual", w: 130 },
  { key: "deliveryAvailable", label: "Delivery Available", kind: "select", opts: YESNO, src: "manual", w: 120 },
  { key: "customerWants", label: "Customer Wants Order", kind: "select", opts: YESNO, src: "manual", w: 130 },
  { key: "callStatus", label: "Call Status", kind: "select", opts: CALL_STATUS, src: "manual", w: 130 },
  { key: "finalDecision", label: "Final Decision", kind: "select", opts: FINAL, src: "manual", w: 120 },
  { key: "remarks", label: "Remarks", kind: "remark", src: "shopify", w: 250 },
  { key: "employeeRemark", label: "Employee Remark", kind: "text", src: "manual", w: 220 },
  { key: "dispatchDate", label: "Dispatch Date", kind: "date", src: "manual", w: 118 },
  { key: "awb", label: "AWB/Tracking No.", kind: "text", src: "manual", w: 150 },
  { key: "freightRto", label: "RTO Charges", kind: "readonly", src: "shopify", w: 105 },
  { key: "deliveryCharges", label: "Delivery Charges", kind: "number", src: "manual", w: 115 },
  { key: "landingPrice", label: "Landing Price", kind: "number", src: "manual", w: 110 },
  { key: "profitLoss", label: "Profit / Loss", kind: "readonly", src: "shopify", w: 110 },
];

// Writable fields. Shopify-owned columns are only writable on rows added by hand (a sync would overwrite them otherwise).
const MANUAL_FIELDS = new Set(COLS.filter((c) => c.src === "manual").map((c) => c.key));
const ROW_FIELDS = new Set(["orderName", "orderDate", "customerName", "productName", "qty", "amount", "paymentType", "primaryMobile", "fullAddress", "city", "state", "pinCode"]);
const DATE_FIELDS = new Set(["callDate", "dispatchDate", "orderDate"]);
/** The columns that are about one ITEM; every item row shows them. The other columns are about the whole order (first row only). */
const ITEM_COLS = new Set(["orderName", "productName", "qty", "unitPrice"]);
const DC_TITLE: Record<string, string> = {
  manual: "Typed by you. Clear the box to use Delhivery's charge again.",
  delhivery: "Delhivery freight (automatic): forward, plus the return trip for an RTO order. Type a number to replace it.",
  bill: "The real Delhivery charge (from your wallet report). Type a number to replace it.",
  indiapost: "India Post tariff (from your India Post report). Type a number to replace it.",
  "bill-pending": "The charge Delhivery booked at pickup. The parcel is not delivered yet and Delhivery changes the charge if its weight differs, so upload the wallet report again later. Type a number to replace it.",
  shopify: "No Delhivery charge yet: this is the shipping line the customer paid in Shopify. Type a number or fetch Delhivery charges.",
};
const NUM_FIELDS = new Set(["amount", "deliveryCharges", "landingPrice", "qty"]);

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const data = await loadOrderSheet(session.shop, new URL(request.url));
  const delhivery = { ...delhiveryStatus(), pending: await freightPending(session.shop).catch(() => 0) };
  return { ...data, delhivery, script: appsScriptCode(scriptToken(session.shop)), tasks: [getTask(session.shop, "sync"), getTask(session.shop, "sheet")].filter((t): t is NonNullable<typeof t> => t !== null) };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;
  const form = await request.formData();
  const intent = String(form.get("intent"));

  if (intent === "sync" || intent === "full") {
    void runSync(shop, intent === "full" ? "full" : "auto"); // runs in the background; the page auto-refreshes
    return { ok: true, message: intent === "full" ? "Full history sync started." : "Sync started." };
  }
  if (intent === "gs-connect-script") {
    const url = String(form.get("scriptUrl") ?? "").trim();
    if (!isScriptUrl(url)) return { ok: false, message: "Paste the Web app link Google gave after Deploy (it starts with https://script.google.com/macros/s/ and ends with /exec)." };
    try {
      const pong = await callScript(url, scriptToken(shop), { action: "ping" });
      const data = { spreadsheetId: spreadsheetIdFrom(String(pong.url ?? "")) ?? "apps-script", spreadsheetTitle: String(pong.title ?? ""), saEmail: "apps-script", saKeyEnc: encryptSecret("apps-script"), mode: "script", scriptUrl: url, enabled: true, formatted: false, lastError: null };
      await prisma.googleSheetConfig.upsert({ where: { shop }, create: { shop, ...data }, update: data });
    } catch (e) {
      return { ok: false, message: (e as Error).message };
    }
    startTask(shop, "sheet", "Loading your orders into Google Sheet");
    void pushOrders(shop);
    return { ok: true, message: "Google Sheet connected. Loading your orders into it now…" };
  }
  if (intent === "gs-connect") {
    const sa = parseServiceAccount(String(form.get("key") ?? ""));
    const id = spreadsheetIdFrom(String(form.get("url") ?? ""));
    if (!sa) return { ok: false, message: "That doesn't look like a Google service-account key (the .json file). Paste its full contents." };
    if (!id) return { ok: false, message: "Paste the Google Sheet link (or its ID)." };
    try {
      const t = await prepareSheet(sa.email, sa.privateKey, id);
      const data = { spreadsheetId: id, spreadsheetTitle: t.title, saEmail: sa.email, saKeyEnc: encryptSecret(sa.privateKey), enabled: true, formatted: false, lastError: null };
      await prisma.googleSheetConfig.upsert({ where: { shop }, create: { shop, ...data }, update: data });
    } catch (e) {
      return { ok: false, message: (e as Error).message };
    }
    startTask(shop, "sheet", "Loading your orders into Google Sheet");
    void pushOrders(shop); // first load runs in the background
    return { ok: true, message: "Google Sheet connected. Loading your orders into it now…" };
  }
  if (intent === "gs-push") {
    startTask(shop, "sheet", "Sending orders to Google Sheet");
    void pushOrders(shop);
    return { ok: true, message: "Sending orders to Google Sheet…" };
  }
  if (intent === "gs-disconnect") {
    await prisma.googleSheetConfig.deleteMany({ where: { shop } });
    return { ok: true, message: "Google Sheet disconnected. Your sheet keeps its last data; nothing more is sent." };
  }
  if (intent === "wallet-report") {
    const file = form.get("file");
    if (!(file instanceof File) || !file.size) return { ok: false, message: "Choose the wallet report file (.xlsx) first." };
    if (file.size > 15_000_000) return { ok: false, message: "This file is too big (over 15 MB)." };
    const w = await importWalletReport(shop, { name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) });
    if (!w.ok) return { ok: false, message: w.problems[0] ?? "No parcel of this report matched an order of this store.", wallet: w };
    return { ok: true, message: `Real Delhivery charges saved for ${w.matched.toLocaleString()} parcel${w.matched === 1 ? "" : "s"} (${w.orders.toLocaleString()} orders).`, wallet: w };
  }
  if (intent === "indiapost-report") {
    const file = form.get("file");
    if (!(file instanceof File) || !file.size) return { ok: false, message: "Choose the India Post report file (.xlsx or .csv) first." };
    if (file.size > 15_000_000) return { ok: false, message: "This file is too big (over 15 MB)." };
    const p = await importIndiaPostReport(shop, { name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) });
    if (!p.ok) return { ok: false, message: p.problems[0] ?? "No article of this file matched an order.", indiapost: p };
    return { ok: true, message: `India Post report saved for ${p.matched.toLocaleString()} parcel${p.matched === 1 ? "" : "s"} (${p.orders.toLocaleString()} orders): ${p.delivered} delivered, ${p.rto} RTO, ${p.transit} in transit.`, indiapost: p };
  }
  if (intent === "freight-fetch") {
    const st = delhiveryStatus();
    if (!st.configured) return { ok: false, message: `Delhivery is not set up on the server yet. Missing: ${st.missing.join(", ")}.` };
    const n = await requestFreightNow(shop);
    return { ok: true, message: n ? `${n} order${n === 1 ? "" : "s"} are being checked with Delhivery now (10 every 10 seconds).` : "Every dispatched order already has its Delhivery charge." };
  }
  if (intent === "freight-reset") {
    const st = delhiveryStatus();
    if (!st.configured) return { ok: false, message: `Delhivery is not set up on the server yet. Missing: ${st.missing.join(", ")}.` };
    const n = await resetFreight(shop);
    return { ok: true, message: `${n.toLocaleString()} orders will get their Delhivery charge again (10 every 10 seconds). Charges you typed are kept.` };
  }
  if (intent === "export") {
    // the same filters as the page (they are in the address); all pages, or just the page on screen
    const at = new URL(request.url);
    const qs = String(form.get("qs") ?? "");
    if (qs.startsWith("?")) at.search = qs; // the page's own search / status / page number, sent explicitly
    const data = await exportOrderSheet(shop, at, form.get("scope") === "page" ? "page" : "all");
    return { ok: true, export: data };
  }
  if (intent === "add") {
    await prisma.orderSheet.create({
      data: { shop, shopifyOrderId: `manual-${crypto.randomUUID()}`, isManual: true, orderDate: new Date(), callDate: new Date(), status: "Unfulfilled", remarks: "Unfulfilled" },
    });
    scheduleSheetPush(shop);
    return { ok: true, message: "Row added at the top." };
  }

  const id = String(form.get("id") ?? "");
  const row = await prisma.orderSheet.findFirst({ where: { id, shop } });
  if (!row) return { ok: false, message: "Order not found." };

  if (intent === "delete") {
    if (!row.isManual) return { ok: false, message: "Shopify orders can't be deleted; they sync from your store." };
    await prisma.orderSheet.delete({ where: { id } });
    scheduleSheetPush(shop);
    return { ok: true, message: "Row deleted." };
  }

  if (intent === "edit") {
    const field = String(form.get("field") ?? "");
    const raw = String(form.get("value") ?? "").trim().slice(0, 1000);
    // Remarks: free text for every row (empty = back to the automatic one). It never changes the status.
    if (field === "remarks") {
      await prisma.orderSheet.update({ where: { id }, data: { manualRemark: raw || null } });
      scheduleSheetPush(shop);
      return { ok: true };
    }
    // Only the status of hand-added rows is editable (Shopify rows get it from Shopify).
    if (field === "status") {
      if (!row.isManual || !SHEET_STATUSES.includes(raw as SheetStatus)) return { ok: false, message: "Status is managed by Shopify." };
      await prisma.orderSheet.update({ where: { id }, data: { status: raw, remarks: raw } });
      scheduleSheetPush(shop);
      return { ok: true };
    }
    if (!MANUAL_FIELDS.has(field) && !(row.isManual && ROW_FIELDS.has(field))) return { ok: false, message: "This column comes from Shopify and can't be edited." };

    let value: string | number | Date | null = raw || null;
    if (value && DATE_FIELDS.has(field)) {
      const d = new Date(`${raw}T12:00:00Z`);
      if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== raw) return { ok: false, message: "Invalid date." }; // 30 Feb must not roll over to 2 Mar
      value = d;
    } else if (value && NUM_FIELDS.has(field)) {
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0) return { ok: false, message: "Enter a valid number." };
      value = field === "qty" ? Math.round(n) : n;
    }
    if (field === "qty" && value === null) value = 0;
    // A landing price typed for a Shopify order: when it tells the price of one SKU that the Landing Sheet does not have yet, it goes into the Landing Sheet
    // (so every order of that SKU gets it) and the order follows the sheet. Otherwise it stays on this order only.
    if (field === "landingPrice" && !row.isManual && typeof value === "number") {
      const prices = new Map((await prisma.landingPrice.findMany({ where: { shop, price: { not: null } }, select: { skuKey: true, price: true } })).map((l) => [l.skuKey, l.price as number]));
      const piece = pieceFromOrderTotal(row.items, value, prices);
      if (piece && !prices.has(piece.skuKey)) {
        await prisma.landingPrice.upsert({
          where: { shop_skuKey: { shop, skuKey: piece.skuKey } },
          create: { shop, skuKey: piece.skuKey, sku: piece.sku, productName: piece.name, price: piece.price },
          update: { price: piece.price, productName: piece.name },
        });
        await prisma.orderSheet.update({ where: { id }, data: { landingPrice: null } });
        scheduleSheetPush(shop);
        return { ok: true, message: `Saved in the Landing Sheet: ${piece.sku ?? piece.name} = ₹${piece.price} per piece. Every order of it follows.` };
      }
    }
    // Editing an auto-filled column on a Shopify row (alt mobile, dispatch date, AWB, charges) stores the employee's own value.
    // a different AWB typed on an India Post order: the old parcel's status and tariff are dropped
    const reset = field === "awb" && row.courierSource === "indiapost" && value !== row.awb ? NO_INDIAPOST : {};
    await prisma.orderSheet.update({ where: { id }, data: { ...reset, [field]: value } });
    scheduleSheetPush(shop);
    return { ok: true };
  }
  return { ok: false, message: "Unknown action." };
};

const day = (iso: string | null) => istDay(iso);
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "never");
const money = (n: number | string | null) => (n == null || n === "" ? "" : Number(n).toLocaleString("en-IN", { maximumFractionDigits: 2 }));

/** +1,250 / -80: a profit shows a plus, a loss a minus. Empty when it cannot be worked out. */
const signed = (n: number | string | null) => (n == null || n === "" ? "" : `${Number(n) > 0 ? "+" : ""}${Number(n).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`);

const rupees = (n: number) => n.toLocaleString("en-IN", { maximumFractionDigits: 2 });

/** Uploads the Delhivery wallet report (.xlsx): the real charge of each parcel = what Delhivery took minus what it gave back. */
function WalletUpload() {
  const f = useFetcher<{ ok: boolean; message: string; wallet?: WalletImport }>();
  const r = f.data;
  const w = r?.wallet;
  return (
    <div style={{ marginTop: 12 }}>
      <div className="o-row" style={{ gap: 10, flexWrap: "wrap" }}>
        <label className="os-chip" style={{ cursor: "pointer" }}>
          Upload Delhivery wallet report
          <input
            type="file"
            accept=".xlsx,.csv"
            style={{ display: "none" }}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (!file) return;
              if (file.size > 15_000_000) return window.alert("This file is too big (over 15 MB).");
              const fd = new FormData();
              fd.set("intent", "wallet-report");
              fd.set("file", file);
              f.submit(fd, { method: "post", encType: "multipart/form-data" });
            }}
          />
        </label>
        {f.state !== "idle" && <span className="o-muted">Reading the report…</span>}
        <span className="o-muted">Delhivery One → Wallet → download the report (.xlsx), from the first day. Each parcel&apos;s charge = all charges − all refunds (weight corrections and RTO are already in it). Orders without a tracking id and rows without a tracking id are not touched.</span>
      </div>
      {r && f.state === "idle" && (
        <p className="os-note" style={{ margin: "8px 0 0", color: r.ok ? "#1f7a3d" : "#d92b22" }}>
          {r.message}
          {w && w.pending ? <> {w.pending.toLocaleString()} of them are not delivered yet and still show the pickup charge, which Delhivery changes if the weight differs: upload the report again later.</> : null}
          {w && w.unmatched.length ? <> {w.unmatched.length.toLocaleString()} AWB{w.unmatched.length === 1 ? "" : "s"} of the report have no order here: {w.unmatched.slice(0, 6).join(", ")}{w.unmatched.length > 6 ? "…" : ""}.</> : null}
          {w && w.other.rows ? <> Not added to any order: {w.other.rows} row{w.other.rows === 1 ? "" : "s"} without a parcel tracking id (NDR fees, bulk bills), net ₹{rupees(w.other.net)}.</> : null}
          {w && w.claimsTotal ? <> Lost-parcel claims paid back: ₹{rupees(w.claimsTotal)} (not counted as a delivery charge).</> : null}
          {w && w.ok && w.problems.length ? <> {w.problems[0]}</> : null}
        </p>
      )}
    </div>
  );
}

/** The India Post report: status (delivered / RTO / in transit) and tariff of each article number. */
function IndiaPostUpload() {
  const f = useFetcher<{ ok: boolean; message: string; indiapost?: IndiaPostImport }>();
  const r = f.data;
  const p = r?.indiapost;
  return (
    <div style={{ marginTop: 12 }}>
      <div className="o-row" style={{ gap: 10, flexWrap: "wrap" }}>
        <label className="os-chip" style={{ cursor: "pointer" }}>
          Upload India Post report
          <input
            type="file"
            accept=".xlsx,.csv"
            style={{ display: "none" }}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (!file) return;
              if (file.size > 15_000_000) return window.alert("This file is too big (over 15 MB).");
              const fd = new FormData();
              fd.set("intent", "indiapost-report");
              fd.set("file", file);
              f.submit(fd, { method: "post", encType: "multipart/form-data" });
            }}
          />
        </label>
        {f.state !== "idle" && <span className="o-muted">Reading the report…</span>}
        <span className="o-muted">Columns <b>article-number</b> (tracking id), <b>tarrif</b> (delivery charge) and <b>event-description</b> (&quot;Item Delivered(Addressee)&quot; = Delivered, &quot;Item Delivered(Sender)&quot; = RTO, anything else = In-Transit). GeM orders (GEMC- reference) are ignored.</span>
      </div>
      {r && f.state === "idle" && (
        <p className="os-note" style={{ margin: "8px 0 0", color: r.ok ? "#1f7a3d" : "#d92b22" }}>
          {r.message}
          {p && p.gemRows ? <> {p.gemRows.toLocaleString()} GeM (GEMC-) parcel{p.gemRows === 1 ? "" : "s"} ignored.</> : null}
          {p && p.typed ? <> {p.typed.toLocaleString()} of these orders have a Delivery Charge typed by hand; the typed number is kept (clear the box to use India Post&apos;s).</> : null}
          {p && p.unmatched.length ? <> {p.unmatched.length.toLocaleString()} article{p.unmatched.length === 1 ? "" : "s"} of the file have no order here: {p.unmatched.slice(0, 8).join(", ")}{p.unmatched.length > 8 ? "…" : ""}.</> : null}
          {p && p.skippedRows ? <> {p.skippedRows} row{p.skippedRows === 1 ? "" : "s"} skipped (no article number).</> : null}
        </p>
      )}
    </div>
  );
}

/** The Remarks cell: free text. A remark a person typed is marked with ✎. Hand-added rows also choose their status here. */
function RemarkCell({ row }: { row: { id: string; isManual: boolean; status?: string; v: Record<string, string | number | null> } }) {
  const f = useFetcher();
  const text = String(row.v.remarks ?? "");
  const manual = !!row.v.remarkManual;
  const save = (field: string, value: string) => f.submit({ intent: "edit", id: row.id, field, value }, { method: "post" });
  return (
    <span className={`os-remark${manual ? " manual" : ""}`}>
      {manual && <span className="os-mark" title="Typed by hand. Clear the box to get the automatic remark back.">✎</span>}
      <input
        key={`${row.id}-${manual}-${text}`}
        className="os-in"
        type="text"
        defaultValue={text}
        aria-label="Remarks"
        title={text}
        onBlur={(e) => {
          const value = e.target.value.trim();
          if (value === text) return;
          if (!value && !manual) e.target.value = text; // an automatic remark cannot be emptied
          else save("remarks", value);
        }}
        onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
      />
      {row.isManual && (
        <select key={`${row.id}-status-${row.status}`} className="os-in" defaultValue={row.status} aria-label="Status" onChange={(e) => save("status", e.target.value)}>
          {SHEET_STATUSES.map((s) => <option key={s} value={s}>{statusLabel(s)}</option>)}
        </select>
      )}
    </span>
  );
}

function Cell({ row, col }: { row: { id: string; isManual: boolean; v: Record<string, string | number | null> }; col: Col }) {
  const f = useFetcher();
  const raw = row.v[col.key];
  const editable = col.kind !== "readonly" && (col.src === "manual" || row.isManual);
  const save = (value: string) => {
    const before = col.kind === "date" ? day(raw as string | null) : String(raw ?? "");
    if (value.trim() === before) return;
    f.submit({ intent: "edit", id: row.id, field: col.key, value }, { method: "post" });
  };

  if (!editable) {
    const text = col.kind === "date" ? day(raw as string | null) : col.key === "amount" || col.key === "unitPrice" || col.key === "freightRto" ? money(raw) : col.key === "profitLoss" ? signed(raw) : String(raw ?? "");
    return <span className="os-ro" title={text}>{text}</span>;
  }
  const key = `${row.id}-${col.key}-${raw ?? ""}`;
  if (col.kind === "select") {
    const opts = col.opts!;
    const cur = String(raw ?? "");
    return (
      <select key={key} className="os-in" data-empty={!cur} defaultValue={cur} onChange={(e) => save(e.target.value)} aria-label={col.label}>
        <option value="">Select</option>
        {!opts.includes(cur) && cur && <option value={cur}>{cur}</option>}
        {opts.map((o) => <option key={o} value={o}>{o}</option>)}
      </select>
    );
  }
  return (
    <input
      key={key}
      className="os-in"
      type={col.kind === "date" ? "date" : col.kind === "number" ? "number" : "text"}
      step={col.kind === "number" ? "any" : undefined}
      min={col.kind === "number" ? 0 : undefined}
      defaultValue={col.kind === "date" ? day(raw as string | null) : String(raw ?? "")}
      onBlur={(e) => save(e.target.value)}
      onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
      aria-label={col.label}
    />
  );
}

export default function OrderSheet() {
  const d = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const nav = useNavigation();
  const busy = nav.state !== "idle";
  useAutoRefresh(d.tasks.some((t) => t.running) ? 1500 : 20000);

  // Frozen (pinned) columns: always at the left, in sheet order; the choice is remembered in this browser. Order ID is frozen to begin with.
  const [frozen, setFrozen] = useState<string[]>(["orderName"]);
  useEffect(() => {
    try {
      const v = JSON.parse(localStorage.getItem("os-frozen") ?? "null");
      if (Array.isArray(v)) setFrozen(v.filter((k) => COLS.some((c) => c.key === k)));
    } catch { /* keep the default */ }
  }, []);
  const toggleFreeze = (k: string) => setFrozen((cur) => {
    const n = cur.includes(k) ? cur.filter((x) => x !== k) : [...cur, k];
    try { localStorage.setItem("os-frozen", JSON.stringify(n)); } catch { /* private mode */ }
    return n;
  });
  const { cols, left } = useMemo(() => {
    const ordered = [...COLS.filter((c) => frozen.includes(c.key)), ...COLS.filter((c) => !frozen.includes(c.key))];
    const offsets: Record<string, number> = {};
    let acc = 0;
    for (const c of ordered) if (frozen.includes(c.key)) { offsets[c.key] = acc; acc += c.w ?? 100; }
    return { cols: ordered, left: offsets };
  }, [frozen]);
  const frozenStyle = (c: Col, z: number, top?: number): CSSProperties | undefined =>
    c.key in left ? { position: "sticky", left: left[c.key], top, zIndex: z, width: c.w, minWidth: c.w, maxWidth: c.w } : undefined;

  // CSV download: the person ticks the columns; "all" = every order the filters match (all pages), "page" = the rows on screen.
  const exp = useFetcher<typeof action>();
  const [expCols, setExpCols] = useState<string[]>(() => COLS.map((c) => c.key));
  const [expScope, setExpScope] = useState<"all" | "page">("all");
  useEffect(() => {
    try {
      const v = JSON.parse(localStorage.getItem("os-export-cols") ?? "null");
      if (Array.isArray(v)) setExpCols(v.filter((k) => COLS.some((c) => c.key === k)));
    } catch { /* keep all */ }
  }, []);
  const pickCols = (next: string[]) => {
    setExpCols(next);
    try { localStorage.setItem("os-export-cols", JSON.stringify(next)); } catch { /* private mode */ }
  };
  const lastExport = useRef<unknown>(null);
  useEffect(() => {
    const data = exp.data;
    const result = data && "export" in data ? data.export : null;
    if (!result || lastExport.current === data) return;
    lastExport.current = data;
    const chosen = COLS.filter((c) => expCols.includes(c.key));
    const cell = (c: Col, v: string | number | null | undefined) => (v == null ? "" : DATE_FIELDS.has(c.key) ? day(String(v)) : String(v));
    const lines: string[][] = [chosen.map((c) => c.label)];
    for (const r of result.rows) {
      for (const it of r.items.length ? r.items : [null]) {
        const v: Record<string, string | number | null> = it ? { ...r.v, productName: it.name, qty: it.quantity, unitPrice: it.unitPrice } : r.v;
        lines.push(chosen.map((c) => cell(c, v[c.key])));
      }
    }
    const url = URL.createObjectURL(new Blob([toCsv(lines)], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `order-sheet-${istDay(new Date())}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }, [exp.data, expCols]);

  const link = (patch: Record<string, string>) => {
    const p = new URLSearchParams({ q: d.q, status: d.status, page: String(d.page), period: d.kind, from: d.from, to: d.to, tab: d.tab, ...patch });
    for (const [k, v] of [...p]) if (!v || (k === "page" && v === "1") || (k === "period" && v === "week") || (k === "tab" && v === "overview")) p.delete(k);
    return `?${p.toString()}`;
  };
  // shortcuts for the date filter (India dates)
  const now = Date.now();
  const today = istDay(new Date(now));
  const yesterday = istDay(new Date(now - 86_400_000));
  const weekAgo = istDay(new Date(now - 6 * 86_400_000));
  const monthStart = `${today.slice(0, 8)}01`;
  const inr = (n: number) => `${n < 0 ? "−" : ""}₹${Math.abs(n).toLocaleString("en-IN")}`;
  const cards: [string, number, string][] = [
    ["Total Orders", d.counts.total, ""],
    ["Delivered", d.counts.Delivered, "Delivered"],
    ["In-Transit", d.counts.Fulfilled, "Fulfilled"],
    ["Unfulfilled", d.counts.Unfulfilled, "Unfulfilled"],
    ["Cancelled", d.counts.Cancelled, "Cancelled"],
    ["RTO (Returns)", d.counts.RTO, "RTO"],
  ];

  return (
    <Page
      title="Order Update"
      subtitle="Order calling sheet: Shopify orders sync automatically; call details and employee remarks stay yours."
      actions={
        <>
          <Form method="post"><button name="intent" value="add" className="ghost" disabled={busy}><Plus size={14} style={{ verticalAlign: -2 }} /> Add row</button></Form>
          <Form method="post"><button name="intent" value="sync" disabled={busy}><RefreshCw size={14} style={{ verticalAlign: -2 }} /> Sync now</button></Form>
          <Form method="post" onSubmit={(e) => { if (!window.confirm("Re-read the complete order history from Shopify? Your call details and remarks are not touched.")) e.preventDefault(); }}>
            <button name="intent" value="full" className="ghost" disabled={busy}>Full resync</button>
          </Form>
        </>
      }
    >
      {result && "message" in result && result.message && <Banner tone={result.ok ? "success" : "critical"}>{result.message}</Banner>}
      {d.tasks.length > 0 && (
        <div className="pbar-box" aria-live="polite">
          {d.tasks.map((t) => (
            <ProgressBar
              key={t.id}
              label={t.running ? t.label : t.error ? `Failed: ${t.error}` : `${t.label}: done`}
              done={t.done}
              total={t.total}
              running={t.running}
              tone={t.error ? "bad" : t.running ? undefined : "ok"}
              detail={t.running && t.id === "sync" ? "You can keep working; the orders appear here as they are read." : undefined}
            />
          ))}
        </div>
      )}
      {d.sync?.lastError && <Banner tone="critical">Last sync failed: {d.sync.lastError}. Existing rows are untouched; it retries automatically every 5 minutes.</Banner>}
      {d.everything === 0 && !d.sync?.lastSyncAt && <Banner tone="info">First sync is running. Your Shopify orders will appear here in a moment.</Banner>}

      <div className="os-tabs" role="tablist" aria-label="Order Update sections">
        <Link role="tab" aria-selected={d.tab === "overview"} to={link({ tab: "overview", page: "1" })} className={d.tab === "overview" ? "on" : ""} preventScrollReset><LayoutDashboard size={15} /> Overview</Link>
        <Link role="tab" aria-selected={d.tab === "sheet"} to={link({ tab: "sheet" })} className={d.tab === "sheet" ? "on" : ""} preventScrollReset><Table2 size={15} /> Sheet <span className="os-tab-n">{d.listed.toLocaleString()}</span></Link>
      </div>

      {d.tab === "overview" && (
      <>
      <Card
        title="Google Sheet"
        action={d.gsheet ? <Badge tone={d.gsheet.lastError ? "critical" : "success"}>{d.gsheet.lastError ? "Needs attention" : "Connected"}</Badge> : <Badge tone="warning">Not connected</Badge>}
      >
        {d.gsheet ? (
          <>
            <p className="o-p">
              <Sheet size={14} style={{ verticalAlign: -2 }} />{" "}
              {d.gsheet.id.length > 20 ? (
                <a href={`https://docs.google.com/spreadsheets/d/${d.gsheet.id}/edit`} target="_blank" rel="noreferrer noopener">
                  {d.gsheet.title || "Open Google Sheet"} <ExternalLink size={12} style={{ verticalAlign: -1 }} />
                </a>
              ) : (
                <b>{d.gsheet.title || "Google Sheet"}</b>
              )}
              {" · "}
              {d.gsheet.lastPushAt ? <>last update {when(d.gsheet.lastPushAt)}, {d.gsheet.rows.toLocaleString()} orders</> : "first load in progress…"}
            </p>
            <p className="o-muted" style={{ margin: "0 0 10px" }}>
              Every new order, Shopify change and edit made here is sent to the sheet automatically (within about 15 seconds). Please edit in this app: the sheet is overwritten with the app&apos;s data on each update.
            </p>
            {d.gsheet.lastError && <Banner tone="critical">{d.gsheet.lastError}</Banner>}
            {d.gsheet.mode === "script" && (
              <details style={{ margin: "0 0 10px" }}>
                <summary>Update the Apps Script (needed once, so the sheet counters show exactly the numbers of this page)</summary>
                <p className="o-muted" style={{ margin: "8px 0" }}>Open your sheet, <b>Extensions → Apps Script</b>, delete everything, paste this script, press <b>Ctrl+S</b>, then <b>Deploy → Manage deployments → Edit (pencil) → Version: New version → Deploy</b>. The link stays the same. Until then the sheet keeps working with the old counters.</p>
                <textarea readOnly rows={5} value={d.script} spellCheck={false} onFocus={(e) => e.target.select()} style={{ width: "100%", fontFamily: "ui-monospace, Consolas, monospace", fontSize: 12 }} />
              </details>
            )}
            <div className="o-row">
              <Form method="post"><button name="intent" value="gs-push" disabled={busy}>Send to Google Sheet now</button></Form>
              <Form method="post" onSubmit={(e) => { if (!window.confirm("Disconnect the Google Sheet? Nothing is deleted from the sheet.")) e.preventDefault(); }}>
                <button name="intent" value="gs-disconnect" className="danger" disabled={busy}>Disconnect</button>
              </Form>
            </div>
          </>
        ) : (
          <>
            <p className="o-p"><b>Easy way (recommended):</b> no Google Cloud, no key file. You paste a small script into your own sheet.</p>
            <ol className="o-p" style={{ paddingLeft: 18, margin: "0 0 12px" }}>
              <li>Open your Google Sheet. Click <b>Extensions → Apps Script</b>.</li>
              <li>Delete everything in the editor, paste the script below, then press <b>Ctrl+S</b>.</li>
              <li>Click <b>Deploy → New deployment</b>. Gear icon → <b>Web app</b>. Set <b>Execute as: Me</b> and <b>Who has access: Anyone</b>. Click <b>Deploy</b>, then <b>Authorize access</b> and allow it.</li>
              <li>Copy the <b>Web app URL</b> and paste it in the box below.</li>
            </ol>
            <label className="o-field"><span>Script to paste into Apps Script</span>
              <textarea readOnly rows={5} value={d.script} spellCheck={false} onFocus={(e) => e.target.select()} style={{ fontFamily: "ui-monospace, Consolas, monospace", fontSize: 12 }} />
            </label>
            <Form method="post">
              <label className="o-field"><span>Web app URL</span>
                <input name="scriptUrl" placeholder="https://script.google.com/macros/s/…/exec" style={{ width: "100%" }} autoComplete="off" required />
              </label>
              <button name="intent" value="gs-connect-script" disabled={busy}>Connect Google Sheet</button>
            </Form>
            <details style={{ marginTop: 16 }}>
              <summary>Other way: service account key (Google Cloud)</summary>
              <Form method="post" style={{ marginTop: 10 }}>
                <ol className="o-p" style={{ paddingLeft: 18, margin: "0 0 12px" }}>
                  <li>In Google Cloud, enable the <b>Google Sheets API</b>, create a <b>Service Account</b> and download its <b>JSON key</b>.</li>
                  <li>Share your Google Sheet with the service account&apos;s email (the <code>client_email</code> in the JSON) as <b>Editor</b>.</li>
                  <li>Paste the sheet link and the JSON key below.</li>
                </ol>
                <label className="o-field"><span>Google Sheet link</span>
                  <input name="url" placeholder="https://docs.google.com/spreadsheets/d/…" style={{ width: "100%" }} autoComplete="off" required />
                </label>
                <label className="o-field"><span>Service account JSON key (stored encrypted, never shown again)</span>
                  <textarea name="key" rows={4} placeholder='{ "type": "service_account", "client_email": "…", "private_key": "…" }' autoComplete="off" spellCheck={false} required />
                </label>
                <button name="intent" value="gs-connect" disabled={busy}>Connect with key</button>
              </Form>
            </details>
          </>
        )}
      </Card>

      <div className="d-kpis os-kpis">
        {cards.map(([label, n, st]) => (
          <Link key={label} to={link({ status: st === d.status ? "" : st, page: "1" })} className={`d-kpi os-kpi ${st ? `st-${st}` : ""}${st && st === d.status ? " on" : ""}`} preventScrollReset>
            <div className="d-kpi-label">{label}</div>
            <div className="d-kpi-value">{n.toLocaleString()}</div>
          </Link>
        ))}
      </div>
      <p className="o-muted os-note">
        {d.from || d.to ? <>Counts are for orders placed {d.from ? `from ${d.from} ` : ""}{d.to ? `to ${d.to}` : ""}{d.q ? ` matching “${d.q}”` : ""}.</> : d.q ? <>Counts are for orders matching “{d.q}”.</> : <>Counts cover all {d.counts.total.toLocaleString()} synced orders.</>}{" "}
        {d.shopifyTotal !== null && d.shopifyTotal !== d.shopifyRows && !d.from && !d.to && !d.q ? (
          <b style={{ color: "#b8541a" }}>Shopify has {d.shopifyTotal.toLocaleString()} orders but this sheet has {d.shopifyRows.toLocaleString()}. {d.shopifyTotal > d.shopifyRows ? "Shopify only gives an app the last 60 days of orders unless its read_all_orders permission is granted to the app; or a sync is still running." : "Some orders were deleted in Shopify."}{" "}</b>
        ) : null}
        These counters are Shopify orders only{d.handAdded ? ` (${d.handAdded.toLocaleString()} row${d.handAdded === 1 ? "" : "s"} added by hand ${d.handAdded === 1 ? "is" : "are"} not counted)` : ""}. Each order is in one status only. Delivered never includes RTO or Cancelled orders; RTO is set only after Delhivery&apos;s tracking (by the tracking id) confirms the parcel came back, and Cancelled holds only cancelled orders (In-Transit = sent, not yet delivered).
        {d.sync?.lastSyncAt && <> Last sync {when(d.sync.lastSyncAt)}.</>}
      </p>

      <Card title="Profit / Loss" action={<Link to="/app/landing-sheet">Landing Sheet →</Link>}>
        <div className="d-kpis os-dc">
          <div className="d-kpi"><div className="d-kpi-label">Order value</div><div className="d-kpi-value">{inr(d.delivery.orderValue)}</div></div>
          <div className="d-kpi"><div className="d-kpi-label">− Landing price</div><div className="d-kpi-value">{inr(d.delivery.landing)}</div></div>
          <div className="d-kpi"><div className="d-kpi-label">− Freight charges</div><div className="d-kpi-value">{inr(d.delivery.freight)}</div></div>
          <div className="d-kpi"><div className="d-kpi-label">Total P/L</div><div className="d-kpi-value" style={{ color: d.delivery.profit < 0 ? "#d92b22" : d.delivery.profit > 0 ? "#1f7a3d" : undefined }}>{inr(d.delivery.profit)}</div></div>
        </div>
        <p className="o-muted os-note" style={{ margin: "8px 0 0" }}>
          Total P/L = order value − landing price − freight charges, for the {d.delivery.pnlOrders.toLocaleString()} sent order{d.delivery.pnlOrders === 1 ? "" : "s"} (Delivered, In-Transit and RTO) shown by the filters above.
          A returned (RTO) order brings no value back, only its freight is a loss.
          {d.delivery.pnlSkipped ? <> <b>{d.delivery.pnlSkipped.toLocaleString()} left out</b> because a number is missing{d.delivery.pnlNoLanding ? <>: {d.delivery.pnlNoLanding.toLocaleString()} without a landing price (fill the <Link to="/app/landing-sheet">Landing Sheet</Link>)</> : ""}{d.delivery.pnlNoFreight ? <>{d.delivery.pnlNoLanding ? "," : ":"} {d.delivery.pnlNoFreight.toLocaleString()} without a delivery charge yet</> : ""}.</> : ""}
        </p>
      </Card>

      <Card title="RTO (Returns)">
        <div className="d-kpis os-dc">
          <div className="d-kpi"><div className="d-kpi-label">RTO orders</div><div className="d-kpi-value" style={d.delivery.rtoOrders ? { color: "#d92b22" } : undefined}>{d.delivery.rtoOrders.toLocaleString()}</div></div>
          <div className="d-kpi"><div className="d-kpi-label">RTO items (pieces)</div><div className="d-kpi-value">{d.delivery.rtoItems.toLocaleString()}</div></div>
          <div className="d-kpi"><div className="d-kpi-label">RTO order value</div><div className="d-kpi-value">{inr(d.delivery.rtoValue)}</div></div>
          <div className="d-kpi"><div className="d-kpi-label">Delhivery cost of RTO</div><div className="d-kpi-value" style={d.delivery.rtoCost ? { color: "#d92b22" } : undefined}>{inr(d.delivery.rtoCost)}</div></div>
        </div>
        <p className="o-muted os-note" style={{ margin: "8px 0 0" }}>
          A returned order is charged twice: the trip to the customer and the trip back, both from Delhivery{d.delivery.rto ? <> (return trips: {inr(d.delivery.rto)})</> : ""}.
          {d.delivery.rtoNoCharge ? <> <b>{d.delivery.rtoNoCharge.toLocaleString()} RTO order{d.delivery.rtoNoCharge === 1 ? "" : "s"} without a Delhivery charge yet</b> are not in the cost.</> : ""} Orders in one parcel share its charge equally.
        </p>
      </Card>

      <Card
        title="Delivery Charges"
        action={
          d.delhivery.configured ? <Badge tone="success">Delhivery connected</Badge> : <Badge tone="warning">Delhivery not set up</Badge>
        }
      >
        <div className="d-kpis os-dc">
          <div className="d-kpi"><div className="d-kpi-label">Total delivery charges</div><div className="d-kpi-value">₹{d.delivery.total.toLocaleString("en-IN")}</div></div>
          <div className="d-kpi"><div className="d-kpi-label">Forward (to the customer)</div><div className="d-kpi-value">₹{d.delivery.forward.toLocaleString("en-IN")}</div></div>
          <div className="d-kpi"><div className="d-kpi-label">RTO (return trip)</div><div className="d-kpi-value" style={d.delivery.rto ? { color: "#d92b22" } : undefined}>₹{d.delivery.rto.toLocaleString("en-IN")}</div></div>
          <div className="d-kpi"><div className="d-kpi-label">Average per order</div><div className="d-kpi-value">₹{d.delivery.average.toLocaleString("en-IN")}</div></div>
        </div>
        <p className="o-muted os-note" style={{ margin: "8px 0 10px" }}>
          For the {d.delivery.orders.toLocaleString()} dispatched order{d.delivery.orders === 1 ? "" : "s"} shown by the filters above ({d.delivery.withCharge.toLocaleString()} with a charge
          {d.delivery.missing ? <>, <b>{d.delivery.missing.toLocaleString()} without one yet</b></> : ""}). Cancelled orders and orders not yet dispatched are not counted.
          {d.delivery.typed ? ` ₹${d.delivery.typed.toLocaleString("en-IN")} of the total was typed by you.` : ""}
          {d.delivery.shopify ? ` ₹${d.delivery.shopify.toLocaleString("en-IN")} is the shipping the customer paid in Shopify (no Delhivery charge yet), not a Delhivery cost.` : ""} A returned (RTO) order costs its forward trip plus the return trip.
        </p>
        {!d.delhivery.configured ? (
          <Banner tone="warning">
            Delhivery is not set up on the server. Add these in the server settings (Hostinger → Environment variables), then restart the app: <b>{d.delhivery.missing.join(", ")}</b>.
            Optional: DELHIVERY_DEFAULT_WEIGHT_G (grams per piece when Shopify has no weight, default 500), DELHIVERY_MODE (S surface or E express, default S).
          </Banner>
        ) : (
          <div className="o-row" style={{ gap: 10, flexWrap: "wrap" }}>
            <Form method="post"><button name="intent" value="freight-fetch" disabled={busy}>Fetch Delhivery charges{d.delhivery.pending ? ` (${d.delhivery.pending} waiting)` : ""}</button></Form>
            <Form method="post" onSubmit={(e) => { if (!window.confirm("Fetch the Delhivery charge again for ALL dispatched orders? Charges you typed are kept.")) e.preventDefault(); }}>
              <button className="ghost" name="intent" value="freight-reset" disabled={busy}>Recalculate all</button>
            </Form>
            <span className="o-muted">{d.delivery.billed ? `${d.delivery.billed.toLocaleString()} orders have the real courier charge (Delhivery or India Post)${d.delivery.billedPending ? ` (${d.delivery.billedPending.toLocaleString()} pickup charge, parcel not delivered yet)` : ""}, ${d.delivery.estimated.toLocaleString()} are estimates. ` : d.delivery.estimated ? `All ${d.delivery.estimated.toLocaleString()} Delhivery charges are estimates (not the real bill yet). ` : ""}New dispatched orders get their charge by themselves and every charge is refreshed once a day. An order without a tracking id has no Delhivery charge (blank). Orders in one parcel (same tracking id) share its charge equally. Hover the Delivery Charges cell of an order to see why one failed.</span>
          </div>
        )}
        <details style={{ marginTop: 12 }}>
          <summary className="os-chip" style={{ cursor: "pointer", display: "inline-block" }}>Delhivery/IndiaPost</summary>
          <WalletUpload />
          <IndiaPostUpload />
        </details>
      </Card>

      <Card
        title={`Counters by ${d.kind}`}
        action={
          <div className="d-range" role="group" aria-label="Group counters by">
            {([["day", "Daily"], ["week", "Weekly"], ["month", "Monthly"], ["year", "Yearly"]] as const).map(([k, label]) => (
              <Link key={k} to={link({ period: k, page: "1" })} className={d.kind === k ? "on" : ""} preventScrollReset>{label}</Link>
            ))}
          </div>
        }
      >
        <p className="o-muted os-note" style={{ margin: "0 0 10px" }}>
          Orders are grouped by the date they were placed. The status is each order&apos;s status right now, and every order is in exactly one of Delivered, In-Transit (sent, not yet delivered), Unfulfilled, Cancelled or RTO, so each row adds up to its total.{d.kind === "week" ? " Weeks run Monday to Sunday." : ""} Click a row to list just those orders.
        </p>
        <div className="os-scroll">
          <table className="os-periods">
            <thead>
              <tr><th>{d.kind === "day" ? "Day" : d.kind === "week" ? "Week" : d.kind === "month" ? "Month" : "Year"}</th><th>Total Orders</th><th>Delivered</th><th>In-Transit</th><th>Unfulfilled</th><th>Cancelled</th><th>RTO</th></tr>
            </thead>
            <tbody>
              {d.periods.map((r) => {
                const on = d.from === r.from && d.to === r.to;
                return (
                  <tr key={r.key} className={`${r.current ? "cur" : ""}${on ? " on" : ""}`}>
                    <td><Link to={link({ from: on ? "" : r.from, to: on ? "" : r.to, status: "", page: "1" })} preventScrollReset>{r.label}</Link>{r.current && <span className="os-now">now</span>}</td>
                    <td><b>{r.total}</b></td>
                    <td className="c-Delivered">{r.Delivered}</td>
                    <td className="c-Fulfilled">{r.Fulfilled}</td>
                    <td className="c-Unfulfilled">{r.Unfulfilled}</td>
                    <td className="c-Cancelled">{r.Cancelled}</td>
                    <td className="c-RTO">{r.RTO}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Card>

      {(d.q || d.status || d.from || d.to) && (
        <p className="o-muted os-note"><Link to={link({ tab: "sheet", page: "1" })}>Open the {d.listed.toLocaleString()} matching order{d.listed === 1 ? "" : "s"} in the Sheet →</Link></p>
      )}
      </>
      )}

      {d.tab === "sheet" && (
      <>
      <div className="os-bar">
        <Form method="get" className="o-row">
          <input type="hidden" name="tab" value="sheet" />
          <input name="q" defaultValue={d.q} placeholder="Search order, name, mobile, product, AWB" aria-label="Search orders" style={{ width: 300 }} />
          {d.status && <input type="hidden" name="status" value={d.status} />}
          {d.kind !== "week" && <input type="hidden" name="period" value={d.kind} />}
          <label className="os-date">Order date from <input type="date" name="from" defaultValue={d.from} max={d.to || undefined} aria-label="Order date from" /></label>
          <label className="os-date">to <input type="date" name="to" defaultValue={d.to} min={d.from || undefined} aria-label="Order date to" /></label>
          <button className="ghost">Search</button>
          {(d.q || d.status || d.from || d.to) && <Link to={link({ q: "", status: "", from: "", to: "", page: "1" })}>Clear</Link>}
        </Form>
        <div className="os-legend">
          {SHEET_STATUSES.map((s) => <span key={s}><i className={`st-${s}`} />{statusLabel(s)}</span>)}
        </div>
      </div>
      <div className="o-row os-presets" role="group" aria-label="Order date shortcuts">
        <span className="o-muted">Order date:</span>
        {([["Today", today, today], ["Yesterday", yesterday, yesterday], ["Last 7 days", weekAgo, today], ["This month", monthStart, today]] as const).map(([label, from, to]) => (
          <Link key={label} to={link({ from, to, page: "1" })} className={d.from === from && d.to === to ? "on" : ""} preventScrollReset>{label}</Link>
        ))}
        {(d.from || d.to) && <Link to={link({ from: "", to: "", page: "1" })} preventScrollReset>All dates</Link>}
        {(d.from || d.to) && <span className="o-muted">showing orders placed {d.from ? `from ${d.from} ` : ""}{d.to ? `to ${d.to}` : ""} · {d.listed.toLocaleString()} found</span>}
      </div>

      <details className="os-export">
        <summary><Download size={14} style={{ verticalAlign: -2, marginRight: 6 }} />Download CSV</summary>
        <div className="os-export-body">
          <div className="o-row" style={{ gap: 10, marginBottom: 8 }}>
            <b>Columns to download</b>
            <button type="button" className="ghost" onClick={() => pickCols(COLS.map((c) => c.key))}>Select all</button>
            <button type="button" className="ghost" onClick={() => pickCols([])}>Select none</button>
          </div>
          <div className="os-export-cols">
            {COLS.map((c) => (
              <label key={c.key}>
                <input type="checkbox" checked={expCols.includes(c.key)} onChange={(e) => pickCols(e.target.checked ? [...expCols, c.key] : expCols.filter((k) => k !== c.key))} /> {c.label}
              </label>
            ))}
          </div>
          <div className="o-row" style={{ gap: 16, marginTop: 10, flexWrap: "wrap" }}>
            <label><input type="radio" name="exp-scope" checked={expScope === "all"} onChange={() => setExpScope("all")} /> All {d.listed.toLocaleString()} order{d.listed === 1 ? "" : "s"} matching the search and status</label>
            <label><input type="radio" name="exp-scope" checked={expScope === "page"} onChange={() => setExpScope("page")} /> Only this page</label>
            <button type="button" disabled={!expCols.length || exp.state !== "idle"} onClick={() => exp.submit({ intent: "export", scope: expScope, qs: window.location.search }, { method: "post" })}>
              {exp.state !== "idle" ? "Preparing…" : `Download (${expCols.length} column${expCols.length === 1 ? "" : "s"})`}
            </button>
          </div>
          {exp.data && "export" in exp.data && exp.data.export?.truncated && <p className="o-muted">Only the newest 20,000 of {exp.data.export.total.toLocaleString()} orders were downloaded. Narrow the search to get the rest.</p>}
          <p className="o-muted" style={{ margin: "6px 0 0" }}>One row per item; the order details are repeated on each item&apos;s row. Opens in Excel and Google Sheets.</p>
        </div>
      </details>
      <div className="os-wrap os-tall" role="region" aria-label="Order calling sheet">
        <table className="os">
          <thead>
            <tr>
              {cols.map((c) => (
                <th key={c.key} className={c.key in left ? "os-frozen" : undefined} style={{ minWidth: c.w, ...frozenStyle(c, 6, 0) }}>
                  <span className="os-th">
                    {c.label}
                    <button type="button" className={`os-pin${c.key in left ? " on" : ""}`} onClick={() => toggleFreeze(c.key)} aria-pressed={c.key in left} aria-label={c.key in left ? `Unfreeze ${c.label}` : `Freeze ${c.label}`} title={c.key in left ? "Unfreeze this column" : "Freeze this column (keeps it visible while you scroll sideways)"}>
                      {c.key in left ? <PinOff size={12} /> : <Pin size={12} />}
                    </button>
                  </span>
                </th>
              ))}
              <th aria-label="Row actions" style={{ minWidth: 36 }} />
            </tr>
          </thead>
          <tbody>
            {d.rows.length === 0 && (
              <tr><td colSpan={COLS.length + 1} className="d-empty">{d.q || d.status ? "No orders match." : "No orders to show."}</td></tr>
            )}
            {/* One row per item. Order Amount, call details, delivery, landing price and profit belong to the whole order, so they are on its FIRST row only. */}
            {d.rows.flatMap((r) =>
              (r.items.length ? r.items : [null]).map((it, i) => {
                const first = i === 0;
                const row = it ? { ...r, v: { ...r.v, productName: it.name, qty: it.quantity, unitPrice: it.unitPrice } } : r;
                return (
                  <tr key={`${r.id}-${i}`} className={`os-row st-${r.status}${first ? "" : " os-sub"}`}>
                    {cols.map((c) =>
                      first || ITEM_COLS.has(c.key) ? (
                        <td key={c.key} style={frozenStyle(c, 3)} className={[c.key in left ? "os-frozen" : "", c.key === "profitLoss" && profitTone(r.v.profitLoss as number | null) ? `pl-${profitTone(r.v.profitLoss as number | null)}` : c.key === "deliveryCharges" && r.v.deliverySource ? `dc-${r.v.deliverySource}` : ""].filter(Boolean).join(" ") || undefined} title={c.key === "deliveryCharges" ? [DC_TITLE[String(r.v.deliverySource ?? "")], r.v.freightNote ? `Note: ${r.v.freightNote}` : ""].filter(Boolean).join(" ") || undefined : c.key === "landingPrice" ? (r.v.landingFrom === "sheet" ? "From the Landing Sheet (price of one piece x quantity). Type a number to use a different one for this order only." : r.v.landingMissing ? `Not filled in the Landing Sheet yet: ${r.v.landingMissing}. Type the order's landing price here, or fill the Landing Sheet.` : undefined) : undefined}>
                          {first || c.key !== "orderName" ? c.key === "remarks" ? <RemarkCell row={row} /> : <Cell row={row} col={c} /> : <span className="os-ro os-dim" title={String(r.v.orderName ?? "")}>{String(r.v.orderName ?? "")}</span>}
                        </td>
                      ) : (
                        <td key={c.key} style={frozenStyle(c, 3)} className={c.key in left ? "os-frozen" : undefined} />
                      ),
                    )}
                    <td>
                      {first && r.isManual && (
                        <Form method="post" onSubmit={(e) => { if (!window.confirm("Delete this row?")) e.preventDefault(); }}>
                          <input type="hidden" name="id" value={r.id} />
                          <button name="intent" value="delete" className="o-icon" aria-label="Delete row" title="Delete row"><X size={14} /></button>
                        </Form>
                      )}
                    </td>
                  </tr>
                );
              }),
            )}
          </tbody>
        </table>
      </div>

      {d.pages > 1 && (
        <div className="o-row" style={{ marginTop: 12, justifyContent: "space-between" }}>
          <span className="o-muted">Page {d.page} of {d.pages} · {d.listed.toLocaleString()} orders</span>
          <div className="o-row">
            {d.page > 1 && <Link to={link({ page: String(d.page - 1) })}>← Newer</Link>}
            {d.page < d.pages && <Link to={link({ page: String(d.page + 1) })}>Older →</Link>}
          </div>
        </div>
      )}
      </>
      )}
    </Page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
