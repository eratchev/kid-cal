import { google } from 'googleapis';
import { getConfig } from '../config.js';

/** Upper bound on a single Calendar API request; gaxios otherwise waits indefinitely. */
const REQUEST_TIMEOUT_MS = 30_000;

let _calendarClient: ReturnType<typeof google.calendar> | null = null;

export function getCalendarClient() {
  if (!_calendarClient) {
    const config = getConfig();

    const auth = new google.auth.JWT({
      email: config.GOOGLE_SERVICE_ACCOUNT_EMAIL,
      key: config.GOOGLE_PRIVATE_KEY,
      scopes: ['https://www.googleapis.com/auth/calendar'],
    });

    // retry: false — calendar writes are wrapped in withRetry, and googleapis' own retries
    // (on by default for idempotent requests) would multiply with it.
    _calendarClient = google.calendar({ version: 'v3', auth, timeout: REQUEST_TIMEOUT_MS, retry: false });
  }
  return _calendarClient;
}
