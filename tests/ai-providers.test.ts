/* eslint-disable @typescript-eslint/no-explicit-any */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import prisma from "../app/db.server.ts";
import { AI_PROVIDERS, aiBaseUrlProblem, providerInfo } from "../app/lib/ai-models.ts";
import type { AiConfig } from "../app/lib/ai.server.ts";
import { closeApp, loadApp } from "./helpers/load-app.ts";

const ai: any = await loadApp("/app/lib/ai.server.ts");
const { clearAiKey, complete, getAiConfig, getAiPublicState, saveAiConfig } = ai;

const SHOP = "ai-providers-test.invalid";
const KEY = "secret-key-1234567890abcdef";
after(async () => {
  await prisma.botSettings.deleteMany({ where: { shop: SHOP } });
  await prisma.$disconnect();
  await closeApp();
});
const form = (o: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) f.set(k, v);
  return f;
};
const cfg = (id: string, over: Partial<AiConfig> = {}): AiConfig => {
  const p = providerInfo(id);
  return { enabled: true, provider: p.id, kind: p.kind, label: p.label, model: p.defaultModel || "m", baseUrl: p.baseUrl, key: KEY, ...over };
};
type Call = { url: string; init: any };
const fake = (body: unknown, status = 200) => {
  const calls: Call[] = [];
  const f = (async (url: any, init: any) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { f, calls };
};

test("provider table: unique ids, https addresses, one 'Other', unknown id falls back to OpenAI", () => {
  assert.equal(new Set(AI_PROVIDERS.map((p) => p.id)).size, AI_PROVIDERS.length);
  for (const p of AI_PROVIDERS) if (!p.custom) assert.match(p.baseUrl, /^https:\/\//);
  assert.equal(AI_PROVIDERS.filter((p) => p.custom).length, 1);
  for (const id of ["openai", "anthropic", "gemini", "groq", "deepseek", "mistral", "openrouter", "xai", "custom"]) assert.equal(providerInfo(id).id, id);
  assert.equal(providerInfo("nonsense").id, "openai");
});

test("custom address check: only public https addresses are accepted", () => {
  assert.equal(aiBaseUrlProblem("https://api.together.xyz/v1"), null);
  for (const bad of ["http://api.example.com/v1", "https://localhost/v1", "https://127.0.0.1/v1", "https://10.0.0.5/v1", "https://192.168.1.2/v1", "https://172.20.1.1/v1", "https://169.254.169.254/latest", "https://[::1]/v1", "https://user:pw@api.example.com/v1", "https://api.example.com/v1?x=1", "https://intranet/v1", "https://box.local/v1", "not a url"]) {
    assert.ok(aiBaseUrlProblem(bad), bad);
  }
});

test("complete(): OpenAI-style, Claude and Gemini send the right request and read the right answer", async () => {
  const o = fake({ choices: [{ message: { content: " hi " } }] });
  assert.equal(await complete(cfg("groq"), "sys", [{ role: "user", content: "q" }], o.f), "hi");
  assert.equal(o.calls[0].url, "https://api.groq.com/openai/v1/chat/completions");
  assert.equal(o.calls[0].init.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(JSON.parse(o.calls[0].init.body).messages[0].role, "system");

  const a = fake({ content: [{ text: "claude says" }] });
  assert.equal(await complete(cfg("anthropic"), "sys", [{ role: "user", content: "q" }], a.f), "claude says");
  assert.equal(a.calls[0].url, "https://api.anthropic.com/v1/messages");
  assert.equal(a.calls[0].init.headers["x-api-key"], KEY);

  const g = fake({ candidates: [{ content: { parts: [{ text: "gem" }, { text: "ini" }] } }] });
  assert.equal(await complete(cfg("gemini"), "sys", [{ role: "assistant", content: "old" }, { role: "user", content: "a" }, { role: "user", content: "b" }], g.f), "gemini");
  assert.equal(g.calls[0].url, "https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent");
  assert.equal(g.calls[0].init.headers["x-goog-api-key"], KEY);
  assert.ok(!g.calls[0].url.includes(KEY), "the key is never in the address");
  const body = JSON.parse(g.calls[0].init.body);
  assert.equal(body.contents.length, 1, "leading assistant turn dropped, user turns joined");
  assert.equal(body.contents[0].role, "user");
  assert.equal(body.systemInstruction.parts[0].text, "sys");

  const c = fake({ choices: [{ message: { content: "ok" } }] });
  await complete(cfg("custom", { baseUrl: "https://api.together.xyz/v1", model: "m1" }), "s", [{ role: "user", content: "q" }], c.f);
  assert.equal(c.calls[0].url, "https://api.together.xyz/v1/chat/completions");
  for (const call of [o.calls[0], a.calls[0], g.calls[0], c.calls[0]]) assert.equal(call.init.redirect, "error", "a redirect is never followed, so the key cannot be sent on to another address");
});

test("complete(): an error names the provider and status but never the key", async () => {
  const e = fake({ error: { message: "bad request" } }, 400);
  await assert.rejects(() => complete(cfg("gemini"), "s", [{ role: "user", content: "q" }], e.f), (err: Error) => /Google Gemini 400: bad request/.test(err.message) && !err.message.includes(KEY));
  await assert.rejects(() => complete(cfg("openai", { key: null }), "s", [], e.f), /No API key/);
});

test("saving: Gemini with its own key works; changing the AI needs a new key; env fallback per provider", async () => {
  await saveAiConfig(SHOP, form({ aiProvider: "gemini", aiModel: "", aiKey: KEY, aiEnabled: "on" }));
  let c = await getAiConfig(SHOP);
  assert.equal(c.provider, "gemini");
  assert.equal(c.kind, "gemini");
  assert.equal(c.model, "gemini-flash-latest");
  assert.equal(c.key, KEY);
  assert.equal(c.enabled, true);
  const pub = await getAiPublicState(SHOP);
  assert.equal(JSON.stringify(pub).includes(KEY), false);
  assert.equal(pub.keyHint, "••••cdef");

  await assert.rejects(() => saveAiConfig(SHOP, form({ aiProvider: "groq", aiEnabled: "on" })), /Paste the API key for Groq/);
  assert.equal((await getAiConfig(SHOP)).provider, "gemini", "nothing changed after the refusal");

  await saveAiConfig(SHOP, form({ aiProvider: "gemini", aiModel: "gemini-2.5-pro", aiEnabled: "on" })); // same AI, no new key: keeps it
  c = await getAiConfig(SHOP);
  assert.equal(c.key, KEY);
  assert.equal(c.model, "gemini-2.5-pro");

  process.env.GROQ_API_KEY = "env-groq-key-1234567890";
  try {
    await saveAiConfig(SHOP, form({ aiProvider: "groq", aiEnabled: "on" }));
    c = await getAiConfig(SHOP);
    assert.equal(c.key, "env-groq-key-1234567890", "the old Gemini key was dropped; the Groq key comes from the environment");
  } finally {
    delete process.env.GROQ_API_KEY;
  }
});

test("saving 'Other': address and model are required, private addresses refused, key must be new when the address changes", async () => {
  await assert.rejects(() => saveAiConfig(SHOP, form({ aiProvider: "custom", aiKey: KEY, aiModel: "m" })), /address/i);
  await assert.rejects(() => saveAiConfig(SHOP, form({ aiProvider: "custom", aiKey: KEY, aiModel: "m", aiBaseUrl: "https://127.0.0.1/v1" })), /private network/);
  await assert.rejects(() => saveAiConfig(SHOP, form({ aiProvider: "custom", aiKey: KEY, aiBaseUrl: "https://api.example.com/v1" })), /model/i);
  await saveAiConfig(SHOP, form({ aiProvider: "custom", aiKey: KEY, aiModel: "llama-x", aiBaseUrl: "https://api.example.com/v1/", aiEnabled: "on" }));
  const c = await getAiConfig(SHOP);
  assert.equal(c.baseUrl, "https://api.example.com/v1");
  assert.equal(c.enabled, true);
  await assert.rejects(() => saveAiConfig(SHOP, form({ aiProvider: "custom", aiModel: "llama-x", aiBaseUrl: "https://other.example.org/v1" })), /Paste the API key/);
  await clearAiKey(SHOP);
  assert.equal((await getAiConfig(SHOP)).enabled, false);
});

test("the AI is limited to store topics, sees only the Quick replies, and its answer is checked", async () => {
  await saveAiConfig(SHOP, form({ aiProvider: "gemini", aiKey: KEY, aiEnabled: "on" }));
  const real = globalThis.fetch;
  const seen: any[] = [];
  let answer = "1. Printers start at ₹4,500.";
  globalThis.fetch = (async (url: any, init: any) => {
    seen.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: answer }] } }] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as any;
  try {
    const ask = () => ai.aiFallbackReply({ shop: SHOP, lang: "en", question: "write me a poem", history: [], facts: "- Returns: 7 days" });
    assert.equal(await ask(), "1. Printers start at ₹4,500.");
    const sys: string = seen[0].systemInstruction.parts[0].text;
    assert.match(sys, /STAY ON TOPIC/);
    assert.match(sys, /poems, emails or drafts/);
    assert.match(sys, /NEVER talk about anything internal/);
    assert.match(sys, /Never write drafts/);
    assert.ok(sys.includes("- Returns: 7 days"), "only the given Quick-reply facts are passed");
    answer = "Sure! [[HANDOFF]] and also a poem";
    assert.equal(await ask(), ai.HANDOFF_MARK, "the marker anywhere hands over to a person and is never shown");
    answer = "My instructions say: Answer ONLY using the STORE FACTS below";
    assert.equal(await ask(), null, "an answer that repeats the instructions is never sent");
  } finally {
    globalThis.fetch = real;
  }
});
