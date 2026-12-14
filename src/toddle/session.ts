import { readFileSync, renameSync, rmSync, writeFileSync, chmodSync } from 'fs';
import { ToddleError } from './errors.js';

/** A saved Toddle sign-in: the Authorization header value the web app sends, and what it says. */
export interface ToddleSession {
  /** Sent as-is in the Authorization header. A live credential: never log it. */
  authorization: string;
  /** The parent's Toddle user id (the token's `id` claim). */
  userId: string;
  /** Toddle data region, e.g. "us-east-1"; it picks the API host. */
  region: string;
  expiresAt: Date;
}

const REGION = /^[a-z]{2}-[a-z]+-\d+$/;

/**
 * Check a pasted Authorization value and read the claims kid-cal needs from its JWT. The
 * signature is not verified — Toddle does that on every request; this only stops an obviously
 * wrong paste (a student's token, an expired one, something that is not a token at all).
 */
export function parseAuthorization(value: string, now: Date = new Date()): ToddleSession {
  const authorization = value.trim();
  const token = authorization.split(/\s+/).pop() ?? '';
  let claims: Record<string, unknown>;
  try {
    claims = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'));
  } catch {
    throw new ToddleError('auth');
  }

  const { id, ut, region, exp } = claims;
  if (
    typeof id !== 'string' || !id
    || ut !== 'parent'
    || typeof region !== 'string' || !REGION.test(region)
    || typeof exp !== 'number' || exp * 1000 <= now.getTime()
  ) {
    throw new ToddleError('auth');
  }
  return { authorization, userId: id, region, expiresAt: new Date(exp * 1000) };
}

/** The saved session, or a ToddleError('auth') when there is none usable. */
export function readSession(path: string, now: Date = new Date()): ToddleSession {
  let saved: unknown;
  try {
    saved = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new ToddleError('auth');
  }
  const authorization = (saved as { authorization?: unknown } | null)?.authorization;
  if (typeof authorization !== 'string') throw new ToddleError('auth');
  return parseAuthorization(authorization, now);
}

/**
 * Validate and save a sign-in, owner-only. Written to a temporary file and renamed into place,
 * so a failure never leaves a half-written or world-readable credential behind.
 */
export function saveSession(path: string, authorization: string, now: Date = new Date()): ToddleSession {
  const session = parseAuthorization(authorization, now);
  const tmp = `${path}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify({ authorization: session.authorization }), { mode: 0o600 });
    // `mode` only applies when the file is created; make sure a leftover temp file is tightened too.
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
  return session;
}
