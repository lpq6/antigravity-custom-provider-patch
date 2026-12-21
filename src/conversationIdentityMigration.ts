import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const LEGACY_NEON_KEYS = [
  Buffer.from('MODEL_PLACEHOLDER_M467', 'utf8'),
  Buffer.from('MODEL_PLACEHOLDER_M465', 'utf8'),
  // M405 is an older alias whose canonical executor identity is M400.
  Buffer.from('MODEL_PLACEHOLDER_M405', 'utf8'),
];
const REGISTERED_NEON_KEY = Buffer.from('MODEL_PLACEHOLDER_M400', 'utf8');
const LEGACY_NEON_ENUMS = [1467, 1465, 1405];
const REGISTERED_NEON_ENUM = 1400;

interface ProtoField {
  fieldNum: number;
  wireType: number;
  value: number | Buffer;
}

export interface ConversationIdentityMigrationResult {
  directory: string;
  filesScanned: number;
  filesChanged: number;
  replacements: number;
  failures: string[];
}

type SqlRow = Record<string, unknown>;

function replaceBytes(source: Uint8Array): { value: Buffer; count: number } {
  const value = Buffer.from(source);
  let count = 0;
  for (const legacyKey of LEGACY_NEON_KEYS) {
    let offset = 0;
    while ((offset = value.indexOf(legacyKey, offset)) !== -1) {
      REGISTERED_NEON_KEY.copy(value, offset);
      offset += REGISTERED_NEON_KEY.length;
      count += 1;
    }
  }
  return { value, count };
}

function replaceText(value: string): { value: string; count: number } {
  let count = 0;
  let replaced = value;
  for (const legacyKey of [
    'MODEL_PLACEHOLDER_M467',
    'MODEL_PLACEHOLDER_M465',
    'MODEL_PLACEHOLDER_M405',
  ]) {
    const occurrences = replaced.split(legacyKey).length - 1;
    if (!occurrences) continue;
    replaced = replaced.split(legacyKey).join('MODEL_PLACEHOLDER_M400');
    count += occurrences;
  }
  return { value: replaced, count };
}

function encodeVarint(value: number): Buffer {
  const bytes: number[] = [];
  let current = value >>> 0;
  do {
    let byte = current & 0x7f;
    current >>>= 7;
    if (current) byte |= 0x80;
    bytes.push(byte);
  } while (current);
  return Buffer.from(bytes);
}

/**
 * Rewrites the legacy model enum inside Antigravity's protobuf BLOBs.
 * M467/M465/M405 and the registered M400 enum all use two-byte varints, so
 * this preserves SQLite page sizes and every surrounding protobuf offset.
 */
function replaceModelEnums(source: Uint8Array): { value: Buffer; count: number } {
  let count = 0;
  const visit = (bytes: Buffer, depth: number): Buffer => {
    if (depth > 12) return bytes;
    let fields: ProtoField[];
    try {
      fields = parseProtoFields(bytes);
    } catch {
      return bytes;
    }
    let changed = false;
    for (const field of fields) {
      if (field.wireType === 0 && LEGACY_NEON_ENUMS.includes(field.value as number)) {
        field.value = REGISTERED_NEON_ENUM;
        count += 1;
        changed = true;
      } else if (field.wireType === 2) {
        const nested = visit(field.value as Buffer, depth + 1);
        if (!nested.equals(field.value as Buffer)) {
          field.value = nested;
          changed = true;
        }
      }
    }
    return changed ? Buffer.concat(fields.map(encodeProtoField)) : bytes;
  };
  return { value: visit(Buffer.from(source), 0), count };
}

function parseVarint(bytes: Buffer, offset: number): { value: number; offset: number } {
  let value = 0;
  let shift = 0;
  while (offset < bytes.length) {
    const byte = bytes[offset++];
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return { value, offset };
    shift += 7;
    if (shift > 49) throw new Error('protobuf varint is too long');
  }
  throw new Error('truncated protobuf varint');
}

function parseProtoFields(bytes: Buffer): ProtoField[] {
  const fields: ProtoField[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    const tag = parseVarint(bytes, offset);
    offset = tag.offset;
    const fieldNum = Math.floor(tag.value / 8);
    const wireType = tag.value & 7;
    if (fieldNum <= 0) throw new Error('invalid protobuf field number');
    if (wireType === 0) {
      const value = parseVarint(bytes, offset);
      offset = value.offset;
      fields.push({ fieldNum, wireType, value: value.value });
    } else if (wireType === 2) {
      const length = parseVarint(bytes, offset);
      offset = length.offset;
      const end = offset + length.value;
      if (end > bytes.length) throw new Error('truncated protobuf bytes field');
      fields.push({ fieldNum, wireType, value: bytes.subarray(offset, end) });
      offset = end;
    } else if (wireType === 1 || wireType === 5) {
      const length = wireType === 1 ? 8 : 4;
      if (offset + length > bytes.length) throw new Error('truncated protobuf fixed field');
      fields.push({ fieldNum, wireType, value: bytes.subarray(offset, offset + length) });
      offset += length;
    } else {
      throw new Error(`unsupported protobuf wire type ${wireType}`);
    }
  }
  return fields;
}

function encodeProtoField(field: ProtoField): Buffer {
  const tag = encodeVarint(field.fieldNum * 8 + field.wireType);
  if (field.wireType === 0) return Buffer.concat([tag, encodeVarint(field.value as number)]);
  const value = field.value as Buffer;
  return Buffer.concat([tag, encodeVarint(value.length), value]);
}

function quoteIdentifier(value: string): string {
  return `"${value.split('"').join('""')}"`;
}

function isSqliteFile(filename: string): boolean {
  const fd = fs.openSync(filename, 'r');
  try {
    const header = Buffer.alloc(16);
    fs.readSync(fd, header, 0, header.length, 0);
    return header.toString('utf8') === 'SQLite format 3\0';
  } finally {
    fs.closeSync(fd);
  }
}

function migrateSqliteFile(filename: string): number {
  if (!isSqliteFile(filename)) return 0;

  // The Language Server keeps these files open while the app is running. Use
  // SQLite's transaction and busy timeout so the WAL and page cache stay
  // consistent; replacing the database file underneath SQLite loses writes.
  const database = new DatabaseSync(filename, { timeout: 3000 });
  try {
    database.exec('PRAGMA busy_timeout = 3000');
    const tables = database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>;
    let replacements = 0;
    database.exec('BEGIN IMMEDIATE');
    try {
      for (const table of tables) {
        const tableName = quoteIdentifier(table.name);
        const columns = database.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{
          name: string;
          type: string;
          pk: number;
        }>;
        const primaryKey = columns.filter((column) => column.pk > 0).sort((a, b) => a.pk - b.pk);
        if (!primaryKey.length) continue;
        const blobColumns = columns.filter((column) => {
          if (!/BLOB/i.test(column.type || '')) return false;
          return (
            (table.name === 'steps' && [
              'metadata',
              'error_details',
              'permissions',
              'task_details',
              'render_info',
              'step_payload',
            ].includes(column.name)) ||
            (table.name === 'executor_metadata' && column.name === 'data') ||
            (table.name === 'gen_metadata' && column.name === 'data') ||
            (table.name === 'parent_references' && column.name === 'data') ||
            (table.name === 'trajectory_metadata_blob' && column.name === 'data')
          );
        });
        const textColumns = columns.filter((column) => /TEXT|CHAR|CLOB/i.test(column.type || ''));
        const candidateColumns = [...textColumns, ...blobColumns];
        if (!candidateColumns.length) continue;

        const rows = database.prepare(`SELECT * FROM ${tableName}`).all() as SqlRow[];
        for (const row of rows) {
          const changed = new Map<string, Buffer | string>();
          for (const column of candidateColumns) {
            const value = row[column.name];
            if (value instanceof Uint8Array) {
              const textReplaced = replaceBytes(value);
              const enumReplaced = replaceModelEnums(textReplaced.value);
              if (textReplaced.count || enumReplaced.count) {
                changed.set(column.name, enumReplaced.value);
                replacements += textReplaced.count + enumReplaced.count;
              }
            } else if (typeof value === 'string') {
              const replaced = replaceText(value);
              if (replaced.count) {
                changed.set(column.name, replaced.value);
                replacements += replaced.count;
              }
            }
          }
          if (!changed.size) continue;
          const setClause = [...changed.keys()].map((column) => `${quoteIdentifier(column)} = ?`).join(', ');
          const whereClause = primaryKey.map((column) => `${quoteIdentifier(column.name)} = ?`).join(' AND ');
          const values = [...changed.values(), ...primaryKey.map((column) => row[column.name])];
          database.prepare(`UPDATE ${tableName} SET ${setClause} WHERE ${whereClause}`).run(...(values as any[]));
        }
      }
      database.exec('COMMIT');
    } catch (error) {
      try {
        database.exec('ROLLBACK');
      } catch {
        // Preserve the original database error.
      }
      throw error;
    }
    return replacements;
  } finally {
    database.close();
  }
}

/**
 * Some Antigravity builds create trajectory databases with a page layout that
 * the bundled Node SQLite reader rejects even though the vendor Language Server
 * opens them successfully. The legacy and native keys have identical byte
 * lengths, so a startup-only byte migration preserves every SQLite page and
 * protobuf field while removing the stale executor identity.
 */
function migrateOpaqueFile(filename: string): number {
  const source = fs.readFileSync(filename);
  let replacements = 0;
  for (const legacyKey of LEGACY_NEON_KEYS) {
    let offset = 0;
    while ((offset = source.indexOf(legacyKey, offset)) !== -1) {
      REGISTERED_NEON_KEY.copy(source, offset);
      offset += REGISTERED_NEON_KEY.length;
      replacements += 1;
    }
  }
  const rewritten = replaceModelEnums(source);
  if (rewritten.count) {
    rewritten.value.copy(source);
    replacements += rewritten.count;
  }
  if (!replacements) return 0;

  const temporary = `${filename}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(temporary, source, { flag: 'wx' });
    fs.renameSync(temporary, filename);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
  return replacements;
}

/**
 * Migrate persisted Antigravity conversations before the Language Server
 * opens them and immediately before a revert. RevertToCascadeStep only
 * carries a cascade ID and step index; the executor model key is loaded from
 * the conversation database. M467, M465, and the old M405 alias are rewritten
 * to M400, which is the canonical custom Neon executor identity.
 */
export function migrateLegacyConversationModelKeys(
  directory = path.join(os.homedir(), '.gemini', 'antigravity', 'conversations'),
  allowOpaqueFallback = false,
): ConversationIdentityMigrationResult {
  const result: ConversationIdentityMigrationResult = {
    directory,
    filesScanned: 0,
    filesChanged: 0,
    replacements: 0,
    failures: [],
  };
  if (!fs.existsSync(directory)) return result;

  const files = fs
    .readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.db'))
    .map((entry) => path.join(directory, entry.name));

  for (const filename of files) {
    result.filesScanned += 1;
    try {
      let replacements = 0;
      try {
        replacements = migrateSqliteFile(filename);
      } catch (error) {
        if (!allowOpaqueFallback) throw error;
        replacements = migrateOpaqueFile(filename);
      }
      if (allowOpaqueFallback && replacements === 0) replacements = migrateOpaqueFile(filename);
      if (replacements > 0) {
        result.filesChanged += 1;
        result.replacements += replacements;
      }
    } catch (error) {
      result.failures.push(`${path.basename(filename)}: ${(error as Error).message}`);
    }
  }
  return result;
}
