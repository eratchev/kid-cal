import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../src/config.js', () => ({
  getConfig: () => ({
    ANTHROPIC_API_KEY: 'test-key',
    CLAUDE_MODEL: 'claude-sonnet-4-5-20250929',
    LOG_LEVEL: 'error',
  }),
}));
vi.mock('../../src/logger.js', () => ({
  getLogger: () => ({
    info: () => {},
    debug: () => {},
    warn: () => {},
    error: () => {},
  }),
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

import { isSameTitle, findDuplicate } from '../../src/extraction/dedup.js';

interface Candidate {
  id: number;
  title: string;
  description: string;
}

function candidate(id: number, title: string, description = ''): Candidate {
  return { id, title, description };
}

describe('isSameTitle', () => {
  it('treats titles differing only in punctuation or spacing as the same', () => {
    expect(isSameTitle('Make-Up Picture Day', 'Makeup Picture Day')).toBe(true);
    expect(isSameTitle("Principal's Coffee", 'Principals Coffee')).toBe(true);
    expect(isSameTitle('October Break', '  october   break  ')).toBe(true);
  });

  it('treats a title whose significant words are all contained in a longer one as the same', () => {
    expect(
      isSameTitle(
        "Principal's Coffee (In Person)",
        "Principal's Coffee for Parents in Grades 6-8 (In Person)",
      ),
    ).toBe(true);
    expect(isSameTitle('October Break - No Classes', 'October Break')).toBe(true);
    expect(
      isSameTitle('Grade 6 Washington D.C. Trip', 'Grade 6 Trip to Washington, D.C.'),
    ).toBe(true);
  });

  // Same-day sibling events are the dangerous false positive: two volleyball games or two
  // sessions of the same talk are distinct items that share almost every word.
  it('keeps same-day sibling events distinct', () => {
    expect(
      isSameTitle('Girls 6 Red Volleyball Game at MCDS', 'Girls 6 Blue Volleyball Game at MCDS'),
    ).toBe(false);
    expect(isSameTitle("Principal's Coffee (Zoom)", "Principal's Coffee (In Person)")).toBe(false);
    expect(
      isSameTitle('Grade 5 Theater Performance - 5Blue', 'Grade 5 Theater Performance - 5Green'),
    ).toBe(false);
    expect(isSameTitle('Report Cards Released', 'Mid-Term Progress Reports Released')).toBe(false);
  });

  it('does not collapse unrelated titles that share only filler words', () => {
    expect(isSameTitle('Picture Day', 'Field Trip')).toBe(false);
    expect(isSameTitle('RSVP for the Picnic', 'RSVP for the Dance')).toBe(false);
  });

  it('requires at least one significant word so stopword-only titles never match', () => {
    expect(isSameTitle('In the', 'At an')).toBe(false);
  });
});

describe('findDuplicate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns null when there are no same-date candidates, without calling Claude', async () => {
    const result = await findDuplicate({ title: 'Picture Day', description: '' }, []);
    expect(result).toBeNull();
    expect(mockParse).not.toHaveBeenCalled();
  });

  it('matches on title similarity without calling Claude', async () => {
    const existing = [candidate(7, 'Makeup Picture Day')];
    const result = await findDuplicate({ title: 'Make-Up Picture Day', description: '' }, existing);
    expect(result).toEqual(existing[0]);
    expect(mockParse).not.toHaveBeenCalled();
  });

  it('asks Claude when titles are dissimilar and returns the candidate it names', async () => {
    mockParse.mockResolvedValue({ parsed_output: { duplicate_of_id: 42 } });
    const existing = [candidate(42, 'Dinner & Dialogue - Digital Citizenship (Adults)'), candidate(43, 'Band Concert')];

    const result = await findDuplicate(
      { title: 'Author Discussion: Dashka Slater on Digital Footprint', description: 'Evening talk' },
      existing,
    );

    expect(result).toEqual(existing[0]);
    expect(mockParse).toHaveBeenCalledOnce();
  });

  it('returns null when Claude says none of the candidates match', async () => {
    mockParse.mockResolvedValue({ parsed_output: { duplicate_of_id: null } });
    const result = await findDuplicate(
      { title: 'Band Concert', description: '' },
      [candidate(42, 'Volleyball Game')],
    );
    expect(result).toBeNull();
  });

  // A dropped event is worse than a duplicate one, so an unusable verdict must not
  // be read as "duplicate".
  it('treats an id Claude invented as no match', async () => {
    mockParse.mockResolvedValue({ parsed_output: { duplicate_of_id: 999 } });
    const result = await findDuplicate(
      { title: 'Band Concert', description: '' },
      [candidate(42, 'Volleyball Game')],
    );
    expect(result).toBeNull();
  });

  it('treats a missing parsed output as no match', async () => {
    mockParse.mockResolvedValue({ parsed_output: null });
    const result = await findDuplicate(
      { title: 'Band Concert', description: '' },
      [candidate(42, 'Volleyball Game')],
    );
    expect(result).toBeNull();
  });

  it('falls back to no match when the Claude call fails', async () => {
    mockParse.mockRejectedValue(new Error('API down'));
    const result = await findDuplicate(
      { title: 'Band Concert', description: '' },
      [candidate(42, 'Volleyball Game')],
    );
    expect(result).toBeNull();
  });
});
