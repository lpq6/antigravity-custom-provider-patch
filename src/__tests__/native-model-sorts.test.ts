import { describe, expect, it } from 'vitest';
import { mergeRecommendedModelSorts } from '../proxy/modelSorts';

describe('mergeRecommendedModelSorts', () => {
  it('creates the Recommended category when the upstream has no model sorts', () => {
    expect(mergeRecommendedModelSorts(undefined, ['gemini-4-neon', 'gemini-4-carbon'])).toEqual([
      {
        name: 'Recommended',
        groups: [{ groupName: '', modelLabels: ['gemini-4-neon', 'gemini-4-carbon'] }],
      },
    ]);
  });

  it('appends custom labels to the existing Recommended group without duplicates', () => {
    const existing = [
      {
        name: 'Recommended',
        groups: [{ groupName: '', modelLabels: ['native-gemini'] }],
      },
      {
        name: 'Fast',
        groups: [{ groupName: 'Fast', modelLabels: ['native-fast'] }],
      },
    ];

    expect(mergeRecommendedModelSorts(existing, ['gemini-4-neon', 'gemini-4-neon'])).toEqual([
      {
        name: 'Recommended',
        groups: [{ groupName: '', modelLabels: ['native-gemini', 'gemini-4-neon'] }],
      },
      {
        name: 'Fast',
        groups: [{ groupName: 'Fast', modelLabels: ['native-fast'] }],
      },
    ]);
    expect(existing[0].groups[0].modelLabels).toEqual(['native-gemini']);
  });

  it('adds a custom subgroup when Recommended only has named subgroups', () => {
    expect(
      mergeRecommendedModelSorts(
        [{ name: 'Recommended', groups: [{ groupName: 'Google', modelLabels: ['native-gemini'] }] }],
        ['gemini-4-neon'],
      ),
    ).toEqual([
      {
        name: 'Recommended',
        groups: [
          { groupName: 'Google', modelLabels: ['native-gemini'] },
          { groupName: 'Custom models', modelLabels: ['gemini-4-neon'] },
        ],
      },
    ]);
  });

  it('preserves other categories and puts Recommended first when it is missing', () => {
    expect(mergeRecommendedModelSorts([{ name: 'Fast', groups: [] }], ['gemini-4-neon'])).toEqual([
      { name: 'Recommended', groups: [{ groupName: '', modelLabels: ['gemini-4-neon'] }] },
      { name: 'Fast', groups: [] },
    ]);
  });
});
