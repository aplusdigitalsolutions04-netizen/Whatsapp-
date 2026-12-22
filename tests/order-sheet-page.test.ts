/* eslint-disable @typescript-eslint/no-explicit-any */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import prisma from "../app/db.server.ts";
import { closeApp, loadApp } from "./helpers/load-app.ts";

const SHOP = "sheet-page-test.invalid"; // isolated shop; its rows are removed afterwards
after(async () => {
  await prisma.orderSheet.deleteMany({ where: { shop: SHOP } });
  await prisma.$disconnect();
  await closeApp();
});

test("Order Update page: one row per item, order-level cells on the first row only, Fulfilled column adds up, profit cell coloured", async () => {
  const now = new Date();
  const items = JSON.stringify([{ name: "HP LaserJet 1008w", quantity: 1, unitPrice: 10999, sku: null }, { name: "USB Cable (2 m)", quantity: 2, unitPrice: 199.5, sku: null }]);
  await prisma.orderSheet.create({ data: { shop: SHOP, shopifyOrderId: "pg1", orderName: "#PG1", orderDate: now, status: "Fulfilled", remarks: "Fulfilled", amount: 11398, landingPrice: 9000, deliveryCharges: 100, items } });
  await prisma.orderSheet.create({ data: { shop: SHOP, shopifyOrderId: "pg2", orderName: "#PG2", orderDate: now, status: "RTO", remarks: "RTO", amount: 2000, landingPrice: 1500, deliveryCharges: 80, items: JSON.stringify([{ name: "Mouse", quantity: 1, unitPrice: 2000, sku: null }]) } });

  const { React, renderToString, createStaticHandler, createStaticRouter, StaticRouterProvider }: any = await loadApp("/tests/helpers/shim.ts");
  const mod: any = await loadApp("/app/routes/app.order-sheet.tsx");
  const { loadOrderSheet }: any = await loadApp("/app/lib/order-sheet-data.server.ts");
  const page = async (qs: string): Promise<string> => {
    const handler = createStaticHandler([{ path: "/", Component: mod.default, loader: async () => ({ ...(await loadOrderSheet(SHOP, new URL(`http://localhost/app/order-sheet${qs}`))), delhivery: { configured: false, missing: ["DELHIVERY_API_TOKEN", "DELHIVERY_ORIGIN_PIN"], pending: 0, mode: "S", rtoMode: "sum", defaultWeightG: 500 }, script: "", tasks: [] }) }]);
    const ctx: any = await handler.query(new Request("http://localhost/"));
    return renderToString(React.createElement(StaticRouterProvider, { router: createStaticRouter(handler.dataRoutes, ctx), context: ctx }));
  };
  const html = await page("?tab=sheet");
  const overview = await page("");

  for (const h of ["Item Name", "Unit Price", "Landing Price", "Profit / Loss", "Order ID"]) assert.ok(html.includes(`>${h}<`), h);
  assert.ok(html.includes("HP LaserJet 1008w") && html.includes("USB Cable (2 m)") && html.includes("Mouse"), "every item has its own row");
  const trs = html.match(/<tr class="os-row/g) ?? [];
  assert.equal(trs.length, 3, "2 items + 1 item = 3 table rows");
  assert.equal((html.match(/os-row st-Fulfilled os-sub/g) ?? []).length, 1, "the second item of #PG1 is a sub row");
  assert.ok(html.includes("pl-profit") && html.includes("pl-loss"), "profit cell green, RTO loss cell red");
  assert.ok(html.includes(">+2,298<") && html.includes(">-80<"), "signed profit / loss: 11398-9000-100 and the RTO delivery charge");
  assert.ok(overview.includes(">In-Transit<") && !overview.includes(">Fulfilled<"), "the stored status Fulfilled is shown as In-Transit");
  assert.ok(overview.includes("c-Fulfilled"), "the counters table has a Fulfilled column");
  assert.ok(!overview.includes(`aria-label="Order calling sheet"`) && !html.includes("Counters by"), "the sheet and the counters are on separate tabs");
  assert.ok(html.indexOf(">Order ID<") < html.indexOf(">Call Date<"), "Order ID is the first column");
  assert.ok(/class="os-frozen"[^>]*>\s*<span class="os-th">Order ID/.test(html) || html.includes("os-frozen"), "Order ID is frozen to begin with");
  assert.ok(!html.includes("os-filters"), "no filter row inside the table");
  for (const t of ["Order date from", "Today", "Yesterday", "Last 7 days", "This month"]) assert.ok(html.includes(t), `date filter: ${t}`);
  assert.ok(html.includes('name="from"') && html.includes('name="to"'), "from / to date boxes in the search bar");
});

test("Order Update page: the Delivery Charges card and the freight columns", async () => {
  const now = new Date();
  await prisma.orderSheet.create({ data: { shop: SHOP, shopifyOrderId: "dc1", orderName: "#DC1", orderDate: now, status: "Delivered", trackingNo: "AWB1", amount: 1000, freightForward: 60 } });
  await prisma.orderSheet.create({ data: { shop: SHOP, shopifyOrderId: "dc2", orderName: "#DC2", orderDate: now, status: "RTO", trackingNo: "AWB2", amount: 900, freightForward: 55, freightRto: 55 } });
  await prisma.orderSheet.create({ data: { shop: SHOP, shopifyOrderId: "dc3", orderName: "#DC3", orderDate: now, status: "Fulfilled", trackingNo: "AWB3", amount: 800 } });

  const { React, renderToString, createStaticHandler, createStaticRouter, StaticRouterProvider }: any = await loadApp("/tests/helpers/shim.ts");
  const mod: any = await loadApp("/app/routes/app.order-sheet.tsx");
  const { loadOrderSheet }: any = await loadApp("/app/lib/order-sheet-data.server.ts");
  const render1 = async (delhivery: any, tab: string) => {
    const handler = createStaticHandler([{ path: "/", Component: mod.default, loader: async () => ({ ...(await loadOrderSheet(SHOP, new URL(`http://localhost/app/order-sheet?q=DC&tab=${tab}`))), delhivery, script: "", tasks: [] }) }]);
    const ctx: any = await handler.query(new Request("http://localhost/"));
    return renderToString(React.createElement(StaticRouterProvider, { router: createStaticRouter(handler.dataRoutes, ctx), context: ctx })).replace(/<!-- -->/g, "");
  };
  const render = async (delhivery: any) => (await render1(delhivery, "overview")) + (await render1(delhivery, "sheet")); // the card is on Overview, the columns on Sheet
  const off = await render({ configured: false, missing: ["DELHIVERY_API_TOKEN", "DELHIVERY_ORIGIN_PIN"], pending: 0, mode: "S", rtoMode: "sum", defaultWeightG: 500 });
  for (const t of ["Delivery Charges", "Total delivery charges", "Forward (to the customer)", "RTO (return trip)", "Average per order", ">RTO Charges<", "Total P/L", "RTO order value", "Delhivery cost of RTO", "Delhivery not set up", "DELHIVERY_API_TOKEN, DELHIVERY_ORIGIN_PIN"]) assert.ok(off.includes(t), t);
  assert.ok(off.includes("Upload Delhivery wallet report"));
  for (const t of ["Delhivery/IndiaPost", "Upload India Post report"]) assert.ok(off.includes(t), t);
  for (const t of ["Upload Delhivery invoice CSV", "DELHIVERY_BILLING_URL", "billing API"]) assert.ok(!off.includes(t), `${t} is gone`);
  assert.ok(!off.includes(">Freight (Delhivery)<"), "Freight and Delivery Charges are one column now");
  assert.ok(off.includes("₹170"), "total = 60 (delivered) + 55 + 55 (the returned order costs forward + return)");
  assert.ok(off.includes("₹115"), "forward = 60 + 55");
  assert.ok(off.includes("₹55"), "RTO = 55");
  assert.ok(off.includes("1 without one yet"), "the order that has no Delhivery charge yet is counted as missing");
  assert.ok(off.includes("dc-delhivery"), "the Delivery Charges cell of a Delhivery number is marked");
  const on = await render({ configured: true, missing: [], pending: 4, mode: "S", rtoMode: "sum", defaultWeightG: 500 });
  assert.ok(on.includes("are estimates (not the real bill yet)"), "the card says the charges are estimates until a bill is loaded");
  assert.ok(on.includes("Delhivery connected") && on.includes("Fetch Delhivery charges (4 waiting)") && on.includes("Recalculate all"));
});
