/* eslint-disable @typescript-eslint/no-explicit-any */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import prisma from "../app/db.server.ts";
import { closeApp, loadApp } from "./helpers/load-app.ts";

const SHOP = "sheet-counters.invalid";
after(async () => {
  await prisma.orderSheet.deleteMany({ where: { shop: SHOP } });
  await prisma.googleSheetConfig.deleteMany({ where: { shop: SHOP } });
  await prisma.$disconnect();
  await closeApp();
});

test("Google Sheet (Apps Script) gets the SAME counters as the Order Update cards, not formulas; hand-added rows are not counted; Remarks agree with the status", async () => {
  await prisma.orderSheet.deleteMany({ where: { shop: SHOP } });
  const now = new Date();
  const list: [string, string, string, boolean][] = [
    ["Delivered", "Delivered", "1", false], ["Delivered", "Delivered", "2", false], ["Delivered", "Delivered", "3", false],
    ["Fulfilled", "Fulfilled · In Transit", "4", false], ["Fulfilled", "Delivered", "5", false], // an old remark that disagrees with its status
    ["Unfulfilled", "Unfulfilled", "6", false], ["Unfulfilled", "Partially fulfilled", "7", false],
    ["Cancelled", "Cancelled", "8", false], ["Cancelled", "Cancelled", "9", false], ["Cancelled", "Cancelled", "10", false], ["Cancelled", "Cancelled", "11", false],
    ["RTO", "RTO (RTO In Transit)", "12", false], ["RTO", "Delivered", "13", false], // status RTO, stale remark "Delivered"
    ["Unfulfilled", "Unfulfilled", "14", true], ["Cancelled", "Cancelled", "15", true], // typed by hand: not orders
  ];
  for (const [status, remarks, n, isManual] of list) {
    await prisma.orderSheet.create({ data: { shop: SHOP, shopifyOrderId: `c${n}`, orderName: `#C${n}`, orderDate: now, status, remarks, isManual, amount: 100 } });
  }
  await prisma.googleSheetConfig.upsert({
    where: { shop: SHOP },
    create: { shop: SHOP, spreadsheetId: "x", saEmail: "", saKeyEnc: "", mode: "script", scriptUrl: "https://script.google.com/macros/s/AKfycbTEST/exec", enabled: true },
    update: { enabled: true, mode: "script" },
  });
  const sent: any[] = [];
  const answer = { counters: false }; // an old script does not know about counters
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_u: any, init: any) => {
    sent.push(JSON.parse(init.body));
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, rows: 1, counters: answer.counters }) };
  }) as any;
  try {
    const gs: any = await loadApp("/app/lib/google-sheets.server.ts");
    const { loadOrderSheet }: any = await loadApp("/app/lib/order-sheet-data.server.ts");
    assert.ok((await gs.pushOrders(SHOP)) !== null);
    const page = (await loadOrderSheet(SHOP, new URL("http://x/?tab=overview"))).counts;
    const payload = sent[0];
    assert.deepEqual(payload.counters, [page.total, page.Delivered, page.Fulfilled, page.Unfulfilled, page.Cancelled, page.RTO], "same numbers as the cards");
    assert.deepEqual(payload.counters, [13, 3, 2, 2, 4, 2], "13 Shopify orders; the 2 hand-added rows are not counted");
    assert.equal(payload.counters.slice(1).reduce((a: number, b: number) => a + b, 0), payload.counters[0]);
    const warn = (await prisma.googleSheetConfig.findUniqueOrThrow({ where: { shop: SHOP } })).lastError;
    assert.match(String(warn), /Apps Script is out of date/, "an old script is reported on the page, not silently trusted");
    answer.counters = true;
    await gs.pushOrders(SHOP);
    assert.equal((await prisma.googleSheetConfig.findUniqueOrThrow({ where: { shop: SHOP } })).lastError, null, "no warning once the new script answers");
    // the 7-day block does not count hand-added rows either
    assert.equal(payload.weeklyFull[0].slice(1)[0], 13);
    // every order's Remarks starts with its own status, so nothing reading the sheet disagrees
    const REM = 22; // column W
    const byName = new Map<string, string>(payload.rows.map((r: string[]) => [r[2], r[REM]]));
    assert.equal(byName.get("#C5"), "In-Transit", "stale remark 'Delivered' of an in-transit order");
    assert.equal(byName.get("#C13"), "RTO");
    assert.equal(byName.get("#C4"), "In-Transit");
    assert.equal(byName.get("#C7"), "Partially fulfilled");
  } finally {
    globalThis.fetch = realFetch;
  }
});
