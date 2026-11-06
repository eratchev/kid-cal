import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { z } from 'zod';
import { getConfig } from '../config.js';
import { getLogger } from '../logger.js';

/**
 * The shape both StoredEvent and StoredActionItem already satisfy. Dedup only ever needs
 * an identity and the text a human would compare.
 */
export interface DuplicateCandidate {
  id: number;
  title: string;
  description: string;
}

/** Words that carry no identifying weight in a school event title. */
const STOPWORDS = new Set([
  'for', 'the', 'and', 'with', 'from', 'our', 'your', 'all',
  'this', 'that', 'into', 'about', 'any',
]);

/** Lowercase and drop everything that is not a letter or digit, spacing included. */
function squash(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** The words of a title that actually identify it. */
function significantWords(title: string): Set<string> {
  const words = title
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 2 && !STOPWORDS.has(w));
  return new Set(words);
}

function isSubset(inner: Set<string>, outer: Set<string>): boolean {
  for (const word of inner) {
    if (!outer.has(word)) return false;
  }
  return true;
}

/**
 * Whether two titles name the same thing, judged on wording alone.
 *
 * Deliberately strict: it only collapses titles that differ in punctuation/spacing, or
 * where one title's identifying words are all present in the other. The school re-announces
 * the same event with extra qualifiers ("Principal's Coffee" → "Principal's Coffee for
 * Parents in Grades 6-8"), which this catches, while same-day siblings that differ by a
 * single distinguishing word ("6 Red" vs "6 Blue" volleyball) stay distinct. Rewordings
 * that share no vocabulary are left for Claude in `findDuplicate`.
 */
export function isSameTitle(a: string, b: string): boolean {
  if (squash(a) === squash(b)) return squash(a).length > 0;

  const wordsA = significantWords(a);
  const wordsB = significantWords(b);
  if (wordsA.size === 0 || wordsB.size === 0) return false;

  return wordsA.size <= wordsB.size ? isSubset(wordsA, wordsB) : isSubset(wordsB, wordsA);
}

const duplicateVerdictSchema = z.object({
  duplicate_of_id: z
    .number()
    .nullable()
    .describe('The id of the candidate describing the same real-world item, or null if none do'),
});

let _client: Anthropic | null = null;

function getClient(): Anthropic {
  if (!_client) {
    _client = new Anthropic({ apiKey: getConfig().ANTHROPIC_API_KEY });
  }
  return _client;
}

const SYSTEM_PROMPT = `You decide whether a newly extracted school calendar item duplicates one already saved.

All candidates are already known to fall on the same date as the new item, so judge identity only.

Two entries are the same real-world item when a parent would want exactly one of them on their calendar — schools re-announce the same event across newsletters and reminder emails, reworded each time.

They are DIFFERENT items when they are genuinely separate things that merely share a date, such as:
- two sessions of the same activity (an in-person meeting and a Zoom meeting, a morning and an evening performance)
- two games, classes, or groups distinguished by team, colour, or section
- a parent task versus the event the task is about

Answer with the id of the candidate the new item duplicates, or null if it duplicates none of them.`;

function buildUserPrompt(
  incoming: { title: string; description: string },
  candidates: DuplicateCandidate[],
): string {
  const list = candidates
    .map((c) => `- id ${c.id}: ${c.title}${c.description ? ` — ${c.description}` : ''}`)
    .join('\n');

  return `New item:
${incoming.title}${incoming.description ? ` — ${incoming.description}` : ''}

Already saved on the same date:
${list}`;
}

/**
 * Find the already-saved item that `incoming` duplicates, or null if it is new.
 *
 * `candidates` must already be narrowed to the same date. Cheap title comparison runs first
 * so the common case costs no API call; Claude is consulted only for same-date items whose
 * wording diverges. A failed or unusable verdict is read as "not a duplicate" — a dropped
 * event is worse than a duplicated one.
 */
export async function findDuplicate<T extends DuplicateCandidate>(
  incoming: { title: string; description: string },
  candidates: T[],
): Promise<T | null> {
  if (candidates.length === 0) return null;

  const logger = getLogger();

  const byTitle = candidates.find((c) => isSameTitle(incoming.title, c.title));
  if (byTitle) {
    logger.info(
      { title: incoming.title, matchedTitle: byTitle.title, matchedId: byTitle.id },
      'Duplicate matched on title',
    );
    return byTitle;
  }

  const config = getConfig();

  try {
    const message = await getClient().messages.parse({
      model: config.CLAUDE_MODEL,
      max_tokens: 256,
      system: SYSTEM_PROMPT,
      messages: [{ role: 'user', content: buildUserPrompt(incoming, candidates) }],
      output_config: { format: zodOutputFormat(duplicateVerdictSchema) },
    });

    const verdictId = message.parsed_output?.duplicate_of_id ?? null;
    if (verdictId === null) return null;

    const matched = candidates.find((c) => c.id === verdictId);
    if (!matched) {
      logger.warn(
        { title: incoming.title, verdictId, candidateIds: candidates.map((c) => c.id) },
        'Claude named an id that is not a candidate — treating as not a duplicate',
      );
      return null;
    }

    logger.info(
      { title: incoming.title, matchedTitle: matched.title, matchedId: matched.id },
      'Duplicate matched by Claude',
    );
    return matched;
  } catch (error) {
    logger.warn(
      { error, title: incoming.title, candidateCount: candidates.length },
      'Duplicate check failed — treating as not a duplicate',
    );
    return null;
  }
}
