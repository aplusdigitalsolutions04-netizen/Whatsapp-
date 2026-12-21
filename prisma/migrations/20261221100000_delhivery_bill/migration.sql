-- AlterTable
ALTER TABLE "OrderSheet" ADD COLUMN "billedForward" REAL;
ALTER TABLE "OrderSheet" ADD COLUMN "billedRto" REAL;
ALTER TABLE "OrderSheet" ADD COLUMN "billedAt" DATETIME;
ALTER TABLE "OrderSheet" ADD COLUMN "billedCheckedAt" DATETIME;
ALTER TABLE "OrderSheet" ADD COLUMN "billedSource" TEXT;
