import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../src/config.js', () => ({
  getConfig: () => ({
    ANTHROPIC_API_KEY: 'test-key',
    CLAUDE_MODEL: 'claude-sonnet-4-5-20250929',
    LOG_LEVEL: 'error',
  }),
}));
vi.mock('../../src/logger.js', () => ({
  getLogger: () => ({ info: () => {}, debug: () => {}, warn: () => {}, error: () => {} }),
}));

const mockParse = vi.fn();
vi.mock('@anthropic-ai/sdk', () => ({
  default: class MockAnthropic {
    messages = { parse: mockParse };
    constructor() {}
  },
}));
vi.mock('@anthropic-ai/sdk/helpers/zod', () => ({
  zodOutputFormat: vi.fn().mockReturnValue({ type: 'json_schema' }),
}));

import { classifyFeedback } from '../../src/extraction/feedback.js';
import type { FeedbackTarget } from '../../src/types.js';

const target: FeedbackTarget = {
  kind: 'event',
  id: 196,
  title: 'Grade 7 Red Volleyball - BAIAL Championship Game',
  date: '2026-11-05T17:00:00',
  calendarEventId: 'cal-196',
};

describe('classifyFeedback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns the verdict Claude produced', async () => {
    mockParse.mockResolvedValue({
      parsed_output: {
        dismiss: true,
        rule: 'The child is in grade 6; skip events for other grades',
        reply: 'Removed it and stopped reminders.',
      },
    });

    const verdict = await classifyFeedback('my kid is not in grade 7', target);

    expect(verdict).toEqual({
      dismiss: true,
      rule: 'The child is in grade 6; skip events for other grades',
      reply: 'Removed it and stopped reminders.',
    });
  });

  it('passes the item title, date and reply text to Claude', async () => {
    mockParse.mockResolvedValue({ parsed_output: { dismiss: false, rule: null, reply: 'Noted.' } });

    await classifyFeedback('what time does it end?', target);

    const prompt = mockParse.mock.calls[0]![0].messages[0].content as string;
    expect(prompt).toContain('Grade 7 Red Volleyball - BAIAL Championship Game');
    expect(prompt).toContain('2026-11-05T17:00:00');
    expect(prompt).toContain('what time does it end?');
  });

  it('describes an action item as an action item', async () => {
    mockParse.mockResolvedValue({ parsed_output: { dismiss: true, rule: null, reply: 'Done.' } });

    await classifyFeedback('already did it', { ...target, kind: 'action_item', date: null });

    const prompt = mockParse.mock.calls[0]![0].messages[0].content as string;
    expect(prompt).toContain('action item');
    expect(prompt).toContain('Date: none');
  });

  // A null verdict leaves the item untouched, so an API failure can never delete anything.
  it('returns null when the Claude call fails', async () => {
    mockParse.mockRejectedValue(new Error('API down'));
    expect(await classifyFeedback('not for us', target)).toBeNull();
  });

  it('returns null when Claude produces no parsed output', async () => {
    mockParse.mockResolvedValue({ parsed_output: null });
    expect(await classifyFeedback('not for us', target)).toBeNull();
  });
});
