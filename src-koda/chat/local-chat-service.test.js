import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createLocalChatService } from "./local-chat-service.js";

async function createTempDirectory(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "koda-local-test-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

async function waitForOutgoing(service, incomingId) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const records = await service.getHistory();
    const outgoing = records.find(
      (record) =>
        record.direction === "outgoing" && record.inReplyTo === incomingId
    );
    if (outgoing) return outgoing;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Chat response was not stored in time");
}

test("stores local user and Gemini messages with linked unique IDs", async (t) => {
  const directory = await createTempDirectory(t);
  const service = createLocalChatService({
    ai: {
      models: {
        generateContent: async () => ({ text: "Hello from Gemini" }),
      },
    },
    historyPath: path.join(directory, "history.jsonl"),
    activityPath: path.join(directory, "activity.jsonl"),
  });

  const { id } = await service.submitMessage("Hi");
  const outgoing = await waitForOutgoing(service, id);
  const records = await service.getHistory();

  assert.equal(outgoing.message, "Hello from Gemini");
  assert.notEqual(outgoing.id, id);
  assert.equal(records.find((record) => record.id === id).direction, "incoming");
  assert.equal(records.some((record) => record.ntfyId), false);
});

test("file search waits for local approval before scanning", async (t) => {
  const directory = await createTempDirectory(t);
  const nmimsRoot = path.join(directory, "NMIMS");
  await fs.mkdir(nmimsRoot);
  await fs.writeFile(path.join(nmimsRoot, "course.pdf"), "demo");
  const service = createLocalChatService({
    ai: {
      models: {
        generateContent: async () => ({
          text: JSON.stringify({ action: "search", query: "course" }),
        }),
      },
    },
    historyPath: path.join(directory, "history.jsonl"),
    activityPath: path.join(directory, "activity.jsonl"),
    approvalTimeoutMs: 1000,
    fileRoot: nmimsRoot,
  });

  const { id } = await service.submitMessage("Search my file course");
  for (let attempt = 0; attempt < 100 && !service.getPendingApprovals().length; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const [approval] = service.getPendingApprovals();
  assert.ok(approval);
  assert.equal(
    (await service.getHistory()).some(
      (record) => record.message === "NMIMS matches:\n- [file, 4 bytes] course.pdf"
    ),
    false
  );

  await service.decideApproval(approval.id, "denied");
  const outgoing = await waitForOutgoing(service, id);
  assert.match(outgoing.message, /Search denied/);
  assert.equal(
    (await service.getLogs()).some((record) =>
      record.message.startsWith("NMIMS search completed")
    ),
    false
  );
});

test("file downloads require separate approval and are invalidated if the file changes", async (t) => {
  const directory = await createTempDirectory(t);
  const nmimsRoot = path.join(directory, "NMIMS");
  await fs.mkdir(nmimsRoot);
  const imagePath = path.join(nmimsRoot, "image.jpg");
  await fs.writeFile(imagePath, "original");
  const service = createLocalChatService({
    ai: {
      models: {
        generateContent: async () => ({
          text: JSON.stringify({ action: "send", path: "NMIMS/image.jpg" }),
        }),
      },
    },
    historyPath: path.join(directory, "history.jsonl"),
    activityPath: path.join(directory, "activity.jsonl"),
    approvalTimeoutMs: 1000,
    fileRoot: nmimsRoot,
  });

  const { id } = await service.submitMessage("Send image.jpg");
  const waitForApproval = async () => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const [approval] = service.getPendingApprovals();
      if (approval) return approval;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("Approval was not requested in time");
  };

  const searchApproval = await waitForApproval();
  await service.decideApproval(searchApproval.id, "approved");
  const transferApproval = await waitForApproval();
  assert.match(transferApproval.message, /make NMIMS\/image\.jpg downloadable/);
  await service.decideApproval(transferApproval.id, "approved");

  const outgoing = await waitForOutgoing(service, id);
  assert.equal(outgoing.attachment.name, "image.jpg");
  const attachment = await service.downloadAttachment(outgoing.attachment.id);
  assert.equal(attachment.bytes.toString(), "original");

  await fs.writeFile(imagePath, "replaced");
  await assert.rejects(
    service.downloadAttachment(outgoing.attachment.id),
    /file changed after approval/
  );
});
