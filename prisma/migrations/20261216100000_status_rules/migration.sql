-- Status rules changed: RTO is only set after Delhivery's tracking confirms it (a Shopify tag or return status no longer makes an order RTO),
-- and a parcel sent with Delhivery is Delivered only when Delhivery says so. Read the whole order history once more so every order gets the new status.
UPDATE "OrderSyncState" SET "lastFullSyncAt" = NULL;
-- the Google Sheet counters changed in the meantime: format it again
UPDATE "GoogleSheetConfig" SET "formatted" = false;
