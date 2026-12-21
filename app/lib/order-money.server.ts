import prisma from "../db.server.ts";
import { buildParcels, skuKeyOf, type MoneyCtx } from "./order-money.ts";

/** What applyMoney needs for a shop: which orders share a parcel (same tracking id) and the Landing Sheet prices. */
export async function loadMoneyCtx(shop: string): Promise<MoneyCtx> {
  const [tracked, landing] = await Promise.all([
    prisma.orderSheet.findMany({
      where: { shop, isManual: false, status: { not: "Cancelled" }, OR: [{ trackingNo: { not: null } }, { awb: { not: null } }] },
      select: { id: true, status: true, awb: true, trackingNo: true, trackingNos: true },
      take: 200_000,
    }),
    prisma.landingPrice.findMany({ where: { shop, price: { not: null } }, select: { skuKey: true, price: true } }),
  ]);
  return { parcels: buildParcels(tracked), prices: new Map(landing.map((l) => [l.skuKey, l.price as number])) };
}

export { skuKeyOf };
