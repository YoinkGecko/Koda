import assert from "node:assert/strict";
import test from "node:test";
import { createLocalApprovalManager } from "./local-approval.js";

test("records and resolves an approval decision", async () => {
  const records = [];
  const published = [];
  const manager = createLocalApprovalManager({
    appendRecord: async (record) => records.push(record),
    publish: (event) => published.push(event),
    timeoutMs: 1000,
  });

  const resultPromise = manager.request("Search NMIMS", "Approve search", "chat-id");
  await new Promise((resolve) => setImmediate(resolve));
  const [request] = manager.listPending();

  assert.ok(request.id);
  assert.equal(request.inReplyTo, "chat-id");
  assert.equal(await manager.settle(request.id, "approved"), true);
  assert.deepEqual(await resultPromise, {
    approved: true,
    decision: "approved",
    requestId: request.id,
  });
  assert.deepEqual(records.map((record) => record.direction), [
    "approval_request",
    "approval_response",
  ]);
  assert.equal(published.length, 2);
});

test("approval timeout denies the operation", async () => {
  const records = [];
  const manager = createLocalApprovalManager({
    appendRecord: async (record) => records.push(record),
    timeoutMs: 10,
  });

  const result = await manager.request("Read file", "Approve read", "chat-id");

  assert.equal(result.approved, false);
  assert.equal(result.decision, "timed_out");
  assert.equal(records.at(-1).status, "timed_out");
  assert.deepEqual(manager.listPending(), []);
});
