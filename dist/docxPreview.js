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
exports.renderDocxPreview = renderDocxPreview;
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
const node_zlib_1 = require("node:zlib");
const node_url_1 = require("node:url");
const MAX_DOCX_BYTES = 64 * 1024 * 1024;
const MAX_ENTRY_BYTES = 32 * 1024 * 1024;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
function escapeHtml(value) {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}
function decodeXml(value) {
    return value
        .replace(/&#x([0-9a-f]+);/gi, (_match, hex) => {
        try {
            return String.fromCodePoint(Number.parseInt(hex, 16));
        }
        catch {
            return '';
        }
    })
        .replace(/&#(\d+);/g, (_match, decimal) => {
        try {
            return String.fromCodePoint(Number.parseInt(decimal, 10));
        }
        catch {
            return '';
        }
    })
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&');
}
function attribute(xml, name) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = new RegExp(`(?:^|\\s)${escaped}\\s*=\\s*["']([^"']*)["']`, 'i').exec(xml);
    return match ? decodeXml(match[1]) : undefined;
}
function findEndOfCentralDirectory(bytes) {
    const start = Math.max(0, bytes.length - 22 - 0xffff);
    for (let offset = bytes.length - 22; offset >= start; offset--) {
        if (bytes.readUInt32LE(offset) === 0x06054b50)
            return offset;
    }
    throw new Error('The DOCX archive is missing its ZIP directory.');
}
function readZip(bytes) {
    if (bytes.length > MAX_DOCX_BYTES)
        throw new Error('The DOCX file is larger than 64 MB.');
    const eocd = findEndOfCentralDirectory(bytes);
    const entries = bytes.readUInt16LE(eocd + 10);
    const directorySize = bytes.readUInt32LE(eocd + 12);
    const directoryOffset = bytes.readUInt32LE(eocd + 16);
    if (directoryOffset + directorySize > bytes.length)
        throw new Error('The DOCX ZIP directory is invalid.');
    const output = new Map();
    let cursor = directoryOffset;
    for (let index = 0; index < entries; index++) {
        if (cursor + 46 > bytes.length || bytes.readUInt32LE(cursor) !== 0x02014b50)
            throw new Error('The DOCX ZIP entry directory is invalid.');
        const method = bytes.readUInt16LE(cursor + 10);
        const compressedSize = bytes.readUInt32LE(cursor + 20);
        const uncompressedSize = bytes.readUInt32LE(cursor + 24);
        const nameLength = bytes.readUInt16LE(cursor + 28);
        const extraLength = bytes.readUInt16LE(cursor + 30);
        const commentLength = bytes.readUInt16LE(cursor + 32);
        const localOffset = bytes.readUInt32LE(cursor + 42);
        const name = bytes.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');
        cursor += 46 + nameLength + extraLength + commentLength;
        if (!name || name.endsWith('/'))
            continue;
        if (uncompressedSize > MAX_ENTRY_BYTES || compressedSize > MAX_ENTRY_BYTES)
            throw new Error(`The DOCX entry ${name} is too large.`);
        if (localOffset + 30 > bytes.length || bytes.readUInt32LE(localOffset) !== 0x04034b50)
            throw new Error(`The DOCX entry ${name} has an invalid local header.`);
        const localNameLength = bytes.readUInt16LE(localOffset + 26);
        const localExtraLength = bytes.readUInt16LE(localOffset + 28);
        const dataStart = localOffset + 30 + localNameLength + localExtraLength;
        const dataEnd = dataStart + compressedSize;
        if (dataEnd > bytes.length)
            throw new Error(`The DOCX entry ${name} is truncated.`);
        const compressed = bytes.subarray(dataStart, dataEnd);
        let content;
        if (method === 0)
            content = Buffer.from(compressed);
        else if (method === 8)
            content = (0, node_zlib_1.inflateRawSync)(compressed, { maxOutputLength: MAX_ENTRY_BYTES });
        else
            continue;
        if (content.length > MAX_ENTRY_BYTES)
            throw new Error(`The DOCX entry ${name} expands beyond its limit.`);
        output.set(name.replace(/\\/g, '/'), content);
    }
    return output;
}
function bodyChildren(documentXml) {
    const bodyStart = documentXml.search(/<w:body\b/i);
    if (bodyStart < 0)
        throw new Error('The DOCX document.xml has no document body.');
    const bodyContentStart = documentXml.indexOf('>', bodyStart) + 1;
    const bodyEnd = documentXml.search(/<\/w:body\s*>/i);
    if (bodyContentStart <= 0 || bodyEnd < bodyContentStart)
        throw new Error('The DOCX document body is incomplete.');
    const content = documentXml.slice(bodyContentStart, bodyEnd);
    const tagPattern = /<\/?w:(p|tbl)\b[^>]*>/gi;
    const blocks = [];
    let active;
    let match;
    while ((match = tagPattern.exec(content))) {
        const name = match[1].toLowerCase();
        const closing = /^<\//.test(match[0]);
        const selfClosing = /\/\s*>$/.test(match[0]);
        if (!active && !closing) {
            if (!selfClosing)
                active = { name, depth: 1, start: match.index };
            else
                blocks.push(content.slice(match.index, tagPattern.lastIndex));
            continue;
        }
        if (!active || name !== active.name)
            continue;
        if (closing)
            active.depth -= 1;
        else if (!selfClosing)
            active.depth += 1;
        if (active.depth === 0) {
            blocks.push(content.slice(active.start, tagPattern.lastIndex));
            active = undefined;
        }
    }
    return blocks;
}
function relationshipMap(relsXml) {
    const map = new Map();
    if (!relsXml)
        return map;
    const relationshipPattern = /<Relationship\b[^>]*>/gi;
    let match;
    while ((match = relationshipPattern.exec(relsXml))) {
        const id = attribute(match[0], 'Id');
        const target = attribute(match[0], 'Target');
        if (!id || !target || /^https?:/i.test(target))
            continue;
        const normalized = path.posix.normalize(path.posix.join('word', target.replace(/^\/+/, '')));
        if (normalized.startsWith('word/'))
            map.set(id, normalized);
    }
    return map;
}
function imageDataUri(bytes, filename) {
    if (bytes.length > MAX_IMAGE_BYTES)
        return undefined;
    const extension = path.extname(filename).toLowerCase();
    const mime = extension === '.png'
        ? 'image/png'
        : extension === '.jpg' || extension === '.jpeg'
            ? 'image/jpeg'
            : extension === '.gif'
                ? 'image/gif'
                : extension === '.svg'
                    ? 'image/svg+xml'
                    : extension === '.webp'
                        ? 'image/webp'
                        : undefined;
    return mime ? `data:${mime};base64,${bytes.toString('base64')}` : undefined;
}
function inlineHtml(xml, images) {
    const parts = [];
    let imageCount = 0;
    const pattern = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:tab\b[^>]*\/?\s*>|<w:br\b[^>]*\/?\s*>|<a:blip\b[^>]*>/gi;
    let match;
    while ((match = pattern.exec(xml))) {
        if (match[1] !== undefined) {
            parts.push(escapeHtml(decodeXml(match[1])));
            continue;
        }
        if (/w:tab/i.test(match[0])) {
            parts.push('&emsp;');
            continue;
        }
        if (/w:br/i.test(match[0])) {
            parts.push('<br>');
            continue;
        }
        const relation = attribute(match[0], 'r:embed');
        const source = relation ? images.get(relation) : undefined;
        if (source) {
            parts.push(`<img class="agy-docx-image" src="${source}" alt="Embedded image">`);
            imageCount += 1;
        }
    }
    return { html: parts.join(''), imageCount };
}
function renderParagraph(xml, images) {
    const inline = inlineHtml(xml, images);
    const style = attribute(xml.match(/<w:pPr\b[\s\S]*?<\/w:pPr>/i)?.[0] || '', 'w:val') || '';
    const heading = style.match(/heading\s*([1-6])/i)?.[1];
    const content = inline.html || '&nbsp;';
    if (heading)
        return { html: `<h${heading}>${content}</h${heading}>`, imageCount: inline.imageCount };
    const list = /<w:numPr\b/i.test(xml);
    return { html: `<p${list ? ' class="agy-docx-list"' : ''}>${list ? '• ' : ''}${content}</p>`, imageCount: inline.imageCount };
}
function renderTable(xml, images) {
    const rows = [];
    let imageCount = 0;
    const rowPattern = /<w:tr\b[\s\S]*?<\/w:tr>/gi;
    let row;
    while ((row = rowPattern.exec(xml))) {
        const cells = [];
        const cellPattern = /<w:tc\b[\s\S]*?<\/w:tc>/gi;
        let cell;
        while ((cell = cellPattern.exec(row[0]))) {
            const inline = inlineHtml(cell[0], images);
            imageCount += inline.imageCount;
            cells.push(`<td>${inline.html || '&nbsp;'}</td>`);
        }
        if (cells.length)
            rows.push(`<tr>${cells.join('')}</tr>`);
    }
    return { html: rows.length ? `<table><tbody>${rows.join('')}</tbody></table>` : '', imageCount };
}
function titleFromCore(coreXml) {
    if (!coreXml)
        return undefined;
    const match = /<dc:title\b[^>]*>([\s\S]*?)<\/dc:title>/i.exec(coreXml);
    return match ? decodeXml(match[1]).trim() || undefined : undefined;
}
function toLocalDocxPath(fileUrl) {
    let url;
    try {
        url = new URL(fileUrl);
    }
    catch {
        throw new Error('The preview target is not a valid file URL.');
    }
    if (url.protocol !== 'file:')
        throw new Error('DOCX preview only accepts local file URLs.');
    const filename = (0, node_url_1.fileURLToPath)(url);
    if (path.extname(filename).toLowerCase() !== '.docx')
        throw new Error('The selected file is not a DOCX document.');
    return filename;
}
function renderDocxPreview(fileUrl) {
    try {
        const filename = toLocalDocxPath(fileUrl);
        const bytes = fs.readFileSync(filename);
        const archive = readZip(bytes);
        const documentXml = archive.get('word/document.xml')?.toString('utf8');
        if (!documentXml)
            throw new Error('The DOCX archive has no word/document.xml.');
        const relationships = relationshipMap(archive.get('word/_rels/document.xml.rels')?.toString('utf8'));
        const images = new Map();
        for (const [relation, target] of relationships) {
            const data = archive.get(target);
            const uri = data ? imageDataUri(data, target) : undefined;
            if (uri)
                images.set(relation, uri);
        }
        const blocks = [];
        let paragraphs = 0;
        let tables = 0;
        let imageCount = 0;
        for (const block of bodyChildren(documentXml)) {
            if (/^<w:tbl\b/i.test(block)) {
                const table = renderTable(block, images);
                if (table.html) {
                    blocks.push(table.html);
                    tables += 1;
                    imageCount += table.imageCount;
                }
            }
            else if (/^<w:p\b/i.test(block)) {
                const paragraph = renderParagraph(block, images);
                blocks.push(paragraph.html);
                paragraphs += 1;
                imageCount += paragraph.imageCount;
            }
        }
        if (!blocks.length)
            blocks.push('<p class="agy-docx-empty">The document contains no readable paragraphs.</p>');
        const title = titleFromCore(archive.get('docProps/core.xml')?.toString('utf8')) || path.basename(filename);
        const html = `<article class="agy-docx-paper" aria-label="${escapeHtml(title)}">${blocks.join('')}</article>`;
        return { success: true, html, title, paragraphs, tables, images: imageCount };
    }
    catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
}
//# sourceMappingURL=docxPreview.js.map