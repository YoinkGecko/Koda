import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  moveNmimsFileToTrash,
  parseNmimsFilePathInput,
  readNmimsFileForTransfer,
  replaceTextInNmimsFile,
  resolveNmimsFile,
  searchNmimsFiles,
} from "./nmims-files.js";

async function createRoot(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "koda-nmims-test-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test("search reports names and metadata without following symlinks", async (t) => {
  const root = await createRoot(t);
  await fs.mkdir(path.join(root, "notes"));
  await fs.writeFile(path.join(root, "notes", "course.txt"), "not returned");
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "koda-outside-"));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  await fs.writeFile(path.join(outside, "private.txt"), "secret");
  await fs.symlink(outside, path.join(root, "linked"));

  const result = await searchNmimsFiles("course", root);
  assert.deepEqual(result.results, [
    { path: "notes/course.txt", type: "file", size: 12 },
  ]);
  assert.deepEqual((await searchNmimsFiles("credentials", root)).results, []);
  await assert.rejects(resolveNmimsFile("../private.txt", root), /not allowed/);
  await assert.rejects(resolveNmimsFile("linked/private.txt", root), /Symbolic links/);
});

test("search finds nested files across separators and a minor spelling error", async (t) => {
  const root = await createRoot(t);
  const nested = path.join(root, "semester", "subject", "week-4", "lectures");
  await fs.mkdir(nested, { recursive: true });
  await fs.writeFile(path.join(nested, "coursera_ppt.pptx"), "presentation");

  const result = await searchNmimsFiles("give me courcera ppt", root);

  assert.deepEqual(result.results, [
    {
      path: "semester/subject/week-4/lectures/coursera_ppt.pptx",
      type: "file",
      size: 12,
    },
  ]);
});

test("a root-only NMIMS path is searched by basename through nested folders", async (t) => {
  const root = await createRoot(t);
  const relativePath = "kartikeya doc/4th Year/sem7/IMG_0731.jpg";
  const absolutePath = path.join(root, relativePath);
  await fs.mkdir(path.dirname(absolutePath), { recursive: true });
  await fs.writeFile(absolutePath, "image");

  const pathInput = parseNmimsFilePathInput("/NMIMS/IMG_0731");
  assert.deepEqual(pathInput, { query: "IMG_0731" });

  const result = await searchNmimsFiles(pathInput.query, root);
  assert.deepEqual(result.results, [
    { path: relativePath, type: "file", size: 5 },
  ]);
});

test("a full NMIMS-relative path is preserved while external paths become search hints", () => {
  assert.deepEqual(
    parseNmimsFilePathInput("NMIMS/kartikeya doc/4th Year/sem7/IMG_0731.jpg"),
    { path: "kartikeya doc/4th Year/sem7/IMG_0731.jpg" }
  );
  assert.deepEqual(
    parseNmimsFilePathInput(
      "Desktop/NMIMS/kartikeya doc/4th Year/sem7/IMG_0731.jpg"
    ),
    { path: "kartikeya doc/4th Year/sem7/IMG_0731.jpg" }
  );
  assert.deepEqual(parseNmimsFilePathInput("/Desktop/NMIMS/IMG_0731"), {
    query: "IMG_0731",
  });
  assert.deepEqual(
    parseNmimsFilePathInput("/Users/person/Desktop/NMIMS/IMG_0731.jpg"),
    { query: "IMG_0731.jpg" }
  );
});

test("edit performs one exact replacement and keeps a private backup", async (t) => {
  const root = await createRoot(t);
  const file = path.join(root, "notes.txt");
  await fs.writeFile(file, "old value");

  const result = await replaceTextInNmimsFile("notes.txt", "old", "new", root);

  assert.equal(await fs.readFile(file, "utf8"), "new value");
  assert.equal(
    await fs.readFile(path.join(root, result.backupPath), "utf8"),
    "old value"
  );
  await fs.writeFile(file, "duplicate duplicate");
  await assert.rejects(
    replaceTextInNmimsFile("notes.txt", "duplicate", "changed", root),
    /occur once; found 2/
  );
  assert.equal(await fs.readFile(file, "utf8"), "duplicate duplicate");
});

test("transfer blocks sensitive filenames and Trash move only moves a file", async (t) => {
  const root = await createRoot(t);
  const trash = await fs.mkdtemp(path.join(os.tmpdir(), "koda-trash-test-"));
  t.after(() => fs.rm(trash, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, "course.pdf"), "demo");
  await fs.writeFile(path.join(root, "credentials.txt"), "secret");

  const file = await readNmimsFileForTransfer("course.pdf", root);
  assert.equal(file.bytes.toString(), "demo");
  await assert.rejects(
    readNmimsFileForTransfer("credentials.txt", root),
    /looks sensitive/
  );

  const moved = await moveNmimsFileToTrash("course.pdf", trash, root);
  assert.equal(moved.path, "course.pdf");
  assert.equal((await fs.readdir(trash)).length, 1);
  await assert.rejects(fs.stat(path.join(root, "course.pdf")), { code: "ENOENT" });
});
