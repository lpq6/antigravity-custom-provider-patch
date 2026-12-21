import type { CustomModel } from '../proxy';
import type { ApiFormat } from '../providers';
export interface GeminiBody {
    contents?: {
        role?: string;
        parts?: {
            functionResponse?: unknown;
            [key: string]: unknown;
        }[];
    }[];
    generationConfig?: Record<string, unknown>;
    [key: string]: unknown;
}
/**
 * Append a model's configured system prompt after Antigravity's own system
 * instruction. The IDE's instruction carries tool and agent rules, so it is kept
 * first and never replaced. Returns the same body when there is nothing to add.
 */
export declare function appendModelSystemPrompt(body: GeminiBody, systemPrompt: string | undefined): GeminiBody;
/**
 * Fingerprints from the verified Antigravity IDE 2.5.5 language-server binary
 * and its observed live checkpoint request.
 * Only the final plain user turn can trigger it; quoted prompts, history, tool
 * output, and ordinary requests to summarize must retain the normal effort.
 */
export declare function isAntigravityCompactionRequest(body: GeminiBody): boolean;
type CompactionEffort = NonNullable<CustomModel['compactionReasoningEffort']>;
/** Approximate input budget. Drop whole oldest turns, never half a tool exchange. */
export declare function trimContext(body: GeminiBody, contextWindow?: number, maxOutputTokens?: number): GeminiBody;
/**
 * AgentRouter is fronted by an HTTP request-size limit. The provider context
 * window is measured in tokens, while nginx rejects the serialized UTF-8 JSON
 * body in bytes. Keep a separate byte budget after translation so a request
 * with large tool schemas, screenshots, or JSON tool results cannot pass the
 * token check and then fail with HTTP 413 upstream.
 */
export declare const DEFAULT_GEMINI_REQUEST_BYTE_BUDGET: number;
export interface GeminiByteCompactionResult {
    body: Record<string, unknown>;
    originalBytes: number;
    bytes: number;
    compacted: boolean;
    removedTurns: number;
    removedTools: boolean;
    removedMedia: boolean;
}
/** Compact a final native Gemini payload by serialized UTF-8 byte size. */
export declare function compactGeminiRequestForBytes(payload: Record<string, unknown>, budget?: number): GeminiByteCompactionResult;
export declare function applyRequestOptions(payload: Record<string, unknown>, model: CustomModel, format: ApiFormat, stream: boolean, compactionEffort?: CompactionEffort): Record<string, unknown>;
export declare function parseRetryAfter(value: string | string[] | undefined, now?: number): number;
export {};
//# sourceMappingURL=requestOptions.d.ts.map