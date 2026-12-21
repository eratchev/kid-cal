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

vi.mock('pino', async (importOriginal) => {
  const actual = await importOriginal<typeof import('pino')>();
  return {
    default: (...args: unknown[]) => mockPino(...args),
    stdSerializers: actual.stdSerializers,
  };
});

import { getLogger, serializeError } from '../src/logger.js';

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

  it('serializes values logged under the `error` key with serializeError', async () => {
    vi.resetModules();
    const fresh = await import('../src/logger.js');
    fresh.getLogger();

    const options = mockPino.mock.calls[0][0] as {
      serializers: Record<string, (value: unknown) => unknown>;
    };
    expect(options.serializers.error).toBe(fresh.serializeError);
  });

  it('caches on subsequent calls', () => {
    const first = getLogger();
    const second = getLogger();
    expect(first).toBe(second);
  });
});

describe('serializeError', () => {
  it('keeps type, message and stack of a plain Error', () => {
    const result = serializeError(new Error('boom')) as Record<string, unknown>;
    expect(result.type).toBe('Error');
    expect(result.message).toBe('boom');
    expect(result.stack).toContain('boom');
  });

  it('keeps own enumerable properties such as an error code', () => {
    const err = Object.assign(new Error('refused'), { code: 'ECONNREFUSED', status: 503 });
    const result = serializeError(err) as Record<string, unknown>;
    expect(result.code).toBe('ECONNREFUSED');
    expect(result.status).toBe(503);
  });

  it('drops inherited enumerable constants from a DOMException timeout', () => {
    const err = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    const result = serializeError(err) as Record<string, unknown>;
    expect(result).toMatchObject({
      type: 'DOMException',
      name: 'TimeoutError',
      message: 'The operation was aborted due to timeout',
      code: 23,
    });
    expect(result).not.toHaveProperty('INDEX_SIZE_ERR');
    expect(result).not.toHaveProperty('TIMEOUT_ERR');
  });

  it('folds the cause into the message without leaking its constants', () => {
    const cause = new DOMException('timed out', 'TimeoutError');
    const result = serializeError(new Error('fetch failed', { cause })) as Record<string, unknown>;
    expect(result.message).toBe('fetch failed: timed out');
    expect(Object.keys(result).sort()).toEqual(['message', 'stack', 'type']);
  });

  it('serializes error-like objects that are not Error instances', () => {
    const result = serializeError({ message: 'rejected', code: 'E_REMOTE' }) as Record<string, unknown>;
    expect(result).toMatchObject({ type: 'Object', message: 'rejected', code: 'E_REMOTE' });
  });

  it('passes non-Error values through unchanged', () => {
    expect(serializeError('just a string')).toBe('just a string');
    expect(serializeError(undefined)).toBeUndefined();
  });
});
