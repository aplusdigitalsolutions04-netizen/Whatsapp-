-- AlterTable
ALTER TABLE "OrderSheet" ADD COLUMN "courierWeightG" INTEGER;

-- CreateTable
CREATE TABLE "LandingPrice" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "shop" TEXT NOT NULL,
    "skuKey" TEXT NOT NULL,
    "sku" TEXT,
    "productName" TEXT,
    "price" REAL,
    "weightG" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateIndex
CREATE INDEX "LandingPrice_shop_idx" ON "LandingPrice"("shop");

-- CreateIndex
CREATE UNIQUE INDEX "LandingPrice_shop_skuKey_key" ON "LandingPrice"("shop", "skuKey");

-- The Google Sheet layout changed (one freight column less): format it again
UPDATE "GoogleSheetConfig" SET "formatted" = false;
-- Freight is now fetched once per parcel and shared by its orders, and uses the weight Delhivery charged: every stored charge is asked again
UPDATE "OrderSheet" SET "freightAt" = datetime('now', '-3 days') WHERE "isManual" = false AND "freightForward" IS NOT NULL;
