import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config({ quiet: true });

const envSchema = z.object({
  DISTILL_TRANSPORT: z.enum(['http', 'stdio']).default('http'),
  DISTILL_HOST: z.string().default('localhost'),
  DISTILL_PORT: z.coerce.number().int().min(1).max(65535).default(8181),
  DISTILL_DB_PATH: z.string().min(1).default('/data/distill.db'),
  DISTILL_API_KEY: z.string().optional(),
  DISTILL_DEFAULT_BUDGET: z.coerce.number().int().min(100).max(100000).default(1200),
  DISTILL_INGEST_OUTPUT_CAP: z.coerce.number().int().min(256).max(100000).default(2000),
  DISTILL_EVENT_RETENTION: z.coerce.number().int().min(100).max(1000000).default(5000),
  DISTILL_LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  /** Any OpenAI-compatible base URL, e.g. http://host.docker.internal:3838/v1. Unset disables observation. */
  DISTILL_MEM_LLM_URL: z.string().trim().optional(),
  /** Optional off-switch; false/0/no/off disables observation even when a URL is set. */
  DISTILL_MEM_LLM_ENABLED: z.string().trim().optional(),
  /** Model id; when unset the first model from GET /models is used. */
  DISTILL_MEM_LLM_MODEL: z.string().trim().optional(),
  DISTILL_MEM_LLM_API_KEY: z.string().trim().optional(),
  DISTILL_MEM_LLM_TIMEOUT_MS: z.coerce.number().int().min(1000).max(600000).default(120000),
});

export type Config = z.infer<typeof envSchema>;

let cached: Config | undefined;

export function loadConfig(overrides?: Partial<Record<keyof Config, string | number>>): Config {
  const merged = { ...process.env, ...overrides } as Record<string, unknown>;
  const parsed = envSchema.safeParse(merged);
  if (!parsed.success) {
    throw new Error(`Invalid configuration: ${parsed.error.message}`);
  }
  cached = parsed.data;
  return cached;
}

export function getConfig(): Config {
  if (!cached) {
    cached = loadConfig();
  }
  return cached;
}

export function resetConfig(): void {
  cached = undefined;
}
