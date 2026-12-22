/* eslint-disable @typescript-eslint/no-explicit-any */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { zipSync, strToU8 } from "fflate";
import prisma from "../app/db.server.ts";
import { parseWalletSheets, readXlsx } from "../app/lib/delhivery-wallet.ts";
import { deliveryCharge } from "../app/lib/delhivery.ts";
import { applyMoney } from "../app/lib/order-money.ts";
import { closeApp, loadApp } from "./helpers/load-app.ts";

const SHOP = "wallet-test.invalid";
after(async () => {
  await prisma.orderSheet.deleteMany({ where: { shop: SHOP } });
  await prisma.$disconnect();
  await closeApp();
});

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const colName = (i: number) => String.fromCharCode(65 + i);
/** A real-looking .xlsx: shared strings, XML-escaped JSON, numbers as numbers, the sheets as in Delhivery's wallet report. */
function makeXlsx(sheets: Record<string, (string | number)[][]>): Uint8Array {
  const shared: string[] = [];
  const sid = (s: string) => (shared.includes(s) ? shared.indexOf(s) : shared.push(s) - 1);
  const names = Object.keys(sheets);
  const files: Record<string, Uint8Array> = {
    "[Content_Types].xml": strToU8('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>'),
    "xl/workbook.xml": strToU8(`<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${names.map((n, i) => `<sheet name="${esc(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`),
    "xl/_rels/workbook.xml.rels": strToU8(`<?xml version="1.0"?><Relationships>${names.map((_, i) => `<Relationship Id="rId${i + 1}" Type="x" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}</Relationships>`),
  };
  names.forEach((n, i) => {
    const rows = sheets[n].map((r, ri) => `<row r="${ri + 1}">${r.map((v, ci) => (v === "" ? "" : typeof v === "number" ? `<c r="${colName(ci)}${ri + 1}"><v>${v}</v></c>` : `<c r="${colName(ci)}${ri + 1}" t="s"><v>${sid(v)}</v></c>`)).join("")}</row>`).join("");
    files[`xl/worksheets/sheet${i + 1}.xml`] = strToU8(`<?xml version="1.0"?><worksheet><sheetData>${rows}</sheetData></worksheet>`);
  });
  files["xl/sharedStrings.xml"] = strToU8(`<?xml version="1.0"?><sst>${shared.map((s) => `<si><t xml:space="preserve">${esc(s)}</t></si>`).join("")}</sst>`);
  return zipSync(files);
}

const HEAD = ["Date & Time", "Miles", "AWB", "Txn ID", "Type", "Description", "Status", "Client", "Mode", "Zone", "Chargeable weight", "Shipment status", "Closure date"];
let tx = 0;
const row = (time: string, amt: number, awb: string, type: "debit" | "credit", d: Record<string, unknown>, status = "success") =>
  [time, amt, awb, `MTX${++tx}`, type, JSON.stringify(d), status, "CLIENT", "S", "D1", "250", String(d.st ?? "")];
const ship = (st: string, cgm = 250) => ({ zn: "D1", cgm, md: "S", pt: "COD", st, u: "x", wbn: "1" });

const A = "67938110000001"; // weighed again: pickup guess replaced
const B = "67938110000002"; // went RTO: the return replaced the forward charge
const C = "67938110000003"; // only the pickup guess so far
const E = "67938110000004"; // not picked up: everything given back
const L = "67938110000005"; // lost, with a claim
const N = "67938110000006"; // only a refund in this report
const S1 = "67938110000007"; // two orders in one parcel
const NO = "67938110000099"; // an AWB that has no order here
const MD = "67938110000008"; // pickup charge only, and the parcel is already delivered: that charge is final

function sheets() {
  const debits = [
    HEAD,
    row("2026-12-05 10:00:00", 113.18, A, "debit", ship("Manifested")),
    row("2026-12-09 10:00:00", 132.55, A, "debit", ship("In Transit")),
    row("2026-12-03 10:00:00", 115.48, B, "debit", ship("Manifested")),
    row("2026-12-06 10:00:00", 132.55, B, "debit", ship("In Transit")),
    row("2026-12-12 10:00:00", 129.59, B, "debit", ship("RTO", 200)),
    row("2026-12-13 10:00:00", 113.18, C, "debit", ship("Manifested")),
    row("2026-12-01 10:00:00", 89.94, E, "debit", ship("Manifested")),
    row("2026-12-02 10:00:00", 414.6, L, "debit", ship("Manifested")),
    row("2026-12-04 10:00:00", 132.55, L, "debit", ship("In Transit")),
    row("2026-12-08 10:00:00", 129.59, L, "debit", ship("RTO")),
    row("2026-12-10 10:00:00", 200, S1, "debit", ship("In Transit")),
    row("2026-12-11 10:00:00", 70, NO, "debit", ship("In Transit")),
    row("2026-12-01 10:00:00", 120, MD, "debit", ship("Manifested")),
    row("2026-12-14 10:00:00", 218.89, "EPVASL26252774-ndr", "debit", { serial_number: "EPVASL26252774", description: { service_type: "VAS Services:NDR" } }),
    row("2026-10-03 10:00:00", 979.52, "320611943", "debit", { raw: "Freight Charge (initial charged weight - 45.0 Kgs)" }),
    row("2026-12-15 10:00:00", 55, C, "debit", ship("In Transit"), "failed"), // a failed entry moved no money
  ];
  const credits = [
    HEAD,
    row("2026-12-09 10:00:00", 113.18, A, "credit", ship("In Transit")),
    row("2026-12-06 10:00:00", 115.48, B, "credit", ship("In Transit")),
    row("2026-12-12 10:00:00", 132.55000000000007, B, "credit", ship("RTO", 200)),
    row("2026-12-14 10:00:00", 89.94, E, "credit", ship("Not Picked")),
    row("2026-12-04 10:00:00", 414.6, L, "credit", ship("In Transit")),
    row("2026-12-08 10:00:00", 132.55, L, "credit", ship("RTO")),
    row("2026-12-19 06:00:00", 129.59, L, "credit", ship("LOST")),
    row("2026-12-19 12:36:43", 2000, L, "credit", { notes: "Claim settled - CMS" }),
    row("2026-12-16 10:00:00", 50, N, "credit", ship("In Transit")),
    row("2026-10-16 10:00:00", 979.52, "320611943", "credit", { raw: "Revised freight charge (charged weight = 82.83 kg)" }),
  ];
  return { Summary: [["Total deductions", 1]], Deductions: debits, "AWB Deductions": debits, Refunds: credits, "AWB Refunds": credits, Recharges: [["Date & Time", "Miles", "Txn ID"], ["2026-12-04", 5000, "MRC1"]] };
}

test("wallet report: debits minus credits per AWB; stages replace each other; duplicates, failed rows and non-parcel rows are not mixed in", () => {
  const p = parseWalletSheets(readXlsx(makeXlsx(sheets())));
  const by = new Map(p.awbs.map((a) => [a.awb, a]));
  assert.deepEqual([by.get(A)!.net, by.get(A)!.status, by.get(A)!.provisional], [132.55, "In Transit", false], "132.55 + 113.18 - 113.18");
  assert.deepEqual([by.get(B)!.net, by.get(B)!.status], [129.59, "RTO"], "one total for the returned parcel, floating-point noise gone");
  assert.deepEqual([by.get(C)!.net, by.get(C)!.provisional], [113.18, true], "still the pickup guess; the failed entry is ignored");
  assert.equal(by.get(E)!.net, 0, "not picked up: everything given back");
  assert.deepEqual([by.get(L)!.net, by.get(L)!.claims, by.get(L)!.status], [0, 2000, "LOST"], "the claim is not freight");
  assert.equal(by.has(N), false);
  assert.deepEqual(p.negative, [N], "a refund without its charge is not used");
  assert.equal(p.claimsTotal, 2000);
  assert.deepEqual([p.other.rows, p.other.net], [3, 218.89], "NDR fee and bulk bill: counted apart, never on an order");
  assert.ok(p.duplicates > 0, "the AWB sheets repeat the same entries");
  assert.equal(p.rows, 16 + 10 - 1 + 0, "every entry once (the failed one is not an entry)");
  assert.deepEqual([p.from, p.to], ["2026-10-03", "2026-12-19"]);
  assert.match(p.problems.join(" "), /more refunds than charges/);
});

test("reading the .xlsx: an empty row does not swallow the next one; entities are decoded; AWBs turned into E+13 by Excel are read back", () => {
  const files = {
    "xl/workbook.xml": strToU8('<workbook xmlns:r="x"><sheets><sheet name="Deductions" sheetId="1" r:id="rId1"/></sheets></workbook>'),
    "xl/_rels/workbook.xml.rels": strToU8('<Relationships><Relationship Id="rId1" Type="x" Target="/xl/worksheets/sheet1.xml"/></Relationships>'),
    "xl/worksheets/sheet1.xml": strToU8('<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Miles</t></is></c><c r="B1" t="inlineStr"><is><t>AWB</t></is></c><c r="C1" t="inlineStr"><is><t>Description</t></is></c></row><row r="2"/><row r="3"><c r="A3"><v>10.5</v></c><c r="B3"><v>6.7938110002144E+13</v></c><c r="C3" t="inlineStr"><is><t>{&quot;st&quot;:&quot;RTO&quot;} &amp; more</t></is></c></row></sheetData></worksheet>'),
  };
  const sheets = readXlsx(zipSync(files));
  assert.deepEqual(sheets[0].rows[2], ["10.5", "6.7938110002144E+13", '{"st":"RTO"} & more']);
  const p = parseWalletSheets(sheets);
  assert.deepEqual(p.awbs.map((a) => [a.awb, a.net]), [["67938110002144", 10.5]]);
});

test("wallet report: files that are not a wallet report give a clear message", () => {
  assert.match(parseWalletSheets([{ name: "x", rows: [["Name", "Price"], ["a", "1"]] }]).problems[0], /not a Delhivery wallet report/);
  assert.throws(() => readXlsx(new Uint8Array([1, 2, 3, 4])), /could not be opened/);
  assert.throws(() => readXlsx(zipSync({ "hello.txt": strToU8("x") })), /not an Excel/);
});

test("a wallet total is one number for forward + return: never added to a return charge, in both RTO modes", () => {
  const base = { status: "RTO", deliveryCharges: null, shippingCharge: 99, freightForward: 100, freightRto: 100 };
  for (const mode of ["sum", "replace"] as const) {
    assert.deepEqual(deliveryCharge({ ...base, freightTotal: 129.59 }, mode), { value: 129.59, source: "delhivery" }, mode);
    assert.equal(deliveryCharge({ ...base, freightTotal: null }, mode).value, mode === "sum" ? 200 : 100);
  }
  assert.deepEqual(deliveryCharge({ ...base, deliveryCharges: 10, freightTotal: 129.59 }), { value: 10, source: "manual" }, "a typed number still wins");
  const ctx = { parcels: new Map([["P", ["a", "b"]]]), prices: new Map() };
  const o: any = { id: "a", status: "RTO", trackingNo: "P", freightForward: 100, freightRto: 100, landingPrice: null, billedForward: 129.59, billedRto: 0, billedSource: "wallet" };
  const m = applyMoney(o, ctx);
  assert.deepEqual([m.freightTotal, m.freightRto, m.chargeBilled, m.chargePending], [64.8, null, true, false], "shared by the 2 orders of the parcel (129.59 -> 64.80 + 64.79)");
  assert.equal(applyMoney({ ...o, billedSource: "wallet-pending" }, ctx).chargePending, true);
  assert.equal(applyMoney({ ...o, billedSource: "csv", billedRto: 40 }, ctx).freightTotal, null, "an invoice CSV still works as before");
});

test("wallet import: orders with a tracking id in the report get the real charge; everything else is left exactly as it was", async () => {
  const bill: any = await loadApp("/app/lib/delhivery-bill.server.ts");
  const { loadOrderSheet }: any = await loadApp("/app/lib/order-sheet-data.server.ts");
  await prisma.orderSheet.deleteMany({ where: { shop: SHOP } });
  const mk = (n: string, over: any) => prisma.orderSheet.create({ data: { shop: SHOP, shopifyOrderId: `w${n}`, orderName: `#W${n}`, orderDate: new Date(), status: "Delivered", trackingCompany: "Delhivery", amount: 1000, ...over } });
  const oA = await mk("1", { trackingNo: A, freightForward: 100 });
  await mk("2", { trackingNo: B, status: "RTO", freightForward: 100, freightRto: 90 });
  await mk("3", { trackingNo: C, status: "Fulfilled", freightForward: 80 });
  await mk("4", { trackingNo: L, status: "RTO" });
  await mk("5", { trackingNo: S1 });
  await mk("6", { trackingNo: S1 });
  const untouched = await mk("7", { trackingNo: "67938110000555", freightForward: 61 }); // its AWB is not in the report
  const noAwb = await mk("8", { trackingNo: null, status: "Unfulfilled", deliveryCharges: 45 }); // no tracking id at all
  const typed = await mk("9", { trackingNo: "67938110000444", deliveryCharges: 33, freightForward: 50 });
  await mk("10", { trackingNo: MD, status: "Delivered" });
  const before = async (id: string) => JSON.stringify(await prisma.orderSheet.findUniqueOrThrow({ where: { id } }));
  const [u0, n0, t0] = [await before(untouched.id), await before(noAwb.id), await before(typed.id)];

  const r = await bill.importWalletReport(SHOP, { name: "WalletReport.xlsx", bytes: makeXlsx(sheets()) });
  assert.deepEqual([r.ok, r.awbs, r.matched, r.orders, r.pending], [true, 8, 6, 7, 1], "8 parcels have a charge; 6 have orders in this store (2 orders share one); 1 is a pickup charge of a parcel still on its way");
  assert.deepEqual(r.unmatched.sort(), [E, NO], "parcels of the report that have no order in this store are listed");
  assert.deepEqual(r.negative, [N]);
  assert.equal(await before(untouched.id), u0, "an order whose AWB is not in the report is not touched");
  assert.equal(await before(noAwb.id), n0, "an order without a tracking id is not touched");
  assert.equal(await before(typed.id), t0, "an order that is not in the report is not touched");

  const d = await loadOrderSheet(SHOP, new URL("http://x/?tab=sheet&q=%23W"));
  const v = (n: string) => d.rows.find((x: any) => x.v.orderName === `#W${n}`).v;
  assert.deepEqual([v("1").deliveryCharges, v("1").deliverySource], [132.55, "bill"], "real 132.55, not the estimate 100");
  assert.deepEqual([v("2").deliveryCharges, v("2").deliverySource, v("2").freightRto], [129.59, "bill", null], "RTO: the one total from the wallet, not 100 + 90");
  assert.deepEqual([v("3").deliveryCharges, v("3").deliverySource], [113.18, "bill-pending"], "pickup charge: marked as not final");
  assert.equal(v("4").deliveryCharges, 0, "lost parcel: freight 0, the claim is separate");
  assert.deepEqual([v("5").deliveryCharges, v("6").deliveryCharges], [100, 100], "a parcel shared by two orders: 200 split");
  assert.deepEqual([v("10").deliveryCharges, v("10").deliverySource], [120, "bill"], "a delivered parcel whose last booking is the pickup charge: that charge is final");
  assert.deepEqual([v("7").deliveryCharges, v("7").deliverySource], [61, "delhivery"]);
  assert.deepEqual([v("8").deliveryCharges, v("8").deliverySource], [45, "manual"]);
  assert.deepEqual([v("9").deliveryCharges, v("9").deliverySource], [33, "manual"]);

  const o = await loadOrderSheet(SHOP, new URL("http://x/?tab=overview&q=%23W"));
  assert.deepEqual([o.delivery.billed, o.delivery.billedPending, o.delivery.estimated], [7, 1, 1], "7 orders carry the wallet charge (1 still the pickup charge of a parcel on its way), 1 an estimate");
  assert.equal(Math.round(o.delivery.total * 100) / 100, 789.32, "132.55 + 129.59 + 113.18 + 0 + 100 + 100 + 120 + 61 + 33 (the card counts dispatched orders; #W8 has no tracking id)");

  // the report is cumulative: uploading a newer one REPLACES the charge (never adds), and the pickup guess becomes final
  const later = sheets();
  later.Deductions = [...later.Deductions, row("2026-12-20 10:00:00", 150, C, "debit", ship("In Transit"))];
  later.Refunds = [...later.Refunds, row("2026-12-20 10:00:00", 113.18, C, "credit", ship("In Transit"))];
  const r2 = await bill.importWalletReport(SHOP, { name: "WalletReport.xlsx", bytes: makeXlsx(later) });
  assert.equal(r2.pending, 0);
  const again = await loadOrderSheet(SHOP, new URL("http://x/?tab=sheet&q=%23W3"));
  assert.deepEqual([again.rows[0].v.deliveryCharges, again.rows[0].v.deliverySource], [150, "bill"]);
  const same = await bill.importWalletReport(SHOP, { name: "WalletReport.xlsx", bytes: makeXlsx(later) });
  assert.equal(same.matched, 6);
  const o2 = await loadOrderSheet(SHOP, new URL("http://x/?tab=sheet&q=%23W1"));
  assert.equal(o2.rows.find((x: any) => x.v.orderName === "#W1").v.deliveryCharges, 132.55, "the same report twice changes nothing");
  assert.equal((await prisma.orderSheet.findUniqueOrThrow({ where: { id: oA.id } })).billedSource, "wallet");
});

test("wallet import: a .csv with the same columns works; bad files change nothing", async () => {
  const bill: any = await loadApp("/app/lib/delhivery-bill.server.ts");
  await prisma.orderSheet.deleteMany({ where: { shop: SHOP } });
  await prisma.orderSheet.create({ data: { shop: SHOP, shopifyOrderId: "c1", orderName: "#C1", orderDate: new Date(), status: "Delivered", trackingNo: A, trackingCompany: "Delhivery", freightForward: 100 } });
  const csv = ["Date & Time,Miles,AWB,Txn ID,Type,Description,Status", `2026-12-05 10:00:00,113.18,${A},T1,debit,"{""st"":""Manifested""}",success`, `2026-12-09 10:00:00,132.55,${A},T2,debit,"{""st"":""In Transit""}",success`, `2026-12-09 10:00:00,113.18,${A},T3,credit,"{""st"":""In Transit""}",success`].join("\n");
  const r = await bill.importWalletReport(SHOP, { name: "wallet.csv", bytes: new TextEncoder().encode(csv) });
  assert.deepEqual([r.ok, r.matched, r.pending], [true, 1, 0]);
  const row = await prisma.orderSheet.findFirstOrThrow({ where: { shop: SHOP } });
  assert.deepEqual([row.billedForward, row.billedRto, row.billedSource], [132.55, 0, "wallet"]);
  const bad = await bill.importWalletReport(SHOP, { name: "x.xlsx", bytes: new Uint8Array([9, 9, 9]) });
  assert.deepEqual([bad.ok, bad.matched], [false, 0]);
  assert.match(bad.problems[0], /could not be opened/);
  const wrong = await bill.importWalletReport(SHOP, { name: "x.csv", bytes: new TextEncoder().encode("Name,Price\na,1\n") });
  assert.equal(wrong.ok, false);
  assert.equal((await prisma.orderSheet.findFirstOrThrow({ where: { shop: SHOP } })).billedForward, 132.55, "a bad file changes nothing");
});

test("a returned parcel with its wallet total is not estimated again", async () => {
  const s: any = await loadApp("/app/lib/delhivery.server.ts");
  await prisma.orderSheet.deleteMany({ where: { shop: SHOP } });
  await prisma.orderSheet.create({ data: { shop: SHOP, shopifyOrderId: "r1", orderName: "#R1", orderDate: new Date(), status: "RTO", trackingNo: "67938110000777", trackingCompany: "Delhivery", pinCode: "560001", amount: 500, billedForward: 129.59, billedRto: 0, billedSource: "wallet", billedAt: new Date() } });
  const calls: string[] = [];
  const fetchFn = (async (u: string) => { calls.push(String(u)); return { ok: true, status: 200, text: async () => "[]" }; }) as any;
  const out = await s.processFreightQueue({ shop: SHOP, env: { DELHIVERY_API_TOKEN: "t", DELHIVERY_ORIGIN_PIN: "110001" }, fetchFn, run: (async () => ({})) as any, sleep: async () => {} });
  assert.equal(out.updated + out.failed + out.skipped, 0);
  assert.equal(calls.length, 0);
});

test("the Google Sheet gets the wallet total in Delivery Charges (RTO order: one number, RTO Charges blank)", async () => {
  const { sheetRows }: any = await import("../app/lib/google-sheet-format.ts");
  const ctx = { parcels: new Map(), prices: new Map() };
  const base: any = { id: "g1", status: "RTO", isManual: false, trackingNo: "67938110000321", awb: "67938110000321", freightForward: 100, freightRto: 90, billedForward: 129.59, billedRto: 0, billedSource: "wallet", deliveryCharges: null, shippingCharge: 0, landingPrice: null, orderName: "#G1" };
  for (const mode of ["sum", "replace"] as const) {
    const [r] = sheetRows(applyMoney(base, ctx), mode);
    assert.ok(r.includes(129.59), `Delivery Charges is 129.59 (${mode})`);
    assert.ok(!r.includes(90) && !r.includes(219.59) && !r.includes(190), "no estimate and no double count");
  }
});
