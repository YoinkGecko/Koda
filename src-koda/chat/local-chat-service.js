import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GoogleGenAI } from "@google/genai";
import { createLocalApprovalManager } from "../approval/local-approval.js";
import { log as writeActivityLog } from "../logs/phone-logs.js";
import { isDesktopFolderListingRequest } from "./desktop-folders.js";
import { retryGemini503 } from "./gemini-retry.js";
import { createDesktopTools } from "../machine-access/desktop-tools.js";
import { createBrowserTools } from "../machine-access/browser-tools.js";
import { browserSession as defaultBrowserSession } from "../machine-access/browser-session.js";
import { createMachineAccessAgent } from "../machine-access/machine-agent.js";
import { resolveDesktopPath } from "../machine-access/desktop-paths.js";

const historyFile = new URL("./chat-history.jsonl", import.meta.url);
const activityFile = new URL("../logs/agent-activity.jsonl", import.meta.url);
const MAX_MESSAGE_LENGTH = 10000;

function hasFileIntent(message) {
  return /\b(?:nmims|file|files|folder|folders|document|find|search|read|open|show|send|share|give|get|download|upload|edit|replace|delete|remove|trash|move|copy|rename)\b/i.test(
    message
  );
}

function isNegatedFileRequest(message) {
  return /\b(?:don't|do not|never|cancel|not)\b/i.test(message);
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
  desktopRoot = fileRoot,
  browserSession = defaultBrowserSession,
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

  const desktopTools = createDesktopTools({
    requestApproval,
    logAction,
    rootOverride: desktopRoot,
    prepareAttachment: async (relativePath, stats) => {
      const id = crypto.randomUUID();
      attachmentPaths.set(id, {
        path: relativePath,
        size: stats.size,
        mtimeMs: stats.mtimeMs,
        dev: stats.dev,
        ino: stats.ino,
      });
      return {
        id,
        name: attachmentFilename(relativePath),
        size: stats.size,
      };
    },
  });
  const browserTools = createBrowserTools({
    requestApproval,
    logAction,
    browserSession,
  });
  const machineTools = {
    definitions: [...desktopTools.definitions, ...browserTools.definitions],
    execute(name, args, relatedId) {
      const tools = name.startsWith("browser_") ? browserTools : desktopTools;
      return tools.execute(name, args, relatedId);
    },
    close: browserTools.close,
  };
  const machineAgent = createMachineAccessAgent({
    tools: machineTools,
    generateContent: generateGeminiContent,
    model,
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

  async function requestApproval(title, question, relatedId) {
    await logAction("Requesting approval for a local machine action", relatedId);
    return approvals.request(question, title, relatedId);
  }

  async function processMessage(message, incomingId) {
    const isDesktopTask = isDesktopFolderListingRequest(message);
    const isFileTask = hasFileIntent(message) && !isNegatedFileRequest(message);
    const excludeFromGemini = isDesktopTask || isFileTask;
    try {
      await logAction("Planning local assistant response", incomingId);
      const result = await machineAgent.run({
        message,
        history: await historyForGemini(),
        relatedId: incomingId,
      });

      const answer = typeof result === "string" ? { message: result } : result;
      await appendAndPublish({
        id: crypto.randomUUID(),
        inReplyTo: incomingId,
        direction: "outgoing",
        message: answer.message,
        attachment: answer.attachment || null,
        excludeFromGemini: excludeFromGemini || answer.excludeFromGemini === true,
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
    const file = await resolveDesktopPath(entry.path, desktopRoot);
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
      bytes: await fs.readFile(file.absolutePath),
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
