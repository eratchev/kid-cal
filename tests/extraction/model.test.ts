import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../src/config.js', () => ({
  getConfig: () => ({
    ANTHROPIC_API_KEY: 'test-key',
    CLAUDE_MODEL: 'claude-test-model',
    LOG_LEVEL: 'error',
  }),
}));

const mockWarn = vi.fn();
vi.mock('../../src/logger.js', () => ({
  getLogger: () => ({ info: () => {}, debug: () => {}, warn: mockWarn, error: () => {} }),
}));

const mockRetrieve = vi.fn();
vi.mock('@anthropic-ai/sdk', () => ({
  default: class MockAnthropic {
    models = { retrieve: mockRetrieve };
  },
}));

import { checkModelAvailable, resetModelCheck } from '../../src/extraction/model.js';

const DAY_MS = 24 * 60 * 60 * 1000;

function apiError(status: number): Error {
  return Object.assign(new Error(`${status} error`), { status });
}

describe('checkModelAvailable', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetModelCheck();
  });

  it('reports no problem when the model exists', async () => {
    mockRetrieve.mockResolvedValue({ id: 'claude-test-model' });

    expect(await checkModelAvailable(0)).toBeNull();
    expect(mockRetrieve).toHaveBeenCalledWith('claude-test-model', undefined, expect.any(Object));
  });

  it('checks at most once a day while the model is available', async () => {
    mockRetrieve.mockResolvedValue({ id: 'claude-test-model' });

    await checkModelAvailable(0);
    await checkModelAvailable(DAY_MS - 1);
    expect(mockRetrieve).toHaveBeenCalledTimes(1);

    await checkModelAvailable(DAY_MS);
    expect(mockRetrieve).toHaveBeenCalledTimes(2);
  });

  it('reports a problem naming the model when it is not found (retired)', async () => {
    mockRetrieve.mockRejectedValue(apiError(404));

    const problem = await checkModelAvailable(0);
    expect(problem).toContain('claude-test-model');
  });

  it('keeps reporting the problem every cycle without re-calling the API', async () => {
    mockRetrieve.mockRejectedValue(apiError(404));

    await checkModelAvailable(0);
    expect(await checkModelAvailable(5 * 60 * 1000)).toContain('claude-test-model');
    expect(mockRetrieve).toHaveBeenCalledTimes(1);
  });

  it('reports a problem when the API key is rejected', async () => {
    mockRetrieve.mockRejectedValue(apiError(401));
    expect(await checkModelAvailable(0)).not.toBeNull();
  });

  it('treats transient failures as unknown and retries next cycle', async () => {
    mockRetrieve.mockRejectedValueOnce(new Error('ECONNRESET'));
    mockRetrieve.mockRejectedValueOnce(apiError(529));

    expect(await checkModelAvailable(0)).toBeNull();
    expect(await checkModelAvailable(1)).toBeNull();
    expect(mockRetrieve).toHaveBeenCalledTimes(2);
    expect(mockWarn).toHaveBeenCalledTimes(2);
  });
});
