import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { createSignatureHealthProducer, type ProducerIO, type ProducerObservation } from "../../src/infrastructure/documents/signature-health-producer";
import { createProducerIO, readDaemonVersion } from "../../src/infrastructure/documents/signature-health-producer-io";
import { createPrivateHealthSnapshotReader, createSignatureHealthProvider } from "../../src/infrastructure/documents/signature-health-reader";
import { parseFreshclamEvidence, parseDaemonVersion } from "../../src/infrastructure/documents/freshclam-evidence";
import { healthFixture } from "../helpers/signature-health-fixture";
const now = Date.UTC(2026, 8, 14, 16, 5, 0);
const stamp = "Mon Sep 14 16:04:00 2026";
const prefix = `${stamp} -> `;
const names = ["main", "daily", "bytecode"] as const;
const versions = [63, 28123, 339];
// SYNTHETIC transcript using upstream 1.5.3 format strings. Not captured staging evidence.
function cycle(current = false) {
  return [ ...(current ? [] : [prefix + "--------------------------------------"]),
    ...[1, 0, 2].flatMap(i => [
      ...(current ? [] : [prefix + `${names[i]} database available for download (remote version: ${versions[i]})`]),
      prefix + `${names[i]}.cvd ${current ? "database is up-to-date" : "updated"} (version: ${versions[i]}, sigs: 1, f-level: 90, builder: synthetic)`]), ""].join("\n");
}
function fixture() {
  let sequence = 0; let locked = false; let invalidations = 0; let published: Uint8Array | undefined;
  let observation: ProducerObservation = { timeZone: "UTC", updaterLog: cycle(), daemonLog: prefix + "+++ Started at " + stamp + "\n" + prefix + "Reading databases from /synthetic\n" + prefix + "Loaded 3 signatures.\n", components: healthFixture(now).disk.components, sourceIdentity: "synthetic" };
  const io: ProducerIO = {
    async acquire() { if (locked) return false; locked = true; return true; }, async release() { locked = false; },
    async nextSequence() { return ++sequence; }, async collect() { return structuredClone(observation); },
    async version() { return `ClamAV 1.5.3/28123/${stamp}\0`; },
    async publish(bytes) { published = bytes; }, async invalidate() { invalidations++; published = undefined; },
  };
  return { io, set: (next: ProducerObservation) => { observation = next; }, observation,
    run: createSignatureHealthProducer("/run/clamav/clamd.ctl", io, { now: () => now, monotonic: () => 0 }),
    bytes: () => published, invalidations: () => invalidations };
}
async function settle() { await new Promise<void>(resolve => setImmediate(resolve)); }
test("healthy UPDATED and verified ALREADY_CURRENT reach actual reader; timestamp comes from completed cycle", async () => {
  const f = fixture();
  for (const current of [false, true]) {
    f.set({ ...f.observation, updaterLog: cycle() + (current ? cycle(true) : "") });
    assert.equal((await f.run()).result, "PUBLISHED"); await settle();
    const reader = createSignatureHealthProvider({ path: "/private/snapshot", socketPath: "/run/clamav/clamd.ctl" }, { async read() { return f.bytes()!; } }, () => now);
    const value = await reader.read({ signal: new AbortController().signal });
    assert.ok(value); const snapshot = JSON.parse(Buffer.from(f.bytes()!).toString());
    assert.equal(snapshot.evidence.updater.completedAt, now - 60_000);
    assert.equal(snapshot.evidence.updater.result, current ? "ALREADY_CURRENT" : "UPDATED");
  }
  assert.throws(() => parseFreshclamEvidence(cycle(true), f.observation.components, now));
});
test("future/expired, missing, partial and unsupported evidence never publishes healthy", async () => {
  const f = fixture();
  for (const log of ["", cycle().slice(0, -1), cycle().replace("--------------------------------------", "WARNING: secret-path"), cycle().replace("daily database available", "unknown"), "x".repeat(1_048_577)]) {
    f.set({ ...f.observation, updaterLog: log }); assert.equal((await f.run()).result, "UNTRUSTED"); await settle(); assert.equal(f.bytes(), undefined);
  }
  assert.throws(() => parseFreshclamEvidence(cycle(), f.observation.components, now - 60_001));
  assert.throws(() => parseFreshclamEvidence(cycle(), f.observation.components, now - 60_000 + 86_400_000));
});
test("failed updater or later validation/reload error invalidates without renewing timestamp or leaking raw text", async () => {
  const f = fixture(); assert.equal((await f.run()).result, "PUBLISHED"); await settle();
  f.set({ ...f.observation, updaterLog: cycle() + prefix + "ERROR: SECRET_SENTINEL\n" });
  assert.equal((await f.run()).result, "UNTRUSTED"); await settle(); assert.equal(f.bytes(), undefined);
  f.set({ ...f.observation, daemonLog: "WARNING: reload failed SECRET_SENTINEL" });
  assert.equal((await f.run()).result, "UNTRUSTED"); await settle(); assert.equal(f.invalidations(), 2);
});
test("observed mismatch/change and malformed/unavailable daemon rejected", async () => {
  for (const reply of ["PONG\0", `ClamAV 1.5.3/2/${stamp}\0`, `ClamAV 1.5.3/28123/${stamp}\0trailing`]) {
    const f = fixture(); f.io.version = async () => reply; assert.equal((await f.run()).result, "UNTRUSTED"); await settle();
  }
  const f = fixture(); let calls = 0;
  f.io.collect = async () => ({ ...f.observation, sourceIdentity: String(++calls) });
  assert.equal((await f.run()).result, "UNTRUSTED"); await settle();
  f.io.version = async () => { throw new Error("private socket"); };
  assert.equal((await f.run()).result, "UNTRUSTED");
  assert.throws(() => parseDaemonVersion("x".repeat(4097)));
});
test("five seconds includes collection and validation; stalled collector cannot publish later or overlap", async t => {
  const f = fixture(); let release!: (o: ProducerObservation) => void;
  f.io.collect = () => new Promise(resolve => { release = resolve; });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const pending = f.run(); for (let i = 0; i < 5; i++) await Promise.resolve();
    assert.equal((await f.run()).result, "BUSY"); t.mock.timers.tick(5000);
    assert.equal((await pending).result, "UNTRUSTED"); assert.equal((await f.run()).result, "BUSY");
    release(f.observation); await settle(); assert.equal(f.bytes(), undefined);
  } finally { t.mock.timers.reset(); }
  let monotonic = 0; const g = fixture();
  g.io.version = async () => { monotonic = 5000; return `ClamAV 1.5.3/28123/${stamp}\0`; };
  assert.equal((await createSignatureHealthProducer("/run/clamav/clamd.ctl", g.io, { now: () => now, monotonic: () => monotonic })()).result, "UNTRUSTED");
});
test("publication/invalidation failure explicit; no HEALTHY success on failed rename", async () => {
  const f = fixture(); f.io.publish = async () => { throw new Error("private path"); };
  assert.equal((await f.run()).result, "OPERATIONAL_FAILURE"); await settle(); assert.equal(f.bytes(), undefined);
  f.io.collect = async () => { throw new Error(); }; f.io.invalidate = async () => { throw new Error(); };
  assert.equal((await f.run()).result, "OPERATIONAL_FAILURE");
});
test("real atomic filesystem publication and lock; actual protected reader; stale sequence rejected", async () => {
  const directory = await mkdtemp(join(process.cwd(), "producer-fixture-"));
  try {
    const outputPath = join(directory, "health.json");
    const config = { timeZone: "UTC", socketPath: "/run/clamav/clamd.ctl", outputPath, updaterLog: join(directory, "updater.log"), daemonLog: join(directory, "daemon.log"), databaseDirectory: join(directory, "db"), updaterConfig: join(directory, "freshclam.conf"), updaterConfigSha256: "a".repeat(64), scannerUid: 999, outputGid: process.getgid!() };
    const io = createProducerIO(config, process.getuid!()); const other = createProducerIO(config, process.getuid!());
    const f = fixture(); io.collect = f.io.collect; io.version = f.io.version;
    assert.equal(await io.acquire(), true); assert.equal(await other.acquire(), false); await io.release();
    const run = createSignatureHealthProducer(config.socketPath, io, { now: () => now, monotonic: () => 0 });
    assert.equal((await run()).result, "PUBLISHED"); await settle();
    const older = await readFile(outputPath);
    const reader = createSignatureHealthProvider({ path: outputPath, socketPath: config.socketPath }, createPrivateHealthSnapshotReader(process.getuid!()), () => now);
    assert.ok(await reader.read({ signal: new AbortController().signal }));
    assert.equal((await run()).result, "PUBLISHED"); await settle(); assert.ok(await reader.read({ signal: new AbortController().signal }));
    await writeFile(outputPath, older); assert.equal(await reader.read({ signal: new AbortController().signal }), null);
    await io.invalidate(); assert.equal(await reader.read({ signal: new AbortController().signal }), null);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
test("Unix client bounded fake communication only; no live socket", async () => {
  // Aborted-before-connect must not open even the deliberately nonexistent endpoint.
  const c = new AbortController(); c.abort(); await assert.rejects(readDaemonVersion("/nonexistent/synthetic.sock", c.signal), /DAEMON_UNAVAILABLE/);
});

test("bounded source capture uses configured files and hashes actual synthetic database bytes", async () => {
  const fs = await import("node:fs/promises"); const { createHash } = await import("node:crypto");
  const directory = await mkdtemp(join(process.cwd(), "producer-fixture-"));
  try {
    const db = join(directory, "db"); await fs.mkdir(db, { mode: 0o700 });
    // Relevant actual staging directives; synthetic databases below are integrity fixtures only.
    const configText = "TestDatabases yes\nBytecode true\nLogVerbose no\nLogTime true\n";
    const config = { timeZone: "UTC", socketPath: "/run/clamav/clamd.ctl", outputPath: join(directory, "out"), updaterLog: join(directory, "u"), daemonLog: join(directory, "d"), databaseDirectory: db, updaterConfig: join(directory, "c"), updaterConfigSha256: createHash("sha256").update(configText).digest("hex"), scannerUid: 999, outputGid: process.getgid!() };
    await writeFile(config.updaterConfig, configText, { mode: 0o600 });
    await writeFile(config.updaterLog, cycle(), { mode: 0o600 });
    await writeFile(config.daemonLog, "Loaded 3 signatures.\n", { mode: 0o600 });
    for (let i = 0; i < names.length; i++) {
      const payload = Buffer.from("SYNTHETIC-NOT-A-SIGNED-DATABASE");
      const header = `ClamAV-VDB:synthetic:${versions[i]}:1:90:${createHash("md5").update(payload).digest("hex")}:synthetic:synthetic:0`;
      const bytes = Buffer.concat([Buffer.from(header.padEnd(512, " ")), payload]);
      await writeFile(join(db, `${names[i]}.cvd`), bytes, { mode: 0o600 });
      await writeFile(join(db, `${names[i]}-${versions[i]}.cvd.sign`), "synthetic", { mode: 0o600 });
    }
    const io = createProducerIO(config, process.getuid!());
    const capture = await io.collect(new AbortController().signal);
    assert.equal(capture.components.length, 3);
    assert.equal(capture.components[0].sha256, createHash("sha256").update(await readFile(join(db, "main.cvd"))).digest("hex"));
    // Synthetic legitimate CLD shape: no standalone .sign or payload-MD5 requirement.
    await fs.unlink(join(db, "daily.cvd"));
    await fs.unlink(join(db, "daily-28123.cvd.sign"));
    await writeFile(join(db, "daily.cld"), Buffer.from(`ClamAV-VDB:synthetic:28123:1:90:X:X:synthetic:0`.padEnd(512, " ") + "SYNTHETIC-CLD"), { mode: 0o600 });
    assert.equal((await io.collect(new AbortController().signal)).components[1].version, 28123);
    // Identity changes are observed; this is not cryptographic authentication.
    await fs.appendFile(join(db, "daily.cld"), "changed");
    assert.notEqual((await io.collect(new AbortController().signal)).components[1].sha256, capture.components[1].sha256);
    await fs.chmod(directory, 0o770);
    await assert.rejects(io.collect(new AbortController().signal), /PRIVATE_INPUT_REQUIRED/);
    await fs.chmod(directory, 0o700);
    await fs.rename(config.updaterLog, config.updaterLog + ".real");
    await fs.symlink(config.updaterLog + ".real", config.updaterLog);
    await assert.rejects(io.collect(new AbortController().signal), /PRIVATE_INPUT_REQUIRED/);
    await fs.unlink(config.updaterLog);
    await fs.rename(config.updaterLog + ".real", config.updaterLog);
    await fs.appendFile(join(db, "main.cvd"), "corruption");
    await assert.rejects(io.collect(new AbortController().signal), /DATABASE_INVALID/);
    // This verifies integrity plumbing only; it does not validate synthetic signatures.
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("known collection failures preserve exact allowlisted reason; unknown errors never leak", async () => {
  for (const reason of ["CANCELLED", "CONFIGURATION_CHANGED", "CONFIGURATION_INVALID", "DAEMON_LOG_INCOMPLETE", "DAEMON_UNAVAILABLE", "DATABASE_INVALID", "DATABASE_SET_UNCERTAIN", "INPUT_BOUND", "INPUT_CHANGED", "LOCK_REQUIRED", "OWNER_REQUIRED", "PRIVATE_INPUT_REQUIRED", "PUBLICATION_INVALID", "SEQUENCE_INVALID", "SEQUENCE_LOST"] as const) {
    const f = fixture(); f.io.collect = async () => { throw new Error(reason); };
    assert.deepEqual(await f.run(), {result:"UNTRUSTED", reason, phase:"COLLECT", durationMs:0});
    assert.equal(f.invalidations(),1); assert.equal(f.bytes(),undefined);
  }
  for (const error of [new Error("SECRET_SENTINEL /private/path"), "SECRET_SENTINEL", {message:"INPUT_CHANGED SECRET_SENTINEL"}]) {
    const f=fixture(); f.io.collect=async()=>{throw error;};
    const report=await f.run(); assert.equal(report.reason,"UNKNOWN_FAILURE");
    assert.ok(!JSON.stringify(report).includes("SECRET_SENTINEL"));
  }
  const f=fixture(); f.io.collect=async()=>{throw Object.assign(new Error("SECRET_SENTINEL"),{code:"ENOENT"});};
  assert.equal((await f.run()).reason,"INPUT_UNAVAILABLE");
});
test("actual evidence and comparison branches have bounded reasons and phases", async () => {
  for (const [log,reason] of [["bad\n","EVIDENCE_INVALID"],[cycle(true),"EVIDENCE_CONTINUITY_REQUIRED"]]) {
    const f=fixture(); f.set({...f.observation,updaterLog:log});
    const report=await f.run(); assert.equal(report.reason,reason);assert.equal(report.phase,"UPDATER");
  }
  const d=fixture();d.set({...d.observation,daemonLog:"bad\n"});assert.equal((await d.run()).reason,"DAEMON_UNCERTAIN");
  const c=fixture();let calls=0;c.io.collect=async()=>({...c.observation,sourceIdentity:String(++calls)});
  assert.equal((await c.run()).reason,"OBSERVATION_CHANGED");
  const v=fixture();v.io.version=async()=>`ClamAV 1.5.3/2/${stamp}\0`;
  assert.equal((await v.run()).reason,"HEALTH_IDENTITY_INVALID");
});
test("operational errors override rejection; acquire and cleanup are classified without changing outcomes", async () => {
  const f=fixture();f.io.publish=async()=>{throw new Error("SECRET");};
  assert.equal((await f.run()).reason,"PUBLICATION_FAILED");
  f.io.invalidate=async()=>{throw new Error("SECRET");};
  assert.deepEqual(await f.run(),{result:"OPERATIONAL_FAILURE",reason:"INVALIDATION_FAILED",phase:"INVALIDATE",durationMs:0});
  f.io.release=async()=>{throw new Error("SECRET");};
  assert.equal((await f.run()).reason,"INVALIDATION_FAILED");
  const a=fixture();a.io.acquire=async()=>{throw new Error("SECRET");};
  assert.deepEqual(await a.run(),{result:"OPERATIONAL_FAILURE",reason:"UNKNOWN_FAILURE",phase:"ACQUIRE",durationMs:0});
  const r=fixture();r.io.release=async()=>{throw new Error("SECRET");};
  assert.equal((await r.run()).reason,"RELEASE_FAILED");
  const b=fixture();b.io.acquire=async()=>false;
  assert.deepEqual(await b.run(),{result:"BUSY",reason:null,phase:"ACQUIRE",durationMs:0});
  const p=fixture();assert.deepEqual(await p.run(),{result:"PUBLISHED",reason:null,phase:"COMPLETE",durationMs:0});
});
test("deadline and clock rejection retain original budget and invalidation", async () => {
  const f=fixture();let elapsed=0;f.io.collect=async()=>{elapsed=5000;return f.observation;};
  const report=await createSignatureHealthProducer("/run/clamav/clamd.ctl",f.io,{now:()=>now,monotonic:()=>elapsed})();
  assert.equal(report.reason,"DEADLINE_EXCEEDED");assert.equal(report.durationMs,5000);assert.equal(f.invalidations(),1);
  const c=fixture();let wall=now;c.io.collect=async()=>{wall--;return c.observation;};
  assert.equal((await createSignatureHealthProducer("/run/clamav/clamd.ctl",c.io,{now:()=>wall,monotonic:()=>0})()).reason,"CLOCK_MOVED_BACKWARDS");
});

test("protected checkpoint survives process replacement, boot boundaries, log rotation and incremental updates", async () => {
  const fs = await import("node:fs/promises");
  const { createHash } = await import("node:crypto");
  const dir = await mkdtemp(join(process.cwd(), "checkpoint-fixture-"));
  const text = "TestDatabases yes\nBytecode yes\nLogVerbose no\nLogTime yes\n";
  const config = { timeZone: "UTC", socketPath: "/run/clamav/clamd.ctl",
    updaterLog: join(dir, "updater"), daemonLog: join(dir, "daemon"), databaseDirectory: join(dir, "db"),
    updaterConfig: join(dir, "fresh"), updaterConfigSha256: createHash("sha256").update(text).digest("hex"),
    outputPath: join(dir, "health"), scannerUid: 999, outputGid: process.getgid!() };
  const started = fixture().observation.daemonLog;
  const marker = prefix + "--------------------------------------\n";
  let wall = now, daily = 28123;
  let engine = "1.5.4";
  async function expectResult(expected: "PUBLISHED" | "UNTRUSTED") {
    const io = createProducerIO(config, process.getuid!());
    io.version = async () => `ClamAV ${engine}/${daily}/${stamp}\0`;
    const report = await createSignatureHealthProducer(config.socketPath, io, { now: () => wall, monotonic: () => 0 })();
    assert.equal(report.result, expected, JSON.stringify(report));
    return report;
  }
  // Group-writable inputs are rejected. Keep fixture permissions independent of the shell umask.
  const writePrivate = (path: string, data: string) => writeFile(path, data, { mode: 0o600 });
  async function writeDb(name: string, version: number, payload: string) {
    const md5 = createHash("md5").update(payload).digest("hex");
    const header = `ClamAV-VDB:date:${version}:1:90:${md5}:fixture:fixture:0`.padEnd(512, " ");
    await writePrivate(join(config.databaseDirectory, name + ".cvd"), header + payload);
  }
  try {
    await fs.mkdir(config.databaseDirectory, { mode: 0o700 });
    for (const [i, name] of names.entries()) await writeDb(name, versions[i], "fixture");
    await writePrivate(config.updaterConfig, text);
    await writePrivate(config.updaterLog, cycle());
    await writePrivate(config.daemonLog, started);
    await expectResult("PUBLISHED");
    const checkpoint = config.outputPath + ".checkpoint";
    assert.equal((await fs.stat(checkpoint)).mode & 0o777, 0o600);
    const original = await readFile(checkpoint, "utf8");
    await fs.chmod(config.updaterConfig, 0o660);
    const rejected = await expectResult("UNTRUSTED");
    assert.equal(rejected.reason, "PRIVATE_INPUT_REQUIRED");
    assert.equal(await readFile(checkpoint, "utf8"), original);
    await fs.chmod(config.updaterConfig, 0o600);
    engine = "1.5.5";
    await fs.appendFile(config.updaterLog, marker);
    await expectResult("UNTRUSTED");
    assert.equal(await readFile(checkpoint, "utf8"), original);
    await fs.appendFile(config.updaterLog, cycle(true));
    await fs.appendFile(config.daemonLog, started);
    await expectResult("PUBLISHED");
    assert.equal(JSON.parse(await readFile(config.outputPath, "utf8")).evidence.daemon.engineVersion, engine);

    engine = "1.6.0";
    assert.equal((await expectResult("UNTRUSTED")).phase, "VERSION");
    engine = "1.5.6";
    await fs.rename(config.updaterLog, config.updaterLog + ".1");
    await writePrivate(config.updaterLog, marker + cycle(true));
    await fs.rename(config.daemonLog, config.daemonLog + ".1");
    await writePrivate(config.daemonLog, started);
    await expectResult("PUBLISHED");

    assert.equal(JSON.parse(await readFile(config.outputPath, "utf8")).evidence.daemon.engineVersion, engine);
    await writeDb("main", 63, "different contents with the same version");
    await expectResult("UNTRUSTED");
    await writeDb("main", 63, "fixture");
    const advance = cycle(true).replace("daily.cvd database is up-to-date (version: 28123",
      "daily database available for update (local version: 28123, remote version: 28124)\n" + prefix + "daily.cvd updated (version: 28124");
    daily = 28124;
    await writeDb("daily", daily, "updated fixture");
    await expectResult("UNTRUSTED");
    await fs.appendFile(config.updaterLog, advance);
    await expectResult("UNTRUSTED"); // disk change is still waiting for a daemon load
    await fs.appendFile(config.daemonLog, started);
    await expectResult("PUBLISHED");

    wall += 86_400_000;
    await expectResult("UNTRUSTED");
    await assert.rejects(fs.stat(config.outputPath), { code: "ENOENT" });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
