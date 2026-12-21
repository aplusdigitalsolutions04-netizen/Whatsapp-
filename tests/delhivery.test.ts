/* eslint-disable @typescript-eslint/no-explicit-any */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import prisma from "../app/db.server.ts";
import { deliveryCharge, delhiveryConfig, estimateUrl, freightPlan, orderWeightG, parseEstimate } from "../app/lib/delhivery.ts";
import { closeApp, loadApp } from "./helpers/load-app.ts";

const SHOP = "delhivery-test.invalid"; // isolated shop; its rows are removed afterwards
after(async () => {
  await prisma.orderSheet.deleteMany({ where: { shop: SHOP } });
  await prisma.$disconnect();
  await closeApp();
});

const ENV = { DELHIVERY_API_TOKEN: "tok-secret-1234", DELHIVERY_ORIGIN_PIN: "110001" };
const cfgOf = (env: Record<string, string> = ENV) => {
  const c: any = delhiveryConfig(env);
  assert.equal(c.ok, true);
  return c.cfg;
};

test("Delhivery settings come from the environment; missing ones are named, defaults are sensible", () => {
  assert.deepEqual((delhiveryConfig({}) as any).missing, ["DELHIVERY_API_TOKEN", "DELHIVERY_ORIGIN_PIN"]);
  assert.deepEqual((delhiveryConfig({ DELHIVERY_API_TOKEN: "x" }) as any).missing, ["DELHIVERY_ORIGIN_PIN"]);
  assert.deepEqual((delhiveryConfig({ ...ENV, DELHIVERY_ORIGIN_PIN: "12 34" }) as any).missing, ["DELHIVERY_ORIGIN_PIN"], "a pincode has 6 digits");
  const c = cfgOf();
  assert.deepEqual([c.mode, c.defaultWeightG, c.base, c.amountField, c.rtoMode], ["S", 500, "https://track.delhivery.com", "total_amount", "sum"]);
  const d = cfgOf({ ...ENV, DELHIVERY_MODE: "e", DELHIVERY_DEFAULT_WEIGHT_G: "250", DELHIVERY_API_BASE: "https://x.example.com/", DELHIVERY_AMOUNT_FIELD: "gross_amount", DELHIVERY_RTO_MODE: "REPLACE" });
  assert.deepEqual([d.mode, d.defaultWeightG, d.base, d.amountField, d.rtoMode], ["E", 250, "https://x.example.com", "gross_amount", "replace"]);
});

test("Delhivery request: the estimator address with pins, weight, payment type and COD amount", () => {
  const u = new URL(estimateUrl(cfgOf(), { destPin: "560001", weightG: 750, status: "Delivered", cod: true, codAmount: 1499.6 }));
  assert.equal(u.origin + u.pathname, "https://track.delhivery.com/api/kinko/v1/invoice/charges/.json");
  assert.deepEqual(Object.fromEntries(u.searchParams), { md: "S", ss: "Delivered", d_pin: "560001", o_pin: "110001", cgm: "750", pt: "COD", cod: "1500" });
  const p = new URL(estimateUrl(cfgOf(), { destPin: "560001", weightG: 500, status: "RTO", cod: false, codAmount: 999 }));
  assert.deepEqual([p.searchParams.get("ss"), p.searchParams.get("pt"), p.searchParams.get("cod")], ["RTO", "Pre-paid", "0"], "a prepaid / returned order has no COD amount");
});

test("Delhivery answer: the charge is read from a list or an object, in the field the contract uses", () => {
  const a = parseEstimate([{ zone: "D3", total_amount: 87.52, gross_amount: 74.17, charge_DL: 60.5, charge_COD: 13.67 }]);
  assert.deepEqual([a?.amount, a?.zone], [87.52, "D3"]);
  assert.deepEqual(a?.parts, { charge_DL: 60.5, charge_COD: 13.67 });
  assert.equal(parseEstimate([{ total_amount: 87.52, gross_amount: 74.17 }], "gross_amount")?.amount, 74.17);
  assert.equal(parseEstimate({ total_amount: "1,234.50" })?.amount, 1234.5, "an object and a text number work too");
  assert.equal(parseEstimate([{ charge_DL: 50, charge_COD: 10 }])?.amount, 60, "no total: the charges are added up");
  assert.equal(parseEstimate([{ total_amount: 12 }], "gross_amount")?.amount, 12, "the other field is used when the chosen one is missing");
  for (const bad of [null, [], {}, [{}], "x", [{ total_amount: -5 }], [{ zone: "D3" }]]) assert.equal(parseEstimate(bad as any), null, JSON.stringify(bad));
});

test("order weight: Shopify weights in any unit, the default per piece when there is none, at least 1 g", () => {
  assert.equal(orderWeightG([{ quantity: 2, weight: { value: 250, unit: "GRAMS" } }], 500), 500);
  assert.equal(orderWeightG([{ quantity: 1, weight: { value: 1.5, unit: "KILOGRAMS" } }], 500), 1500);
  assert.equal(orderWeightG([{ quantity: 1, weight: { value: 10, unit: "OUNCES" } }], 500), 283);
  assert.equal(orderWeightG([{ quantity: 1, weight: { value: 1, unit: "POUNDS" } }], 500), 454);
  assert.equal(orderWeightG([{ quantity: 3, weight: null }], 400), 1200, "no weight in Shopify: the default for each piece");
  assert.equal(orderWeightG([{ quantity: 1, weight: { value: 200, unit: "GRAMS" } }, { quantity: 2, weight: { value: 0, unit: "GRAMS" } }], 100), 400, "a mix");
  assert.equal(orderWeightG([], 500), 1, "never 0");
});

test("freight plan: COD fee only on a COD parcel that was not returned; RTO also asks for the return trip", () => {
  const o = { status: "Delivered", paymentType: "COD", amount: 1200, pinCode: "560 001" };
  assert.deepEqual(freightPlan(o, 700).forward, { destPin: "560001", weightG: 700, status: "Delivered", cod: true, codAmount: 1200 });
  assert.equal(freightPlan(o, 700).rto, null);
  assert.equal(freightPlan({ ...o, paymentType: "Prepaid" }, 700).forward?.cod, false);
  const r = freightPlan({ ...o, status: "RTO" }, 700);
  assert.equal(r.forward?.cod, false, "a returned COD parcel was never collected: no COD fee");
  assert.deepEqual(r.rto, { destPin: "560001", weightG: 700, status: "RTO", cod: false, codAmount: 0 });
  assert.equal(freightPlan({ ...o, status: "Cancelled" }, 700).skip, "cancelled");
  assert.match(String(freightPlan({ ...o, pinCode: "5600" }, 700).skip), /pincode/);
  assert.match(String(freightPlan({ ...o, pinCode: null }, 700).skip), /pincode/);
});

test("Delivery Charges: typed number wins, then Delhivery (forward + RTO for a returned order), then Shopify's shipping line", () => {
  const r = (over: Record<string, unknown>) => ({ status: "Delivered", deliveryCharges: null, shippingCharge: null, freightForward: null, freightRto: null, ...over }) as any;
  assert.deepEqual(deliveryCharge(r({ deliveryCharges: 80, freightForward: 60 })), { value: 80, source: "manual" });
  assert.deepEqual(deliveryCharge(r({ deliveryCharges: 0, freightForward: 60 })), { value: 0, source: "manual" }, "a typed 0 is a number too");
  assert.deepEqual(deliveryCharge(r({ freightForward: 60.5, shippingCharge: 40 })), { value: 60.5, source: "delhivery" });
  assert.deepEqual(deliveryCharge(r({ shippingCharge: 40 })), { value: null, source: "" }, "no Delhivery data: the shipping line the customer paid is not a cost, so it is not shown");
  assert.deepEqual(deliveryCharge(r({})), { value: null, source: "" });
  const rto = r({ status: "RTO", freightForward: 55, freightRto: 50 });
  assert.deepEqual(deliveryCharge(rto), { value: 105, source: "delhivery" }, "an RTO order: the way there and back");
  assert.deepEqual(deliveryCharge(rto, "replace"), { value: 50, source: "delhivery" }, "if Delhivery's RTO figure already includes the forward trip");
  assert.deepEqual(deliveryCharge(r({ status: "RTO", freightForward: 55, shippingCharge: 40 })), { value: null, source: "" }, "RTO charge not fetched yet: no wrong number, never the Shopify shipping line");
  assert.deepEqual(deliveryCharge(r({ status: "RTO", deliveryCharges: 99, freightForward: 55 })), { value: 99, source: "manual" });
});

// ---------------- server side ----------------

const fakeDelhivery = (answer: (url: URL, n: number) => { status?: number; body: unknown } | Error) => {
  const calls: { url: URL; auth: string | null }[] = [];
  const fetchFn = (async (url: any, init: any) => {
    const u = new URL(String(url));
    calls.push({ url: u, auth: init?.headers?.Authorization ?? null });
    const a = answer(u, calls.length);
    if (a instanceof Error) throw a;
    return new Response(typeof a.body === "string" ? a.body : JSON.stringify(a.body), { status: a.status ?? 200 });
  }) as any;
  return { calls, fetchFn };
};
const price = (u: URL) => (u.searchParams.get("ss") === "RTO" ? 50 : u.searchParams.get("pt") === "COD" ? 75 : 60);
const goodAnswer = (u: URL) => ({ body: [{ zone: "D3", total_amount: price(u) }] });
const weights = (items: { q: number; g: number | null }[]) =>
  (async () => ({ order: { lineItems: { nodes: items.map((i) => ({ quantity: i.q, currentQuantity: i.q, variant: { inventoryItem: { measurement: { weight: i.g === null ? null : { value: i.g, unit: "GRAMS" } } } } })) } } })) as any;
const noSleep = async () => undefined;
let n = 0;
const order = (over: Record<string, unknown> = {}) =>
  prisma.orderSheet.create({
    data: { shop: SHOP, shopifyOrderId: `dh${++n}`, orderName: `#DH${n}`, orderDate: new Date(2026, 10, 1 + (n % 25)), status: "Fulfilled", trackingNo: `AWB${n}`, trackingCompany: "Delhivery", paymentType: "COD", amount: 1200, pinCode: "560001", ...over },
  });

test("Delhivery fetch: a COD order gets its forward charge, the token goes in the header only, the weight comes from Shopify", async () => {
  const s: any = await loadApp("/app/lib/delhivery.server.ts");
  const row = await order();
  const d = fakeDelhivery((u) => goodAnswer(u));
  const out = await s.fetchFreightForRow(row, cfgOf(), { fetchFn: d.fetchFn, run: weights([{ q: 2, g: 300 }]), sleep: noSleep });
  assert.equal(out, "updated");
  assert.equal(d.calls.length, 1, "one request for a delivered order");
  assert.equal(d.calls[0].auth, "Token tok-secret-1234");
  assert.ok(!d.calls[0].url.toString().includes("tok-secret"), "the token is never in the address");
  assert.deepEqual([d.calls[0].url.searchParams.get("cgm"), d.calls[0].url.searchParams.get("pt"), d.calls[0].url.searchParams.get("cod"), d.calls[0].url.searchParams.get("d_pin")], ["600", "COD", "1200", "560001"]);
  const saved = await prisma.orderSheet.findUniqueOrThrow({ where: { id: row.id } });
  assert.deepEqual([saved.freightForward, saved.freightRto, saved.freightWeightG], [75, null, 600]);
  assert.equal(saved.freightNote, "zone D3");
  assert.ok(saved.freightAt);
});

test("Delhivery fetch: an RTO order asks for the forward trip as prepaid and for the return trip; no Shopify weight uses the default", async () => {
  const s: any = await loadApp("/app/lib/delhivery.server.ts");
  const row = await order({ status: "RTO" });
  const d = fakeDelhivery((u) => goodAnswer(u));
  await s.fetchFreightForRow(row, cfgOf(), { fetchFn: d.fetchFn, run: weights([{ q: 1, g: null }]), sleep: noSleep });
  assert.deepEqual(d.calls.map((c) => [c.url.searchParams.get("ss"), c.url.searchParams.get("pt")]), [["Delivered", "Pre-paid"], ["RTO", "Pre-paid"]]);
  const saved = await prisma.orderSheet.findUniqueOrThrow({ where: { id: row.id } });
  assert.deepEqual([saved.freightForward, saved.freightRto, saved.freightWeightG], [60, 50, 500]);
  assert.match(String(saved.freightNote), /default weight/);
  // the weight query failing is not an error: the default is used
  const row2 = await order();
  const d2 = fakeDelhivery((u) => goodAnswer(u));
  assert.equal(await s.fetchFreightForRow(row2, cfgOf(), { fetchFn: d2.fetchFn, run: (async () => { throw new Error("boom"); }) as any, sleep: noSleep }), "updated");
  assert.equal(d2.calls[0].url.searchParams.get("cgm"), "500");
});

test("Delhivery fetch: problems are stored with the reason and never throw; a failed RTO charge keeps the forward one", async () => {
  const s: any = await loadApp("/app/lib/delhivery.server.ts");
  const bad = await order();
  assert.equal(await s.fetchFreightForRow(bad, cfgOf(), { fetchFn: fakeDelhivery(() => ({ status: 401, body: "unauthorized" })).fetchFn, run: weights([{ q: 1, g: 100 }]), sleep: noSleep }), "failed");
  let saved = await prisma.orderSheet.findUniqueOrThrow({ where: { id: bad.id } });
  assert.match(String(saved.freightNote), /HTTP 401.*API token was not accepted/);
  assert.equal(saved.freightForward, null);
  assert.ok(saved.freightAt, "the time of the try is kept, so it is not tried again at once");

  const net = await order();
  await s.fetchFreightForRow(net, cfgOf(), { fetchFn: fakeDelhivery(() => new Error("ECONNREFUSED")).fetchFn, run: weights([{ q: 1, g: 100 }]), sleep: noSleep });
  assert.match(String((await prisma.orderSheet.findUniqueOrThrow({ where: { id: net.id } })).freightNote), /Could not reach Delhivery: ECONNREFUSED/);

  const empty = await order();
  await s.fetchFreightForRow(empty, cfgOf(), { fetchFn: fakeDelhivery(() => ({ body: { zone: "D3" } })).fetchFn, run: weights([{ q: 1, g: 100 }]), sleep: noSleep });
  assert.match(String((await prisma.orderSheet.findUniqueOrThrow({ where: { id: empty.id } })).freightNote), /No charge in Delhivery's answer/);

  const rto = await order({ status: "RTO" });
  const d = fakeDelhivery((u) => (u.searchParams.get("ss") === "RTO" ? { status: 500, body: "x" } : goodAnswer(u)));
  assert.equal(await s.fetchFreightForRow(rto, cfgOf(), { fetchFn: d.fetchFn, run: weights([{ q: 1, g: 100 }]), sleep: noSleep }), "failed");
  saved = await prisma.orderSheet.findUniqueOrThrow({ where: { id: rto.id } });
  assert.deepEqual([saved.freightForward, saved.freightRto], [60, null]);
  assert.match(String(saved.freightNote), /RTO charge: Delhivery answered HTTP 500/);

  const nopin = await order({ pinCode: "12" });
  const none = fakeDelhivery(() => goodAnswer(new URL("http://x")));
  assert.equal(await s.fetchFreightForRow(nopin, cfgOf(), { fetchFn: none.fetchFn, run: weights([{ q: 1, g: 100 }]), sleep: noSleep }), "skipped");
  assert.equal(none.calls.length, 0, "Delhivery is not asked without a valid pincode");
  assert.match(String((await prisma.orderSheet.findUniqueOrThrow({ where: { id: nopin.id } })).freightNote), /not fetched: no 6 digit pincode/);
});

test("Delhivery worker: only dispatched, not cancelled, not hand-added orders; 10 per round; tried again later; fetch now / recalculate", async () => {
  const s: any = await loadApp("/app/lib/delhivery.server.ts");
  await prisma.orderSheet.deleteMany({ where: { shop: SHOP } });
  const mk = (i: number, over: Record<string, unknown> = {}) => order({ orderDate: new Date(2026, 10, i), ...over });
  for (let i = 1; i <= 12; i++) await mk(i); // 12 dispatched orders
  await mk(13, { status: "Cancelled" });
  await mk(14, { trackingNo: null, status: "Unfulfilled" }); // not dispatched: no AWB
  await prisma.orderSheet.create({ data: { shop: SHOP, shopifyOrderId: "manual-dh", isManual: true, orderName: "hand", status: "Fulfilled", trackingNo: "X", pinCode: "560001" } });
  await mk(15, { deliveryCharges: 99 }); // typed by a person: its Delhivery number is still fetched, the typed one wins on screen

  const base = { shop: SHOP, run: weights([{ q: 1, g: 200 }]), sleep: noSleep };
  assert.deepEqual(await s.processFreightQueue({ ...base, env: {}, fetchFn: fakeDelhivery(goodAnswer as any).fetchFn }), { updated: 0, failed: 0, skipped: 0, configured: false }, "not set up: nothing happens");
  assert.equal(await s.freightPending(SHOP), 13, "12 + the one with a typed charge");

  const d = fakeDelhivery((u) => goodAnswer(u));
  let out = await s.processFreightQueue({ ...base, env: ENV, fetchFn: d.fetchFn });
  assert.equal(out.updated, 10, "10 per round");
  out = await s.processFreightQueue({ ...base, env: ENV, fetchFn: d.fetchFn });
  assert.equal(out.updated, 3);
  out = await s.processFreightQueue({ ...base, env: ENV, fetchFn: d.fetchFn });
  assert.equal(out.updated + out.failed + out.skipped, 0, "everything has its charge: nothing to do");
  assert.equal(await prisma.orderSheet.count({ where: { shop: SHOP, freightForward: { not: null } } }), 13);
  assert.equal((await prisma.orderSheet.findFirstOrThrow({ where: { shop: SHOP, orderName: "hand" } })).freightForward, null, "a hand-added row is not an order");
  assert.equal((await prisma.orderSheet.findFirstOrThrow({ where: { shop: SHOP, status: "Cancelled" } })).freightForward, null);

  // a failure waits 30 minutes; "Fetch now" tries it at once
  const failing = await mk(16);
  await s.processFreightQueue({ ...base, env: ENV, fetchFn: fakeDelhivery(() => ({ status: 500, body: "x" })).fetchFn });
  assert.equal((await prisma.orderSheet.findUniqueOrThrow({ where: { id: failing.id } })).freightForward, null);
  assert.equal((await s.processFreightQueue({ ...base, env: ENV, fetchFn: d.fetchFn })).updated, 0, "not tried again at once");
  assert.equal(await s.requestFreightNow(SHOP), 1);
  assert.equal((await s.processFreightQueue({ ...base, env: ENV, fetchFn: d.fetchFn })).updated, 1);

  // an order that turns into an RTO later gets its return charge (and a forward charge without the COD fee)
  const later = await prisma.orderSheet.findFirstOrThrow({ where: { shop: SHOP, orderName: "#DH" + (n - 0) } }).catch(() => null);
  const target = later ?? failing;
  // (a parcel comes back days later; here the last fetch is set to an hour ago, as the 30 minute wait applies after every try)
  await prisma.orderSheet.update({ where: { id: target.id }, data: { status: "RTO", freightAt: new Date(Date.now() - 3_600_000) } });
  const d2 = fakeDelhivery((u) => goodAnswer(u));
  assert.equal((await s.processFreightQueue({ ...base, env: ENV, fetchFn: d2.fetchFn })).updated, 1);
  assert.deepEqual(d2.calls.map((c) => c.url.searchParams.get("ss")), ["Delivered", "RTO"]);
  const r = await prisma.orderSheet.findUniqueOrThrow({ where: { id: target.id } });
  assert.deepEqual([r.freightForward, r.freightRto], [60, 50], "forward as prepaid (60), not the COD price (75)");

  // recalculate all: Delhivery numbers are forgotten, typed charges and hand-added rows are not touched
  assert.ok((await s.resetFreight(SHOP)) >= 14);
  assert.equal(await prisma.orderSheet.count({ where: { shop: SHOP, freightForward: { not: null } } }), 0);
  assert.equal((await prisma.orderSheet.findFirstOrThrow({ where: { shop: SHOP, orderName: { startsWith: "#DH" }, deliveryCharges: 99 } })).deliveryCharges, 99, "a typed charge survives");
  assert.equal(await s.freightPending(SHOP), 14);
});

test("Delhivery status for the page names the missing settings and never a value", async () => {
  const s: any = await loadApp("/app/lib/delhivery.server.ts");
  assert.deepEqual(s.delhiveryStatus({}), { configured: false, missing: ["DELHIVERY_API_TOKEN", "DELHIVERY_ORIGIN_PIN"], mode: "S", rtoMode: "sum", defaultWeightG: 500 });
  const on = s.delhiveryStatus(ENV);
  assert.equal(on.configured, true);
  assert.ok(!JSON.stringify(on).includes("tok-secret"), "the token is not part of what the page gets");
});

test("Google Sheet: Delivery Charges (column AA) holds the Delhivery charge, forward + RTO for a returned order; the freight columns are at the end", async () => {
  const { rowToValues, sheetRows, SHEET_HEADERS } = await import("../app/lib/google-sheet-format.ts");
  assert.deepEqual(SHEET_HEADERS.slice(-2), ["Item No.", "RTO Charges"]);
  const base = {
    callDate: null, employeeName: null, orderName: "#1", orderDate: null, customerName: null, productName: "P", qty: 1, amount: 1000, paymentType: "COD",
    primaryMobile: null, altMobile: null, altMobileShopify: null, fullAddress: null, landmark: null, city: null, state: null, pinCode: null,
    addressConfirmed: null, codConfirmed: null, deliveryAvailable: null, customerWants: null, callStatus: null, finalDecision: null,
    remarks: "Delivered", status: "Delivered", isManual: false, employeeRemark: null, dispatchDate: null, dispatchDateShopify: null, awb: "A1", trackingNo: null,
    deliveryCharges: null, shippingCharge: 40, landingPrice: 700, freightForward: 75, freightRto: null,
  };
  const v = rowToValues(base);
  assert.equal(v.length, 32);
  assert.deepEqual([v[26], v[31]], [75, ""], "Delivery Charges = Delhivery's charge (not the 40 the customer paid); RTO Charges (AF) is only for a returned order");
  assert.equal(v[28], 225, "profit = 1000 - 700 - 75");
  const rto = rowToValues({ ...base, status: "RTO", freightForward: 55, freightRto: 50 });
  assert.deepEqual([rto[26], rto[31], rto[28]], [105, 50, -105], "an RTO order: charges both ways, and the loss is those charges");
  assert.equal(rowToValues({ ...base, status: "RTO", freightForward: 55, freightRto: 50 }, 0, "replace")[26], 50);
  assert.equal(rowToValues({ ...base, deliveryCharges: 90 })[26], 90, "a typed charge wins");
  assert.equal(rowToValues({ ...base, freightForward: null })[26], "", "no Delhivery data: empty (the shipping line the customer paid is not a cost)");
  const items = JSON.stringify([{ name: "A", quantity: 1, unitPrice: 500, sku: null }, { name: "B", quantity: 1, unitPrice: 500, sku: null }]);
  const rows = sheetRows({ ...base, items });
  assert.deepEqual([rows[1][26], rows[1][31]], ["", ""], "the charge is on the first item row only, so a sum is right");
});

test("Delhivery: the real HTTP request (address, token header, JSON answer, error codes) against a local Delhivery stand-in", async () => {
  const { createServer } = await import("node:http");
  const s: any = await loadApp("/app/lib/delhivery.server.ts");
  const seen: { path: string; auth: string | undefined; accept: string | undefined }[] = [];
  let code = 200;
  const server = createServer((req, res) => {
    seen.push({ path: req.url ?? "", auth: req.headers.authorization, accept: req.headers.accept });
    const q = new URL(req.url ?? "", "http://x").searchParams;
    res.statusCode = code;
    res.setHeader("content-type", "application/json");
    res.end(code === 200 ? JSON.stringify([{ zone: "B", total_amount: q.get("ss") === "RTO" ? 48.5 : 91.25, gross_amount: 77 }]) : '{"error":"nope"}');
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as any).port;
  try {
    await prisma.orderSheet.deleteMany({ where: { shop: SHOP } });
    const cfg = cfgOf({ ...ENV, DELHIVERY_API_BASE: `http://127.0.0.1:${port}` });
    const ok = await s.fetchEstimate(cfg, { destPin: "560001", weightG: 500, status: "Delivered", cod: true, codAmount: 1000 });
    assert.deepEqual(ok, { ok: true, amount: 91.25, zone: "B" });
    assert.ok(seen[0].path.startsWith("/api/kinko/v1/invoice/charges/.json?"), seen[0].path);
    assert.equal(seen[0].auth, "Token tok-secret-1234");
    assert.match(String(seen[0].accept), /json/);
    assert.equal((await s.fetchEstimate(cfg, { destPin: "560001", weightG: 500, status: "RTO", cod: false, codAmount: 0 })).amount, 48.5);

    // a whole order through the worker with the real fetch
    const row = await order({ status: "RTO" });
    const out = await s.processFreightQueue({ shop: SHOP, env: { ...ENV, DELHIVERY_API_BASE: `http://127.0.0.1:${port}` }, run: weights([{ q: 1, g: 250 }]), sleep: noSleep });
    assert.equal(out.updated, 1);
    const saved = await prisma.orderSheet.findUniqueOrThrow({ where: { id: row.id } });
    assert.deepEqual([saved.freightForward, saved.freightRto], [91.25, 48.5]);

    code = 403;
    const denied = await s.fetchEstimate(cfg, { destPin: "560001", weightG: 500, status: "Delivered", cod: false, codAmount: 0 });
    assert.equal(denied.ok, false);
    assert.match(denied.error, /HTTP 403.*API token was not accepted/);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("Delivery Charges card numbers: Delhivery forward / RTO, typed and Shopify's shipping line are kept apart; cancelled and undispatched orders are left out", async () => {
  const { deliverySummary }: any = await loadApp("/app/lib/order-sheet-data.server.ts");
  await prisma.orderSheet.deleteMany({ where: { shop: SHOP } });
  await order({ status: "Delivered", freightForward: 60 }); // Delhivery forward
  await order({ status: "RTO", freightForward: 55, freightRto: 50 }); // RTO: 55 forward + 50 return
  await order({ status: "Fulfilled", deliveryCharges: 80, freightForward: 60 }); // typed
  await order({ status: "Delivered", shippingCharge: 40 }); // only Shopify's shipping line: not a cost, so missing
  await order({ status: "Fulfilled" }); // nothing yet: missing
  await order({ status: "Cancelled", freightForward: 99 }); // cancelled: not counted
  await order({ status: "Unfulfilled", trackingNo: null, awb: null }); // not dispatched: not counted
  const d = await deliverySummary({ shop: SHOP }, { parcels: new Map(), prices: new Map() });
  assert.deepEqual(
    { total: d.total, forward: d.forward, rto: d.rto, typed: d.typed, shopify: d.shopify, orders: d.orders, withCharge: d.withCharge, missing: d.missing, rtoOrders: d.rtoOrders },
    { total: 245, forward: 115, rto: 50, typed: 80, shopify: 0, orders: 5, withCharge: 3, missing: 2, rtoOrders: 1 },
  );
  assert.equal(d.average, 81.67);
  assert.equal(d.forward + d.rto + d.typed + d.shopify, d.total, "the parts add up to the total");
});

test("Delhivery charges are fetched only for parcels sent with Delhivery; a charge wrongly stored on another courier's order is removed, a typed one stays", async () => {
  const s: any = await loadApp("/app/lib/delhivery.server.ts");
  await prisma.orderSheet.deleteMany({ where: { shop: SHOP } });
  const dl = await order({ trackingCompany: "Delhivery" });
  const dl2 = await order({ trackingCompany: "DELHIVERY Surface" });
  const bd = await order({ trackingCompany: "Blue Dart" });
  const other = await order({ trackingCompany: "Other" });
  const none = await order({ trackingCompany: null });
  const stale = await order({ trackingCompany: "DTDC", freightForward: 77, freightRto: 20, freightAt: new Date(), freightNote: "zone D1" }); // fetched by the old version
  const typed = await order({ trackingCompany: "DTDC", deliveryCharges: 90, freightForward: 77 });
  const d = fakeDelhivery((u) => goodAnswer(u));
  const out = await s.processFreightQueue({ shop: SHOP, env: ENV, fetchFn: d.fetchFn, run: weights([{ q: 1, g: 200 }]), sleep: noSleep });
  assert.equal(out.updated, 2, "only the two Delhivery parcels");
  const got = async (r: any) => prisma.orderSheet.findUniqueOrThrow({ where: { id: r.id } });
  assert.notEqual((await got(dl)).freightForward, null);
  assert.notEqual((await got(dl2)).freightForward, null);
  for (const r of [bd, other, none]) assert.equal((await got(r)).freightForward, null);
  const st = await got(stale);
  assert.deepEqual([st.freightForward, st.freightRto, st.freightNote], [null, null, null], "the wrong stored charge is removed");
  const ty = await got(typed);
  assert.equal(ty.deliveryCharges, 90, "what a person typed is never touched");
  assert.equal(ty.freightForward, null);
  assert.equal(await s.freightPending(SHOP), 0, "other couriers are not waiting for a charge");
});
