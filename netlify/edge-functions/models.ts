import type { Config } from "@netlify/edge-functions";
import { authenticate, deny } from "../lib/auth.ts";
import { allowedModel } from "../lib/models-policy.ts";
import { env, flag } from "../lib/env.ts";

type ProviderName = "anthropic" | "openai" | "gemini" | "meta" | "openrouter";

type Rates = { input: number; output: number; cached_read?: number; cached_write?: number };
/** USD per million tokens. */
export type RelayCost = Rates & { long_context?: Rates & { above_tokens: number } };

export type RelayModel = {
  id: string;
  provider: ProviderName;
  name: string;
  context: number;
  output: number;
  reasoning: boolean;
  toolcall: boolean;
  /** Accepts images. */
  attachment: boolean;
  pdf: boolean;
  cost?: RelayCost;
};

type GatewayProviders = Record<string, { models: Record<string, { pricing?: RelayCost }> } | undefined>;

type CatalogModel = {
  id: string;
  name: string;
  context_length: number;
  top_provider?: { max_completion_tokens?: number | null };
  architecture?: { input_modalities?: string[] };
  supported_parameters?: string[];
};

const GATEWAY_CONTEXT_CAP = 200_000;
// Clients reserve the output limit out of the context window, so do not advertise 900k outputs.
const OPENROUTER_OUTPUT_CAP = 32_000;

/**
 * Netlify's public list of every model the gateway serves, with prices. Two of its providers are
 * left out: xai, because the same Grok models are listed under OpenRouter as x-ai/*, and typesafe,
 * which has no chat API.
 */
const GATEWAY_MODELS_URL = "https://api.netlify.com/api/v1/ai-gateway/providers/detailed";
/** OpenRouter's public catalog: limits, input types and tool support, which Netlify's list lacks. */
const OPENROUTER_CATALOG_URL = "https://openrouter.ai/api/v1/models";

const NOT_CHAT = /image|tts|whisper|embedding|realtime|audio|dall-e|moderation|transcribe|search|computer-use|nano-banana/i;

const DIRECT: Record<Exclude<ProviderName, "openrouter">, { output: number; pdf: boolean; reasoning: (id: string) => boolean }> = {
  anthropic: { output: 64_000, pdf: true, reasoning: () => true },
  openai: { output: 32_768, pdf: false, reasoning: (id) => /^(o\d|gpt-5|gpt-6|chat-latest)/.test(id) },
  gemini: { output: 65_536, pdf: true, reasoning: () => true },
  meta: { output: 32_000, pdf: false, reasoning: () => true },
};

const PROVIDERS = [...(Object.keys(DIRECT) as Array<keyof typeof DIRECT>), "openrouter" as const];

const prettyClaude = (id: string) =>
  id.replace(/^claude-/, "Claude ").replace(/-(\d)-(\d)(-\d{8})?$/, " $1.$2$3").replace(/-(\d)$/, " $1")
    .replace(/(fable|opus|sonnet|haiku)/, (m) => m[0].toUpperCase() + m.slice(1));

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`${url} returned ${res.status}`);
  return (await res.json()) as T;
}

function directModels(gateway: GatewayProviders, provider: keyof typeof DIRECT): RelayModel[] {
  const models = gateway[provider]?.models ?? {};
  const override = provider === "anthropic" ? env("RELAY_ANTHROPIC_MODELS") : undefined;
  const ids = override
    ? override.split(",").map((s) => s.trim()).filter(Boolean)
    : Object.keys(models).filter((id) => !/-(\d{8}|\d{4}-\d{2}-\d{2})$/.test(id)); // hide dated aliases
  return ids.filter((id) => !NOT_CHAT.test(id)).map((id) => ({
    id, provider, name: provider === "anthropic" ? prettyClaude(id) : id,
    context: GATEWAY_CONTEXT_CAP, output: DIRECT[provider].output, reasoning: DIRECT[provider].reasoning(id),
    toolcall: true, attachment: true, pdf: DIRECT[provider].pdf, cost: models[id]?.pricing,
  }));
}

/** Set RELAY_OPENROUTER=false to leave these out of /models (they stay callable). */
function openrouterModels(gateway: GatewayProviders): RelayModel[] {
  if (!flag("RELAY_OPENROUTER", true)) return [];
  return Object.entries(gateway.openrouter?.models ?? {}).map(([id, { pricing }]) => {
    const info = catalog.get(id);
    return {
      id, provider: "openrouter" as const, name: info?.name ?? id,
      context: Math.min(info?.context_length ?? GATEWAY_CONTEXT_CAP, GATEWAY_CONTEXT_CAP),
      output: Math.min(info?.top_provider?.max_completion_tokens ?? 16_384, OPENROUTER_OUTPUT_CAP),
      reasoning: info?.supported_parameters?.includes("reasoning") ?? false,
      toolcall: info?.supported_parameters?.includes("tools") ?? true,
      attachment: info?.architecture?.input_modalities?.includes("image") ?? false,
      pdf: info?.architecture?.input_modalities?.includes("file") ?? false,
      cost: pricing,
    };
  });
}

let cache: { at: number; ttl: number; models: RelayModel[] } | undefined;
const TTL_MS = 60 * 60 * 1000;
const RETRY_MS = 60 * 1000; // when a source failed or was incomplete, try again soon
let catalog = new Map<string, CatalogModel>(); // last good copy, reused while OpenRouter is unreachable

async function refresh(): Promise<void> {
  const [gateway, fresh] = await Promise.all([
    getJson<{ providers: GatewayProviders }>(GATEWAY_MODELS_URL),
    getJson<{ data: CatalogModel[] }>(OPENROUTER_CATALOG_URL)
      .then((json) => new Map(json.data.map((m) => [m.id, m])))
      .catch((err) => {
        console.warn("OpenRouter catalog unavailable", err);
        return undefined;
      }),
  ]);
  if (fresh) catalog = fresh;

  let complete = fresh !== undefined;
  const models = PROVIDERS.flatMap((provider) => {
    if (Object.keys(gateway.providers[provider]?.models ?? {}).length) {
      return provider === "openrouter" ? openrouterModels(gateway.providers) : directModels(gateway.providers, provider);
    }
    console.warn(`model list has no ${provider} models, keeping the previous ones`);
    complete = false;
    return cache?.models.filter((m) => m.provider === provider) ?? [];
  });
  cache = { at: Date.now(), ttl: complete ? TTL_MS : RETRY_MS, models };
}

export default async (req: Request) => {
  const auth = await authenticate(req);
  if (!auth.ok) return deny(auth);

  if (!cache || Date.now() - cache.at > cache.ttl) {
    try {
      await refresh();
    } catch (err) {
      console.error("model list refresh failed", err);
      // Keep serving the last good list, and wait a minute before the next attempt.
      if (cache) cache = { ...cache, at: Date.now(), ttl: RETRY_MS };
    }
  }
  if (!cache) {
    return Response.json(
      { error: { type: "model_list_unavailable", message: "Could not fetch Netlify's AI Gateway model list." } },
      { status: 502, headers: { "cache-control": "no-store" } },
    );
  }
  const data = cache.models.filter((m) => allowedModel(m.id));
  return Response.json(
    { object: "list", data, note: "Ids and prices come from Netlify's AI Gateway model list. Limits and tool support for OpenRouter models come from OpenRouter's catalog." },
    { headers: { "cache-control": "no-store" } },
  );
};

export const config: Config = { path: "/models" };
