import fs from "node:fs/promises";
import crypto from "node:crypto";
import dotenv from "dotenv";
import { GoogleGenAI } from "@google/genai";

dotenv.config({ path: new URL("../.env", import.meta.url) });

const topic = process.env.CHAT_TOPIC;
const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
const model = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
const historyFile = new URL("./chat-history.jsonl", import.meta.url);

if (!topic) {
  throw new Error("Missing CHAT_TOPIC in .env");
}
if (!apiKey) {
  throw new Error("Missing GEMINI_API_KEY or GOOGLE_API_KEY");
}

const ai = new GoogleGenAI({ apiKey });
const seenNtfyIds = new Set();

async function appendRecord(record) {
  await fs.appendFile(historyFile, `${JSON.stringify(record)}\n`, "utf8");
}

async function loadSeenIds() {
  try {
    const content = await fs.readFile(historyFile, "utf8");
    for (const line of content.split("\n")) {
      if (!line) continue;
      const record = JSON.parse(line);
      if (record.ntfyId) seenNtfyIds.add(record.ntfyId);
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function readHistory(limit = 20) {
  try {
    const content = await fs.readFile(historyFile, "utf8");
    return content
      .split("\n")
      .filter(Boolean)
      .slice(-limit)
      .map((line) => JSON.parse(line));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

function buildPrompt(records, message) {
  const conversation = records
    .filter((record) => record.direction === "incoming" || record.direction === "outgoing")
    .map((record) =>
      record.direction === "incoming"
        ? `User: ${record.message}`
        : `Agent: ${record.message}`
    )
    .join("\n");

  return [
    "You are a helpful laptop agent assistant.",
    "For now, only chat with the user. Do not claim that you performed laptop actions.",
    "Keep replies concise.",
    conversation ? `Conversation so far:\n${conversation}` : "",
    `User: ${message}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

async function askGemini(message) {
  const history = await readHistory();
  const response = await ai.models.generateContent({
    model,
    contents: buildPrompt(history, message),
  });
  return response.text.trim();
}

async function postReply(message, incomingRecordId) {
  const replyId = crypto.randomUUID();
  const response = await fetch(`https://ntfy.sh/${topic}`, {
    method: "POST",
    headers: {
      Title: "Gemini response",
      Priority: "default",
      Tags: "gemini-reply,chat",
      "X-Message-ID": replyId,
      "X-In-Reply-To": incomingRecordId,
    },
    body: message,
  });

  if (!response.ok) {
    throw new Error(`ntfy reply failed with status ${response.status}`);
  }

  return { replyId, ntfyResult: await response.json().catch(() => null) };
}

async function handleIncoming(event) {
  if (event.event !== "message" || typeof event.message !== "string") return;
  const tags = Array.isArray(event.tags)
    ? event.tags
    : String(event.tags || "").split(",");
  if (tags.includes("gemini-reply")) return;
  if (!event.id || seenNtfyIds.has(event.id)) return;

  seenNtfyIds.add(event.id);
  const incomingRecordId = crypto.randomUUID();
  const incoming = {
    id: incomingRecordId,
    ntfyId: event.id,
    direction: "incoming",
    topic,
    message: event.message,
    title: event.title || null,
    createdAt: new Date().toISOString(),
  };
  await appendRecord(incoming);

  try {
    const answer = await askGemini(event.message);
    const sent = await postReply(answer, incomingRecordId);
    await appendRecord({
      id: sent.replyId,
      ntfyId: sent.ntfyResult?.id || null,
      inReplyTo: incomingRecordId,
      direction: "outgoing",
      topic,
      message: answer,
      status: "sent",
      createdAt: new Date().toISOString(),
    });
  } catch (error) {
    const errorMessage = `Gemini could not respond: ${error.message}`;
    await appendRecord({
      id: crypto.randomUUID(),
      ntfyId: event.id,
      inReplyTo: incomingRecordId,
      direction: "outgoing",
      topic,
      message: errorMessage,
      status: "error",
      createdAt: new Date().toISOString(),
    });

    await postReply(errorMessage, incomingRecordId).catch(() => {});
  }
}

async function listen() {
  await loadSeenIds();
  console.log(`Listening for chat messages on ntfy topic "${topic}"`);
  const startTime = Math.floor(Date.now() / 1000);
  let retryCount = 0;

  while (true) {
    try {
      const response = await fetch(
        `https://ntfy.sh/${topic}/json?since=${startTime}`
      );
      if (!response.ok) {
        const retryAfter = Number(response.headers.get("retry-after"));
        const backoffMs = Number.isFinite(retryAfter) && retryAfter > 0
          ? retryAfter * 1000
          : Math.min(1500 * 2 ** retryCount, 60_000);
        const detail = (await response.text()).trim();
        console.error(
          `ntfy listen failed: ${response.status}${detail ? ` (${detail})` : ""}; retrying in ${Math.ceil(backoffMs / 1000)}s`
        );
        retryCount++;
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
        continue;
      }

      retryCount = 0;

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
          if (!line) continue;
          try {
            await handleIncoming(JSON.parse(line));
          } catch (error) {
            console.error("Could not process chat message:", error.message);
          }
        }
      }
      console.error("ntfy stream closed; reconnecting");
    } catch (error) {
      const backoffMs = Math.min(1500 * 2 ** retryCount, 60_000);
      console.error(
        `Chat listener connection error: ${error.message}; retrying in ${Math.ceil(backoffMs / 1000)}s`
      );
      retryCount++;
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
    }
  }
}

listen();
