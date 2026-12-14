// PR-292 (R1156 follow-up): the per-send bound print runs in worker threads, so N lanes' checks no longer queue on
// LethAL's one JS thread. Spec: docs/superpowers/specs/2026-11-21-pr292-bound-print-worker.md, section 3.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ownTimeout } from "@lethal/engine/own-timeout";
import {
  printAlTree,
  printPoolCounts,
  printTestDir,
  printWalkedSync,
  printsOnThisThread,
} from "../src/baseline-snapshot";
import { ProjectSymlinkRefusedError } from "../src/walk";

const roots: string[] = [];
afterAll(async () => {
  for (const r of roots) await rm(r, { recursive: true, force: true });
});
const tree = async (files: Record<string, string>): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "pr292-"));
  roots.push(dir);
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(join(dir, rel, ".."), { recursive: true });
    await writeFile(join(dir, rel), text);
  }
  return dir;
};

describe("PR-292: the bound print in a worker", () => {
  // PR-380: this test counted a 1 ms interval's ticks during a 48 MB print and fell short on a loaded CI runner (master
  // 8847f29c8). It now counts where the print RAN, with no clock: the worker has its own module copy, so a print done
  // there leaves this thread's count unchanged, and a print on this thread (the synchronous one) moves it.
  test("1: the JS thread stays free: both prints run in the worker, none on this thread (a call count, not a clock)", async () => {
    const dir = await tree({
      "Logic.Codeunit.al": "codeunit 50100 Logic { }",
      "sub/More.Codeunit.al": "codeunit 50101 More { }",
    });
    const before = printsOnThisThread();
    const tree1 = await printAlTree(dir);
    const tests1 = await printTestDir(dir);
    expect(printsOnThisThread()).toBe(before);
    // Control: the count does count on this thread, and the worker's answers are the real prints.
    expect(tree1).toBe(printWalkedSync(dir, "refuse", true));
    expect(tests1).toBe(printWalkedSync(dir, "refuse", false));
    expect(printsOnThisThread()).toBe(before + 2);
  });

  test("2: the worker's prints equal the inline computation, the root control file left out of the tree print only", async () => {
    const dir = await tree({
      "Logic.Codeunit.al": "codeunit 50100 Logic { }",
      "sub/More.Codeunit.al": "codeunit 50101 More { }",
      "MutationSelector.Codeunit.al": "codeunit 50199 Sel { }",
      "notes.txt": "not al",
    });
    expect(await printAlTree(dir)).toBe(printWalkedSync(dir, "refuse", true));
    expect(await printTestDir(dir)).toBe(printWalkedSync(dir, "refuse", false));
    expect(await printAlTree(dir)).not.toBe(await printTestDir(dir));
    const before = await printAlTree(dir);
    await writeFile(join(dir, "sub/More.Codeunit.al"), "codeunit 50101 Mora { }");
    expect(await printAlTree(dir)).not.toBe(before);
  });

  test("3: a link refusal crosses the thread as a real ProjectSymlinkRefusedError naming the link", async () => {
    const dir = await tree({ "Logic.Codeunit.al": "codeunit 50100 Logic { }" });
    const elsewhere = await tree({ "H.Codeunit.al": "codeunit 50150 H { }" });
    await symlink(elsewhere, join(dir, "helpers"), "junction");
    const err = await printAlTree(dir).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ProjectSymlinkRefusedError);
    expect((err as ProjectSymlinkRefusedError).linkPath).toContain("helpers");
  });

  test("4: a missing directory rejects (no hang), naming the directory", async () => {
    const gone = join(tmpdir(), `pr292-missing-${process.pid}`);
    await expect(printAlTree(gone)).rejects.toThrow(/pr292-missing/);
  });

  test("5: concurrent prints each get their own tree's answer (none swapped)", async () => {
    // The FIRST request gets a large tree, so it finishes last: answers matched by arrival order would swap.
    const big = "codeunit 50300 Big { }\n".repeat(50_000);
    const bigFiles: Record<string, string> = {};
    for (let i = 0; i < 20; i++) bigFiles[`B${i}.Codeunit.al`] = big;
    const dirs = [
      await tree(bigFiles),
      ...(await Promise.all(
        [1, 2, 3, 4, 5].map((i) =>
          tree({ [`C${i}.Codeunit.al`]: `codeunit ${50200 + i} C${i} { }` }),
        ),
      )),
    ];
    const got = await Promise.all(dirs.map((d) => printAlTree(d)));
    expect(got).toEqual(dirs.map((d) => printWalkedSync(d, "refuse", true)));
    expect(new Set(got).size).toBe(6);
  });

  test(
    "6: a process that prints once exits by itself (the pool never holds it open)",
    async () => {
      const dir = await tree({ "Logic.Codeunit.al": "codeunit 50100 Logic { }" });
      const script = join(dir, "..", `pr292-exit-${process.pid}.ts`);
      await writeFile(
        script,
        `import { printAlTree } from ${JSON.stringify(join(import.meta.dir, "../src/baseline-snapshot"))};\n` +
          `console.log(await printAlTree(${JSON.stringify(dir)}));\n`,
      );
      roots.push(script);
      const t0 = performance.now();
      const p = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "pipe" });
      const timer = setTimeout(() => p.kill(), 10_000);
      const code = await p.exited;
      clearTimeout(timer);
      expect(code).toBe(0);
      expect(performance.now() - t0).toBeLessThan(10_000);
      expect((await new Response(p.stdout).text()).trim()).toBe(
        printWalkedSync(dir, "refuse", true),
      );
    },
    ownTimeout(20_000),
  );

  test(
    "PR-807: the pool counts the workers' own ms, and each print that waited for a worker to start",
    async () => {
      const dir = await tree({ "Logic.Codeunit.al": "codeunit 50100 Logic { }" });
      await printAlTree(dir);
      const a = printPoolCounts();
      // Control: this worker has answered before, so the print waits for no start, and its time is still counted.
      await printAlTree(dir);
      const b = printPoolCounts();
      expect(b.coldPrints).toBe(a.coldPrints);
      expect(b.workerMs).toBeGreaterThan(a.workerMs);
      await Bun.sleep(3_000); // past IDLE_MS (2 s): every worker has ended
      await printAlTree(dir);
      expect(printPoolCounts().coldPrints).toBe(b.coldPrints + 1);
      // A print that fails ran in a worker too.
      const c = printPoolCounts().workerMs;
      await expect(printAlTree(join(dir, "missing"))).rejects.toThrow(/missing/);
      expect(printPoolCounts().workerMs).toBeGreaterThan(c);
    },
    ownTimeout(20_000),
  );
});
