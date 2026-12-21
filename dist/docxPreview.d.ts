export interface DocxPreviewResult {
    success: boolean;
    html?: string;
    title?: string;
    paragraphs?: number;
    tables?: number;
    images?: number;
    error?: string;
}
export declare function renderDocxPreview(fileUrl: string): DocxPreviewResult;
//# sourceMappingURL=docxPreview.d.ts.map