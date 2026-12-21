import { describe, expect, it } from 'vitest';
import {
  injectNativeCascadeModelConfigs,
  injectNativeModelList,
  nativeModelOrAliasJson,
  nativePickerModels,
  type NativePickerModel,
} from '../proxy/nativeModelList';

interface Field {
  number: number;
  wire: number;
  value: number | Buffer;
}

function readVarint(bytes: Buffer, offset: number): { value: number; offset: number } {
  let value = 0;
  let shift = 0;
  while (offset < bytes.length) {
    const byte = bytes[offset++];
    value |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value: value >>> 0, offset };
    shift += 7;
  }
  throw new Error('Truncated varint');
}

function fields(bytes: Buffer): Field[] {
  const result: Field[] = [];
  for (let offset = 0; offset < bytes.length; ) {
    const tag = readVarint(bytes, offset);
    offset = tag.offset;
    const number = tag.value >>> 3;
    const wire = tag.value & 7;
    if (wire === 0) {
      const decoded = readVarint(bytes, offset);
      result.push({ number, wire, value: decoded.value });
      offset = decoded.offset;
    } else if (wire === 2) {
      const length = readVarint(bytes, offset);
      offset = length.offset;
      result.push({ number, wire, value: bytes.subarray(offset, offset + length.value) });
      offset += length.value;
    } else throw new Error(`Unexpected protobuf wire type ${wire}`);
  }
  return result;
}

function stringField(message: Buffer, number: number): string | undefined {
  const field = fields(message).find((item) => item.number === number && item.wire === 2);
  return field?.value instanceof Buffer ? field.value.toString('utf8') : undefined;
}

function customModelMap(frame: Buffer): Map<string, Buffer> {
  expect(frame[0]).toBe(0);
  const length = frame.readUInt32BE(1);
  const wrapper = fields(frame.subarray(5, 5 + length));
  const catalogBytes = wrapper.find((item) => item.number === 1)?.value as Buffer;
  const catalog = fields(catalogBytes);
  const result = new Map<string, Buffer>();
  for (const entryField of catalog.filter((item) => item.number === 1)) {
    const entry = fields(entryField.value as Buffer);
    const key = stringField(entryField.value as Buffer, 1);
    const value = entry.find((item) => item.number === 2)?.value as Buffer;
    if (key) result.set(key, value);
  }
  return result;
}

function cascadeConfigs(frame: Buffer): Buffer[] {
  expect(frame[0]).toBe(0);
  return fields(frame.subarray(5, 5 + frame.readUInt32BE(1)))
    .filter((item) => item.number === 1 && item.value instanceof Buffer)
    .map((item) => item.value as Buffer);
}

const models: NativePickerModel[] = [
  {
    slug: 'custom-gemini-4-neon',
    displayName: 'gemini-4-neon',
    description: 'AgentRouter native Gemini API',
    placeholderId: 'MODEL_PLACEHOLDER_M400',
    placeholderValue: 1400,
    supportsImages: true,
    supportsThinking: true,
    maxTokens: 1_048_576,
    maxOutputTokens: 32_768,
    tokenizerType: 'LLAMA_WITH_SPECIAL',
    supportedMimeTypes: { 'image/png': true, 'text/plain': true },
  },
  {
    slug: 'custom-gemini-4-carbon',
    displayName: 'gemini-4-carbon',
    placeholderId: 'MODEL_PLACEHOLDER_M496',
    placeholderValue: 1496,
    supportsImages: true,
    supportsThinking: true,
    maxTokens: 1_048_576,
    maxOutputTokens: 32_768,
    tokenizerType: 'LLAMA_WITH_SPECIAL',
    supportedMimeTypes: { 'image/png': true, 'text/plain': true },
  },
  {
    slug: 'custom-gemini-4-neon1',
    displayName: 'gemini-4-neon1',
    placeholderId: 'MODEL_PLACEHOLDER_M580',
    placeholderValue: 1580,
    supportsImages: true,
    supportsThinking: true,
    maxTokens: 1_048_576,
    maxOutputTokens: 32_768,
    tokenizerType: 'LLAMA_WITH_SPECIAL',
    supportedMimeTypes: { 'image/png': true, 'text/plain': true },
  },
];

describe('native GetAvailableModels protobuf injection', () => {
  it('encodes ModelOrAlias oneofs using protobuf JSON member fields', () => {
    expect(nativeModelOrAliasJson(models[0])).toEqual({ model: 1400 });
  });

  it('creates a valid picker response from the empty unauthenticated catalogue shape', () => {
    const emptyGrpcMessage = Buffer.alloc(5);
    const result = injectNativeModelList(emptyGrpcMessage, models);
    const mapped = customModelMap(result);

    expect([...mapped.keys()]).toEqual(models.map((model) => model.slug));
    for (const model of models) {
      const details = fields(mapped.get(model.slug)!);
      const getString = (number: number) => stringField(mapped.get(model.slug)!, number);
      const getNumber = (number: number) => details.find((field) => field.number === number)?.value;
      expect(getString(1)).toBe(model.displayName);
      expect(getString(9)).toBe('LLAMA_WITH_SPECIAL');
      expect(getString(14)).toBe(model.description || '');
      expect(getNumber(2)).toBe(1);
      expect(getNumber(3)).toBe(1);
      expect(getNumber(6)).toBe(1);
      expect(getNumber(7)).toBe(1_048_576);
      expect(getNumber(8)).toBe(32_768);
      expect(getNumber(15)).toBe(model.placeholderValue);
      expect(getNumber(16)).toBe(24);
      expect(getNumber(17)).toBe(4);
    }
  });

  it('keeps existing upstream response fields and updates the model catalogue frame length', () => {
    const unknownCatalogField = Buffer.from([0x48, 0x07]);
    const wrapperResponseField = Buffer.concat([Buffer.from([0x0a, unknownCatalogField.length]), unknownCatalogField]);
    const grpcFrame = Buffer.alloc(5 + wrapperResponseField.length);
    grpcFrame[0] = 0;
    grpcFrame.writeUInt32BE(wrapperResponseField.length, 1);
    wrapperResponseField.copy(grpcFrame, 5);

    const result = injectNativeModelList(grpcFrame, models.slice(0, 1));
    const wrapper = fields(result.subarray(5));
    const catalog = fields(wrapper.find((field) => field.number === 1)?.value as Buffer);
    expect(catalog.some((field) => field.number === 9 && field.value === 7)).toBe(true);
    expect(result.readUInt32BE(1)).toBe(result.length - 5);
    expect(customModelMap(result).has('custom-gemini-4-neon')).toBe(true);
  });

  it('does not expose the retired Neon High alias in the old catalog response', () => {
    const result = injectNativeModelList(Buffer.alloc(5), nativePickerModels([
      {
        name: 'models/agentrouter-gemini-4-neon',
        slug: 'custom-gemini-4-neon',
        displayName: 'gemini-4-neon',
        description: 'AgentRouter native Gemini API',
        placeholderId: 'MODEL_PLACEHOLDER_M400',
        placeholderValue: 1400,
        supportsImages: true,
        supportsThinking: true,
        maxTokens: 1_048_576,
        maxOutputTokens: 32_768,
      },
    ]));
    const mapped = customModelMap(result);
    expect(mapped.has('custom-gemini-4-neon')).toBe(true);
    expect(mapped.has('custom-gemini-4-neon-legacy-high')).toBe(false);
  });

  it('builds native ClientModelConfig entries with selectable model enums', () => {
    const configs = cascadeConfigs(
      injectNativeCascadeModelConfigs(Buffer.alloc(5), models),
    );
    const decoded = configs.map((config) => {
      const configFields = fields(config);
      const alias = configFields.find((item) => item.number === 2)?.value as Buffer;
      const aliasModel = fields(alias).find((item) => item.number === 1)?.value;
      return {
        label: stringField(config, 1),
        enum: aliasModel,
        disabled: configFields.find((item) => item.number === 4)?.value,
        provider: configFields.find((item) => item.number === 10)?.value,
      };
    });
    expect(decoded.slice(0, 3).map((model) => model.enum)).toEqual([1400, 1496, 1580]);
    expect(decoded.slice(0, 3).map((model) => model.provider)).toEqual([4, 4, 4]);
    expect(decoded).toHaveLength(3);
  });

  it('replaces configured enums but preserves unrelated native cascade configs', () => {
    const native = Buffer.concat([
      Buffer.from([0x0a, 0x07, 0x0a, 0x01, 0x78, 0x12, 0x02, 0x08, 0x63]),
      Buffer.from([0x12, 0x00]),
    ]);
    const frame = Buffer.alloc(5 + native.length);
    frame.writeUInt32BE(native.length, 1);
    native.copy(frame, 5);
    const result = injectNativeCascadeModelConfigs(frame, models.slice(0, 1));
    const configs = cascadeConfigs(result);
    expect(configs).toHaveLength(2);
    expect(stringField(configs[1], 1)).toBe('x');
    expect(result.readUInt32BE(1)).toBe(result.length - 5);
  });

  it('removes retired M467 and M465 cascade configs while preserving native configs', () => {
    const varint = (value: number) => {
      const bytes: number[] = [];
      let current = value;
      do {
        let byte = current & 0x7f;
        current >>>= 7;
        if (current) byte |= 0x80;
        bytes.push(byte);
      } while (current);
      return Buffer.from(bytes);
    };
    const modelConfig = (label: string, enumValue: number) => {
      const encodedEnum = varint(enumValue);
      const alias = Buffer.concat([Buffer.from([0x08]), encodedEnum]);
      const config = Buffer.concat([
        Buffer.from([0x0a, Buffer.byteLength(label)]),
        Buffer.from(label),
        Buffer.from([0x12, alias.length]),
        alias,
      ]);
      return Buffer.concat([Buffer.from([0x0a, config.length]), config]);
    };
    const native = Buffer.concat([
      modelConfig('legacy-neon', 1467),
      modelConfig('legacy-neon-old', 1465),
      modelConfig('native', 63),
    ]);
    const frame = Buffer.alloc(5 + native.length);
    frame.writeUInt32BE(native.length, 1);
    native.copy(frame, 5);

    const result = injectNativeCascadeModelConfigs(frame, models.slice(0, 1));
    const labels = cascadeConfigs(result).map((config) => stringField(config, 1));
    expect(labels).toContain('native');
    expect(labels).not.toContain('legacy-neon');
    expect(labels).not.toContain('legacy-neon-old');
    expect(labels).toContain('gemini-4-neon');
  });
});
