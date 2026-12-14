import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock dotenv/config to prevent actual .env loading
vi.mock('dotenv/config', () => ({}));

// We need to test getConfig fresh each time, so we use dynamic import with resetModules
describe('getConfig', () => {
  const validEnv = {
    IMAP_USER: 'user@yahoo.com',
    IMAP_PASSWORD: 'password',
    SCHOOL_SENDER_DOMAINS: 'school.org,district.edu',
    ANTHROPIC_API_KEY: 'sk-test',
    GOOGLE_SERVICE_ACCOUNT_EMAIL: 'test@project.iam.gserviceaccount.com',
    GOOGLE_PRIVATE_KEY: '-----BEGIN RSA PRIVATE KEY-----\\nfake\\n-----END RSA PRIVATE KEY-----',
    GOOGLE_CALENDAR_ID: 'cal-id',
    TELEGRAM_BOT_TOKEN: 'test-bot-token',
    TELEGRAM_CHAT_ID: '123456789',
  };

  beforeEach(() => {
    vi.resetModules();
  });

  it('parses valid env successfully', async () => {
    // Set env vars
    const originalEnv = { ...process.env };
    Object.assign(process.env, validEnv);

    try {
      const { getConfig } = await import('../src/config.js');
      const config = getConfig();

      expect(config.IMAP_USER).toBe('user@yahoo.com');
      expect(config.IMAP_HOST).toBe('imap.mail.yahoo.com'); // default
      expect(config.IMAP_PORT).toBe(993); // default
      expect(config.SCHOOL_SENDER_DOMAINS).toEqual(['school.org', 'district.edu']);
      expect(config.POLL_INTERVAL_MINUTES).toBe(5); // default
      expect(config.LOG_LEVEL).toBe('info'); // default
    } finally {
      process.env = originalEnv;
    }
  });

  it('exits process on missing required fields', async () => {
    const originalEnv = { ...process.env };
    // Clear all env vars that config needs
    for (const key of Object.keys(validEnv)) {
      delete process.env[key];
    }

    const mockExit = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit called');
    });
    const mockConsoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const { getConfig } = await import('../src/config.js');
      expect(() => getConfig()).toThrow('process.exit called');
      expect(mockExit).toHaveBeenCalledWith(1);
    } finally {
      mockExit.mockRestore();
      mockConsoleError.mockRestore();
      process.env = originalEnv;
    }
  });

  it('applies defaults correctly', async () => {
    const originalEnv = { ...process.env };
    Object.assign(process.env, validEnv);

    try {
      const { getConfig } = await import('../src/config.js');
      const config = getConfig();

      expect(config.TIMEZONE).toBe('America/New_York');
      expect(config.MORNING_REMINDER_HOUR).toBe(7);
      expect(config.DB_PATH).toBe('./kid-cal.db');
      expect(config.CLAUDE_MODEL).toBe('claude-sonnet-5-5');
      expect(config.SCHOOL_SENDER_ADDRESSES).toEqual([]);
      expect(config.REMINDER_CHECK_INTERVAL_MINUTES).toBe(15);
      expect(config.REQUIRE_SENDER_AUTH).toBe(true);
    } finally {
      process.env = originalEnv;
    }
  });

  it('turns the sender authentication check off only for an explicit "false"', async () => {
    const originalEnv = { ...process.env };
    Object.assign(process.env, validEnv, { REQUIRE_SENDER_AUTH: 'false' });

    try {
      const { getConfig } = await import('../src/config.js');
      expect(getConfig().REQUIRE_SENDER_AUTH).toBe(false);
    } finally {
      process.env = originalEnv;
    }
  });

  describe('Toddle digest settings', () => {
    async function loadWith(extra: Record<string, string>) {
      const originalEnv = { ...process.env };
      for (const key of Object.keys(process.env)) {
        if (key.startsWith('TODDLE_')) delete process.env[key];
      }
      Object.assign(process.env, validEnv, extra);
      const mockExit = vi.spyOn(process, 'exit').mockImplementation(() => {
        throw new Error('process.exit called');
      });
      const mockConsoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const { getConfig } = await import('../src/config.js');
        return getConfig();
      } finally {
        mockExit.mockRestore();
        mockConsoleError.mockRestore();
        process.env = originalEnv;
      }
    }

    const enabled = {
      TODDLE_ENABLED: 'true',
      TODDLE_EMAIL: 'parent@yahoo.com',
      TODDLE_SENDER_DOMAIN: 'toddleapp.com',
    };

    it('is off by default and needs no Toddle settings', async () => {
      const config = await loadWith({});
      expect(config.TODDLE_ENABLED).toBe(false);
      expect(config.TODDLE_DIGEST_DAYS).toEqual([3, 0]);
      expect(config.TODDLE_DIGEST_HOUR).toBe(19);
      expect(config.TODDLE_SESSION_PATH).toBe('./kid-cal.toddle-session');
    });

    it('accepts a complete enabled configuration', async () => {
      const config = await loadWith({ ...enabled, TODDLE_SENDER_DOMAIN: 'ToddleApp.com' });
      expect(config.TODDLE_ENABLED).toBe(true);
      expect(config.TODDLE_SENDER_DOMAIN).toBe('toddleapp.com');
    });

    it('rejects enabling without the Toddle login email', async () => {
      const { TODDLE_EMAIL: _omit, ...rest } = enabled;
      await expect(loadWith(rest)).rejects.toThrow('process.exit called');
    });

    it('rejects enabling without the Toddle sender domain', async () => {
      const { TODDLE_SENDER_DOMAIN: _omit, ...rest } = enabled;
      await expect(loadWith(rest)).rejects.toThrow('process.exit called');
    });

    it('rejects a Toddle sender domain that is also a school sender domain', async () => {
      await expect(loadWith({ ...enabled, TODDLE_SENDER_DOMAIN: 'school.org' }))
        .rejects.toThrow('process.exit called');
    });

    it('parses digest days case-insensitively', async () => {
      const config = await loadWith({ TODDLE_DIGEST_DAYS: 'Mon, FRI' });
      expect(config.TODDLE_DIGEST_DAYS).toEqual([1, 5]);
    });

    it('rejects unknown digest day names', async () => {
      await expect(loadWith({ TODDLE_DIGEST_DAYS: 'mon,funday' }))
        .rejects.toThrow('process.exit called');
    });
  });
});
