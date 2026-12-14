import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

vi.mock('../../src/config.js', () => ({ getConfig: () => ({ LOG_LEVEL: 'error' }) }));
vi.mock('../../src/logger.js', () => ({
  getLogger: () => ({ info: () => {}, debug: () => {}, warn: () => {}, error: () => {} }),
}));
const mockRead = vi.fn();
vi.mock('../../src/toddle/client.js', () => ({
  ToddleClient: class { readAssignments = mockRead; },
}));

import { saveAndCheckToken } from '../../src/toddle/token-cli.js';
import { ToddleError } from '../../src/toddle/errors.js';

const part = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
const TOKEN = `${part({})}.${part({ id: '1001', ut: 'parent', region: 'us-east-1', exp: Math.floor(Date.UTC(2099, 0, 1) / 1000) })}.sig`;

describe('saveAndCheckToken', () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'toddle-cli-'));
    path = join(dir, 'kid-cal.toddle-session');
    mockRead.mockReset();
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('saves the sign-in and reports counts only — no titles', async () => {
    mockRead.mockResolvedValue({
      sessionExpiresAt: new Date(Date.UTC(2099, 0, 1)),
      assignments: [
        { toddleId: '1', title: 'Secret essay title', status: 'overdue' },
        { toddleId: '2', title: 'Other', status: 'completed' },
      ],
    });

    const message = await saveAndCheckToken(TOKEN, path, 'UTC');

    expect(existsSync(path)).toBe(true);
    expect(message).toContain('valid until 1 Jan 2099');
    expect(message).toContain('2 assignments — 1 overdue, 0 pending, 1 completed');
    expect(message).not.toContain('Secret essay title');
  });

  it('saves nothing when the paste is not a parent sign-in', async () => {
    const message = await saveAndCheckToken('Bearer nonsense', path, 'UTC');
    expect(existsSync(path)).toBe(false);
    expect(message).toMatch(/nothing was saved/);
    expect(mockRead).not.toHaveBeenCalled();
  });

  it('reports a failed check read by its code', async () => {
    mockRead.mockRejectedValue(new ToddleError('auth'));
    expect(await saveAndCheckToken(TOKEN, path, 'UTC')).toMatch(/failed: auth/);
  });
});
