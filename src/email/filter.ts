import type { ParsedEmail } from '../types.js';
import { getConfig } from '../config.js';
import { getLogger } from '../logger.js';

const logger = getLogger();

export function isBlockedSubject(email: ParsedEmail): boolean {
  const config = getConfig();
  const subjectLower = email.subject.toLowerCase();
  return config.BLOCKED_SUBJECT_KEYWORDS.some((keyword) => subjectLower.includes(keyword));
}

/** Whether `domain` is `fromDomain`, or a parent or subdomain of it (relaxed alignment). */
function isAligned(domain: string, fromDomain: string): boolean {
  if (!domain.includes('.')) return false;
  return domain === fromDomain
    || domain.endsWith(`.${fromDomain}`)
    || fromDomain.endsWith(`.${domain}`);
}

/** The domain of an address or bare domain, e.g. 'bounces@school.org' or '@school.org'. */
function domainOf(value: string): string {
  return value.slice(value.lastIndexOf('@') + 1);
}

/**
 * Whether our mail provider vouched for the sender: its Authentication-Results header shows
 * DKIM or SPF passing for a domain aligned with the From domain.
 *
 * Without this, the From header is free text and anyone could send "school" email that ends
 * up on the calendar. Only the topmost header is consulted (see parseEmail).
 */
export function isSenderAuthenticated(email: ParsedEmail): boolean {
  if (!email.authenticationResults) return false;
  const fromDomain = email.fromDomain.toLowerCase();

  // "authserv-id; method=result prop=value ...; ..." — comments in parentheses carry no data.
  const results = email.authenticationResults
    .replace(/\([^)]*\)/g, ' ')
    .toLowerCase()
    .split(';')
    .slice(1);

  return results.some((result) => {
    const [methodResult = '', ...props] = result.trim().split(/\s+/);
    const properties = new Map(props.map((p) => {
      const eq = p.indexOf('=');
      return [p.slice(0, eq), p.slice(eq + 1)] as const;
    }));

    let domains: (string | undefined)[];
    if (methodResult === 'dkim=pass') {
      domains = [properties.get('header.d'), properties.get('header.i')];
    } else if (methodResult === 'spf=pass') {
      domains = [properties.get('smtp.mailfrom')];
    } else {
      return false;
    }
    return domains.some((d) => d !== undefined && isAligned(domainOf(d), fromDomain));
  });
}

export function isSchoolEmail(email: ParsedEmail): boolean {
  const config = getConfig();

  const fromLower = email.from.toLowerCase();
  const domainLower = email.fromDomain.toLowerCase();

  let matchType: 'address' | 'domain' | null = null;
  if (config.SCHOOL_SENDER_ADDRESSES.includes(fromLower)) {
    matchType = 'address';
  } else if (config.SCHOOL_SENDER_DOMAINS.includes(domainLower)) {
    matchType = 'domain';
  }

  if (!matchType) {
    logger.debug({ from: email.from, domain: email.fromDomain }, 'Email filtered out (not from school)');
    return false;
  }

  if (config.REQUIRE_SENDER_AUTH && !isSenderAuthenticated(email)) {
    logger.warn(
      { from: email.from, subject: email.subject, authenticationResults: email.authenticationResults },
      'School sender not authenticated (no aligned DKIM/SPF pass) — skipping; set REQUIRE_SENDER_AUTH=false if this sender is legitimate',
    );
    return false;
  }

  logger.debug({ from: email.from, matchType }, 'School email matched');
  return true;
}
