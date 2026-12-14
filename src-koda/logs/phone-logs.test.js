import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { log } from "./phone-logs.js";

test("stores each action log locally with a unique ID", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "koda-log-test-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, "activity.jsonl");

  const first = await log("Chat listener started", null, filePath);
  const second = await log("Received chat request", null, filePath);
  const records = (await fs.readFile(filePath, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

  assert.notEqual(first.id, second.id);
  assert.deepEqual(records.map((record) => record.id), [first.id, second.id]);
  assert.equal(records[0].message, "Chat listener started");
});
