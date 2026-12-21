export interface LocalConversationRevertResult {
    databasePath: string;
    requestedStepIndex: number | undefined;
    targetStepIndex: number;
    removedSteps: number;
    removedExecutorMetadata: number;
    removedGenerationMetadata: number;
    removedParentReferences: number;
}
export interface StaleConversationRepairResult {
    databasePath: string;
    targetStepIndex: number;
    removedSteps: number;
    updatedGenerationMetadata: number;
}
/**
 * Repairs databases left with a canceled tool/executor suffix after a native
 * client restart. The Language Server is started after the proxy, so this
 * runs before its SQLite handles are opened.
 */
export declare function repairStaleConversationTrajectories(directory?: string): {
    filesScanned: number;
    filesChanged: number;
    repairs: StaleConversationRepairResult[];
    failures: string[];
};
/**
 * Applies the trajectory-only part of RevertToCascadeStep for recovery tools.
 * The normal native Undo path forwards conversation_only to the Language
 * Server so its in-memory cascade state and SQLite trajectory change together.
 */
export declare function revertLocalConversation(cascadeId: string, requestedStepIndex: number | undefined, directory?: string): LocalConversationRevertResult;
//# sourceMappingURL=conversationTrajectory.d.ts.map