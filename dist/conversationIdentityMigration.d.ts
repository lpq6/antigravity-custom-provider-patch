export interface ConversationIdentityMigrationResult {
    directory: string;
    filesScanned: number;
    filesChanged: number;
    replacements: number;
    failures: string[];
}
/**
 * Migrate persisted Antigravity conversations before the Language Server
 * opens them and immediately before a revert. RevertToCascadeStep only
 * carries a cascade ID and step index; the executor model key is loaded from
 * the conversation database. M467, M465, and the old M405 alias are rewritten
 * to M400, which is the canonical custom Neon executor identity.
 */
export declare function migrateLegacyConversationModelKeys(directory?: string, allowOpaqueFallback?: boolean): ConversationIdentityMigrationResult;
//# sourceMappingURL=conversationIdentityMigration.d.ts.map