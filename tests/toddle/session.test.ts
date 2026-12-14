import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, statSync, writeFileSync, readFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { parseAuthorization, readSession, saveSession } from '../../src/toddle/session.js';
import { ToddleError } from '../../src/toddle/errors.js';

function jwt(claims: Record<string, unknown>): string {
  const part = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${part({ alg: 'HS256', typ: 'JWT' })}.${part(claims)}.c2lnbmF0dXJl`;
}

const NOW = new Date('2026-12-17T00:00:00Z');
const exp = Math.floor(new Date('2027-12-14T00:00:00Z').getTime() / 1000);
const parentToken = jwt({ id: '1001', ut: 'parent', region: 'us-east-1', exp });

describe('parseAuthorization', () => {
  it('reads the user id, region and expiry from the token', () => {
    expect(parseAuthorization(parentToken, NOW)).toEqual({
      authorization: parentToken,
      userId: '1001',
      region: 'us-east-1',
      expiresAt: new Date('2027-12-14T00:00:00Z'),
    });
  });

  it('accepts the value with a scheme prefix and surrounding whitespace, keeping it as sent', () => {
    const session = parseAuthorization(`  Bearer ${parentToken}\n`, NOW);
    expect(session.authorization).toBe(`Bearer ${parentToken}`);
    expect(session.userId).toBe('1001');
  });

  it.each([
    ['not a token', 'hello'],
    ['an expired token', jwt({ id: '1001', ut: 'parent', region: 'us-east-1', exp: 1 })],
    ['a student token', jwt({ id: '1001', ut: 'student', region: 'us-east-1', exp })],
    ['an odd region', jwt({ id: '1001', ut: 'parent', region: 'evil.example/x', exp })],
    ['a token without an id', jwt({ ut: 'parent', region: 'us-east-1', exp })],
  ])('rejects %s', (_name, value) => {
    expect(() => parseAuthorization(value, NOW)).toThrow(ToddleError);
  });

  it('never puts the token into the error', () => {
    const expired = jwt({ id: '1001', ut: 'parent', region: 'us-east-1', exp: 1 });
    try {
      parseAuthorization(expired, NOW);
    } catch (error) {
      expect(String((error as Error).message)).not.toContain(expired.split('.')[1]);
    }
  });
});

describe('saveSession / readSession', () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'toddle-session-'));
    path = join(dir, 'kid-cal.toddle-session');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('writes an owner-only file that reads back as the same session', () => {
    const saved = saveSession(path, parentToken, NOW);

    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readSession(path, NOW)).toEqual(saved);
  });

  it('replaces an existing session and tightens loose permissions', () => {
    writeFileSync(path, '{}', { mode: 0o644 });
    saveSession(path, parentToken, NOW);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(path, 'utf8')).authorization).toBe(parentToken);
  });

  it('refuses to save an invalid token and leaves the old session alone', () => {
    saveSession(path, parentToken, NOW);
    expect(() => saveSession(path, 'nonsense', NOW)).toThrow(ToddleError);
    expect(readSession(path, NOW).authorization).toBe(parentToken);
    expect(existsSync(`${path}.tmp`)).toBe(false);
  });

  it('reports a missing or damaged session file as a sign-in problem', () => {
    expect(() => readSession(path, NOW)).toThrow(new ToddleError('auth'));
    writeFileSync(path, 'not json', { mode: 0o600 });
    expect(() => readSession(path, NOW)).toThrow(new ToddleError('auth'));
  });

  it('treats a saved session that has since expired as a sign-in problem', () => {
    saveSession(path, parentToken, NOW);
    expect(() => readSession(path, new Date('2028-01-01T00:00:00Z'))).toThrow(new ToddleError('auth'));
  });
});
