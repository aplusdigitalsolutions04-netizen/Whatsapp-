/* eslint-disable @typescript-eslint/no-explicit-any */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import prisma from "../app/db.server.ts";
import { eventState, parseIndiaPost } from "../app/lib/indiapost.ts";
import { applyCourier } from "../app/lib/order-store.server.ts";
import { closeApp, loadApp } from "./helpers/load-app.ts";

const SHOP = "indiapost-test.invalid";
after(async () => {
  await prisma.orderSheet.deleteMany({ where: { shop: SHOP } });
  await prisma.$disconnect();
  await closeApp();
});

const [A, B, C, D, E, F, NO] = ["ED100000001IN", "ED100000002IN", "ED100000003IN", "ED100000004IN", "ED100000005IN", "ED100000006IN", "ED100000099IN"];
const head = "article-number,event-code,event-description,tarrif,weight";
const csv = (...rows: string[]) => new TextEncoder().encode([head, ...rows].join("\n"));
const report = csv(
  `${A},ID,Item Delivered(Addressee),47.21,500`,
  `${B},ID,Item Delivered(Sender),55.47,500`,
  `${C},IB,Item Booked,33.04,500`,
  `${D},ID,Item Delivered(Addressee),100,500`,
  `${E},ID,Item Returned to Sender,40,500`,
  `${F},OD,Taken out for delivery,60,500`,
  `${NO},ID,Item Delivered(Addressee),10,500`,
  "not-an-article,ID,Item Booked,1,1",
);

test("India Post events: delivered to the addressee = delivered, to the sender = RTO, everything else is on the way", () => {
  assert.equal(eventState("Item Delivered(Addressee)"), "delivered");
  assert.equal(eventState("Item Delivered(Sender)"), "rto");
  assert.equal(eventState("Item Returned to Sender"), "rto");
  assert.equal(eventState("Item Not Delivered(Addressee Moved)"), "transit", "not a delivery");
  assert.equal(eventState("Undelivered"), "transit");
  for (const e of ["Item Booked", "Item Dispatched", "Item Received", "Bag Received", "Taken out for delivery", "Item Redirected", "Item Invoiced to BO", "Item received at Destination", ""]) {
    assert.equal(eventState(e), "transit", e);
  }
});

test("India Post file: columns are needed; a repeated article keeps its final state", () => {
  assert.match(parseIndiaPost([{ name: "x", rows: [["a", "b"]] }]).problems[0], /not an India Post report/);
  const p = parseIndiaPost([{ name: "x", rows: [["article-number", "event-description", "tarrif"], [A, "Item Delivered(Addressee)", "47.21"], [A.toLowerCase(), "Item Booked", ""], ["junk", "x", "1"]] }]);
  assert.deepEqual([p.items.length, p.items[0].state, p.items[0].tariff, p.skippedRows], [1, "delivered", 47.21, 1]);
});

test("GeM parcels (customer-bulk-reference GEMC-...) are ignored: not imported, not listed as unknown", () => {
  const p = parseIndiaPost([{ name: "x", rows: [["article-number", "event-description", "tarrif", "customer-bulk-reference"],
    [A, "Item Delivered(Addressee)", "47.21", "GEMC-511687771822262"], [B, "Item Booked", "33", " gemc-1"], [C, "Item Booked", "55", "#W1175"], [D, "Item Booked", "9", "# 405-6427557"], [E, "Item Booked", "7", ""]] }]);
  assert.deepEqual([p.gemRows, p.items.map((i) => i.article)], [2, [C, D, E]]);
});

test("India Post import: status and tariff on the orders with that tracking id; others untouched; a sync and an older file do not undo it", async () => {
  const ip: any = await loadApp("/app/lib/indiapost.server.ts");
  const { loadOrderSheet }: any = await loadApp("/app/lib/order-sheet-data.server.ts");
  await prisma.orderSheet.deleteMany({ where: { shop: SHOP } });
  const mk = (n: string, over: any) => prisma.orderSheet.create({ data: { shop: SHOP, shopifyOrderId: `i${n}`, orderName: `#I-${n}`, orderDate: new Date(), status: "Fulfilled", trackingCompany: "India Post", amount: 1000, ...over } });
  await mk("A", { trackingNo: A });
  await mk("B", { trackingNo: B, status: "Delivered" });
  await mk("C", { trackingNo: C.toLowerCase() });
  await mk("D", { trackingNo: D, status: "Cancelled" });
  await mk("E", { trackingNo: E });
  await mk("F1", { awb: F, isManual: true });
  await mk("F2", { awb: F, isManual: true });
  await mk("T", { trackingNo: "ED200000000IN", deliveryCharges: 12 });
  const untouched = await prisma.orderSheet.findFirstOrThrow({ where: { shop: SHOP, shopifyOrderId: "iT" } });

  const r = await ip.importIndiaPostReport(SHOP, { name: "indiapost.csv", bytes: report });
  assert.deepEqual([r.ok, r.articles, r.matched, r.orders, r.delivered, r.rto, r.transit, r.skippedRows], [true, 7, 6, 7, 2, 2, 2, 1]);
  assert.deepEqual(r.unmatched, [NO]);
  assert.equal(await prisma.orderSheet.count({ where: { shop: SHOP } }), 8, "no order is created for an unknown article");
  assert.deepEqual(await prisma.orderSheet.findUniqueOrThrow({ where: { id: untouched.id } }), untouched);

  const view = async () => {
    const d = await loadOrderSheet(SHOP, new URL("http://x/?tab=sheet&q=%23I-"));
    return (n: string) => d.rows.find((x: any) => x.v.orderName === `#I-${n}`);
  };
  let v = await view();
  assert.deepEqual([v("A").status, v("A").v.deliveryCharges, v("A").v.deliverySource], ["Delivered", 47.21, "indiapost"]);
  assert.deepEqual([v("B").status, v("B").v.deliveryCharges, v("B").v.remarks], ["RTO", 55.47, "RTO (Item Delivered(Sender))"]);
  assert.deepEqual([v("C").status, v("C").v.deliveryCharges, v("C").v.remarks], ["Fulfilled", 33.04, "In-Transit · Item Booked"]);
  assert.equal(v("D").status, "Cancelled", "a cancelled order stays cancelled (only a return beats it)");
  assert.equal(v("E").status, "RTO");
  assert.deepEqual([v("F1").v.deliveryCharges, v("F2").v.deliveryCharges, v("F1").status], [30, 30, "Fulfilled"], "two hand-added rows of one parcel share the tariff");

  // a Shopify sync says "Delivered" / "Fulfilled": India Post's word stays
  const row = async (n: string) => prisma.orderSheet.findFirstOrThrow({ where: { shop: SHOP, shopifyOrderId: `i${n}` } });
  const shopify = (status: any) => ({ status, remarks: status, trackingCompany: "India Post" });
  assert.equal(applyCourier(shopify("Delivered"), await row("B")).status, "RTO");
  assert.equal(applyCourier(shopify("Delivered"), await row("C")).status, "Fulfilled");
  assert.equal(applyCourier(shopify("Fulfilled"), await row("A")).status, "Delivered");
  assert.equal(applyCourier(shopify("Cancelled"), await row("A")).status, "Cancelled");

  // an older file (still "Booked") does not move finished parcels back; the same file twice changes nothing
  await ip.importIndiaPostReport(SHOP, { name: "old.csv", bytes: csv(`${A},IB,Item Booked,47.21,1`, `${B},IB,Item Booked,55.47,1`) });
  await ip.importIndiaPostReport(SHOP, { name: "indiapost.csv", bytes: report });
  v = await view();
  assert.deepEqual([v("A").status, v("B").status, v("A").v.deliveryCharges], ["Delivered", "RTO", 47.21]);

  const bad = await ip.importIndiaPostReport(SHOP, { name: "x.xlsx", bytes: new Uint8Array([1, 2, 3]) });
  assert.equal(bad.ok, false);
});

test("manual remark: shown with its mark, kept through a sync, never changes the status; the Google Sheet cell starts with the status", async () => {
  const { loadOrderSheet, exportOrderSheet }: any = await loadApp("/app/lib/order-sheet-data.server.ts");
  const { rowToValues }: any = await loadApp("/app/lib/google-sheet-format.ts");
  const { upsertOrder }: any = await loadApp("/app/lib/order-store.server.ts");
  await prisma.orderSheet.deleteMany({ where: { shop: SHOP } });
  await prisma.orderSheet.create({ data: { shop: SHOP, shopifyOrderId: "m1", orderName: "#M1", orderDate: new Date(), status: "Fulfilled", remarks: "Fulfilled · Not Picked", manualRemark: "customer will call" } });
  await upsertOrder(SHOP, { shopifyOrderId: "m1", orderName: "#M1", status: "Delivered", remarks: "Delivered", trackingCompany: null });
  const d = await loadOrderSheet(SHOP, new URL("http://x/?tab=sheet"));
  assert.deepEqual([d.rows[0].v.remarks, d.rows[0].v.remarkManual, d.rows[0].status], ["customer will call", "1", "Delivered"]);
  const file = await exportOrderSheet(SHOP, new URL("http://x/?tab=sheet"), "all");
  assert.equal(file.rows[0].v.remarks, "✎ customer will call");
  const stored = await prisma.orderSheet.findFirstOrThrow({ where: { shop: SHOP } });
  assert.equal(rowToValues(stored)[22], "Delivered · ✎ customer will call");
  await prisma.orderSheet.update({ where: { id: stored.id }, data: { manualRemark: null } });
  assert.equal((await loadOrderSheet(SHOP, new URL("http://x/?tab=sheet"))).rows[0].v.remarks, "Delivered", "cleared: the automatic remark is back");
});

test("another tracking id (re-shipped) drops India Post's status and tariff; the same one keeps them; search finds a typed remark", async () => {
  const { upsertOrder }: any = await loadApp("/app/lib/order-store.server.ts");
  const { loadOrderSheet }: any = await loadApp("/app/lib/order-sheet-data.server.ts");
  await prisma.orderSheet.deleteMany({ where: { shop: SHOP } });
  await prisma.orderSheet.create({ data: { shop: SHOP, shopifyOrderId: "r1", orderName: "#R1", orderDate: new Date(), status: "RTO", trackingNo: A, manualRemark: "wrong address", courierSource: "indiapost", courierStatus: "Item Delivered(Sender)", courierRto: true, billedForward: 55, billedRto: 0, billedSource: "indiapost" } });
  const order = (trackingNo: string | null) => ({ shopifyOrderId: "r1", orderName: "#R1", status: "Fulfilled", remarks: "Fulfilled", trackingCompany: "India Post", trackingNo, trackingNos: trackingNo });
  const row = () => prisma.orderSheet.findFirstOrThrow({ where: { shop: SHOP } });
  await upsertOrder(SHOP, order(A));
  assert.deepEqual([(await row()).status, (await row()).billedForward], ["RTO", 55]);
  await upsertOrder(SHOP, order(B));
  const r = await row();
  assert.deepEqual([r.status, r.courierSource, r.courierRto, r.billedForward, r.manualRemark], ["Fulfilled", null, false, null, "wrong address"]);
  assert.equal((await loadOrderSheet(SHOP, new URL("http://x/?tab=sheet&q=wrong+addr"))).rows.length, 1);
});
