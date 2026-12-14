import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import { constants } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  getDesktopRoot,
  normalizeDesktopRelativePath,
  resolveDesktopPath,
  resolveNewDesktopPath,
} from "./desktop-paths.js";

const MAX_LIST_ENTRIES = 5000;
const MAX_LIST_RESULTS = 200;
const MAX_READ_BYTES = 100 * 1024;
const MAX_WRITE_BYTES = 10 * 1024;
const MAX_COMMAND_MS = 30_000;
const MAX_COMMAND_OUTPUT = 32 * 1024;
const INTERNAL_BACKUP_DIRECTORY = ".koda-backups";

export const DESKTOP_TOOL_DEFINITIONS = [
  {
    name: "list_files",
    description:
      "List file and folder names and file sizes under a Desktop-relative folder. Read-only and runs without approval. Use recursive=true to search nested folders. Symlinks are skipped.",
    parameters: { path: "relative folder path or empty string for Desktop", recursive: "boolean" },
  },
  {
    name: "read_file",
    description:
      "Read a UTF-8 text file under Desktop. Requires approval; contents will be sent to Gemini. Maximum 100 KB.",
    parameters: { path: "Desktop-relative file path" },
  },
  {
    name: "download_file",
    description:
      "Make one regular file available as a browser download after explicit approval. Files up to 10 MB are supported.",
    parameters: { path: "Desktop-relative file path" },
  },
  {
    name: "move_path",
    description:
      "Move or rename one file or folder to another Desktop-relative path. No overwrite. Requires approval.",
    parameters: { from: "source path", to: "destination path" },
  },
  {
    name: "copy_file",
    description:
      "Copy one regular file to another Desktop-relative path. No overwrite. Requires approval.",
    parameters: { from: "source file path", to: "destination file path" },
  },
  {
    name: "create_folder",
    description:
      "Create one new folder inside an existing Desktop folder. Requires approval.",
    parameters: { path: "new Desktop-relative folder path" },
  },
  {
    name: "write_file",
    description:
      "Create a new UTF-8 text file inside an existing Desktop folder. Never overwrites. Requires approval and is limited to 10 KB.",
    parameters: { path: "new Desktop-relative file path", content: "exact UTF-8 contents" },
  },
  {
    name: "replace_text",
    description:
      "Replace one exact text occurrence in a UTF-8 text file. Creates a backup first. Requires approval; each text value is limited to 10 KB.",
    parameters: {
      path: "Desktop-relative file path",
      oldText: "exact existing text",
      newText: "replacement text",
    },
  },
  {
    name: "delete_path",
    description:
      "Move one file or folder from Desktop to macOS Trash. Never permanently deletes. Requires approval.",
    parameters: { path: "Desktop-relative file or folder path" },
  },
  {
    name: "run_command",
    description:
      "Run one local program with an argument array (no shell parsing), using a working directory inside Desktop. Requires approval. Commands may still access or modify files outside Desktop.",
    parameters: {
      command: "program name or executable path",
      args: "array of command-line arguments",
      cwd: "Desktop-relative working directory, defaults to Desktop",
    },
  },
];

function ensureText(bytes) {
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

async function prepareDownload(
  { path: relativePath },
  rootOverride,
  prepareAttachment
) {
  const file = await resolveDesktopPath(relativePath, rootOverride);
  if (!file.stats.isFile()) throw new Error("Only regular files can be downloaded");
  if (file.stats.size > 10 * 1024 * 1024) {
    throw new Error("Files larger than 10 MB cannot be downloaded");
  }
  const attachment = await prepareAttachment(file.relativePath, file.stats);
  return {
    file: { path: file.relativePath, size: file.stats.size },
    attachment,
  };
}

function createBackupDirectory(root) {
  return path.join(root, INTERNAL_BACKUP_DIRECTORY);
}

async function ensureBackupDirectory(root) {
  const directory = createBackupDirectory(root);
  try {
    await fs.mkdir(directory, { mode: 0o700 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  const stats = await fs.lstat(directory);
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new Error("The Desktop backup path must be a regular directory");
  }
  return directory;
}

async function listFiles({ path: folder = "", recursive = false }, rootOverride) {
  if (typeof recursive !== "boolean") {
    throw new Error("recursive must be true or false");
  }
  const root = await getDesktopRoot(rootOverride);
  const start = await resolveDesktopPath(folder, root, { allowRoot: true });
  if (!start.stats.isDirectory()) throw new Error("The requested path is not a folder");

  const queue = [{ absolutePath: start.absolutePath, relativePath: start.relativePath }];
  const results = [];
  let scanned = 0;
  let truncated = false;

  while (queue.length) {
    const current = queue.shift();
    const entries = await fs.readdir(current.absolutePath, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));

    for (const entry of entries) {
      if (++scanned > MAX_LIST_ENTRIES) {
        truncated = true;
        queue.length = 0;
        break;
      }
      if (entry.isSymbolicLink()) continue;
      if (entry.name === INTERNAL_BACKUP_DIRECTORY) continue;

      const relativePath = current.relativePath
        ? `${current.relativePath}/${entry.name}`
        : entry.name;
      if (entry.isDirectory()) {
        results.push({ path: relativePath, type: "folder" });
        if (recursive) {
          queue.push({
            absolutePath: path.join(current.absolutePath, entry.name),
            relativePath,
          });
        }
      } else if (entry.isFile()) {
        const stats = await fs.lstat(path.join(current.absolutePath, entry.name));
        results.push({ path: relativePath, type: "file", size: stats.size });
      }

      if (results.length >= MAX_LIST_RESULTS) {
        truncated = true;
        queue.length = 0;
        break;
      }
    }
  }

  return {
    path: start.relativePath || ".",
    results,
    scanned,
    truncated,
  };
}

async function readFile({ path: relativePath }, rootOverride) {
  const file = await resolveDesktopPath(relativePath, rootOverride);
  if (!file.stats.isFile()) throw new Error("Only regular files can be read");
  if (file.stats.size > MAX_READ_BYTES) {
    throw new Error("Text files larger than 100 KB cannot be read by the agent");
  }
  const bytes = await fs.readFile(file.absolutePath);
  return {
    path: file.relativePath,
    size: bytes.length,
    content: ensureText(bytes),
  };
}

async function movePath({ from, to }, rootOverride) {
  const source = await resolveDesktopPath(from, rootOverride);
  if (!source.stats.isFile() && !source.stats.isDirectory()) {
    throw new Error("Only regular files and folders can be moved");
  }
  const destination = await resolveNewDesktopPath(to, source.root);
  if (source.stats.isDirectory() && destination.absolutePath.startsWith(`${source.absolutePath}${path.sep}`)) {
    throw new Error("A folder cannot be moved inside itself");
  }
  await fs.rename(source.absolutePath, destination.absolutePath);
  return { moved: source.relativePath, to: destination.relativePath };
}

async function copyFile({ from, to }, rootOverride) {
  const source = await resolveDesktopPath(from, rootOverride);
  if (!source.stats.isFile()) throw new Error("Only regular files can be copied");
  const destination = await resolveNewDesktopPath(to, source.root);
  await fs.copyFile(source.absolutePath, destination.absolutePath, constants.COPYFILE_EXCL);
  return { copied: source.relativePath, to: destination.relativePath };
}

async function createFolder({ path: relativePath }, rootOverride) {
  const destination = await resolveNewDesktopPath(relativePath, rootOverride);
  await fs.mkdir(destination.absolutePath, { mode: 0o755 });
  return { created: destination.relativePath, type: "folder" };
}

async function writeFile({ path: relativePath, content }, rootOverride) {
  if (typeof content !== "string") throw new Error("File contents must be text");
  const bytes = Buffer.from(content, "utf8");
  if (bytes.length > MAX_WRITE_BYTES) {
    throw new Error("New text files are limited to 10 KB");
  }
  const destination = await resolveNewDesktopPath(relativePath, rootOverride);
  await fs.writeFile(destination.absolutePath, bytes, { flag: "wx", mode: 0o600 });
  return { created: destination.relativePath, bytes: bytes.length };
}

async function replaceText({ path: relativePath, oldText, newText }, rootOverride) {
  if (
    typeof oldText !== "string" ||
    !oldText ||
    typeof newText !== "string" ||
    Buffer.byteLength(oldText) > MAX_WRITE_BYTES ||
    Buffer.byteLength(newText) > MAX_WRITE_BYTES
  ) {
    throw new Error("Provide exact old and new text, up to 10 KB each");
  }
  const file = await resolveDesktopPath(relativePath, rootOverride);
  if (!file.stats.isFile()) throw new Error("Only regular files can be edited");
  if (file.stats.size > MAX_READ_BYTES) {
    throw new Error("Text files larger than 100 KB cannot be edited");
  }

  const originalBytes = await fs.readFile(file.absolutePath);
  const originalText = ensureText(originalBytes);
  const occurrences = originalText.split(oldText).length - 1;
  if (occurrences !== 1) {
    throw new Error(`The exact text must occur once; found ${occurrences}`);
  }

  const backupDirectory = await ensureBackupDirectory(file.root);
  const backupName = `${crypto.randomUUID()}-${path.basename(file.relativePath)}`;
  const backupPath = path.join(backupDirectory, backupName);
  await fs.copyFile(file.absolutePath, backupPath, constants.COPYFILE_EXCL);
  await fs.chmod(backupPath, 0o600);

  const temporaryPath = path.join(
    path.dirname(file.absolutePath),
    `.koda-${crypto.randomUUID()}.tmp`
  );
  try {
    await fs.writeFile(temporaryPath, originalText.replace(oldText, newText), {
      encoding: "utf8",
      flag: "wx",
      mode: file.stats.mode & 0o777,
    });
    const current = await resolveDesktopPath(file.relativePath, file.root);
    const currentBytes = await fs.readFile(current.absolutePath);
    if (
      current.stats.dev !== file.stats.dev ||
      current.stats.ino !== file.stats.ino ||
      !currentBytes.equals(originalBytes)
    ) {
      throw new Error("File changed before the approved edit could be applied");
    }
    await fs.rename(temporaryPath, file.absolutePath);
  } catch (error) {
    await fs.rm(temporaryPath, { force: true });
    throw error;
  }

  return {
    edited: file.relativePath,
    backup: path.relative(file.root, backupPath).split(path.sep).join("/"),
  };
}

async function deletePath({ path: relativePath }, rootOverride, trashDirectory) {
  const source = await resolveDesktopPath(relativePath, rootOverride);
  if (!source.stats.isFile() && !source.stats.isDirectory()) {
    throw new Error("Only regular files and folders can be moved to Trash");
  }
  const trash = trashDirectory || path.join(os.homedir(), ".Trash");
  const trashStats = await fs.lstat(trash);
  if (!trashStats.isDirectory() || trashStats.isSymbolicLink()) {
    throw new Error("Trash must be a regular directory");
  }
  const destination = path.join(
    trash,
    `${path.basename(source.absolutePath)}-${crypto.randomUUID()}`
  );
  await fs.rename(source.absolutePath, destination);
  return { movedToTrash: source.relativePath };
}

function cleanCommandPart(value, label) {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > 4096 ||
    value.includes("\0")
  ) {
    throw new Error(`${label} must be a non-empty string of at most 4,096 characters`);
  }
}

function runCommand({ command, args = [], cwd = "" }, rootOverride) {
  cleanCommandPart(command, "command");
  if (
    !Array.isArray(args) ||
    args.length > 50 ||
    args.some((argument) => typeof argument !== "string" || argument.includes("\0"))
  ) {
    throw new Error("args must be an array of up to 50 strings");
  }
  if (args.some((argument) => argument.length > 4096)) {
    throw new Error("Each command argument must be 4,096 characters or fewer");
  }

  return resolveDesktopPath(cwd, rootOverride, { allowRoot: true }).then(
    (workingDirectory) => {
      if (!workingDirectory.stats.isDirectory()) {
        throw new Error("The command working directory must be a Desktop folder");
      }
      return new Promise((resolve, reject) => {
        const child = spawn(command, args, {
          cwd: workingDirectory.absolutePath,
          shell: false,
          windowsHide: true,
          env: {
            PATH: process.env.PATH || "/usr/bin:/bin",
            HOME: os.homedir(),
            USER: os.userInfo().username,
            LOGNAME: os.userInfo().username,
            LANG: process.env.LANG || "en_US.UTF-8",
            TMPDIR: os.tmpdir(),
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        const output = {
          stdoutBuffer: { value: "" },
          stderrBuffer: { value: "" },
          bytes: 0,
          truncated: false,
        };
        let timedOut = false;
        let settled = false;
        const timer = setTimeout(() => {
          timedOut = true;
          child.kill("SIGTERM");
          setTimeout(() => child.kill("SIGKILL"), 1000).unref();
        }, MAX_COMMAND_MS);
        timer.unref();

        const collect = (target, chunk) => {
          if (settled) return;
          const remaining = MAX_COMMAND_OUTPUT - output.bytes;
          if (remaining <= 0) {
            output.truncated = true;
            child.kill("SIGTERM");
            return;
          }
          const accepted = chunk.subarray(0, remaining);
          target.value += accepted.toString("utf8");
          output.bytes += accepted.length;
          if (accepted.length < chunk.length) {
            output.truncated = true;
            child.kill("SIGTERM");
          }
        };
        child.stdout.on("data", (chunk) => collect(output.stdoutBuffer, chunk));
        child.stderr.on("data", (chunk) => collect(output.stderrBuffer, chunk));
        child.on("error", (error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(error);
        });
        child.on("close", (code, signal) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({
            command,
            args,
            cwd: workingDirectory.relativePath || ".",
            exitCode: code,
            signal,
            timedOut,
            outputTruncated: output.truncated,
            stdout: output.stdoutBuffer.value,
            stderr: output.stderrBuffer.value,
          });
        });
      });
    }
  );
}

function approvalLabel(name, args) {
  switch (name) {
    case "read_file":
      return {
        title: "Approve file read",
        message:
          `Read Desktop/${args.path}. The file contents will be sent to Gemini for processing. ` +
          "Approve only if you are comfortable sharing this file's contents.",
      };
    case "download_file":
      return {
        title: "Approve file download",
        message:
          `Allow the local browser to download Desktop/${args.path}? ` +
          "The file will not be uploaded to a third-party service.",
      };
    case "move_path":
      return {
        title: "Approve move",
        message: `Move Desktop/${args.from} to Desktop/${args.to}. Existing files will not be overwritten.`,
      };
    case "copy_file":
      return {
        title: "Approve file copy",
        message: `Copy Desktop/${args.from} to Desktop/${args.to}. Existing files will not be overwritten.`,
      };
    case "create_folder":
      return { title: "Approve folder creation", message: `Create Desktop/${args.path}.` };
    case "write_file":
      return {
        title: "Approve new file",
        message:
          `Create Desktop/${args.path} with exactly this UTF-8 content:\n\n${args.content}`,
      };
    case "replace_text":
      return {
        title: "Approve text edit",
        message:
          `In Desktop/${args.path}, replace exactly ${JSON.stringify(args.oldText)} ` +
          `with ${JSON.stringify(args.newText)}. A backup will be created in Desktop/${INTERNAL_BACKUP_DIRECTORY}.`,
      };
    case "delete_path":
      return {
        title: "Approve move to Trash",
        message: `Move Desktop/${args.path} to macOS Trash. This is reversible and will not permanently delete it.`,
      };
    case "run_command":
      return {
        title: "Approve local command",
        message:
          `Run ${JSON.stringify(args.command)} with arguments ${JSON.stringify(args.args || [])} ` +
          `from Desktop/${args.cwd || "."}.\n\nThis program may still access or modify files outside Desktop. ` +
          "Koda will not use shell interpretation; the program and arguments are passed directly.",
      };
    default:
      throw new Error("Unknown machine-access tool");
  }
}

function validateToolArguments(name, args) {
  const requiredString = (key) => {
    if (typeof args[key] !== "string" || !args[key]) {
      throw new Error(`${name} requires a non-empty ${key} value`);
    }
  };
  switch (name) {
    case "list_files":
      if (typeof args.path !== "string" || typeof args.recursive !== "boolean") {
        throw new Error("list_files requires a path and a boolean recursive value");
      }
      break;
    case "read_file":
    case "download_file":
    case "create_folder":
    case "delete_path":
      requiredString("path");
      break;
    case "move_path":
    case "copy_file":
      requiredString("from");
      requiredString("to");
      break;
    case "write_file":
      requiredString("path");
      if (typeof args.content !== "string") {
        throw new Error("write_file requires text content");
      }
      if (Buffer.byteLength(args.content) > MAX_WRITE_BYTES) {
        throw new Error("New text files are limited to 10 KB");
      }
      break;
    case "replace_text":
      requiredString("path");
      if (
        typeof args.oldText !== "string" ||
        !args.oldText ||
        typeof args.newText !== "string" ||
        Buffer.byteLength(args.oldText) > MAX_WRITE_BYTES ||
        Buffer.byteLength(args.newText) > MAX_WRITE_BYTES
      ) {
        throw new Error("replace_text requires exact old and new text, up to 10 KB each");
      }
      break;
    case "run_command":
      cleanCommandPart(args.command, "command");
      if (
        !Array.isArray(args.args) ||
        args.args.length > 50 ||
        args.args.some(
          (argument) =>
            typeof argument !== "string" ||
            argument.includes("\0") ||
            argument.length > 4096
        )
      ) {
        throw new Error("run_command args must contain up to 50 strings of at most 4,096 characters");
      }
      if (typeof args.cwd !== "string") {
        throw new Error("run_command cwd must be a Desktop-relative folder path");
      }
      break;
    default:
      throw new Error("That machine-access tool is not available");
  }
}

export function createDesktopTools({
  requestApproval,
  logAction = async () => {},
  rootOverride,
  trashDirectory,
  prepareAttachment = async () => {
    throw new Error("Browser file downloads are not available");
  },
} = {}) {
  if (typeof requestApproval !== "function") {
    throw new Error("A local approval function is required");
  }

  const handlers = {
    list_files: (args) => listFiles(args, rootOverride),
    read_file: (args) => readFile(args, rootOverride),
    download_file: (args) => prepareDownload(args, rootOverride, prepareAttachment),
    move_path: (args) => movePath(args, rootOverride),
    copy_file: (args) => copyFile(args, rootOverride),
    create_folder: (args) => createFolder(args, rootOverride),
    write_file: (args) => writeFile(args, rootOverride),
    replace_text: (args) => replaceText(args, rootOverride),
    delete_path: (args) => deletePath(args, rootOverride, trashDirectory),
    run_command: (args) => runCommand(args, rootOverride),
  };

  async function execute(name, rawArgs = {}, relatedId) {
    const handler = handlers[name];
    if (!handler) throw new Error("That machine-access tool is not available");
    if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
      throw new Error("Tool arguments must be a JSON object");
    }
    const definition = DESKTOP_TOOL_DEFINITIONS.find((item) => item.name === name);
    const args = Object.fromEntries(
      Object.entries(rawArgs).filter(([key]) =>
        Object.hasOwn(definition.parameters, key)
      )
    );
    if (name === "list_files") {
      args.path = normalizeDesktopRelativePath(args.path || "", { allowRoot: true });
      args.recursive = args.recursive ?? false;
    } else if (name === "run_command") {
      args.args = args.args ?? [];
      args.cwd = normalizeDesktopRelativePath(args.cwd || "", { allowRoot: true });
    } else {
      if (typeof args.path === "string") {
        args.path = normalizeDesktopRelativePath(args.path);
      }
      for (const key of ["from", "to", "cwd"]) {
        if (typeof args[key] === "string") {
          args[key] = normalizeDesktopRelativePath(args[key], {
            allowRoot: key === "cwd",
          });
        }
      }
    }
    validateToolArguments(name, args);

    if (name !== "list_files") {
      const approval = approvalLabel(name, args);
      const permission = await requestApproval(
        approval.title,
        approval.message,
        relatedId
      );
      if (!permission.approved) {
        return {
          ok: false,
          denied: true,
          decision: permission.decision || "timed_out",
          message: `${name} was not performed.`,
        };
      }
    }

    await logAction(`Executing machine-access tool: ${name}`, relatedId);
    const handlerResult = await handler(args);
    const result = name === "download_file" ? handlerResult.file : handlerResult;
    await logAction(`Machine-access tool completed: ${name}`, relatedId);
    return {
      ok: true,
      result,
      ...(handlerResult?.attachment ? { attachment: handlerResult.attachment } : {}),
    };
  }

  return {
    definitions: DESKTOP_TOOL_DEFINITIONS,
    execute,
  };
}
