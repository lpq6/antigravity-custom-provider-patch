import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

interface ProtoField {
  fieldNum: number;
  wireType: number;
  value: number | bigint | Buffer;
}

function readVarint(bytes: Buffer, offset: number): { value: number | bigint; offset: number } {
  let value = 0n;
  let shift = 0n;
  while (offset < bytes.length) {
    const byte = bytes[offset++];
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value, offset };
    shift += 7n;
    if (shift > 63n) throw new Error('protobuf varint is too long');
  }
  throw new Error('truncated protobuf varint');
}

function parseFields(bytes: Buffer): ProtoField[] {
  const fields: ProtoField[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    const tag = readVarint(bytes, offset);
    offset = tag.offset;
    const tagValue = typeof tag.value === 'bigint' ? Number(tag.value) : tag.value;
    const fieldNum = Math.floor(tagValue / 8);
    const wireType = tagValue & 7;
    if (fieldNum <= 0) throw new Error('invalid protobuf field number');
    if (wireType === 0) {
      const value = readVarint(bytes, offset);
      offset = value.offset;
      fields.push({ fieldNum, wireType, value: value.value });
    } else if (wireType === 2) {
      const length = readVarint(bytes, offset);
      offset = length.offset;
      const lengthValue = typeof length.value === 'bigint' ? Number(length.value) : length.value;
      const end = offset + lengthValue;
      if (end > bytes.length) throw new Error('truncated protobuf bytes field');
      fields.push({ fieldNum, wireType, value: bytes.subarray(offset, end) });
      offset = end;
    } else if (wireType === 1) {
      if (offset + 8 > bytes.length) throw new Error('truncated protobuf fixed64 field');
      fields.push({ fieldNum, wireType, value: bytes.subarray(offset, offset + 8) });
      offset += 8;
    } else if (wireType === 5) {
      if (offset + 4 > bytes.length) throw new Error('truncated protobuf fixed32 field');
      fields.push({ fieldNum, wireType, value: bytes.subarray(offset, offset + 4) });
      offset += 4;
    } else {
      throw new Error(`unsupported protobuf wire type ${wireType}`);
    }
  }
  return fields;
}

function encodeVarint(value: number | bigint): Buffer {
  const bytes: number[] = [];
  let current = typeof value === 'bigint' ? value : BigInt(Math.max(0, Math.floor(value)));
  if (current < 0n) current = 0n;
  do {
    let byte = Number(current & 0x7fn);
    current >>= 7n;
    if (current) byte |= 0x80;
    bytes.push(byte);
  } while (current);
  return Buffer.from(bytes);
}

function encodeField(field: ProtoField): Buffer {
  const tag = encodeVarint(field.fieldNum * 8 + field.wireType);
  if (field.wireType === 0) return Buffer.concat([tag, encodeVarint(field.value as number)]);
  const value = field.value as Buffer;
  return Buffer.concat([tag, encodeVarint(value.length), value]);
}

function parseJsonMessage(bytes: Buffer): Record<string, unknown> | undefined {
  const text = bytes.toString('utf8').trim();
  if (!text.startsWith('{')) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function jsonCascadeId(bytes: Buffer): string | undefined {
  const value = parseJsonMessage(bytes);
  const cascadeId = value?.cascadeId;
  return typeof cascadeId === 'string' && cascadeId ? cascadeId : undefined;
}

function jsonStepIndex(bytes: Buffer): number | undefined {
  const value = parseJsonMessage(bytes);
  const stepIndex = value?.stepIndex;
  return typeof stepIndex === 'number' && Number.isInteger(stepIndex) ? stepIndex : undefined;
}

function setJsonConversationOnly(bytes: Buffer): Buffer | undefined {
  const value = parseJsonMessage(bytes);
  if (!value) return undefined;
  return Buffer.from(JSON.stringify({ ...value, conversationOnly: true }), 'utf8');
}

function grpcFrame(payload: Buffer, flags: number): Buffer {
  const header = Buffer.alloc(5);
  header[0] = flags;
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

interface GrpcFrame {
  flags: number;
  payload: Buffer;
  start: number;
  end: number;
}

function parseGrpcFrames(body: Buffer): GrpcFrame[] {
  // Connect's `application/connect+proto` transport carries the protobuf
  // message directly. A raw protobuf message always starts with a field tag,
  // while gRPC-Web starts with one of the framing flags below. Treating a raw
  // Connect message as a frame makes the first four protobuf bytes become a
  // bogus frame length and is the source of the invalid-wire-format revert
  // error.
  if (body.length < 5 || ![0x00, 0x01, 0x80, 0x81].includes(body[0])) return [];
  const frames: GrpcFrame[] = [];
  let offset = 0;
  while (offset + 5 <= body.length) {
    const start = offset;
    const flags = body[offset];
    if (![0x00, 0x01, 0x80, 0x81].includes(flags)) return [];
    const length = body.readUInt32BE(offset + 1);
    offset += 5;
    const end = offset + length;
    if (end > body.length) return [];
    frames.push({ flags, payload: body.subarray(offset, end), start, end });
    offset = end;
  }
  return offset === body.length ? frames : [];
}

function replaceGrpcFrames(body: Buffer, transform: (frame: GrpcFrame) => Buffer): Buffer {
  const frames = parseGrpcFrames(body);
  if (frames.length === 0) return body;
  return Buffer.concat(
    frames.map((frame) => {
      const payload = transform(frame);
      return grpcFrame(payload, frame.flags);
    }),
  );
}

/** Extracts RevertToCascadeStepRequest.cascade_id (field 1). */
export function revertCascadeId(body: Buffer): string | undefined {
  try {
    const frames = parseGrpcFrames(body);
    if (frames.length === 0) {
      const jsonId = jsonCascadeId(body);
      if (jsonId) return jsonId;
      const field = parseFields(body).find((item) => item.fieldNum === 1 && item.wireType === 2);
      return field && Buffer.isBuffer(field.value) ? field.value.toString('utf8') : undefined;
    }
    for (const frame of frames) {
      // Request frames are uncompressed data frames. Trailer frames and compressed
      // payloads are left untouched because their bytes are not the request proto.
      if ((frame.flags & 0x80) !== 0 || (frame.flags & 0x01) !== 0) continue;
      const jsonId = jsonCascadeId(frame.payload);
      if (jsonId) return jsonId;
      const field = parseFields(frame.payload).find(
        (item) => item.fieldNum === 1 && item.wireType === 2,
      );
      if (field && Buffer.isBuffer(field.value)) return field.value.toString('utf8');
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** Extracts RevertToCascadeStepRequest.step_index (field 2). */
export function revertStepIndex(body: Buffer): number | undefined {
  try {
    const frames = parseGrpcFrames(body);
    const payloads = frames.length === 0
      ? [body]
      : frames
          .filter((frame) => (frame.flags & 0x80) === 0 && (frame.flags & 0x01) === 0)
          .map((frame) => frame.payload);
    for (const payload of payloads) {
      const jsonIndex = jsonStepIndex(payload);
      if (jsonIndex !== undefined) return jsonIndex;
      const field = parseFields(payload).find((item) => item.fieldNum === 2 && item.wireType === 0);
      if (!field) continue;
      const unsigned =
        typeof field.value === 'bigint'
          ? field.value
          : typeof field.value === 'number'
            ? BigInt(field.value)
            : undefined;
      if (unsigned === undefined) continue;
      return Number(BigInt.asIntN(32, unsigned));
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * RevertToCascadeStepRequest.conversation_only is field 6 in the native
 * protobuf. Setting it skips executor construction and lets the Language
 * Server update the conversation trajectory for custom-provider turns.
 */
export function setConversationOnly(body: Buffer): Buffer {
  try {
    const grpcFrames = parseGrpcFrames(body);
    if (grpcFrames.length === 0) {
      const json = setJsonConversationOnly(body);
      if (json) return json;
      const fields = parseFields(body);
      const existing = fields.find((item) => item.fieldNum === 6 && item.wireType === 0);
      if (existing) existing.value = 1;
      else fields.push({ fieldNum: 6, wireType: 0, value: 1 });
      return Buffer.concat(fields.map(encodeField));
    }

    let changed = false;
    const result = replaceGrpcFrames(body, (frame) => {
      if (changed || (frame.flags & 0x80) !== 0 || (frame.flags & 0x01) !== 0) return frame.payload;
      const json = setJsonConversationOnly(frame.payload);
      if (json) {
        changed = true;
        return json;
      }
      const fields = parseFields(frame.payload);
      const existing = fields.find((item) => item.fieldNum === 6 && item.wireType === 0);
      if (existing) existing.value = 1;
      else fields.push({ fieldNum: 6, wireType: 0, value: 1 });
      changed = true;
      return Buffer.concat(fields.map(encodeField));
    });
    return changed ? result : body;
  } catch {
    return body;
  }
}

/** Returns true when a request uses the five-byte gRPC-Web envelope. */
export function isGrpcWebFramed(body: Buffer): boolean {
  return parseGrpcFrames(body).length > 0;
}

/** Encodes an empty unary response for gRPC-Web and Connect JSON transports. */
export function emptyRevertResponseBody(body: Buffer, contentType = ''): Buffer {
  const isJson = contentType.toLowerCase().includes('json');
  const payload = isJson ? Buffer.from('{}', 'utf8') : Buffer.alloc(0);
  if (!isGrpcWebFramed(body)) return payload;

  const dataFrame = Buffer.alloc(5);
  dataFrame[0] = 0;
  dataFrame.writeUInt32BE(payload.length, 1);

  // gRPC-Web clients consume status from the body trailer frame. A response
  // header alone makes the native Antigravity client report "Missing trailer".
  const trailer = Buffer.from('grpc-status: 0\r\ngrpc-message: \r\n', 'ascii');
  const trailerFrame = Buffer.alloc(5);
  trailerFrame[0] = 0x80;
  trailerFrame.writeUInt32BE(trailer.length, 1);
  return Buffer.concat([dataFrame, payload, trailerFrame, trailer]);
}

function containsAny(bytes: Buffer, values: string[]): boolean {
  return values.some((value) => bytes.includes(Buffer.from(value, 'utf8')));
}

/**
 * Identifies a persisted conversation that contains a custom-provider model.
 * The database is read as bytes so the Language Server's open SQLite handle is
 * never disturbed while deciding how to route the RPC.
 */
export function isCustomProviderConversation(
  cascadeId: string | undefined,
  directory = path.join(os.homedir(), '.gemini', 'antigravity', 'conversations'),
): boolean {
  if (!cascadeId || !fs.existsSync(directory)) return false;
  const customKeys = [
    'MODEL_PLACEHOLDER_M400',
    'MODEL_PLACEHOLDER_M496',
    'MODEL_PLACEHOLDER_M580',
    // Older conversations may still contain these identities when the SQLite
    // migration could not acquire the Language Server's open database handle.
    // They must still enter conversation_only mode so RevertToCascadeStep does
    // not ask the vendor executor registry to construct the unknown model.
    'MODEL_PLACEHOLDER_M405',
    'MODEL_PLACEHOLDER_M467',
    'MODEL_PLACEHOLDER_M465',
  ];
  try {
    const files = fs
      .readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.db'))
      .map((entry) => path.join(directory, entry.name));
    const idBytes = Buffer.from(cascadeId, 'utf8');
    return files.some((filename) => {
      try {
        const bytes = fs.readFileSync(filename);
        return bytes.includes(idBytes) && containsAny(bytes, customKeys);
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}
