// R1369: the v3 gate makes R1360's plain copy itself for a gated build with a dotnet-sidecar/ beside it, and refuses
// anything else with a sidecar beside it, printing the exact command. Temp folders stand in for the al-runner root.
import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NonCurrentRecordRefusedError, assertRecordOnCurrent } from "../itest/baseline-guard";
import {
  type ExitSource,
  adoptPlan,
  makePlainCopy,
  planPlainCopy,
  recordedBuildOf,
  removeOnExit,
} from "../itest/v3-plain-copy";

/** A fake process: real listeners on an EventEmitter; `kill` is recorded, never sent. */
function fakeProcess(): ExitSource & { readonly bus: EventEmitter; readonly killed: string[] } {
  const bus = new EventEmitter();
  const killed: string[] = [];
  return {
    bus,
    killed,
    pid: 4242,
    once: (e, l) => bus.once(e, l),
    on: (e, l) => bus.on(e, l),
    removeListener: (e, l) => bus.removeListener(e, l),
    listenerCount: (e) => bus.listenerCount(e),
    kill: (pid, sig) => killed.push(`${pid} ${sig}`),
  };
}

describe("R1369: removeOnExit", () => {
  // Red: register only "exit".
  for (const sig of ["SIGINT", "SIGTERM"] as const)
    test(`${sig} with no other listener: the copy is removed, the listeners are gone, and ${sig} is raised again`, () => {
      const p = fakeProcess();
      let removed = 0;
      removeOnExit(() => removed++, p);
      p.bus.emit(sig);
      expect(removed).toBe(1);
      expect(p.killed).toEqual([`4242 ${sig}`]);
      expect([p.bus.listenerCount("SIGINT"), p.bus.listenerCount("SIGTERM")]).toEqual([0, 0]);
    });

  // Red: drop the `listenerCount(sig) > 1` check (it would delete the binary under a session still stopping).
  test("a signal another listener handles (R955's graceful stop): nothing removed or raised; the exit removes it", () => {
    const p = fakeProcess();
    let removed = 0;
    p.bus.on("SIGTERM", () => {});
    removeOnExit(() => removed++, p);
    p.bus.emit("SIGTERM");
    expect([removed, p.killed.length]).toEqual([0, 0]);
    p.bus.emit("exit");
    expect(removed).toBe(1);
  });

  test("a normal exit removes the copy once", () => {
    const p = fakeProcess();
    let removed = 0;
    removeOnExit(() => removed++, p);
    p.bus.emit("exit");
    p.bus.emit("exit");
    expect(removed).toBe(1);
  });

  // Review: the fake cannot show that Bun ends the process when the last listener re-raises the signal. A real
  // Bun child: it registers removeOnExit on a folder, sends itself SIGTERM, and would print ALIVE after 3 s if it
  // lived on. Red: take out the re-raise (the child then outlives the signal).
  // Not on Windows: it has no POSIX signals (CI's Windows runner ends the child with an exit code, signalCode null),
  // and the v3 gate this serves refuses to run there.
  test.skipIf(process.platform === "win32")(
    "under Bun, a re-raised SIGTERM ends the process and the folder is gone",
    async () => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), "lethal-r1369-probe-")));
      const gone = join(dir, "copy");
      mkdirSync(gone);
      const script = join(dir, "probe.ts");
      const helper = join(import.meta.dir, "../itest/v3-plain-copy.ts");
      await Bun.write(
        script,
        `import { rmSync } from "node:fs";
import { removeOnExit } from ${JSON.stringify(helper)};
removeOnExit(() => rmSync(${JSON.stringify(gone)}, { recursive: true, force: true }));
setTimeout(() => { console.log("ALIVE"); process.exit(0); }, 3000);
process.kill(process.pid, "SIGTERM");
`,
      );
      try {
        const child = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "pipe" });
        const code = await child.exited;
        const out = await new Response(child.stdout).text();
        expect(out).not.toContain("ALIVE");
        expect(child.signalCode).toBe("SIGTERM");
        expect(code).not.toBe(0);
        expect(existsSync(gone)).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});
const temp = (): string => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "lethal-r1369-")));
  made.push(d);
  return d;
};

/** A root with one build folder: `al-runner`, optionally `.gated` and `dotnet-sidecar/`. */
function build(o: { readonly gated: boolean; readonly sidecar: boolean }) {
  const root = temp();
  const folder = join(root, "edge-abc");
  mkdirSync(folder);
  const bin = join(folder, "al-runner");
  writeFileSync(bin, "BINARY BYTES");
  if (o.gated) writeFileSync(join(folder, ".gated"), "version\nsha\n");
  if (o.sidecar) mkdirSync(join(folder, "dotnet-sidecar"));
  return { root, folder, bin };
}

describe("R1369: planPlainCopy", () => {
  // Red: copy whenever a sidecar is beside the binary.
  test("no sidecar beside the binary: run it as it is", () => {
    const b = build({ gated: true, sidecar: false });
    expect(
      planPlainCopy({ bin: b.bin, pathSet: false, sidecarBeside: false, root: b.root }),
    ).toEqual({
      kind: "as-is",
      bin: b.bin,
    });
  });

  // Red: refuse a gated build under the root (the old behaviour).
  test("a gated build directly under the root, path unset: copy it, gated from its folder", () => {
    const b = build({ gated: true, sidecar: true });
    expect(
      planPlainCopy({ bin: b.bin, pathSet: false, sidecarBeside: true, root: b.root }),
    ).toEqual({
      kind: "copy",
      source: b.bin,
      gatedFrom: b.folder,
    });
  });

  // Red: drop the `!pathSet` condition.
  test("LETHAL_ALRUNNER_V3_PATH set: never replaced by a copy; refused with the exact command", () => {
    const b = build({ gated: true, sidecar: true });
    const p = planPlainCopy({ bin: b.bin, pathSet: true, sidecarBeside: true, root: b.root });
    if (p.kind !== "refuse") throw new Error(`expected a refusal, got ${p.kind}`);
    expect(p.message).toContain("LETHAL_ALRUNNER_V3_PATH names it");
    expect(p.message).toContain(`cp ${b.bin} "$d/"`);
    expect(p.message).toContain(`LETHAL_ALRUNNER_V3_GATED_FROM=${b.folder} `);
  });

  // Red: drop the root condition.
  test("a folder not directly under the root: refused by name", () => {
    const b = build({ gated: true, sidecar: true });
    const other = temp();
    const p = planPlainCopy({ bin: b.bin, pathSet: false, sidecarBeside: true, root: other });
    if (p.kind !== "refuse") throw new Error(`expected a refusal, got ${p.kind}`);
    expect(p.message).toContain(
      `its folder ${b.folder} is not a build folder directly under ${other}`,
    );
  });

  test("LETHAL_ALRUNNER_V3_PATH set and no sidecar beside it: run it as it is", () => {
    const b = build({ gated: true, sidecar: false });
    expect(
      planPlainCopy({ bin: b.bin, pathSet: true, sidecarBeside: false, root: b.root }),
    ).toEqual({ kind: "as-is", bin: b.bin });
  });

  // Red: drop the `.gated` condition.
  test("a build folder with no .gated: refused by name", () => {
    const b = build({ gated: false, sidecar: true });
    const p = planPlainCopy({ bin: b.bin, pathSet: false, sidecarBeside: true, root: b.root });
    if (p.kind !== "refuse") throw new Error(`expected a refusal, got ${p.kind}`);
    expect(p.message).toContain(`its folder ${b.folder} has no .gated`);
  });
});

describe("R1369: makePlainCopy", () => {
  test("the copy is byte-identical, alone in a folder with no dotnet-sidecar/, and remove deletes it", () => {
    const b = build({ gated: true, sidecar: true });
    const tmp = temp();
    const c = makePlainCopy(b.bin, tmp);
    expect(readFileSync(c.bin).equals(readFileSync(b.bin))).toBe(true);
    expect(readdirSync(c.dir)).toEqual(["al-runner"]);
    c.remove();
    expect(existsSync(c.dir)).toBe(false);
  });

  // Red: drop the catch's remove.
  test("a copy that fails leaves no folder behind", () => {
    const tmp = temp();
    expect(() => makePlainCopy(join(tmp, "missing", "al-runner"), tmp)).toThrow();
    expect(readdirSync(tmp)).toEqual([]);
  });
});

describe("R1369: adoptPlan", () => {
  // Review finding: without these, deleting the switch to the copy (BIN or either variable) left every test green.
  // Red: drop either env write, or return the source instead of the copy.
  test("a copy plan: the copy is the binary, both variables name it and its source folder, removal registered", () => {
    const env: Record<string, string | undefined> = {};
    const registered: (() => void)[] = [];
    const remove = () => {};
    const got = adoptPlan(
      { kind: "copy", source: "/root/edge-abc/al-runner", gatedFrom: "/root/edge-abc" },
      env,
      () => ({ bin: "/tmp/copy-1/al-runner", remove }),
      (r) => registered.push(r),
    );
    expect(got).toEqual({ bin: "/tmp/copy-1/al-runner" });
    expect(env).toEqual({
      LETHAL_ALRUNNER_V3_PATH: "/tmp/copy-1/al-runner",
      LETHAL_ALRUNNER_V3_GATED_FROM: "/root/edge-abc",
    });
    expect(registered).toEqual([remove]);
  });

  test("an as-is plan: the binary as it is, nothing copied, no variable set", () => {
    const env: Record<string, string | undefined> = {};
    const got = adoptPlan({ kind: "as-is", bin: "/x/al-runner" }, env, () => {
      throw new Error("no copy expected");
    });
    expect(got).toEqual({ bin: "/x/al-runner" });
    expect(env).toEqual({});
  });

  test("a refusal throws its message, before any copy", () => {
    expect(() =>
      adoptPlan({ kind: "refuse", message: "refused: run this" }, {}, () => {
        throw new Error("no copy expected");
      }),
    ).toThrow("refused: run this");
  });
});

describe("R849: a record through the itest's own plain copy is judged by the build it copied", () => {
  const current = "/root/edge-1/al-runner";
  const record = (plan: Parameters<typeof recordedBuildOf>[0], bin: string) => () =>
    assertRecordOnCurrent(["a.baseline.json"], recordedBuildOf(plan, bin), current);

  test("the itest's copy of current may record", () => {
    const plan = { kind: "copy", source: current, gatedFrom: "/root/edge-1" } as const;
    expect(record(plan, "/tmp/copy/al-runner")).not.toThrow();
  });
  test("a copy of another build, and a copy made by hand, are still refused", () => {
    const other = {
      kind: "copy",
      source: "/root/edge-0/al-runner",
      gatedFrom: "/root/edge-0",
    } as const;
    expect(record(other, "/tmp/copy/al-runner")).toThrow(NonCurrentRecordRefusedError);
    const byHand = { kind: "as-is", bin: "/tmp/hand/al-runner" } as const;
    expect(record(byHand, "/tmp/hand/al-runner")).toThrow(NonCurrentRecordRefusedError);
  });
  test("the itest asks with the plan", () => {
    const src = readFileSync(join(import.meta.dir, "../itest/al-runner-v3.itest.ts"), "utf8");
    expect(src).toMatch(/assertRecordOnCurrent\([^;]*recordedBuildOf\(plan, BIN\),/);
  });
});

describe("R1369: the itest uses the plan", () => {
  // Red: restore the old refusal.
  test("the itest plans the copy before any leg and no longer refuses every sidecar outright", () => {
    const src = readFileSync(join(import.meta.dir, "../itest/al-runner-v3.itest.ts"), "utf8");
    expect(src).toContain("planPlainCopy({");
    expect(src).not.toContain("if (sidecarBesideBinary(BIN, BIN))");
    const main = src.indexOf("async function main(): Promise<void> {");
    const plan = src.indexOf("planPlainCopy({", main);
    const firstVersion = src.indexOf('execFileSync(BIN, ["--version"]', main);
    expect(main).toBeGreaterThan(0);
    expect(plan).toBeGreaterThan(main);
    expect(plan).toBeLessThan(firstVersion);
    // Red: drop the assignment (the legs would run the original, sidecar and all, while the log names a copy).
    const adopt = src.indexOf("BIN = adoptPlan(plan, process.env).bin;", main);
    expect(adopt).toBeGreaterThan(plan);
    expect(adopt).toBeLessThan(firstVersion);
  });
});
