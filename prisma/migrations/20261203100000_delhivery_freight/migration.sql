-- AlterTable
ALTER TABLE "OrderSheet" ADD COLUMN "freightForward" REAL;
ALTER TABLE "OrderSheet" ADD COLUMN "freightRto" REAL;
ALTER TABLE "OrderSheet" ADD COLUMN "freightWeightG" INTEGER;
ALTER TABLE "OrderSheet" ADD COLUMN "freightAt" DATETIME;
ALTER TABLE "OrderSheet" ADD COLUMN "freightNote" TEXT;

-- The Google Sheet gets Delhivery freight columns: format it again on the next push.
UPDATE "GoogleSheetConfig" SET "formatted" = false;
