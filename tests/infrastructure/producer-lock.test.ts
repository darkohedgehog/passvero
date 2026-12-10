import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { acquireProducerLock } from "../../src/infrastructure/documents/producer-lock";

test("Linux lock releases after abrupt loss of the producer", { skip: process.platform !== "linux", timeout: 15000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "passvero-lock-"));
  const lock = join(dir, "writer.lock");
  const moduleUrl = pathToFileURL(join(process.cwd(), "src/infrastructure/documents/producer-lock.ts")).href;
  const code = `const m = await import(${JSON.stringify(moduleUrl)});
    await (m.acquireProducerLock ?? m.default.acquireProducerLock)(process.argv[1]);
    process.stdout.write("ready"); setInterval(() => {}, 60000);`;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code, lock],
    { stdio: ["ignore", "pipe", "inherit"] });
  const exited = once(child, "exit");
  try {
    await Promise.race([once(child.stdout, "data"), exited.then(() => { throw new Error("producer exited before ready"); })]);
    assert.equal(await acquireProducerLock(lock), null);
    child.kill("SIGKILL");
    await exited;
    for (let i = 0; i < 50; i++) {
      const release = await acquireProducerLock(lock);
      if (release) { await release(); return; }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail("lock retained after producer exit");
  } finally { child.kill(); await rm(dir, { recursive: true, force: true }); }
});
