// R1446: every lane but the first runs on a copy of the proved tree, and the copy keeps whole milliseconds of a file's time only.
// Each lane compares its copy with the copy's own sizes and times, taken when its hashes equalled the proof's. Hashes are counted, no clock.
// `proveBatchEnd()` is the trigger: one check per lane.
import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { cp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AlRunnerV3UnprovenBatchError } from "../src/al-runner-v3-backend";
import { listOtherFiles, otherFilesDrift, otherFilesHashed } from "../src/baseline-snapshot";
import { cleanRigs, lanesRig } from "./helpers/v3-lanes-rig";

afterEach(cleanRigs);

const FILES = { "Translations/a.xlf": "aaaa", "Translations/b.xlf": "bbbb", "logo.png": "pppp" };
const lane1 = (scratch: string, rel: string) => join(scratch, "active.1", rel);
const refused = async (p: Promise<unknown>): Promise<string> => {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(AlRunnerV3UnprovenBatchError);
  return String(err);
};
/** A whole second: every file system keeps it exactly, and so does a lane's copy. */
const WHOLE = new Date(1_700_000_000_000);
/** A file's change time must be seen to move when its modification time is put back. Not every file system can show that. */
const CTIME_SHOWS = ((): boolean => {
  const dir = mkdtempSync(join(tmpdir(), "lethal-r1446-"));
  try {
    const f = join(dir, "f");
    writeFileSync(f, "1");
    utimesSync(f, WHOLE, WHOLE);
    const was = statSync(f);
    Bun.sleepSync(30);
    writeFileSync(f, "2");
    utimesSync(f, WHOLE, WHOLE);
    const now = statSync(f);
    return now.mtimeMs === was.mtimeMs && now.ctimeMs !== was.ctimeMs;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();

describe("R1446: a lane's copy is compared with its own file times", () => {
  test("nothing changed: no check after the deploy hashes one of these files again, on any lane", async () => {
    const r = await lanesRig({ lanes: 3, batchFiles: FILES });
    const before = otherFilesHashed();
    await r.b.proveBatchEnd();
    await r.b.proveBatchEnd();
    expect(otherFilesHashed() - before).toBe(0);
  });

  test("other bytes of the same size in lane 1's copy stop the batch by name", async () => {
    const r = await lanesRig({ lanes: 2, batchFiles: FILES });
    await r.b.proveBatchEnd();
    await writeFile(lane1(r.scratch, "Translations/a.xlf"), "zzzz");
    const text = await refused(r.b.proveBatchEnd());
    expect(text).toContain("active.1");
    expect(text).toContain("Translations/a.xlf");
  });

  // Left out on Windows only, and only where the probe above cannot see the change time move.
  test.skipIf(process.platform === "win32" && !CTIME_SHOWS)(
    "the same with the old modification time put back: the change time gives it away",
    async () => {
      const r = await lanesRig({
        lanes: 2,
        batchFiles: FILES,
        beforeProof: (active) => utimes(join(active, "Translations/a.xlf"), WHOLE, WHOLE),
      });
      const f = lane1(r.scratch, "Translations/a.xlf");
      expect(statSync(f).mtimeMs).toBe(WHOLE.getTime());
      await Bun.sleep(30);
      await writeFile(f, "zzzz");
      await utimes(f, WHOLE, WHOLE);
      expect(statSync(f).mtimeMs).toBe(WHOLE.getTime());
      expect(await refused(r.b.proveBatchEnd())).toContain("Translations/a.xlf");
    },
  );

  test("two folders that changed names are seen by the inode, with equal sizes and times", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lethal-r1446-"));
    try {
      for (const [d, text] of [
        ["A", "aaaa"],
        ["B", "bbbb"],
      ] as const) {
        mkdirSync(join(dir, d));
        writeFileSync(join(dir, d, "x.xlf"), text);
        utimesSync(join(dir, d, "x.xlf"), WHOLE, WHOLE);
      }
      // One change time for all: the files of a copy can be written within one tick of the clock.
      const list = async (withSha: boolean) =>
        new Map(
          [...(await listOtherFiles(dir, () => false, withSha))].map(([k, f]) => [
            k,
            { ...f, ctimeMs: 0 },
          ]),
        );
      const was = await list(true);
      expect(await otherFilesDrift(dir, list(false), was, true)).toBeUndefined();
      renameSync(join(dir, "A"), join(dir, "C"));
      renameSync(join(dir, "B"), join(dir, "A"));
      renameSync(join(dir, "C"), join(dir, "B"));
      expect(await otherFilesDrift(dir, list(false), was, true)).toBe("A/x.xlf");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a copy is first compared by its bytes: a time equal to the proof's hides nothing", async () => {
    const text = await refused(
      lanesRig({
        lanes: 2,
        batchFiles: FILES,
        beforeProof: (active) => utimes(join(active, "Translations/a.xlf"), WHOLE, WHOLE),
        afterLaneCopy: async (dir) => {
          const f = join(dir, "Translations/a.xlf");
          expect(statSync(f).mtimeMs).toBe(WHOLE.getTime());
          await writeFile(f, "zzzz");
          await utimes(f, WHOLE, WHOLE);
        },
      }),
    );
    expect(text).toContain("is not the tree alc proved");
    expect(text).toContain("Translations/a.xlf");
  });

  for (const [what, change] of [
    ["an added file", (dir: string) => writeFile(join(dir, "new.txt"), "n")],
    ["a removed file", (dir: string) => rm(join(dir, "logo.png"))],
    [
      "a link",
      (dir: string) => symlink(join(dir, "Translations"), join(dir, "linked"), "junction"),
    ],
  ] as const)
    test(`${what} in the copy refuses the deploy, with the class every unproven batch has`, async () => {
      const made = lanesRig({ lanes: 2, batchFiles: FILES, afterLaneCopy: change });
      expect(await refused(made)).toContain("is not the tree alc proved");
    });

  test("a time that moved without a change passes, and is hashed at every check: the new time is not remembered", async () => {
    const r = await lanesRig({ lanes: 2, batchFiles: FILES });
    const later = new Date(1_800_000_000_000);
    await utimes(lane1(r.scratch, "Translations/b.xlf"), later, later);
    for (const _ of [1, 2]) {
      const before = otherFilesHashed();
      await r.b.proveBatchEnd();
      expect(otherFilesHashed() - before).toBe(1);
    }
  });

  test("after a second deploy that failed, the first deploy's reference is not used", async () => {
    let round = 1;
    const r = await lanesRig({
      lanes: 2,
      batchFiles: FILES,
      // The second batch's copy gets the FIRST batch's bytes back.
      afterLaneCopy: async (dir) => {
        if (round === 2) await writeFile(join(dir, "Translations/a.xlf"), "aaaa");
      },
    });
    round = 2;
    const second = join(r.root, "batch2");
    await cp(r.batch, second, { recursive: true });
    await writeFile(join(second, "Translations/a.xlf"), "AAAA");
    expect(await refused(r.b.deploy(second))).toContain("is not the tree alc proved");
    expect(await refused(r.b.proveBatchEnd())).toContain("active.1");
  });
});
