export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs" && process.env.NODE_ENV === "production"
      && process.env.NEXT_PHASE !== "phase-production-build"
      && process.env.DOCUMENT_SCAN_ENABLED === "true") {
    const { startDocumentRefresh } = await import("./src/infrastructure/documents/document-refresh");
    startDocumentRefresh();
  }
}
