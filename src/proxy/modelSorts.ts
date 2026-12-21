export interface NativeModelSortGroup {
  groupName?: unknown;
  modelLabels?: unknown;
  [key: string]: unknown;
}

export interface NativeModelSort {
  name: string;
  groups?: NativeModelSortGroup[];
  [key: string]: unknown;
}

/**
 * Put injected models in the category read by Antigravity's model picker.
 * Keep upstream categories and labels intact, and avoid adding a second copy
 * when a catalog refresh returns an already merged sort list.
 */
export function mergeRecommendedModelSorts(existing: unknown, modelLabels: string[]): NativeModelSort[] {
  const labels = [...new Set(modelLabels.filter((label) => typeof label === 'string' && label.trim()))];
  const sorts: NativeModelSort[] = (Array.isArray(existing) ? existing : [])
    .filter((sort): sort is Record<string, unknown> => Boolean(sort) && typeof sort === 'object' && !Array.isArray(sort))
    .filter((sort) => typeof sort.name === 'string')
    .map((sort) => ({
      ...sort,
      ...(Array.isArray(sort.groups)
        ? {
            groups: sort.groups
              .filter((group): group is Record<string, unknown> =>
                Boolean(group) && typeof group === 'object' && !Array.isArray(group))
              .map((group) => ({
                ...group,
                ...(Array.isArray(group.modelLabels) ? { modelLabels: [...group.modelLabels] } : {}),
              })),
          }
        : {}),
    })) as NativeModelSort[];

  const recommended = sorts.find((sort) => sort.name.trim().toLowerCase() === 'recommended');
  if (!recommended) {
    return [{ name: 'Recommended', groups: [{ groupName: '', modelLabels: labels }] }, ...sorts];
  }

  const groups = recommended.groups || [];
  const existingLabels = new Set(
    groups.flatMap((group) =>
      Array.isArray(group.modelLabels)
        ? group.modelLabels.filter((label): label is string => typeof label === 'string')
        : [],
    ),
  );
  const missing = labels.filter((label) => !existingLabels.has(label));
  if (missing.length) {
    let target = groups.find((group) => group.groupName === '');
    if (!target) {
      target = { groupName: 'Custom models', modelLabels: [] };
      groups.push(target);
    }
    const targetLabels = Array.isArray(target.modelLabels)
      ? target.modelLabels.filter((label): label is string => typeof label === 'string')
      : [];
    target.modelLabels = [...targetLabels, ...missing];
  }
  recommended.groups = groups;
  return sorts;
}
