import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createDesktopTools } from "./desktop-tools.js";

async function createRoot(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "koda-desktop-tools-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

function createTools(root, { approved = true, trashDirectory } = {}) {
  const approvals = [];
  const tools = createDesktopTools({
    rootOverride: root,
    trashDirectory,
    requestApproval: async (title, message) => {
      approvals.push({ title, message });
      return { approved, decision: approved ? "approved" : "denied" };
    },
    prepareAttachment: async (filePath, stats) => ({
      id: "attachment-id",
      name: path.basename(filePath),
      size: stats.size,
    }),
  });
  return { ...tools, approvals };
}

test("lists nested Desktop names automatically without following symlinks", async (t) => {
  const root = await createRoot(t);
  const nested = path.join(root, "Downloads", "reports");
  await fs.mkdir(nested, { recursive: true });
  await fs.writeFile(path.join(nested, "report.txt"), "hello");
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "koda-desktop-outside-"));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  await fs.writeFile(path.join(outside, "private.txt"), "secret");
  await fs.symlink(outside, path.join(root, "linked"));
  const tools = createTools(root);

  const result = await tools.execute("list_files", { path: "", recursive: true });

  assert.equal(tools.approvals.length, 0);
  assert.ok(result.result.results.some((item) => item.path === "Downloads/reports/report.txt"));
  assert.equal(result.result.results.some((item) => item.path.includes("private.txt")), false);
});

test("requires approval before moving a Desktop file", async (t) => {
  const root = await createRoot(t);
  await fs.writeFile(path.join(root, "before.txt"), "content");
  let resolveApproval;
  const tools = createDesktopTools({
    rootOverride: root,
    requestApproval: () =>
      new Promise((resolve) => {
        resolveApproval = resolve;
      }),
  });

  const movePromise = tools.execute("move_path", {
    from: "before.txt",
    to: "after.txt",
  });
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(fs.stat(path.join(root, "after.txt")), { code: "ENOENT" });
  resolveApproval({ approved: true, decision: "approved" });
  const result = await movePromise;

  assert.equal(result.ok, true);
  assert.equal(await fs.readFile(path.join(root, "after.txt"), "utf8"), "content");
  await assert.rejects(fs.stat(path.join(root, "before.txt")), { code: "ENOENT" });
});

test("reads file contents only through an approval-gated tool", async (t) => {
  const root = await createRoot(t);
  await fs.writeFile(path.join(root, "notes.txt"), "private notes");
  const denied = createTools(root, { approved: false });

  const deniedResult = await denied.execute("read_file", { path: "notes.txt" });

  assert.equal(deniedResult.denied, true);
  assert.equal("result" in deniedResult, false);
  assert.match(denied.approvals[0].message, /contents will be sent to Gemini/);

  const approved = createTools(root);
  const result = await approved.execute("read_file", { path: "notes.txt" });
  assert.equal(result.result.content, "private notes");
});

test("denied deletes stay in place and approved deletes go to Trash", async (t) => {
  const root = await createRoot(t);
  const trash = await fs.mkdtemp(path.join(os.tmpdir(), "koda-test-trash-"));
  t.after(() => fs.rm(trash, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, "keep.txt"), "safe");
  const denied = createTools(root, { approved: false, trashDirectory: trash });
  const deniedResult = await denied.execute("delete_path", { path: "keep.txt" });
  assert.equal(deniedResult.denied, true);
  assert.equal(await fs.readFile(path.join(root, "keep.txt"), "utf8"), "safe");
  assert.equal((await fs.readdir(trash)).length, 0);

  const approved = createTools(root, { trashDirectory: trash });
  const moved = await approved.execute("delete_path", { path: "keep.txt" });
  assert.deepEqual(moved.result, { movedToTrash: "keep.txt" });
  assert.equal((await fs.readdir(trash)).length, 1);
  await assert.rejects(fs.stat(path.join(root, "keep.txt")), { code: "ENOENT" });
});

test("command execution uses a direct argument array after approval", async (t) => {
  const root = await createRoot(t);
  const tools = createTools(root);

  const result = await tools.execute("run_command", {
    command: process.execPath,
    args: ["-e", "process.stdout.write(process.argv[1])", "literal; not shell syntax"],
    cwd: "",
  });

  assert.equal(result.result.exitCode, 0);
  assert.equal(result.result.stdout, "literal; not shell syntax");
  assert.match(tools.approvals[0].message, /will not use shell interpretation/);
});

test("rejects Desktop traversal before requesting approval", async (t) => {
  const root = await createRoot(t);
  const tools = createTools(root);

  await assert.rejects(
    tools.execute("delete_path", { path: "../outside.txt" }),
    /not allowed inside Desktop/
  );
  assert.equal(tools.approvals.length, 0);
});
