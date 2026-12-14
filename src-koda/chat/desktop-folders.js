import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export function isDesktopFolderListingRequest(message) {
  const normalized = message.toLowerCase();
  if (/\b(?:don't|do not|never|cancel|not)\b/.test(normalized)) return false;

  return (
    /\b(?:what|which|list|show|tell me)\b/.test(normalized) &&
    /\b(?:folders?|directories)\b/.test(normalized) &&
    /\bdesktop\b/.test(normalized)
  );
}

export async function listDesktopFolders(home = os.homedir()) {
  const homeDirectory = await fs.realpath(home);
  const desktopPath = path.join(homeDirectory, "Desktop");
  const desktopStats = await fs.lstat(desktopPath);
  if (!desktopStats.isDirectory() || desktopStats.isSymbolicLink()) {
    throw new Error("Desktop must be a regular directory");
  }

  const desktopDirectory = await fs.realpath(desktopPath);
  const relativePath = path.relative(homeDirectory, desktopDirectory);
  if (
    !relativePath ||
    relativePath.startsWith("..") ||
    path.isAbsolute(relativePath)
  ) {
    throw new Error("Desktop resolves outside the home directory");
  }

  const entries = await fs.readdir(desktopDirectory, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right));
}
