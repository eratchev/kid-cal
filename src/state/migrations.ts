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
