/* eslint-disable @typescript-eslint/no-explicit-any */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import prisma from "../app/db.server.ts";
import { applyMoney, autoLanding, buildParcels, parcelKey, parcelShare, pieceFromOrderTotal } from "../app/lib/order-money.ts";
import { chargedWeightG } from "../app/lib/delhivery.ts";
import { closeApp, loadApp } from "./helpers/load-app.ts";

const SHOP = "landing-test.invalid";
after(async () => {
  await prisma.orderSheet.deleteMany({ where: { shop: SHOP } });
  await prisma.landingPrice.deleteMany({ where: { shop: SHOP } });
  await prisma.$disconnect();
  await closeApp();
});
const ENV = { DELHIVERY_API_TOKEN: "tok-secret-1234", DELHIVERY_ORIGIN_PIN: "110001" };
const items = (...i: [string | null, string, number][]) => JSON.stringify(i.map(([sku, name, quantity]) => ({ sku, name, quantity, unitPrice: 100 })));

test("parcel share: orders with the same tracking id split the freight equally and the shares add up to the total", () => {
  const ids = ["a", "b", "c", "d"];
  assert.deepEqual(ids.map((id) => parcelShare(400, ids, id)), [100, 100, 100, 100], "400 / 4 orders = 100 each");
  const three = ["a", "b", "c"];
  const shares = three.map((id) => parcelShare(400, three, id)!);
  assert.deepEqual(shares, [133.34, 133.33, 133.33]);
  assert.equal(Math.round(shares.reduce((a, b) => a + b, 0) * 100) / 100, 400, "no paisa is lost");
  assert.equal(parcelShare(55, ["x"], "x"), 55, "a parcel with one order: the whole charge");
  assert.equal(parcelShare(null, ids, "a"), null);
  assert.equal(parcelKey({ trackingNo: "AWB1" }), "AWB1");
  assert.equal(parcelKey({ trackingNos: "AWB1, AWB2" }), null, "an order sent in two parcels is never split");
  assert.equal(parcelKey({}), null);
  const parcels = buildParcels([
    { id: "1", status: "Delivered", trackingNo: "P" }, { id: "2", status: "Fulfilled", trackingNo: "P" },
    { id: "3", status: "Cancelled", trackingNo: "P" }, { id: "4", status: "Delivered", trackingNo: "Q" },
  ]);
  assert.deepEqual(parcels.get("P"), ["1", "2"], "a cancelled order is not part of the split");
});

test("landing price: price of one piece x quantity from the Landing Sheet; typed price on the order wins; unknown SKU gives nothing", () => {
  const prices = new Map([["SKU-A", 100], ["SKU-B", 50.5]]);
  assert.deepEqual(autoLanding(items(["SKU-A", "Cable", 2], ["SKU-B", "Plug", 3]), prices), { value: 351.5, missing: [] });
  assert.deepEqual(autoLanding(items(["SKU-A", "Cable", 1], ["SKU-C", "New", 1]), prices), { value: null, missing: ["SKU-C"] }, "one price missing: no landing price (a wrong profit is never shown)");
  assert.equal(autoLanding(items([null, "No sku product", 2]), new Map([["~No sku product", 10]])).value, 20, "a product without a SKU is found by its name");
  assert.equal(autoLanding(null, prices).value, null);
  const ctx = { parcels: new Map(), prices };
  const base: any = { id: "o1", status: "Delivered", freightForward: null, freightRto: null, landingPrice: null, items: items(["SKU-A", "Cable", 2]) };
  assert.equal(applyMoney(base, ctx).landingPrice, 200);
  assert.equal(applyMoney(base, ctx).landingFrom, "sheet");
  assert.equal(applyMoney({ ...base, landingPrice: 150 }, ctx).landingPrice, 150, "typed on the order wins");
  assert.equal(applyMoney({ ...base, isManual: true }, ctx).landingPrice, null, "a hand-added row has no items to price");
  assert.deepEqual(applyMoney({ ...base, items: items(["NEW", "New thing", 1]) }, ctx).landingMissing, ["NEW"]);
});

test("a landing price typed on an order goes to the Landing Sheet only when it names one SKU that has no price yet", () => {
  const prices = new Map([["SKU-A", 100]]);
  assert.deepEqual(pieceFromOrderTotal(items(["SKU-N", "New", 3]), 300, prices), { skuKey: "SKU-N", sku: "SKU-N", name: "New", price: 100 }, "3 pieces for 300 = 100 each");
  assert.equal(pieceFromOrderTotal(items(["SKU-A", "Cable", 1], ["SKU-N", "New", 2]), 260, prices)!.price, 80, "what is left after the known SKU, per piece");
  assert.equal(pieceFromOrderTotal(items(["X", "x", 1], ["Y", "y", 1]), 100, prices), null, "two unknown SKUs: cannot tell which costs what");
  assert.equal(pieceFromOrderTotal(items(["SKU-A", "Cable", 1], ["SKU-N", "New", 1]), 50, prices), null, "less than the known SKU alone: not possible");
});

test("Delhivery's charged weight: grams as they are, kilograms turned into grams", () => {
  assert.equal(chargedWeightG(500), 500);
  assert.equal(chargedWeightG(0.5), 500);
  assert.equal(chargedWeightG(null), null);
  assert.equal(chargedWeightG(0), null);
});

test("Order Update: orders in one parcel show equal shares, the totals count the parcel once, landing price comes from the Landing Sheet, P/L = value - landing - freight", async () => {
  const { loadOrderSheet }: any = await loadApp("/app/lib/order-sheet-data.server.ts");
  const mk = (n: string, over: any) => prisma.orderSheet.create({ data: { shop: SHOP, shopifyOrderId: `m${n}`, orderName: `#M${n}`, orderDate: new Date(), status: "Delivered", trackingNo: "PARCEL1", trackingCompany: "Delhivery", amount: 1000, freightForward: 400, items: items(["SKU-A", "Cable", 2]), ...over } });
  for (const n of ["1", "2", "3", "4"]) await mk(n, {});
  await mk("5", { trackingNo: "PARCEL2", freightForward: 70, items: items(["SKU-NEW", "Unpriced", 1]) }); // its SKU has no price yet
  await mk("6", { trackingNo: "PARCEL3", status: "RTO", freightForward: 60, freightRto: 50, amount: 900 }); // returned: both trips
  await prisma.landingPrice.create({ data: { shop: SHOP, skuKey: "SKU-A", sku: "SKU-A", productName: "Cable", price: 150 } });
  const d = await loadOrderSheet(SHOP, new URL("http://x/?tab=sheet&q=%23M"));
  const row = (n: string) => d.rows.find((r: any) => r.v.orderName === `#M${n}`).v;
  assert.deepEqual([1, 2, 3, 4].map((n) => row(String(n)).deliveryCharges), [100, 100, 100, 100], "400 over 4 orders in one parcel");
  assert.equal(row("1").landingPrice, 300, "2 pieces x 150 from the Landing Sheet");
  assert.equal(row("1").profitLoss, 600, "1000 - 300 - 100");
  assert.equal(row("5").landingPrice, null, "SKU without a price: nothing is guessed");
  assert.equal(row("5").profitLoss, null);
  assert.equal(row("5").landingMissing, "SKU-NEW");
  assert.deepEqual([row("6").deliveryCharges, row("6").freightRto], [110, 50], "a returned order pays both trips");
  assert.equal("freightForward" in row("1"), false, "Freight and Delivery Charges are one column");

  const o = await loadOrderSheet(SHOP, new URL("http://x/?tab=overview&q=%23M"));
  const s = o.delivery;
  assert.equal(s.total, 400 + 70 + 110, "the parcel of 4 orders is counted once (400), not 4 x 400");
  assert.deepEqual([s.rtoOrders, s.rtoValue, s.rtoCost], [1, 900, 110]);
  assert.equal(s.pnlOrders, 5, "4 + the returned order; #M5 is left out (no landing price)");
  assert.equal(s.pnlNoLanding, 1);
  assert.equal(s.orderValue, 4000);
  assert.equal(s.landing, 1200);
  assert.equal(s.freight, 400 + 110);
  assert.equal(s.profit, 4000 - 1200 - 400 - 110, "Total P/L = order value - landing price - freight");
});

test("one freight fetch per parcel: orders with the same tracking id are asked together (weights and amounts added) and all get the parcel's charge", async () => {
  const s: any = await loadApp("/app/lib/delhivery.server.ts");
  await prisma.orderSheet.deleteMany({ where: { shop: SHOP } });
  const mk = (n: string, over: any) => prisma.orderSheet.create({ data: { shop: SHOP, shopifyOrderId: `f${n}`, orderName: `#F${n}`, orderDate: new Date(), status: "Fulfilled", trackingNo: "SHARED1", trackingCompany: "Delhivery", pinCode: "560001", amount: 500, paymentType: "Prepaid", ...over } });
  const a = await mk("1", {});
  const b = await mk("2", {});
  const urls: URL[] = [];
  const fetchFn = (async (u: string) => {
    const url = new URL(u);
    urls.push(url);
    return { ok: true, status: 200, text: async () => JSON.stringify([{ zone: "B", total_amount: 100 + Number(url.searchParams.get("cgm")) / 10 }]) };
  }) as any;
  const run = (async () => ({ order: { lineItems: { nodes: [{ name: "x", sku: "S", quantity: 1, currentQuantity: 1, variant: { inventoryItem: { measurement: { weight: { value: 300, unit: "GRAMS" } } } } }] } } })) as any;
  const out = await s.processFreightQueue({ shop: SHOP, env: ENV, fetchFn, run, sleep: async () => {} });
  assert.equal(out.updated, 1, "one fetch for the whole parcel");
  assert.equal(urls.length, 1);
  assert.equal(urls[0].searchParams.get("cgm"), "600", "300 g + 300 g");
  for (const r of [a, b]) {
    const got = await prisma.orderSheet.findUniqueOrThrow({ where: { id: r.id } });
    assert.equal(got.freightForward, 160, "the parcel's charge is stored on each order; the sheet shows each its half");
    assert.match(String(got.freightNote), /2 orders in one parcel/);
  }
  // Delhivery's own charged weight replaces our sum
  await prisma.orderSheet.updateMany({ where: { shop: SHOP }, data: { courierWeightG: 1000, freightAt: new Date(Date.now() - 2 * 86_400_000) } });
  urls.length = 0;
  await s.processFreightQueue({ shop: SHOP, env: ENV, fetchFn, run, sleep: async () => {} });
  assert.equal(urls[0].searchParams.get("cgm"), "1000", "Delhivery's charged weight is used");
});

test("totals: hand-added rows are not orders, so they are not in the counters", async () => {
  const { loadOrderSheet }: any = await loadApp("/app/lib/order-sheet-data.server.ts");
  await prisma.orderSheet.deleteMany({ where: { shop: SHOP } });
  await prisma.orderSheet.create({ data: { shop: SHOP, shopifyOrderId: "t1", orderName: "#T1", orderDate: new Date(), status: "Delivered" } });
  await prisma.orderSheet.create({ data: { shop: SHOP, shopifyOrderId: "t2", orderName: "#T2", orderDate: new Date(), status: "Unfulfilled" } });
  await prisma.orderSheet.create({ data: { shop: SHOP, shopifyOrderId: "manual-1", isManual: true, orderDate: new Date(), status: "Unfulfilled" } });
  const d = await loadOrderSheet(SHOP, new URL("http://x/?tab=overview"));
  assert.equal(d.counts.total, 2);
  assert.equal(d.handAdded, 1);
  assert.equal(d.counts.Delivered + d.counts.Unfulfilled + d.counts.Fulfilled + d.counts.Cancelled + d.counts.RTO, d.counts.total, "the buckets add up to the total");
});

test("Landing Sheet: lists the SKUs of Shopify products and of orders, saves a price, never overwrites a price when products are loaded again", async () => {
  const ls: any = await loadApp("/app/lib/landing-sheet.server.ts");
  await prisma.orderSheet.deleteMany({ where: { shop: SHOP } });
  await prisma.landingPrice.deleteMany({ where: { shop: SHOP } });
  await prisma.orderSheet.create({ data: { shop: SHOP, shopifyOrderId: "l1", orderName: "#L1", orderDate: new Date(), items: items(["SKU-A", "Cable", 2], [null, "Loose item", 1]) } });
  await prisma.orderSheet.create({ data: { shop: SHOP, shopifyOrderId: "l2", orderName: "#L2", orderDate: new Date(), items: items(["SKU-A", "Cable", 1]) } });
  let d = await ls.loadLandingSheet(SHOP, new URL("http://x/"));
  assert.deepEqual(d.rows.map((r: any) => [r.sku, r.productName, r.price, r.orders]).sort(), [["", "Loose item", null, 1], ["SKU-A", "Cable", null, 2]].sort());
  assert.equal(d.missing, 2);
  assert.deepEqual(await ls.saveLanding(SHOP, { skuKey: "SKU-A", sku: "SKU-A", productName: "Cable", field: "price", value: "150.5" }), { ok: true });
  assert.equal((await ls.saveLanding(SHOP, { skuKey: "SKU-A", field: "price", value: "-3" })).ok, false, "a negative price is refused");
  assert.equal((await ls.saveLanding(SHOP, { skuKey: "SKU-A", field: "price", value: "abc" })).ok, false);
  await ls.saveLanding(SHOP, { skuKey: "SKU-A", field: "weightG", value: "250" });
  d = await ls.loadLandingSheet(SHOP, new URL("http://x/?missing=1"));
  assert.deepEqual(d.rows.map((r: any) => r.productName), ["Loose item"], "only the products without a price");
  const r = await ls.loadProductsFromShopify(SHOP, async () => ({ products: { nodes: [{ title: "Cable", variants: { nodes: [{ sku: "SKU-A", title: "Default Title" }] } }, { title: "Plug", variants: { nodes: [{ sku: "SKU-P", title: "Black" }] } }], pageInfo: { hasNextPage: false, endCursor: null } } }));
  assert.deepEqual([r.total, r.added], [2, 1], "SKU-A was already there");
  const a = await prisma.landingPrice.findUniqueOrThrow({ where: { shop_skuKey: { shop: SHOP, skuKey: "SKU-A" } } });
  assert.deepEqual([a.price, a.weightG], [150.5, 250], "loading products never touches a price or weight");
  const p = await prisma.landingPrice.findUniqueOrThrow({ where: { shop_skuKey: { shop: SHOP, skuKey: "SKU-P" } } });
  assert.equal(p.productName, "Plug - Black");
  assert.equal(p.price, null);
});

test("Landing Sheet page renders its rows, the missing-price hint and the Shopify button", async () => {
  await prisma.landingPrice.deleteMany({ where: { shop: SHOP } });
  await prisma.orderSheet.deleteMany({ where: { shop: SHOP } });
  await prisma.orderSheet.create({ data: { shop: SHOP, shopifyOrderId: "r1", orderName: "#R1", orderDate: new Date(), items: items(["SKU-Z", "Zip case", 1]) } });
  const { React, renderToString, createStaticHandler, createStaticRouter, StaticRouterProvider }: any = await loadApp("/tests/helpers/shim.ts");
  const mod: any = await loadApp("/app/routes/app.landing-sheet.tsx");
  const ls: any = await loadApp("/app/lib/landing-sheet.server.ts");
  const handler = createStaticHandler([{ path: "/", Component: mod.default, loader: async () => ls.loadLandingSheet(SHOP, new URL("http://localhost/app/landing-sheet")) }]);
  const ctx: any = await handler.query(new Request("http://localhost/"));
  const html = renderToString(React.createElement(StaticRouterProvider, { router: createStaticRouter(handler.dataRoutes, ctx), context: ctx })).replace(/<!-- -->/g, "");
  for (const t of ["Landing Sheet", "SKU-Z", "Zip case", "Load products from Shopify", "no landing price yet", "Landing price (1 piece)"]) assert.ok(html.includes(t), t);
});
