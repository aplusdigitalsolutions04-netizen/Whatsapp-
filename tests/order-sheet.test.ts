import { test, after } from "node:test";
import assert from "node:assert/strict";
import prisma from "../app/db.server.ts";
import { computeStatus, mapShopifyOrder } from "../app/lib/order-map.ts";
import { statusCounts, upsertOrder } from "../app/lib/order-store.server.ts";

const SHOP = "order-sheet-test.invalid"; // isolated shop; its rows are removed afterwards
after(async () => {
  await prisma.orderSheet.deleteMany({ where: { shop: SHOP } });
  await prisma.$disconnect();
});

const node = (over: Record<string, unknown> = {}) => ({
  id: "gid://shopify/Order/1001", legacyResourceId: "1001", name: "#1001",
  createdAt: "2026-11-01T10:00:00Z", updatedAt: "2026-11-01T10:00:00Z", cancelledAt: null, phone: null, tags: [],
  displayFinancialStatus: "PENDING", displayFulfillmentStatus: "UNFULFILLED", returnStatus: "NO_RETURN",
  paymentGatewayNames: ["Cash on Delivery (COD)"],
  currentTotalPriceSet: { shopMoney: { amount: "1499.0", currencyCode: "INR" } },
  customer: { firstName: "Asha", lastName: "Rao", defaultPhoneNumber: { phoneNumber: "+919811111111" } },
  shippingAddress: { name: "Asha Rao", address1: "12 MG Road", address2: "Near Metro", city: "Pune", province: "Maharashtra", zip: "411001", phone: "+919822222222" },
  billingAddress: { name: "Asha Rao", phone: null }, shippingLine: { originalPriceSet: { shopMoney: { amount: "60.0" } } },
  lineItems: { nodes: [{ title: "HP Printer", variantTitle: "Default Title", quantity: 1, currentQuantity: 1 }] },
  fulfillments: [], ...over,
});

test("status: fulfilled is not delivered, unfulfilled is not cancelled", () => {
  assert.equal(computeStatus(node()).status, "Unfulfilled");
  assert.match(computeStatus(node()).remarks, /Payment pending/);
  const fulfilled = { displayFulfillmentStatus: "FULFILLED", fulfillments: [{ displayStatus: "IN_TRANSIT", createdAt: "2026-11-02T00:00:00Z" }] };
  assert.equal(computeStatus(node(fulfilled)).status, "Fulfilled");
  assert.equal(computeStatus(node({ ...fulfilled, fulfillments: [{ displayStatus: "DELIVERED" }] })).status, "Delivered");
  assert.equal(computeStatus(node({ displayFulfillmentStatus: "PARTIALLY_FULFILLED" })).status, "Unfulfilled");
  assert.equal(computeStatus(node({ cancelledAt: "2026-11-02T00:00:00Z", displayFulfillmentStatus: "FULFILLED" })).status, "Cancelled");
  // RTO is never decided from Shopify (tag, return status): only the courier's tracking confirms it
  assert.equal(computeStatus(node({ tags: ["RTO"], displayFulfillmentStatus: "FULFILLED" })).status, "Fulfilled");
  assert.equal(computeStatus(node({ returnStatus: "RETURNED", displayFulfillmentStatus: "FULFILLED" })).status, "Fulfilled");
});

test("mapping: COD, quantities, address, alternate mobile", () => {
  const m = mapShopifyOrder(node());
  assert.equal(m.shopifyOrderId, "1001");
  assert.equal(m.paymentType, "COD");
  assert.equal(m.fullAddress, "12 MG Road, Near Metro");
  assert.equal(m.primaryMobile, "+919822222222");
  assert.equal(m.altMobileShopify, "+919811111111");
  assert.equal(m.amount, 1499);
  const edited = mapShopifyOrder(node({ lineItems: { nodes: [{ title: "HP Printer", quantity: 3, currentQuantity: 2 }, { title: "Removed", quantity: 1, currentQuantity: 0 }] } }));
  assert.equal(edited.qty, 2);
  assert.equal(edited.productName, "HP Printer");
});

test("the same order fetched many times, even at once, is one row; employee data survives; old snapshots are ignored", async () => {
  const m = mapShopifyOrder(node());
  // webhook + scheduled sync + retries racing each other
  const results = await Promise.all(Array.from({ length: 12 }, () => upsertOrder(SHOP, m)));
  assert.equal(results.filter((r) => r === "created").length, 1);
  assert.equal(await prisma.orderSheet.count({ where: { shop: SHOP, shopifyOrderId: "1001" } }), 1);

  const row = await prisma.orderSheet.findFirstOrThrow({ where: { shop: SHOP } });
  await prisma.orderSheet.update({
    where: { id: row.id },
    data: { employeeRemark: "Customer will pay on delivery", employeeName: "Ravi", callStatus: "Connected", altMobile: "9000000000", callDate: new Date("2026-11-02") },
  });

  // Shopify changes address, quantity, amount, then fulfils the order
  const changed = mapShopifyOrder(node({
    updatedAt: "2026-11-03T09:00:00Z", displayFulfillmentStatus: "FULFILLED",
    shippingAddress: { name: "Asha Rao", address1: "99 New Street", address2: null, city: "Mumbai", province: "Maharashtra", zip: "400001", phone: "+919822222222" },
    lineItems: { nodes: [{ title: "HP Printer", quantity: 2, currentQuantity: 2 }] },
    currentTotalPriceSet: { shopMoney: { amount: "2998.0", currencyCode: "INR" } },
    fulfillments: [{ displayStatus: "IN_TRANSIT", createdAt: "2026-11-03T08:00:00Z", trackingInfo: [{ company: "Delhivery", number: "AWB123" }] }],
  }));
  assert.equal(await upsertOrder(SHOP, changed), "updated");
  const after1 = await prisma.orderSheet.findFirstOrThrow({ where: { shop: SHOP } });
  assert.equal(after1.city, "Mumbai");
  assert.equal(after1.qty, 2);
  assert.equal(after1.amount, 2998);
  assert.equal(after1.status, "Fulfilled");
  assert.equal(after1.trackingNo, "AWB123");
  assert.equal(after1.employeeRemark, "Customer will pay on delivery");
  assert.equal(after1.employeeName, "Ravi");
  assert.equal(after1.callStatus, "Connected");
  assert.equal(after1.altMobile, "9000000000");
  assert.equal(after1.callDate?.toISOString().slice(0, 10), "2026-11-02");

  // a delayed, older webhook must not roll the order back
  assert.equal(await upsertOrder(SHOP, m), "skipped");
  assert.equal((await prisma.orderSheet.findFirstOrThrow({ where: { shop: SHOP } })).city, "Mumbai");

  // delivered, then cancelled-style transitions keep updating the same row
  await upsertOrder(SHOP, mapShopifyOrder(node({ updatedAt: "2026-11-04T09:00:00Z", displayFulfillmentStatus: "FULFILLED", fulfillments: [{ displayStatus: "DELIVERED" }] })));
  assert.equal((await prisma.orderSheet.findFirstOrThrow({ where: { shop: SHOP } })).status, "Delivered");
  assert.equal(await prisma.orderSheet.count({ where: { shop: SHOP } }), 1);
});

test("counters count each order once and follow status changes", async () => {
  await prisma.orderSheet.deleteMany({ where: { shop: SHOP } });
  const mk = (id: string, over: Record<string, unknown>) =>
    upsertOrder(SHOP, mapShopifyOrder(node({ id: `gid://shopify/Order/${id}`, legacyResourceId: id, name: `#${id}`, ...over })));
  await mk("1", {});
  await mk("2", {});
  await mk("3", { displayFulfillmentStatus: "FULFILLED", fulfillments: [{ displayStatus: "DELIVERED" }] });
  await mk("4", { cancelledAt: "2026-11-02T00:00:00Z" });
  await mk("5", { tags: ["RTO"], displayFulfillmentStatus: "FULFILLED" });
  await mk("1", {}); // duplicate fetch
  let c = await statusCounts({ shop: SHOP });
  assert.deepEqual([c.total, c.Unfulfilled, c.Delivered, c.Cancelled, c.RTO, c.Fulfilled], [5, 2, 1, 1, 0, 1], "an RTO tag alone is not an RTO");
  // the courier's tracking confirms #5 (sent) and #4 (cancelled after dispatch) came back: both are RTO now, and Cancelled holds only the cancelled ones
  await prisma.orderSheet.updateMany({ where: { shop: SHOP, orderName: { in: ["#4", "#5"] } }, data: { courierRto: true, courierStatus: "RTO" } });
  await mk("4", { updatedAt: "2026-11-06T00:00:00Z", cancelledAt: "2026-11-02T00:00:00Z" });
  await mk("5", { updatedAt: "2026-11-06T00:00:00Z", tags: ["RTO"], displayFulfillmentStatus: "FULFILLED", fulfillments: [{ displayStatus: "DELIVERED" }] });
  c = await statusCounts({ shop: SHOP });
  assert.deepEqual([c.total, c.Unfulfilled, c.Delivered, c.Cancelled, c.RTO, c.Fulfilled], [5, 2, 1, 0, 2, 0], "Shopify says #5 is delivered and #4 is cancelled, yet both stay RTO; Delivered and Cancelled do not contain RTO");

  await mk("2", { updatedAt: "2026-11-05T00:00:00Z", cancelledAt: "2026-11-05T00:00:00Z" });
  c = await statusCounts({ shop: SHOP });
  assert.deepEqual([c.total, c.Unfulfilled, c.Cancelled], [5, 1, 1]);
});

test("google sheet: 32 columns in order, employee values win, safe parsing", async () => {
  const { SHEET_HEADERS, rowToValues, spreadsheetIdFrom, parseServiceAccount, dataRange } = await import("../app/lib/google-sheet-format.ts");
  assert.equal(SHEET_HEADERS.length, 32);
  assert.equal(SHEET_HEADERS[22], "Remarks");
  assert.equal(SHEET_HEADERS[23], "Employee Remark");
  const base = {
    callDate: null, employeeName: "Ravi", orderName: "#1001", orderDate: new Date("2026-11-01T10:00:00Z"), customerName: "Asha", productName: "HP Printer",
    qty: 2, amount: 2998, paymentType: "COD", primaryMobile: "+919822222222", altMobile: null, altMobileShopify: "+919811111111",
    fullAddress: "12 MG Road", landmark: "Near Metro", city: "Pune", state: "MH", pinCode: "411001", addressConfirmed: "Yes", codConfirmed: "Yes",
    deliveryAvailable: "Yes", customerWants: "Yes", callStatus: "Connected", finalDecision: "Confirmed", remarks: "Fulfilled · In transit",
    status: "Fulfilled", isManual: false, employeeRemark: "=HYPERLINK(\"evil\")", dispatchDate: null, dispatchDateShopify: new Date("2026-11-02T00:00:00Z"),
    awb: null, trackingNo: "AWB123", deliveryCharges: 40, shippingCharge: 60,
  };
  const v = rowToValues(base);
  assert.equal(v.length, 32);
  assert.equal(v[10], "+919811111111"); // alternate mobile falls back to Shopify's
  assert.equal(v[22], "In-Transit", "shown as In-Transit (and not 'In transit' twice)");
  assert.equal(v[24], "2026-11-02");
  assert.equal(v[25], "AWB123");
  assert.equal(v[26], 40); // the employee's delivery charge beats Shopify's shipping line
  assert.equal(rowToValues({ ...base, altMobile: "9000000000" })[10], "9000000000");
  assert.equal(spreadsheetIdFrom("https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit#gid=0"), "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789");
  assert.equal(spreadsheetIdFrom("nope"), null);
  assert.equal(parseServiceAccount("not json"), null);
  assert.equal(parseServiceAccount(JSON.stringify({ type: "authorized_user" })), null);
  assert.deepEqual(parseServiceAccount(JSON.stringify({ type: "service_account", client_email: "a@b.iam.gserviceaccount.com", private_key: "-----BEGIN PRIVATE KEY-----\nx" })), { email: "a@b.iam.gserviceaccount.com", privateKey: "-----BEGIN PRIVATE KEY-----\nx" });
  assert.equal(dataRange("Order Calling Sheet", 2, 5), "'Order Calling Sheet'!A2:AF5");
});

test("dates in the sheet are India dates: an order placed at 1 am IST on the 11th is the 11th, not the 10th", async () => {
  const { istDay } = await import("../app/lib/ist-day.ts");
  assert.equal(istDay(new Date("2026-12-10T20:30:00Z")), "2026-12-11", "01:00 IST");
  assert.equal(istDay("2026-12-10T18:29:00Z"), "2026-12-10", "23:59 IST");
  assert.equal(istDay("2026-12-10T12:00:00Z"), "2026-12-10", "a typed date (stored at noon) keeps its day");
  assert.equal(istDay(null), "");
  const { rowToValues } = await import("../app/lib/google-sheet-format.ts");
  const v = rowToValues({ orderDate: new Date("2026-12-10T20:30:00Z"), orderName: "#1", productName: "P", qty: 1, status: "Delivered", isManual: false } as never);
  assert.equal(v[3], "2026-12-11", "the Google Sheet shows the India date too");
});

test("several parcels: every tracking number is shown, a cancelled shipment is ignored, and the remark follows the parcel still on its way", () => {
  const o: Record<string, unknown> = {
    id: "gid://shopify/Order/9", legacyResourceId: "9", name: "#9", createdAt: "2026-12-10T00:00:00Z", tags: [], displayFinancialStatus: "PAID", displayFulfillmentStatus: "FULFILLED", returnStatus: "NO_RETURN", paymentGatewayNames: [],
    fulfillments: [
      { createdAt: "2026-12-10T05:00:00Z", displayStatus: "CANCELED", trackingInfo: [{ company: "Delhivery", number: "OLD000001" }] },
      { createdAt: "2026-12-11T05:00:00Z", displayStatus: "IN_TRANSIT", trackingInfo: [{ company: "Delhivery", number: "AWB111111" }] },
      { createdAt: "2026-12-12T05:00:00Z", displayStatus: "DELIVERED", trackingInfo: [{ company: "Delhivery", number: "AWB222222" }] },
    ],
  };
  const m = mapShopifyOrder(o);
  assert.deepEqual([m.trackingNo, m.trackingNos], ["AWB111111", "AWB111111, AWB222222"]);
  assert.equal(m.dispatchDateShopify?.toISOString(), "2026-12-11T05:00:00.000Z", "the cancelled shipment's date is not the dispatch date");
  assert.equal(m.status, "Fulfilled");
  assert.equal(m.remarks, "Fulfilled \u00b7 In transit", "not 'Delivered' while one parcel is still on its way");
});

test("Fulfilled is shown as In-Transit: names, remarks and the sheet colour; the stored status stays Fulfilled", async () => {
  const { statusLabel, remarkLabel } = await import("../app/lib/order-map.ts");
  assert.equal(statusLabel("Fulfilled"), "In-Transit");
  assert.deepEqual(["Delivered", "RTO", "Cancelled", "Unfulfilled"].map(statusLabel), ["Delivered", "RTO", "Cancelled", "Unfulfilled"]);
  assert.equal(remarkLabel("Fulfilled"), "In-Transit");
  assert.equal(remarkLabel("Fulfilled · Out for Delivery"), "In-Transit · Out for Delivery");
  assert.equal(remarkLabel("Fulfilled · In Transit"), "In-Transit", "not said twice");
  assert.equal(remarkLabel("Delivered"), "Delivered");
  assert.equal(remarkLabel(null), "");
});
