import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { z } from 'zod';
import { getConfig } from '../config.js';
import { getLogger } from '../logger.js';
import type { FeedbackTarget, FeedbackVerdict } from '../types.js';

const verdictSchema = z.object({
  dismiss: z
    .boolean()
    .describe('True if this item should be removed from the calendar and no longer reminded about'),
  rule: z
    .string()
    .nullable()
    .describe(
      'A durable, generally-worded instruction for extracting future emails, or null if the feedback only concerns this one item',
    ),
  reply: z.string().describe('One short sentence confirming to the parent what was done'),
});

let _client: Anthropic | null = null;

function getClient(): Anthropic {
  if (!_client) {
    _client = new Anthropic({ apiKey: getConfig().ANTHROPIC_API_KEY });
  }
  return _client;
}

const SYSTEM_PROMPT = `You interpret a parent's short reply to a school-calendar reminder and decide what the system should do.

Set "dismiss" to true when the reply says the item does not belong on the calendar or no longer needs attention — it is irrelevant, for the wrong child or grade, a duplicate of something else, already done, or cancelled. Set it to false when the reply only asks a question, adds a note, or reports something the system cannot fix by removing the item.

Set "rule" to a durable instruction ONLY when the reply states something that will hold for future emails too — a standing fact about this family or what they care about. Write it as a general instruction, never naming this specific item, for example "The child is in grade 6; skip events for grade 7" or "Skip sports events for teams the child is not on". Set it to null for one-off corrections, where nothing generalises.

Be conservative with rules: a rule shapes every future extraction, so invent one only when the parent has clearly stated a lasting preference.

"reply" is one short sentence, plain text, no markdown, confirming what you did.`;

function buildUserPrompt(text: string, target: FeedbackTarget): string {
  return `The parent replied to a reminder about this ${target.kind === 'event' ? 'event' : 'action item'}:
Title: ${target.title}
Date: ${target.date ?? 'none'}

Their reply:
${text}`;
}

/**
 * Decide what a reply asks for, or null if Claude could not be reached.
 *
 * A null verdict leaves the item untouched; the caller tells the parent it did not
 * understand, so a failure here can never silently delete something.
 */
export async function classifyFeedback(
  text: string,
  target: FeedbackTarget,
): Promise<FeedbackVerdict | null> {
  const config = getConfig();
  const logger = getLogger();

  try {
    const message = await getClient().messages.parse({
      model: config.CLAUDE_MODEL,
      max_tokens: 512,
      system: SYSTEM_PROMPT,
      messages: [{ role: 'user', content: buildUserPrompt(text, target) }],
      output_config: { format: zodOutputFormat(verdictSchema) },
    });

    const verdict = message.parsed_output;
    if (!verdict) {
      logger.warn({ text, target }, 'Feedback classification returned no parsed output');
      return null;
    }

    logger.info(
      { text, title: target.title, dismiss: verdict.dismiss, rule: verdict.rule },
      'Classified feedback',
    );
    return verdict;
  } catch (error) {
    logger.error({ error, text, title: target.title }, 'Failed to classify feedback');
    return null;
  }
}
