"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.DEFAULT_GEMINI_REQUEST_BYTE_BUDGET = void 0;
exports.appendModelSystemPrompt = appendModelSystemPrompt;
exports.isAntigravityCompactionRequest = isAntigravityCompactionRequest;
exports.trimContext = trimContext;
exports.compactGeminiRequestForBytes = compactGeminiRequestForBytes;
exports.applyRequestOptions = applyRequestOptions;
exports.parseRetryAfter = parseRetryAfter;
/**
 * Append a model's configured system prompt after Antigravity's own system
 * instruction. The IDE's instruction carries tool and agent rules, so it is kept
 * first and never replaced. Returns the same body when there is nothing to add.
 */
function appendModelSystemPrompt(body, systemPrompt) {
    const text = systemPrompt?.trim();
    if (!text)
        return body;
    const instruction = (body.systemInstruction ?? {});
    const parts = Array.isArray(instruction.parts) ? instruction.parts : [];
    return { ...body, systemInstruction: { ...instruction, parts: [...parts, { text }] } };
}
/**
 * Fingerprints from the verified Antigravity IDE 2.5.5 language-server binary
 * and its observed live checkpoint request.
 * Only the final plain user turn can trigger it; quoted prompts, history, tool
 * output, and ordinary requests to summarize must retain the normal effort.
 */
function isAntigravityCompactionRequest(body) {
    const last = body.contents?.[body.contents.length - 1];
    if (last?.role !== 'user' || !last.parts?.length)
        return false;
    if (last.parts.some((part) => typeof part.text !== 'string' || Object.keys(part).some((key) => key !== 'text')))
        return false;
    const text = last.parts
        .map((part) => part.text)
        .join('\n')
        .replace(/\s+/g, ' ')
        .trim();
    const legacyTemplate = text.startsWith('You have been working on the task described above but have not yet completed it. Write a continuation summary that will allow you (or another instance of yourself) to resume work efficiently in a future context window where the full conversation history will NOT be available') &&
        text.includes('Do not call any tools, simply just provide the summary based on the information available in the current context window.') &&
        [
            '1. **Task Overview**',
            '2. **Progress**',
            '3. **Key Findings**',
            '4. **Active Context**',
            '5. **Next Steps**',
            '6. **Commitments & Constraints**',
        ].every((section) => text.includes(section)) &&
        text.endsWith('Wrap your response in <summary></summary> tags.');
    const sessionTemplate = text.startsWith('Your main task now is to generate a continuation summary of this session.') &&
        text.includes('Another agent will read ONLY this summary to continue the work.') &&
        [
            '1. Outstanding User Requests',
            '2. User Knowledge',
            '3. Work Accomplished',
            '4. Model Knowledge',
            '5. Files and Code',
            '6. Current Work and Next Steps',
        ].every((section) => text.includes(section)) &&
        text.endsWith('Do not call any tools. You must respond directly with the summary without calling any tools or attempting further investigation.');
    return legacyTemplate || sessionTemplate;
}
function applyCompactionEffort(result, model, format, effort) {
    // Remove competing provider knobs, including ones supplied via extraBody.
    const reasoning = result.reasoning && typeof result.reasoning === 'object' && !Array.isArray(result.reasoning)
        ? { ...result.reasoning }
        : {};
    delete reasoning.effort;
    delete reasoning.max_tokens;
    delete reasoning.enabled;
    delete result.reasoning_effort;
    delete result.reasoning;
    delete result.thinking;
    delete result.thinking_budget;
    if (result.output_config && typeof result.output_config === 'object' && !Array.isArray(result.output_config)) {
        const output = { ...result.output_config };
        delete output.effort;
        if (Object.keys(output).length)
            result.output_config = output;
        else
            delete result.output_config;
    }
    const budget = { none: 0, minimal: 1024, low: 1024, medium: 4096, high: 8192, xhigh: 16384 }[effort];
    if (format === 'openai') {
        // OpenRouter's unified reasoning object also covers non-OpenAI models.
        const openRouter = model.provider === 'openrouter' || /^https:\/\/openrouter\.ai(?:\/|$)/i.test(model.apiUrl);
        if (openRouter)
            result.reasoning =
                effort === 'none' ? { ...reasoning, effort: 'none', enabled: false } : { ...reasoning, effort, enabled: true };
        else
            result.reasoning_effort = effort;
    }
    else if (format === 'anthropic') {
        if (effort === 'none')
            result.thinking = { type: 'disabled' };
        else {
            const available = Number(result.max_tokens) - 1;
            if (available < 1024 || !Number.isFinite(available))
                throw new Error('Compaction thinking requires maxOutputTokens greater than 1024 for Anthropic; use none to disable it.');
            result.thinking = { type: 'enabled', budget_tokens: Math.min(budget, available) };
            delete result.temperature;
            delete result.top_p;
            delete result.top_k;
        }
    }
    else {
        const generation = { ...(result.generationConfig || {}) };
        if (model.gateway) {
            // Gateway aliases do not reveal the eventual provider. Preserve the
            // explicit compaction choice for its provider-specific mapping instead.
            delete generation.thinkingConfig;
            generation.compactionReasoningEffort = effort;
            result.generationConfig = generation;
            return;
        }
        const name = (model.externalModelName || model.name).replace(/^models\//, '').toLowerCase();
        const version = name.match(/(?:^|\/)gemini-(\d+)(?:[.-]|$)/);
        if (version && Number(version[1]) >= 3) {
            // Gemini 3+ uses levels. Pro and newer Flash families cannot all use
            // minimal, so only request it from known supporting Flash families.
            const minimal = /(?:^|\/)gemini-(?:3-flash|3\.1-flash-lite|3\.5-flash-lite|3\.6-flash)(?:-|$)/.test(name);
            const level = effort === 'high' || effort === 'xhigh'
                ? 'HIGH'
                : effort === 'medium'
                    ? 'MEDIUM'
                    : minimal && (effort === 'none' || effort === 'minimal')
                        ? 'MINIMAL'
                        : 'LOW';
            generation.thinkingConfig = {
                thinkingLevel: /^gemini-3-pro(?:-|$)/.test(name) && level === 'MEDIUM' ? 'HIGH' : level,
            };
        }
        else {
            // Gemini 2.5 Pro has an always-on minimum of 128 tokens.
            generation.thinkingConfig = {
                thinkingBudget: effort === 'none' && /(?:^|\/)gemini-2\.5-pro(?:-|$)/.test(name) ? 128 : budget,
            };
        }
        result.generationConfig = generation;
    }
}
// A budgeting estimate, not a provider tokenizer. Image token costs depend on
// the model and dimensions; base64 byte counts are not text token counts.
const ESTIMATED_IMAGE_TOKENS = 1024;
function isImageAttachment(field, attachment) {
    return ((typeof attachment.mimeType === 'string' && /^image\//i.test(attachment.mimeType.trim())) ||
        (field === 'fileData' && typeof attachment.fileUri === 'string' && /^data:image\//i.test(attachment.fileUri)));
}
/**
 * Blank every image payload on a copy of the part and report how many were found.
 * Tool media is nested in `functionResponse.parts`, so this must recurse; otherwise
 * a base64 screenshot inside a tool result would be billed as raw text.
 */
function estimatePart(part) {
    let images = 0;
    let estimatedPart = part;
    for (const field of ['inlineData', 'fileData']) {
        const attachment = part[field];
        if (!attachment || typeof attachment !== 'object')
            continue;
        if (!isImageAttachment(field, attachment))
            continue;
        images += 1;
        estimatedPart = {
            ...estimatedPart,
            [field]: { ...attachment, [field === 'inlineData' ? 'data' : 'fileUri']: '' },
        };
    }
    const response = estimatedPart.functionResponse;
    if (response && typeof response === 'object' && Array.isArray(response.parts)) {
        const nested = response.parts.map((nestedPart) => {
            const estimate = estimatePart((nestedPart || {}));
            images += estimate.images;
            return estimate.part;
        });
        estimatedPart = { ...estimatedPart, functionResponse: { ...response, parts: nested } };
    }
    return { part: estimatedPart, images };
}
function estimateContextTokens(body) {
    let imageTokens = 0;
    const estimatedBody = {
        ...body,
        contents: body.contents?.map((content) => ({
            ...content,
            parts: content.parts?.map((part) => {
                const estimate = estimatePart(part);
                imageTokens += estimate.images * ESTIMATED_IMAGE_TOKENS;
                return estimate.part;
            }),
        })),
    };
    return Math.ceil(Buffer.byteLength(JSON.stringify(estimatedBody), 'utf8') / 3) + imageTokens;
}
const CONTEXT_TRIM_MARKER = '\n[context trimmed by Antigravity provider bridge]\n';
const TOOL_RESULT_STRING_LIMIT = 96 * 1024;
const TOOL_SCHEMA_STRING_LIMIT = 4096;
const TOOL_DECLARATION_TARGET_BYTES = 16 * 1024;
const TOOL_BUDGET_BYTES = 256 * 1024;
const SYSTEM_STRING_LIMIT = 256 * 1024;
const GENERAL_STRING_LIMIT = 256 * 1024;
function isRecord(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
function cloneJson(value) {
    return JSON.parse(JSON.stringify(value));
}
function truncateContextText(value, limit) {
    if (value.length <= limit)
        return value;
    if (limit <= CONTEXT_TRIM_MARKER.length + 2)
        return value.slice(0, Math.max(0, limit));
    const remaining = limit - CONTEXT_TRIM_MARKER.length;
    const head = Math.max(1, Math.floor(remaining * 0.7));
    const tail = Math.max(1, remaining - head);
    return `${value.slice(0, head)}${CONTEXT_TRIM_MARKER}${value.slice(-tail)}`;
}
function compactSchema(value) {
    if (Array.isArray(value))
        return value.map(compactSchema);
    if (!isRecord(value))
        return value;
    const result = {};
    for (const [key, child] of Object.entries(value)) {
        // These fields are documentation and examples. Removing them keeps the
        // Gemini tool contract intact while avoiding megabytes of repeated prose.
        if (key === 'description' ||
            key === 'title' ||
            key === 'examples' ||
            key === 'example' ||
            key === 'default' ||
            key === 'markdownDescription' ||
            key === 'longDescription')
            continue;
        result[key] = compactSchema(child);
    }
    return result;
}
function compactTools(tools) {
    if (!Array.isArray(tools))
        return tools;
    return tools.map((group) => {
        if (!isRecord(group) || !Array.isArray(group.functionDeclarations))
            return group;
        return {
            ...group,
            functionDeclarations: group.functionDeclarations.map((declaration) => {
                if (!isRecord(declaration))
                    return declaration;
                const result = {};
                for (const [key, child] of Object.entries(declaration)) {
                    if (key === 'description' || key === 'title' || key === 'examples' || key === 'example')
                        continue;
                    result[key] = key === 'parameters' || key === 'parametersJsonSchema' ? compactSchema(child) : child;
                }
                return result;
            }),
        };
    });
}
function schemaType(value) {
    if (!isRecord(value))
        return undefined;
    const type = value.type;
    if (typeof type === 'string' || Array.isArray(type))
        return type;
    if (value.properties && typeof value.properties === 'object')
        return 'object';
    if (value.items && typeof value.items === 'object')
        return 'array';
    return undefined;
}
/** Keep callable parameter shape while bounding recursive schema metadata. */
function compactSchemaForBudget(value, budget, depth = 0) {
    if (!isRecord(value) || depth > 12)
        return value;
    const type = schemaType(value);
    const result = {};
    if (type !== undefined)
        result.type = type;
    if (isRecord(value.properties)) {
        const properties = {};
        const names = Object.keys(value.properties);
        const perProperty = Math.max(256, Math.floor(budget / Math.max(1, names.length)));
        for (const name of names) {
            const source = value.properties[name];
            properties[name] = compactSchemaForBudget(source, perProperty, depth + 1);
            if (Buffer.byteLength(JSON.stringify({ ...result, properties }), 'utf8') > budget)
                properties[name] = { type: schemaType(source) || 'string' };
        }
        result.properties = properties;
    }
    if (value.items && typeof value.items === 'object')
        result.items = compactSchemaForBudget(value.items, Math.max(256, Math.floor(budget / 2)), depth + 1);
    if (Array.isArray(value.required) && value.required.every((item) => typeof item === 'string'))
        result.required = value.required;
    if (Array.isArray(value.enum) && value.enum.length <= 32)
        result.enum = value.enum;
    if (typeof value.format === 'string')
        result.format = value.format;
    if (typeof value.additionalProperties === 'boolean')
        result.additionalProperties = value.additionalProperties;
    return result;
}
function compactToolsForBudget(tools, budget) {
    if (!Array.isArray(tools))
        return tools;
    const declarations = tools.flatMap((group) => isRecord(group) && Array.isArray(group.functionDeclarations)
        ? group.functionDeclarations.filter(isRecord)
        : []);
    if (!declarations.length)
        return tools;
    const perDeclaration = Math.max(512, Math.min(TOOL_DECLARATION_TARGET_BYTES, Math.floor(budget / declarations.length)));
    return tools.map((group) => {
        if (!isRecord(group) || !Array.isArray(group.functionDeclarations))
            return group;
        return {
            ...group,
            functionDeclarations: group.functionDeclarations.map((declaration) => {
                if (!isRecord(declaration))
                    return declaration;
                const name = typeof declaration.name === 'string' ? declaration.name : '';
                const schemaKey = declaration.parametersJsonSchema !== undefined ? 'parametersJsonSchema' : 'parameters';
                const sourceSchema = declaration.parametersJsonSchema ?? declaration.parameters;
                const compacted = name ? { name } : {};
                if (sourceSchema !== undefined)
                    compacted[schemaKey] = compactSchemaForBudget(sourceSchema, Math.max(256, perDeclaration - 256));
                let encoded = JSON.stringify(compacted);
                if (Buffer.byteLength(encoded, 'utf8') > perDeclaration && sourceSchema !== undefined) {
                    compacted[schemaKey] = { type: schemaType(sourceSchema) || 'object' };
                    encoded = JSON.stringify(compacted);
                }
                if (Buffer.byteLength(encoded, 'utf8') > perDeclaration)
                    return name ? { name } : {};
                return compacted;
            }),
        };
    });
}
function contentAt(body, index) {
    return body.contents?.[index];
}
function leafPriority(body, path) {
    const root = path[0];
    if (root === 'tools')
        return 10;
    if (root === 'systemInstruction')
        return 20;
    if (root !== 'contents' || typeof path[1] !== 'number')
        return 30;
    const content = contentAt(body, path[1]);
    if (!content)
        return 30;
    if (content.parts?.some((part) => Boolean(part?.functionResponse)))
        return 0;
    if (content.parts?.some((part) => Boolean(part?.functionCall)))
        return 8;
    if (content.role === 'model' && content.parts?.some((part) => part?.thought === true))
        return 12;
    if (path[1] === (body.contents?.length || 1) - 1)
        return 80;
    return 18;
}
function collectStringLeaves(body, value, path = [], result = []) {
    if (typeof value === 'string') {
        // Image payloads are intentionally excluded from the text budget. They
        // are accounted for separately by estimatePart and must remain intact for
        // the current user turn.
        const parent = path[path.length - 2];
        if (parent !== 'data' && parent !== 'fileUri' && value.length > 256)
            result.push({ path, value, priority: leafPriority(body, path) });
        return result;
    }
    if (Array.isArray(value)) {
        value.forEach((child, index) => collectStringLeaves(body, child, [...path, index], result));
        return result;
    }
    if (!isRecord(value))
        return result;
    for (const [key, child] of Object.entries(value))
        collectStringLeaves(body, child, [...path, key], result);
    return result;
}
function setJsonPath(target, path, value) {
    if (!path.length || (!isRecord(target) && !Array.isArray(target)))
        return;
    let current = target;
    for (let index = 0; index < path.length - 1; index++)
        current = current[path[index]];
    current[path[path.length - 1]] = value;
}
function compactOversizedContext(body, budget) {
    const result = cloneJson(body);
    // First remove non-semantic documentation from tool declarations. Tool
    // names, parameter types, required fields and enum values remain available
    // to the model, so calls still use the native Gemini function protocol.
    if (result.tools)
        result.tools = compactTools(result.tools);
    // A long agent session can contain hundreds of completed tool exchanges.
    // Older results are no longer needed to execute the current turn and are
    // less valuable than the latest user request and active tool result.
    const responseIndexes = (result.contents || [])
        .map((content, index) => (content.parts?.some((part) => Boolean(part.functionResponse)) ? index : -1))
        .filter((index) => index >= 0);
    const keepResponsesFrom = Math.max(0, responseIndexes.length - 8);
    const remove = new Set(responseIndexes.slice(0, keepResponsesFrom));
    for (const index of [...remove]) {
        const previous = result.contents?.[index - 1];
        if (previous?.role === 'model' && previous.parts?.some((part) => Boolean(part.functionCall)))
            remove.add(index - 1);
    }
    if (remove.size)
        result.contents = (result.contents || []).filter((_content, index) => !remove.has(index));
    // Thought text is provider reasoning, not executable conversation state.
    // It can be regenerated on the next model turn and often dominates long
    // histories after repeated tool calls.
    result.contents = (result.contents || []).map((content, index, all) => {
        if (index === all.length - 1)
            return content;
        const parts = content.parts?.filter((part) => part.thought !== true);
        return parts ? { ...content, parts } : content;
    });
    let estimate = estimateContextTokens(result);
    if (estimate <= budget)
        return result;
    // Keep every tool name, but bound the aggregate declaration budget so a
    // large catalog cannot consume the whole context before the current turn.
    if (result.tools) {
        result.tools = compactToolsForBudget(result.tools, Math.min(TOOL_BUDGET_BYTES, Math.floor(budget * 0.25)));
        estimate = estimateContextTokens(result);
        if (estimate <= budget)
            return result;
    }
    const leaves = () => collectStringLeaves(result, result);
    const hardLimits = (leaf) => {
        if (leaf.path[0] === 'tools')
            return TOOL_SCHEMA_STRING_LIMIT;
        if (leaf.path[0] === 'systemInstruction')
            return SYSTEM_STRING_LIMIT;
        const content = typeof leaf.path[1] === 'number' ? contentAt(result, leaf.path[1]) : undefined;
        if (content?.parts?.some((part) => Boolean(part?.functionResponse)))
            return TOOL_RESULT_STRING_LIMIT;
        return GENERAL_STRING_LIMIT;
    };
    // Apply bounded per-field caps before the proportional pass. This handles
    // a single tool result or schema that is several hundred thousand tokens.
    for (const leaf of leaves()) {
        const limit = hardLimits(leaf);
        if (leaf.value.length > limit)
            setJsonPath(result, leaf.path, truncateContextText(leaf.value, limit));
    }
    estimate = estimateContextTokens(result);
    if (estimate <= budget)
        return result;
    // If many independent fields are large, shrink the least valuable leaves
    // first. The latest user turn is kept longest; old tool output is shortened
    // first. This loop is deliberately bounded because JSON serialization is the
    // expensive part of the estimator.
    for (let pass = 0; pass < 24 && estimate > budget; pass++) {
        const candidates = leaves()
            .filter((leaf) => {
            // A normal user prompt or a small system prompt that is itself over a
            // tiny test budget should still produce the original clear error. The
            // recovery path is for genuinely oversized provider context fields.
            if (leaf.priority >= 80)
                return false;
            if (leaf.path[0] === 'tools')
                return true;
            if (leaf.path[0] === 'systemInstruction')
                return leaf.value.length >= SYSTEM_STRING_LIMIT;
            const content = typeof leaf.path[1] === 'number' ? contentAt(result, leaf.path[1]) : undefined;
            if (content?.parts?.some((part) => Boolean(part?.functionResponse)))
                return leaf.value.length >= TOOL_RESULT_STRING_LIMIT;
            return leaf.value.length >= GENERAL_STRING_LIMIT;
        })
            .sort((a, b) => a.priority - b.priority || b.value.length - a.value.length);
        if (!candidates.length)
            break;
        const candidate = candidates[0];
        const ratio = Math.max(0.08, Math.min(0.72, (budget / estimate) * 0.85));
        const nextLimit = Math.max(256, Math.floor(candidate.value.length * ratio));
        const next = truncateContextText(candidate.value, nextLimit);
        if (next === candidate.value)
            break;
        setJsonPath(result, candidate.path, next);
        const nextEstimate = estimateContextTokens(result);
        if (nextEstimate >= estimate && next.length >= candidate.value.length)
            break;
        estimate = nextEstimate;
    }
    // Last-resort recovery for histories made of many small JSON fields. The
    // normal leaf pass cannot see aggregate overhead, so discard the oldest
    // remaining content items and aggressively bound the tool catalog. This
    // keeps the active tail usable instead of returning a local context error.
    while (estimate > budget && (result.contents?.length || 0) > 1) {
        result.contents = result.contents?.slice(1);
        estimate = estimateContextTokens(result);
    }
    if (estimate > budget && result.tools) {
        result.tools = compactToolsForBudget(result.tools, Math.max(8 * 1024, Math.floor(budget * 0.08)));
        estimate = estimateContextTokens(result);
    }
    if (estimate > budget && result.tools) {
        delete result.tools;
        estimate = estimateContextTokens(result);
    }
    if (estimate > budget) {
        const candidates = leaves().sort((a, b) => a.priority - b.priority || b.value.length - a.value.length);
        for (const candidate of candidates) {
            if (estimate <= budget)
                break;
            const ratio = Math.max(0.02, Math.min(0.5, (budget / estimate) * 0.8));
            const next = truncateContextText(candidate.value, Math.max(256, Math.floor(candidate.value.length * ratio)));
            if (next === candidate.value)
                continue;
            setJsonPath(result, candidate.path, next);
            estimate = estimateContextTokens(result);
        }
    }
    return result;
}
/** Approximate input budget. Drop whole oldest turns, never half a tool exchange. */
function trimContext(body, contextWindow, maxOutputTokens = 0) {
    if (!contextWindow)
        return body;
    const budget = contextWindow - maxOutputTokens;
    const groups = [];
    for (const content of body.contents || []) {
        const startsTurn = content.role !== 'model' && !content.parts?.some((part) => part.functionResponse);
        if (!groups.length || startsTurn)
            groups.push([]);
        groups[groups.length - 1].push(content);
    }
    const result = { ...body, contents: groups.flat() };
    while (estimateContextTokens(result) > budget && groups.length > 1) {
        groups.shift();
        result.contents = groups.flat();
    }
    let estimate = estimateContextTokens(result);
    if (estimate > budget) {
        const compacted = compactOversizedContext(result, budget);
        if (estimateContextTokens(compacted) < estimate) {
            result.contents = compacted.contents;
            for (const key of ['systemInstruction', 'tools']) {
                if (compacted[key] !== undefined)
                    result[key] = compacted[key];
            }
            estimate = estimateContextTokens(result);
        }
    }
    if (estimate > budget)
        throw new Error(`The latest turn, system instructions and tools exceed the configured contextWindow (about ${estimate} tokens; ${budget} left after reserving ${maxOutputTokens} of ${contextWindow} for output).`);
    return result;
}
/**
 * AgentRouter is fronted by an HTTP request-size limit. The provider context
 * window is measured in tokens, while nginx rejects the serialized UTF-8 JSON
 * body in bytes. Keep a separate byte budget after translation so a request
 * with large tool schemas, screenshots, or JSON tool results cannot pass the
 * token check and then fail with HTTP 413 upstream.
 */
exports.DEFAULT_GEMINI_REQUEST_BYTE_BUDGET = 768 * 1024;
const BYTE_COMPACTION_MARKER = '\n[context compacted by Antigravity provider bridge]\n';
function jsonByteLength(value) {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
}
function stripMedia(value) {
    if (Array.isArray(value))
        return value.map(stripMedia);
    if (!isRecord(value))
        return value;
    const result = {};
    for (const [key, child] of Object.entries(value)) {
        if (key === 'inlineData' || key === 'fileData')
            continue;
        result[key] = stripMedia(child);
    }
    return result;
}
function stripHistoricalMedia(body, keepLast = 1) {
    const contents = body.contents;
    if (!Array.isArray(contents) || contents.length <= keepLast)
        return;
    body.contents = contents.map((content, index) => index < contents.length - keepLast ? stripMedia(content) : content);
}
function contentGroups(contents) {
    const groups = [];
    for (const content of contents || []) {
        const startsTurn = content.role !== 'model' && !content.parts?.some((part) => part.functionResponse);
        if (!groups.length || startsTurn)
            groups.push([]);
        groups[groups.length - 1].push(content);
    }
    return groups;
}
function truncateByteBudgetStrings(body, budget) {
    let bytes = jsonByteLength(body);
    for (let pass = 0; pass < 96 && bytes > budget; pass++) {
        const candidates = collectStringLeaves(body, body)
            .sort((a, b) => a.priority - b.priority || b.value.length - a.value.length);
        if (!candidates.length)
            break;
        const candidate = candidates[0];
        const ratio = Math.max(0.02, Math.min(0.72, (budget / Math.max(bytes, 1)) * 0.82));
        const nextLimit = Math.max(128, Math.floor(candidate.value.length * ratio));
        const next = truncateContextText(candidate.value, nextLimit).replace(/\[context trimmed by Antigravity provider bridge\]/g, BYTE_COMPACTION_MARKER.trim());
        if (next === candidate.value)
            break;
        setJsonPath(body, candidate.path, next);
        const nextBytes = jsonByteLength(body);
        if (nextBytes >= bytes && next.length >= candidate.value.length)
            break;
        bytes = nextBytes;
    }
}
/** Compact a final native Gemini payload by serialized UTF-8 byte size. */
function compactGeminiRequestForBytes(payload, budget = exports.DEFAULT_GEMINI_REQUEST_BYTE_BUDGET) {
    const originalBytes = jsonByteLength(payload);
    if (originalBytes <= budget)
        return { body: payload, originalBytes, bytes: originalBytes, compacted: false, removedTurns: 0, removedTools: false, removedMedia: false };
    const result = cloneJson(payload);
    let removedTurns = 0;
    let removedTools = false;
    let removedMedia = false;
    // Keep the latest screenshot/file for the active turn, while old tool media
    // is safe to remove before dropping any textual history.
    stripHistoricalMedia(result, 2);
    removedMedia = true;
    if (result.tools)
        result.tools = compactTools(result.tools);
    let bytes = jsonByteLength(result);
    let groups = contentGroups(result.contents);
    while (bytes > budget && groups.length > 1) {
        groups.shift();
        result.contents = groups.flat();
        removedTurns += 1;
        bytes = jsonByteLength(result);
    }
    if (bytes > budget && result.tools) {
        result.tools = compactToolsForBudget(result.tools, Math.max(16 * 1024, Math.floor(budget * 0.2)));
        bytes = jsonByteLength(result);
    }
    if (bytes > budget) {
        truncateByteBudgetStrings(result, budget);
        bytes = jsonByteLength(result);
    }
    // A current-turn screenshot can itself exceed the provider's body limit.
    // Remove media only after historical turns and text have been compacted.
    if (bytes > budget) {
        result.contents = stripMedia(result.contents);
        removedMedia = true;
        bytes = jsonByteLength(result);
    }
    // Tool calls are useful, but a body-size failure is worse than temporarily
    // omitting the catalog. The next native turn restores the catalog from the
    // IDE and the request can proceed without a 413.
    if (bytes > budget && result.tools !== undefined) {
        delete result.tools;
        removedTools = true;
        bytes = jsonByteLength(result);
    }
    groups = contentGroups(result.contents);
    while (bytes > budget && groups.length > 1) {
        groups.shift();
        result.contents = groups.flat();
        removedTurns += 1;
        bytes = jsonByteLength(result);
    }
    if (bytes > budget) {
        truncateByteBudgetStrings(result, budget);
        bytes = jsonByteLength(result);
    }
    // Last-resort recovery for a single oversized active turn. Preserve the
    // generation settings and a compact user tail so the native client receives
    // a valid Gemini request instead of a provider-level 413.
    if (bytes > budget) {
        const contents = result.contents;
        const latest = Array.isArray(contents) && contents.length ? contents[contents.length - 1] : undefined;
        result.contents = latest
            ? [stripMedia(latest)]
            : [{ role: 'user', parts: [{ text: BYTE_COMPACTION_MARKER.trim() }] }];
        delete result.systemInstruction;
        truncateByteBudgetStrings(result, budget);
        bytes = jsonByteLength(result);
    }
    if (bytes > budget) {
        result.contents = [{ role: 'user', parts: [{ text: BYTE_COMPACTION_MARKER.trim() }] }];
        bytes = jsonByteLength(result);
    }
    return {
        body: result,
        originalBytes,
        bytes,
        compacted: bytes !== originalBytes,
        removedTurns,
        removedTools,
        removedMedia,
    };
}
function applyRequestOptions(payload, model, format, stream, compactionEffort) {
    const result = { ...payload };
    const reserved = new Set(['model', 'messages', 'contents', 'system', 'systemInstruction', 'tools', 'stream']);
    for (const [key, value] of Object.entries(model.extraBody || {})) {
        if (reserved.has(key))
            throw new Error(`extraBody cannot override ${key}`);
        result[key] = value;
    }
    if (format === 'google') {
        delete result.stream;
        const generation = { ...(result.generationConfig || {}) };
        if (model.maxOutputTokens !== undefined)
            generation.maxOutputTokens = model.maxOutputTokens;
        if (compactionEffort === undefined && model.thinkingBudget !== undefined)
            generation.thinkingConfig = { thinkingBudget: model.thinkingBudget };
        result.generationConfig = generation;
    }
    else {
        result.stream = stream;
        if (model.maxOutputTokens !== undefined) {
            if (format === 'openai' && result.max_completion_tokens !== undefined)
                result.max_completion_tokens = model.maxOutputTokens;
            else
                result.max_tokens = model.maxOutputTokens;
        }
        if (compactionEffort === undefined && format === 'openai' && model.reasoningEffort !== undefined)
            result.reasoning_effort = model.reasoningEffort;
        if (compactionEffort === undefined && format === 'anthropic' && model.thinkingBudget !== undefined) {
            if (model.thinkingBudget === 0)
                result.thinking = { type: 'disabled' };
            else {
                if (model.thinkingBudget < 1024 || model.thinkingBudget >= Number(result.max_tokens)) {
                    throw new Error('Anthropic thinkingBudget must be at least 1024 and smaller than maxOutputTokens.');
                }
                result.thinking = { type: 'enabled', budget_tokens: model.thinkingBudget };
                delete result.temperature;
            }
        }
    }
    if (compactionEffort !== undefined)
        applyCompactionEffort(result, model, format, compactionEffort);
    return result;
}
function parseRetryAfter(value, now = Date.now()) {
    const raw = (Array.isArray(value) ? value[0] : value)?.trim();
    if (!raw)
        return 0;
    const delay = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - now;
    return Number.isFinite(delay) ? Math.max(0, Math.min(delay, 30000)) : 0;
}
//# sourceMappingURL=requestOptions.js.map