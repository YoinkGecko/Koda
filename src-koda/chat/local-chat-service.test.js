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
        generateContent: async () => ({
          text: JSON.stringify({
            kind: "final",
            message: "Hello from Gemini",
            tool: "none",
          }),
        }),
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

test("recursive file listing runs without approval and feeds results back to Gemini", async (t) => {
  const directory = await createTempDirectory(t);
  const nmimsRoot = path.join(directory, "NMIMS");
  const nested = path.join(nmimsRoot, "Downloads", "subfolder");
  await fs.mkdir(nested, { recursive: true });
  await fs.writeFile(path.join(nested, "course.pdf"), "demo");
  const prompts = [];
  let call = 0;
  const service = createLocalChatService({
    ai: {
      models: {
        generateContent: async (request) => {
          prompts.push(request);
          call++;
          return {
            text: JSON.stringify(
              call === 1
                ? {
                    kind: "tool",
                    message: "",
                    tool: "list_files",
                    path: "",
                    recursive: true,
                  }
                : {
                    kind: "final",
                    message: "Found Downloads/subfolder/course.pdf",
                    tool: "none",
                  }
            ),
          };
        },
      },
    },
    historyPath: path.join(directory, "history.jsonl"),
    activityPath: path.join(directory, "activity.jsonl"),
    approvalTimeoutMs: 1000,
    fileRoot: nmimsRoot,
  });

  const { id } = await service.submitMessage("Search my file course");
  const outgoing = await waitForOutgoing(service, id);
  assert.match(outgoing.message, /course\.pdf/);
  assert.equal(service.getPendingApprovals().length, 0);
  assert.equal(call, 2);
  assert.match(prompts[1].contents, /Downloads\/subfolder\/course\.pdf/);
  assert.equal(
    (await service.getLogs()).some((record) =>
      record.message === "Machine-access tool completed: list_files"
    ),
    true
  );
});

test("keeps local Gmail results out of later Gemini prompts", async (t) => {
  const directory = await createTempDirectory(t);
  const prompts = [];
  let call = 0;
  const service = createLocalChatService({
    ai: {
      models: {
        generateContent: async (request) => {
          prompts.push(request);
          call++;
          return {
            text: JSON.stringify(
              call === 1
                ? {
                    kind: "tool",
                    message: "",
                    tool: "browser_read_recent_mail",
                    count: 1,
                  }
                : { kind: "final", message: "Ready to help.", tool: "none" }
            ),
          };
        },
      },
    },
    historyPath: path.join(directory, "history.jsonl"),
    activityPath: path.join(directory, "activity.jsonl"),
    approvalTimeoutMs: 1000,
    browserSession: {
      readRecentMail: async () => [
        {
          sender: "Sender",
          subject: "Private subject",
          snippet: "Private message contents",
          date: "Today",
        },
      ],
    },
  });

  const first = await service.submitMessage("Get my most recent Gmail message");
  for (let attempt = 0; attempt < 100 && !service.getPendingApprovals().length; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const [approval] = service.getPendingApprovals();
  assert.ok(approval);
  await service.decideApproval(approval.id, "approved");
  const mailResponse = await waitForOutgoing(service, first.id);
  assert.match(mailResponse.message, /Private message contents/);
  assert.equal(mailResponse.excludeFromGemini, true);

  const second = await service.submitMessage("Hi");
  await waitForOutgoing(service, second.id);
  assert.equal(prompts.length, 2);
  assert.doesNotMatch(prompts[1].contents, /Private message contents|Private subject/);
});

test("file downloads require approval and are invalidated if the file changes", async (t) => {
  const directory = await createTempDirectory(t);
  const nmimsRoot = path.join(directory, "NMIMS");
  await fs.mkdir(nmimsRoot);
  const imagePath = path.join(nmimsRoot, "image.jpg");
  await fs.writeFile(imagePath, "original");
  let call = 0;
  const service = createLocalChatService({
    ai: {
      models: {
        generateContent: async () => ({
          text: JSON.stringify(
            ++call === 1
              ? {
                  kind: "tool",
                  message: "",
                  tool: "download_file",
                  path: "image.jpg",
                }
              : { kind: "final", message: "The image is ready.", tool: "none" }
          ),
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

  const transferApproval = await waitForApproval();
  assert.match(transferApproval.message, /download Desktop\/image\.jpg/);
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

test("a move is not performed until the matching local approval is granted", async (t) => {
  const directory = await createTempDirectory(t);
  const desktop = path.join(directory, "Desktop");
  await fs.mkdir(desktop);
  await fs.writeFile(path.join(desktop, "draft.txt"), "content");
  let call = 0;
  const service = createLocalChatService({
    ai: {
      models: {
        generateContent: async () => ({
          text: JSON.stringify(
            ++call === 1
              ? {
                  kind: "tool",
                  message: "",
                  tool: "move_path",
                  from: "draft.txt",
                  to: "Archive/draft.txt",
                }
              : { kind: "final", message: "Moved the draft.", tool: "none" }
          ),
        }),
      },
    },
    historyPath: path.join(directory, "history.jsonl"),
    activityPath: path.join(directory, "activity.jsonl"),
    approvalTimeoutMs: 1000,
    desktopRoot: desktop,
  });

  const { id } = await service.submitMessage("Move draft.txt into Archive");
  for (let attempt = 0; attempt < 100 && !service.getPendingApprovals().length; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const [approval] = service.getPendingApprovals();
  assert.ok(approval);
  await assert.rejects(fs.stat(path.join(desktop, "Archive", "draft.txt")), {
    code: "ENOENT",
  });

  await fs.mkdir(path.join(desktop, "Archive"));
  await service.decideApproval(approval.id, "approved");
  const outgoing = await waitForOutgoing(service, id);

  assert.equal(outgoing.message, "Moved the draft.");
  assert.equal(await fs.readFile(path.join(desktop, "Archive", "draft.txt"), "utf8"), "content");
});
