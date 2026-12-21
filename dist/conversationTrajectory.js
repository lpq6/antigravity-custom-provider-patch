"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.repairStaleConversationTrajectories = repairStaleConversationTrajectories;
exports.revertLocalConversation = revertLocalConversation;
const fs = __importStar(require("node:fs"));
const os = __importStar(require("node:os"));
const path = __importStar(require("node:path"));
const node_sqlite_1 = require("node:sqlite");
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
function quoteIdentifier(value) {
    return `"${value.split('"').join('""')}"`;
}
function safeCascadeId(cascadeId) {
    return /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(cascadeId);
}
function defaultDirectory() {
    return path.join(os.homedir(), '.gemini', 'antigravity', 'conversations');
}
function locateConversationDatabase(cascadeId, directory) {
    if (!safeCascadeId(cascadeId) || !fs.existsSync(directory))
        return undefined;
    const direct = path.join(directory, `${cascadeId}.db`);
    if (fs.existsSync(direct))
        return direct;
    const idBytes = Buffer.from(cascadeId, 'utf8');
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.db'))
            continue;
        const candidate = path.join(directory, entry.name);
        try {
            if (fs.readFileSync(candidate).includes(idBytes))
                return candidate;
        }
        catch {
            // A database can be temporarily locked while the Language Server is writing it.
        }
    }
    return undefined;
}
function blobText(value) {
    if (typeof value === 'string')
        return value;
    if (value instanceof Uint8Array)
        return Buffer.from(value).toString('utf8');
    return '';
}
function isExecutorFailure(row) {
    const text = [row.metadata, row.error_details, row.task_details, row.render_info, row.step_payload]
        .map(blobText)
        .join('\n');
    return EXECUTOR_FAILURE_MARKERS.some((marker) => text.includes(marker));
}
function tableExists(database, table) {
    const row = database
        .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(table);
    return row?.present === 1;
}
function countRowsAfter(database, table, targetStepIndex) {
    if (!tableExists(database, table))
        return 0;
    const row = database
        .prepare(`SELECT COUNT(*) AS count FROM ${quoteIdentifier(table)} WHERE idx > ?`)
        .get(targetStepIndex);
    return Number(row?.count || 0);
}
function rewriteLastStepIndex(value, targetStepIndex) {
    const source = Buffer.from(value);
    const key = Buffer.from('last_step_index', 'utf8');
    const replacement = Buffer.from(String(Math.max(0, Math.trunc(targetStepIndex))), 'ascii');
    const matches = [];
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
    if (!matches.length)
        return undefined;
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
function repairStaleConversationFile(filename) {
    const database = new node_sqlite_1.DatabaseSync(filename, { timeout: 3000 });
    try {
        database.exec('PRAGMA busy_timeout = 3000');
        if (!tableExists(database, 'steps'))
            return undefined;
        const rows = database
            .prepare('SELECT idx, status, metadata, error_details, task_details, render_info, step_payload FROM steps ORDER BY idx')
            .all();
        const lastRow = rows[rows.length - 1];
        const hasCanceledTail = Number(lastRow?.status) === 6;
        const hasExecutorFailureTail = Number(lastRow?.status) === 3 && !!lastRow && isExecutorFailure(lastRow);
        if (!rows.length || (!hasCanceledTail && !hasExecutorFailureTail))
            return undefined;
        // A canceled or failed executor/tool tail is never a valid completed
        // conversation state. Remove only the contiguous recoverable suffix and
        // keep the last completed user/model step available for the native history
        // renderer. Failed tails are the persisted form of the generic retry page
        // shown after custom-provider execution errors.
        // `idx` is a database key and is not guaranteed to be a dense array
        // position. The native client can leave gaps after failed tool attempts,
        // so inspect rows by array position and only use `idx` for the SQL cutoff.
        let rowIndex = rows.length - 1;
        while (rowIndex >= 0 &&
            (Number(rows[rowIndex]?.status) === 6 ||
                (Number(rows[rowIndex]?.status) === 3 && isExecutorFailure(rows[rowIndex])))) {
            rowIndex -= 1;
        }
        const actualTarget = rowIndex >= 0 ? Number(rows[rowIndex].idx) : -1;
        const removedSteps = countRowsAfter(database, 'steps', actualTarget);
        if (!removedSteps)
            return undefined;
        let updatedGenerationMetadata = 0;
        database.exec('BEGIN IMMEDIATE');
        try {
            for (const table of INDEXED_TRAJECTORY_TABLES) {
                if (!tableExists(database, table))
                    continue;
                database.prepare(`DELETE FROM ${quoteIdentifier(table)} WHERE idx > ?`).run(actualTarget);
            }
            if (tableExists(database, 'gen_metadata')) {
                const latest = database
                    .prepare('SELECT idx, data FROM gen_metadata ORDER BY idx DESC LIMIT 1')
                    .get();
                if (latest?.idx !== undefined && latest.data instanceof Uint8Array) {
                    const rewritten = rewriteLastStepIndex(latest.data, actualTarget);
                    if (rewritten && !rewritten.equals(Buffer.from(latest.data))) {
                        database.prepare('UPDATE gen_metadata SET data = ? WHERE idx = ?').run(rewritten, latest.idx);
                        updatedGenerationMetadata = 1;
                    }
                }
            }
            database.exec('COMMIT');
        }
        catch (error) {
            try {
                database.exec('ROLLBACK');
            }
            catch {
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
    }
    finally {
        database.close();
    }
}
/**
 * Repairs databases left with a canceled tool/executor suffix after a native
 * client restart. The Language Server is started after the proxy, so this
 * runs before its SQLite handles are opened.
 */
function repairStaleConversationTrajectories(directory = defaultDirectory()) {
    const result = { filesScanned: 0, filesChanged: 0, repairs: [], failures: [] };
    if (!fs.existsSync(directory))
        return result;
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
        }
        catch (error) {
            result.failures.push(`${path.basename(filename)}: ${error.message}`);
        }
    }
    return result;
}
/**
 * Applies the trajectory-only part of RevertToCascadeStep for recovery tools.
 * The normal native Undo path forwards conversation_only to the Language
 * Server so its in-memory cascade state and SQLite trajectory change together.
 */
function revertLocalConversation(cascadeId, requestedStepIndex, directory = defaultDirectory()) {
    const databasePath = locateConversationDatabase(cascadeId, directory);
    if (!databasePath)
        throw new Error(`conversation database not found for ${cascadeId}`);
    const database = new node_sqlite_1.DatabaseSync(databasePath, { timeout: 3000 });
    try {
        database.exec('PRAGMA busy_timeout = 3000');
        if (!tableExists(database, 'steps'))
            throw new Error('conversation database has no steps table');
        const rows = database
            .prepare('SELECT idx, status, metadata, error_details, task_details, render_info, step_payload FROM steps ORDER BY idx')
            .all();
        const maxStepIndex = rows.length ? Math.max(...rows.map((row) => Number(row.idx))) : -1;
        let targetStepIndex = requestedStepIndex;
        if (targetStepIndex === undefined || targetStepIndex === -1) {
            // Native Undo sends -1 for the current point. Repeated failed custom
            // executor attempts are synthetic tail steps; keep the last real step.
            let firstFailureIndex;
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
                if (!tableExists(database, table))
                    continue;
                database.prepare(`DELETE FROM ${quoteIdentifier(table)} WHERE idx > ?`).run(targetStepIndex);
            }
            database.exec('COMMIT');
        }
        catch (error) {
            try {
                database.exec('ROLLBACK');
            }
            catch {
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
    }
    finally {
        database.close();
    }
}
//# sourceMappingURL=conversationTrajectory.js.map