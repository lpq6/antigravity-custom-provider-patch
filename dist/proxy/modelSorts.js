"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.mergeRecommendedModelSorts = mergeRecommendedModelSorts;
/**
 * Put injected models in the category read by Antigravity's model picker.
 * Keep upstream categories and labels intact, and avoid adding a second copy
 * when a catalog refresh returns an already merged sort list.
 */
function mergeRecommendedModelSorts(existing, modelLabels) {
    const labels = [...new Set(modelLabels.filter((label) => typeof label === 'string' && label.trim()))];
    const sorts = (Array.isArray(existing) ? existing : [])
        .filter((sort) => Boolean(sort) && typeof sort === 'object' && !Array.isArray(sort))
        .filter((sort) => typeof sort.name === 'string')
        .map((sort) => ({
        ...sort,
        ...(Array.isArray(sort.groups)
            ? {
                groups: sort.groups
                    .filter((group) => Boolean(group) && typeof group === 'object' && !Array.isArray(group))
                    .map((group) => ({
                    ...group,
                    ...(Array.isArray(group.modelLabels) ? { modelLabels: [...group.modelLabels] } : {}),
                })),
            }
            : {}),
    }));
    const recommended = sorts.find((sort) => sort.name.trim().toLowerCase() === 'recommended');
    if (!recommended) {
        return [{ name: 'Recommended', groups: [{ groupName: '', modelLabels: labels }] }, ...sorts];
    }
    const groups = recommended.groups || [];
    const existingLabels = new Set(groups.flatMap((group) => Array.isArray(group.modelLabels)
        ? group.modelLabels.filter((label) => typeof label === 'string')
        : []));
    const missing = labels.filter((label) => !existingLabels.has(label));
    if (missing.length) {
        let target = groups.find((group) => group.groupName === '');
        if (!target) {
            target = { groupName: 'Custom models', modelLabels: [] };
            groups.push(target);
        }
        const targetLabels = Array.isArray(target.modelLabels)
            ? target.modelLabels.filter((label) => typeof label === 'string')
            : [];
        target.modelLabels = [...targetLabels, ...missing];
    }
    recommended.groups = groups;
    return sorts;
}
//# sourceMappingURL=modelSorts.js.map