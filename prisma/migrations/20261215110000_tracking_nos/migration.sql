-- AlterTable
ALTER TABLE "OrderSheet" ADD COLUMN "trackingNos" TEXT;
UPDATE "OrderSheet" SET "trackingNos" = "trackingNo" WHERE "trackingNo" IS NOT NULL;
