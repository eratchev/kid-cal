import { ImapFlow } from 'imapflow';
import type { FetchMessageObject } from 'imapflow';
import { getConfig } from '../config.js';
import { getLogger } from '../logger.js';

export interface RawEmail {
  uid: number;
  messageId: string;
  envelope: {
    from: Array<{ name?: string; address?: string }>;
    subject: string;
    date: Date;
  };
  source: Buffer;
}

/** imapflow 2 returns the raw header string when it cannot parse the Date header. */
function parseEnvelopeDate(value: Date | string | undefined): Date | undefined {
  if (value === undefined) return undefined;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

export class EmailPoller {
  private client: ImapFlow | null = null;
  private logger = getLogger();
  private config = getConfig();

  async connect(): Promise<void> {
    this.client = new ImapFlow({
      host: this.config.IMAP_HOST,
      port: this.config.IMAP_PORT,
      secure: true,
      auth: {
        user: this.config.IMAP_USER,
        pass: this.config.IMAP_PASSWORD,
      },
      logger: false, // Suppress imapflow's own logging
    });

    this.client.on('error', async (err: Error) => {
      this.logger.warn({ error: err }, 'IMAP connection error (will reconnect on next cycle)');
      try { await this.client?.logout(); } catch { /* ignore */ }
      this.client = null;
    });

    await this.client.connect();
    this.logger.info({ host: this.config.IMAP_HOST, user: this.config.IMAP_USER }, 'IMAP connected');
  }

  async fetchUnseen(): Promise<RawEmail[]> {
    if (!this.client) throw new Error('IMAP client not connected');

    const emails: RawEmail[] = [];
    const lock = await this.client.getMailboxLock('INBOX');

    try {
      // Fetch all UNSEEN messages
      const messages = this.client.fetch({ seen: false }, {
        uid: true,
        envelope: true,
        source: true,
      });

      for await (const msg of messages) {
        const envelope = msg.envelope;
        if (!envelope || !msg.source) {
          this.logger.warn({ uid: msg.uid }, 'Skipping message with missing envelope or source');
          continue;
        }

        const fromAddr = envelope.from?.[0];
        const date = parseEnvelopeDate(envelope.date);
        const messageId = envelope.messageId ||
          `${this.config.IMAP_USER}:${msg.uid}:${date?.toISOString() ?? 'unknown'}`;

        emails.push({
          uid: msg.uid,
          messageId,
          envelope: {
            from: envelope.from?.map((f: { name?: string; address?: string }) => ({
              name: f.name,
              address: f.address,
            })) ?? [],
            subject: envelope.subject ?? '(no subject)',
            date: date ?? new Date(),
          },
          source: msg.source,
        });

        this.logger.debug(
          { uid: msg.uid, from: fromAddr?.address, subject: envelope.subject },
          'Fetched email'
        );
      }

      this.logger.info({ count: emails.length }, 'Fetched unseen emails');
    } finally {
      lock.release();
    }

    return emails;
  }

  /**
   * Messages from `sender` that reached the mailbox at or after `since`, by the server's
   * arrival time (INTERNALDATE) rather than the sender-controlled Date header. Flags are
   * left untouched, like every other read here.
   */
  async fetchFromSince(sender: string, since: Date): Promise<RawEmail[]> {
    if (!this.client) throw new Error('IMAP client not connected');

    const emails: RawEmail[] = [];
    const lock = await this.client.getMailboxLock('INBOX');
    try {
      // IMAP SINCE matches whole days only, so the exact cut-off is applied below.
      const messages = this.client.fetch({ from: sender, since }, {
        uid: true,
        envelope: true,
        internalDate: true,
        source: true,
      });

      for await (const msg of messages) {
        const arrived = parseEnvelopeDate(msg.internalDate);
        if (!msg.envelope || !msg.source || !arrived || arrived < since) continue;
        emails.push({
          uid: msg.uid,
          messageId: msg.envelope.messageId || `${this.config.IMAP_USER}:${msg.uid}:${arrived.toISOString()}`,
          envelope: {
            from: msg.envelope.from?.map((f: { name?: string; address?: string }) => ({
              name: f.name,
              address: f.address,
            })) ?? [],
            subject: msg.envelope.subject ?? '(no subject)',
            date: arrived,
          },
          source: msg.source,
        });
      }
    } finally {
      lock.release();
    }
    return emails;
  }

  async disconnect(): Promise<void> {
    const client = this.client;
    if (!client) return;

    // Drop the reference before logging out: on a dead socket logout() throws, and
    // keeping the stale client would block the next cycle from reconnecting.
    this.client = null;
    await client.logout();
    this.logger.info('IMAP disconnected');
  }

  isConnected(): boolean {
    return this.client?.usable ?? false;
  }
}
