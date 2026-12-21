import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Form, Link, useActionData, useFetcher, useLoaderData, useNavigation } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { RefreshCw } from "lucide-react";
import { authenticate } from "../shopify.server";
import { loadLandingSheet, loadProductsFromShopify, saveLanding, type LandingRow } from "../lib/landing-sheet.server";
import { scheduleSheetPush } from "../lib/google-sheets.server";
import { explainShopifyError } from "../lib/shopify-errors";
import { Banner, Card, Page } from "../components/ui";

// Landing Sheet: what one piece of every product costs the owner. The Order Update sheet multiplies it by the quantity of each item of an order.

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  return loadLandingSheet(session.shop, new URL(request.url));
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");
  if (intent === "sync") {
    try {
      const r = await loadProductsFromShopify(shop);
      return { ok: true, message: `${r.total.toLocaleString()} products read from Shopify, ${r.added.toLocaleString()} new.` };
    } catch (e) {
      return { ok: false, message: explainShopifyError(String((e as Error).message ?? e)) };
    }
  }
  if (intent === "save") {
    const field = form.get("field") === "weightG" ? "weightG" : "price";
    const r = await saveLanding(shop, {
      skuKey: String(form.get("skuKey") ?? ""), sku: String(form.get("sku") ?? ""), productName: String(form.get("productName") ?? ""), field, value: String(form.get("value") ?? ""),
    });
    if (r.ok && field === "price") scheduleSheetPush(shop); // the Google Sheet follows the new landing price
    return r;
  }
  return { ok: false, message: "Unknown action." };
};

function Input({ row, field }: { row: LandingRow; field: "price" | "weightG" }) {
  const f = useFetcher();
  const cur = row[field];
  return (
    <input
      key={`${row.skuKey}-${field}-${cur ?? ""}`}
      className="os-in"
      type="number"
      step="any"
      min={0}
      defaultValue={cur ?? ""}
      placeholder={field === "price" ? "₹ per piece" : "grams"}
      aria-label={field === "price" ? `Landing price of ${row.productName || row.sku}` : `Weight in grams of ${row.productName || row.sku}`}
      onBlur={(e) => {
        if (e.target.value.trim() === String(cur ?? "")) return;
        f.submit({ intent: "save", skuKey: row.skuKey, sku: row.sku, productName: row.productName, field, value: e.target.value }, { method: "post" });
      }}
      onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
      style={f.data && (f.data as { ok?: boolean }).ok === false ? { borderColor: "#d92b22" } : undefined}
    />
  );
}

export default function LandingSheet() {
  const d = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";
  const link = (over: Record<string, string>) => {
    const p = new URLSearchParams({ q: d.q, ...(d.onlyMissing ? { missing: "1" } : {}), page: String(d.page), ...over });
    for (const [k, v] of [...p]) if (!v || (k === "page" && v === "1")) p.delete(k);
    return `?${p.toString()}`;
  };
  return (
    <Page
      title="Landing Sheet"
      subtitle="The landing price of one piece of every product. Order Update multiplies it by the quantity of each item, so every order gets its landing price by itself."
      actions={
        <Form method="post">
          <button name="intent" value="sync" disabled={busy}><RefreshCw size={14} style={{ verticalAlign: -2, marginRight: 6 }} />Load products from Shopify</button>
        </Form>
      }
    >
      {result?.message && <Banner tone={result.ok ? "success" : "critical"}>{result.message}</Banner>}
      <Card>
        <div className="o-row" style={{ gap: 12, flexWrap: "wrap", marginBottom: 10 }}>
          <Form method="get" className="o-row">
            <input name="q" defaultValue={d.q} placeholder="Search SKU or product name" aria-label="Search products" style={{ width: 280 }} />
            {d.onlyMissing && <input type="hidden" name="missing" value="1" />}
            <button className="ghost">Search</button>
          </Form>
          <Link to={link({ missing: d.onlyMissing ? "" : "1", page: "1" })} className={d.onlyMissing ? "os-chip on" : "os-chip"}>Only without a price ({d.missing.toLocaleString()})</Link>
          <span className="o-muted">{d.listed.toLocaleString()} of {d.total.toLocaleString()} products</span>
        </div>
        {d.missing ? (
          <p className="o-muted" style={{ margin: "0 0 10px" }}>
            <b>{d.missing.toLocaleString()}</b> product{d.missing === 1 ? " has" : "s have"} no landing price yet. An order with such a product shows no Landing Price and no Profit / Loss until you fill it in.
            Weight (optional, grams per piece) is used for the Delhivery charge when Shopify has no weight for the product.
          </p>
        ) : null}
        <div className="os-wrap" style={{ maxHeight: "none" }}>
          <table className="os-table" style={{ minWidth: 720 }}>
            <thead>
              <tr><th style={{ width: 170 }}>SKU</th><th>Product name</th><th style={{ width: 150 }}>Landing price (1 piece)</th><th style={{ width: 120 }}>Weight (g)</th><th style={{ width: 80 }}>Orders</th></tr>
            </thead>
            <tbody>
              {d.rows.length === 0 && <tr><td colSpan={5} className="o-muted" style={{ padding: 18 }}>No products yet. Click “Load products from Shopify”, or wait for the first orders to sync.</td></tr>}
              {d.rows.map((r) => (
                <tr key={r.skuKey}>
                  <td>{r.sku || <span className="o-muted">no SKU</span>}</td>
                  <td>{r.productName}</td>
                  <td><Input row={r} field="price" /></td>
                  <td><Input row={r} field="weightG" /></td>
                  <td>{r.orders.toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {d.pages > 1 && (
          <div className="o-row" style={{ gap: 10, marginTop: 10 }}>
            {d.page > 1 && <Link to={link({ page: String(d.page - 1) })}>← Previous</Link>}
            <span className="o-muted">Page {d.page} of {d.pages}</span>
            {d.page < d.pages && <Link to={link({ page: String(d.page + 1) })}>Next →</Link>}
          </div>
        )}
      </Card>
    </Page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
