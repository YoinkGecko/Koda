import assert from "node:assert/strict";
import test from "node:test";
import { createLocalServer } from "./server.js";

test("local server exposes history and accepts same-origin chat requests", async (t) => {
  const service = {
    getHistory: async () => [{ id: "history-id", message: "old chat" }],
    getLogs: async () => [],
    getPendingApprovals: () => [],
    submitMessage: async (message) => ({ id: `id-${message}` }),
    decideApproval: async () => true,
    downloadAttachment: async () => null,
  };
  const server = createLocalServer({ service, port: 0 });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const historyResponse = await fetch(`${baseUrl}/api/history`);
  assert.equal(historyResponse.status, 200);
  assert.deepEqual(await historyResponse.json(), {
    records: [{ id: "history-id", message: "old chat" }],
  });

  const chatResponse = await fetch(`${baseUrl}/api/chat`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "http://localhost:5173",
    },
    body: JSON.stringify({ message: "hello" }),
  });
  assert.equal(chatResponse.status, 202);
  assert.deepEqual(await chatResponse.json(), { id: "id-hello" });
});

test("local server rejects cross-origin state changes", async (t) => {
  const service = {
    getHistory: async () => [],
    getLogs: async () => [],
    getPendingApprovals: () => [],
    submitMessage: async () => assert.fail("request must be rejected"),
    decideApproval: async () => false,
    downloadAttachment: async () => null,
  };
  const server = createLocalServer({ service, port: 0 });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const response = await fetch(`${baseUrl}/api/chat`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "https://untrusted.example",
    },
    body: JSON.stringify({ message: "hello" }),
  });

  assert.equal(response.status, 403);
});
