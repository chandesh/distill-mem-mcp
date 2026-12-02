/**
 * Server-side access to an OpenAI-compatible endpoint. The server owns the LLM
 * connection so clients only ever talk to distill-mem.
 */
import { type Config, getConfig } from '../config.js';
import { createLogger } from '../log.js';

let discovered: { url: string; model: string } | undefined;

export function llmEnabled(config: Config = getConfig()): boolean {
  if (!config.DISTILL_MEM_LLM_URL) return false;
  return !/^(false|0|no|off)$/i.test(config.DISTILL_MEM_LLM_ENABLED ?? '');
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
  if (discovered?.url === base) return discovered.model;
  const response = await fetch(`${base}/models`, {
    headers: headers(config),
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`llm models ${response.status}`);
  const body = (await response.json()) as { data?: Array<{ id?: string }> };
  const model = body.data?.find((entry) => entry.id)?.id;
  if (!model) throw new Error('llm endpoint reported no models');
  discovered = { url: base, model };
  return model;
}

export async function generateText(prompt: string, config: Config = getConfig()): Promise<string> {
  if (!config.DISTILL_MEM_LLM_URL) throw new Error('llm endpoint not configured');
  const base = baseUrl(config);
  const model = await resolveModel(config, base);
  const started = Date.now();
  const log = createLogger(config);
  log('info', `llm request model=${model} chars=${prompt.length}`);
  const response = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: headers(config),
    body: JSON.stringify({
      model,
      temperature: 0,
      stream: false,
      messages: [{ role: 'user', content: prompt }],
    }),
    signal: AbortSignal.timeout(config.DISTILL_MEM_LLM_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`llm chat ${response.status}`);
  const body = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const text = body.choices?.[0]?.message?.content;
  if (typeof text !== 'string') throw new Error('llm response had no content');
  log('info', `llm response chars=${text.length} ms=${Date.now() - started}`);
  return text;
}
