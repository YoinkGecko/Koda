import fs from "node:fs/promises";
import crypto from "node:crypto";
import dotenv from "dotenv";
import { GoogleGenAI, Type } from "@google/genai";
import { askPermission } from "../approval/phone-approval-nin.js";
import { log as writeActivityLog } from "../logs/phone-logs.js";
import {
  isDesktopFolderListingRequest,
  listDesktopFolders,
} from "./desktop-folders.js";
import {
  moveNmimsFileToTrash,
  parseNmimsFilePathInput,
  readNmimsFileForTransfer,
  readNmimsTextFile,
  replaceTextInNmimsFile,
  searchNmimsFiles,
} from "./nmims-files.js";
import { retryGemini503 } from "./gemini-retry.js";

dotenv.config({ path: new URL("../.env", import.meta.url) });

const topic = process.env.CHAT_TOPIC;
const approvalTopic = process.env.APPROVAL_TOPIC;
const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
const model = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
const historyFile = new URL("./chat-history.jsonl", import.meta.url);
const FILE_TASK_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    action: {
      type: Type.STRING,
      enum: ["chat", "search", "read", "edit", "trash", "send", "unsupported"],
    },
    path: { type: Type.STRING },
    query: { type: Type.STRING },
    oldText: { type: Type.STRING },
    newText: { type: Type.STRING },
  },
  required: ["action"],
};

if (!topic) {
  throw new Error("Missing CHAT_TOPIC in .env");
}
if (!apiKey) {
  throw new Error("Missing GEMINI_API_KEY or GOOGLE_API_KEY");
}
if (!approvalTopic) {
  throw new Error("Missing APPROVAL_TOPIC in .env");
}
if (!/^[A-Za-z0-9_-]{43,64}$/.test(topic)) {
  throw new Error("CHAT_TOPIC must be 43-64 URL-safe characters");
}
if (topic === approvalTopic) {
  throw new Error("CHAT_TOPIC and APPROVAL_TOPIC must be different");
}

const ai = new GoogleGenAI({ apiKey });
const seenNtfyIds = new Set();

async function appendRecord(record) {
  await fs.appendFile(historyFile, `${JSON.stringify(record)}\n`, "utf8");
}

async function logAction(message, relatedId = null) {
  await writeActivityLog(message, relatedId);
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
      .map((line) => JSON.parse(line))
      .filter(
        (record) =>
          (record.direction === "incoming" || record.direction === "outgoing") &&
          !record.excludeFromGemini
      )
      .slice(-limit);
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
    "You are a helpful chat assistant.",
    "You do not have direct access to files or tools.",
    "The application only supports approved file operations inside the NMIMS folder on Desktop.",
    "For any other computer task, explain that it is not supported. Never claim to have performed an action.",
    "Keep replies concise.",
    conversation ? `Conversation so far:\n${conversation}` : "",
    `User: ${message}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

async function generateGeminiContent(request, action, relatedId) {
  return retryGemini503(() => ai.models.generateContent(request), {
    onRetry: async ({ attempt, delayMs }) => {
      const delaySeconds = Math.ceil(delayMs / 1000);
      const message =
        `Gemini is temporarily unavailable (503); retrying ${action} ` +
        `in ${delaySeconds}s (attempt ${attempt})`;
      console.warn(message);
      await logAction(message, relatedId);
    },
  });
}

async function askGemini(message, relatedId) {
  const history = await readHistory();
  const response = await generateGeminiContent(
    {
      model,
      contents: buildPrompt(history, message),
    },
    "chat response",
    relatedId
  );
  return response.text.trim();
}

async function classifyFileTask(message, relatedId) {
  const response = await generateGeminiContent(
    {
      model,
      contents: [
        "Classify the user's request into one supported file action. You are only a parser; do not execute anything.",
        "Supported actions: search (names/metadata only), read (small text file), edit (exact text replacement), trash (move one file to macOS Trash), send (upload one file as an ntfy attachment), chat, unsupported.",
        "Every filesystem operation is limited to relative paths within Desktop/NMIMS. Never return an absolute path or a path containing .. .",
        "For edit, return the exact oldText and newText stated by the user; never invent either.",
        "For search or when a requested file is named but no exact path is given, put its filename/query in query.",
        "When details are missing or ambiguous, choose chat and ask a concise clarifying question.",
        `User request: ${JSON.stringify(message)}`,
      ].join("\n\n"),
      config: {
        responseMimeType: "application/json",
        responseSchema: FILE_TASK_SCHEMA,
        temperature: 0,
      },
    },
    "file-request classification",
    relatedId
  );

  const task = JSON.parse(response.text);
  if (!FILE_TASK_SCHEMA.properties.action.enum.includes(task.action)) {
    throw new Error("Gemini returned an unsupported file action");
  }
  return task;
}

function hasFileIntent(message) {
  return /\b(?:nmims|file|files|folder|folders|document|find|search|read|open|show|send|share|give|get|download|upload|edit|replace|delete|remove|trash|move|copy|rename)\b/i.test(
    message
  );
}

function isNegatedFileRequest(message) {
  return /\b(?:don't|do not|never|cancel|not)\b/i.test(message);
}

function safePromptText(value, limit = 180) {
  return String(value || "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, limit);
}

async function requestApproval(title, question, relatedId) {
  await logAction("Requesting approval for an NMIMS file action", relatedId);
  const permission = await askPermission(
    question,
    title,
    120000,
    async (event) => {
      await appendRecord(event);
      if (event.direction === "approval_request") {
        await logAction("NMIMS file-action approval prompt sent", relatedId);
      } else if (event.direction === "approval_response") {
        await logAction(
          `NMIMS file-action approval ${event.status}`,
          relatedId
        );
      }
    }
  );
  if (!permission.decision) {
    await logAction("NMIMS file-action approval timed out", relatedId);
  }
  return permission;
}

async function getDesktopFoldersAfterApproval(relatedId) {
  await logAction("Requesting approval to list Desktop folder names", relatedId);
  const permission = await askPermission(
    "Allow the agent to list folder names immediately inside Desktop? No file contents will be read.",
    "Approve Desktop folder listing",
    120000,
    async (event) => {
      await appendRecord(event);
      if (event.direction === "approval_request") {
        await logAction("Desktop listing approval prompt sent", relatedId);
      } else if (event.direction === "approval_response") {
        await logAction(
          `Desktop listing approval ${event.status}`,
          relatedId
        );
      }
    }
  );

  if (!permission.approved) {
    if (!permission.decision) {
      await logAction("Desktop listing approval timed out", relatedId);
    }
    return permission.decision === "denied"
      ? "Request denied. I did not access Desktop."
      : "Approval timed out. I did not access Desktop.";
  }

  await logAction("Listing immediate Desktop folder names", relatedId);
  const folders = await listDesktopFolders();
  await logAction(
    `Desktop folder listing completed (${folders.length} folders)`,
    relatedId
  );
  return folders.length
    ? `Folders immediately inside Desktop:\n${folders.map((folder) => `- ${folder}`).join("\n")}`
    : "There are no folders immediately inside Desktop.";
}

function formatSearchResults(results, truncated) {
  if (!results.length) return "No matching files or folders were found in NMIMS.";

  const lines = results.map((item) =>
    item.type === "folder"
      ? `- [folder] ${item.path}`
      : `- [file, ${item.size} bytes] ${item.path}`
  );
  if (truncated) lines.push("- Results truncated; refine the search to see more.");
  return `NMIMS matches:\n${lines.join("\n")}`;
}

async function approvedNmimsSearch(query, relatedId) {
  const rawSearchTerm = String(query || "").trim();
  if (rawSearchTerm.length > 200) {
    throw new Error("Search terms must be 200 characters or fewer");
  }
  const searchTerm = safePromptText(rawSearchTerm, 200);
  const question = searchTerm
    ? `Search file and folder names under Desktop/NMIMS for "${searchTerm}". Only names and file sizes will be read and returned; no file contents will be opened.`
    : "List file and folder names under Desktop/NMIMS. Only names and file sizes will be read and returned; no file contents will be opened.";
  const permission = await requestApproval(
    "Approve NMIMS search",
    question,
    relatedId
  );
  if (!permission.approved) {
    return {
      answer: permission.decision === "denied"
        ? "Search denied. I did not inspect NMIMS."
        : "Approval timed out. I did not inspect NMIMS.",
    };
  }

  await logAction("Searching names and metadata inside NMIMS", relatedId);
  const result = await searchNmimsFiles(searchTerm);
  await logAction(
    `NMIMS search completed (${result.results.length} matches)`,
    relatedId
  );
  return { answer: formatSearchResults(result.results, result.truncated), result };
}

async function resolveRequestedFile(task, relatedId) {
  const pathInput = task.path ? parseNmimsFilePathInput(task.path) : {};
  if (pathInput.path) return { path: pathInput.path };

  const searchQuery = task.query || pathInput.query;
  if (!searchQuery) {
    return { answer: "Please provide a filename or a path relative to NMIMS." };
  }

  const search = await approvedNmimsSearch(searchQuery, relatedId);
  if (!search.result) return { answer: search.answer };
  const files = search.result.results.filter((item) => item.type === "file");
  if (files.length === 1) return { path: files[0].path };
  if (!files.length) {
    return { answer: "No matching file was found. No file was opened or changed." };
  }
  return {
    answer: `Several files match. Choose one by its NMIMS-relative path:\n${files
      .map((file) => `- ${file.path}`)
      .join("\n")}`,
  };
}

function attachmentFilename(relativePath) {
  return (
    relativePath
      .split("/")
      .at(-1)
      .replace(/[^\x20-\x7e]/g, "_")
      .replace(/[\r\n"]/g, "_")
      .slice(0, 180) || "attachment"
  );
}

async function sendNmimsAttachment(relativePath, relatedId) {
  await logAction("Uploading approved NMIMS attachment to ntfy", relatedId);
  const file = await readNmimsFileForTransfer(relativePath);
  const id = crypto.randomUUID();
  const response = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
    method: "PUT",
    headers: {
      Title: "NMIMS file attachment",
      Filename: attachmentFilename(file.relativePath),
      Tags: "file-transfer",
      "X-Message-ID": id,
      "X-In-Reply-To": relatedId,
    },
    body: file.bytes,
  });
  if (!response.ok) {
    throw new Error(`ntfy file upload failed with status ${response.status}`);
  }

  const sentEvent = await response.json();
  await appendRecord({
    id,
    ntfyId: sentEvent.id || null,
    inReplyTo: relatedId,
    direction: "outgoing",
    message: `Sent approved file attachment: ${file.relativePath}`,
    excludeFromGemini: true,
    status: "sent",
    createdAt: new Date().toISOString(),
  });
  await logAction("Approved NMIMS attachment sent", relatedId);
}

async function executeNmimsTask(task, relatedId) {
  if (task.action === "search") {
    const result = await approvedNmimsSearch(task.query || "", relatedId);
    return result.answer;
  }
  if (task.action === "unsupported") {
    return "That operation is not supported. I can search/list NMIMS, read a small text file, make an exact text replacement with a backup, move one file to Trash, or send an approved non-sensitive attachment.";
  }
  const selected = await resolveRequestedFile(task, relatedId);
  if (!selected.path) return selected.answer;
  const relativePath = selected.path;

  if (task.action === "read") {
    const permission = await requestApproval(
      "Approve NMIMS text-file read",
      `Read NMIMS/${relativePath} and return its text in this chat. The file contents will be sent through ntfy.sh. Approve only if you have verified the file contains no sensitive information.`,
      relatedId
    );
    if (!permission.approved) {
      return "Read denied or timed out. The file was not opened.";
    }

    await logAction("Reading approved NMIMS text file", relatedId);
    const file = await readNmimsTextFile(relativePath);
    await logAction("Approved NMIMS text file read", relatedId);
    return `Contents of ${file.relativePath}:\n${file.text}`;
  }

  if (task.action === "send") {
    const permission = await requestApproval(
      "Approve NMIMS file transfer",
      `Send NMIMS/${relativePath} as an ntfy attachment. Its contents will be uploaded to the third-party ntfy.sh service and may be retained temporarily. Approve only if you have verified this file contains no sensitive information.`,
      relatedId
    );
    if (!permission.approved) {
      return "File transfer denied or timed out. No file was opened or sent.";
    }

    await sendNmimsAttachment(relativePath, relatedId);
    return `Sent ${relativePath} as an attachment to this chat.`;
  }

  if (task.action === "edit") {
    if (
      typeof task.oldText !== "string" ||
      !task.oldText ||
      typeof task.newText !== "string" ||
      task.oldText.length > 4000 ||
      task.newText.length > 4000
    ) {
      return "To edit a file, specify the exact text to replace and its replacement.";
    }
    const oldPreview = JSON.stringify(task.oldText).slice(0, 160);
    const newPreview = JSON.stringify(task.newText).slice(0, 160);
    const permission = await requestApproval(
      "Approve NMIMS text edit",
      `In NMIMS/${relativePath}, replace exactly ${oldPreview} with ${newPreview}. A backup will be created inside NMIMS/.koda-backups. Only one exact match is allowed.`,
      relatedId
    );
    if (!permission.approved) {
      return "Edit denied or timed out. The file was not changed.";
    }

    await logAction("Editing approved NMIMS text file", relatedId);
    const result = await replaceTextInNmimsFile(
      relativePath,
      task.oldText,
      task.newText
    );
    await logAction("Approved NMIMS text edit completed", relatedId);
    return `Edited ${relativePath}. Backup: ${result.backupPath}`;
  }

  if (task.action === "trash") {
    const permission = await requestApproval(
      "Approve NMIMS file move to Trash",
      `Move NMIMS/${relativePath} to macOS Trash. This is a single file, not a folder; it will not be permanently deleted.`,
      relatedId
    );
    if (!permission.approved) {
      return "Move to Trash denied or timed out. The file was not moved.";
    }

    await logAction("Moving approved NMIMS file to Trash", relatedId);
    await moveNmimsFileToTrash(relativePath);
    await logAction("Approved NMIMS file moved to Trash", relatedId);
    return `Moved ${relativePath} to macOS Trash.`;
  }

  return "That file operation is not supported.";
}

async function postReply(message, incomingRecordId, replyId) {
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

  return await response.json();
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
  const isDesktopTask = isDesktopFolderListingRequest(event.message);
  const isFileTask =
    hasFileIntent(event.message) && !isNegatedFileRequest(event.message);
  const excludeFromGemini = isDesktopTask || isFileTask;
  const incoming = {
    id: incomingRecordId,
    ntfyId: event.id,
    direction: "incoming",
    message: event.message,
    title: event.title || null,
    excludeFromGemini,
    createdAt: new Date().toISOString(),
  };
  await appendRecord(incoming);
  await logAction("Received chat request", incomingRecordId);

  let answer;
  let status = "sent";
  try {
    if (isDesktopTask) {
      answer = await getDesktopFoldersAfterApproval(incomingRecordId);
    } else if (isFileTask) {
      await logAction("Classifying a possible NMIMS file request", incomingRecordId);
      const task = await classifyFileTask(event.message, incomingRecordId);
      if (task.action === "chat") {
        await logAction("Sending chat message to Gemini", incomingRecordId);
        answer = await askGemini(event.message, incomingRecordId);
        await logAction("Gemini response received", incomingRecordId);
      } else {
        answer = await executeNmimsTask(task, incomingRecordId);
      }
    } else {
      await logAction("Sending chat message to Gemini", incomingRecordId);
      answer = await askGemini(event.message, incomingRecordId);
      await logAction("Gemini response received", incomingRecordId);
    }
  } catch (error) {
    status = "error";
    answer = `Could not complete the request: ${error.message}`;
    console.error("Could not complete incoming chat message:", error.message);
    await logAction("Chat request processing failed", incomingRecordId);
  }

  const replyId = crypto.randomUUID();
  let ntfyResult;
  await logAction(
    status === "sent" ? "Sending chat response" : "Sending error response",
    incomingRecordId
  );
  try {
    ntfyResult = await postReply(answer, incomingRecordId, replyId);
  } catch (error) {
    await appendRecord({
      id: replyId,
      inReplyTo: incomingRecordId,
      direction: "outgoing",
      message: answer,
      excludeFromGemini,
      status: "send_error",
      error: error.message,
      createdAt: new Date().toISOString(),
    });
    console.error("Could not send chat response:", error.message);
    await logAction("Chat response failed to send", incomingRecordId);
    return;
  }

  await appendRecord({
    id: replyId,
    ntfyId: ntfyResult?.id || null,
    inReplyTo: incomingRecordId,
    direction: "outgoing",
    message: answer,
    excludeFromGemini,
    status,
    createdAt: new Date().toISOString(),
  });
  await logAction("Chat response sent", incomingRecordId);
}

async function listen() {
  await loadSeenIds();
  await logAction("Chat listener started");
  console.log("Listening for chat messages");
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
