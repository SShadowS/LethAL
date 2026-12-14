// PR-680 (review 8c): the leg EM child script, run as a real child with a FAKE binary (never al-runner). With no folder
// or no probe type it must write both keys unmeasurable and start nothing: the fake binary is not executable, so a
// daemon start would make the child exit 1 (and a probe would need real packages).
import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "al-runner-v3-echo-mode-facts.ts");
const roots: string[] = [];
afterEach(async () => {
  for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true });
});

async function fakeBuild(): Promise<{ bin: string; out: string }> {
  const root = await mkdtemp(join(tmpdir(), "pr680-facts-"));
  roots.push(root);
  await mkdir(join(root, "dotnet-sidecar"), { recursive: true });
  await writeFile(join(root, "al-runner"), "not a program");
  await writeFile(join(root, "dotnet-sidecar", "AlDotNetSidecar.dll"), "not a dll");
  return { bin: join(root, "al-runner"), out: join(root, "out.json") };
}

async function runChild(args: string[]): Promise<{ code: number; stdout: string }> {
  const p = Bun.spawn(["bun", SCRIPT, ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
  return { code, stdout };
}

describe("PR-680: the leg EM child script", () => {
  // Red: measure (or throw) when no folder is configured, or write a measured fact.
  test("with no --assembly-dir both keys are written unmeasurable and no daemon is started", async () => {
    const { bin, out } = await fakeBuild();
    const r = await runChild(["--bin", bin, "--out", out]);
    expect(r.code).toBe(0);
    const file = JSON.parse(await readFile(out, "utf8")) as {
      assemblyDirs: string[];
      assemblyFiles: number;
      pool: number;
      facts: {
        fact: string;
        verdict: string;
        measured: boolean;
        detail: string;
        evidence?: string;
      }[];
    };
    expect(file.assemblyDirs).toEqual([]);
    expect(file.assemblyFiles).toBe(0);
    // Red: leave `pool` out of the output: the gate's strict parser refuses the file.
    expect(file.pool).toBe(4);
    expect(file.facts.map((f) => f.fact).sort()).toEqual([
      "echo-drop:sidecar+stop",
      "echo-drop:sidecar+timeout-stop",
    ]);
    for (const f of file.facts) {
      expect(f.verdict).toBe("unmeasurable");
      expect(f.measured).toBe(false);
      expect(f.detail).toContain("no assembly folders configured");
      // Red (gap 5): drop the evidence from the script's own no-folders branch.
      expect(f.evidence).toContain("no assembly folders configured");
    }
  });

  // Red: take the folders alone as enough to start the probe.
  test("folders without a probe type are the same no-folders branch", async () => {
    const { bin, out } = await fakeBuild();
    const r = await runChild(["--bin", bin, "--out", out, "--assembly-dir", tmpdir()]);
    expect(r.code).toBe(0);
    const file = JSON.parse(await readFile(out, "utf8")) as {
      facts: { verdict: string; measured: boolean }[];
    };
    expect(file.facts.every((f) => f.verdict === "unmeasurable" && !f.measured)).toBe(true);
  });

  // Red: drop either probe clause alone from the no-folders condition (a half-configured probe type would start a probe).
  test("folders with ONLY --probe-assembly, or ONLY --probe-type, are the no-folders branch", async () => {
    for (const probe of [
      ["--probe-assembly", "Probe.Assembly"],
      ["--probe-type", "Probe.Ns.Type"],
    ]) {
      const { bin, out } = await fakeBuild();
      const r = await runChild(["--bin", bin, "--out", out, "--assembly-dir", tmpdir(), ...probe]);
      expect(r.code).toBe(0);
      const file = JSON.parse(await readFile(out, "utf8")) as {
        assemblyDirs: string[];
        facts: { verdict: string; measured: boolean; detail: string; evidence?: string }[];
      };
      expect(file.assemblyDirs).toEqual([]);
      expect(file.facts).toHaveLength(2);
      for (const f of file.facts) {
        expect(f.verdict).toBe("unmeasurable");
        expect(f.measured).toBe(false);
        expect(f.detail).toContain("no assembly folders configured");
        expect(f.evidence).toContain("no assembly folders configured");
      }
    }
  });

  // Red: a missing sidecar beside the binary must not be read as "nothing to measure".
  test("no sidecar beside the binary exits 1 and writes nothing", async () => {
    const root = await mkdtemp(join(tmpdir(), "pr680-facts-"));
    roots.push(root);
    await writeFile(join(root, "al-runner"), "not a program");
    const out = join(root, "out.json");
    const r = await runChild(["--bin", join(root, "al-runner"), "--out", out]);
    expect(r.code).toBe(1);
    await expect(readFile(out, "utf8")).rejects.toThrow();
  });
});
