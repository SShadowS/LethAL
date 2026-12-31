// R1581: the BC service file of legs SC and EM. Every file here is a fake in a temp folder; nothing reads /coord.
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  DOTNET_LEGS_BC,
  DOTNET_LEGS_FILE,
  type ServiceFile,
  putServiceFile,
} from "../src/al-runner-v3-service-file";
import { runSidecarFact } from "../src/al-runner-v3-sidecar-fact";

const roots: string[] = [];
afterEach(async () => {
  for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true });
});

const TEXT = '{"runtimeOptions":{}}';
async function rig(text = TEXT): Promise<{ root: string; cache: string; file: ServiceFile }> {
  const root = await mkdtemp(join(tmpdir(), "r1581-"));
  roots.push(root);
  const path = join(root, "kept.json");
  await writeFile(path, text);
  const sha256 = createHash("sha256").update(TEXT).digest("hex");
  return {
    root,
    cache: join(root, "cache"),
    file: { ...DOTNET_LEGS_FILE, name: "server.json", size: TEXT.length, sha256, path },
  };
}

describe("R1581: putServiceFile", () => {
  test("puts the checked bytes where al-runner looks: <cache>/artifacts/<build>/service/<name>", async () => {
    const { cache, file } = await rig();
    expect(await putServiceFile(cache, file)).toBeUndefined();
    const at = join(cache, "artifacts", DOTNET_LEGS_BC, "service", "server.json");
    expect(await readFile(at, "utf8")).toBe(TEXT);
  });

  // Red: skip the sha256 check.
  test("another sha256: a fault that names both, and nothing is put", async () => {
    const { cache, file } = await rig(`${TEXT} `);
    const fault = await putServiceFile(cache, file);
    expect(fault).toContain("has another sha256");
    expect(fault).toContain(file.sha256);
    expect(existsSync(cache)).toBe(false);
  });

  // Red: read a missing file as nothing to put.
  test("a missing file: a fault that names the path and the source", async () => {
    const { cache, file, root } = await rig();
    const fault = await putServiceFile(cache, { ...file, path: join(root, "gone.json") });
    expect(fault).toContain("cannot be read");
    expect(fault).toContain("gone.json");
    expect(fault).toContain(DOTNET_LEGS_FILE.url);
  });

  test("the pinned file is of the very build both legs name", () => {
    expect(DOTNET_LEGS_FILE.build).toBe(DOTNET_LEGS_BC);
    expect(DOTNET_LEGS_FILE.url).toContain(`/${DOTNET_LEGS_BC}/`);
    expect(basename(dirname(DOTNET_LEGS_FILE.path))).toBe(DOTNET_LEGS_BC);
    expect(DOTNET_LEGS_FILE.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("R1581: leg SC", () => {
  // Red: put the file after the daemon starts, or into another folder than the daemon's ALRUNNER_CACHE.
  test("the file is in the daemon's own cache when the daemon is started", async () => {
    const { root, cache, file } = await rig();
    const seen: boolean[] = [];
    await runSidecarFact(
      {
        alRunnerPath: join(root, "al-runner"),
        expectedVersion: "",
        packagesDir: root,
        bcVersion: DOTNET_LEGS_BC,
        cacheDir: cache,
        serveSpawn: (_argv, opts) => {
          const at = opts?.env?.ALRUNNER_CACHE ?? "no cache was named";
          seen.push(existsSync(join(at, "artifacts", DOTNET_LEGS_BC, "service", "server.json")));
          throw new Error("stop here");
        },
      },
      root,
      { commit: "abc", blobSha: "0".repeat(40) },
      (c) => putServiceFile(c, file),
    );
    expect(seen).toEqual([true, true]); // login replay off, then on
  });

  // Red: drop the early return, or read the fault as an answer.
  test("a service file fault: unmeasurable by name, and no daemon is started", async () => {
    const { root, cache } = await rig();
    let spawns = 0;
    const f = await runSidecarFact(
      {
        alRunnerPath: join(root, "al-runner"),
        expectedVersion: "",
        packagesDir: root,
        bcVersion: DOTNET_LEGS_BC,
        cacheDir: cache,
        serveSpawn: () => {
          spawns += 1;
          throw new Error("no daemon may start");
        },
      },
      root,
      { commit: "abc", blobSha: "0".repeat(40) },
      async (c) => `the service file is missing for ${c}`,
    );
    expect(f.verdict).toBe("unmeasurable");
    expect(f.measured).toBe(`the service file is missing for ${cache}`);
    expect(spawns).toBe(0);
  });
});
