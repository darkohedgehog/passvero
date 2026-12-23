import "server-only";
import { trustedProvenance } from "@/src/application/documents/malware-scan";
import { getProductionPrismaClient } from "../persistence/prisma/production-prisma-runtime";
import { refreshNextDocument } from "../persistence/prisma/prisma-document-refresh";
import { publicDocumentDeliveryEnabled } from "../public-dpp/public-document-runtime";
import { parseDocumentStorageConfig, SupabaseDocumentStorage } from "../storage/supabase-document-storage";
import { ClamavUnixScanner } from "./clamav-unix-scanner";
import { parseDocumentScanConfig } from "./document-scan-config";
import { createQpdfBrokerPort } from "./qpdf-broker-client";
import { createSignatureHealthProvider } from "./signature-health-reader";

function createPorts() {
  const config = parseDocumentScanConfig(JSON.parse(process.env.DOCUMENT_SCAN_CONFIG ?? ""));
  return {
    health: createSignatureHealthProvider({ path: config.healthEvidencePath, socketPath: config.clamavSocketPath }),
    pdf: createQpdfBrokerPort(),
    scanner: new ClamavUnixScanner(config.clamavSocketPath, new Set(config.malwareSignatures)),
    storage: new SupabaseDocumentStorage(parseDocumentStorageConfig({
      url: process.env.DOCUMENT_STORAGE_SUPABASE_URL, key: process.env.DOCUMENT_STORAGE_SUPABASE_KEY,
      bucket: process.env.DOCUMENT_STORAGE_BUCKET, environment: process.env.PASSVERO_RUNTIME_ENV,
    })),
  };
}

let started = false;
export function startDocumentRefresh() {
  if (started) return;
  started = true;
  let ports: ReturnType<typeof createPorts> | undefined;
  let lastProblem: string | undefined;
  function warn(reason: string) {
    if (reason !== lastProblem) console.warn("document-refresh", reason);
    lastProblem = reason;
  }
  async function tick() {
    try {
      if (!publicDocumentDeliveryEnabled()) return;
      ports ??= createPorts();
      const evidence = await ports.health.read({ signal: AbortSignal.timeout(5000) });
      if (!trustedProvenance(evidence, Date.now())) {
        warn("SIGNATURES_UNTRUSTED");
        return;
      }
      for (let index = 0; index < 10; index++) {
        const outcome = await refreshNextDocument(getProductionPrismaClient(), ports);
        if (outcome === "IDLE" || outcome === "CONFLICT") break;
        if (outcome === "DEFERRED") {
          warn(outcome);
          return;
        }
        console.info("document-refresh", outcome);
      }
      lastProblem = undefined;
    } catch {
      warn("OPERATIONAL_FAILURE");
    } finally {
      setTimeout(tick, 60_000).unref();
    }
  }
  setTimeout(tick, 10_000).unref();
}
