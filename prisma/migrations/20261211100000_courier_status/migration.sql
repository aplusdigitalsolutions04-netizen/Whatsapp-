-- AlterTable
ALTER TABLE "OrderSheet" ADD COLUMN "courierStatus" TEXT;
ALTER TABLE "OrderSheet" ADD COLUMN "courierRto" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "OrderSheet" ADD COLUMN "courierCheckedAt" DATETIME;

-- RTO is now bright red and Order ID is a frozen column in the Google Sheet: format it again on the next push.
UPDATE "GoogleSheetConfig" SET "formatted" = false;
