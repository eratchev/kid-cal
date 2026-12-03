import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../src/config.js', () => ({
  getConfig: () => ({
    LOG_LEVEL: 'warn',
  }),
}));

const mockPino = vi.fn().mockReturnValue({
  info: () => {},
  debug: () => {},
  warn: () => {},
  error: () => {},
  level: 'warn',
});

const mockErrSerializer = vi.fn();

vi.mock('pino', () => ({
  default: (...args: unknown[]) => mockPino(...args),
  stdSerializers: { err: (...args: unknown[]) => mockErrSerializer(...args) },
}));

import { getLogger } from '../src/logger.js';

describe('getLogger', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns a logger instance', () => {
    const logger = getLogger();
    expect(logger).toBeDefined();
    expect(mockPino).toHaveBeenCalledWith(expect.objectContaining({
      level: 'warn',
    }));
  });

  it('serializes Error objects logged under the `error` key', async () => {
    vi.resetModules();
    const { getLogger: freshGetLogger } = await import('../src/logger.js');
    freshGetLogger();

    const options = mockPino.mock.calls[0][0] as {
      serializers: Record<string, (value: unknown) => unknown>;
    };
    const err = new Error('boom');
    options.serializers.error(err);
    expect(mockErrSerializer).toHaveBeenCalledWith(err);
  });

  it('caches on subsequent calls', () => {
    const first = getLogger();
    const second = getLogger();
    expect(first).toBe(second);
  });
});
