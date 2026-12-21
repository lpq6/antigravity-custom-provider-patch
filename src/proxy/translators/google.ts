/**
 * Google AI Studio Translator.
 *
 * Google AI Studio speaks Gemini format natively, so request/response
 * translation is a passthrough. The main addition is SSE streaming chunk
 * parsing and proper endpoint URL handling.
 */


// ─── Types ────────────────────────────────────────────────────────────────

interface GeminiPart {
  text?: string;
  functionCall?: { name: string; args: Record<string, unknown>; id?: string };
  functionResponse?: { name: string; response: Record<string, unknown> };
  thought?: boolean;
  thoughtSignature?: string;
  inlineData?: { mimeType: string; data: string };
  fileData?: { mimeType: string; fileUri: string };
}

interface GeminiContent {
  parts?: GeminiPart[];
  role?: string;
}

interface GeminiCandidate {
  content?: GeminiContent;
  finishReason?: string;
  index?: number;
  safetyRatings?: unknown[];
}

interface GeminiStreamChunk {
  candidates?: GeminiCandidate[];
  usageMetadata?: unknown;
  modelVersion?: string;
  responseId?: string;
  [key: string]: unknown;
}

export type GeminiChunkMetadata = Omit<GeminiStreamChunk, 'candidates'>;

// Antigravity's native Gemini executor accepts an opaque placeholder for a
// provider's private reasoning signature. AGY Lab uses this exact value for
// the desktop wire format. The value is base64 encoded because that is how
// the native Gemini client persists thoughtSignature in its protobuf/JSON
// history.
const PLACEHOLDER_SIGNATURE = 'skip_thought_signature_validator';
const PROTOJSON_PLACEHOLDER = Buffer.from(PLACEHOLDER_SIGNATURE, 'utf8').toString('base64');
const GEMINI_SIGNATURE_PREFIX = 'agy-gemini-thought-v1:';

function unwrapGeminiThoughtSignature(value: string): string {
  if (value === PLACEHOLDER_SIGNATURE || value === PROTOJSON_PLACEHOLDER) return PLACEHOLDER_SIGNATURE;
  try {
    const decoded = Buffer.from(value, 'base64').toString('utf8');
    if (decoded === PLACEHOLDER_SIGNATURE) return PLACEHOLDER_SIGNATURE;
    if (decoded.startsWith(GEMINI_SIGNATURE_PREFIX)) return decoded.slice(GEMINI_SIGNATURE_PREFIX.length);
  } catch {
    // Keep ordinary provider/native signatures unchanged.
  }
  return value;
}

function normalizeProviderPart(part: GeminiPart): GeminiPart | null {
  if (!part || typeof part !== 'object') return null;
  const normalized = { ...part };
  delete normalized.thoughtSignature;

  if (normalized.functionCall) {
    // AgentRouter adds an OpenAI-style call id to native Gemini functionCall
    // parts. The Gemini wire shape consumed by Antigravity has no id field;
    // keeping it makes the native executor persist a tool step that it cannot
    // correlate with its own function-response protocol.
    delete normalized.functionCall.id;
    // Never expose the AgentRouter/provider signature to the native executor.
    // The executor only needs this placeholder to accept and run the tool;
    // sending the provider signature here makes the step remain Working.
    normalized.thoughtSignature = PROTOJSON_PLACEHOLDER;
    return normalized;
  }

  // A signature on a text/thought part is provider state, not visible Gemini
  // content. In particular, AgentRouter ends plain text with an empty part
  // carrying only a signature; forwarding it leaves Antigravity in Working.
  if (typeof normalized.text === 'string') {
    if (!normalized.text.length) delete normalized.text;
    else delete normalized.thoughtSignature;
  }
  if (!normalized.text && !normalized.inlineData && !normalized.fileData) return null;
  return normalized;
}

interface GeminiRequestBody {
  model?: string;
  modelId?: string;
  contents?: GeminiContent[];
  systemInstruction?: { parts: { text?: string }[] };
  tools?: unknown[];
  generationConfig?: {
    temperature?: number;
    maxOutputTokens?: number;
    topP?: number;
    topK?: number;
    stopSequences?: string[];
  };
}

// ─── Request Translation (Passthrough) ────────────────────────────────────

/**
 * Google AI Studio uses the same Gemini format — just pass through.
 * The caller handles URL routing (streamGenerateContent vs generateContent).
 */
export function mapGeminiToGoogle(geminiBody: GeminiRequestBody, _modelName: string): GeminiRequestBody {
  // Native Gemini identifies the model and streaming method in the URL.
  const body = {
    ...geminiBody,
    contents: geminiBody.contents?.map((content) => ({
      ...content,
      parts: content.parts?.map((part) => {
        if (typeof part.thoughtSignature !== 'string') return { ...part };
        return { ...part, thoughtSignature: unwrapGeminiThoughtSignature(part.thoughtSignature) };
      }),
    })),
  } as GeminiRequestBody & { stream?: boolean; model_id?: string; sessionId?: string; conversationId?: string };
  delete body.model;
  delete body.modelId;
  delete body.model_id;
  delete body.stream;
  delete body.sessionId;
  delete body.conversationId;
  return body;
}

// ─── Response Translation (Passthrough) ───────────────────────────────────

/**
 * Google AI Studio returns Gemini-format responses directly.
 * Just pass through — the proxy wraps it in the Cloud Code envelope.
 */
export function mapGoogleToGemini(googleRes: unknown, _modelName: string): unknown {
  // Google AI Studio response is already in Gemini format
  // Wrapped by caller in { response, traceId, metadata }
  return googleRes;
}

// ─── Streaming Chunk Translation ──────────────────────────────────────────

/**
 * Parse a Google AI Studio SSE streaming chunk into a Gemini candidate.
 *
 * Google AI Studio streams JSON chunks like:
 *   {"candidates":[{"content":{"parts":[{"text":"Hello"}],"role":"model"},...}]}
 *
 * Each chunk contains complete candidate objects (not deltas).
 */
export function mapGoogleChunkToGemini(chunk: unknown, _modelName: string): GeminiCandidate | null {
  if (!chunk || typeof chunk !== 'object') return null;

  const data = chunk as GeminiStreamChunk;

  // Extract first candidate
  if (!data.candidates || data.candidates.length === 0) return null;

  const candidate = data.candidates[0];

  // Check if there's actual content to emit
  const parts = candidate.content?.parts;
  if (!parts || parts.length === 0) {
    // Might be a final chunk with just finishReason
    if (candidate.finishReason) {
      return {
        content: { parts: [], role: 'model' },
        finishReason: candidate.finishReason,
        index: candidate.index ?? 0,
      };
    }
    return null;
  }

  const normalizedParts = parts.map(normalizeProviderPart).filter((part): part is GeminiPart => part !== null);

  // Gemini streaming responses omit finishReason on ordinary content chunks.
  // Do not turn those chunks into synthetic `OTHER` completions: the native
  // Gemini client treats finishReason as completion metadata, so a value on an
  // intermediate chunk can leave the Antigravity executor in Working state.
  return {
    content: { ...candidate.content, parts: normalizedParts },
    ...(candidate.finishReason ? { finishReason: candidate.finishReason } : {}),
    index: candidate.index ?? 0,
    safetyRatings: candidate.safetyRatings,
  };
}

/**
 * Preserve the top-level Gemini response fields that the native Antigravity
 * client uses for turn metadata and token accounting. Candidate translation is
 * still handled separately so artifact and subagent normalization can remain
 * provider agnostic.
 */
export function getGoogleChunkMetadata(chunk: unknown): GeminiChunkMetadata {
  if (!chunk || typeof chunk !== 'object' || Array.isArray(chunk)) return {};
  const { candidates: _candidates, ...metadata } = chunk as GeminiStreamChunk;
  return metadata;
}

// ─── URL Helpers ──────────────────────────────────────────────────────────

/**
 * Constructs the correct Google AI Studio endpoint URL based on streaming mode.
 *
 * Google AI Studio uses different endpoints:
 *   - Non-streaming: :generateContent
 *   - Streaming:     :streamGenerateContent
 *
 * If the user's URL already contains one of these endpoints, it's kept as-is.
 */
export function getGoogleApiUrl(baseUrl: string, modelName: string, isStream: boolean): string {
  const url = new URL(baseUrl);
  let pathname = url.pathname.replace(/\/+$/, '').replace(/:(?:streamGenerateContent|generateContent)$/, '');
  const modelsIndex = pathname.lastIndexOf('/models/');
  const existingModel = modelsIndex >= 0 ? pathname.slice(modelsIndex + 8) : '';
  const chosenModel = (modelName || '').replace(/^models\//, '') || decodeURIComponent(existingModel);
  if (!chosenModel) throw new Error('Google endpoint requires a model name');
  if (modelsIndex >= 0) pathname = pathname.slice(0, modelsIndex);
  else if (pathname.endsWith('/models')) pathname = pathname.slice(0, -7);
  if (!pathname) pathname = '/v1beta';
  url.pathname = `${pathname}/models/${encodeURIComponent(chosenModel)}:${isStream ? 'streamGenerateContent' : 'generateContent'}`;
  if (isStream) url.searchParams.set('alt', 'sse');
  else if (url.searchParams.get('alt') === 'sse') url.searchParams.delete('alt');
  return url.toString();
}
