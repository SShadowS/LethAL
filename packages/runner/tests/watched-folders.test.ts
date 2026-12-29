import { afterAll, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WatchedFolders, leftOutOf, stampOf } from "../src/watched-folders";
import { removeScratchDir } from "./helpers/scratch";

// R1526: what a run holds of the assembly probing folders. The session's use of it: r1523-edited-resource.test.ts.
const roots: string[] = [];
afterAll(() => {
  for (const r of roots) removeScratchDir(r);
});
async function folder(files: Record<string, string> = { "Calc.dll": "one" }) {
  const dir = await mkdtemp(join(tmpdir(), "lethal-r1526-"));
  roots.push(dir);
  for (const [name, text] of Object.entries(files)) await writeFile(join(dir, name), text);
  return { dir, at: (name: string) => join(dir, name) };
}

test("a changed, a new and a gone file are named; the reference stays", async () => {
  const { dir, at } = await folder({ "A.dll": "1", "B.dll": "1" });
  const w = new WatchedFolders([dir]);
  const first = await w.reference();
  expect(await w.changed(false)).toEqual([]);
  await writeFile(at("A.dll"), "two");
  await rm(at("B.dll"));
  await writeFile(at("C.so"), "3");
  for (const content of [false, true])
    expect([...(await w.changed(content))].sort()).toEqual([
      `${at("A.dll")} (changed)`,
      `${at("B.dll")} (gone)`,
      `${at("C.so")} (new)`,
    ]);
  expect(w.known).toBe(first);
  expect(await w.reference()).toBe(first);
  expect(await w.hashNow()).not.toBe(first);
});

test("the same content under a new stamp is no change, and is not read again", async () => {
  const { dir, at } = await folder();
  const w = new WatchedFolders([dir]);
  await w.reference();
  await rm(at("Calc.dll"));
  await writeFile(at("Calc.dll"), "one");
  expect(await w.changed(false)).toEqual([]);
  expect(await w.changed(true)).toEqual([]);
});

// A rewrite in the same moment as the read moves no time on Windows; `stamp` keeps still as it does there.
test("a stamp that did not move hides a change until the content is read; one that says nothing never hides it", async () => {
  for (const [stamp, hidden] of [
    ["still", true],
    [undefined, false],
  ] as const) {
    const { dir, at } = await folder();
    const w = new WatchedFolders([dir], leftOutOf([], []), () => stamp);
    await w.reference();
    await writeFile(at("Calc.dll"), "two");
    expect((await w.changed(false)).length).toBe(hidden ? 0 : 1);
    expect(await w.changed(true)).toHaveLength(1);
  }
});

// Red: read the content first. Then the old content is held under the new file's stamp, and the change stays hidden.
test("the stamp is taken before the content: a file replaced between the two is recorded as it is now", async () => {
  const { dir } = await folder();
  let replaced = false;
  const w = new WatchedFolders([dir], leftOutOf([], []), (path) => {
    if (!replaced) writeFileSync(path, "two, and longer");
    replaced = true;
    return stampOf(path);
  });
  const first = await w.reference();
  expect(replaced).toBe(true);
  expect(first).toBe(await new WatchedFolders([dir]).reference());
});

test("a dangling link counts by its name; a link to a folder makes the whole not known", async () => {
  const { dir, at } = await folder();
  const none = await new WatchedFolders([dir]).reference();
  await symlink(at("nothing.dll"), at("Link.dll"));
  const dangling = new WatchedFolders([dir]);
  expect(await dangling.reference()).toMatch(/^[0-9a-f]{64}$/);
  expect(dangling.known).not.toBe(none);
  expect(await dangling.changed(true)).toEqual([]);

  const other = await folder();
  await symlink(other.dir, at("linked"), "junction");
  const unknown = new WatchedFolders([dir]);
  expect(await unknown.reference()).toBeNull();
  expect(unknown.why).toContain("linked");
  await writeFile(at("Calc.dll"), "two");
  expect(await unknown.changed(true)).toEqual([]); // no reference: the caller says so once, and nothing stops
});

test("a folder that goes away, and one that is not there from the start", async () => {
  const { dir } = await folder();
  const w = new WatchedFolders([dir]);
  await w.reference();
  await rm(dir, { recursive: true });
  expect((await w.changed(false)).length).toBeGreaterThan(0);
  const absent = new WatchedFolders([dir]);
  expect(await absent.reference()).toMatch(/^[0-9a-f]{64}$/);
  expect(await absent.changed(true)).toEqual([]);
  expect(await new WatchedFolders([]).reference()).toBeUndefined();
});

test("LethAL's own files and folders are left out by their real path", async () => {
  const { dir, at } = await folder();
  await mkdir(at("scratch"));
  const w = new WatchedFolders([dir], leftOutOf([at("report.json")], [at("scratch")]));
  await w.reference();
  await writeFile(at("report.json"), "{}");
  await writeFile(join(at("scratch"), "x.dll"), "x");
  expect(await w.changed(true)).toEqual([]);
  await writeFile(at("scratch.dll"), "x"); // a name that only starts like the folder's
  expect(await w.changed(true)).toHaveLength(1);
});
