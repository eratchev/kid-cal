import { describe, it, expect, vi } from 'vitest';
import Database from 'better-sqlite3';

vi.mock('../../src/config.js', () => ({
  getConfig: () => ({
    DB_PATH: ':memory:',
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

import { initializeSchema } from '../../src/state/database.js';
import { runMigrations } from '../../src/state/migrations.js';

/** A database at schema version 2, i.e. before the Telegram feedback tables existed. */
function makeV2Database(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE schema_version (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE processed_emails (
      message_id TEXT PRIMARY KEY,
      "from" TEXT NOT NULL,
      subject TEXT NOT NULL,
      processed_at TEXT NOT NULL DEFAULT (datetime('now')),
      status TEXT NOT NULL CHECK (status IN ('success', 'failed')),
      error_message TEXT,
      event_count INTEGER NOT NULL DEFAULT 0,
      action_item_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email_message_id TEXT NOT NULL REFERENCES processed_emails(message_id),
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      start_date TEXT NOT NULL,
      end_date TEXT,
      all_day INTEGER NOT NULL DEFAULT 0,
      location TEXT,
      calendar_event_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE action_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email_message_id TEXT NOT NULL REFERENCES processed_emails(message_id),
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      deadline TEXT,
      priority TEXT NOT NULL CHECK (priority IN ('high', 'medium', 'low')) DEFAULT 'medium',
      calendar_event_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE sent_reminders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id INTEGER REFERENCES events(id),
      action_item_id INTEGER REFERENCES action_items(id),
      reminder_type TEXT NOT NULL,
      sent_at TEXT NOT NULL DEFAULT (datetime('now')),
      notification_sid TEXT
    );
    INSERT INTO schema_version (version) VALUES (1);
    INSERT INTO schema_version (version) VALUES (2);
  `);
  return db;
}

describe('runMigrations', () => {
  it('brings a fresh database to the latest version', () => {
    const db = new Database(':memory:');
    initializeSchema(db);

        runMigrations(db);

    const version = db.prepare('SELECT MAX(version) as version FROM schema_version').get() as { version: number };
    expect(version.version).toBe(6);

    db.close();
  });

  it('is idempotent when run multiple times', () => {
    const db = new Database(':memory:');
    initializeSchema(db);

    runMigrations(db);
    runMigrations(db);

    const version = db.prepare('SELECT MAX(version) as version FROM schema_version').get() as { version: number };
    expect(version.version).toBe(6);

    db.close();
  });
});

function columns(db: Database.Database, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[])
    .map((c) => c.name);
}

describe('migration 3 — Telegram feedback', () => {
  it('upgrades a version 2 database in place', () => {
    const db = makeV2Database();

    runMigrations(db);

    expect(columns(db, 'events')).toContain('dismissed_at');
    expect(columns(db, 'action_items')).toContain('dismissed_at');
    expect(columns(db, 'extraction_rules')).toContain('rule');
    expect(columns(db, 'feedback')).toContain('telegram_update_id');
    expect(columns(db, 'app_state')).toContain('value');

    db.close();
  });

  it('preserves existing rows, leaving them undismissed', () => {
    const db = makeV2Database();
    db.prepare(`
      INSERT INTO processed_emails (message_id, "from", subject, status) VALUES ('m1', 'a@b.c', 'S', 'success')
    `).run();
    db.prepare(`
      INSERT INTO events (email_message_id, title, start_date) VALUES ('m1', 'Picture Day', '2026-11-03T08:00:00')
    `).run();

    runMigrations(db);

    const row = db.prepare('SELECT title, dismissed_at FROM events').get() as
      { title: string; dismissed_at: string | null };
    expect(row).toEqual({ title: 'Picture Day', dismissed_at: null });

    db.close();
  });
});

describe('migration 4 — email retry attempts', () => {
  it('adds attempt_count', () => {
    const db = makeV2Database();

    runMigrations(db);

    expect(columns(db, 'processed_emails')).toContain('attempt_count');

    db.close();
  });

  it('counts an existing row as one attempt', () => {
    const db = makeV2Database();
    db.prepare(`
      INSERT INTO processed_emails (message_id, "from", subject, status) VALUES ('m1', 'a@b.c', 'S', 'failed')
    `).run();

    runMigrations(db);

    const row = db.prepare('SELECT attempt_count FROM processed_emails').get() as { attempt_count: number };
    expect(row.attempt_count).toBe(1);

    db.close();
  });
});

describe('migration 5 — Toddle digest', () => {
  it('adds the Toddle tables to an existing database', () => {
    const db = makeV2Database();

    runMigrations(db);

    expect(columns(db, 'toddle_items')).toEqual(expect.arrayContaining(
      ['toddle_id', 'last_status', 'first_seen_overdue_at', 'dismissed_at'],
    ));
    expect(columns(db, 'toddle_messages')).toContain('telegram_message_id');
    expect(columns(db, 'toddle_message_numbers')).toEqual(expect.arrayContaining(['number', 'ref']));
    expect(columns(db, 'toddle_rules')).toEqual(expect.arrayContaining(['type', 'value', 'removed_at']));
    const version = db.prepare('SELECT MAX(version) as version FROM schema_version').get() as
      { version: number };
    expect(version.version).toBe(6);

    db.close();
  });
});

describe('migration 6 — Toddle grade fingerprints', () => {
  it('adds the grade fingerprint table to an existing database', () => {
    const db = makeV2Database();

    runMigrations(db);

    expect(columns(db, 'toddle_grades')).toEqual(expect.arrayContaining(['toddle_id', 'fingerprint', 'announced_at']));
    db.close();
  });
});
