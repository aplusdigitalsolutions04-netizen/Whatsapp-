// Pure helpers for the Google Sheet mirror (no network, no database): easy to test.
import { istDay } from "./ist-day.ts";
import { rollingWindows, type OrderLite } from "./order-periods.ts";
import { parseItems, sheetRemarks, statusLabel } from "./order-map.ts";
import { deliveryCharge, hasTracking, type RtoMode } from "./delhivery.ts";
import { profitLoss } from "./profit.ts";

/**
 * The 32 columns, in the exact order of the calling sheet (AB = Landing Price, AC = Profit / Loss, filled in by the app).
 * The sheet has ONE ROW PER ITEM: Order ID, Product Name (= item name), Qty and Unit Price (AD) are the item's; Item No. (AE) is 1 on the
 * first row of an order and 2, 3... on the next items. Everything else (amount, call details, delivery, landing price, profit) is on the first row only.
 */
export const SHEET_HEADERS = [
  "Call Date", "Employee Name", "Order ID", "Order Date", "Customer Name", "Product Name", "Qty", "Order Amount",
  "Payment Type", "Primary Mobile", "Alternate Mobile", "Full Address", "Landmark", "City", "State", "PIN Code",
  "Address Confirmed", "COD Amount Confirmed", "Delivery Available", "Customer Wants Order", "Call Status",
  "Final Decision", "Remarks", "Employee Remark", "Dispatch Date", "AWB/Tracking No.", "Delivery Charges",
  "Landing Price", "Profit / Loss", "Unit Price", "Item No.", "RTO Charges",
] as const;

/** Column letter of "Item No." (31st): the counters count only rows where it is 1, so an order with 3 items is still one order. */
export const ITEM_NO_COL = "AE";

/** Column letter of "Remarks" (23rd), used by the colour rules and the summary formulas. */
export const REMARKS_COL = "W";

export type SheetRow = {
  callDate: Date | null; employeeName: string | null; orderName: string | null; orderDate: Date | null; customerName: string | null;
  productName: string | null; qty: number; amount: number | null; paymentType: string | null; primaryMobile: string | null;
  altMobile: string | null; altMobileShopify: string | null; fullAddress: string | null; landmark: string | null;
  city: string | null; state: string | null; pinCode: string | null; addressConfirmed: string | null; codConfirmed: string | null;
  deliveryAvailable: string | null; customerWants: string | null; callStatus: string | null; finalDecision: string | null;
  remarks: string | null; manualRemark?: string | null; status: string; isManual: boolean; employeeRemark: string | null;
  dispatchDate: Date | null; dispatchDateShopify: Date | null; awb: string | null; trackingNo: string | null; trackingNos?: string | null;
  deliveryCharges: number | null; shippingCharge: number | null; landingPrice?: number | null;
  /** Delhivery freight (see lib/delhivery.ts): the shipment to the customer, and the return trip of an RTO order. */
  freightForward?: number | null; freightRto?: number | null; freightTotal?: number | null;
  /** JSON of the order's items (see order-map.ts); null / empty = one row from productName and qty. */
  items?: string | null;
};

const day = (d: Date | null) => istDay(d);
const text = (s: string | null | undefined) => s ?? "";

/** The items of an order, one per sheet row. Without stored items (hand-added row, not read yet) it is one row from the joined product name and qty. */
function itemsOf(r: SheetRow): { name: string; quantity: number; unitPrice: number | null }[] {
  const items = parseItems(r.items);
  return items.length ? items : [{ name: text(r.productName), quantity: r.qty ?? 0, unitPrice: null }];
}

/** How many sheet rows this order takes (one per item). */
export const sheetRowCount = (r: SheetRow) => itemsOf(r).length;

/**
 * One calling-sheet row as cell values: item number `index` (0 = the first item) of the order. Employee values win over Shopify's where both exist.
 * Rows after the first carry only the item's own cells (Order ID, item name, qty, unit price, item no.) plus Remarks, so the colour follows the status.
 */
export function rowToValues(r: SheetRow, index = 0, rtoMode: RtoMode = "sum"): (string | number)[] {
  const it = itemsOf(r)[index] ?? itemsOf(r)[0];
  const itemCells = [it.unitPrice ?? "", index + 1] as const; // Unit Price (AD), Item No. (AE)
  const remarks = r.manualRemark ? `${statusLabel(r.status)} · ✎ ${r.manualRemark}` // typed by a person: the status stays in front (row colour), ✎ marks it
    : r.isManual ? statusLabel(r.status) : sheetRemarks(r.status, r.remarks);
  if (index > 0) {
    const sub: (string | number)[] = Array(SHEET_HEADERS.length).fill("");
    sub[2] = text(r.orderName);
    sub[5] = it.name;
    sub[6] = it.quantity;
    sub[22] = remarks;
    sub[29] = itemCells[0];
    sub[30] = itemCells[1];
    return sub;
  }
  // Delivery Charges (AA): what a person typed, else Delhivery's freight (forward + RTO for a returned order), else Shopify's shipping line
  const dc = deliveryCharge({ status: r.status, deliveryCharges: r.deliveryCharges, shippingCharge: r.shippingCharge, freightForward: hasTracking(r) ? r.freightForward : null, freightRto: hasTracking(r) ? r.freightRto : null, freightTotal: hasTracking(r) ? r.freightTotal : null }, rtoMode).value;
  return [
    day(r.callDate), text(r.employeeName), text(r.orderName), day(r.orderDate), text(r.customerName), it.name,
    it.quantity, r.amount ?? "", text(r.paymentType), text(r.primaryMobile), text(r.altMobile ?? r.altMobileShopify),
    text(r.fullAddress), text(r.landmark), text(r.city), text(r.state), text(r.pinCode),
    text(r.addressConfirmed), text(r.codConfirmed), text(r.deliveryAvailable), text(r.customerWants), text(r.callStatus),
    text(r.finalDecision), remarks, text(r.employeeRemark),
    day(r.dispatchDate ?? r.dispatchDateShopify), text(r.awb ?? r.trackingNos ?? r.trackingNo), dc ?? "",
    r.landingPrice ?? "", profitLoss({ status: r.status, amount: r.amount, landingPrice: r.landingPrice, deliveryCharges: dc }) ?? "",
    itemCells[0], itemCells[1], (hasTracking(r) ? r.freightRto : null) ?? "",
  ];
}

/** All rows of an order for the sheet: one per item. */
export const sheetRows = (r: SheetRow, rtoMode: RtoMode = "sum"): (string | number)[][] => Array.from({ length: sheetRowCount(r) }, (_, i) => rowToValues(r, i, rtoMode));

/** Accepts a full Google Sheets URL or a bare spreadsheet id. */
export function spreadsheetIdFrom(input: string): string | null {
  const s = input.trim();
  const m = s.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]{20,})/);
  if (m) return m[1];
  return /^[a-zA-Z0-9_-]{20,}$/.test(s) ? s : null;
}

/** Validates a pasted service-account key file (JSON) and returns only what we need. */
export function parseServiceAccount(raw: string): { email: string; privateKey: string } | null {
  try {
    const j = JSON.parse(raw);
    if (j?.type !== "service_account" || typeof j.client_email !== "string" || typeof j.private_key !== "string") return null;
    if (!j.private_key.includes("BEGIN PRIVATE KEY")) return null;
    return { email: j.client_email, privateKey: j.private_key };
  } catch {
    return null;
  }
}

/** A1 range for the data rows, e.g. 'Order Calling Sheet'!A2:AG1001 */
export const dataRange = (tab: string, from: number, to: number) => `'${tab.replace(/'/g, "''")}'!A${from}:AF${to}`;

/** Where the Profit / Loss column sits (AC, the 29th): green when above zero, red when below. */
export const PROFIT_COL = "AC";
export const PROFIT_COLOR = { profit: "#C9EBC5", loss: "#F6C7C1" } as const;
export const PROFIT_TEXT_COLOR = { profit: "#14602A", loss: "#9A2417" } as const;

/** Sheet layout: counters in rows 1-2, one blank row, headers in row 4, data from row 5. */
export const HEADER_ROW = 4;
export const FIRST_DATA_ROW = 5;

export const COUNTER_LABELS = ["Total Orders", "Delivered", "In-Transit", "Unfulfilled", "Cancelled", "RTO (Returns)"] as const;

/**
 * Live formulas for the six counters (cells A2:F2). In-Transit = sent, not yet delivered, so Delivered + In-Transit + Unfulfilled + Cancelled + RTO adds up to Total. They read the Remarks column, but only on the first row of each order
 * (Item No. = 1), so an order with three items is counted once.
 */
export function counterFormulas(): string[] {
  const w = `${REMARKS_COL}${FIRST_DATA_ROW}:${REMARKS_COL}`;
  const n = `${ITEM_NO_COL}${FIRST_DATA_ROW}:${ITEM_NO_COL}`;
  const c = (p: string) => `COUNTIFS(${n},1,${w},"${p}")`;
  return [
    `=COUNTIF(${n},1)`,
    `=${c("Delivered*")}`,
    `=${c("In-Transit*")}`,
    `=${c("Unfulfilled*")}+${c("Partially*")}+${c("On hold*")}+${c("Scheduled*")}`,
    `=${c("Cancelled*")}`,
    `=${c("RTO*")}`,
  ];
}

/** Counter card colours, same palette as the status row colours. */
export const COUNTER_COLORS = ["#EDE5D8", "#DCECF5", "#E4F2E1", "#FDEED6", "#F7D9D5", "#FF6A5A"] as const;

/** 7-day counters sit to the right of the all-time ones, rows 1-3: a date label, the six names, the six numbers (column G stays empty between the two blocks). */
/**
 * The six all-time counters as numbers: Shopify orders only (rows added by hand are not orders), each order in exactly one status.
 * Written as plain values so the sheet shows exactly what the Order Update page shows.
 */
export function statusCounters(orders: { status: string; isManual?: boolean }[]): [number, number, number, number, number, number] {
  const c = { total: 0, Delivered: 0, Fulfilled: 0, Unfulfilled: 0, Cancelled: 0, RTO: 0 } as Record<string, number>;
  for (const o of orders) {
    if (o.isManual) continue;
    c.total++;
    if (o.status in c) c[o.status]++;
  }
  return [c.total, c.Delivered, c.Fulfilled, c.Unfulfilled, c.Cancelled, c.RTO];
}

export const WEEKLY_WEEKS = 4;
export const WEEKLY_FIRST_COL = 8; // H
export const WEEKLY_COLS_PER_WEEK = 6;
export const WEEK_NAMES = ["Total", "Delivered", "In-Transit", "Unfulfilled", "Cancelled", "RTO"] as const;

export type WeeklyCell = { label: string; counts: [number, number, number, number, number, number] };

/** The latest 7-day windows ending today (the last 7 days first), counted from each order's order date. */
export function weeklyCounters(orders: OrderLite[], now: Date = new Date(), weeks: number = WEEKLY_WEEKS): WeeklyCell[] {
  return rollingWindows(orders, weeks, now).map((w, i) => ({
    label: `${i === 0 ? "Last 7 days · " : i === 1 ? "Previous 7 days · " : ""}${w.label}`,
    counts: [w.total, w.Delivered, w.Fulfilled, w.Unfulfilled, w.Cancelled, w.RTO],
  }));
}

/** The weekly block as a 3-row grid for cells H1 onward (service-account mode writes it as plain values). */
export function weeklyGrid(cells: WeeklyCell[]): (string | number)[][] {
  const row1: (string | number)[] = [];
  const row2: (string | number)[] = [];
  const row3: (string | number)[] = [];
  for (const c of cells) {
    row1.push(c.label, ...Array(WEEKLY_COLS_PER_WEEK - 1).fill(""));
    row2.push(...WEEK_NAMES);
    row3.push(...c.counts);
  }
  return [row1, row2, row3];
}

/** Only accept the Apps Script web-app address Google gives after "Deploy". */
export const isScriptUrl = (u: string) => /^https:\/\/script\.google\.com\/(a\/macros\/[\w.-]+\/|macros\/)s\/[\w-]+\/exec$/.test(u.trim());

/**
 * Code the customer pastes into Extensions > Apps Script of their own sheet. The shared token is the only
 * thing that lets the app write, so a leaked web-app link alone can't change the sheet.
 */
export function appsScriptCode(token: string): string {
  const labels = JSON.stringify([...COUNTER_LABELS]);
  const colors = JSON.stringify([...COUNTER_COLORS]);
  const formulas = JSON.stringify(counterFormulas());
  return [
    "// ShopPilot: receives orders from your app and writes them into this sheet.",
    "// Layout: all-time counters in rows 1-2 (A:F), last-7-days counters in rows 1-3 (H onward), headers in row 4, orders from row 5.",
    `var TOKEN = '${token}';`,
    `var LABELS = ${labels};`,
    `var COLORS = ${colors};`,
    `var FORMULAS = ${formulas};`,
    `var WEEK_NAMES = ${JSON.stringify([...WEEK_NAMES])};`,
    "",
    "function doPost(e) {",
    "  try {",
    "    var d = JSON.parse(e.postData.contents);",
    "    if (d.token !== TOKEN) return out({ ok: false, error: 'Wrong token' });",
    "    var ss = SpreadsheetApp.getActiveSpreadsheet();",
    "    if (d.action === 'ping') return out({ ok: true, title: ss.getName(), url: ss.getUrl() });",
    "",
    "    var sh = ss.getSheetByName(d.tab) || ss.insertSheet(d.tab);",
    "    var cols = d.headers.length;",
    "",
    "    // Counters on top: the app sends the numbers (the formulas over the Remarks column are only the fallback)",
    "    sh.getRange(1, 1, 3, cols).breakApart();",
    "    sh.getRange(1, 1, 3, cols).clear();",
    "    sh.getRange(1, 1, 1, LABELS.length).setValues([LABELS]).setFontWeight('bold').setFontSize(10).setFontColor('#66584C');",
    "    var nums = sh.getRange(2, 1, 1, LABELS.length);",
    "    // the app sends the counters as numbers (the same ones its page shows); the formulas are only the fallback",
    "    if (d.counters && d.counters.length === LABELS.length) nums.setValues([d.counters]); else nums.setFormulas([FORMULAS]);",
    "    nums.setFontWeight('bold').setFontSize(18).setFontColor('#38291F').setHorizontalAlignment('left');",
    "    for (var i = 0; i < COLORS.length; i++) sh.getRange(1, i + 1, 2, 1).setBackground(COLORS[i]);",
    "",
    "    // 7-day counters (last 7 days first) to the right of the all-time ones: label, names, numbers",
    "    var weeks = d.weeklyFull || d.weekly || [];",
    "    for (var w = 0; w < weeks.length; w++) {",
    `      var c0 = ${WEEKLY_FIRST_COL} + w * ${WEEKLY_COLS_PER_WEEK};`,
    `      var lab = sh.getRange(1, c0, 1, ${WEEKLY_COLS_PER_WEEK});`,
    "      lab.merge();",
    "      lab.setValue(weeks[w][0]).setFontWeight('bold').setFontSize(10).setBackground('#EDE5D8').setFontColor('#38291F').setHorizontalAlignment('center');",
    `      sh.getRange(2, c0, 1, ${WEEKLY_COLS_PER_WEEK}).setValues([WEEK_NAMES]).setFontSize(9).setFontColor('#66584C').setHorizontalAlignment('center').setBackgrounds([COLORS]);`,
    `      sh.getRange(3, c0, 1, ${WEEKLY_COLS_PER_WEEK}).setValues([weeks[w].slice(1)]).setFontWeight('bold').setFontSize(14).setFontColor('#38291F').setHorizontalAlignment('center').setBackgrounds([COLORS]);`,
    "    }",
    "",
    "    // Header row",
    "    sh.getRange(4, 1, 1, cols).setNumberFormat('@').setValues([d.headers])",
    "      .setFontWeight('bold').setBackground('#EDE5D8').setFontColor('#38291F');",
    "    sh.setFrozenRows(4);",
    "    sh.setFrozenColumns(3); // Call Date, Employee Name, Order ID stay visible when scrolling sideways",
    "",
    "    // Orders",
    "    var last = sh.getLastRow();",
    "    if (last >= 5) sh.getRange(5, 1, last - 4, cols).clearContent();",
    "    if (d.rows.length) {",
    "      var body = sh.getRange(5, 1, d.rows.length, cols);",
    "      body.setNumberFormat('@'); // keep phone numbers and text exactly as sent",
    "      sh.getRange(5, 7, d.rows.length, 2).setNumberFormat('General'); // Qty, Order Amount",
    "      sh.getRange(5, 27, d.rows.length, 6).setNumberFormat('General'); // Delivery Charges, Landing Price, Profit / Loss, Unit Price, Item No., RTO Charges",
    "      body.setValues(d.rows);",
    "    }",
    "    addColours(sh, cols);",
    "    // counters: true tells the app this script writes the counters as numbers (an older script answers without it)",
    "    return out({ ok: true, rows: d.rows.length, counters: !!(d.counters && d.counters.length === LABELS.length) });",
    "  } catch (err) {",
    "    return out({ ok: false, error: String(err) });",
    "  }",
    "}",
    "",
    "function addColours(sh, cols) {",
    "  var range = sh.getRange(5, 1, Math.max(sh.getMaxRows() - 4, 1), cols);",
    "  var defs = [['^Cancelled', '#F7D9D5'], ['^RTO', '#FF6A5A'], ['^Delivered', '#DCECF5'],",
    "              ['^(In-Transit|Fulfilled)', '#E4F2E1'], ['^(Unfulfilled|Partially|On hold|Scheduled)', '#FDEED6']];",
    "  var rules = defs.map(function (x) {",
    "    return SpreadsheetApp.newConditionalFormatRule()",
    "      .whenFormulaSatisfied('=REGEXMATCH($W5,\"' + x[0] + '\")').setBackground(x[1]).setRanges([range]).build();",
    "  });",
    "  // Profit / Loss cell (column AC) only: green above zero, red below. These come first, so they win over the row colour.",
    "  var pl = sh.getRange(5, 29, Math.max(sh.getMaxRows() - 4, 1), 1);",
    `  var profit = SpreadsheetApp.newConditionalFormatRule().whenFormulaSatisfied('=AND(ISNUMBER($AC5),$AC5>0)').setBackground('${PROFIT_COLOR.profit}').setFontColor('${PROFIT_TEXT_COLOR.profit}').setBold(true).setRanges([pl]).build();`,
    `  var loss = SpreadsheetApp.newConditionalFormatRule().whenFormulaSatisfied('=AND(ISNUMBER($AC5),$AC5<0)').setBackground('${PROFIT_COLOR.loss}').setFontColor('${PROFIT_TEXT_COLOR.loss}').setBold(true).setRanges([pl]).build();`,
    "  sh.setConditionalFormatRules([profit, loss].concat(rules));",
    "  sh.autoResizeColumns(1, cols);",
    "}",
    "",
    "function out(obj) {",
    "  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);",
    "}",
    "",
  ].join("\n");
}
