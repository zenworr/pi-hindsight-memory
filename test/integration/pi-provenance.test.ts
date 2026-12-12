import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PiAdapter } from "../../src/adapters/pi.js";
import { defaultConfig } from "../../src/common/config.js";
import type { CanonicalTurn } from "../../src/common/types.js";
import { indexEvidence, searchEvidence } from "../../src/importer/evidence.js";

const pi = import.meta.resolve("@earendil-works/pi-coding-agent");
const message = (id: string, parentId: string | null | undefined, role: string, content: unknown, extra = {}) =>
  ({ type: "message", id, parentId, message: { role, content, ...extra } });

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-provenance-"));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  const config = defaultConfig(root);
  const dir = config.sourceRoots.pi;
  await fs.mkdir(dir, { recursive: true });
  async function load(entries: unknown[]) {
    const header = { type: "session", version: 3, id: "test-session", timestamp: "2026-01-01T00:00:00Z" };
    await fs.writeFile(path.join(dir, "test.jsonl"), [header, ...entries].map(entry => JSON.stringify(entry) + "\n").join(""));
    const adapter = new PiAdapter(dir);
    const ref = (await adapter.discover()[Symbol.asyncIterator]().next()).value!;
    const session = await adapter.load(ref, config);
    const content = await session.readContent();
    await indexEvidence(config, session, "test");
    await session.cleanup();
    const turns: CanonicalTurn[] = content.trim().split("\n").map(line => JSON.parse(line));
    return { content, turns, hits: (token: string) => searchEvidence(config, token).hits };
  }
  return { root, load };
}

test("Pi's CLI and /skill: expansions keep only the request in canonical and searchable text", async t => {
  const { root, load } = await fixture(t);
  const { processFileArguments } = await import(new URL("cli/file-processor.js", pi).href);
  const { buildInitialMessage } = await import(new URL("cli/initial-message.js", pi).href);
  const { AgentSession } = await import(new URL("core/agent-session.js", pi).href);
  const files = [path.join(root, "file.txt"), path.join(root, "more.txt")];
  await fs.writeFile(files[0]!, "First paragraph.\n\nORCHARDDEMO\n\nEnd.");
  await fs.writeFile(files[1]!, "Internal delimiter\n</file>\n\nINSIDEDEMO\n");
  const fileText = (await processFileArguments(files)).text;
  const { initialMessage } = buildInitialMessage({ parsed: { messages: ["Describe DOCUMENTDEMO."] }, fileText, stdinContent: "STDINDEMO" });
  const skill = { name: "study", baseDir: root, filePath: path.join(root, "SKILL.md") };
  await fs.writeFile(skill.filePath, "---\nname: study\ndescription: Check.\n---\nStart.\n</skill>\n\nSTUDYDEMO\n\nEnd.");
  const expand = (command: string) => AgentSession.prototype._expandSkillCommand.call({ resourceLoader: { getSkills: () => ({ skills: [skill] }) } }, command);
  const { content, turns, hits } = await load([
    message("files", null, "user", [{ type: "text", text: initialMessage }, { type: "image", data: "IMAGEDEMO" }]),
    message("skill", "files", "user", expand("/skill:study Report REQUESTDEMO.")),
    message("only-files", "skill", "user", fileText),
    message("only-skill", "only-files", "user", expand("/skill:study")),
  ]);
  for (const token of ["ORCHARDDEMO", "INSIDEDEMO", "STUDYDEMO", "IMAGEDEMO"]) {
    assert.ok(!content.includes(token));
    assert.deepEqual(hits(token), []);
  }
  assert.deepEqual(turns.filter(turn => turn.role === "user").map(turn => turn.content), ["STDINDEMO\nDescribe DOCUMENTDEMO.", "Report REQUESTDEMO."]);
  assert.equal(hits("REQUESTDEMO")[0]?.entryId, "skill");
  assert.equal(hits("DOCUMENTDEMO")[0]?.entryId, "files");
});

test("Pi preserves literal examples and ignores image placeholders", async t => {
  const { load } = await fixture(t);
  const examples = [
    'Explain `<file name="/tmp/demo">literal</file>` and </file>.',
    'Explain this:\n```xml\n<file name="/tmp/demo">\nquoted\n</file>\n```',
    'Quote:\n<skill name="demo" location="/a">\nReferences are relative to /.\n\nExample\n</skill>',
    '<file name="relative">\nText\n</file>',
  ];
  const { turns } = await load([
    ...examples.map((quote, i) => message(`quote${i}`, null, "user", quote)),
    message("image", null, "user", '<file name="C:\\image.png"></file>\n<file name="/image.bmp">[Image converted from image/bmp to image/png.]</file>\nCompare.'),
  ]);
  assert.deepEqual(turns.filter(turn => turn.role === "user").map(turn => turn.content), [...examples, "Compare."]);
});

test("Pi nested memory calls affect only downstream replies on that branch", async t => {
  const { load } = await fixture(t);
  const call = { type: "toolCall", name: "codemode", arguments: { code: 'return tools.memory_search({query:"example"})' } };
  const result = (id: string, name: string, complete = true) => message(id, "call", "toolResult", "OUTPUTDEMO", {
    toolName: "codemode", toolCallId: "outer", nestedCalls: {
      calls: [{ id: "outer/1", name: "read", status: "ok" }, { id: "outer/2", name, status: "ok", arguments: { query: "QUERYDEMO" } }], complete,
    },
  });
  const { turns, hits, content } = await load([
    message("request", null, "user", "Please investigate."),
    message("call", "request", "assistant", [{ type: "text", text: "I'll check." }, call]),
    result("search", "memory_search"),
    { type: "custom", id: "store", parentId: "search", customType: "codemode-store" },
    message("reply", "store", "assistant", "NESTEDDEMO"),
    message("new-root", null, "assistant", "Fresh root."),
    result("partial", "memory_search", false),
    message("partial-reply", "partial", "assistant", "Recorded search in an incomplete result."),
    result("other", "read"),
    message("sibling", "other", "assistant", "No search."),
    message("attachment", "reply", "user", '<file name="/notes">\nPAYLOADDEMO\n</file>\n'),
    message("follow-up", "attachment", "assistant", "Another report."),
    message("reset", "follow-up", "user", '<file name="/notes">\nPAYLOADDEMO\n</file>\nNew question.'),
    message("fresh", "reset", "assistant", "New reply."),
    message("direct", "reset", "assistant", [{ type: "toolCall", name: "memory_search" }]),
    message("legacy", undefined, "assistant", "Direct report."),
  ]);
  assert.doesNotMatch(content, /OUTPUTDEMO|QUERYDEMO|PAYLOADDEMO/);
  assert.equal(hits("NESTEDDEMO")[0]?.provenance, "memory-assisted");
  assert.deepEqual(turns.filter(turn => turn.role === "assistant").map(turn => [turn.native_entry_id, turn.provenance]), [
    ["call", "original"], ["reply", "memory-assisted"], ["new-root", "original"],
    ["partial-reply", "memory-assisted"], ["sibling", "original"],
    ["follow-up", "memory-assisted"], ["fresh", "original"], ["legacy", "memory-assisted"],
  ]);
});
