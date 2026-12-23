import { randomUUID } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import { createTestPrismaClient, requireSafeTestDatabaseConfig } from "../helpers/test-database";
import { healthFixture } from "../helpers/signature-health-fixture";
import { sha256 } from "../../src/application/documents/pdf";
import { refreshNextDocument } from "../../src/infrastructure/persistence/prisma/prisma-document-refresh";

const prisma = createTestPrismaClient(requireSafeTestDatabaseConfig(process.env));
test.after(() => prisma.$disconnect());
const bytes = Buffer.from("%PDF-test");
const identity = { sha256: sha256(bytes), sizeBytes: bytes.length };
const old = new Date(Date.now() - 13 * 86400000);

test("background scan retains verified PDF during outages, renews and revokes, rejects stale writes", async () => {
  const org = await prisma.organization.create({ data: { displayName: "Refresh fixture" } });
  const doc = await prisma.document.create({ data: {
    organizationId: org.id, originalFilename: "file.pdf", storageProvider: "fake",
    storageBucket: "private", storageKey: randomUUID(), mimeType: "application/pdf",
    sizeBytes: BigInt(bytes.length), checksumSha256: identity.sha256, status: "AVAILABLE",
    uploadedAt: old, updatedAt: old,
  } });
  const where = { id: doc.id };
  const read = () => prisma.document.findUniqueOrThrow({ where });
  const age = () => prisma.document.update({ where, data: {
    updatedAt: old, malwareScannedAt: old, malwareScanStartedAt: old,
  } });
  const evidence = healthFixture(Date.now());
  let healthy = true;
  let infected = false;
  let duringRead = async () => {};
  const run = () => refreshNextDocument(prisma, {
    storage: {
      identity: () => { throw new Error(); }, async put() { throw new Error(); },
      async read(ref) {
        assert.equal(ref.key, doc.storageKey);
        await duringRead();
        return bytes;
      },
    },
    pdf: { async validate() { return { kind: "VALID", identity }; } },
    health: { async read() { return healthy ? evidence : null; } },
    scanner: { async scan() { return { kind: infected ? "MALWARE_DETECTED" : "OK", complete: true, identity }; } },
  }, org.id);
  assert.equal(await run(), "CLEAN");
  assert.equal(await run(), "IDLE");
  await age();
  healthy = false;
  assert.equal(await run(), "DEFERRED");
  assert.equal((await read()).malwareScanStatus, "CLEAN");
  assert.deepEqual((await read()).malwareScannedAt, old);
  assert.equal(await run(), "IDLE");
  healthy = true;
  await age();
  duringRead = async () => {
    assert.equal((await read()).malwareScanStatus, "CLEAN");
    assert.equal(await run(), "IDLE");
  };
  assert.equal(await run(), "CLEAN");
  assert.ok((await read()).malwareScannedAt! > old);
  await age();
  duringRead = async () => {
    await prisma.document.update({ where, data: { storageKey: randomUUID() } });
  };
  assert.equal(await run(), "CONFLICT");
  await prisma.document.update({ where, data: { storageKey: doc.storageKey, updatedAt: old } });
  duringRead = async () => {};
  infected = true;
  assert.equal(await run(), "INFECTED");
  assert.equal((await read()).malwareScanStatus, "INFECTED");
  await age();
  assert.equal(await run(), "IDLE");
});
