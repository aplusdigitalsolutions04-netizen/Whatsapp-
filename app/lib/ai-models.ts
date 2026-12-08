// The AI providers the bot can use. Pure (no network, no database): the settings screen and the server both read this table.
//
// kind "openai"    = the OpenAI-style chat API (POST <base>/chat/completions, Bearer key). Most AI companies offer it, so Groq, DeepSeek, Mistral,
//                    OpenRouter, xAI and any "Other" AI the owner types in all use it with their own address.
// kind "anthropic" = Claude's own API.
// kind "gemini"    = Google Gemini's own API (generateContent).

export type AiKind = "openai" | "anthropic" | "gemini";

export type AiProviderInfo = {
  id: string;
  label: string;
  kind: AiKind;
  /** Where the API lives (no trailing slash). Empty for "custom": the owner types it. */
  baseUrl: string;
  /** Used when the owner leaves the model empty. Names change over time, so the owner can always type another. */
  defaultModel: string;
  /** Environment variable that can hold the key instead of the settings screen. */
  envKey: string;
  /** Where the owner creates a key. */
  keyLink: string;
  /** Shape of the key, shown as the placeholder. */
  keyHint: string;
  custom?: boolean;
};

export const AI_PROVIDERS: AiProviderInfo[] = [
  { id: "openai", label: "OpenAI (ChatGPT)", kind: "openai", baseUrl: "https://api.openai.com/v1", defaultModel: "gpt-4o-mini", envKey: "OPENAI_API_KEY", keyLink: "platform.openai.com/api-keys", keyHint: "sk-..." },
  { id: "anthropic", label: "Anthropic (Claude)", kind: "anthropic", baseUrl: "https://api.anthropic.com", defaultModel: "claude-haiku-5-5", envKey: "ANTHROPIC_API_KEY", keyLink: "console.anthropic.com/settings/keys", keyHint: "sk-ant-..." },
  { id: "gemini", label: "Google Gemini", kind: "gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta", defaultModel: "gemini-flash-latest", envKey: "GEMINI_API_KEY", keyLink: "aistudio.google.com/apikey", keyHint: "AIza..." },
  { id: "groq", label: "Groq", kind: "openai", baseUrl: "https://api.groq.com/openai/v1", defaultModel: "llama-3.3-70b-versatile", envKey: "GROQ_API_KEY", keyLink: "console.groq.com/keys", keyHint: "gsk_..." },
  { id: "deepseek", label: "DeepSeek", kind: "openai", baseUrl: "https://api.deepseek.com/v1", defaultModel: "deepseek-chat", envKey: "DEEPSEEK_API_KEY", keyLink: "platform.deepseek.com/api_keys", keyHint: "sk-..." },
  { id: "mistral", label: "Mistral", kind: "openai", baseUrl: "https://api.mistral.ai/v1", defaultModel: "mistral-small-latest", envKey: "MISTRAL_API_KEY", keyLink: "console.mistral.ai/api-keys", keyHint: "your Mistral key" },
  { id: "openrouter", label: "OpenRouter (many models)", kind: "openai", baseUrl: "https://openrouter.ai/api/v1", defaultModel: "openai/gpt-4o-mini", envKey: "OPENROUTER_API_KEY", keyLink: "openrouter.ai/keys", keyHint: "sk-or-..." },
  { id: "xai", label: "xAI (Grok)", kind: "openai", baseUrl: "https://api.x.ai/v1", defaultModel: "grok-3-mini", envKey: "XAI_API_KEY", keyLink: "console.x.ai", keyHint: "xai-..." },
  { id: "custom", label: "Other (any AI with an OpenAI-style API)", kind: "openai", baseUrl: "", defaultModel: "", envKey: "AI_API_KEY", keyLink: "", keyHint: "your key", custom: true },
];

/** Provider id as stored in the database. */
export type AiProvider = string;

export const providerInfo = (id: string | null | undefined): AiProviderInfo => AI_PROVIDERS.find((p) => p.id === id) ?? AI_PROVIDERS[0];

/** Default model of the old two providers, kept for code that still reads it. */
export const DEFAULT_MODEL: Record<string, string> = Object.fromEntries(AI_PROVIDERS.map((p) => [p.id, p.defaultModel]));

/**
 * Is this a safe address for the "Other" provider? The server sends the API key to it, so it must be a public https address: not localhost,
 * not an address inside a network (10.x, 192.168.x, 172.16-31.x, 127.x, 169.254.x ...), not an IPv6 literal, no user name / password in it.
 * Returns the problem in plain words, or null when it is fine.
 */
export function aiBaseUrlProblem(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return "That is not a web address. Example: https://api.example.com/v1";
  }
  if (u.protocol !== "https:") return "The address must start with https://";
  if (u.username || u.password) return "Do not put a user name or password in the address; use the API key box.";
  if (u.search || u.hash) return "Leave out everything after the path (no ? or #). Example: https://api.example.com/v1";
  const host = u.hostname.toLowerCase();
  if (host.startsWith("[")) return "Use the AI company's website name, not an IPv6 address.";
  if (host === "localhost" || !host.includes(".") || /\.(local|localdomain|internal|lan|home|corp|intranet)$/.test(host)) return "That address points inside a private network. Use the AI company's public address.";
  const ip = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ip) {
    const [a, b] = [Number(ip[1]), Number(ip[2])];
    if (a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224) {
      return "That address points inside a private network. Use the AI company's public address.";
    }
  }
  return null;
}
