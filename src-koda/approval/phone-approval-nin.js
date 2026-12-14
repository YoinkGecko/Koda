import crypto from "node:crypto";
import dotenv from "dotenv";

dotenv.config({ path: new URL("../.env", import.meta.url) });

const topic = process.env.APPROVAL_TOPIC;
const chatTopic = process.env.CHAT_TOPIC;

if (!topic) {
  throw new Error("Missing APPROVAL_TOPIC in .env");
}
if (!/^[A-Za-z0-9_-]{43,64}$/.test(topic)) {
  throw new Error("APPROVAL_TOPIC must be 43-64 URL-safe characters");
}
if (chatTopic && topic === chatTopic) {
  throw new Error("APPROVAL_TOPIC must be different from CHAT_TOPIC");
}

function isResponseTag(tags) {
  const values = Array.isArray(tags) ? tags : String(tags || "").split(",");
  return values.includes("response");
}

async function readDecision(response, requestId, onEvent) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Approval stream did not provide a response body");

  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) return null;

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";

    for (const line of lines) {
      if (!line) continue;

      const event = JSON.parse(line);
      if (
        event.event !== "message" ||
        typeof event.message !== "string" ||
        !isResponseTag(event.tags)
      ) {
        continue;
      }

      const [id, decision] = event.message.trim().split(":");
      if (
        id !== requestId ||
        (decision !== "approved" && decision !== "denied")
      ) {
        continue;
      }

      await onEvent({
        id: crypto.randomUUID(),
        ntfyId: event.id || null,
        inReplyTo: requestId,
        direction: "approval_response",
        message: event.message,
        status: decision,
        createdAt: new Date().toISOString(),
      });
      return decision;
    }
  }
}

export async function askPermission(
  question,
  title = "Agent Permission",
  timeoutMs = 120000,
  onEvent = async () => {}
) {
  const requestId = crypto.randomUUID();
  const since = Math.floor(Date.now() / 1000);
  const topicUrl = `https://ntfy.sh/${encodeURIComponent(topic)}`;
  const actions = [
    `http, Approve, ${topicUrl}, method=POST, headers.Tags=response, body=${requestId}:approved, clear=true`,
    `http, Deny, ${topicUrl}, method=POST, headers.Tags=response, body=${requestId}:denied, clear=true`,
  ].join("; ");

  const postRes = await fetch(topicUrl, {
    method: "POST",
    headers: {
      Title: title,
      Priority: "high",
      Actions: actions,
    },
    body: `${question} [${requestId}]`,
  });

  if (!postRes.ok) {
    throw new Error(`Failed to send permission prompt: ${postRes.status}`);
  }

  const sentEvent = await postRes.json();
  await onEvent({
    id: requestId,
    ntfyId: sentEvent.id || null,
    direction: "approval_request",
    message: question,
    title,
    status: "sent",
    createdAt: new Date().toISOString(),
  });

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(
      `${topicUrl}/json?since=${since}`,
      { signal: controller.signal }
    );
    if (!response.ok) {
      throw new Error(`Approval listener failed: ${response.status}`);
    }

    const decision = await readDecision(response, requestId, onEvent);
    return {
      approved: decision === "approved",
      requestId,
      decision,
    };
  } catch (error) {
    if (error.name === "AbortError") {
      return { approved: false, requestId, decision: null };
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
