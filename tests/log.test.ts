import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/log.js';

describe('logger', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('filters messages below the configured level', () => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const log = createLogger(loadConfig({ DISTILL_LOG_LEVEL: 'info' } as never));
    log('debug', 'hidden');
    log('info', 'shown');
    const out = write.mock.calls.map((call) => String(call[0])).join('');
    expect(out).not.toContain('hidden');
    expect(out).toContain('INFO shown');
  });
});
