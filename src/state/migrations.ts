import type Database from 'better-sqlite3';
import { getLogger } from '../logger.js';

interface Migration {
  version: number;
  description: string;
  up: (db: Database.Database) => void;
}

const migrations: Migration[] = [
  // Version 1 is the initial schema created in database.ts
  {
    version: 2,
    description: 'Rename twilio_message_sid to notification_sid in sent_reminders',
    up: (db) => {
      db.exec('ALTER TABLE sent_reminders RENAME COLUMN twilio_message_sid TO notification_sid');
    },
  },
  {
    version: 3,
    description: 'Add Telegram feedback: dismissals, learned extraction rules, update offset',
    up: (db) => {
      db.exec(`
        ALTER TABLE events ADD COLUMN dismissed_at TEXT;
        ALTER TABLE action_items ADD COLUMN dismissed_at TEXT;

        CREATE TABLE IF NOT EXISTS extraction_rules (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          rule TEXT NOT NULL UNIQUE,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        CREATE TABLE IF NOT EXISTS feedback (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          telegram_update_id INTEGER NOT NULL UNIQUE,
          event_id INTEGER REFERENCES events(id),
          action_item_id INTEGER REFERENCES action_items(id),
          text TEXT NOT NULL,
          dismissed INTEGER NOT NULL DEFAULT 0,
          rule TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        CREATE TABLE IF NOT EXISTS app_state (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_sent_reminders_sid ON sent_reminders(notification_sid);
      `);
    },
  },
  {
    version: 4,
    description: 'Count processing attempts so failed emails are retried a bounded number of times',
    up: (db) => {
      db.exec('ALTER TABLE processed_emails ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 1');
    },
  },
  {
    version: 5,
    description: 'Add Toddle overdue digest: item history, sent digests and rule lists, relax rules',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS toddle_items (
          toddle_id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          class_name TEXT NOT NULL,
          last_status TEXT NOT NULL CHECK (last_status IN ('pending', 'overdue', 'completed')),
          first_seen_overdue_at TEXT,
          dismissed_at TEXT
        );

        -- Telegram messages the parent can reply to: digests and rule lists.
        CREATE TABLE IF NOT EXISTS toddle_messages (
          telegram_message_id TEXT PRIMARY KEY,
          type TEXT NOT NULL CHECK (type IN ('digest', 'rules')),
          sent_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        -- The numbers shown in a message: a Toddle assignment id (digest) or rule id (rules).
        CREATE TABLE IF NOT EXISTS toddle_message_numbers (
          telegram_message_id TEXT NOT NULL REFERENCES toddle_messages(telegram_message_id),
          number INTEGER NOT NULL,
          ref TEXT NOT NULL,
          PRIMARY KEY (telegram_message_id, number)
        );

        -- Kept apart from extraction_rules, which shape email extraction.
        CREATE TABLE IF NOT EXISTS toddle_rules (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          type TEXT NOT NULL CHECK (type IN ('class', 'kind', 'min_days')),
          value TEXT NOT NULL,
          source_text TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          removed_at TEXT
        );
      `);
    },
  },
  {
    version: 6,
    description: 'Add Toddle grade fingerprints: what was last announced per graded item',
    up: (db) => {
      // A hash of each item's levels and comment, to spot changes (see toddle/grades.ts). Not a
      // privacy control: with levels 1–8, an uncommented grade can be recovered from it.
      db.exec(`
        CREATE TABLE IF NOT EXISTS toddle_grades (
          toddle_id TEXT PRIMARY KEY,
          fingerprint TEXT NOT NULL,
          announced_at TEXT NOT NULL
        );
      `);
    },
  },
];

export function runMigrations(db: Database.Database): void {
  const logger = getLogger();

  const currentVersion = db.prepare(
    'SELECT MAX(version) as version FROM schema_version'
  ).get() as { version: number } | undefined;

  const current = currentVersion?.version ?? 0;

  const pending = migrations.filter((m) => m.version > current);
  if (pending.length === 0) {
    logger.debug('No pending migrations');
    return;
  }

  for (const migration of pending) {
    logger.info({ version: migration.version, description: migration.description }, 'Running migration');
    db.transaction(() => {
      migration.up(db);
      db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(migration.version);
    })();
  }

  logger.info({ migrationsRun: pending.length }, 'Migrations complete');
}
