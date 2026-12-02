import { afterEach, describe, expect, it } from 'vitest';
import { apiHeaders } from '../opencode-plugin/distill-capture.ts';

describe('plugin auth headers', () => {
  const previous = process.env.DISTILL_API_KEY;

  afterEach(() => {
    if (previous === undefined) delete process.env.DISTILL_API_KEY;
    else process.env.DISTILL_API_KEY = previous;
  });

  it('adds the configured key to a request', () => {
    process.env.DISTILL_API_KEY = 'secret';
    expect(apiHeaders({ 'content-type': 'application/json' })).toEqual({
      'content-type': 'application/json',
      'x-api-key': 'secret',
    });
  });

  it('sends no key when none is configured', () => {
    delete process.env.DISTILL_API_KEY;
    expect(apiHeaders()).toEqual({});
  });
});
