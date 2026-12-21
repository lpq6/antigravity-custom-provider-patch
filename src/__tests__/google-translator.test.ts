import { describe, expect, it } from 'vitest';
import { mapGeminiToGoogle, mapGoogleChunkToGemini } from '../proxy/translators/google';

const PLACEHOLDER_SIGNATURE = 'skip_thought_signature_validator';
const PROTOJSON_PLACEHOLDER = Buffer.from(PLACEHOLDER_SIGNATURE, 'utf8').toString('base64');

describe('Google Gemini translator native tool signatures', () => {
  it('uses the AGY Lab placeholder for streamed function calls', () => {
    const result = mapGoogleChunkToGemini(
      {
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: { name: 'run_command', args: { CommandLine: 'echo smoke' }, id: 'provider-call-id' },
                  thoughtSignature: 'provider-private-signature',
                },
              ],
            },
          },
        ],
      },
      'gemini-4-neon',
    );

    expect(result?.content?.parts).toEqual([
      {
        functionCall: { name: 'run_command', args: { CommandLine: 'echo smoke' } },
        thoughtSignature: PROTOJSON_PLACEHOLDER,
      },
    ]);
    expect(Buffer.from(PROTOJSON_PLACEHOLDER, 'base64').toString('utf8')).toBe(PLACEHOLDER_SIGNATURE);
  });

  it('decodes the native placeholder before forwarding the next tool-result request', () => {
    const result = mapGeminiToGoogle(
      {
        contents: [
          {
            role: 'model',
            parts: [
              {
                functionCall: { name: 'run_command', args: { CommandLine: 'echo smoke' } },
                thoughtSignature: PROTOJSON_PLACEHOLDER,
              },
            ],
          },
        ],
      },
      'gemini-4-neon',
    ) as { contents: Array<{ parts: Array<{ thoughtSignature?: string }> }> };

    expect(result.contents[0].parts[0].thoughtSignature).toBe(PLACEHOLDER_SIGNATURE);
  });

  it('keeps the terminal STOP chunk after a tool call', () => {
    const result = mapGoogleChunkToGemini(
      { candidates: [{ content: { role: 'model', parts: [{ text: '' }] }, finishReason: 'STOP' }] },
      'gemini-4-neon',
    );

    expect(result).toMatchObject({ content: { parts: [], role: 'model' }, finishReason: 'STOP' });
  });
});
