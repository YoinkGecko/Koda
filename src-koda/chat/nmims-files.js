import fs from "node:fs/promises";
import { constants } from "node:fs";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";

const TEXT_EXTENSIONS = new Set([".txt", ".md", ".csv", ".log"]);
const TRANSFER_EXTENSIONS = new Set([
  ".csv",
  ".doc",
  ".docx",
  ".gif",
  ".jpeg",
  ".jpg",
  ".md",
  ".pdf",
  ".png",
  ".ppt",
  ".pptx",
  ".txt",
  ".webp",
  ".xls",
  ".xlsx",
]);
const SENSITIVE_PATH = /(^|[\\/])\.env(?:\.|$)|credential|password|secret|token|id_rsa|id_ed25519|private[-_]?key/i;
const MAX_SEARCH_ENTRIES = 5000;
const MAX_SEARCH_RESULTS = 50;
const MAX_EDIT_BYTES = 1024 * 1024;
const MAX_READ_BYTES = 3000;
const MAX_TRANSFER_BYTES = 10 * 1024 * 1024;
const SEARCH_STOP_WORDS = new Set([
  "a",
  "an",
  "desktop",
  "document",
  "documents",
  "file",
  "files",
  "find",
  "folder",
  "folders",
  "for",
  "from",
  "get",
  "give",
  "me",
  "my",
  "named",
  "nmims",
  "of",
  "please",
  "search",
  "send",
  "the",
]);

async function assertRealDirectory(directory, label) {
  const stats = await fs.lstat(directory);
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new Error(`${label} must be a regular directory`);
  }
}

export async function resolveNmimsRoot(rootOverride) {
  if (rootOverride) {
    await assertRealDirectory(rootOverride, "NMIMS root");
    return fs.realpath(rootOverride);
  }

  const home = await fs.realpath(os.homedir());
  const desktop = path.join(home, "Desktop");
  const root = path.join(desktop, "NMIMS");
  await assertRealDirectory(desktop, "Desktop");
  await assertRealDirectory(root, "NMIMS");
  return fs.realpath(root);
}

export function normalizeNmimsRelativePath(relativePath) {
  if (
    typeof relativePath !== "string" ||
    !relativePath.trim() ||
    relativePath.length > 1024 ||
    relativePath.includes("\0") ||
    /[\u0001-\u001f\u007f]/.test(relativePath) ||
    relativePath.includes("\\") ||
    path.isAbsolute(relativePath) ||
    /^[A-Za-z]:/.test(relativePath)
  ) {
    throw new Error("Provide a relative file path inside NMIMS");
  }

  const parts = relativePath.split("/");
  if (
    parts.some(
      (part) =>
        !part || part === "." || part === ".." || part.startsWith(".koda-")
    )
  ) {
    throw new Error("That path is not allowed inside NMIMS");
  }
  return parts.join("/");
}

export function parseNmimsFilePathInput(value) {
  if (typeof value !== "string" || !value.trim()) return {};

  const rawPath = value.trim();
  const basename = rawPath.split(/[\\/]/).filter(Boolean).at(-1) || "";
  const nmimsRelativePath = rawPath
    .replace(/^\/?(?:Desktop[\\/]+)?NMIMS[\\/]+/i, "")
    .replace(/\\/g, "/");

  if (!nmimsRelativePath.includes("/") || path.isAbsolute(nmimsRelativePath)) {
    return { query: basename };
  }

  try {
    return { path: normalizeNmimsRelativePath(nmimsRelativePath) };
  } catch {
    return { query: basename };
  }
}

export async function resolveNmimsFile(relativePath, rootOverride) {
  const normalizedPath = normalizeNmimsRelativePath(relativePath);
  const parts = normalizedPath.split("/");
  const root = await resolveNmimsRoot(rootOverride);
  let current = root;
  let stats;

  for (let index = 0; index < parts.length; index++) {
    current = path.join(current, parts[index]);
    stats = await fs.lstat(current);
    if (stats.isSymbolicLink()) {
      throw new Error("Symbolic links are not allowed");
    }
    if (index < parts.length - 1 && !stats.isDirectory()) {
      throw new Error("The requested path contains a non-directory");
    }
  }

  if (!stats.isFile()) {
    throw new Error("Only files can be read, edited, sent, or moved to Trash");
  }

  const relative = path.relative(root, current);
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error("The requested path is outside NMIMS");
  }

  return {
    absolutePath: current,
    relativePath: relative.split(path.sep).join("/"),
    root,
    stats,
  };
}

function assertNonSensitiveFile(file) {
  if (SENSITIVE_PATH.test(file.relativePath)) {
    throw new Error("This file name looks sensitive and cannot be shared or edited");
  }
}

function tokenize(value) {
  return (
    String(value)
      .normalize("NFKC")
      .toLocaleLowerCase()
      .match(/[\p{L}\p{N}]+/gu) || []
  );
}

function editDistance(left, right) {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let leftIndex = 1; leftIndex <= left.length; leftIndex++) {
    const current = [leftIndex];
    for (let rightIndex = 1; rightIndex <= right.length; rightIndex++) {
      current[rightIndex] = Math.min(
        current[rightIndex - 1] + 1,
        previous[rightIndex] + 1,
        previous[rightIndex - 1] +
          (left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1)
      );
    }
    previous = current;
  }
  return previous[right.length];
}

function searchScore(query, candidatePath) {
  const queryTokens = tokenize(query).filter(
    (token) => !SEARCH_STOP_WORDS.has(token)
  );
  if (!queryTokens.length) return 0;
  const candidateTokens = tokenize(candidatePath);
  let score = 0;

  for (const queryToken of queryTokens) {
    let best = 0;
    for (const candidateToken of candidateTokens) {
      if (queryToken === candidateToken) {
        best = 1;
        break;
      }
      if (queryToken.length >= 3 && candidateToken.startsWith(queryToken)) {
        best = Math.max(best, 0.92);
        continue;
      }

      const maxLength = Math.max(queryToken.length, candidateToken.length);
      if (
        maxLength < 5 ||
        Math.abs(queryToken.length - candidateToken.length) > 2
      ) {
        continue;
      }
      const similarity =
        1 - editDistance(queryToken, candidateToken) / maxLength;
      if (similarity >= 0.8) best = Math.max(best, similarity);
    }
    if (!best) return 0;
    score += best;
  }

  return score / queryTokens.length;
}

export async function searchNmimsFiles(query = "", rootOverride) {
  const root = await resolveNmimsRoot(rootOverride);
  const searchQuery = String(query).trim();
  if (searchQuery.length > 200) {
    throw new Error("Search terms must be 200 characters or fewer");
  }
  const normalizedQuery = searchQuery.toLocaleLowerCase();
  const queue = [{ directory: root, relative: "", depth: 0 }];
  const candidates = [];
  let scanned = 0;
  let truncated = false;

  while (queue.length) {
    const current = queue.shift();
    const entries = await fs.readdir(current.directory, { withFileTypes: true });

    for (const entry of entries) {
      if (++scanned > MAX_SEARCH_ENTRIES) {
        truncated = true;
        queue.length = 0;
        break;
      }

      if (entry.name.startsWith(".koda-") || entry.isSymbolicLink()) continue;
      if (/[\u0001-\u001f\u007f]/.test(entry.name)) continue;
      const relativePath = current.relative
        ? `${current.relative}/${entry.name}`
        : entry.name;
      if (SENSITIVE_PATH.test(relativePath)) continue;
      const score = normalizedQuery ? searchScore(searchQuery, relativePath) : 1;

      if (entry.isDirectory()) {
        if (score) {
          candidates.push({ path: relativePath, type: "folder", score });
        }
        if (current.depth < 16) {
          queue.push({
            directory: path.join(current.directory, entry.name),
            relative: relativePath,
            depth: current.depth + 1,
          });
        } else {
          truncated = true;
        }
      } else if (entry.isFile() && score) {
        const stats = await fs.lstat(path.join(current.directory, entry.name));
        candidates.push({
          path: relativePath,
          type: "file",
          size: stats.size,
          score,
        });
      }
    }
  }

  candidates.sort(
    (left, right) =>
      right.score - left.score || left.path.localeCompare(right.path)
  );
  if (candidates.length > MAX_SEARCH_RESULTS) truncated = true;
  const results = candidates
    .slice(0, MAX_SEARCH_RESULTS)
    .map(({ score, ...result }) => result);
  return { results, truncated };
}

export async function readNmimsTextFile(relativePath, rootOverride) {
  const file = await resolveNmimsFile(relativePath, rootOverride);
  assertNonSensitiveFile(file);
  if (!TEXT_EXTENSIONS.has(path.extname(file.relativePath).toLowerCase())) {
    throw new Error("Only .txt, .md, .csv, and .log files can be read as text");
  }
  if (file.stats.size > MAX_READ_BYTES) {
    throw new Error("File is too large to return inline; request an attachment instead");
  }

  const bytes = await fs.readFile(file.absolutePath);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  return { ...file, text };
}

export async function readNmimsFileForTransfer(relativePath, rootOverride) {
  const file = await resolveNmimsFile(relativePath, rootOverride);
  assertNonSensitiveFile(file);
  if (!TRANSFER_EXTENSIONS.has(path.extname(file.relativePath).toLowerCase())) {
    throw new Error("This file type is not allowed for transfer");
  }
  if (file.stats.size > MAX_TRANSFER_BYTES) {
    throw new Error("Files larger than 10 MB cannot be sent");
  }

  const bytes = await fs.readFile(file.absolutePath);
  return { ...file, bytes };
}

export async function replaceTextInNmimsFile(
  relativePath,
  oldText,
  newText,
  rootOverride
) {
  if (
    typeof oldText !== "string" ||
    !oldText ||
    typeof newText !== "string" ||
    oldText.length > 4000 ||
    newText.length > 4000
  ) {
    throw new Error("Provide exact old and new text (up to 4,000 characters each)");
  }

  const file = await resolveNmimsFile(relativePath, rootOverride);
  assertNonSensitiveFile(file);
  if (!TEXT_EXTENSIONS.has(path.extname(file.relativePath).toLowerCase())) {
    throw new Error("Only .txt, .md, .csv, and .log files can be edited");
  }
  if (file.stats.size > MAX_EDIT_BYTES) {
    throw new Error("Files larger than 1 MB cannot be edited");
  }

  const originalBytes = await fs.readFile(file.absolutePath);
  const originalText = new TextDecoder("utf-8", { fatal: true }).decode(
    originalBytes
  );
  const occurrences = originalText.split(oldText).length - 1;
  if (occurrences !== 1) {
    throw new Error(`The exact text must occur once; found ${occurrences}`);
  }

  const backupDirectory = path.join(file.root, ".koda-backups");
  try {
    await fs.mkdir(backupDirectory, { mode: 0o700 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  await assertRealDirectory(backupDirectory, "Backup directory");

  const backupName = `${crypto.randomUUID()}-${path.basename(file.relativePath)}`;
  const backupPath = path.join(backupDirectory, backupName);
  await fs.copyFile(file.absolutePath, backupPath, constants.COPYFILE_EXCL);
  await fs.chmod(backupPath, 0o600);

  const temporaryPath = path.join(
    path.dirname(file.absolutePath),
    `.koda-${crypto.randomUUID()}.tmp`
  );
  const updatedText = originalText.replace(oldText, newText);

  try {
    await fs.writeFile(temporaryPath, updatedText, {
      encoding: "utf8",
      flag: "wx",
      mode: file.stats.mode & 0o777,
    });
    const current = await resolveNmimsFile(file.relativePath, file.root);
    if (
      current.stats.dev !== file.stats.dev ||
      current.stats.ino !== file.stats.ino ||
      !(await fs.readFile(current.absolutePath)).equals(originalBytes)
    ) {
      throw new Error("File changed before the approved edit could be applied");
    }
    await fs.rename(temporaryPath, file.absolutePath);
  } catch (error) {
    await fs.rm(temporaryPath, { force: true });
    throw error;
  }

  return {
    backupPath: path.relative(file.root, backupPath).split(path.sep).join("/"),
  };
}

export async function moveNmimsFileToTrash(
  relativePath,
  trashDirectory = path.join(os.homedir(), ".Trash"),
  rootOverride
) {
  const file = await resolveNmimsFile(relativePath, rootOverride);
  await assertRealDirectory(trashDirectory, "Trash");

  const destination = path.join(
    trashDirectory,
    `${path.basename(file.absolutePath)}-${crypto.randomUUID()}`
  );
  await fs.rename(file.absolutePath, destination);
  return { path: file.relativePath };
}
