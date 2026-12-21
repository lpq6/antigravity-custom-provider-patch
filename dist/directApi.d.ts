import { type BrowserWindowInstance } from 'electron';
export declare function isDirectApiMode(): boolean;
export declare function hasDirectApiModels(): boolean;
export declare function isDirectApiWindow(window: BrowserWindowInstance): boolean;
export declare function hasEmbeddedDirectApiWindow(): boolean;
export declare function isCreatingDirectApiWindow(): boolean;
/** Replace the vendor Hub document inside an existing Antigravity window. */
export declare function embedDirectApiInWindow(window: BrowserWindowInstance): void;
/** Catch the vendor window when its startup creates it after our ready callback. */
export declare function embedExistingDirectApiWindow(): void;
export declare function registerDirectApi(): void;
export declare function openDirectApiWindow(force?: boolean): void;
export declare function installDirectApiWindowPolicy(): void;
export declare function closeDirectApiWindow(): void;
//# sourceMappingURL=directApi.d.ts.map