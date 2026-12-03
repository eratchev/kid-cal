import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../src/logger.js', () => ({
  getLogger: () => ({ info: () => {}, debug: () => {}, warn: () => {}, error: () => {} }),
}));

import { withRetry } from '../src/retry.js';

describe('withRetry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns result on first success', async () => {
    const fn = vi.fn().mockResolvedValue('result');
    const result = await withRetry(fn, 'test');

    expect(result).toBe('result');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('retries on failure then succeeds', async () => {
    const fn = vi.fn()
      .mockRejectedValueOnce(new Error('fail 1'))
      .mockResolvedValueOnce('success');

    // Use maxRetries=1 with real timers (1s delay is acceptable)
    const result = await withRetry(fn, 'test', 1);
    expect(result).toBe('success');
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('throws after max retries', async () => {
    const fn = vi.fn().mockRejectedValue(new Error('always fails'));

    // maxRetries=0 means only 1 attempt, no delay
    await expect(withRetry(fn, 'test', 0)).rejects.toThrow('always fails');
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
