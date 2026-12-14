import { getConfig } from '../config.js';
import type { ToddleReader } from './runner.js';

/**
 * The Toddle reader the daemon uses, or null when the digest is not enabled.
 *
 * The real reader is built once the discovery spike (U1) has pinned down how Toddle signs in
 * and serves assignments; until then enabling the digest is refused at start-up.
 */
export function createToddleReader(): ToddleReader | null {
  if (!getConfig().TODDLE_ENABLED) return null;
  throw new Error('TODDLE_ENABLED=true, but the Toddle reader is not implemented yet');
}
