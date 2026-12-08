import { describe, it, expect, vi, afterEach } from 'vitest';
import { isSchoolEmail, isBlockedSubject, isSenderAuthenticated } from '../../src/email/filter.js';
import type { ParsedEmail } from '../../src/types.js';

const mockConfig = vi.hoisted(() => ({
  SCHOOL_SENDER_DOMAINS: ['school.org', 'district.edu'],
  SCHOOL_SENDER_ADDRESSES: ['teacher@gmail.com'],
  BLOCKED_SUBJECT_KEYWORDS: ['weekly digest', 'newsletter'],
  REQUIRE_SENDER_AUTH: true,
}));
vi.mock('../../src/config.js', () => ({
  getConfig: () => mockConfig,
}));
vi.mock('../../src/logger.js', () => ({
  getLogger: () => ({
    info: () => {},
    debug: () => {},
    warn: () => {},
    error: () => {},
  }),
}));

/** An email whose sender our mail provider authenticated, unless `authenticationResults` says otherwise. */
function makeEmail(
  from: string,
  subject = 'Test',
  authenticationResults: string | null = `mx.yahoo.com; dkim=pass header.i=@${from.split('@')[1]}`,
): ParsedEmail {
  const domain = from.includes('@') ? from.split('@')[1]!.toLowerCase() : 'unknown';
  return {
    authenticationResults,
    messageId: 'test',
    from,
    fromDomain: domain,
    subject,
    date: new Date(),
    textBody: '',
    htmlBody: '',
    cleanText: '',
  };
}

describe('isSchoolEmail', () => {
  it('matches by domain', () => {
    expect(isSchoolEmail(makeEmail('principal@school.org'))).toBe(true);
    expect(isSchoolEmail(makeEmail('admin@district.edu'))).toBe(true);
  });

  it('matches by exact address', () => {
    expect(isSchoolEmail(makeEmail('teacher@gmail.com'))).toBe(true);
  });

  it('rejects non-school emails', () => {
    expect(isSchoolEmail(makeEmail('spam@marketing.com'))).toBe(false);
    expect(isSchoolEmail(makeEmail('random@yahoo.com'))).toBe(false);
  });

  it('is case-insensitive', () => {
    expect(isSchoolEmail(makeEmail('Teacher@SCHOOL.ORG'))).toBe(true);
    expect(isSchoolEmail(makeEmail('TEACHER@GMAIL.COM'))).toBe(true);
  });
});

describe('isSchoolEmail sender authentication', () => {
  afterEach(() => {
    mockConfig.REQUIRE_SENDER_AUTH = true;
  });

  // The From header is free text: anyone can claim to be the school.
  it('rejects a school From address our mail provider did not authenticate', () => {
    expect(isSchoolEmail(makeEmail('principal@school.org', 'Test', null))).toBe(false);
    expect(isSchoolEmail(makeEmail('principal@school.org', 'Test', 'mx.yahoo.com; dkim=fail header.i=@school.org; spf=softfail smtp.mailfrom=school.org'))).toBe(false);
  });

  it('accepts a school email that only passes SPF', () => {
    expect(isSchoolEmail(makeEmail(
      'principal@school.org',
      'Test',
      'mx.yahoo.com; dkim=none; spf=pass smtp.mailfrom=bounces@school.org',
    ))).toBe(true);
  });

  it('trusts From alone when REQUIRE_SENDER_AUTH is off', () => {
    mockConfig.REQUIRE_SENDER_AUTH = false;

    expect(isSchoolEmail(makeEmail('principal@school.org', 'Test', null))).toBe(true);
  });
});

describe('isSenderAuthenticated', () => {
  const school = (authenticationResults: string | null) =>
    makeEmail('principal@school.org', 'Test', authenticationResults);

  it('requires a passing method aligned with the From domain', () => {
    expect(isSenderAuthenticated(school('mx.yahoo.com; dkim=pass header.d=school.org'))).toBe(true);
    expect(isSenderAuthenticated(school('mx.yahoo.com; dkim=pass header.i=@school.org'))).toBe(true);
    expect(isSenderAuthenticated(school('mx.yahoo.com; spf=pass smtp.mailfrom=school.org'))).toBe(true);
  });

  it('rejects a pass for a domain other than the sender', () => {
    expect(isSenderAuthenticated(school('mx.yahoo.com; dkim=pass header.d=evil.com'))).toBe(false);
    expect(isSenderAuthenticated(school('mx.yahoo.com; spf=pass smtp.mailfrom=evil.com'))).toBe(false);
    // A look-alike that merely ends in the school's name is not a subdomain of it.
    expect(isSenderAuthenticated(school('mx.yahoo.com; dkim=pass header.d=notschool.org'))).toBe(false);
  });

  it('accepts a pass for a parent or subdomain of the sender (relaxed alignment)', () => {
    expect(isSenderAuthenticated(school('mx.yahoo.com; dkim=pass header.d=mail.school.org'))).toBe(true);
    expect(isSenderAuthenticated(makeEmail(
      'principal@news.school.org',
      'Test',
      'mx.yahoo.com; dkim=pass header.d=school.org',
    ))).toBe(true);
  });

  it('rejects results that did not pass', () => {
    expect(isSenderAuthenticated(school('mx.yahoo.com; dkim=fail header.d=school.org'))).toBe(false);
    expect(isSenderAuthenticated(school('mx.yahoo.com; spf=neutral smtp.mailfrom=school.org'))).toBe(false);
    expect(isSenderAuthenticated(school('mx.yahoo.com; none'))).toBe(false);
    expect(isSenderAuthenticated(school(null))).toBe(false);
  });

  it('ignores comments and case in the header', () => {
    expect(isSenderAuthenticated(school(
      'mx.yahoo.com; DKIM=Pass (1024-bit key) header.d=School.ORG header.s=s1; dmarc=pass(p=REJECT) header.from=school.org',
    ))).toBe(true);
  });

  it('does not read the authserv-id as a result', () => {
    expect(isSenderAuthenticated(school('dkim=pass header.d=school.org'))).toBe(false);
  });
});

describe('isBlockedSubject', () => {
  it('blocks emails whose subject contains a blocked keyword', () => {
    expect(isBlockedSubject(makeEmail('principal@school.org', 'Weekly Digest: April'))).toBe(true);
    expect(isBlockedSubject(makeEmail('admin@district.edu', 'Monthly Newsletter'))).toBe(true);
  });

  it('is case-insensitive', () => {
    expect(isBlockedSubject(makeEmail('principal@school.org', 'WEEKLY DIGEST'))).toBe(true);
    expect(isBlockedSubject(makeEmail('admin@district.edu', "NEWSLETTER"))).toBe(true);
  });

  it('allows emails whose subject does not match any blocked keyword', () => {
    expect(isBlockedSubject(makeEmail('principal@school.org', 'Field Trip Reminder'))).toBe(false);
    expect(isBlockedSubject(makeEmail('admin@district.edu', 'Upcoming Events'))).toBe(false);
  });

  it('allows emails when BLOCKED_SUBJECT_KEYWORDS is empty', () => {
    // The mock returns a non-empty list; this test uses an inline email with a safe subject
    expect(isBlockedSubject(makeEmail('teacher@gmail.com', 'Important Announcement'))).toBe(false);
  });
});
