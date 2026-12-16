/* eslint-disable @typescript-eslint/no-explicit-any */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import prisma from "../app/db.server.ts";
import { isRtoStatus, parseTracking, trackUrl } from "../app/lib/delhivery.ts";
import { mapShopifyOrder } from "../app/lib/order-map.ts";
import { upsertOrder } from "../app/lib/order-store.server.ts";
import { closeApp, loadApp } from "./helpers/load-app.ts";

const SHOP = "courier-test.invalid"; // isolated shop; its rows are removed afterwards
after(async () => {
  await prisma.orderSheet.deleteMany({ where: { shop: SHOP } });
  await prisma.$disconnect();
  await closeApp();
});
const ENV = { DELHIVERY_API_TOKEN: "tok-secret-1234", DELHIVERY_ORIGIN_PIN: "110001" };

test("Delhivery status: RTO, returned and return-to-origin count as RTO; delivered, in transit and reverse pickups do not", () => {
  for (const s of ["RTO", "RTO-Delivered", "RTO In Transit", "Returned", "Return to Origin", "rto initiated"]) assert.equal(isRtoStatus(s), true, s);
  assert.equal(isRtoStatus("In Transit", "RT"), true, "status type RT is the way back");
  for (const s of ["Delivered", "In Transit", "Out for Delivery", "Dispatched", "Pending", "RVP Picked Up", "Reverse In Transit"]) assert.equal(isRtoStatus(s, "UD"), false, s);
});

test("Delhivery tracking answer is read per waybill; junk gives an empty list", () => {
  const json = { ShipmentData: [{ Shipment: { AWB: "A1234567", Status: { Status: "RTO", StatusType: "DL" } } }, { Shipment: { AWB: "B1234567", Status: { Status: "Delivered", StatusType: "DL" } } }, { Shipment: {} }] };
  assert.deepEqual(parseTracking(json).map((x) => [x.awb, x.rto]), [["A1234567", true], ["B1234567", false]]);
  assert.deepEqual(parseTracking(null), []);
  assert.deepEqual(parseTracking({ ShipmentData: "x" }), []);
  assert.equal(trackUrl({ base: "https://track.delhivery.com" }, ["A1", "B2"]), "https://track.delhivery.com/api/v1/packages/json/?waybill=A1,B2");
});

test("tracking round: Delhivery says RTO -> the order becomes RTO although Shopify says delivered; a Sync does not undo it; delivered parcels are asked once", async () => {
  const s: any = await loadApp("/app/lib/delhivery.server.ts");
  const mk = (id: string, awb: string, status = "Delivered") =>
    prisma.orderSheet.create({ data: { shop: SHOP, shopifyOrderId: id, orderName: `#${id}`, orderDate: new Date(), status, remarks: status, trackingNo: awb, trackingCompany: "Delhivery" } });
  const rtoRow = await mk("c1", "AWBRTO0001");
  const okRow = await mk("c2", "AWBDLV0002");
  const other = await prisma.orderSheet.create({ data: { shop: SHOP, shopifyOrderId: "c3", orderName: "#c3", orderDate: new Date(), status: "Delivered", trackingNo: "XPRESS0003", trackingCompany: "Xpressbees" } });

  const calls: string[] = [];
  const fetchFn = (async (u: string) => {
    calls.push(String(u));
    return { ok: true, status: 200, json: async () => ({ ShipmentData: [{ Shipment: { AWB: "AWBRTO0001", Status: { Status: "RTO", StatusType: "DL" } } }, { Shipment: { AWB: "AWBDLV0002", Status: { Status: "Delivered", StatusType: "DL" } } }] }) };
  }) as any;
  assert.equal((await s.processTrackingQueue({ shop: SHOP, env: {}, fetchFn })).configured, false, "not set up: nothing happens");
  const out = await s.processTrackingQueue({ shop: SHOP, env: ENV, fetchFn });
  assert.deepEqual([out.checked, out.rto], [2, 1]);
  assert.equal(calls.length, 1, "one request for both parcels");
  assert.ok(!calls[0].includes("XPRESS"), "another courier's parcel is not asked");
  const a = await prisma.orderSheet.findUniqueOrThrow({ where: { id: rtoRow.id } });
  assert.deepEqual([a.status, a.courierRto, a.courierStatus, a.remarks], ["RTO", true, "RTO", "RTO (RTO)"]);
  assert.equal((await prisma.orderSheet.findUniqueOrThrow({ where: { id: okRow.id } })).status, "Delivered");
  assert.equal((await prisma.orderSheet.findUniqueOrThrow({ where: { id: other.id } })).courierCheckedAt, null);
  const again = await s.processTrackingQueue({ shop: SHOP, env: ENV, fetchFn });
  assert.equal(again.checked, 0, "nothing is asked twice");

  // Shopify still says "delivered" on the next sync: the order stays RTO
  const node: any = {
    id: "gid://shopify/Order/c1", legacyResourceId: "c1", name: "#c1", createdAt: "2026-11-01T00:00:00Z", updatedAt: new Date(Date.now() + 60_000).toISOString(), tags: [],
    displayFinancialStatus: "PAID", displayFulfillmentStatus: "FULFILLED", returnStatus: "NO_RETURN", fulfillments: [{ displayStatus: "DELIVERED", createdAt: "2026-11-02T00:00:00Z", trackingInfo: [{ company: "Delhivery", number: "AWBRTO0001" }] }],
  };
  assert.equal(mapShopifyOrder(node).status, "Delivered");
  assert.equal(await upsertOrder(SHOP, mapShopifyOrder(node)), "updated");
  assert.equal((await prisma.orderSheet.findUniqueOrThrow({ where: { id: rtoRow.id } })).status, "RTO");
  // cancelled afterwards (usual for a returned parcel): still RTO, Cancelled holds only cancelled orders
  await upsertOrder(SHOP, mapShopifyOrder({ ...node, updatedAt: new Date(Date.now() + 120_000).toISOString(), cancelledAt: "2026-11-05T00:00:00Z" }));
  assert.equal((await prisma.orderSheet.findUniqueOrThrow({ where: { id: rtoRow.id } })).status, "RTO");
});

test("tracking round: a Delhivery error is logged and the orders wait instead of being asked again at once", async () => {
  const s: any = await loadApp("/app/lib/delhivery.server.ts");
  await prisma.orderSheet.create({ data: { shop: SHOP, shopifyOrderId: "c4", orderName: "#c4", orderDate: new Date(), status: "Fulfilled", trackingNo: "AWBERR0004", trackingCompany: "Delhivery" } });
  const out = await s.processTrackingQueue({ shop: SHOP, env: ENV, fetchFn: (async () => ({ ok: false, status: 500, json: async () => ({}) })) as any });
  assert.equal(out.failed, 1);
  assert.equal((await s.processTrackingQueue({ shop: SHOP, env: ENV, fetchFn: (async () => { throw new Error("must not be called"); }) as any })).checked, 0);
});

test("CSV download data: the same search and status as the page, all pages or only the one on screen; the page offers the download", async () => {
  const { exportOrderSheet }: any = await loadApp("/app/lib/order-sheet-data.server.ts");
  for (let i = 0; i < 52; i++) await prisma.orderSheet.create({ data: { shop: SHOP, shopifyOrderId: `x${i}`, orderName: `#X${i}`, orderDate: new Date(Date.UTC(2026, 4, 1, 10, 0, i)), status: "Delivered", city: i % 2 ? "Pune" : "Delhi" } });
  const url = (qs: string) => new URL(`http://x/?tab=sheet&q=%23X&${qs}`);
  const all = await exportOrderSheet(SHOP, url(""), "all");
  assert.deepEqual([all.total, all.rows.length, all.truncated], [52, 52, false]);
  const page = await exportOrderSheet(SHOP, url(""), "page");
  assert.equal(page.rows.length, 50, "one page of the sheet");
  assert.equal((await exportOrderSheet(SHOP, url("page=2"), "page")).rows.length, 2);
  assert.equal((await exportOrderSheet(SHOP, url("status=RTO"), "all")).rows.length, 0, "the status chosen on the page applies");

  const { React, renderToString, createStaticHandler, createStaticRouter, StaticRouterProvider }: any = await loadApp("/tests/helpers/shim.ts");
  const mod: any = await loadApp("/app/routes/app.order-sheet.tsx");
  const { loadOrderSheet }: any = await loadApp("/app/lib/order-sheet-data.server.ts");
  const handler = createStaticHandler([{ path: "/", Component: mod.default, loader: async () => ({ ...(await loadOrderSheet(SHOP, url(""))), delhivery: { configured: false, missing: [], pending: 0 }, script: "", tasks: [] }) }]);
  const ctx: any = await handler.query(new Request("http://localhost/"));
  const html: string = renderToString(React.createElement(StaticRouterProvider, { router: createStaticRouter(handler.dataRoutes, ctx), context: ctx }));
  assert.ok(html.includes("Download CSV") && html.includes("Select all") && html.includes("Only this page"));
});

test("tracking: a parcel Delhivery did not know yet is asked again later; a Delhivery error does not mark orders as checked; a negative profit stays a number in the CSV", async () => {
  const s: any = await loadApp("/app/lib/delhivery.server.ts");
  const { toCsv }: any = await loadApp("/app/lib/seo/csv.ts");
  assert.ok(toCsv([["-80", "=1+1", "+919999999999"]]).includes('-80,\'=1+1,\'+919999999999'), "-80 stays a number, formulas and + numbers are made safe");
  assert.equal((await prisma.orderSheet.findFirstOrThrow({ where: { shop: SHOP, shopifyOrderId: "c4" } })).courierCheckedAt, null, "an error leaves the order due");
  (globalThis as any).__delhiveryTrack.pauseUntil = 0; // the 5 minute pause after the error
  const old = new Date(Date.now() - 30 * 3_600_000); // Delhivery did not know this id yet: tried again after a day
  const row = await prisma.orderSheet.create({ data: { shop: SHOP, shopifyOrderId: "c5", orderName: "#c5", orderDate: new Date(), status: "Fulfilled", trackingNo: "AWBLATE0005", trackingCompany: "Delhivery", courierCheckedAt: old, courierStatus: null } });
  const ok = (async () => ({ ok: true, status: 200, json: async () => ({ ShipmentData: [{ Shipment: { AWB: "AWBLATE0005", Status: { Status: "RTO In Transit", StatusType: "RT" } } }] }) })) as any;
  const out = await s.processTrackingQueue({ shop: SHOP, env: ENV, fetchFn: ok });
  assert.equal(out.rto, 1); // (the order of the earlier error test is due as well)
  assert.equal((await prisma.orderSheet.findUniqueOrThrow({ where: { id: row.id } })).status, "RTO");
});

test("status rules: Delivered only when Delhivery confirms, RTO from tracking over Shopify's Delivered and Cancelled, order without tracking asked about nothing", async () => {
  const { applyCourier }: any = await loadApp("/app/lib/order-store.server.ts");
  const s: any = await loadApp("/app/lib/delhivery.server.ts");
  const on = { DELHIVERY_API_TOKEN: "t", DELHIVERY_ORIGIN_PIN: "110001" };
  const d = (status: string, company = "Delhivery") => ({ status, remarks: status, trackingCompany: company });
  const k = (courierStatus: string | null, over: any = {}) => ({ courierRto: false, courierStatus, courierCheckedAt: new Date(), ...over });
  // Shopify says Delivered, Delhivery has not answered yet: not counted as Delivered
  assert.equal(applyCourier(d("Delivered"), null, on).status, "Fulfilled");
  assert.equal(applyCourier(d("Delivered"), k("In Transit"), on).status, "Fulfilled");
  assert.equal(applyCourier(d("Delivered"), k("Delivered"), on).status, "Delivered");
  assert.equal(applyCourier(d("Fulfilled"), k("Delivered"), on).status, "Delivered", "Delhivery delivered, Shopify not told yet");
  assert.equal(applyCourier(d("Delivered"), k(null), on).status, "Delivered", "Delhivery does not know the id: Shopify's word");
  assert.equal(applyCourier(d("Delivered", "Xpressbees"), null, on).status, "Delivered", "another courier: untouched");
  assert.equal(applyCourier(d("Delivered"), null, {}).status, "Delivered", "Delhivery not set up: untouched");
  // RTO confirmed by tracking beats Delivered and Cancelled
  assert.equal(applyCourier(d("Delivered"), k("RTO", { courierRto: true }), on).status, "RTO");
  assert.equal(applyCourier(d("Cancelled"), k("RTO", { courierRto: true }), on).status, "RTO");
  assert.equal(applyCourier(d("Cancelled"), k("In Transit"), on).status, "Cancelled", "cancelled, parcel not returned: stays Cancelled");
  assert.equal(applyCourier(d("Unfulfilled"), null, on).status, "Unfulfilled");

  // worker: a cancelled order whose parcel came back becomes RTO; Shopify's Delivered with Delhivery "Out for Delivery" goes back to Fulfilled; Delhivery's Delivered promotes Fulfilled
  const mk = (id: string, awb: string, status: string) => prisma.orderSheet.create({ data: { shop: SHOP, shopifyOrderId: id, orderName: `#${id}`, orderDate: new Date(), status, remarks: status, trackingNo: awb, trackingCompany: "Delhivery" } });
  const a = await mk("r1", "AWBCAN00001", "Cancelled");
  const b = await mk("r2", "AWBDEL00002", "Delivered");
  const c2 = await mk("r3", "AWBFUL00003", "Fulfilled");
  const none = await prisma.orderSheet.create({ data: { shop: SHOP, shopifyOrderId: "r4", orderName: "#r4", orderDate: new Date(), status: "Fulfilled", trackingCompany: "Delhivery" } });
  const answer = (rows: [string, string][]) => (async () => ({ ok: true, status: 200, json: async () => ({ ShipmentData: rows.map(([awb, st]) => ({ Shipment: { AWB: awb, Status: { Status: st, StatusType: "UD" } } })) }) })) as any;
  (globalThis as any).__delhiveryTrack.pauseUntil = 0;
  const out = await s.processTrackingQueue({ shop: SHOP, env: ENV, fetchFn: answer([["AWBCAN00001", "RTO Delivered"], ["AWBDEL00002", "Out for Delivery"], ["AWBFUL00003", "Delivered"]]) });
  assert.deepEqual([out.rto, out.delivered], [1, 1]);
  const get = (id: string) => prisma.orderSheet.findUniqueOrThrow({ where: { id } });
  assert.equal((await get(a.id)).status, "RTO");
  assert.equal((await get(b.id)).status, "Fulfilled");
  assert.equal((await get(b.id)).remarks, "Fulfilled \u00b7 Out for Delivery");
  assert.equal((await get(c2.id)).status, "Delivered");
  assert.equal((await get(none.id)).courierCheckedAt, null, "an order without a tracking id is never asked");
});

test("Delhivery charges: refreshed every day, blank when the order has no tracking id", async () => {
  const s: any = await loadApp("/app/lib/delhivery.server.ts");
  const { loadOrderSheet }: any = await loadApp("/app/lib/order-sheet-data.server.ts");
  const day = 24 * 3_600_000;
  const mk = (id: string, over: any) => prisma.orderSheet.create({ data: { shop: SHOP, shopifyOrderId: id, orderName: `#${id}`, orderDate: new Date(), status: "Fulfilled", trackingCompany: "Delhivery", pinCode: "560001", amount: 500, paymentType: "Prepaid", ...over } });
  const fresh = await mk("d1", { trackingNo: "AWBFRESH001", freightForward: 60, freightAt: new Date() });
  const stale = await mk("d2", { trackingNo: "AWBSTALE002", freightForward: 60, freightAt: new Date(Date.now() - day - 60_000) });
  const noTrack = await mk("d3", { freightForward: 77, freightAt: new Date(Date.now() - day) });
  const calls: string[] = [];
  const fetchFn = (async (u: string) => { calls.push(String(u)); return { ok: true, status: 200, text: async () => JSON.stringify({ total_amount: 71.5, zone: "B" }), json: async () => ({}) }; }) as any;
  const weights = (async () => ({ order: { lineItems: { nodes: [] } } })) as any;
  const out = await s.processFreightQueue({ shop: SHOP, env: ENV, fetchFn, run: weights, sleep: async () => {} });
  assert.equal(out.updated, 1, "only the charge older than a day is fetched again");
  assert.equal((await prisma.orderSheet.findUniqueOrThrow({ where: { id: stale.id } })).freightForward, 71.5, "the daily refresh replaced the old charge");
  assert.equal((await prisma.orderSheet.findUniqueOrThrow({ where: { id: fresh.id } })).freightForward, 60, "a charge from today is not asked again");
  assert.equal((await prisma.orderSheet.findUniqueOrThrow({ where: { id: noTrack.id } })).freightForward, null, "no tracking id: the charge is removed");
  const { rows } = await loadOrderSheet(SHOP, new URL("http://x/?tab=sheet&q=%23d"));
  const v = (n: string) => rows.find((r: any) => r.v.orderName === n).v;
  assert.equal(v("#d3").deliveryCharges, null);
  assert.equal(v("#d3").freightForward, null, "blank without a tracking id");
  assert.equal(v("#d2").deliveryCharges, 71.5);
});
