import assert from "node:assert/strict";
import test from "node:test";

process.env.LOGS_TOPIC = "L".repeat(64);
process.env.CHAT_TOPIC = "C".repeat(64);
process.env.APPROVAL_TOPIC = "A".repeat(64);

const { log } = await import("./phone-logs.js");

test("publishes each action log with a unique, visible ID", async (t) => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    return {
      ok: true,
      json: async () => ({ id: `ntfy-${requests.length}` }),
    };
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const first = await log("Chat listener started");
  const second = await log("Received chat request");

  assert.notEqual(first.id, second.id);
  assert.equal(first.ntfyId, "ntfy-1");
  assert.equal(requests[0].options.headers["X-Message-ID"], first.id);
  assert.equal(requests[0].options.body, `[${first.id}] Chat listener started`);
  assert.equal(new URL(requests[0].url).pathname, `/${"L".repeat(64)}`);
});
