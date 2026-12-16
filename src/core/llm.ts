/**
 * Server-side access to an OpenAI-compatible endpoint. The server owns the LLM
 * connection so clients only ever talk to distill-mem.
 */
import { type Config, getConfig } from '../config.js';
import { createLogger } from '../log.js';

const MODEL_CACHE_MS = 5 * 60_000;

let discovered: { url: string; model: string; at: number } | undefined;

/** The endpoint could not be reached at all, as opposed to returning a bad response. */
export class LlmUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LlmUnavailableError';
  }
}

export function resetLlmCache(): void {
  discovered = undefined;
}

export function llmEnabled(config: Config = getConfig()): boolean {
  if (!config.DISTILL_MEM_LLM_URL) return false;
  const flag = (config.DISTILL_MEM_LLM_ENABLED ?? '').trim().toLowerCase();
  if (!flag) return true;
  // Unknown values are treated as off; the launcher refuses them, so never assume a model exists.
  return /^(true|1|yes|on)$/.test(flag);
}

function baseUrl(config: Config): string {
  return (config.DISTILL_MEM_LLM_URL ?? '').replace(/\/+$/, '');
}

function headers(config: Config): Record<string, string> {
  return {
    'content-type': 'application/json',
    ...(config.DISTILL_MEM_LLM_API_KEY
      ? { authorization: `Bearer ${config.DISTILL_MEM_LLM_API_KEY}` }
      : {}),
  };
}

async function resolveModel(config: Config, base: string): Promise<string> {
  if (config.DISTILL_MEM_LLM_MODEL) return config.DISTILL_MEM_LLM_MODEL;
  if (discovered?.url === base && Date.now() - discovered.at < MODEL_CACHE_MS) {
    return discovered.model;
  }
  let response: Response;
  try {
    response = await fetch(`${base}/models`, {
      headers: headers(config),
      signal: AbortSignal.timeout(5000),
    });
  } catch (err) {
    throw new LlmUnavailableError(`llm endpoint unavailable: ${String(err)}`);
  }
  if (!response.ok) throw new Error(`llm models ${response.status}`);
  const body = (await response.json()) as { data?: Array<{ id?: string }> };
  const model = body.data?.find((entry) => entry.id)?.id;
  if (!model) throw new Error('llm endpoint reported no models');
  discovered = { url: base, model, at: Date.now() };
  return model;
}

export async function generateText(prompt: string, config: Config = getConfig()): Promise<string> {
  if (!config.DISTILL_MEM_LLM_URL) throw new Error('llm endpoint not configured');
  const base = baseUrl(config);
  const model = await resolveModel(config, base);
  const started = Date.now();
  const log = createLogger(config);
  log('info', `llm request model=${model} chars=${prompt.length}`);
  let response: Response;
  try {
    response = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: headers(config),
      body: JSON.stringify({
        model,
        temperature: 0,
        stream: false,
        messages: [{ role: 'user', content: prompt }],
        // Gemma 4 templates think by default; the trace fills reasoning_content and never
        // answers, so the drain times out. Ignored by servers without the kwarg.
        chat_template_kwargs: { enable_thinking: false },
      }),
      signal: AbortSignal.timeout(config.DISTILL_MEM_LLM_TIMEOUT_MS),
    });
  } catch (err) {
    // A timeout is a slow endpoint, not an unreachable one; keep it a 502.
    if ((err as { name?: string })?.name === 'TimeoutError') throw err;
    throw new LlmUnavailableError(`llm endpoint unavailable: ${String(err)}`);
  }
  if (!response.ok) throw new Error(`llm chat ${response.status}`);
  const body = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const text = body.choices?.[0]?.message?.content;
  if (typeof text !== 'string') throw new Error('llm response had no content');
  log('info', `llm response chars=${text.length} ms=${Date.now() - started}`);
  return text;
}
