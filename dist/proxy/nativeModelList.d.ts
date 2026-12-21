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
/** Protobuf JSON flattens ModelOrAlias's oneof to its selected member field. */
export declare function nativeModelOrAliasJson(model: NativePickerModel): {
    model: number;
};
/** Inject ClientModelConfig entries used by the native Antigravity picker. */
export declare function injectNativeCascadeModelConfigs(response: Buffer, models: NativePickerModel[]): Buffer<ArrayBufferLike>;
/**
 * Build the native Language Server model response even when its upstream
 * response is empty because the user is not signed in. Existing non-model
 * catalog fields are preserved, and any gRPC-Web trailer frames remain intact.
 */
export declare function injectNativeModelList(response: Buffer, models: NativePickerModel[]): Buffer<ArrayBufferLike>;
export declare function nativePickerModels(models: Array<{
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
}>): NativePickerModel[];
/**
 * Keep the cascade catalog aligned with the executable model identities.
 *
 * Historical M465 and the old M405 alias are not canonical executor identities.
 * Adding either to the native cascade catalog makes the picker appear to
 * support a model that the Language Server cannot resolve consistently, so old
 * records are migrated to canonical M400 before this response is served.
 */
export declare function nativeCascadePickerModels(models: NativePickerModel[]): NativePickerModel[];
//# sourceMappingURL=nativeModelList.d.ts.map