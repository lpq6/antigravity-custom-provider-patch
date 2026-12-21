/** Extracts RevertToCascadeStepRequest.cascade_id (field 1). */
export declare function revertCascadeId(body: Buffer): string | undefined;
/** Extracts RevertToCascadeStepRequest.step_index (field 2). */
export declare function revertStepIndex(body: Buffer): number | undefined;
/**
 * RevertToCascadeStepRequest.conversation_only is field 6 in the native
 * protobuf. Setting it skips executor construction and lets the Language
 * Server update the conversation trajectory for custom-provider turns.
 */
export declare function setConversationOnly(body: Buffer): Buffer;
/** Returns true when a request uses the five-byte gRPC-Web envelope. */
export declare function isGrpcWebFramed(body: Buffer): boolean;
/** Encodes an empty unary response for gRPC-Web and Connect JSON transports. */
export declare function emptyRevertResponseBody(body: Buffer, contentType?: string): Buffer;
/**
 * Identifies a persisted conversation that contains a custom-provider model.
 * The database is read as bytes so the Language Server's open SQLite handle is
 * never disturbed while deciding how to route the RPC.
 */
export declare function isCustomProviderConversation(cascadeId: string | undefined, directory?: string): boolean;
//# sourceMappingURL=conversationRevert.d.ts.map