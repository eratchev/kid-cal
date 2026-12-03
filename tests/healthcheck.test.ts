import { describe, it, expect, vi, beforeEach } from 'vitest';

let pingUrl: string | undefined;

vi.mock('../src/config.js', () => ({
  getConfig: () => ({ HEALTHCHECK_PING_URL: pingUrl }),
}));

const mockWarn = vi.fn();
vi.mock('../src/logger.js', () => ({
  getLogger: () => ({ info: () => {}, debug: () => {}, warn: mockWarn, error: () => {} }),
}));

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

import { pingHealthcheck } from '../src/healthcheck.js';

describe('pingHealthcheck', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    pingUrl = 'https://hc-ping.com/abc-123';
    mockFetch.mockResolvedValue({ ok: true, status: 200 });
  });

  it('does nothing when no ping URL is configured', async () => {
    pingUrl = undefined;
    await pingHealthcheck([]);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('pings the success URL when the cycle had no problems', async () => {
    await pingHealthcheck([]);

    expect(mockFetch).toHaveBeenCalledOnce();
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('https://hc-ping.com/abc-123');
    expect(init.method).toBe('POST');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('pings the /fail URL with the problems as the body', async () => {
    await pingHealthcheck(['2 emails failed to process', 'Reminder check failed']);

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('https://hc-ping.com/abc-123/fail');
    expect(init.body).toBe('2 emails failed to process\nReminder check failed');
  });

  it('tolerates a trailing slash on the configured URL', async () => {
    pingUrl = 'https://hc-ping.com/abc-123/';
    await pingHealthcheck(['boom']);
    expect(mockFetch.mock.calls[0][0]).toBe('https://hc-ping.com/abc-123/fail');
  });

  it('warns instead of throwing when the ping request fails', async () => {
    mockFetch.mockRejectedValue(new Error('network down'));

    await expect(pingHealthcheck([])).resolves.toBeUndefined();
    expect(mockWarn).toHaveBeenCalled();
  });

  it('warns instead of throwing on a non-2xx response', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 404 });

    await expect(pingHealthcheck([])).resolves.toBeUndefined();
    expect(mockWarn).toHaveBeenCalledWith(expect.objectContaining({ status: 404 }), expect.any(String));
  });
});
