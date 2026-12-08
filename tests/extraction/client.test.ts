import { describe, it, expect, vi } from 'vitest';

vi.mock('../../src/config.js', () => ({
  getConfig: () => ({ ANTHROPIC_API_KEY: 'test-key' }),
}));

const { constructed } = vi.hoisted(() => ({ constructed: [] as unknown[] }));
vi.mock('@anthropic-ai/sdk', () => ({
  default: class MockAnthropic {
    constructor(options: unknown) {
      constructed.push(options);
    }
  },
}));

import { getAnthropicClient } from '../../src/extraction/client.js';

describe('getAnthropicClient', () => {
  it('is created once and shared', () => {
    expect(getAnthropicClient()).toBe(getAnthropicClient());
    expect(constructed).toHaveLength(1);
  });

  // The SDK default is a 10-minute timeout, retried twice: one hung request could stall the
  // poll cycle for half an hour.
  it('bounds requests with an explicit timeout and retry count', () => {
    getAnthropicClient();
    expect(constructed[0]).toEqual({
      apiKey: 'test-key',
      timeout: expect.any(Number),
      maxRetries: expect.any(Number),
    });
    const { timeout } = constructed[0] as { timeout: number };
    expect(timeout).toBeLessThan(10 * 60 * 1000);
  });
});
