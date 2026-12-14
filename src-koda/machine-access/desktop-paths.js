import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export async function getDesktopRoot(rootOverride) {
  const root = rootOverride || path.join(os.homedir(), "Desktop");
  const stats = await fs.lstat(root);
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new Error("Desktop must be a regular directory, not a symlink");
  }
  return fs.realpath(root);
}

export function normalizeDesktopRelativePath(value, { allowRoot = false } = {}) {
  if (
    typeof value !== "string" ||
    value.length > 1024 ||
    value.includes("\0") ||
    /[\u0001-\u001f\u007f]/.test(value) ||
    value.includes("\\") ||
    path.isAbsolute(value) ||
    /^[A-Za-z]:/.test(value)
  ) {
    throw new Error("Use a relative path inside Desktop");
  }

  const clean = value.trim().replace(/\/+$/, "");
  if (!clean && allowRoot) return "";
  const parts = clean.split("/");
  if (
    !clean ||
    parts.some((part) => !part || part === "." || part === "..")
  ) {
    throw new Error("That path is not allowed inside Desktop");
  }
  return parts.join("/");
}

export async function resolveDesktopPath(
  relativePath,
  rootOverride,
  { allowRoot = false } = {}
) {
  const normalized = normalizeDesktopRelativePath(relativePath, { allowRoot });
  const root = await getDesktopRoot(rootOverride);
  if (!normalized) {
    return { absolutePath: root, relativePath: "", root, stats: await fs.lstat(root) };
  }

  let current = root;
  let stats;
  const parts = normalized.split("/");
  for (let index = 0; index < parts.length; index++) {
    current = path.join(current, parts[index]);
    stats = await fs.lstat(current);
    if (stats.isSymbolicLink()) {
      throw new Error("Symbolic links are not allowed in Desktop paths");
    }
    if (index < parts.length - 1 && !stats.isDirectory()) {
      throw new Error("A parent path is not a directory");
    }
  }

  const relative = path.relative(root, current);
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error("The requested path is outside Desktop");
  }
  return {
    absolutePath: current,
    relativePath: normalized,
    root,
    stats,
  };
}

export async function resolveNewDesktopPath(relativePath, rootOverride) {
  const normalized = normalizeDesktopRelativePath(relativePath);
  const root = await getDesktopRoot(rootOverride);
  const parts = normalized.split("/");
  const name = parts.pop();
  const parentRelative = parts.join("/");
  const parent = parentRelative
    ? await resolveDesktopPath(parentRelative, root)
    : { absolutePath: root, stats: await fs.lstat(root) };
  if (!parent.stats.isDirectory()) {
    throw new Error("The destination parent must be a directory");
  }

  const absolutePath = path.join(parent.absolutePath, name);
  try {
    await fs.lstat(absolutePath);
    throw new Error("The destination already exists");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  return { absolutePath, relativePath: normalized, root, parentPath: parent.absolutePath };
}
