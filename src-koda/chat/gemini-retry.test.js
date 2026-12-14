import assert from "node:assert/strict";
import test from "node:test";
import { retryGemini503 } from "./gemini-retry.js";

test("retries Gemini 503 responses with backoff until the request succeeds", async () => {
  const delays = [];
  const attempts = [];
  let calls = 0;

  const result = await retryGemini503(
    async () => {
      calls++;
      if (calls < 3) {
        const error = new Error("Gemini experiencing high demand");
        error.status = 503;
        throw error;
      }
      return "response";
    },
    {
      onRetry: ({ attempt }) => attempts.push(attempt),
      sleep: async (delayMs) => delays.push(delayMs),
    }
  );

  assert.equal(result, "response");
  assert.equal(calls, 3);
  assert.deepEqual(attempts, [1, 2]);
  assert.deepEqual(delays, [1000, 2000]);
});

test("does not retry errors other than Gemini 503", async () => {
  const error = new Error("Gemini request rejected");
  error.status = 400;
  let calls = 0;

  await assert.rejects(
    retryGemini503(async () => {
      calls++;
      throw error;
    }, { sleep: async () => assert.fail("unexpected retry") }),
    error
  );
  assert.equal(calls, 1);
});
