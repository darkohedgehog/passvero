import { DOCUMENT_SECURITY_POLICY_VERSION } from "./document-security-policy";
import type { DocumentRecord } from "./contracts";
import { scanLeaseExpired } from "./malware-scan";

export interface DocumentScanState {
  readonly status: "UNSCANNED" | "PENDING" | "CLEAN" | "INFECTED" | "ERROR";
  readonly attemptId: string | null;
  readonly startedAt: number | null;
  readonly scannedAt: number | null;
  readonly sha256: string | null;
  readonly policyVersion: number | null;
}
export const RESCAN_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
export function storedCleanVerdict(row: DocumentRecord, now: number): boolean {
  const scan = row.scan;
  return row.status === "AVAILABLE" && scan?.status === "CLEAN"
    && scan.policyVersion === DOCUMENT_SECURITY_POLICY_VERSION
    && scan.sha256 === row.checksumSha256 && /^[a-f0-9]{64}$/.test(scan.sha256)
    && scan.scannedAt !== null && Number.isSafeInteger(scan.scannedAt) && scan.scannedAt > 0
    && Number.isFinite(now) && now >= scan.scannedAt;
}

// Private delivery retains the existing freshness requirement.
export function cleanDocumentEligible(row: DocumentRecord, now: number): boolean {
  const scannedAt = row.scan?.scannedAt;
  return scannedAt != null && storedCleanVerdict(row, now) && now - scannedAt <= RESCAN_INTERVAL_MS;
}
export function documentScanStatus(row: DocumentRecord, now: number) {
  const scan = row.scan;
  const recoverable = row.status === "AVAILABLE" && scan?.status === "PENDING"
    && scan.startedAt !== null && scanLeaseExpired(scan.startedAt, now);
  return { status: scan?.status ?? "UNSCANNED", available: row.status === "AVAILABLE",
    cleanEligible: cleanDocumentEligible(row, now), recoverable,
    expectedAttemptId: recoverable ? scan?.attemptId ?? null : null };
}
