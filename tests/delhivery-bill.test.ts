/* eslint-disable @typescript-eslint/no-explicit-any */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import prisma from "../app/db.server.ts";
import { billingApiConfig, billingUrl, parseBillCsv, parseMoney, readPath } from "../app/lib/delhivery-bill.ts";
import { applyMoney } from "../app/lib/order-money.ts";
import { closeApp, loadApp } from "./helpers/load-app.ts";

const SHOP = "bill-test.invalid";
after(async () => {
  await prisma.orderSheet.deleteMany({ where: { shop: SHOP } });
  await prisma.$disconnect();
  await closeApp();
});
const ENV = { DELHIVERY_API_TOKEN: "tok-secret-1234", DELHIVERY_ORIGIN_PIN: "110001" };

test("bill CSV, one row per parcel: AWB, forward and RTO columns (names matched loosely, rupee signs and commas allowed)", () => {
  const p = parseBillCsv("\uFEFFAWB No.,Forward Charge,RTO Charge\r\n1234567890,\"₹1,234.50\",\r\n1234567891,80,(45)\r\n,5,\r\n");
  assert.equal(p.format, "columns");
  assert.deepEqual(p.lines, [{ awb: "1234567890", forward: 1234.5, rto: null }, { awb: "1234567891", forward: 80, rto: -45 }]);
  assert.equal(p.skippedRows, 1, "the row without an AWB");
  assert.deepEqual(p.problems, []);
});

test("bill CSV, one row per charge: AWB, charge type, amount; rows of one AWB are added up; 'RTO' or 'Return' is the way back", () => {
  const p = parseBillCsv("Waybill,Charge Type,Amount\nA1,Freight,60\nA1,COD charge,15.5\nA1,Fuel surcharge,4.5\nA1,RTO freight,50\nA2,Freight,70\nA2,Freight,abc\n");
  assert.equal(p.format, "typed");
  assert.deepEqual(p.lines, [{ awb: "A1", forward: 80, rto: 50 }, { awb: "A2", forward: 70, rto: null }]);
  assert.equal(p.skippedRows, 1);
});

test("bill CSV: clear messages for a file that cannot be read; an AWB spoiled by Excel is refused, never guessed", () => {
  assert.match(parseBillCsv("").problems[0], /no rows/);
  assert.match(parseBillCsv("Name,Amount\nx,1\n").problems[0], /No AWB column/);
  assert.match(parseBillCsv("AWB,Notes\n1,x\n").problems[0], /No charge column/);
  const e = parseBillCsv("AWB,Forward Charge\n1.23457E+13,60\n1234567890,70\n");
  assert.deepEqual(e.lines.map((l) => l.awb), ["1234567890"]);
  assert.match(e.problems[0], /Excel/);
  assert.equal(parseMoney("₹ 1,05,000.5"), 105000.5);
  assert.equal(parseMoney(""), null);
  assert.equal(parseMoney("n/a"), null);
});

test("billing API settings: all three of URL ({awb}), amount path and token are needed; the answer is read by its path", () => {
  const off = billingApiConfig({});
  assert.equal(off.ok, false);
  assert.deepEqual((off as any).missing, ["DELHIVERY_BILLING_URL", "DELHIVERY_BILLING_FORWARD_PATH", "DELHIVERY_BILLING_TOKEN"]);
  assert.equal(billingApiConfig({ DELHIVERY_BILLING_URL: "http://x/{awb}", DELHIVERY_BILLING_FORWARD_PATH: "a", DELHIVERY_BILLING_TOKEN: "t" }).ok, false, "https only");
  assert.equal(billingApiConfig({ DELHIVERY_BILLING_URL: "https://x/charges", DELHIVERY_BILLING_FORWARD_PATH: "a", DELHIVERY_BILLING_TOKEN: "t" }).ok, false, "{awb} is needed");
  const on = billingApiConfig({ DELHIVERY_BILLING_URL: "https://x/c?w={awb}", DELHIVERY_BILLING_FORWARD_PATH: "data.0.freight", DELHIVERY_API_TOKEN: "t" });
  assert.equal(on.ok, true, "the API token is used when there is no billing token");
  assert.equal(billingUrl(on as any, "A B/1"), "https://x/c?w=A%20B%2F1");
  const json = { data: [{ freight: "₹72.50", rto: 40 }], none: null };
  assert.equal(readPath(json, "data.0.freight"), 72.5);
  assert.equal(readPath(json, "data.0.rto"), 40);
  assert.equal(readPath(json, "data.1.freight"), null);
  assert.equal(readPath(json, "none.x"), null);
  assert.equal(readPath(json, ""), null);
});

test("the real bill replaces the estimate and is shared by the orders of one parcel", () => {
  const ctx = { parcels: new Map([["P1", ["a", "b"]]]), prices: new Map() };
  const row: any = { id: "a", status: "Delivered", trackingNo: "P1", freightForward: 100, freightRto: null, landingPrice: null, billedForward: null, billedRto: null };
  assert.deepEqual([applyMoney(row, ctx).freightForward, applyMoney(row, ctx).chargeBilled], [50, false], "estimate 100 shared by 2");
  assert.deepEqual([applyMoney({ ...row, billedForward: 90 }, ctx).freightForward, applyMoney({ ...row, billedForward: 90 }, ctx).chargeBilled], [45, true], "real bill 90 shared by 2");
  const rto = { ...row, status: "RTO", billedForward: 60 };
  assert.equal(applyMoney(rto, ctx).chargeBilled, false, "a returned order is 'billed' only when the return trip is billed too");
  assert.equal(applyMoney({ ...rto, billedRto: 50 }, ctx).chargeBilled, true);
});

test("invoice CSV import: each AWB's real charge goes to every order of the parcel; the sheet and the cards use it; unknown AWBs are listed", async () => {
  const bill: any = await loadApp("/app/lib/delhivery-bill.server.ts");
  const { loadOrderSheet }: any = await loadApp("/app/lib/order-sheet-data.server.ts");
  await prisma.orderSheet.deleteMany({ where: { shop: SHOP } });
  const mk = (n: string, over: any) => prisma.orderSheet.create({ data: { shop: SHOP, shopifyOrderId: `b${n}`, orderName: `#B${n}`, orderDate: new Date(), status: "Delivered", trackingCompany: "Delhivery", amount: 1000, ...over } });
  await mk("1", { trackingNo: "BILLPARCEL1", freightForward: 100 });
  await mk("2", { trackingNo: "BILLPARCEL1", freightForward: 100 });
  await mk("3", { trackingNo: "BILLAWB3", status: "RTO", freightForward: 50, freightRto: 40 });
  await mk("4", { trackingNo: "BILLAWB4", freightForward: 55 }); // not in the file: stays an estimate
  const csv = "AWB,Forward Charge,RTO Charge\nBILLPARCEL1,90,\nBILLAWB3,62,48\nNOSUCHAWB,10,\n";
  const r = await bill.importBillCsv(SHOP, csv);
  assert.deepEqual([r.ok, r.awbs, r.matched, r.orders, r.unmatched], [true, 3, 2, 3, ["NOSUCHAWB"]]);
  const d = await loadOrderSheet(SHOP, new URL("http://x/?tab=sheet&q=%23B"));
  const v = (n: string) => d.rows.find((x: any) => x.v.orderName === `#B${n}`).v;
  assert.deepEqual([v("1").deliveryCharges, v("2").deliveryCharges], [45, 45], "the parcel's real bill 90 shared by its 2 orders (the estimate was 100)");
  assert.equal(v("1").deliverySource, "bill");
  assert.deepEqual([v("3").deliveryCharges, v("3").freightRto, v("3").deliverySource], [110, 48, "bill"], "RTO: real forward 62 + real return 48");
  assert.deepEqual([v("4").deliveryCharges, v("4").deliverySource], [55, "delhivery"], "no bill yet: the estimate");
  const o = await loadOrderSheet(SHOP, new URL("http://x/?tab=overview&q=%23B"));
  assert.deepEqual([o.delivery.billed, o.delivery.estimated], [3, 1], "3 orders carry the real bill, 1 an estimate");
  assert.equal(o.delivery.total, 45 + 45 + 110 + 55);
  // uploading again replaces; a file without any matching AWB changes nothing
  await bill.importBillCsv(SHOP, "AWB,Forward Charge\nBILLPARCEL1,100\n");
  const again = await loadOrderSheet(SHOP, new URL("http://x/?tab=sheet&q=%23B1"));
  assert.equal(again.rows[0].v.deliveryCharges, 50);
  const none = await bill.importBillCsv(SHOP, "AWB,Forward Charge\nNOPE,1\n");
  assert.equal(none.ok, false);
  assert.equal(none.matched, 0);
});

test("a parcel with its real bill is not estimated again", async () => {
  const s: any = await loadApp("/app/lib/delhivery.server.ts");
  await prisma.orderSheet.deleteMany({ where: { shop: SHOP } });
  await prisma.orderSheet.create({ data: { shop: SHOP, shopifyOrderId: "e1", orderName: "#E1", orderDate: new Date(), status: "Fulfilled", trackingNo: "ESTAWB1", trackingCompany: "Delhivery", pinCode: "560001", amount: 500, billedForward: 77, billedAt: new Date() } });
  const calls: string[] = [];
  const fetchFn = (async (u: string) => { calls.push(String(u)); return { ok: true, status: 200, text: async () => "[]" }; }) as any;
  const out = await s.processFreightQueue({ shop: SHOP, env: ENV, fetchFn, run: (async () => ({})) as any, sleep: async () => {} });
  assert.equal(out.updated + out.failed + out.skipped, 0);
  assert.equal(calls.length, 0, "Delhivery's calculator is not asked for a billed parcel");
});

test("billing API round: delivered and returned parcels get the real charge from the API; an error pauses it; nothing happens when it is not set up", async () => {
  const bill: any = await loadApp("/app/lib/delhivery-bill.server.ts");
  await prisma.orderSheet.deleteMany({ where: { shop: SHOP } });
  const mk = (n: string, over: any) => prisma.orderSheet.create({ data: { shop: SHOP, shopifyOrderId: `p${n}`, orderName: `#P${n}`, orderDate: new Date(), status: "Delivered", trackingCompany: "Delhivery", ...over } });
  const a = await mk("1", { trackingNo: "APIAWB001" });
  const b = await mk("2", { trackingNo: "APIAWB002", status: "RTO" });
  const c = await mk("3", { trackingNo: "APIAWB003" }); // Delhivery has no bill for it yet
  const f = await mk("4", { trackingNo: "APIAWB004", status: "Fulfilled" }); // not delivered yet: not asked
  const env = { DELHIVERY_BILLING_URL: "https://billing.example/charges/{awb}", DELHIVERY_BILLING_FORWARD_PATH: "data.freight", DELHIVERY_BILLING_RTO_PATH: "data.rto", DELHIVERY_BILLING_TOKEN: "bill-token" };
  assert.equal((await bill.processBillingQueue({ shop: SHOP, env: {} })).configured, false);
  const seen: { url: string; auth: string }[] = [];
  const answers: Record<string, any> = { APIAWB001: { data: { freight: "88.5" } }, APIAWB002: { data: { freight: 60, rto: 45 } }, APIAWB003: { data: {} } };
  const fetchFn = (async (u: string, init: any) => {
    seen.push({ url: String(u), auth: init.headers.Authorization });
    return { ok: true, status: 200, json: async () => answers[String(u).split("/").pop()!] };
  }) as any;
  const out = await bill.processBillingQueue({ shop: SHOP, env, fetchFn });
  assert.deepEqual([out.checked, out.billed, out.failed], [3, 2, 0]);
  assert.ok(seen.every((s) => s.auth === "Token bill-token"));
  const got = (x: any) => prisma.orderSheet.findUniqueOrThrow({ where: { id: x.id } });
  assert.deepEqual([(await got(a)).billedForward, (await got(a)).billedSource], [88.5, "api"]);
  assert.deepEqual([(await got(b)).billedForward, (await got(b)).billedRto], [60, 45]);
  assert.equal((await got(c)).billedForward, null);
  assert.ok((await got(c)).billedCheckedAt, "asked; it is asked again tomorrow, not in the next round");
  assert.equal((await got(f)).billedCheckedAt, null);
  assert.equal((await bill.processBillingQueue({ shop: SHOP, env, fetchFn })).checked, 0, "billed and just-asked parcels are not asked again");
  // an API error: nothing is marked as checked and the API rests
  const x = await mk("5", { trackingNo: "APIAWB005" });
  const bad = await bill.processBillingQueue({ shop: SHOP, env, fetchFn: (async () => ({ ok: false, status: 500, json: async () => ({}) })) as any });
  assert.deepEqual([bad.failed, (await got(x)).billedCheckedAt], [1, null]);
  assert.equal((await bill.processBillingQueue({ shop: SHOP, env, fetchFn })).checked, 0, "paused for 5 minutes after an error");
});
