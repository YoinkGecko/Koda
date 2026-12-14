import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GoogleGenAI, Type } from "@google/genai";
import { createLocalApprovalManager } from "../approval/local-approval.js";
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

const historyFile = new URL("./chat-history.jsonl", import.meta.url);
const activityFile = new URL("../logs/agent-activity.jsonl", import.meta.url);
const MAX_MESSAGE_LENGTH = 10000;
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

export function createLocalChatService({
  apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY,
  model = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite",
  ai = apiKey ? new GoogleGenAI({ apiKey }) : null,
  historyPath = historyFile,
  activityPath = activityFile,
  approvalTimeoutMs = 120000,
  publish = () => {},
  fileRoot,
} = {}) {
  if (!ai) throw new Error("Missing GEMINI_API_KEY or GOOGLE_API_KEY");

  let writeQueue = Promise.resolve();
  let initialized = false;
  const attachmentPaths = new Map();

  function appendRecord(record) {
    const operation = writeQueue.then(() =>
      fs.appendFile(historyPath, `${JSON.stringify(record)}\n`, "utf8")
    );
    writeQueue = operation.catch(() => {});
    return operation;
  }

  async function readRecords() {
    try {
      const content = await fs.readFile(historyPath, "utf8");
      return content.split("\n").filter(Boolean).map((line) => JSON.parse(line));
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
  }

  async function appendAndPublish(record) {
    await appendRecord(record);
    publish({ type: "record", record });
  }

  async function logAction(message, relatedId = null) {
    const record = await writeActivityLog(message, relatedId, activityPath);
    publish({ type: "log", record });
    return record;
  }

  const approvals = createLocalApprovalManager({
    appendRecord,
    publish,
    timeoutMs: approvalTimeoutMs,
  });

  async function initialize() {
    if (initialized) return;
    const historyPathname =
      historyPath instanceof URL ? fileURLToPath(historyPath) : historyPath;
    await fs.mkdir(path.dirname(historyPathname), { recursive: true });
    initialized = true;
  }

  async function historyForGemini(limit = 20) {
    const records = await readRecords();
    return records
      .filter(
        (record) =>
          (record.direction === "incoming" || record.direction === "outgoing") &&
          !record.excludeFromGemini &&
          record.status !== "processing"
      )
      .slice(-limit);
  }

  function buildPrompt(records, message) {
    const conversation = records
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
    const history = await historyForGemini();
    const response = await generateGeminiContent(
      { model, contents: buildPrompt(history, message) },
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
          "Supported actions: search (names/metadata only), read (small text file), edit (exact text replacement), trash (move one file to macOS Trash), send (make one approved non-sensitive file downloadable in the local web app), chat, unsupported.",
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

  async function requestApproval(title, question, relatedId) {
    await logAction("Requesting approval for an NMIMS file action", relatedId);
    return approvals.request(question, title, relatedId);
  }

  async function approvedNmimsSearch(query, relatedId) {
    const rawSearchTerm = String(query || "").trim();
    if (rawSearchTerm.length > 200) {
      throw new Error("Search terms must be 200 characters or fewer");
    }
    const searchTerm = safePromptText(rawSearchTerm, 200);
    const question = searchTerm
      ? `Search file and folder names under Desktop/NMIMS for "${searchTerm}". Only names and file sizes will be read; no file contents will be opened.`
      : "List file and folder names under Desktop/NMIMS. Only names and file sizes will be read; no file contents will be opened.";
    const permission = await requestApproval(
      "Approve NMIMS search",
      question,
      relatedId
    );
    if (!permission.approved) {
      return {
        answer:
          permission.decision === "denied"
            ? "Search denied. I did not inspect NMIMS."
            : "Approval denied or timed out. I did not inspect NMIMS.",
      };
    }

    await logAction("Searching names and metadata inside NMIMS", relatedId);
    const result = await searchNmimsFiles(searchTerm, fileRoot);
    await logAction(
      `NMIMS search completed (${result.results.length} matches)`,
      relatedId
    );
    return { result };
  }

  async function resolveRequestedFile(task, relatedId) {
    const pathInput = task.path ? parseNmimsFilePathInput(task.path) : {};
    if (pathInput.path) return { path: pathInput.path };
    const query = task.query || pathInput.query;
    if (!query) {
      return { answer: "Please provide a filename or a path relative to NMIMS." };
    }

    const search = await approvedNmimsSearch(query, relatedId);
    if (!search.result) return { answer: search.answer };
    const files = search.result.results.filter((item) => item.type === "file");
    if (files.length === 1 && !search.result.truncated) {
      return { path: files[0].path };
    }
    if (!files.length) {
      return { answer: "No matching file was found. No file was opened or changed." };
    }
    return {
      answer: `${search.result.truncated ? "Search results may be incomplete. " : ""}Several files match. Choose one by its NMIMS-relative path:\n${files
        .map((file) => `- ${file.path}`)
        .join("\n")}`,
    };
  }

  async function executeNmimsTask(task, relatedId) {
    if (task.action === "search") {
      const result = await approvedNmimsSearch(task.query || "", relatedId);
      if (!result.result) return result.answer;
      if (!result.result.results.length) {
        return "No matching files or folders were found in NMIMS.";
      }
      const lines = result.result.results.map((item) =>
        item.type === "folder"
          ? `- [folder] ${item.path}`
          : `- [file, ${item.size} bytes] ${item.path}`
      );
      if (result.result.truncated) {
        lines.push("- Results truncated; refine the search to see more.");
      }
      return `NMIMS matches:\n${lines.join("\n")}`;
    }
    if (task.action === "unsupported") {
      return "That operation is not supported. I can search/list NMIMS, read a small text file, make an exact text replacement with a backup, move one file to Trash, or provide an approved non-sensitive download.";
    }

    const selected = await resolveRequestedFile(task, relatedId);
    if (!selected.path) return selected.answer;
    const relativePath = selected.path;

    if (task.action === "read") {
      const permission = await requestApproval(
        "Approve NMIMS text-file read",
        `Read NMIMS/${relativePath} and show its text in this local chat. Approve only if you have verified it contains no sensitive information.`,
        relatedId
      );
      if (!permission.approved) return "Read denied or timed out. The file was not opened.";
      await logAction("Reading approved NMIMS text file", relatedId);
      const file = await readNmimsTextFile(relativePath, fileRoot);
      await logAction("Approved NMIMS text file read", relatedId);
      return `Contents of ${file.relativePath}:\n${file.text}`;
    }

    if (task.action === "send") {
      const permission = await requestApproval(
        "Approve NMIMS file download",
        `Allow the local web app to make NMIMS/${relativePath} downloadable in this browser? The file will not be uploaded to a third-party service. Approve only if it contains no sensitive information.`,
        relatedId
      );
      if (!permission.approved) {
        return "File download denied or timed out. No file was sent.";
      }
      const file = await readNmimsFileForTransfer(relativePath, fileRoot);
      const attachmentId = crypto.randomUUID();
      attachmentPaths.set(attachmentId, {
        path: file.relativePath,
        size: file.stats.size,
        mtimeMs: file.stats.mtimeMs,
        dev: file.stats.dev,
        ino: file.stats.ino,
      });
      await logAction("Approved NMIMS file made available for download", relatedId);
      return {
        message: `Approved file ready to download: ${file.relativePath}`,
        attachment: {
          id: attachmentId,
          name: attachmentFilename(file.relativePath),
          size: file.stats.size,
        },
      };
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
      if (!permission.approved) return "Edit denied or timed out. The file was not changed.";
      await logAction("Editing approved NMIMS text file", relatedId);
      const result = await replaceTextInNmimsFile(
        relativePath,
        task.oldText,
        task.newText,
        fileRoot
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
      if (!permission.approved) return "Move to Trash denied or timed out. The file was not moved.";
      await logAction("Moving approved NMIMS file to Trash", relatedId);
      await moveNmimsFileToTrash(relativePath, undefined, fileRoot);
      await logAction("Approved NMIMS file moved to Trash", relatedId);
      return `Moved ${relativePath} to macOS Trash.`;
    }

    return "That file operation is not supported.";
  }

  async function processMessage(message, incomingId) {
    const isDesktopTask = isDesktopFolderListingRequest(message);
    const isFileTask = hasFileIntent(message) && !isNegatedFileRequest(message);
    const excludeFromGemini = isDesktopTask || isFileTask;
    try {
      let result;
      if (isDesktopTask) {
        const permission = await requestApproval(
          "Approve Desktop folder listing",
          "Allow the agent to list folder names immediately inside Desktop? No file contents will be read.",
          incomingId
        );
        if (!permission.approved) {
          result =
            permission.decision === "denied"
              ? "Request denied. I did not access Desktop."
              : "Approval denied or timed out. I did not access Desktop.";
        } else {
          await logAction("Listing immediate Desktop folder names", incomingId);
          const folders = await listDesktopFolders();
          result = folders.length
            ? `Folders immediately inside Desktop:\n${folders
                .map((folder) => `- ${folder}`)
                .join("\n")}`
            : "There are no folders immediately inside Desktop.";
        }
      } else if (isFileTask) {
        await logAction("Classifying a possible NMIMS file request", incomingId);
        const task = await classifyFileTask(message, incomingId);
        if (task.action === "chat") {
          result = await askGemini(message, incomingId);
        } else {
          result = await executeNmimsTask(task, incomingId);
        }
      } else {
        result = await askGemini(message, incomingId);
      }

      const answer =
        typeof result === "string" ? { message: result } : result;
      await appendAndPublish({
        id: crypto.randomUUID(),
        inReplyTo: incomingId,
        direction: "outgoing",
        message: answer.message,
        attachment: answer.attachment || null,
        excludeFromGemini,
        status: "sent",
        createdAt: new Date().toISOString(),
      });
      await logAction("Chat response completed", incomingId);
    } catch (error) {
      console.error("Could not complete local chat request:", error.message);
      await logAction("Chat request processing failed", incomingId);
      await appendAndPublish({
        id: crypto.randomUUID(),
        inReplyTo: incomingId,
        direction: "outgoing",
        message: `Could not complete the request: ${error.message}`,
        excludeFromGemini,
        status: "error",
        createdAt: new Date().toISOString(),
      });
    }
  }

  async function submitMessage(message) {
    await initialize();
    if (typeof message !== "string" || !message.trim()) {
      throw new Error("Enter a message before sending");
    }
    if (message.length > MAX_MESSAGE_LENGTH) {
      throw new Error(`Messages must be ${MAX_MESSAGE_LENGTH} characters or fewer`);
    }
    const id = crypto.randomUUID();
    const excludeFromGemini =
      isDesktopFolderListingRequest(message) ||
      (hasFileIntent(message) && !isNegatedFileRequest(message));
    await appendAndPublish({
      id,
      direction: "incoming",
      message: message.trim(),
      excludeFromGemini,
      status: "processing",
      createdAt: new Date().toISOString(),
    });
    await logAction("Received local chat request", id);
    void processMessage(message.trim(), id).catch((error) => {
      console.error("Could not save local chat response:", error.message);
    });
    return { id };
  }

  async function getHistory() {
    await initialize();
    return readRecords();
  }

  async function downloadAttachment(id) {
    const entry = attachmentPaths.get(id);
    if (!entry) return null;
    const file = await readNmimsFileForTransfer(entry.path, fileRoot);
    if (
      file.stats.size !== entry.size ||
      file.stats.mtimeMs !== entry.mtimeMs ||
      file.stats.dev !== entry.dev ||
      file.stats.ino !== entry.ino
    ) {
      throw new Error("The file changed after approval; request approval again");
    }
    return {
      name: attachmentFilename(file.relativePath),
      bytes: file.bytes,
    };
  }

  async function getLogs() {
    try {
      const content = await fs.readFile(activityPath, "utf8");
      return content.split("\n").filter(Boolean).map((line) => JSON.parse(line));
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
  }

  return {
    submitMessage,
    getHistory,
    getLogs,
    getPendingApprovals: () => approvals.listPending(),
    decideApproval: approvals.settle,
    downloadAttachment,
  };
}
