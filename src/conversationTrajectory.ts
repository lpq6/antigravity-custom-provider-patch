import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface LocalConversationRevertResult {
  databasePath: string;
  requestedStepIndex: number | undefined;
  targetStepIndex: number;
  removedSteps: number;
  removedExecutorMetadata: number;
  removedGenerationMetadata: number;
  removedParentReferences: number;
}

export interface StaleConversationRepairResult {
  databasePath: string;
  targetStepIndex: number;
  removedSteps: number;
  updatedGenerationMetadata: number;
}

interface StepRow {
  idx: number;
  status?: number | null;
  metadata?: Uint8Array | string | null;
  error_details?: Uint8Array | string | null;
  task_details?: Uint8Array | string | null;
  render_info?: Uint8Array | string | null;
  step_payload?: Uint8Array | string | null;
}

const INDEXED_TRAJECTORY_TABLES = ['steps', 'executor_metadata', 'gen_metadata', 'parent_references'];
const EXECUTOR_FAILURE_MARKERS = [
  'Agent execution terminated due to error',
  'failed to construct executor',
  'unknown model key',
  'model not found',
  'No configured model is currently available',
  'Google API request timed out',
  'api key is required for Google AI backend',
  'Invalid model configuration:',
];

function quoteIdentifier(value: string): string {
  return `"${value.split('"').join('""')}"`;
}

function safeCascadeId(cascadeId: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(cascadeId);
}

function defaultDirectory(): string {
  return path.join(os.homedir(), '.gemini', 'antigravity', 'conversations');
}

function locateConversationDatabase(cascadeId: string, directory: string): string | undefined {
  if (!safeCascadeId(cascadeId) || !fs.existsSync(directory)) return undefined;
  const direct = path.join(directory, `${cascadeId}.db`);
  if (fs.existsSync(direct)) return direct;

  const idBytes = Buffer.from(cascadeId, 'utf8');
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.db')) continue;
    const candidate = path.join(directory, entry.name);
    try {
      if (fs.readFileSync(candidate).includes(idBytes)) return candidate;
    } catch {
      // A database can be temporarily locked while the Language Server is writing it.
    }
  }
  return undefined;
}

function blobText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8');
  return '';
}

function isExecutorFailure(row: StepRow): boolean {
  const text = [row.metadata, row.error_details, row.task_details, row.render_info, row.step_payload]
    .map(blobText)
    .join('\n');
  return EXECUTOR_FAILURE_MARKERS.some((marker) => text.includes(marker));
}

function tableExists(database: DatabaseSync, table: string): boolean {
  const row = database
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { present?: number } | undefined;
  return row?.present === 1;
}

function countRowsAfter(database: DatabaseSync, table: string, targetStepIndex: number): number {
  if (!tableExists(database, table)) return 0;
  const row = database
    .prepare(`SELECT COUNT(*) AS count FROM ${quoteIdentifier(table)} WHERE idx > ?`)
    .get(targetStepIndex) as { count?: number } | undefined;
  return Number(row?.count || 0);
}

function rewriteLastStepIndex(value: Uint8Array, targetStepIndex: number): Buffer | undefined {
  const source = Buffer.from(value);
  const key = Buffer.from('last_step_index', 'utf8');
  const replacement = Buffer.from(String(Math.max(0, Math.trunc(targetStepIndex))), 'ascii');
  const matches: Array<{ lengthOffset: number; valueOffset: number; length: number }> = [];
  let offset = 0;
  while ((offset = source.indexOf(key, offset)) !== -1) {
    const tagOffset = offset + key.length;
    if (source[tagOffset] !== 0x12) {
      offset += key.length;
      continue;
    }
    const length = source[tagOffset + 1];
    const valueOffset = tagOffset + 2;
    const valueEnd = valueOffset + length;
    if (valueEnd > source.length) {
      offset += key.length;
      continue;
    }
    const current = source.subarray(valueOffset, valueEnd);
    if (!/^\d+$/.test(current.toString('ascii'))) {
      offset += key.length;
      continue;
    }
    matches.push({ lengthOffset: tagOffset + 1, valueOffset, length });
    offset = valueEnd;
  }
  if (!matches.length) return undefined;

  let rewritten = source;
  // Process from the end so changing one value length cannot invalidate the
  // offsets of matches that still need to be rewritten.
  for (let index = matches.length - 1; index >= 0; index--) {
    const match = matches[index];
    rewritten = Buffer.concat([
      rewritten.subarray(0, match.lengthOffset),
      Buffer.from([replacement.length]),
      replacement,
      rewritten.subarray(match.valueOffset + match.length),
    ]);
  }
  return rewritten;
}

function repairStaleConversationFile(filename: string): StaleConversationRepairResult | undefined {
  const database = new DatabaseSync(filename, { timeout: 3000 });
  try {
    database.exec('PRAGMA busy_timeout = 3000');
    if (!tableExists(database, 'steps')) return undefined;
    const rows = database
      .prepare(
        'SELECT idx, status, metadata, error_details, task_details, render_info, step_payload FROM steps ORDER BY idx',
      )
      .all() as unknown as StepRow[];
    const lastRow = rows[rows.length - 1];
    const hasCanceledTail = Number(lastRow?.status) === 6;
    const hasExecutorFailureTail = Number(lastRow?.status) === 3 && !!lastRow && isExecutorFailure(lastRow);
    if (!rows.length || (!hasCanceledTail && !hasExecutorFailureTail)) return undefined;

    // A canceled or failed executor/tool tail is never a valid completed
    // conversation state. Remove only the contiguous recoverable suffix and
    // keep the last completed user/model step available for the native history
    // renderer. Failed tails are the persisted form of the generic retry page
    // shown after custom-provider execution errors.
    // `idx` is a database key and is not guaranteed to be a dense array
    // position. The native client can leave gaps after failed tool attempts,
    // so inspect rows by array position and only use `idx` for the SQL cutoff.
    let rowIndex = rows.length - 1;
    while (
      rowIndex >= 0 &&
      (Number(rows[rowIndex]?.status) === 6 ||
        (Number(rows[rowIndex]?.status) === 3 && isExecutorFailure(rows[rowIndex])))
    ) {
      rowIndex -= 1;
    }
    const actualTarget = rowIndex >= 0 ? Number(rows[rowIndex].idx) : -1;
    const removedSteps = countRowsAfter(database, 'steps', actualTarget);
    if (!removedSteps) return undefined;

    let updatedGenerationMetadata = 0;
    database.exec('BEGIN IMMEDIATE');
    try {
      for (const table of INDEXED_TRAJECTORY_TABLES) {
        if (!tableExists(database, table)) continue;
        database.prepare(`DELETE FROM ${quoteIdentifier(table)} WHERE idx > ?`).run(actualTarget);
      }

      if (tableExists(database, 'gen_metadata')) {
        const latest = database
          .prepare('SELECT idx, data FROM gen_metadata ORDER BY idx DESC LIMIT 1')
          .get() as { idx?: number; data?: Uint8Array | string | null } | undefined;
        if (latest?.idx !== undefined && latest.data instanceof Uint8Array) {
          const rewritten = rewriteLastStepIndex(latest.data, actualTarget);
          if (rewritten && !rewritten.equals(Buffer.from(latest.data))) {
            database.prepare('UPDATE gen_metadata SET data = ? WHERE idx = ?').run(rewritten, latest.idx);
            updatedGenerationMetadata = 1;
          }
        }
      }
      database.exec('COMMIT');
    } catch (error) {
      try {
        database.exec('ROLLBACK');
      } catch {
        // Preserve the original transaction error.
      }
      throw error;
    }

    return {
      databasePath: filename,
      targetStepIndex: actualTarget,
      removedSteps,
      updatedGenerationMetadata,
    };
  } finally {
    database.close();
  }
}

/**
 * Repairs databases left with a canceled tool/executor suffix after a native
 * client restart. The Language Server is started after the proxy, so this
 * runs before its SQLite handles are opened.
 */
export function repairStaleConversationTrajectories(
  directory = defaultDirectory(),
): { filesScanned: number; filesChanged: number; repairs: StaleConversationRepairResult[]; failures: string[] } {
  const result = { filesScanned: 0, filesChanged: 0, repairs: [] as StaleConversationRepairResult[], failures: [] as string[] };
  if (!fs.existsSync(directory)) return result;
  const files = fs
    .readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.db'))
    .map((entry) => path.join(directory, entry.name));
  for (const filename of files) {
    result.filesScanned += 1;
    try {
      const repair = repairStaleConversationFile(filename);
      if (repair) {
        result.filesChanged += 1;
        result.repairs.push(repair);
      }
    } catch (error) {
      result.failures.push(`${path.basename(filename)}: ${(error as Error).message}`);
    }
  }
  return result;
}

/**
 * Applies the trajectory-only part of RevertToCascadeStep for recovery tools.
 * The normal native Undo path forwards conversation_only to the Language
 * Server so its in-memory cascade state and SQLite trajectory change together.
 */
export function revertLocalConversation(
  cascadeId: string,
  requestedStepIndex: number | undefined,
  directory = defaultDirectory(),
): LocalConversationRevertResult {
  const databasePath = locateConversationDatabase(cascadeId, directory);
  if (!databasePath) throw new Error(`conversation database not found for ${cascadeId}`);

  const database = new DatabaseSync(databasePath, { timeout: 3000 });
  try {
    database.exec('PRAGMA busy_timeout = 3000');
    if (!tableExists(database, 'steps')) throw new Error('conversation database has no steps table');

    const rows = database
      .prepare(
        'SELECT idx, status, metadata, error_details, task_details, render_info, step_payload FROM steps ORDER BY idx',
      )
      .all() as unknown as StepRow[];
    const maxStepIndex = rows.length ? Math.max(...rows.map((row) => Number(row.idx))) : -1;

    let targetStepIndex = requestedStepIndex;
    if (targetStepIndex === undefined || targetStepIndex === -1) {
      // Native Undo sends -1 for the current point. Repeated failed custom
      // executor attempts are synthetic tail steps; keep the last real step.
      let firstFailureIndex: number | undefined;
      for (const row of rows) {
        if (isExecutorFailure(row)) {
          firstFailureIndex = Number(row.idx);
          break;
        }
      }
      targetStepIndex = firstFailureIndex === undefined ? maxStepIndex : firstFailureIndex - 1;
    }
    targetStepIndex = Math.max(-1, Math.min(maxStepIndex, Math.trunc(targetStepIndex)));

    const removedSteps = countRowsAfter(database, 'steps', targetStepIndex);
    const removedExecutorMetadata = countRowsAfter(database, 'executor_metadata', targetStepIndex);
    const removedGenerationMetadata = countRowsAfter(database, 'gen_metadata', targetStepIndex);
    const removedParentReferences = countRowsAfter(database, 'parent_references', targetStepIndex);

    database.exec('BEGIN IMMEDIATE');
    try {
      for (const table of INDEXED_TRAJECTORY_TABLES) {
        if (!tableExists(database, table)) continue;
        database.prepare(`DELETE FROM ${quoteIdentifier(table)} WHERE idx > ?`).run(targetStepIndex);
      }
      database.exec('COMMIT');
    } catch (error) {
      try {
        database.exec('ROLLBACK');
      } catch {
        // Preserve the original transaction error.
      }
      throw error;
    }

    return {
      databasePath,
      requestedStepIndex,
      targetStepIndex,
      removedSteps,
      removedExecutorMetadata,
      removedGenerationMetadata,
      removedParentReferences,
    };
  } finally {
    database.close();
  }
}
