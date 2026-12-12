import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { defaultConfig } from "../../src/common/config.js";
import { documentIdFor, operationIdFor } from "../../src/common/hashing.js";
import type { CanonicalSession, SessionReference } from "../../src/common/types.js";
import { OriginAdapter } from "../../src/adapters/origin.js";
import { PiAdapter } from "../../src/adapters/pi.js";
import { type HindsightClient, HindsightRequestNotSentError } from "../../src/hindsight/client.js";
import { indexedDocuments } from "../../src/importer/evidence.js";
import { scan, sourceMatches } from "../../src/importer/scanner.js";
import { StateDatabase } from "../../src/importer/state-db.js";
import { ImportWorker } from "../../src/importer/worker.js";

const A = "8e54dabf-aeec-42d2-bf52-624531206134";
const B = "fb8f3210-7606-4558-90d9-18dc7581194c";
const timestamp = "2026-01-01T00:00:00.000Z";
const doc = (id: string) => documentIdFor("pi", id);

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-hm-identity-"));
  const config = defaultConfig(root);
  config.requireImportApproval = false;
  config.sessionSettleSeconds = 0;
  const file = path.join(config.sourceRoots.pi, "custom.jsonl");
  await fs.mkdir(config.sourceRoots.pi, { recursive: true });
  let state = new StateDatabase(config.stateDatabase);
  t.after(async () => { state.close(); await fs.rm(root, { recursive: true, force: true }); });
  const retained: Array<{ document: string; operation: string; content: string }> = [];
  let interrupt = false;
  const client = {
    ensureBank: async () => undefined, assertBankConfiguration: async () => undefined, assertExtractionAvailable: async () => undefined,
    retainWithOperationId: async (session: CanonicalSession, operation: string, _signal: AbortSignal, beforeSend: () => void) => {
      beforeSend();
      if (interrupt) { interrupt = false; throw new HindsightRequestNotSentError(); }
      assert.equal(operation, operationIdFor(config.hindsight.bankId, session.documentId, session.canonicalHash));
      retained.push({ document: session.documentId, operation, content: await session.readContent() });
      return { operation_id: operation };
    },
    waitForOperation: async () => undefined,
  } as unknown as HindsightClient;
  return {
    config, file, retained, get state() { return state; },
    reopen() { state.close(); state = new StateDatabase(config.stateDatabase); },
    interrupt() { interrupt = true; },
    run: () => new ImportWorker(config, state, client).runOnce(),
    scan: () => scan(config, state, { source: "pi" }),
    write: (id: string | undefined, content = "same evidence", child = false) => fs.writeFile(file, [
      { type: "session", version: 3, id, timestamp, ...(child ? { parentSession: "/parent.jsonl" } : {}) },
      ...(child ? [{ type: "session_info", name: "worker#deadbeef" }] : []),
      { type: "message", id: "turn", timestamp, message: { role: "user", content } },
    ].map(row => JSON.stringify(row)).join("\n") + "\n"),
  };
}

test("desktop identity follows the pinned generation for logical, stable and physical locators", async t => {
  const f = await fixture(t);
  const root = f.config.sourceRoots.pi;
  const logical = path.join(root, "desktop", "sessions");
  const stable = path.join(root, "current");
  const physical = path.join(root, "generation-one");
  const next = path.join(root, "generation-two");
  for (const dir of [logical, physical, next]) await fs.mkdir(dir, { recursive: true });
  await f.write(A);
  const filename = path.basename(f.file);
  const pinned = path.join(physical, filename);
  await fs.copyFile(f.file, pinned);
  await fs.symlink(physical, stable, "dir");
  const adapter = new OriginAdapter(new PiAdapter(physical), "desktop", physical, logical, stable);
  const entries: SessionReference[] = [];
  for await (const entry of adapter.discover()) entries.push(entry);
  const [discovered] = entries;
  assert.ok(discovered);
  assert.equal(discovered.nativeSessionId, A);
  assert.equal(discovered.logicalLocator, path.join(logical, filename));
  assert.equal(discovered.locator, path.join(stable, filename));
  // Neither the old logical location nor the rotated feed is the pinned file.
  await f.write(B);
  await fs.copyFile(f.file, path.join(logical, filename));
  await fs.copyFile(f.file, path.join(next, filename));
  await fs.unlink(stable);
  await fs.symlink(next, stable, "dir");
  const locators: string[] = [discovered.logicalLocator, discovered.locator, pinned];
  for (const id of [A, B]) {
    if (id === B) await fs.copyFile(f.file, pinned);
    for (const locator of locators) {
      const reference: SessionReference = { ...discovered, locator, sourcePath: locator };
      assert.equal(await sourceMatches(adapter, reference, A), id === A, locator);
      assert.equal(await sourceMatches(adapter, reference, B), id === B, locator);
    }
  }
});

test("reused Pi path retains two independent documents, including across restart and return to A", async t => {
  const f = await fixture(t);
  for (const id of [A, B]) {
    await f.write(id, `unique evidence for ${id}`);
    assert.equal((await f.scan()).queued, 1);
    assert.equal((await f.run()).completed, 1);
    f.reopen();
  }
  assert.deepEqual(f.retained.map(row => row.document), [doc(A), doc(B)]);
  assert.notEqual(f.retained[0]!.operation, f.retained[1]!.operation);
  for (const id of [A, B]) {
    const stored = f.state.getSession("pi", id)!;
    assert.equal(stored.acknowledgedHash, indexedDocuments(f.config).get(doc(id))?.canonicalHash);
    assert.equal(f.state.getLatestGeneration("pi", id)?.state, "completed");
  }
  assert.equal(f.state.getSession("pi", A)?.status, "source_missing");
  await f.write(A, `unique evidence for ${A}`);
  assert.equal((await f.scan()).queued, 0);
  assert.equal(f.state.getSession("pi", A)?.status, "imported");
  assert.equal(f.state.getSession("pi", B)?.status, "source_missing");
});

test("a fallback binds to only the first real header, even after path reuse and rename", async t => {
  const f = await fixture(t);
  await f.write(undefined);
  const fallback = (await f.scan()).results[0]!.nativeSessionId;
  assert.match(fallback, /^fallback-/);
  assert.equal((await f.run()).completed, 1);
  f.reopen();
  await f.write(A, "session A resumed");
  assert.equal((await f.scan()).results[0]!.nativeSessionId, fallback);
  assert.equal((await f.run()).completed, 1);
  f.reopen();
  await f.write(B, "independent session B");
  assert.equal((await f.scan()).results[0]!.nativeSessionId, B);
  assert.equal((await f.run()).completed, 1);
  await f.write(A, "session A moved");
  await fs.rename(f.file, `${f.file}.moved.jsonl`);
  assert.equal((await f.scan()).results[0]!.nativeSessionId, fallback);
  assert.equal((await f.run()).completed, 1);
  assert.deepEqual(f.retained.map(row => row.document), [doc(fallback), doc(fallback), doc(B), doc(fallback)]);
});

test("an incomplete first header can settle to a native ID but cannot rebind later", async t => {
  const f = await fixture(t);
  await fs.writeFile(f.file, '{"type":"session","id":"');
  const first = (await f.scan()).results[0]!;
  assert.equal(first.status, "empty_after_normalization");
  assert.match(first.nativeSessionId, /^fallback-/);
  await f.write(A);
  const preview = await scan(f.config, f.state, { source: "pi", inventoryOnly: true });
  assert.equal(preview.results[0]!.nativeSessionId, first.nativeSessionId);
  assert.equal(f.state.boundNativeId("pi", first.nativeSessionId), undefined);
  assert.equal((await f.scan()).queued, 1);
  assert.equal((await f.run()).completed, 1);
  assert.equal(f.state.boundNativeId("pi", first.nativeSessionId), A);
  await fs.writeFile(f.file, "");
  assert.equal((await f.scan()).errors, 1);
  assert.ok(indexedDocuments(f.config).has(doc(first.nativeSessionId)));
  await f.write(B);
  assert.equal((await f.scan()).results[0]!.nativeSessionId, B);
  assert.equal((await f.run()).completed, 1);
  assert.deepEqual(f.retained.map(row => row.document), [doc(first.nativeSessionId), doc(B)]);
});

test("legacy fallback exclusions are honored without excluding a different native session", async t => {
  const f = await fixture(t);
  await f.write(undefined);
  const fallback = (await f.scan()).results[0]!.nativeSessionId;
  f.state.recordExclusionTombstone({ source: "pi", nativeSessionId: fallback, documentId: doc(A), locator: f.file, label: "private", normalizedLabel: "private", createdAt: timestamp, updatedAt: timestamp });
  await f.write(A);
  assert.equal((await f.scan()).configured, 1);
  await f.write(B);
  assert.equal((await f.scan()).queued, 1);
  assert.equal((await f.run()).completed, 1);
  assert.deepEqual(f.retained.map(row => row.document), [doc(B)]);
});

test("an existing native document is never rebound to a provisional session on another path", async t => {
  const f = await fixture(t);
  await f.write(A);
  await f.scan();
  assert.equal((await f.run()).completed, 1);
  await fs.rename(f.file, `${f.file}.moved.jsonl`);
  await f.write(undefined, "provisional evidence");
  await f.scan();
  const fallback = f.state.findSessionByAlias("pi", f.file)!;
  assert.match(fallback, /^fallback-/);
  await fs.rm(`${f.file}.moved.jsonl`);
  await f.write(A, "session A resumes");
  assert.equal((await f.scan()).results[0]!.nativeSessionId, A);
  assert.equal(f.state.boundNativeId("pi", fallback), undefined);
  assert.equal((await f.run()).completed, 1);
  assert.deepEqual(f.retained.map(row => row.document), [doc(A), doc(A)]);
});

test("a queued worker does not submit identical evidence under the replaced UUID or adopt a replacement's classification", async t => {
  const f = await fixture(t);
  for (const child of [false, true]) {
    await f.write(A);
    assert.equal((await f.scan()).queued, 1);
    await f.write(B, "same evidence", child);
    assert.equal((await f.run()).deferred, 1);
    assert.equal(f.state.getLatestGeneration("pi", A)?.state, "superseded");
    assert.equal(f.state.getSession("pi", A)?.classification?.kind, "primary");
    assert.ok(indexedDocuments(f.config).has(doc(A)));
  }
  assert.deepEqual(f.retained, []);
});

test("an immutable retry keeps its payload and operation when the path is reused by an excluded child", async t => {
  const f = await fixture(t);
  await f.write(A, "original payload");
  await f.scan();
  const operation = f.state.getLatestGeneration("pi", A)!.operationId;
  f.interrupt();
  assert.equal((await f.run()).deferred, 1);
  await f.write(B, "unrelated payload", true);
  assert.equal((await f.scan()).excluded, 1);
  f.reopen();
  assert.equal((await f.run()).completed, 1);
  assert.equal(f.retained[0]!.operation, operation);
  assert.equal(f.retained[0]!.document, doc(A));
  assert.match(f.retained[0]!.content, /original payload/);
});

test("replacement during normalization cannot retarget the scanner's retry", async t => {
  const f = await fixture(t);
  await f.write(A);
  const adapter = new PiAdapter(f.config.sourceRoots.pi);
  const load = adapter.load.bind(adapter);
  t.mock.method(PiAdapter.prototype, "load", async (...args: Parameters<typeof load>) => {
    await f.write(B, "replacement");
    return load(...args);
  }, { times: 1 });
  assert.equal((await f.scan()).errors, 1);
  assert.equal(f.state.getSession("pi", A), undefined);
  assert.equal((await f.scan()).queued, 1);
  assert.equal((await f.run()).completed, 1);
  assert.deepEqual(f.retained.map(row => row.document), [doc(B)]);
});
