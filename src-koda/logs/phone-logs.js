import crypto from "node:crypto";
import fs from "node:fs/promises";

const defaultLogFile = new URL("./agent-activity.jsonl", import.meta.url);

async function log(message, relatedId = null, filePath = defaultLogFile) {
  const record = {
    id: crypto.randomUUID(),
    inReplyTo: relatedId,
    direction: "action_log",
    message,
    status: "stored",
    createdAt: new Date().toISOString(),
  };

  await fs.appendFile(filePath, `${JSON.stringify(record)}\n`, "utf8");
  return record;
}

export { log };
