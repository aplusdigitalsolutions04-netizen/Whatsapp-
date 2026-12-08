import { useEffect, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Form, useActionData, useLoaderData, useNavigation } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import { AI_PROVIDERS, providerInfo } from "../lib/ai-models";
import { clearAiKey, getAiPublicState, saveAiConfig, testAiKey } from "../lib/ai.server";
import { getSettings, saveSettings } from "../lib/settings.server";
import { EDITABLE_TEMPLATES } from "../lib/templates";
import { Badge, Card, Page } from "../components/ui";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const appUrl = (process.env.SHOPIFY_APP_URL ?? "").replace(/\/+$/, "");
  return { settings: await getSettings(session.shop), shop: session.shop, ai: await getAiPublicState(session.shop), widgetScript: `<script src="${appUrl || "https://YOUR-APP-DOMAIN"}/jazz.js" defer></script>` };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "settings");
  if (intent === "ai_save") {
    try {
      await saveAiConfig(session.shop, form);
      return { ok: true, message: "AI settings saved." };
    } catch (e) {
      return { ok: false, message: (e as Error).message };
    }
  }
  if (intent === "ai_clear") {
    await clearAiKey(session.shop);
    return { ok: true, message: "API key removed. The bot keeps working without AI." };
  }
  if (intent === "ai_test") {
    const r = await testAiKey(session.shop);
    return r.ok ? { ok: true, message: "API key works." } : { ok: false, message: `Test failed: ${r.error}` };
  }
  await saveSettings(session.shop, form);
  return { ok: true, message: "Settings saved" };
};

export default function Settings() {
  const { settings, shop, ai, widgetScript } = useLoaderData<typeof loader>();
  const saved = useActionData<typeof action>();
  const saving = useNavigation().state === "submitting";
  const [provider, setProvider] = useState(ai.provider); // the chosen AI; its model default, key link and address field follow it
  const pinfo = providerInfo(provider);
  const shopify = useAppBridge();

  useEffect(() => {
    if (saved?.message) shopify.toast.show(saved.message, { isError: !saved.ok });
  }, [saved, shopify]);

  return (
    <Page title="Settings">
      <Form method="post">
        <Card title="Bot">
          <p><label><input type="checkbox" name="enabled" defaultChecked={settings.enabled} /> Enable automated replies</label></p>
          <p>
            <label>Max order verification attempts{" "}
              <input type="number" name="maxVerifyAttempts" min={1} max={10} defaultValue={settings.maxVerifyAttempts} />
            </label>{" "}
            <small>After this many failures the chat is handed to a human.</small>
          </p>
          <p>
            <label><input type="checkbox" name="orderMessages" defaultChecked={settings.orderMessages} /> Send order messages automatically</label>{" "}
            <small>JAZZ messages the customer when an order is confirmed, when it is dispatched (tracking ID and link), when it is delivered and when it is cancelled.</small>
          </p>
          <p>
            <label><input type="checkbox" name="onlyOrderNumbers" defaultChecked={settings.onlyOrderNumbers} /> Reply only to numbers that have placed an order</label>{" "}
            <small>Every other number gets no reply and their message is <b>not marked as seen</b> (you still see the chat in Live Inbox). Anyone can still wake JAZZ by starting the message with <b>jazz</b>, <b>hey jazz</b>, <b>hi jazz</b> or <b>hello jazz</b>. Turn this off if you also want the bot to answer new people who ask about products.</small>
          </p>
          <label className="o-field">
            <span>Message for numbers without an order (English). Leave empty to send nothing.</span>
            <textarea name="nonOrderReply" rows={3} maxLength={600} defaultValue={settings.nonOrderReply} placeholder="Hi! This number is only for our order customers. For anything else please visit our website." style={{ width: "100%" }} />
          </label>
          <p>
            <label><input type="checkbox" name="orderConfirmFlow" defaultChecked={settings.orderConfirmFlow} /> Ask the customer to confirm the order and address</label>{" "}
            <small>After the &ldquo;order confirmed&rdquo; message JAZZ asks &ldquo;Do you want this order?&rdquo;, then shows the number and address to confirm. If the customer says no, the chat goes to your team.</small>
          </p>
          <p><label><input type="checkbox" name="recommendationsEnabled" defaultChecked={settings.recommendationsEnabled} /> Send product recommendations</label></p>
          <p>
            <label>Max recommendations per reply{" "}
              <input type="number" name="maxRecommendations" min={1} max={5} defaultValue={settings.maxRecommendations} />
            </label>
          </p>
          <p>
            <label>Recommend products that share the same{" "}
              <select name="recommendationRule" defaultValue={settings.recommendationRule}>
                <option value="productType">product type</option>
                <option value="tag">first tag</option>
              </select>
            </label>
          </p>
        </Card>

        <Card title="JAZZ icon on the website">
          <p>
            <label><input type="checkbox" name="webWidget" defaultChecked={settings.webWidget} /> Show the JAZZ chat icon on the website</label>
          </p>
          <p className="o-muted">
            A round JAZZ button appears at the top right of the website. A visitor can open it to read what JAZZ does, tap <b>Chat on WhatsApp</b>, or
            chat with JAZZ right on the page. Those chats show up in Live Inbox under <b>Website</b>. Off = the icon is hidden for visitors.
          </p>
          <label className="o-field">
            <span>WhatsApp number for the button (with country code, e.g. +91 92118 90093). Empty = the support number.</span>
            <input name="widgetWhatsapp" defaultValue={settings.widgetWhatsapp ? `+${settings.widgetWhatsapp}` : ""} placeholder="+91 92118 90093" inputMode="tel" />
          </label>
          <p className="o-muted" style={{ marginTop: 14 }}>
            <b>Show it on your store website (wery.in):</b> in Shopify go to Online Store → Themes → ⋯ → Edit code → <b>theme.liquid</b> and paste this
            line just above <code>&lt;/body&gt;</code>. Save. The icon then follows the switch above. It sits at the bottom right, so it does not cover the cart or wishlist. If
            something else is in that corner, add <code>data-bottom=&quot;90&quot;</code> to the script (pixels from the bottom), or <code>data-position=&quot;top&quot;</code> to put it at the top right.
          </p>
          <input readOnly value={widgetScript} aria-label="Script line for theme.liquid" onFocus={(e) => e.currentTarget.select()} style={{ fontFamily: "monospace", fontSize: 12.5 }} />
        </Card>

        <Card title="Personal numbers (bot stays silent)">
          <p className="o-muted">
            JAZZ never replies to numbers saved in your phone&apos;s contacts (family, friends, suppliers). A saved number can still
            talk to JAZZ by starting the message with <b>!</b>, <b>#</b> or <b>$</b>, for example <b>#W1219</b>. Add any other personal numbers here, one per line.
          </p>
          <label className="o-field">
            <span>Extra personal numbers</span>
            <textarea name="savedNumbers" rows={3} defaultValue={settings.savedNumbers.join("\n")} placeholder={"+919876543210\n+919812345678"} />
          </label>
        </Card>

        <Card title="Customer-facing messages (English)">
          <p className="o-muted">Hindi replies use built-in translations. Edit questions and answers on the Quick replies page.</p>
          {EDITABLE_TEMPLATES.map((k) => (
            <label key={k} className="o-field">
              <span>{k}</span>
              <textarea name={`tpl_${k}`} rows={2} maxLength={1000} defaultValue={settings.templates[k]} />
            </label>
          ))}
        </Card>

        <Card title="Store">
          <p className="o-p">Shopify store: <strong>{shop}</strong>. Connection tests and WhatsApp credentials are on the Integrations page.</p>
          <button type="submit" disabled={saving}>{saving ? "Saving…" : "Save settings"}</button>
        </Card>
      </Form>
      <Card title="AI replies (optional)">
        <p className="o-p">
          The bot works fully without this. If you add an API key, questions that no quick reply or order flow can answer
          are sent to the AI, which may only use your Quick replies as facts. If the AI is off, fails or is unsure, the bot
          falls back to its normal reply or hands over to a human.
        </p>
        {ai.keySet || ai.envKey ? (
          <p className="o-p"><Badge tone="success">Key saved {ai.keyHint ?? "(from environment)"}</Badge></p>
        ) : (
          <p className="o-p"><Badge>No key: AI is off</Badge></p>
        )}
        <Form method="post">
          <input type="hidden" name="intent" value="ai_save" />
          <label className="o-field">
            <span>AI provider (any AI works: pick yours, or &quot;Other&quot; for one that is not in the list)</span>
            <select name="aiProvider" value={provider} onChange={(e) => setProvider(e.target.value)}>
              {AI_PROVIDERS.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
            </select>
          </label>
          {pinfo.custom && (
            <label className="o-field">
              <span>Address of the AI (https, up to /v1), for example https://api.together.xyz/v1</span>
              <input key={provider} name="aiBaseUrl" defaultValue={provider === ai.provider ? ai.baseUrl : ""} maxLength={200} autoComplete="off" spellCheck={false} placeholder="https://api.example.com/v1" style={{ width: "100%" }} />
            </label>
          )}
          <label className="o-field">
            <span>Model {pinfo.custom ? "(required: the model name the AI company gives)" : `(leave empty for the default: ${pinfo.defaultModel})`}</span>
            <input key={provider} name="aiModel" defaultValue={provider === ai.provider ? ai.model : ""} maxLength={80} autoComplete="off" placeholder={pinfo.defaultModel} />
          </label>
          <label className="o-field">
            <span>API key {ai.keySet && provider === ai.provider ? "(leave empty to keep the saved key)" : ""}</span>
            <input name="aiKey" type="password" autoComplete="new-password" spellCheck={false} placeholder={(provider === ai.provider && ai.keyHint) || pinfo.keyHint} style={{ width: "100%" }} />
            <small className="o-muted">
              {pinfo.keyLink ? <>Get a key at <b>{pinfo.keyLink}</b>. </> : null}
              A key works only with the provider it was made for, so after changing the provider paste that provider&apos;s key. Or set <code>{pinfo.envKey}</code> on the server instead.
            </small>
          </label>
          <p><label><input type="checkbox" name="aiEnabled" defaultChecked={ai.enabled} /> Use AI for questions the bot can&apos;t answer</label></p>
          <p className="o-p"><small>With AI on, JAZZ also answers in the customer&apos;s own language (Spanish, French, Tamil, Bengali, Urdu, Arabic and more). Hindi, Hinglish and English work without AI.</small></p>
          <div className="o-row">
            <button type="submit" disabled={saving}>Save AI settings</button>
          </div>
        </Form>
        <div className="o-row" style={{ marginTop: 10 }}>
          <Form method="post"><input type="hidden" name="intent" value="ai_test" /><button className="ghost" disabled={!ai.keySet && !ai.envKey}>Test key</button></Form>
          <Form
            method="post"
            onSubmit={(e) => {
              if (!window.confirm("Remove the saved API key and turn AI off?")) e.preventDefault();
            }}
          >
            <input type="hidden" name="intent" value="ai_clear" />
            <button className="danger" disabled={!ai.keySet}>Remove key</button>
          </Form>
        </div>
        <p className="o-muted">The key is encrypted on the server and never shown again. Customer questions sent to the AI leave your server for that provider.</p>
      </Card>
    </Page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
