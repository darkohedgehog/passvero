import { randomUUID } from "node:crypto";
import type { PrismaClient, Document } from "@/src/generated/prisma/client";
import { RESCAN_INTERVAL_MS } from "@/src/application/documents/access-policy";
import { DOCUMENT_SECURITY_POLICY_VERSION as policyVersion } from "@/src/application/documents/document-security-policy";
import { scanAuditMetadata, terminalScanSchema } from "@/src/application/documents/malware-scan";
import { inspectDocument } from "@/src/application/documents/scan-document";

const retryable = [
  "TIMEOUT", "INTERRUPTED", "SCANNER_INTERRUPTED", "SCANNER_NOT_READY",
  "SCANNER_UNAVAILABLE", "SIGNATURES_UNTRUSTED", "PDF_VALIDATION_FAILED",
];
const retryDelay = 5 * 60_000;

function unchanged(row: Document) {
  return {
    id: row.id, organizationId: row.organizationId, status: row.status, updatedAt: row.updatedAt,
    malwareScanStatus: row.malwareScanStatus, malwareScanAttemptId: row.malwareScanAttemptId,
    malwarePolicyVersion: row.malwarePolicyVersion, checksumSha256: row.checksumSha256,
    sizeBytes: row.sizeBytes, storageProvider: row.storageProvider, storageKey: row.storageKey,
    storageBucket: row.storageBucket, mimeType: row.mimeType,
  };
}

// updatedAt acts as a compare-and-swap token and a durable retry delay.
// Never hold a transaction across storage, qpdf or clamd I/O.
export async function refreshNextDocument(
  prisma: PrismaClient,
  ports: Parameters<typeof inspectDocument>[0],
  organizationId?: string,
) {
  const started = new Date();
  const row = await prisma.document.findFirst({
    where: {
      organizationId, status: "AVAILABLE", mimeType: "application/pdf", organization: { status: "ACTIVE" },
      updatedAt: { lte: new Date(started.getTime() - 120_000) },
      OR: [
        { malwareScanStatus: "CLEAN", malwareScannedAt: { lte: new Date(started.getTime() - RESCAN_INTERVAL_MS) } },
        { malwareScanStatus: "CLEAN", malwarePolicyVersion: { lt: policyVersion } },
        { malwareScanStatus: "UNSCANNED" },
        { malwareScanStatus: "ERROR", malwareFailureCode: { in: retryable }, updatedAt: { lte: new Date(started.getTime() - retryDelay) } },
        { malwareScanStatus: "PENDING", malwareScanStartedAt: { lte: new Date(started.getTime() - retryDelay) } },
      ],
      AND: [{ OR: [{ malwarePolicyVersion: null }, { malwarePolicyVersion: { lte: policyVersion } }] }],
    },
    orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
  });
  if (!row) return "IDLE";
  const guard = unchanged(row);
  const claimed = await prisma.document.updateMany({ where: guard, data: { updatedAt: started } });
  if (!claimed.count) return "CONFLICT";

  const signal = AbortSignal.timeout(90_000);
  const result = terminalScanSchema.parse(await inspectDocument(ports, {
    identity: { sha256: row.checksumSha256, sizeBytes: Number(row.sizeBytes) },
    storage: { provider: row.storageProvider, bucket: row.storageBucket, key: row.storageKey },
  }, signal));
  const attemptId = randomUUID();
  const deferred = result.status === "ERROR" && retryable.includes(result.failureCode);
  const completed = new Date();
  const attempt = { malwareScanAttemptId: attemptId, malwareScanStartedAt: started, malwarePolicyVersion: policyVersion };
  const data = result.status === "ERROR" ? {
    ...attempt, malwareScanStatus: result.status, malwareFailureCode: result.failureCode,
    malwareScannedAt: null, malwareScanSha256: null, malwareScanner: null,
    malwareEngineVersion: null, malwareSignatureVersion: null,
  } : {
    ...attempt, malwareScanStatus: result.status, malwareFailureCode: null,
    malwareScannedAt: completed, malwareScanSha256: result.identity.sha256,
    malwareScanner: result.provenance.scanner, malwareEngineVersion: result.provenance.engineVersion,
    malwareSignatureVersion: result.provenance.signatureVersion,
  };
  return prisma.$transaction(async tx => {
    if (completed < started || (signal.aborted && result.status === "CLEAN")) return "DEFERRED";
    const saved = await tx.document.updateMany({
      where: { ...guard, updatedAt: started, organization: { status: "ACTIVE" } },
      data: deferred && row.malwareScanStatus === "CLEAN" ? { updatedAt: completed } : data,
    });
    if (!saved.count) return "CONFLICT";
    const outcome = deferred ? "DEFERRED" : result.status;
    await tx.auditLog.create({ data: {
      organizationId: row.organizationId, action: "DOCUMENT_MALWARE_SCAN_" + outcome,
      entityType: "DOCUMENT", entityId: row.id, correlationId: attemptId,
      summary: "Background document scan.", metadata: scanAuditMetadata({ attemptId, policyVersion }, result),
    } });
    return outcome;
  });
}
