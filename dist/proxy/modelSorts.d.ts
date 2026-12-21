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
export declare function mergeRecommendedModelSorts(existing: unknown, modelLabels: string[]): NativeModelSort[];
//# sourceMappingURL=modelSorts.d.ts.map