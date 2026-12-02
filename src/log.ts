/** Level-filtered logging to stderr, which Docker captures in `make logs`. */
import type { Config } from './config.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export type Logger = (level: LogLevel, message: string) => void;

export function createLogger(config: Config): Logger {
  const min = RANK[config.DISTILL_LOG_LEVEL];
  return (level, message) => {
    if (RANK[level] < min) return;
    process.stderr.write(
      `[distill] ${new Date().toISOString()} ${level.toUpperCase()} ${message}\n`,
    );
  };
}
