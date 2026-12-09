// R1350: the sidecar LethAL keys `--resume` and the L5 baseline reuse on is the one al-runner will load. Here: the
// two pieces outside the backend's keys: al-runner's env variable (its lookup's first step) never reaches a child, and
// a bare `alRunnerV3.path` resolves through PATH, so "beside the binary" reads the binary's folder. The keys
// themselves: al-runner-v3-backend.test.ts (resumeInputs) and al-runner-v3-entries.test.ts (the L5 re-check).
import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadedSidecar } from "../src/al-runner-v3-backend";
import { resolveV3Binary } from "../src/al-runner-v3-pin";
import { V3_DOTNET_SIDECAR_ENV, mergeChildEnv, v3ChildEnv } from "../src/al-runner-v3-seed";
import { resumeInputsChange } from "../src/orchestrator";

describe("R1350: ALRT_DOTNET_SIDECAR never reaches an al-runner child", () => {
  // Red: remove the R1350 delete in mergeChildEnv.
  test("an ambient value is removed, and the rest of the environment is kept", () => {
    const saved = process.env[V3_DOTNET_SIDECAR_ENV];
    process.env[V3_DOTNET_SIDECAR_ENV] = "/elsewhere/AlDotNetSidecar.dll";
    // A name of our own, not PATH: on Windows the copied key is "Path", and the plain object is case-sensitive.
    process.env.R1350_AMBIENT_KEPT = "kept";
    try {
      const m = mergeChildEnv(v3ChildEnv());
      expect(Object.hasOwn(m, V3_DOTNET_SIDECAR_ENV)).toBe(false);
      expect(m.R1350_AMBIENT_KEPT).toBe("kept");
    } finally {
      if (saved === undefined) Reflect.deleteProperty(process.env, V3_DOTNET_SIDECAR_ENV);
      else process.env[V3_DOTNET_SIDECAR_ENV] = saved;
      Reflect.deleteProperty(process.env, "R1350_AMBIENT_KEPT");
    }
  });
});

describe("R1350: loadedSidecar follows al-runner's lookup", () => {
  test("the passed file, else the dll beside the binary, else none", async () => {
    const dir = await mkdtemp(join(tmpdir(), "r1350-"));
    const bin = join(dir, "al-runner");
    expect(loadedSidecar(undefined, bin)).toBeUndefined();
    // a folder with no dll is not loaded (al-runner checks the file)
    await mkdir(join(dir, "dotnet-sidecar"));
    expect(loadedSidecar(undefined, bin)).toBeUndefined();
    const dll = join(dir, "dotnet-sidecar", "AlDotNetSidecar.dll");
    await writeFile(dll, "v1");
    expect(loadedSidecar(undefined, bin)).toBe(dll);
    expect(loadedSidecar("/passed/AlDotNetSidecar.dll", bin)).toBe("/passed/AlDotNetSidecar.dll");
  });
});

describe("R1350: --resume's refusal explains an old none key", () => {
  const SHA = "a".repeat(64);
  const row = (dotnetSidecar: string) => ({
    resumeInputs: { dotnetSidecar, downloadDemoData: false },
  });
  // Red: drop the R1350 clause in resumeInputsChange.
  test("an old none key gets the explanation", () => {
    const why = resumeInputsChange(row("none"), { dotnetSidecar: SHA, downloadDemoData: false });
    expect(why).toStartWith(`dotnetSidecar changed from none to ${SHA}`);
    expect(why).toContain("a run recorded before R1350 keyed that as none");
  });
  // Red: add the clause for every change.
  test("any other change does not", () => {
    const other = "b".repeat(64);
    const changes = [
      resumeInputsChange(row(other), { dotnetSidecar: SHA, downloadDemoData: false }),
      resumeInputsChange(row(SHA), { dotnetSidecar: "none", downloadDemoData: false }),
      resumeInputsChange(row("none"), { dotnetSidecar: "none", downloadDemoData: true }),
    ];
    expect(changes.every((w) => w !== undefined && !w.includes("R1350"))).toBe(true);
    expect(changes[0]).toBe(`dotnetSidecar changed from ${other} to ${SHA}`);
  });
});

describe("R1350: a bare alRunnerV3.path resolves through PATH", () => {
  test("a bare name is the file PATH finds; a path with a folder is not looked up", async () => {
    const dir = await mkdtemp(join(tmpdir(), "r1350-bin-"));
    const bin = join(dir, "al-runner");
    await writeFile(bin, "");
    const asked: string[] = [];
    const which = (n: string) => {
      asked.push(n);
      return n === "al-runner" ? bin : null;
    };
    // Red: drop the PATH lookup (the bare name stays as it is).
    expect(resolveV3Binary("al-runner", which)).toBe(await realpath(bin));
    // Not found on PATH: stays as it is, so status() refuses it as not runnable, as before.
    expect(resolveV3Binary("not-there", which)).toBe("not-there");
    expect(resolveV3Binary(bin, which)).toBe(await realpath(bin));
    expect(asked).toEqual(["al-runner", "not-there"]);
  });
});
