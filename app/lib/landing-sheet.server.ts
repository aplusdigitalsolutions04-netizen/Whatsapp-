/* eslint-disable @typescript-eslint/no-explicit-any */
import prisma from "../db.server";
import { parseItems } from "./order-map";
import { skuKeyOf } from "./order-money";
import { gql, type GqlRunner } from "./shopify-data.server";

const PAGE = 100;

export type LandingRow = { skuKey: string; sku: string; productName: string; price: number | null; weightG: number | null; orders: number };

/**
 * The Landing Sheet: one row per product (SKU). It is every product of the Landing Sheet table plus every SKU found in the orders
 * (so a product sold before it was added still shows up), with how many orders use it.
 */
export async function loadLandingSheet(shop: string, url: URL) {
  const q = (url.searchParams.get("q") ?? "").trim().slice(0, 60).toLowerCase();
  const onlyMissing = url.searchParams.get("missing") === "1";
  const page = Math.max(1, Number(url.searchParams.get("page")) || 1);

  const [saved, orders] = await Promise.all([
    prisma.landingPrice.findMany({ where: { shop } }),
    prisma.orderSheet.findMany({ where: { shop, isManual: false, items: { not: null } }, select: { items: true }, take: 100_000 }),
  ]);
  const map = new Map<string, LandingRow>();
  for (const l of saved) {
    map.set(l.skuKey, { skuKey: l.skuKey, sku: l.sku ?? "", productName: l.productName ?? "", price: l.price, weightG: l.weightG, orders: 0 });
  }
  for (const o of orders) {
    const seen = new Set<string>();
    for (const i of parseItems(o.items)) {
      if (i.quantity <= 0) continue;
      const key = skuKeyOf(i.sku, i.name);
      const row = map.get(key) ?? map.set(key, { skuKey: key, sku: String(i.sku ?? "").trim(), productName: i.name, price: null, weightG: null, orders: 0 }).get(key)!;
      if (!row.productName) row.productName = i.name;
      if (!seen.has(key)) {
        seen.add(key);
        row.orders++;
      }
    }
  }
  const all = [...map.values()].sort((a, b) => a.productName.localeCompare(b.productName) || a.sku.localeCompare(b.sku));
  const missing = all.filter((r) => r.price === null).length;
  const rows = all.filter((r) => (!q || `${r.sku} ${r.productName}`.toLowerCase().includes(q)) && (!onlyMissing || r.price === null));
  return {
    q, onlyMissing, page, pages: Math.max(1, Math.ceil(rows.length / PAGE)), listed: rows.length, total: all.length, missing,
    rows: rows.slice((page - 1) * PAGE, page * PAGE),
  };
}

/** Saves the landing price and / or weight of one SKU. An empty value clears it. */
export async function saveLanding(shop: string, input: { skuKey: string; sku?: string | null; productName?: string | null; field: "price" | "weightG"; value: string }): Promise<{ ok: boolean; message?: string }> {
  const key = input.skuKey.trim().slice(0, 200);
  if (!key) return { ok: false, message: "Product not found." };
  const raw = input.value.trim();
  let value: number | null = null;
  if (raw) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0 || (input.field === "weightG" && n > 1_000_000)) return { ok: false, message: input.field === "price" ? "Enter a valid price." : "Enter the weight in grams." };
    value = input.field === "weightG" ? Math.round(n) : Math.round(n * 10_000) / 10_000;
  }
  await prisma.landingPrice.upsert({
    where: { shop_skuKey: { shop, skuKey: key } },
    create: { shop, skuKey: key, sku: input.sku?.trim() || (key.startsWith("~") ? null : key), productName: input.productName ?? null, [input.field]: value },
    update: { [input.field]: value },
  });
  return { ok: true };
}

/** Adds every product variant of the store to the Landing Sheet (SKU + product name). Prices already filled in are never touched. */
export async function loadProductsFromShopify(shop: string, run: GqlRunner = gql): Promise<{ added: number; total: number }> {
  let after: string | null = null;
  let added = 0;
  let total = 0;
  for (let guard = 0; guard < 200; guard++) {
    const data: any = await run(shop, `query($after: String) { products(first: 50, after: $after) { nodes { title variants(first: 100) { nodes { sku title } } } pageInfo { hasNextPage endCursor } } }`, { after });
    for (const p of data.products?.nodes ?? []) {
      for (const v of p.variants?.nodes ?? []) {
        const sku = String(v.sku ?? "").trim();
        const vt = String(v.title ?? "").trim();
        const name = vt && vt !== "Default Title" ? `${p.title} - ${vt}` : String(p.title ?? "");
        const key = skuKeyOf(sku, name);
        if (!sku && !name) continue;
        total++;
        const had = await prisma.landingPrice.findUnique({ where: { shop_skuKey: { shop, skuKey: key } }, select: { id: true } });
        if (had) await prisma.landingPrice.update({ where: { id: had.id }, data: { productName: name } });
        else {
          await prisma.landingPrice.create({ data: { shop, skuKey: key, sku: sku || null, productName: name } });
          added++;
        }
      }
    }
    const info = data.products?.pageInfo;
    if (!info?.hasNextPage || !info.endCursor) break;
    after = info.endCursor;
  }
  return { added, total };
}
