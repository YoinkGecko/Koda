import crypto from "node:crypto";
import dotenv from "dotenv";

dotenv.config({ path: new URL("../.env", import.meta.url) });

const topic = process.env.LOGS_TOPIC;
const chatTopic = process.env.CHAT_TOPIC;
const approvalTopic = process.env.APPROVAL_TOPIC;

if (!topic) {
  throw new Error("Missing LOGS_TOPIC in .env");
}
if (!/^[A-Za-z0-9_-]{43,64}$/.test(topic)) {
  throw new Error("LOGS_TOPIC must be 43-64 URL-safe characters");
}
if (topic === chatTopic || topic === approvalTopic) {
  throw new Error("LOGS_TOPIC must be different from chat and approval topics");
}

async function log(message) {
  const id = crypto.randomUUID();
  const loggedMessage = `[${id}] ${message}`;
  const response = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
    method: "POST",
    headers: {
      Title: "Agent activity",
      Priority: "default",
      Tags: "agent-log",
      "X-Message-ID": id,
    },
    body: loggedMessage,
  });
  if (!response.ok) {
    throw new Error(`ntfy log failed with status ${response.status}`);
  }

  const sentEvent = await response.json();
  return { id, ntfyId: sentEvent.id || null, message: loggedMessage };
}

export { log };
