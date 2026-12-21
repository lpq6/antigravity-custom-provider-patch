import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { migrateLegacyConversationModelKeys } from '../conversationIdentityMigration';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('legacy conversation model identity migration', () => {
  it('rewrites old and intermediate Neon keys in SQLite BLOB and TEXT fields inside a transaction', () => {
    const root = fs.mkdtempSync(path.join(tmpdir(), 'agy-conversation-migration-'));
    roots.push(root);
    const file = path.join(root, 'conversation.db');
    const database = new DatabaseSync(file);
    database.exec(`
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_payload BLOB, note TEXT);
      INSERT INTO steps VALUES (1, X'707265666978204d4f44454c5f504c414345484f4c4445525f4d343637', 'MODEL_PLACEHOLDER_M467');
    `);
    database.close();

    expect(migrateLegacyConversationModelKeys(root)).toMatchObject({
      filesScanned: 1,
      filesChanged: 1,
      replacements: 2,
    });
    const migrated = new DatabaseSync(file, { readOnly: true });
    const row = migrated.prepare('SELECT step_payload, note FROM steps WHERE idx = 1').get() as {
      step_payload: Uint8Array;
      note: string;
    };
    migrated.close();
    expect(Buffer.from(row.step_payload).toString('utf8')).toBe('prefix MODEL_PLACEHOLDER_M400');
    expect(row.note).toBe('MODEL_PLACEHOLDER_M400');
  });

  it('leaves databases without the legacy key untouched', () => {
    const root = fs.mkdtempSync(path.join(tmpdir(), 'agy-conversation-migration-'));
    roots.push(root);
    const file = path.join(root, 'conversation.db');
    const original = Buffer.from('native MODEL_PLACEHOLDER_M496');
    const database = new DatabaseSync(file);
    database.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, data BLOB)');
    database.prepare('INSERT INTO steps VALUES (?, ?)').run(1, original);
    database.close();

    expect(migrateLegacyConversationModelKeys(root)).toMatchObject({ filesScanned: 1, filesChanged: 0, replacements: 0 });
    const untouched = new DatabaseSync(file, { readOnly: true });
    const row = untouched.prepare('SELECT data FROM steps WHERE idx = 1').get() as { data: Uint8Array };
    untouched.close();
    expect(Buffer.from(row.data)).toEqual(original);
  });
});
