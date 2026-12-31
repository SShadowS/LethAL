// R762 (lever 4): the contract-probe cache in AlRunnerV3Backend.status(). Each key part and each
// guard has a test per direction; the probe is stubbed with a call counter (never wall-clock).
// Nothing here touches /coord or /work/tools: every pinned build lives in a temp folder.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AlRunnerV3Backend } from "../src/al-runner-v3-backend";
import * as contractNs from "../src/al-runner-v3-contract";
import type { V3ContractResult, V3Fact } from "../src/al-runner-v3-contract";
import { sha256OfFile } from "../src/al-runner-v3-pin";
import * as pinsNs from "../src/al-runner-v3-pins";
import { V3_BUILD_PINS } from "../src/al-runner-v3-pins";
import * as cacheNs from "../src/al-runner-v3-probe-cache";
import { FRESH_PROBE_ENV, isCacheable, probeCodeHash } from "../src/al-runner-v3-probe-cache";
import { buildBackend, parseCliConfig } from "../src/cli";
import type { SpawnFn } from "../src/publisher";
import { buildFakeAppWithEntries } from "./helpers/fake-app";

const VERSION = "al-runner 3.0.0-alpha.4+edge.20261022 (57f1e4f98)";
const versionOnly: SpawnFn = async () => ({ exitCode: 0, stdout: `${VERSION}\n`, stderr: "" });
const fact = (verdict: V3Fact["verdict"], kind: V3Fact["kind"] = "contract"): V3Fact => ({
  fact: "f",
  kind,
  verdict,
  expected: "x",
  measured: "m",
});
const EDGE_PIN = (() => {
  const p = V3_BUILD_PINS.find((x) => x.id === "edge-dcdf9e821");
  if (p === undefined) throw new Error("edge pin missing");
  return p;
})();
const PASS: V3ContractResult = { facts: [fact("matches"), fact("gone", "defect")] };

interface Env {
  readonly root: string;
  readonly bin: string;
  readonly deps: string;
  readonly alc: string;
}
let roots: string[] = [];
let probe: ReturnType<typeof spyOn<typeof contractNs, "runV3ContractProbe">>;
let result: V3ContractResult = PASS;
let warns: string[] = [];
let warn: ReturnType<typeof spyOn<typeof console, "warn">>;

beforeEach(() => {
  result = PASS;
  warns = [];
  probe = spyOn(contractNs, "runV3ContractProbe").mockImplementation(async () => result);
  warn = spyOn(console, "warn").mockImplementation((...a: unknown[]) => {
    warns.push(a.map(String).join(" "));
  });
});
afterEach(async () => {
  probe.mockRestore();
  warn.mockRestore();
  // An env var set to undefined becomes the string "undefined", so it is deleted.
  delete process.env[FRESH_PROBE_ENV];
  for (const r of roots) await rm(r, { recursive: true, force: true });
  roots = [];
});

async function env(opts: { candidate?: boolean } = {}): Promise<Env> {
  const root = await mkdtemp(join(tmpdir(), "lethal-r762-"));
  roots.push(root);
  const deps = join(root, "deps");
  await mkdir(deps, { recursive: true });
  const NS = 'xmlns="http://schemas.microsoft.com/navx/2015/manifest"';
  await writeFile(
    join(deps, "Microsoft_System Application.app"),
    buildFakeAppWithEntries({
      "NavxManifest.xml": `<?xml version="1.0"?><Package ${NS}><App Id="1" Name="System Application" Publisher="Microsoft" Version="28.0.46665.47126" /></Package>`,
    }),
  );
  const bin = join(root, "al-runner");
  await writeFile(bin, "binary");
  const alc = join(root, "alc");
  await writeFile(alc, "alc-v1");
  const e = { root, bin, deps, alc };
  if (opts.candidate !== true) await gate(e);
  return e;
}
async function gate(e: Env): Promise<void> {
  await writeFile(
    join(e.root, ".gated"),
    JSON.stringify({
      version: VERSION,
      binarySha256: await sha256OfFile(e.bin),
      lethalCommit: "a".repeat(40),
    }),
  );
}
function statusOf(
  e: Env,
  extra: {
    candidate?: boolean;
    freshProbe?: boolean;
    bcVersion?: string;
    cacheDir?: string;
    packagesDir?: string;
    spawn?: SpawnFn;
    environmentChoice?: { value: "saas" | "onprem"; source: "config" };
  } = {},
) {
  const { spawn, ...cfgExtra } = extra;
  const b = new AlRunnerV3Backend(
    {
      alRunnerPath: e.bin,
      environmentChoice: { value: "saas", source: "config" },
      instrumentedDir: join(e.root, "scratch"),
      testDir: join(e.root, "tests"),
      packagesDir: e.deps,
      bcVersion: "28.0.46665.47126",
      selectorObjectId: 79199,
      alcPath: e.alc,
      coverage: "none",
      ...cfgExtra,
    },
    spawn ?? versionOnly,
  );
  return b.status();
}
const entries = async (e: Env) =>
  (await readdir(e.root)).filter((f) => f.startsWith(".probe-cache-") && f.endsWith(".json"));

describe("R762: a hit skips the probe", () => {
  test("the second session of the same inputs does not run the probe and says so", async () => {
    const e = await env();
    const a = await statusOf(e);
    expect(a.ok).toBe(true);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(warns.join("\n")).toMatch(/probe ran fresh \(key [0-9a-f]{12}; no entry\)/);
    const b = await statusOf(e);
    expect(b.ok).toBe(true);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(warns.join("\n")).toMatch(/probe from cache \(key [0-9a-f]{12}\)/);
    expect(b.details).toMatch(/probe from cache/);
    expect((await entries(e)).length).toBe(1);
  });
});

describe("R762: each key part re-runs the probe", () => {
  test("binary sha256", async () => {
    const e = await env();
    await statusOf(e);
    await writeFile(e.bin, "binary-2");
    await gate(e);
    await statusOf(e);
    expect(probe).toHaveBeenCalledTimes(2);
  });
  test("probe code hash", async () => {
    const e = await env();
    await statusOf(e);
    const h = spyOn(cacheNs, "probeCodeHash").mockResolvedValue("changed");
    try {
      await statusOf(e);
    } finally {
      h.mockRestore();
    }
    expect(probe).toHaveBeenCalledTimes(2);
  });
  test("packages fingerprint", async () => {
    const e = await env();
    await statusOf(e);
    await writeFile(join(e.deps, "Other.app"), "not an app");
    await statusOf(e);
    expect(probe).toHaveBeenCalledTimes(2);
  });
  test("alc identity", async () => {
    const e = await env();
    await statusOf(e);
    await writeFile(e.alc, "alc-v2");
    await statusOf(e);
    expect(probe).toHaveBeenCalledTimes(2);
  });
  test("bcVersion", async () => {
    const e = await env();
    // The backend requires the System Application to equal bcVersion, so changing bcVersion
    // changes the app's bytes too. The packages fingerprint is held still, so only bcVersion moves.
    const fp = spyOn(cacheNs, "packagesFingerprint").mockResolvedValue("same");
    try {
      const app = join(e.deps, "Microsoft_System Application.app");
      await statusOf(e);
      const bytes = Buffer.from(await readFile(app));
      const at = bytes.indexOf("28.0.46665.47126");
      expect(at).toBeGreaterThan(0);
      bytes.write("28.0.46665.47127", at);
      await writeFile(app, bytes);
      await statusOf(e, { bcVersion: "28.0.46665.47127" });
    } finally {
      fp.mockRestore();
    }
    expect(probe).toHaveBeenCalledTimes(2);
  });
  test("R938: environment (saas then onprem re-runs it; saas again hits)", async () => {
    const e = await env();
    await statusOf(e);
    await statusOf(e, { environmentChoice: { value: "onprem", source: "config" } });
    expect(probe).toHaveBeenCalledTimes(2);
    await statusOf(e);
    expect(probe).toHaveBeenCalledTimes(2);
  });
  test("R938: the probe receives the session's environment", async () => {
    const e = await env();
    await statusOf(e, { environmentChoice: { value: "onprem", source: "config" } });
    expect(probe.mock.calls[0]?.[0]).toMatchObject({ environment: "onprem" });
  });
  test("R776: one changed byte (same name, size and mtime) re-runs it", async () => {
    const e = await env();
    const app = join(e.deps, "Microsoft_System Application.app");
    await utimes(app, 1_700_000_000, 1_700_000_000);
    await statusOf(e);
    const bytes = Buffer.from(await readFile(app));
    const last = bytes.length - 1;
    bytes[last] = (bytes[last] ?? 0) ^ 0xff;
    await writeFile(app, bytes);
    await utimes(app, 1_700_000_000, 1_700_000_000);
    await statusOf(e);
    expect(probe).toHaveBeenCalledTimes(2);
  });
  test("cacheDir", async () => {
    const e = await env();
    await statusOf(e);
    await statusOf(e, { cacheDir: join(e.root, "cache") });
    expect(probe).toHaveBeenCalledTimes(2);
  });
  test("gate record (.gated text)", async () => {
    const e = await env();
    await statusOf(e);
    await writeFile(
      join(e.root, ".gated"),
      JSON.stringify({
        version: VERSION,
        binarySha256: await sha256OfFile(e.bin),
        lethalCommit: "b".repeat(40),
      }),
    );
    await statusOf(e);
    expect(probe).toHaveBeenCalledTimes(2);
  });
  test("taskset present", async () => {
    const e = await env();
    const real = Bun.which;
    let present = true;
    const w = spyOn(Bun, "which").mockImplementation((c: string) =>
      c === "taskset" ? (present ? "/usr/bin/taskset" : null) : real(c),
    );
    try {
      await statusOf(e);
      present = false;
      await statusOf(e);
    } finally {
      w.mockRestore();
    }
    expect(probe).toHaveBeenCalledTimes(2);
  });
  test("version", async () => {
    const e = await env();
    await statusOf(e);
    const V2 = "al-runner 3.0.0-alpha.5+edge.20261023 (57f1e4f99)";
    await writeFile(
      join(e.root, ".gated"),
      JSON.stringify({
        version: V2,
        binarySha256: await sha256OfFile(e.bin),
        lethalCommit: "a".repeat(40),
      }),
    );
    await statusOf(e, {
      spawn: async () => ({ exitCode: 0, stdout: `${V2}\n`, stderr: "" }),
    });
    expect(probe).toHaveBeenCalledTimes(2);
  });
  test("other direction: a file that is not an .app does not move the fingerprint", async () => {
    const e = await env();
    await statusOf(e);
    await writeFile(join(e.deps, "notes.txt"), "x");
    await statusOf(e);
    expect(probe).toHaveBeenCalledTimes(1);
  });
  test("R776 other direction: the same bytes, touched and rewritten, still hit", async () => {
    const e = await env();
    const app = join(e.deps, "Microsoft_System Application.app");
    await statusOf(e);
    await writeFile(app, await readFile(app));
    await utimes(app, 1_800_000_000, 1_800_000_000);
    await statusOf(e);
    expect(probe).toHaveBeenCalledTimes(1);
  });
  test("R776 other direction: a copied folder with the same bytes hits", async () => {
    const e = await env();
    await statusOf(e);
    const copy = join(e.root, "deps-copy");
    await mkdir(copy);
    for (const f of await readdir(e.deps))
      await writeFile(join(copy, f), await readFile(join(e.deps, f)));
    await statusOf(e, { packagesDir: copy });
    expect(probe).toHaveBeenCalledTimes(1);
  });
  test("R776: an .app that cannot be read means run the probe, never a cached pass", async () => {
    const e = await env();
    await mkdir(join(e.deps, "Unreadable.app"));
    await statusOf(e);
    await statusOf(e);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(warns.join("\n")).toMatch(/probe ran fresh \(key none; key unavailable\)/);
    expect(await entries(e)).toEqual([]);
  });
  test("R776: one file's bytes cannot pose as a file boundary", async () => {
    const root = await mkdtemp(join(tmpdir(), "lethal-r776-"));
    roots.push(root);
    const one = join(root, "one");
    const two = join(root, "two");
    await mkdir(one);
    await mkdir(two);
    await writeFile(join(one, "A.app"), "abc\0B.app\0def");
    await writeFile(join(two, "A.app"), "abc");
    await writeFile(join(two, "B.app"), "def");
    expect(await cacheNs.packagesFingerprint(one)).not.toBe(await cacheNs.packagesFingerprint(two));
  });
  test.skipIf(process.platform === "win32")(
    "R776: the fingerprint refuses an .app that is not a regular file (a FIFO) instead of blocking",
    async () => {
      // On the fingerprint itself: a session already blocks earlier on such a file, since
      // assertBcVersionMatchesPackages (and v3, and alc) read every .app in the folder.
      const root = await mkdtemp(join(tmpdir(), "lethal-r776-"));
      roots.push(root);
      expect(Bun.spawnSync(["mkfifo", join(root, "Pipe.app")]).exitCode).toBe(0);
      await expect(cacheNs.packagesFingerprint(root)).rejects.toThrow("is not a regular file");
    },
  );
});

describe("R762: a bad entry or a bad result means run the probe", () => {
  test("a corrupt entry re-runs it and is replaced by a good one", async () => {
    const e = await env();
    await statusOf(e);
    const [name] = await entries(e);
    expect(name).toBeDefined();
    await writeFile(join(e.root, name ?? ""), "{ not json");
    expect((await statusOf(e)).ok).toBe(true);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(warns.join("\n")).toMatch(/unusable/);
    await statusOf(e);
    expect(probe).toHaveBeenCalledTimes(2);
  });
  test("an entry whose stored key differs re-runs it", async () => {
    const e = await env();
    await statusOf(e);
    const [name] = await entries(e);
    const p = join(e.root, name ?? "");
    const doc = JSON.parse(await readFile(p, "utf8"));
    doc.key.bcVersion = "1.2.3.4";
    await writeFile(p, JSON.stringify(doc));
    await statusOf(e);
    expect(probe).toHaveBeenCalledTimes(2);
  });
  test("an unreadable entry (a directory in its place) re-runs it", async () => {
    const e = await env();
    await statusOf(e);
    const [name] = await entries(e);
    const p = join(e.root, name ?? "");
    await rm(p);
    await mkdir(p);
    expect((await statusOf(e)).ok).toBe(true);
    expect(probe).toHaveBeenCalledTimes(2);
  });
  for (const [label, r] of [
    ["a diverged contract fact", { facts: [fact("diverged")] }],
    ["a diverged defect fact", { facts: [fact("matches"), fact("diverged", "defect")] }],
    ["an unlike-bc fact", { facts: [fact("matches"), fact("unlike-bc", "defect")] }],
    ["an unmeasurable fact", { facts: [fact("unmeasurable")] }],
  ] as const) {
    test(`${label} is not cached; the probe runs each time`, async () => {
      result = r;
      const e = await env();
      expect((await statusOf(e)).ok).toBe(false);
      expect((await statusOf(e)).ok).toBe(false);
      expect(probe).toHaveBeenCalledTimes(2);
      expect(await entries(e)).toEqual([]);
    });
  }
  describe("a refused defect fact (the pinned build's own reading, #5788)", () => {
    const REFUSED: V3ContractResult = { facts: [fact("matches"), fact("refused", "defect")] };
    // A pin that names fact "f" as refused with measured text "m".
    const fakePin = {
      legC: { f: { verdict: "refused", measured: /^m$/ } },
    } as unknown as ReturnType<typeof pinsNs.findV3Pin>;
    let pinSpy: ReturnType<typeof spyOn<typeof pinsNs, "findV3Pin">>;
    afterEach(() => pinSpy?.mockRestore());

    test("equal to the build's pin: cached, and read back as a hit", async () => {
      pinSpy = spyOn(pinsNs, "findV3Pin").mockImplementation(() => fakePin);
      result = REFUSED;
      const e = await env();
      expect((await statusOf(e)).ok).toBe(true);
      expect(await entries(e)).toHaveLength(1);
      const second = await statusOf(e);
      expect(second.ok).toBe(true);
      expect(second.details).toMatch(/probe from cache/);
      expect(probe).toHaveBeenCalledTimes(1);
    });
    test("with no pin entry: not cached, and the receipt names the fact", async () => {
      result = REFUSED;
      const e = await env();
      const s = await statusOf(e);
      expect(s.ok).toBe(true);
      expect(s.details).toContain("not cached: f = refused, not the pinned reading");
      await statusOf(e);
      expect(probe).toHaveBeenCalledTimes(2);
      expect(await entries(e)).toEqual([]);
    });
    test("on a build whose pin says something else: not cached", async () => {
      pinSpy = spyOn(pinsNs, "findV3Pin").mockImplementation(
        () =>
          ({ legC: { f: { verdict: "gone", measured: /^m$/ } } }) as unknown as ReturnType<
            typeof pinsNs.findV3Pin
          >,
      );
      result = REFUSED;
      const e = await env();
      await statusOf(e);
      await statusOf(e);
      expect(probe).toHaveBeenCalledTimes(2);
      expect(await entries(e)).toEqual([]);
    });
    test("a diverged contract fact is never cached, even when a pin names another fact", () => {
      expect(
        isCacheable(
          { facts: [fact("diverged"), fact("refused", "defect")] },
          EDGE_PIN.version,
          EDGE_PIN.binarySha256,
        ),
      ).toBe(false);
    });
    test("the real edge pin: its duplicate-key reading is cacheable, other readings are not", () => {
      const dup = (verdict: V3Fact["verdict"], measured: string): V3ContractResult => ({
        facts: [
          {
            fact: "duplicate-key-insert-raises",
            kind: "defect",
            verdict,
            expected: "x",
            measured,
          },
        ],
      });
      const pinned = `[{"codeunit":50655,"method":"DuplicateNamedKey","name":"Codeunit50655.DuplicateNamedKey","status":"error","durationMs":0,"message":"NotRun: out-of-scope: the test ends while the error of a duplicate-key Insert into table Probe Row is deferred: whether the test runner raises it at the end of the test is not pinned","notRun":true}] exit 7`;
      const { version: v, binarySha256: s } = EDGE_PIN;
      expect(isCacheable(dup("refused", pinned), v, s)).toBe(true);
      expect(isCacheable(dup("refused", "exit 9"), v, s)).toBe(false);
      expect(isCacheable(dup("refused", pinned), v, "0".repeat(64))).toBe(false);
    });
  });
  test("a hand-written entry holding a diverged result is never read as a pass", async () => {
    const e = await env();
    await statusOf(e);
    const [name] = await entries(e);
    const p = join(e.root, name ?? "");
    const doc = JSON.parse(await readFile(p, "utf8"));
    doc.result = { facts: [fact("diverged")] };
    await writeFile(p, JSON.stringify(doc));
    result = PASS;
    expect((await statusOf(e)).ok).toBe(true);
    expect(probe).toHaveBeenCalledTimes(2);
  });
  test("isCacheable: a pass is cacheable, a diverged one is not", () => {
    expect(isCacheable(PASS, VERSION, "0".repeat(64))).toBe(true);
    expect(isCacheable({ facts: [fact("diverged")] }, VERSION, "0".repeat(64))).toBe(false);
  });
});

describe("R762: forced fresh and never-cached sessions", () => {
  test("cfg.freshProbe runs the probe although an entry exists", async () => {
    const e = await env();
    await statusOf(e);
    await statusOf(e, { freshProbe: true });
    expect(probe).toHaveBeenCalledTimes(2);
  });
  test(`${FRESH_PROBE_ENV}=1 runs the probe although an entry exists`, async () => {
    const e = await env();
    await statusOf(e);
    process.env[FRESH_PROBE_ENV] = "1";
    await statusOf(e);
    expect(probe).toHaveBeenCalledTimes(2);
  });
  test("R770: a forced run on an empty folder writes no entry (config flag and env var)", async () => {
    const e = await env();
    await statusOf(e, { freshProbe: true });
    expect(await entries(e)).toEqual([]);
    expect(warns.join("\n")).toMatch(/forced; not cached/);
    process.env[FRESH_PROBE_ENV] = "1";
    await statusOf(e);
    expect(await entries(e)).toEqual([]);
  });
  test("R770 other direction: a normal miss still writes, and the next normal run hits", async () => {
    const e = await env();
    await statusOf(e);
    expect((await entries(e)).length).toBe(1);
    await statusOf(e);
    expect(probe).toHaveBeenCalledTimes(1);
  });
  test("other direction: the env var set to 0 does not force it", async () => {
    const e = await env();
    await statusOf(e);
    process.env[FRESH_PROBE_ENV] = "0";
    await statusOf(e);
    expect(probe).toHaveBeenCalledTimes(1);
  });
  test("a candidate session neither reads nor writes the cache", async () => {
    const e = await env({ candidate: true });
    await statusOf(e, { candidate: true });
    await statusOf(e, { candidate: true });
    expect(probe).toHaveBeenCalledTimes(2);
    expect(await entries(e)).toEqual([]);
  });
  test("a candidate does not read a normal session's entry", async () => {
    const e = await env();
    await statusOf(e);
    await statusOf(e, { candidate: true });
    expect(probe).toHaveBeenCalledTimes(2);
  });
});

describe("R762: --fresh-probe reaches the backend", () => {
  const argv = ["run", "--project", "p", "--tests", "t", "--backend", "al-runner-v3"];
  // v3 is refused off Linux (M9) already at parse time, so the argv cannot parse on the Windows CI job.
  test.skipIf(process.platform !== "linux")(
    "the flag parses to freshProbe, and is absent without it",
    () => {
      expect(parseCliConfig([...argv, "--fresh-probe"])).toMatchObject({ freshProbe: true });
      expect(parseCliConfig(argv)).not.toHaveProperty("freshProbe");
    },
  );
  // R857: `--isolate-tests` takes the same road.
  test.skipIf(process.platform !== "linux")(
    "--isolate-tests parses to isolateTests, is absent without it, and bcdev refuses it by name",
    () => {
      expect(parseCliConfig([...argv, "--isolate-tests"])).toMatchObject({ isolateTests: true });
      expect(parseCliConfig(argv)).not.toHaveProperty("isolateTests");
      const bcdev = ["run", "--project", "p", "--tests", "t", "--backend", "bcdev"];
      expect(parseCliConfig(bcdev)).not.toHaveProperty("isolateTests");
      expect(() => parseCliConfig([...bcdev, "--isolate-tests"])).toThrow(
        "--isolate-tests applies to al-runner-v3 only",
      );
    },
  );
  // R866: `--workers 1` is the small machine's answer, so it must not read as "not given".
  test.skipIf(process.platform !== "linux")(
    "--workers sets the baseline's processes under --isolate-tests, and only when given",
    () => {
      const on = [...argv, "--isolate-tests"];
      expect(parseCliConfig(on)).not.toHaveProperty("baselineProcesses");
      for (const n of [1, 3]) {
        expect(parseCliConfig([...on, "--workers", String(n)])).toMatchObject({
          baselineProcesses: n,
          workers: n,
        });
      }
      expect(parseCliConfig([...argv, "--workers", "3"])).not.toHaveProperty("baselineProcesses");
    },
  );
  test("buildBackend threads --isolate-tests into the al-runner-v3 config, and only when set", async () => {
    if (process.platform !== "linux") return; // v3 is refused off Linux (M9)
    const build = async (isolateTests: boolean, baselineProcesses?: number) => {
      const e = await env();
      await writeFile(
        join(e.root, "app.json"),
        JSON.stringify({
          id: "df1aa9ff-6539-4c86-a9d0-ad702b61ac9a",
          idRanges: [{ from: 79000, to: 79199 }],
          runtime: "17.0",
        }),
      );
      const b = await buildBackend(
        {
          mode: "run",
          projectDir: e.root,
          testDir: e.root,
          backendKind: "al-runner-v3",
          ...(isolateTests ? { isolateTests: true } : {}),
          ...(baselineProcesses !== undefined ? { baselineProcesses } : {}),
        } as Parameters<typeof buildBackend>[0],
        {
          alRunnerV3: {
            environment: "saas", // R938
            packagesDir: e.deps,
            bcVersion: "28.0.46665.47126",
            alcPath: "/fake/alc",
            coverage: "none",
            isolation: "test", // R896: --isolate-tests with the "auto" default is refused
          },
        },
        e.root,
        undefined,
        { alcRunnable: () => true },
        { selectorId: 79199, controlId: 79198, tableId: 79197 },
      );
      return b;
    };
    expect((await build(true)).isolatesTests).toBe(true);
    expect((await build(false)).isolatesTests).toBe(false);
    const cfgOf = (b: unknown) =>
      (b as { cfg: { isolatedBaselineProcesses?: number } }).cfg.isolatedBaselineProcesses;
    expect(cfgOf(await build(true, 1))).toBe(1);
    expect(cfgOf(await build(true))).toBeUndefined();
  });
  test("buildBackend threads it into the al-runner-v3 config, and only when set", async () => {
    if (process.platform !== "linux") return; // v3 is refused off Linux (M9)
    const build = async (freshProbe: boolean) => {
      const e = await env();
      await writeFile(
        join(e.root, "app.json"),
        JSON.stringify({
          id: "df1aa9ff-6539-4c86-a9d0-ad702b61ac9a",
          idRanges: [{ from: 79000, to: 79199 }],
          runtime: "17.0",
        }),
      );
      const b = await buildBackend(
        {
          mode: "run",
          projectDir: e.root,
          testDir: e.root,
          backendKind: "al-runner-v3",
          ...(freshProbe ? { freshProbe: true } : {}),
          outPath: join(e.root, "report.json"),
        } as Parameters<typeof buildBackend>[0],
        {
          alRunnerV3: {
            environment: "saas", // R938
            packagesDir: e.deps,
            bcVersion: "28.0.46665.47126",
            alcPath: "/fake/alc",
            coverage: "none",
          },
        },
        e.root,
        undefined,
        { alcRunnable: () => true },
        { selectorId: 79199, controlId: 79198, tableId: 79197 },
      );
      const { cfg } = b as unknown as { cfg: { freshProbe?: boolean; ownFiles?: string[] } };
      // R1435: the run's own files, never a test's input; R1587: --out has two names.
      const out = join(e.root, "report.json");
      expect(cfg.ownFiles).toEqual([out, `${out}.partial-${process.pid}`]);
      return cfg.freshProbe;
    };
    expect(await build(true)).toBe(true);
    expect(await build(false)).toBeUndefined();
  });
});

describe("R762: the gates always run fresh", () => {
  test("the v3 itest sets the fresh-probe variable before any session starts", async () => {
    const src = await readFile(join(import.meta.dir, "../itest/al-runner-v3.itest.ts"), "utf8");
    expect(src).toMatch(/process\.env\[FRESH_PROBE_ENV\] = "1"/);
  });
  test("leg C calls the probe directly, never through the cache", async () => {
    const src = await readFile(join(import.meta.dir, "../itest/al-runner-v3.itest.ts"), "utf8");
    expect(src).toMatch(/await runV3ContractProbe\(/);
  });
  test("probeCodeHash is stable for the same files and undefined when one is missing", async () => {
    const a = await probeCodeHash();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(await probeCodeHash()).toBe(a);
    expect(await probeCodeHash(import.meta.dir, ["no-such-file.ts"])).toBeUndefined();
  });
});
