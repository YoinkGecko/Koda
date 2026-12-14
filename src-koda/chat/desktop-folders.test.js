import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  isDesktopFolderListingRequest,
  listDesktopFolders,
} from "./desktop-folders.js";

test("recognizes Desktop folder-listing requests but not negated requests", () => {
  assert.equal(
    isDesktopFolderListingRequest("Tell me what folders are on Desktop"),
    true
  );
  assert.equal(
    isDesktopFolderListingRequest("Do not list folders on Desktop"),
    false
  );
  assert.equal(isDesktopFolderListingRequest("Read a file on Desktop"), false);
});

test("lists immediate real directories only", async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "koda-desktop-test-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));

  const desktop = path.join(home, "Desktop");
  await fs.mkdir(path.join(desktop, "Alpha"), { recursive: true });
  await fs.mkdir(path.join(desktop, "nested", "Hidden"), { recursive: true });
  await fs.writeFile(path.join(desktop, "notes.txt"), "not read");
  await fs.symlink(path.join(desktop, "nested"), path.join(desktop, "shortcut"));

  assert.deepEqual(await listDesktopFolders(home), ["Alpha", "nested"]);
});

test("refuses a Desktop symlink", async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "koda-home-test-"));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "koda-outside-test-"));
  t.after(async () => {
    await fs.rm(home, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });
  await fs.symlink(outside, path.join(home, "Desktop"));

  await assert.rejects(listDesktopFolders(home), /regular directory/);
});
