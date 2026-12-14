/**
 * `npm run toddle:token` — save a Toddle sign-in for the digest and check that it reads.
 *
 * Toddle's sign-in has a bot check, so the daemon cannot sign in by itself. Sign in at
 * web.toddleapp.com, copy the `authorization` request header of any `graphql` call from the
 * browser's developer tools, and paste it here. It is read from stdin rather than an argument
 * so it stays out of shell history, and only counts are printed.
 */
import { createInterface } from 'readline/promises';
import { formatInTimeZone } from 'date-fns-tz';
import { pathToFileURL } from 'url';
import { getConfig } from '../config.js';
import { ToddleClient } from './client.js';
import { ToddleError } from './errors.js';
import { saveSession } from './session.js';

/** How long the check read may take before giving up. */
const CHECK_TIMEOUT_MS = 2 * 60 * 1000;

/** Save `authorization` to `sessionPath`, read Toddle once with it, and describe the result. */
export async function saveAndCheckToken(authorization: string, sessionPath: string, timezone: string): Promise<string> {
  let session;
  try {
    session = saveSession(sessionPath, authorization);
  } catch (error) {
    if (error instanceof ToddleError) {
      return 'That does not look like a current Toddle parent sign-in — nothing was saved. '
        + 'Copy the whole `authorization` header value from a graphql request.';
    }
    throw error;
  }

  const expires = formatInTimeZone(session.expiresAt, timezone, 'd MMM yyyy');
  try {
    const { assignments } = await new ToddleClient(sessionPath).readAssignments(AbortSignal.timeout(CHECK_TIMEOUT_MS));
    const count = (status: string) => assignments.filter((a) => a.status === status).length;
    return `Saved. The sign-in is valid until ${expires}.\n`
      + `Toddle check: ${assignments.length} assignments — ${count('overdue')} overdue, `
      + `${count('pending')} pending, ${count('completed')} completed.`;
  } catch (error) {
    const code = error instanceof ToddleError ? error.code : 'unknown';
    return `Saved (valid until ${expires}), but reading Toddle with it failed: ${code}. `
      + 'The digest will report the same problem until it is fixed.';
  }
}

async function main(): Promise<void> {
  const config = getConfig();
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const authorization = await rl.question('Paste the Toddle authorization header value, then press Enter:\n');
  rl.close();
  console.log(await saveAndCheckToken(authorization, config.TODDLE_SESSION_PATH, config.TIMEZONE));
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error('Failed:', error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
