export interface NativePickerModel {
  slug: string;
  displayName: string;
  description?: string;
  placeholderId: string;
  placeholderValue: number;
  supportsImages: boolean;
  supportsThinking: boolean;
  maxTokens: number;
  maxOutputTokens: number;
  tokenizerType: string;
  supportedMimeTypes: Record<string, boolean>;
  disabled?: boolean;
  isRecommended?: boolean;
  provider?: number;
}

interface ProtoField {
  fieldNum: number;
  wireType: number;
  value: number | Buffer;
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

function field(tag: number, value: Buffer): Buffer {
  return Buffer.concat([encodeVarint(tag), encodeVarint(value.length), value]);
}

function varintField(fieldNum: number, value: number): Buffer {
  return Buffer.concat([encodeVarint(fieldNum << 3), encodeVarint(value)]);
}

function bytesField(fieldNum: number, value: Buffer): Buffer {
  return field((fieldNum << 3) | 2, value);
}

function stringField(fieldNum: number, value: string): Buffer {
  return bytesField(fieldNum, Buffer.from(value, 'utf8'));
}

function parseVarint(bytes: Buffer, offset: number): { value: number; offset: number } {
  let value = 0;
  let shift = 0;
  while (offset < bytes.length) {
    const byte = bytes[offset++];
    value |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value: value >>> 0, offset };
    shift += 7;
    if (shift > 35) throw new Error('Protobuf varint is too long');
  }
  throw new Error('Truncated protobuf varint');
}

function parseFields(bytes: Buffer): ProtoField[] {
  const result: ProtoField[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    const tag = parseVarint(bytes, offset);
    offset = tag.offset;
    const fieldNum = tag.value >>> 3;
    const wireType = tag.value & 7;
    if (wireType === 0) {
      const value = parseVarint(bytes, offset);
      offset = value.offset;
      result.push({ fieldNum, wireType, value: value.value });
    } else if (wireType === 2) {
      const length = parseVarint(bytes, offset);
      offset = length.offset;
      const end = offset + length.value;
      if (end > bytes.length) throw new Error('Truncated protobuf length-delimited field');
      result.push({ fieldNum, wireType, value: bytes.subarray(offset, end) });
      offset = end;
    } else if (wireType === 1) {
      if (offset + 8 > bytes.length) throw new Error('Truncated protobuf fixed64 field');
      result.push({ fieldNum, wireType, value: bytes.subarray(offset, offset + 8) });
      offset += 8;
    } else if (wireType === 5) {
      if (offset + 4 > bytes.length) throw new Error('Truncated protobuf fixed32 field');
      result.push({ fieldNum, wireType, value: bytes.subarray(offset, offset + 4) });
      offset += 4;
    } else {
      throw new Error(`Unsupported protobuf wire type ${wireType}`);
    }
  }
  return result;
}

function mapEntry(key: string, value: Buffer): Buffer {
  return Buffer.concat([stringField(1, key), bytesField(2, value)]);
}

function modelDetails(model: NativePickerModel): Buffer {
  const parts = [
    stringField(1, model.displayName),
    varintField(2, model.supportsImages ? 1 : 0),
    varintField(3, model.supportsThinking ? 1 : 0),
    varintField(6, 1),
    varintField(7, model.maxTokens),
    varintField(8, model.maxOutputTokens),
    stringField(9, model.tokenizerType),
    stringField(14, model.description || ''),
    varintField(15, model.placeholderValue),
    varintField(16, 24),
    varintField(17, 4),
  ];
  for (const [mimeType, supported] of Object.entries(model.supportedMimeTypes)) {
    const mimeEntry = Buffer.concat([stringField(1, mimeType), varintField(2, supported ? 1 : 0)]);
    parts.push(bytesField(32, mimeEntry));
  }
  return Buffer.concat(parts);
}

function sortGroup(models: NativePickerModel[]): Buffer {
  const ids = models.flatMap((model) => [stringField(2, model.slug)]);
  return Buffer.concat([stringField(1, 'Custom models'), ...ids]);
}

function modelSort(models: NativePickerModel[]): Buffer {
  return Buffer.concat([stringField(1, 'Custom models'), bytesField(2, sortGroup(models))]);
}

function buildFetchResponse(models: NativePickerModel[], existing: Buffer): Buffer {
  const existingFields = parseFields(existing);
  const customSlugs = new Set(models.map((model) => model.slug));
  const modelEntries = models.map((model) => bytesField(1, mapEntry(model.slug, modelDetails(model))));
  const preservedModels = existingFields
    .filter((item) => item.fieldNum === 1 && item.wireType === 2)
    .filter((item) => {
      const entry = parseFields(item.value as Buffer);
      const key = entry.find((part) => part.fieldNum === 1 && part.wireType === 2)?.value;
      const details = entry.find((part) => part.fieldNum === 2 && part.wireType === 2)?.value;
      const enumValue = Buffer.isBuffer(details) ? modelDetailEnum(details) : undefined;
      return (
        (!Buffer.isBuffer(key) || !customSlugs.has(key.toString('utf8'))) &&
        enumValue !== 1467 &&
        enumValue !== 1465 &&
        enumValue !== 1405
      );
    })
    .map((item) => bytesField(1, item.value as Buffer));
  const preserved = existingFields
    .filter((item) => item.fieldNum !== 1 && item.fieldNum !== 3)
    .map((item) => {
      if (item.wireType === 0) return varintField(item.fieldNum, item.value as number);
      return bytesField(item.fieldNum, item.value as Buffer);
    });
  const existingSorts = existingFields
    .filter((item) => item.fieldNum === 3)
    .map((item) => bytesField(3, item.value as Buffer));
  return Buffer.concat([...modelEntries, ...preservedModels, ...preserved, ...existingSorts, bytesField(3, modelSort(models))]);
}

function grpcDataFrame(payload: Buffer, flags = 0): Buffer {
  const header = Buffer.alloc(5);
  header[0] = flags;
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

function modelOrAlias(model: NativePickerModel): Buffer {
  // ModelOrAlias.model is the enum consumed by ClientModelConfig. Keeping the
  // enum in this nested message is what makes the native composer retain the
  // selected model when it starts a conversation.
  return varintField(1, model.placeholderValue);
}

/** Protobuf JSON flattens ModelOrAlias's oneof to its selected member field. */
export function nativeModelOrAliasJson(model: NativePickerModel): { model: number } {
  return { model: model.placeholderValue };
}

function cascadeModelConfig(model: NativePickerModel): Buffer {
  const parts = [
    stringField(1, model.displayName),
    bytesField(2, modelOrAlias(model)),
    varintField(4, model.disabled ? 1 : 0),
    varintField(5, model.supportsImages ? 1 : 0),
    varintField(6, 1),
    varintField(7, 0),
    varintField(10, model.provider ?? 4),
    varintField(11, model.isRecommended === false ? 0 : 1),
    stringField(14, model.description || ''),
    varintField(19, model.supportsThinking ? 1 : 0),
  ];
  for (const [mimeType, supported] of Object.entries(model.supportedMimeTypes)) {
    if (supported) parts.push(stringField(18, mimeType));
  }
  return Buffer.concat(parts);
}

function modelEnum(config: Buffer): number | undefined {
  const modelOrAliasField = parseFields(config).find((item) => item.fieldNum === 2 && item.wireType === 2);
  if (!modelOrAliasField || !Buffer.isBuffer(modelOrAliasField.value)) return undefined;
  const modelField = parseFields(modelOrAliasField.value).find((item) => item.fieldNum === 1 && item.wireType === 0);
  return typeof modelField?.value === 'number' ? modelField.value : undefined;
}

function modelDetailEnum(details: Buffer): number | undefined {
  const field = parseFields(details).find((item) => item.fieldNum === 15 && item.wireType === 0);
  return typeof field?.value === 'number' ? field.value : undefined;
}

function buildCascadeResponse(models: NativePickerModel[], existing: Buffer): Buffer {
  const existingFields = parseFields(existing);
  const customEnums = new Set(models.map((model) => model.placeholderValue));
  // M467, M465, and the old M405 alias were emitted by earlier versions of the
  // bridge as Neon identities. Preserve unrelated native configs, but never
  // preserve these retired aliases or the picker can reintroduce them into a
  // chat and native undo will fail with "Unknown model key".
  const retiredEnums = new Set([1467, 1465, 1405]);
  const preserved = existingFields
    .filter(
      (item) =>
        !(
          item.fieldNum === 1 &&
          item.wireType === 2 &&
          (customEnums.has(modelEnum(item.value as Buffer) ?? -1) ||
            retiredEnums.has(modelEnum(item.value as Buffer) ?? -1))
        ),
    )
    .map((item) => (item.wireType === 0 ? varintField(item.fieldNum, item.value as number) : bytesField(item.fieldNum, item.value as Buffer)));
  const configs = models.map((model) => bytesField(1, cascadeModelConfig(model)));
  const visibleModels = models.filter((model) => !model.disabled);
  const group = Buffer.concat([
    stringField(1, 'Custom models'),
    ...visibleModels.map((model) => stringField(2, model.displayName)),
  ]);
  const sort = Buffer.concat([stringField(1, 'Custom models'), bytesField(2, group)]);
  return Buffer.concat([...configs, ...preserved, bytesField(2, sort)]);
}

/** Inject ClientModelConfig entries used by the native Antigravity picker. */
export function injectNativeCascadeModelConfigs(response: Buffer, models: NativePickerModel[]): Buffer<ArrayBufferLike> {
  if (!models.length) return response;
  let frame: Buffer<ArrayBufferLike>;
  let trailing: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  if (response.length >= 5) {
    const length = response.readUInt32BE(1);
    if (5 + length > response.length) throw new Error('Invalid gRPC-Web cascade model response frame');
    frame = response.subarray(0, 5 + length);
    trailing = response.subarray(5 + length);
  } else if (response.length === 0) {
    frame = grpcDataFrame(Buffer.alloc(0));
  } else {
    throw new Error('Invalid gRPC-Web cascade model response');
  }
  if (frame[0] !== 0) return response;
  const updated = buildCascadeResponse(models, frame.subarray(5));
  return Buffer.concat([grpcDataFrame(updated), trailing]);
}

/**
 * Build the native Language Server model response even when its upstream
 * response is empty because the user is not signed in. Existing non-model
 * catalog fields are preserved, and any gRPC-Web trailer frames remain intact.
 */
export function injectNativeModelList(response: Buffer, models: NativePickerModel[]): Buffer<ArrayBufferLike> {
  if (!models.length) return response;
  let frame: Buffer<ArrayBufferLike>;
  let trailing: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  if (response.length >= 5) {
    const length = response.readUInt32BE(1);
    if (5 + length > response.length) throw new Error('Invalid gRPC-Web model response frame');
    frame = response.subarray(0, 5 + length);
    trailing = response.subarray(5 + length);
  } else if (response.length === 0) {
    frame = grpcDataFrame(Buffer.alloc(0));
  } else {
    throw new Error('Invalid gRPC-Web model response');
  }

  if (frame[0] !== 0) return response;
  const wrapper = frame.subarray(5);
  const wrapperFields = parseFields(wrapper);
  const responseField = wrapperFields.find((item) => item.fieldNum === 1 && item.wireType === 2);
  const existingFetch = responseField ? (responseField.value as Buffer) : Buffer.alloc(0);
  const updatedFetch = buildFetchResponse(models, existingFetch);
  const otherWrapperFields = wrapperFields
    .filter((item) => item !== responseField)
    .map((item) => (item.wireType === 0 ? varintField(item.fieldNum, item.value as number) : bytesField(item.fieldNum, item.value as Buffer)));
  const updatedWrapper = Buffer.concat([bytesField(1, updatedFetch), ...otherWrapperFields]);
  return Buffer.concat([grpcDataFrame(updatedWrapper), trailing]);
}

export function nativePickerModels(
  models: Array<{
    name: string;
    slug?: string;
    displayName: string;
    description: string;
    placeholderId?: string;
    placeholderValue?: number;
    supportsImages: boolean;
    supportsThinking: boolean;
    maxTokens: number;
    maxOutputTokens: number;
  }>,
): NativePickerModel[] {
  return models.flatMap((model) => {
    if (!model.placeholderId || !Number.isInteger(model.placeholderValue)) return [];
    const base: NativePickerModel = {
        slug: model.slug || model.name.replace(/^models\//, ''),
        displayName: model.displayName,
        description: model.description,
        placeholderId: model.placeholderId,
        placeholderValue: model.placeholderValue,
        supportsImages: model.supportsImages,
        supportsThinking: model.supportsThinking,
        maxTokens: model.maxTokens,
        maxOutputTokens: model.maxOutputTokens,
        tokenizerType: 'LLAMA_WITH_SPECIAL',
        supportedMimeTypes: {
          'text/plain': true,
          'text/markdown': true,
          'text/html': true,
          'text/css': true,
          'text/xml': true,
          'text/csv': true,
          'application/json': true,
          'application/pdf': true,
          ...(model.supportsImages
            ? { 'image/png': true, 'image/jpeg': true, 'image/webp': true, 'image/gif': true }
            : {}),
        },
    };
    return [base];
  });
}

/**
 * Keep the cascade catalog aligned with the executable model identities.
 *
 * Historical M465 and the old M405 alias are not canonical executor identities.
 * Adding either to the native cascade catalog makes the picker appear to
 * support a model that the Language Server cannot resolve consistently, so old
 * records are migrated to canonical M400 before this response is served.
 */
export function nativeCascadePickerModels(models: NativePickerModel[]): NativePickerModel[] {
  return models;
}
