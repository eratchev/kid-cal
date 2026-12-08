import { describe, it, expect, afterEach, vi } from 'vitest';
import { buildSystemPrompt, buildUserPrompt } from '../../src/extraction/prompt.js';
import type { ParsedEmail } from '../../src/types.js';

function makeEmail(overrides: Partial<ParsedEmail> = {}): ParsedEmail {
  return {
    messageId: 'test-id',
    from: 'teacher@school.org',
    fromDomain: 'school.org',
    subject: 'Field Trip',
    date: new Date('2025-04-01T10:00:00Z'),
    textBody: 'Plain text fallback',
    htmlBody: '<p>Hello</p>',
    cleanText: 'Hello cleaned',
    ...overrides,
  };
}

describe('buildSystemPrompt', () => {
  it('is a non-empty string', () => {
    const prompt = buildSystemPrompt('5');
    expect(prompt).toBeTruthy();
    expect(typeof prompt).toBe('string');
    expect(prompt.length).toBeGreaterThan(100);
  });

  it('includes the child grade in filtering instructions', () => {
    const prompt = buildSystemPrompt('5');
    expect(prompt).toContain('grade 5');
  });

  // The school-level line was hardcoded to middle school (grades 6-8), which told Claude to
  // keep middle-school items for an elementary or high-school child.
  it.each([
    ['K', 'elementary school students generally (grades K-5)'],
    ['3', 'elementary school students generally (grades K-5)'],
    ['5', 'elementary school students generally (grades K-5)'],
    ['6', 'middle school students generally (grades 6-8)'],
    ['8', 'middle school students generally (grades 6-8)'],
    ['10', 'high school students generally (grades 9-12)'],
  ])('derives the school level from grade %s', (grade, expected) => {
    expect(buildSystemPrompt(grade)).toContain(expected);
  });

  it.each(['pre-K', '', '13'])('leaves out the school-level line for grade "%s"', (grade) => {
    expect(buildSystemPrompt(grade)).not.toContain('students generally');
  });

  it('uses the provided grade value', () => {
    const prompt = buildSystemPrompt('3');
    expect(prompt).toContain('grade 3');
  });

  // The rules used to frame middle school as an upcoming transition, which only made
  // sense while the child was in 5th grade, and produced "3th grader" for other grades.
  it('describes middle school as a grade range, not an upcoming transition', () => {
    const prompt = buildSystemPrompt('6');
    expect(prompt).toContain('grades 6-8');
    expect(prompt).not.toContain('transition to middle school');
    expect(prompt).not.toMatch(/\$\{?\w*\}?th grader/);
  });
});

describe('buildSystemPrompt learned rules', () => {
  it('omits the corrections section when nothing has been taught', () => {
    expect(buildSystemPrompt('6')).not.toContain('Corrections from the parent');
    expect(buildSystemPrompt('6', [])).not.toContain('Corrections from the parent');
  });

  it('lists taught corrections', () => {
    const prompt = buildSystemPrompt('6', [
      'The child is in grade 6; skip grade 7 events',
      'Skip adults-only socials',
    ]);

    expect(prompt).toContain('Corrections from the parent');
    expect(prompt).toContain('- The child is in grade 6; skip grade 7 events');
    expect(prompt).toContain('- Skip adults-only socials');
  });

  // Corrections come last so a standing correction outranks the general heuristics it
  // contradicts.
  it('places corrections after the general rules', () => {
    const prompt = buildSystemPrompt('6', ['Skip grade 7 events']);

    expect(prompt.indexOf('Corrections from the parent')).toBeGreaterThan(
      prompt.indexOf('Grade filtering'),
    );
  });
});

describe('buildUserPrompt', () => {
  it('contains email from, subject, date, and timezone', () => {
    const prompt = buildUserPrompt(makeEmail(), 'America/New_York');

    expect(prompt).toContain('teacher@school.org');
    expect(prompt).toContain('Field Trip');
    expect(prompt).toContain('2025-04-01');
    expect(prompt).toContain('America/New_York');
  });

  it('uses cleanText when available', () => {
    const prompt = buildUserPrompt(makeEmail({ cleanText: 'Cleaned content', textBody: 'Raw text' }), 'UTC');
    expect(prompt).toContain('Cleaned content');
  });

  it('falls back to textBody when cleanText is empty', () => {
    const prompt = buildUserPrompt(makeEmail({ cleanText: '', textBody: 'Fallback text body' }), 'UTC');
    expect(prompt).toContain('Fallback text body');
  });
});

describe('buildUserPrompt — timezone correctness', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // Regression: "today" was taken from toISOString(), i.e. UTC. Every evening the prompt
  // told Claude it was already tomorrow, so relative dates ("this Friday") resolved a day late.
  it("anchors today's date to the configured timezone, not UTC", () => {
    // 01:30 UTC on the 25th is still 21:30 on the 24th in New York.
    vi.setSystemTime(new Date('2026-08-25T01:30:00Z'));

    const prompt = buildUserPrompt(makeEmail(), 'America/New_York');

    expect(prompt).toContain("Today's date: 2026-08-24");
    expect(prompt).not.toContain("Today's date: 2026-08-25");
  });

  it('resolves the same instant to different days for different timezones', () => {
    vi.setSystemTime(new Date('2026-08-25T01:30:00Z'));

    expect(buildUserPrompt(makeEmail(), 'America/Los_Angeles')).toContain("Today's date: 2026-08-24");
    expect(buildUserPrompt(makeEmail(), 'Europe/London')).toContain("Today's date: 2026-08-25");
  });

  it('renders the email date in the configured timezone with an explicit offset', () => {
    const email = makeEmail({ date: new Date('2026-08-25T01:30:00Z') });

    const prompt = buildUserPrompt(email, 'America/New_York');

    expect(prompt).toContain('Email date: 2026-08-24T21:30:00-04:00');
  });
});
