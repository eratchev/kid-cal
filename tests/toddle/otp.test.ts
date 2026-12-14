import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../src/config.js', () => ({
  getConfig: () => ({ LOG_LEVEL: 'error', TODDLE_SENDER_DOMAIN: 'toddleapp.test' }),
}));
vi.mock('../../src/logger.js', () => ({
  getLogger: () => ({ info: () => {}, debug: () => {}, warn: () => {}, error: () => {} }),
}));
const mockParseEmail = vi.fn();
vi.mock('../../src/email/parser.js', () => ({
  parseEmail: (...args: unknown[]) => mockParseEmail(...args),
}));

import { waitForSignInCode, extractSignInCode, CODE_CLOCK_TOLERANCE_MS } from '../../src/toddle/otp.js';
import { ToddleError } from '../../src/toddle/errors.js';
import type { EmailPoller, RawEmail } from '../../src/email/poller.js';
import type { ParsedEmail } from '../../src/types.js';

const PASS = 'mx.example; dkim=pass header.d=toddleapp.test; spf=pass smtp.mailfrom=toddleapp.test';

function parsed(overrides: Partial<ParsedEmail> = {}): ParsedEmail {
  return {
    messageId: 'm1', from: 'noreply@toddleapp.test', fromDomain: 'toddleapp.test',
    authenticationResults: PASS, subject: 'Your sign-in code', date: new Date(),
    textBody: 'Your code is 482913. It expires in 10 minutes.', htmlBody: '', cleanText: 'Your code is 482913. It expires in 10 minutes.',
    ...overrides,
  };
}

function raw(uid: number): RawEmail {
  return { uid, messageId: `m${uid}`, envelope: { from: [], subject: '', date: new Date() }, source: Buffer.from('') };
}

function makePoller(batches: RawEmail[][]) {
  const poller = {
    connect: vi.fn(),
    disconnect: vi.fn(),
    fetchFromSince: vi.fn(async () => batches.shift() ?? []),
  };
  return poller as unknown as EmailPoller & typeof poller;
}

const requestedAt = new Date('2026-12-17T00:00:00Z');

describe('extractSignInCode', () => {
  it('finds the one code in the email', () => {
    expect(extractSignInCode('Use 482913 to sign in to Toddle.')).toBe('482913');
  });

  it('refuses to guess when there are several candidate numbers, or none', () => {
    expect(extractSignInCode('Code 482913 — or 771204 if that fails')).toBeNull();
    expect(extractSignInCode('Click the link to sign in.')).toBeNull();
  });

  it('ignores numbers that are part of longer tokens, like years in dates or ids', () => {
    expect(extractSignInCode('Sent 2026-12-17. Ref abc123456. Your code: 4829')).toBe('4829');
  });
});

describe('waitForSignInCode', () => {
  beforeEach(() => {
    mockParseEmail.mockReset();
  });

  it('returns the code from an authenticated Toddle email that arrived after the request', async () => {
    mockParseEmail.mockResolvedValue(parsed());
    const poller = makePoller([[raw(1)]]);

    const code = await waitForSignInCode(poller, requestedAt, AbortSignal.timeout(5000), 1);

    expect(code).toBe('482913');
    expect(poller.fetchFromSince).toHaveBeenCalledWith(
      'toddleapp.test', new Date(requestedAt.getTime() - CODE_CLOCK_TOLERANCE_MS),
    );
    expect(poller.disconnect).toHaveBeenCalled();
  });

  it('keeps polling until the email arrives, with one IMAP session per check', async () => {
    mockParseEmail.mockResolvedValue(parsed());
    const poller = makePoller([[], [], [raw(1)]]);

    expect(await waitForSignInCode(poller, requestedAt, AbortSignal.timeout(5000), 1)).toBe('482913');
    expect(poller.connect).toHaveBeenCalledTimes(3);
    expect(poller.disconnect).toHaveBeenCalledTimes(3);
  });

  it('ignores a look-alike email that fails DKIM and SPF', async () => {
    mockParseEmail.mockResolvedValue(parsed({ authenticationResults: 'mx.example; dkim=fail; spf=fail' }));
    const poller = makePoller([[raw(1)]]);

    await expect(waitForSignInCode(poller, requestedAt, AbortSignal.timeout(50), 1))
      .rejects.toEqual(new ToddleError('code_timeout'));
  });

  it('ignores an authenticated email from another domain', async () => {
    mockParseEmail.mockResolvedValue(parsed({
      from: 'x@toddleapp.test.evil.example', fromDomain: 'toddleapp.test.evil.example',
      authenticationResults: 'mx.example; dkim=pass header.d=toddleapp.test.evil.example',
    }));
    const poller = makePoller([[raw(1)]]);

    await expect(waitForSignInCode(poller, requestedAt, AbortSignal.timeout(50), 1))
      .rejects.toEqual(new ToddleError('code_timeout'));
  });

  it('uses the newest matching email when an older code is still in the inbox', async () => {
    mockParseEmail.mockImplementation(async (r: RawEmail) =>
      parsed({ cleanText: r.uid === 1 ? 'Your code is 111111' : 'Your code is 222222' }));
    const poller = makePoller([[raw(1), raw(2)]]);

    expect(await waitForSignInCode(poller, requestedAt, AbortSignal.timeout(5000), 1)).toBe('222222');
  });

  it('survives a failed mailbox check and tries again', async () => {
    mockParseEmail.mockResolvedValue(parsed());
    const poller = makePoller([[raw(1)]]);
    poller.connect.mockRejectedValueOnce(new Error('IMAP down'));

    expect(await waitForSignInCode(poller, requestedAt, AbortSignal.timeout(5000), 1)).toBe('482913');
  });

  it('gives up with code_timeout when the signal aborts first', async () => {
    const poller = makePoller([]);
    await expect(waitForSignInCode(poller, requestedAt, AbortSignal.timeout(30), 5))
      .rejects.toEqual(new ToddleError('code_timeout'));
  });
});
