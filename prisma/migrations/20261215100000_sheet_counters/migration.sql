-- The Google Sheet counters now include Fulfilled (sent, not yet delivered): format the sheet again on the next push.
UPDATE "GoogleSheetConfig" SET "formatted" = false;
