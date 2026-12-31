import { describe, expect, it, spyOn } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDENTITY_SCHEME } from "@lethal/schemata";
import { AlRunnerV3Backend, AlRunnerV3ServeFallbackWarmupError } from "../src/al-runner-v3-backend";
import type { ExecutionBackend } from "../src/backend";
import { BcDevMcpBackend } from "../src/bcdev-backend";
import type { BcDevConfigSection, LethalConfigFile, RunCliConfig } from "../src/cli";
import {
  afterLeaseAcquiredFor,
  bcDevBackendConfig,
  buildBackend,
  deployerFor,
  leaseSessionFor,
  makeEnvToolPublisher,
  parseCliConfig,
  pinV3Binary,
  resolveAlToolPaths,
  resolveEnvToolSession,
  resourceIdentityFor,
  runFromCli,
  validateBcDevConfig,
  withEnvTeardown,
} from "../src/cli";
import { EnvToolClient, EnvToolError } from "../src/env-tool";
import type { EnvToolConfigSection } from "../src/env-tool";
import type { EnvToolPublisher } from "../src/env-tool-publisher";
import type { EnvToolSession } from "../src/env-tool-session";
import { QuarantineStore } from "../src/quarantine-store";
import type { SessionReport } from "../src/report";
import { quarantineResourceKey } from "../src/resource-key";
import { ResultsStore } from "../src/store";
import { tinyBundle } from "./helpers/bundle";
import { removeRunScratchAfterAll, scratchDirs } from "./helpers/scratch";
import { testDbPath } from "./helpers/test-db";

const scratch = scratchDirs();
removeRunScratchAfterAll();

/** Writes a minimal valid (empty) `lethal.config.json` to a fresh scratch dir and returns its path.
 * Every field of `LethalConfigFile` is optional, so `{}` parses fine — tests that need real
 * `bcdev`/`envTool` content inject `resolveEnvToolSession` instead of relying on this file's
 * content, exactly like `resolveEnvToolSession`'s own no-op path for al-runner/no-envTool. */
async function writeTempConfig(): Promise<string> {
  const dir = scratch("lethal-cfgtest-");
  const path = join(dir, "lethal.config.json");
  await writeFile(path, "{}", "utf8");
  return path;
}

describe("env-tool CLI flags", () => {
  const argv = [
    "run",
    "--project",
    "p",
    "--tests",
    "t",
    "--backend",
    "bcdev",
    "--config",
    "c.json",
  ];

  it("defaults keepEnv and allowExpiringEnv to false", () => {
    const cfg = parseCliConfig(argv);
    if (cfg.mode !== "run") throw new Error("expected run mode");
    expect(cfg.keepEnv).toBe(false);
    expect(cfg.allowExpiringEnv).toBe(false);
  });

  it("accepts --keep-env and --allow-expiring-env", () => {
    const cfg = parseCliConfig([...argv, "--keep-env", "--allow-expiring-env"]);
    if (cfg.mode !== "run") throw new Error("expected run mode");
    expect(cfg.keepEnv).toBe(true);
    expect(cfg.allowExpiringEnv).toBe(true);
  });

  // R654: re-pointed from the retired .NET al-runner to al-runner-v3, the local runner left.
  it("rejects --keep-env with --backend al-runner-v3, which has no environment", () => {
    // Minor 9 (Task 7 review): `/keep-env/` also matches parseArgs' OWN "Unknown option
    // '--keep-env'" — deleting both the option declaration and the guard would leave this green.
    // Match text unique to the guard's own message instead.
    expect(() =>
      parseCliConfig([
        "run",
        "--project",
        "p",
        "--tests",
        "t",
        "--backend",
        "al-runner-v3",
        "--config",
        "c.json",
        "--keep-env",
      ]),
    ).toThrow(/al-runner-v3 has no environment/);
  });

  // Minor 5 (Task 7 review): `--allow-expiring-env` got the silent-no-op treatment `--keep-env`
  // above explicitly refuses against — give it the identical guard and the identical test shape.
  it("rejects --allow-expiring-env with --backend al-runner-v3, which has no environment", () => {
    expect(() =>
      parseCliConfig([
        "run",
        "--project",
        "p",
        "--tests",
        "t",
        "--backend",
        "al-runner-v3",
        "--config",
        "c.json",
        "--allow-expiring-env",
      ]),
    ).toThrow(/al-runner-v3 has no environment/);
  });
});

// ————————————————————————————————————————————————————————————————————————
// Task 7: `resolveEnvToolSession` — the ONLY seam in cli.ts that calls Task 6's
// `startEnvToolSession`. `buildBackend`, `leaseSessionFor`, and `resourceIdentityFor` each still
// call `validateBcDevConfig(configFile.bcdev)` independently (that stayed unchanged — it is pure
// and provisions nothing), but this function is the sole place that can trigger real provisioning,
// and `runFromCli` calls it exactly once, substituting its `effectiveConfig` into all three.
// ————————————————————————————————————————————————————————————————————————

const BCDEV_RAW = {
  mcpCommand: ["bun", "mcp"],
  company: "CRONUS",
  controlSymbolPath: "C:/lethal-control.app",
  packageCachePath: "C:/pkg",
};

const RUN_CONFIG_BCDEV: RunCliConfig = {
  mode: "run",
  // R205: `runFromCli` reads the project's source first, so it must exist (empty is enough).
  projectDir: scratch("lethal-envtool-proj-"),
  testDir: "C:/tests",
  backendKind: "bcdev",
  dbPath: "db",
  configPath: "cfg",
  workers: 1,
  keepEnv: false,
  allowExpiringEnv: false,
};

const RESOLVED_BCDEV: BcDevConfigSection = {
  ...BCDEV_RAW,
  server: "https://host",
  serverInstance: "env-4711",
  username: "admin",
  password: "hunter2",
};

/** A minimal, structurally-valid resolve-mode (non-create-mode) envTool section — `envId` is
 * present, so none of create-mode's extra blocks (createEnv/startEnv/readyWhen/publishApps) are
 * required by `validateEnvToolConfig`. */
function resolveModeCfg(envId: string): EnvToolConfigSection {
  return {
    toolPath: "tool.exe",
    envId,
    resolve: [
      { command: ["env", "get", "{envId}", "--json"], reads: { baseUrl: "url" } },
      {
        command: ["env", "users", "{envId}", "--json"],
        reads: { username: "u", password: "p" },
      },
    ],
    publish: { command: ["publish", "{envId}", "{appFile}"] },
    deleteEnv: { command: ["env", "delete", "{envId}"] },
  };
}

function fakeSpawn(envId: string, extra: Record<string, string> = {}) {
  return async (argv: readonly string[]) => {
    const line = argv.join(" ");
    if (line.includes("env get")) {
      return { exitCode: 0, stdout: `{"url":"https://host/${envId}"}`, stderr: "" };
    }
    if (line.includes("env users")) {
      return { exitCode: 0, stdout: '{"u":"admin","p":"hunter2"}', stderr: "" };
    }
    for (const [needle, stdout] of Object.entries(extra)) {
      if (line.includes(needle)) return { exitCode: 0, stdout, stderr: "" };
    }
    return { exitCode: 0, stdout: "{}", stderr: "" };
  };
}

describe("resolveEnvToolSession", () => {
  // R654: re-pointed from the retired .NET al-runner to al-runner-v3.
  it("is a no-op for al-runner-v3 — never calls startEnvToolSession, config passes through unchanged", async () => {
    let startCalls = 0;
    const configFile: LethalConfigFile = {
      envTool: resolveModeCfg("env-x"),
    };
    const result = await resolveEnvToolSession(
      { ...RUN_CONFIG_BCDEV, backendKind: "al-runner-v3" },
      configFile,
      "run-1",
      {
        startSession: async () => {
          startCalls++;
          throw new Error("must not be called for al-runner");
        },
      },
    );
    expect(startCalls).toBe(0);
    expect(result.envSession).toBeUndefined();
    expect(result.deploy).toBeUndefined();
    expect(result.effectiveConfig).toBe(configFile);
  });

  it("is a no-op for bcdev with no envTool section configured", async () => {
    let startCalls = 0;
    const configFile: LethalConfigFile = { bcdev: RESOLVED_BCDEV };
    const result = await resolveEnvToolSession(RUN_CONFIG_BCDEV, configFile, "run-1", {
      startSession: async () => {
        startCalls++;
        throw new Error("must not be called when envTool is absent");
      },
    });
    expect(startCalls).toBe(0);
    expect(result.envSession).toBeUndefined();
    expect(result.effectiveConfig).toBe(configFile);
  });

  it("resolves the env-tool session exactly once and substitutes the resolved bcdev section", async () => {
    let startCalls = 0;
    const configFile: LethalConfigFile = {
      bcdev: BCDEV_RAW,
      envTool: resolveModeCfg("env-4711"),
    };
    const fakeSession: EnvToolSession = {
      bcdev: RESOLVED_BCDEV,
      envId: RESOLVED_BCDEV.serverInstance,
      publishTestApps: async () => {},
      publishApps: [],
      async teardown() {
        return undefined;
      },
    };
    const result = await resolveEnvToolSession(RUN_CONFIG_BCDEV, configFile, "run-1", {
      startSession: async (args) => {
        startCalls++;
        // The client/publisher wiring passed to `startEnvToolSession` must be usable — exercise
        // `makePublisher` the same way the real session does, proving it doesn't throw.
        args.makePublisher(RESOLVED_BCDEV, RESOLVED_BCDEV.serverInstance);
        return fakeSession;
      },
    });
    expect(startCalls).toBe(1);
    expect(result.envSession).toBe(fakeSession);
    expect(result.effectiveConfig.bcdev).toBe(RESOLVED_BCDEV);
    expect(result.deploy).toBeDefined();

    // Downstream seams (buildBackend/leaseSessionFor/resourceIdentityFor in cli.ts) read
    // `effectiveConfig`, not the raw `configFile`. None of them take `startSession` as an
    // argument, so by construction they cannot re-trigger provisioning — there is nothing further
    // to assert about `startCalls` after calling them (Minor 8, Task 7 review: a trailing
    // `expect(startCalls).toBe(1)` here could never go red no matter what these three functions
    // did, and was deleted). What this DOES still prove: none of the three throw when fed
    // `effectiveConfig`. The exactly-once guarantee itself is already pinned by the
    // `expect(startCalls).toBe(1)` directly above, right after `resolveEnvToolSession` returns.
    validateBcDevConfig(result.effectiveConfig.bcdev);
    leaseSessionFor(RUN_CONFIG_BCDEV, result.effectiveConfig);
    resourceIdentityFor(RUN_CONFIG_BCDEV, result.effectiveConfig);
  });

  it("validates the envTool config BEFORE ever starting a session", async () => {
    let startCalls = 0;
    const configFile: LethalConfigFile = {
      bcdev: BCDEV_RAW,
      // `resolve` is required by `validateEnvToolConfig` — omitting it must fail validation
      // before `startSession` is ever reached, since `startEnvToolSession` itself does not
      // re-validate and trusts this ordering.
      envTool: { toolPath: "tool.exe", publish: { command: ["publish"] } },
    };
    await expect(
      resolveEnvToolSession(RUN_CONFIG_BCDEV, configFile, "run-1", {
        startSession: async () => {
          startCalls++;
          throw new Error("must not be called on an invalid config");
        },
      }),
    ).rejects.toThrow(EnvToolError);
    expect(startCalls).toBe(0);
  });

  it("the raw pre-resolution bcdev section cannot satisfy validateBcDevConfig; the resolved effectiveConfig can", async () => {
    // Task 7's own hazard: a naive port could pass the RAW `configFile` (missing
    // server/serverInstance/username/password, which only the env tool supplies) to
    // leaseSessionFor/resourceIdentityFor/buildBackend instead of the resolved one.
    expect(() => validateBcDevConfig(BCDEV_RAW)).toThrow(/missing required field/);

    const configFile: LethalConfigFile = { bcdev: BCDEV_RAW, envTool: resolveModeCfg("env-4711") };
    const fakeSession: EnvToolSession = {
      bcdev: RESOLVED_BCDEV,
      envId: RESOLVED_BCDEV.serverInstance,
      publishTestApps: async () => {},
      publishApps: [],
      async teardown() {
        return undefined;
      },
    };
    const { effectiveConfig } = await resolveEnvToolSession(RUN_CONFIG_BCDEV, configFile, "run-1", {
      startSession: async () => fakeSession,
    });
    expect(() => validateBcDevConfig(effectiveConfig.bcdev)).not.toThrow();
    expect(resourceIdentityFor(RUN_CONFIG_BCDEV, effectiveConfig)).toEqual({
      resourceServer: RESOLVED_BCDEV.server,
      resourceServerInstance: RESOLVED_BCDEV.serverInstance,
    });
    expect(leaseSessionFor(RUN_CONFIG_BCDEV, effectiveConfig).lease).toBeDefined();
  });

  // Red-check target 2 (see task-7-report.md): a config-supplied (non-created) environment must
  // never be deleted at teardown. This exercises the REAL `startEnvToolSession` (only the spawn
  // and harness-verify are faked) through Task 7's own wrapper, not a mock of it — a wiring bug
  // that fed the wrong `keepEnv`/inverted the created/config-supplied distinction would surface
  // here, not just in Task 6's own unit tests.
  it("never deletes a config-supplied (non-created) environment, via the CLI wiring", async () => {
    const envId = "env-configured";
    const calls: string[][] = [];
    const configFile: LethalConfigFile = { bcdev: BCDEV_RAW, envTool: resolveModeCfg(envId) };
    const result = await resolveEnvToolSession(RUN_CONFIG_BCDEV, configFile, "run-1", {
      makeClient: (cfg) =>
        new EnvToolClient(cfg, {
          spawn: async (argv) => {
            calls.push([...argv]);
            return fakeSpawn(envId)(argv);
          },
        }),
      verifyHarness: async () => {},
    });
    expect(result.envSession?.createdEnvId).toBeUndefined();
    await result.envSession?.teardown({ keepEnv: false, quarantined: false });
    expect(calls.some((c) => c.includes("delete"))).toBe(false);
  });

  // Task 4's carried-forward requirement: the batch-artifact publisher (`buildBackend`) and the
  // control-app/publishApps publisher (`startEnvToolSession`'s own `makePublisher`) must derive
  // `serializerKey` identically, or per-environment publish serialization silently stops working.
  // Proven behaviorally, not by comparing strings: two publishers built the way each call site
  // actually builds them (same `deploy.client`/`deploy.publishBlock`, same resolved bcdev section)
  // must serialize against each other — a shared in-flight counter across BOTH must never exceed 1.
  it("both publisher constructions for one environment serialize against each other (identical serializerKey)", async () => {
    const envId = `env-${Math.random().toString(36).slice(2)}`;
    const counter = { current: 0, max: 0 };
    const configFile: LethalConfigFile = { bcdev: BCDEV_RAW, envTool: resolveModeCfg(envId) };
    const result = await resolveEnvToolSession(RUN_CONFIG_BCDEV, configFile, "run-1", {
      makeClient: (cfg) =>
        new EnvToolClient(cfg, {
          spawn: async (argv) => {
            const line = argv.join(" ");
            if (line.includes("publish")) {
              counter.current++;
              counter.max = Math.max(counter.max, counter.current);
              await new Promise((resolve) => setTimeout(resolve, 15));
              counter.current--;
              return { exitCode: 0, stdout: "{}", stderr: "" };
            }
            return fakeSpawn(envId)(argv);
          },
        }),
      verifyHarness: async () => {},
    });
    const { envSession, deploy, effectiveConfig } = result;
    if (envSession === undefined || deploy === undefined) {
      throw new Error("expected a resolved env-tool session");
    }
    // Publisher A: exactly what `buildBackend` constructs for the batch-artifact deployer — via
    // `deployerFor`, the SAME function `buildBackend` itself calls (Minor 7, Task 7 review: this
    // test used to call `makeEnvToolPublisher` directly for BOTH publishers, which only proved
    // that function deterministic and would have stayed green even if `buildBackend` inlined a
    // divergent `serializerKey` — the exact regression this test claims to guard). `deployerFor`
    // is given an `envToolDeploy`, so it always takes the env-tool branch and the (unused in that
    // branch) `altoolPath` argument is a placeholder.
    const resolvedForBuildBackend = validateBcDevConfig(effectiveConfig.bcdev);
    const publisherA = deployerFor(
      resolvedForBuildBackend,
      "unused-altool-path",
      deploy,
    ) as EnvToolPublisher;
    // Publisher B: exactly what `startEnvToolSession`'s own `makePublisher` callback builds (same
    // recipe — reconstructed here since the session's internal instance was already used and
    // never returned).
    const publisherB = makeEnvToolPublisher(
      deploy.client,
      deploy.publishBlock,
      deploy.envId,
      envSession.bcdev,
    );

    // `publishFile` reads real bytes off disk (to hash and log) — point both calls at this test
    // file itself, which always exists, rather than a fictitious path.
    const realFile = import.meta.path;
    await Promise.all([publisherA.publishFile(realFile), publisherB.publishFile(realFile)]);
    expect(counter.max).toBe(1);
  });

  // Final review item 2: `makeEnvToolPublisher` used to derive `envId` from `bcdev.serverInstance`,
  // which only coincidentally equals the real envId when `serverInstance` is itself derived from
  // `baseUrl`'s first path segment AND that segment happens to be the envId. Neither holds for a
  // portal whose URL is `https://host/tenants/{envId}` — fixtures/README.md's own worked example
  // of the failure mode — where `serverInstance` derives to `"tenants"`. The publish command must
  // still target the real, resolved envId.
  it("threads the actual resolved envId to the publish command, not bcdev.serverInstance derived from an unrelated URL segment", async () => {
    const envId = "env-4711";
    const calls: string[][] = [];
    const configFile: LethalConfigFile = { bcdev: BCDEV_RAW, envTool: resolveModeCfg(envId) };
    const result = await resolveEnvToolSession(RUN_CONFIG_BCDEV, configFile, "run-1", {
      makeClient: (cfg) =>
        new EnvToolClient(cfg, {
          spawn: async (argv) => {
            calls.push([...argv]);
            const line = argv.join(" ");
            if (line.includes("env get")) {
              // First path segment is "tenants", not the envId — exactly the case
              // fixtures/README.md calls out by name.
              return { exitCode: 0, stdout: `{"url":"https://host/tenants/${envId}"}`, stderr: "" };
            }
            return fakeSpawn(envId)(argv);
          },
        }),
      verifyHarness: async () => {},
    });
    const { envSession, deploy } = result;
    if (envSession === undefined || deploy === undefined) {
      throw new Error("expected a resolved env-tool session");
    }
    expect(envSession.bcdev.serverInstance).toBe("tenants");
    expect(envSession.envId).toBe(envId);
    expect(deploy.envId).toBe(envId);

    const publisher = makeEnvToolPublisher(
      deploy.client,
      deploy.publishBlock,
      deploy.envId,
      envSession.bcdev,
    );
    calls.length = 0; // isolate the argv this publish call itself produces
    await publisher.publishFile(import.meta.path);
    const publishCall = calls.find((c) => c.includes("publish"));
    expect(publishCall).toBeDefined();
    expect(publishCall).toContain(envId);
    expect(publishCall).not.toContain("tenants");
  });
});

// ————————————————————————————————————————————————————————————————————————
// Task 7 review, Important 1 + 2 — `withEnvTeardown`: the core mechanism that (1) tears down
// `envSession` no matter how `body` settles (a `buildBackend` failure must not leak a real,
// possibly-billed environment), and (2) never lets a REJECTING `teardown` replace `body`'s own
// report or thrown error (a `deleteEnv` block naming an unsuppliable placeholder like `{appFile}`
// makes `env-tool-session.ts`'s own `teardown` reject even after it already caught its own
// `client.run` failure — see that file's doc comment).
// ————————————————————————————————————————————————————————————————————————

const FAKE_REPORT: SessionReport = {
  schemaVersion: 2,
  validity: {
    reliability: "full",
    caveats: [],
    scoreDescribes: "test fixture",
    baselineTests: { total: 0, failing: 0 },
    scoredMutants: { scored: 0, recorded: 0 },
    executionContexts: [
      {
        runner: "fenced",
        guiAllowed: false,
        clientType: "ODataV4",
        basis: "test fixture",
        verdictCount: 0,
      },
    ],
  },
  survivorsByProcedure: [],
  testFiles: {},
  backend: "fake",
  authoritative: true,
  baselineGreen: true,
  batches: 1,
  counts: {
    killed: 0,
    survived: 0,
    noCoverage: 0,
    timeoutKilled: 0,
    knownSurvivors: 0,
    unstable: 0,
    errors: 0,
    deadlineExceeded: 0,
  },
  mutationScore: null,
  mutants: [],
  unsupportedTests: [],
  notInstrumented: { totalFiles: 0, fileCount: 0, siteCount: 0, files: [] },
  declarativeSites: { siteCount: 0, fileCount: 0, files: [] },
  timings: {
    totalMs: 0,
    generateMutationSetMs: 0,
    deployMs: 0,
    baselineMs: 0,
    mutantsMs: 0,
    perMutant: { count: 0, meanMs: 0, medianMs: 0, p95Ms: 0, maxMs: 0 },
  },
  preprocessorSymbols: [],
  unplaceableCount: 0,
  unplaceableMutants: [],
  untargetedTriggerCount: 0,
};

const QUARANTINED_FAKE_REPORT: SessionReport = {
  ...FAKE_REPORT,
  quarantined: { reason: "test: in-flight-unknown" },
};

describe("withEnvTeardown", () => {
  it("Important 1: tears down even when body throws (e.g. buildBackend failing)", async () => {
    const teardownCalls: Array<{ keepEnv: boolean; quarantined: boolean }> = [];
    const envSession: EnvToolSession = {
      bcdev: RESOLVED_BCDEV,
      envId: RESOLVED_BCDEV.serverInstance,
      createdEnvId: "env-created",
      publishTestApps: async () => {},
      publishApps: [],
      async teardown(opts) {
        teardownCalls.push(opts);
        return undefined;
      },
    };
    const bodyErr = new Error("could not locate alc.exe/altool.exe");
    await expect(
      withEnvTeardown(envSession, false, async () => {
        throw bodyErr;
      }),
    ).rejects.toBe(bodyErr);
    expect(teardownCalls).toEqual([{ keepEnv: false, quarantined: false }]);
  });

  it("is a no-op when there is no env-tool session (al-runner / bcdev without envTool)", async () => {
    const result = await withEnvTeardown(undefined, false, async () => FAKE_REPORT);
    expect(result).toBe(FAKE_REPORT);
  });

  it("Important 2: a rejecting teardown does not replace the body's report (exit code stays intact)", async () => {
    const warnCalls: unknown[][] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnCalls.push(args);
    };
    try {
      const envSession: EnvToolSession = {
        bcdev: RESOLVED_BCDEV,
        envId: RESOLVED_BCDEV.serverInstance,
        createdEnvId: "env-created",
        publishTestApps: async () => {},
        publishApps: [],
        async teardown() {
          // Mirrors env-tool-session.ts's own failure mode: `deleteEnv` names `{appFile}`, which
          // `renderCommand` cannot supply at teardown time.
          throw new EnvToolError(
            "envTool: no value available for placeholder {appFile} while building deleteEnv",
          );
        },
      };
      const result = await withEnvTeardown(envSession, false, async () => FAKE_REPORT);
      expect(result).toBe(FAKE_REPORT);
    } finally {
      console.warn = originalWarn;
    }
    expect(warnCalls.some((args) => String(args[0]).includes("teardown failed"))).toBe(true);
  });

  it("Important 2: a rejecting teardown does not replace the body's own thrown error", async () => {
    const envSession: EnvToolSession = {
      bcdev: RESOLVED_BCDEV,
      envId: RESOLVED_BCDEV.serverInstance,
      createdEnvId: "env-created",
      publishTestApps: async () => {},
      publishApps: [],
      async teardown() {
        throw new Error("deleteEnv boom");
      },
    };
    const bodyErr = new Error("runSession blew up");
    await expect(
      withEnvTeardown(envSession, false, async () => {
        throw bodyErr;
      }),
    ).rejects.toBe(bodyErr);
  });
});

// ————————————————————————————————————————————————————————————————————————
// Task 7 review, Important 1 + 3 + Minor 6 — `runFromCli`'s own wiring: proves the fixes actually
// reach the real entry point (not just `withEnvTeardown` in isolation). `resolveEnvToolSession` and
// `buildBackend` are injected so these run without a real environment tool or a real alc/altool
// install; `loadLethalConfigFile` still reads a REAL (minimal, empty) file since it isn't
// injectable — its content is irrelevant once `resolveEnvToolSession` is replaced.
// ————————————————————————————————————————————————————————————————————————
// ————————————————————————————————————————————————————————————————————————
// R3 review: `validateSelectorIdsForProject` must run BEFORE `resolveEnvToolSession` —
// `resolveEnvToolSession` can provision a real, billed Layer-6C environment (`startEnvToolSession`
// in create-mode), so a bad selector id should fail in milliseconds, not after that environment
// already exists. Asserted with a call-order counter on fakes for both, per this project's "assert
// phase ordering with call counters on stateful fakes, never wall-clock timing" convention — NOT
// by timing anything.
// ————————————————————————————————————————————————————————————————————————
describe("runFromCli (R3 review — id validation runs before env-tool provisioning)", () => {
  it("calls validateSelectorIdsForProject before resolveEnvToolSession", async () => {
    const configPath = await writeTempConfig();
    const parsed: RunCliConfig = { ...RUN_CONFIG_BCDEV, configPath };
    const calls: string[] = [];
    await expect(
      runFromCli(parsed, {
        validateSelectorIdsForProject: async () => {
          calls.push("validateSelectorIdsForProject");
        },
        resolveEnvToolSession: async () => {
          calls.push("resolveEnvToolSession");
          return { effectiveConfig: {} };
        },
        buildBackend: async () => {
          calls.push("buildBackend");
          throw new Error("stop before a real backend build");
        },
      }),
    ).rejects.toThrow("stop before a real backend build");
    expect(calls).toEqual([
      "validateSelectorIdsForProject",
      "resolveEnvToolSession",
      "buildBackend",
    ]);
  });

  it("a rejecting validateSelectorIdsForProject aborts before resolveEnvToolSession ever runs", async () => {
    const configPath = await writeTempConfig();
    const parsed: RunCliConfig = { ...RUN_CONFIG_BCDEV, configPath };
    const calls: string[] = [];
    const idErr = new Error("selector id out of range: selectorId = 1 falls outside...");
    await expect(
      runFromCli(parsed, {
        validateSelectorIdsForProject: async () => {
          calls.push("validateSelectorIdsForProject");
          throw idErr;
        },
        resolveEnvToolSession: async () => {
          calls.push("resolveEnvToolSession");
          return { effectiveConfig: {} };
        },
      }),
    ).rejects.toBe(idErr);
    // The whole point: resolveEnvToolSession (and therefore any real environment provisioning)
    // never runs at all once id validation has already failed.
    expect(calls).toEqual(["validateSelectorIdsForProject"]);
  });
});

describe("runFromCli (Task 7 review wiring)", () => {
  it("Important 1: a buildBackend failure still tears down an env-tool-provisioned environment", async () => {
    const configPath = await writeTempConfig();
    const teardownCalls: Array<{ keepEnv: boolean; quarantined: boolean }> = [];
    const fakeSession: EnvToolSession = {
      bcdev: RESOLVED_BCDEV,
      envId: RESOLVED_BCDEV.serverInstance,
      createdEnvId: "env-created",
      publishTestApps: async () => {},
      publishApps: [],
      async teardown(opts) {
        teardownCalls.push(opts);
        return undefined;
      },
    };
    const parsed: RunCliConfig = { ...RUN_CONFIG_BCDEV, configPath };
    const buildErr = new Error(
      "could not locate alc.exe/altool.exe under the AL Language VS Code extension install",
    );
    await expect(
      runFromCli(parsed, {
        // R3 review: `runFromCli` now runs `validateSelectorIdsForProject` before
        // `resolveEnvToolSession` — faked here (a no-op) since `RUN_CONFIG_BCDEV.projectDir`
        // ("C:/proj") has no real app.json for the real one to read.
        validateSelectorIdsForProject: async () => {},
        resolveEnvToolSession: async () => ({
          effectiveConfig: {},
          envSession: fakeSession,
        }),
        buildBackend: async () => {
          throw buildErr;
        },
      }),
    ).rejects.toBe(buildErr);
    expect(teardownCalls).toEqual([{ keepEnv: false, quarantined: false }]);
  });

  it("Important 2: teardown rejecting after a buildBackend failure surfaces the ORIGINAL error, not teardown's", async () => {
    const configPath = await writeTempConfig();
    const fakeSession: EnvToolSession = {
      bcdev: RESOLVED_BCDEV,
      envId: RESOLVED_BCDEV.serverInstance,
      createdEnvId: "env-created",
      publishTestApps: async () => {},
      publishApps: [],
      async teardown() {
        throw new EnvToolError("envTool: no value available for placeholder {appFile}");
      },
    };
    const parsed: RunCliConfig = { ...RUN_CONFIG_BCDEV, configPath };
    const buildErr = new Error("could not locate alc.exe/altool.exe");
    await expect(
      runFromCli(parsed, {
        validateSelectorIdsForProject: async () => {},
        resolveEnvToolSession: async () => ({
          effectiveConfig: {},
          envSession: fakeSession,
        }),
        buildBackend: async () => {
          throw buildErr;
        },
      }),
    ).rejects.toBe(buildErr);
  });

  it("Minor 6: --keep-env with bcdev but no envTool section warns instead of a silent no-op", async () => {
    const configPath = await writeTempConfig();
    const parsed: RunCliConfig = { ...RUN_CONFIG_BCDEV, configPath, keepEnv: true };
    const warnCalls: unknown[][] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnCalls.push(args);
    };
    try {
      // The REAL `resolveEnvToolSession` runs here (not injected) — `{}` has no `bcdev`/`envTool`
      // section, so it takes the no-op path (`envSession` undefined) exactly like a real bcdev
      // config with no `envTool` section would. `buildBackend` is injected to stop the run before
      // it needs a real alc/altool install — this test is only about the warning.
      await expect(
        runFromCli(parsed, {
          validateSelectorIdsForProject: async () => {},
          buildBackend: async () => {
            throw new Error("stop before a real backend build");
          },
        }),
      ).rejects.toThrow("stop before a real backend build");
    } finally {
      console.warn = originalWarn;
    }
    expect(warnCalls.some((args) => String(args[0]).includes("--keep-env has no effect"))).toBe(
      true,
    );
  });

  // Task 7 review, wave 2: the restructure that fixed Important 1 introduced a new bug — a
  // `return await runSession(...)` directly inside the `try` whose `finally` calls
  // `store.close()`/`backend.close()`. Per JS `try/finally` semantics, a throw from `finally`
  // silently DISCARDS the `try`'s pending return value. `report = await runSession(...)` (a local,
  // captured BEFORE the `finally` runs) plus non-fatal, warn-only cleanup closes both holes. Uses a
  // REAL `ResultsStore(":memory:")`/`AlRunnerBackend`, monkey-patching their own `close()` methods
  // to fail — exactly how the coordinator's own re-review verified the defect — rather than fully
  // fake objects, so the `instanceof` checks in `runFromCli`'s cleanup actually engage.
  it("wave 2: a quarantined report survives a store.close() failure, and teardown still sees quarantined:true", async () => {
    const configPath = await writeTempConfig();
    const teardownCalls: Array<{ keepEnv: boolean; quarantined: boolean }> = [];
    const fakeSession: EnvToolSession = {
      bcdev: RESOLVED_BCDEV,
      envId: RESOLVED_BCDEV.serverInstance,
      createdEnvId: "env-created",
      publishTestApps: async () => {},
      publishApps: [],
      async teardown(opts) {
        teardownCalls.push(opts);
        return undefined;
      },
    };
    // al-runner-v3 (not bcdev): `resourceIdentityFor`/`leaseSessionFor` are no-ops for it, so
    // this doesn't ALSO need a real/fake `bcdev` config section just to reach `runTheSession` — the
    // point of this test is purely the store/backend cleanup-vs-return-value ordering, which is
    // identical for either backend kind. (R654: was the retired .NET al-runner.)
    const parsed: RunCliConfig = {
      ...RUN_CONFIG_BCDEV,
      backendKind: "al-runner-v3",
      configPath,
      dbPath: ":memory:",
    };
    const originalClose = ResultsStore.prototype.close;
    ResultsStore.prototype.close = () => {
      throw new Error("store.close boom");
    };
    try {
      const result = await runFromCli(parsed, {
        validateSelectorIdsForProject: async () => {},
        resolveEnvToolSession: async () => ({
          effectiveConfig: {},
          envSession: fakeSession,
        }),
        buildBackend: async () => ({}) as ExecutionBackend,
        runSession: async () => QUARANTINED_FAKE_REPORT,
      });
      expect(result).toBe(QUARANTINED_FAKE_REPORT);
    } finally {
      ResultsStore.prototype.close = originalClose;
    }
    // Asserted via the teardown spy's actual arguments — not inferred from the resolved report —
    // since the whole point is that a `store.close()` failure must not make `quarantined` look
    // `false` to `envSession.teardown` (which would delete the environment the quarantine exists
    // to preserve).
    expect(teardownCalls).toEqual([{ keepEnv: false, quarantined: true }]);
  });

  // R654: the backend whose close fails is a bcdev one now (runFromCli closes only that kind since
  // the .NET al-runner retired), built over the real prototype so the `instanceof` check engages.
  it("wave 2: a normal report survives a backend.close() failure", async () => {
    const configPath = await writeTempConfig();
    const parsed: RunCliConfig = {
      ...RUN_CONFIG_BCDEV,
      backendKind: "bcdev",
      configPath,
      dbPath: ":memory:",
    };
    const originalClose = BcDevMcpBackend.prototype.close;
    let closes = 0;
    BcDevMcpBackend.prototype.close = async () => {
      closes += 1;
      throw new Error("backend.close boom");
    };
    try {
      const result = await runFromCli(parsed, {
        validateSelectorIdsForProject: async () => {},
        resolveEnvToolSession: async () => ({ effectiveConfig: { bcdev: RESOLVED_BCDEV } }),
        buildBackend: async () => Object.create(BcDevMcpBackend.prototype) as BcDevMcpBackend,
        runSession: async () => FAKE_REPORT,
      });
      expect(result).toBe(FAKE_REPORT);
      // Non-vacuous: the failing close was really reached.
      expect(closes).toBe(1);
    } finally {
      BcDevMcpBackend.prototype.close = originalClose;
    }
  });
});

// R775: `lethal run` closed only a bcdev backend, so a v3 run never shut its serve daemon down,
// never removed `<instrumentedDir>/cov`, and never printed the serve-entries counters line.
describe("R775: runFromCli closes the al-runner-v3 backend", () => {
  const v3Parsed = async (): Promise<RunCliConfig> => ({
    ...RUN_CONFIG_BCDEV,
    backendKind: "al-runner-v3",
    configPath: await writeTempConfig(),
    dbPath: ":memory:",
  });
  const noEnv = async () => ({ effectiveConfig: {} });

  /** A v3 backend over the real prototype whose `close` only counts (and may throw). */
  async function countingClose<T>(
    fail: boolean,
    body: (b: AlRunnerV3Backend) => Promise<T>,
  ): Promise<{ closes: number; out: T }> {
    const original = AlRunnerV3Backend.prototype.close;
    let closes = 0;
    AlRunnerV3Backend.prototype.close = async () => {
      closes += 1;
      if (fail) throw new Error("v3 close boom");
    };
    try {
      const out = await body(Object.create(AlRunnerV3Backend.prototype) as AlRunnerV3Backend);
      return { closes, out };
    } finally {
      AlRunnerV3Backend.prototype.close = original;
    }
  }

  it("closes it after a run that succeeds", async () => {
    const parsed = await v3Parsed();
    const { closes, out } = await countingClose(false, (b) =>
      runFromCli(parsed, {
        validateSelectorIdsForProject: async () => {},
        resolveEnvToolSession: noEnv,
        buildBackend: async () => b,
        runSession: async () => FAKE_REPORT,
      }),
    );
    expect(out).toBe(FAKE_REPORT);
    expect(closes).toBe(1);
  });

  it("closes it after a run that throws, and a failing close never replaces the run's error", async () => {
    const parsed = await v3Parsed();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { closes, out } = await countingClose(true, (b) =>
        runFromCli(parsed, {
          validateSelectorIdsForProject: async () => {},
          resolveEnvToolSession: noEnv,
          buildBackend: async () => b,
          runSession: async () => {
            throw new Error("run boom");
          },
        }).then(
          () => "resolved",
          (e: unknown) => (e instanceof Error ? e.message : String(e)),
        ),
      );
      expect(out).toBe("run boom");
      expect(closes).toBe(1);
      expect(warn.mock.calls.some((a) => String(a[0]).includes("v3 close boom"))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  // R786: the serve-entries default met a warm-up row R612 refuses by name; the session is run again
  // on a NEW one-shot backend, and the first backend is closed before the second is built.
  it("R786: a serve warm-up fallback closes the first backend, then re-runs on a new one that is told why", async () => {
    const parsed = await v3Parsed();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const log: string[] = [];
    const builds: unknown[] = [];
    let sessions = 0;
    const original = AlRunnerV3Backend.prototype.close;
    AlRunnerV3Backend.prototype.close = async () => {
      log.push("close");
    };
    try {
      const out = await runFromCli(parsed, {
        validateSelectorIdsForProject: async () => {},
        resolveEnvToolSession: noEnv,
        buildBackend: async (_p, _c, _s, _d, deps) => {
          builds.push(deps);
          log.push("build");
          return Object.create(AlRunnerV3Backend.prototype) as AlRunnerV3Backend;
        },
        runSession: async () => {
          sessions += 1;
          log.push("session");
          if (sessions === 1)
            throw new AlRunnerV3ServeFallbackWarmupError("Codeunit1.T", "Company");
          return FAKE_REPORT;
        },
      });
      expect(out).toBe(FAKE_REPORT);
      expect(log).toEqual(["build", "session", "close", "build", "session", "close"]);
      expect(builds).toEqual([{}, { alRunnerServeFallbackWarmup: "Codeunit1.T: Company" }]);
    } finally {
      AlRunnerV3Backend.prototype.close = original;
      warn.mockRestore();
    }
  });

  // R1018 (coord PR-12): each attempt's backend resolved the `current` link itself, so a link moved
  // between the warm-up and the one-shot retry ran another build (PR-06: a184cfc79, then 5a58a0f16).
  it("R1018: a link moved between the attempts: both get the build the run resolved first; with no move, unchanged", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lethal-r1018-"));
    try {
      const a = join(dir, "build-a");
      const b = join(dir, "build-b");
      await mkdir(a);
      await mkdir(b);
      await writeFile(join(a, "al-runner"), "a");
      await writeFile(join(b, "al-runner"), "b");
      for (const move of [true, false]) {
        const link = join(dir, `current-${move}`);
        await symlink(a, link);
        const parsed = await v3Parsed();
        const warn = spyOn(console, "warn").mockImplementation(() => {});
        const paths: unknown[] = [];
        let sessions = 0;
        const original = AlRunnerV3Backend.prototype.close;
        AlRunnerV3Backend.prototype.close = async () => {};
        try {
          await runFromCli(parsed, {
            validateSelectorIdsForProject: async () => {},
            resolveEnvToolSession: async () => ({
              // PR-182: the recheck is on by default and this stub is not a full section; the test is about the link.
              effectiveConfig: {
                alRunnerV3: { path: join(link, "al-runner"), recheckWithheldKills: false },
              },
            }),
            buildBackend: async (_p, c) => {
              paths.push((c.alRunnerV3 as { path?: string } | undefined)?.path);
              if (move && paths.length === 1) {
                await unlink(link);
                await symlink(b, link); // the daily update moved `current`
              }
              return Object.create(AlRunnerV3Backend.prototype) as AlRunnerV3Backend;
            },
            runSession: async () => {
              sessions += 1;
              if (sessions === 1)
                throw new AlRunnerV3ServeFallbackWarmupError("Codeunit1.T", "Company");
              return FAKE_REPORT;
            },
          });
          // red without the pin: the retry's backend got the link, which now names build-b
          const first = await realpath(join(a, "al-runner"));
          expect([move, paths]).toEqual([move, [first, first]]);
        } finally {
          AlRunnerV3Backend.prototype.close = original;
          warn.mockRestore();
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // R1018 (review): the pin touches only a v3 run's string path; a bad path is left for validation to
  // refuse by name, never replaced by the default build.
  it("R1018: pinV3Binary leaves a bad path, another backend and a missing section unchanged", async () => {
    const parsed = await v3Parsed();
    for (const bad of ["", 7, false, null]) {
      const c = { alRunnerV3: { path: bad } } as unknown as LethalConfigFile;
      expect([bad, pinV3Binary(parsed, c)]).toEqual([bad, c]);
    }
    const bc = { alRunnerV3: { path: "/x/al-runner" } } as unknown as LethalConfigFile;
    expect(pinV3Binary({ ...parsed, backendKind: "bcdev" }, bc)).toBe(bc);
    const none = {} as LethalConfigFile;
    expect(pinV3Binary(parsed, none)).toBe(none);
  });

  it("R786: --workers > 1 plus a fallback is refused by name BEFORE a second backend is built", async () => {
    const parsed = { ...(await v3Parsed()), workers: 3 };
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    let builds = 0;
    try {
      const err = await runFromCli(parsed, {
        validateSelectorIdsForProject: async () => {},
        resolveEnvToolSession: noEnv,
        buildBackend: async () => {
          builds += 1;
          return {} as ExecutionBackend;
        },
        runSession: async () => {
          throw new AlRunnerV3ServeFallbackWarmupError("Codeunit1.T", "Company");
        },
      }).catch((e: unknown) => e);
      expect(String(err)).toContain("al-runner-v3-workers-refused");
      expect(String(err)).toContain("Codeunit1.T: Company");
      expect(builds).toBe(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("R786: any other error of the first session is not re-run", async () => {
    const parsed = await v3Parsed();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    let builds = 0;
    try {
      const err = await runFromCli(parsed, {
        validateSelectorIdsForProject: async () => {},
        resolveEnvToolSession: noEnv,
        buildBackend: async () => {
          builds += 1;
          return {} as ExecutionBackend;
        },
        runSession: async () => {
          throw new Error("some other failure");
        },
      }).catch((e: unknown) => e);
      expect(String(err)).toContain("some other failure");
      expect(builds).toBe(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("a real serve-entries backend's close prints the counters line and removes cov/", async () => {
    const parsed = await v3Parsed();
    const root = await mkdtemp(join(tmpdir(), "r775-"));
    const instrumentedDir = join(root, "scratch");
    await mkdir(join(instrumentedDir, "cov"), { recursive: true });
    const b = new AlRunnerV3Backend(
      {
        alRunnerPath: "/fake/al-runner",
        environmentChoice: { value: "saas", source: "config" },
        instrumentedDir,
        testDir: join(root, "test"),
        packagesDir: join(root, "deps"),
        bcVersion: "28.0.46665.47126",
        selectorObjectId: 50001,
        alcPath: "/fake/alc",
        coverage: "none",
        transport: "serve-entries",
        transportSource: "explicit",
      },
      async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    );
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await runFromCli(parsed, {
        validateSelectorIdsForProject: async () => {},
        resolveEnvToolSession: noEnv,
        buildBackend: async () => b,
        runSession: async () => FAKE_REPORT,
      });
      expect(
        warn.mock.calls.some((a) => String(a[0]).includes("al-runner-v3 serve-entries (R635)")),
      ).toBe(true);
      expect(existsSync(join(instrumentedDir, "cov"))).toBe(false);
    } finally {
      warn.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("runFromCli owns its scratch folder from mkdtemp on (R360 I2)", () => {
  /** `lethal-XXXXXX` folders in this test process's private temp folder (the R358 preload). */
  const runFolders = () =>
    new Set(readdirSync(tmpdir()).filter((e) => /^lethal-[A-Za-z0-9]{6}$/.test(e)));
  // R654: was an unused `AlRunnerBackend`; runSession is stubbed in every case below.
  const alRunnerBackend = async () => ({}) as ExecutionBackend;
  async function drive(
    over: Partial<RunCliConfig>,
    deps: Parameters<typeof runFromCli>[1],
  ): Promise<{ made: string[]; warned: string; err: unknown }> {
    const before = runFolders();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    let err: unknown;
    try {
      await runFromCli(
        {
          ...RUN_CONFIG_BCDEV,
          backendKind: "al-runner-v3",
          configPath: await writeTempConfig(),
          dbPath: ":memory:",
          ...over,
        },
        { validateSelectorIdsForProject: async () => {}, buildBackend: alRunnerBackend, ...deps },
      );
    } catch (e) {
      err = e;
    }
    const warned = warn.mock.calls.map((c) => c.join(" ")).join(String.fromCharCode(10));
    warn.mockRestore();
    // Folders this call made that still exist (a kept one), found by difference.
    const made = [...runFolders()].filter((e) => !before.has(e)).map((e) => join(tmpdir(), e));
    return { made, warned, err };
  }

  it("removes the folder after a clean, non-quarantined report", async () => {
    const { made, err } = await drive({}, { runSession: async () => FAKE_REPORT });
    expect(err).toBeUndefined();
    expect(made).toEqual([]);
  });

  it("keeps and names the folder when the report is quarantined", async () => {
    const { made, warned } = await drive({}, { runSession: async () => QUARANTINED_FAKE_REPORT });
    expect(made).toHaveLength(1);
    expect(warned).toContain(`[lethal] kept scratch folder ${made[0]}`);
  });

  it("keeps and names the folder when the session throws", async () => {
    const { made, warned, err } = await drive(
      {},
      {
        runSession: async () => {
          throw new Error("session boom");
        },
      },
    );
    expect((err as Error).message).toBe("session boom");
    expect(made).toHaveLength(1);
    expect(warned).toContain(`[lethal] kept scratch folder ${made[0]}`);
  });

  it("R1425: never says 'kept' of a folder that something else deleted", async () => {
    const before = runFolders();
    let gone = "";
    const { made, warned, err } = await drive(
      {},
      {
        runSession: async () => {
          gone = join(tmpdir(), [...runFolders()].find((e) => !before.has(e)) ?? "none-made");
          await rm(gone, { recursive: true });
          throw new Error("session boom");
        },
      },
    );
    expect((err as Error).message).toBe("session boom");
    expect(made).toEqual([]);
    expect(warned).toContain(`[lethal] the scratch folder ${gone} is GONE: something outside`);
    expect(warned).not.toContain("kept scratch folder");
  });

  it("keeps and names the folder when something throws before the session (env-tool resolve)", async () => {
    const { made, warned, err } = await drive(
      {},
      {
        resolveEnvToolSession: async () => {
          throw new Error("resolve boom");
        },
      },
    );
    expect((err as Error).message).toBe("resolve boom");
    expect(made).toHaveLength(1);
    expect(warned).toContain(`[lethal] kept scratch folder ${made[0]}`);
  });

  it("keeps the folder when its tier has a durable quarantine record, though the report is clean", async () => {
    const quarantineDir = scratch("lethal-r360-q-");
    await new QuarantineStore(quarantineDir).record({
      resourceKey: quarantineResourceKey({
        server: RESOLVED_BCDEV.server,
        serverInstance: RESOLVED_BCDEV.serverInstance,
      }),
      opKind: "publish",
      detail: "left for a recycle",
      recordedAtIso: "2026-09-30T00:00:00.000Z",
    });
    const { made, warned } = await drive(
      { backendKind: "bcdev" },
      {
        quarantineDir,
        resolveEnvToolSession: async () => ({ effectiveConfig: { bcdev: RESOLVED_BCDEV } }),
        runSession: async () => FAKE_REPORT,
      },
    );
    expect(made).toHaveLength(1);
    expect(warned).toContain(`[lethal] kept scratch folder ${made[0]}`);
    // Control: the same bcdev run with no record removes it.
    const clean = await drive(
      { backendKind: "bcdev" },
      {
        quarantineDir: scratch("lethal-r360-q-"),
        resolveEnvToolSession: async () => ({ effectiveConfig: { bcdev: RESOLVED_BCDEV } }),
        runSession: async () => FAKE_REPORT,
      },
    );
    expect(clean.err).toBeUndefined();
    expect(clean.made).toEqual([]);
  });
});

describe("an environment deleted at teardown takes its stored bundles with it (R360 I-1)", () => {
  /** One env-tool run: its own created environment on `server`, a runSession that stores one
   *  bundle under that environment's key the way step 3d does, then the given report. */
  async function envRun(
    dbPath: string,
    server: string,
    opts: { keepEnv?: boolean; report?: SessionReport } = {},
  ): Promise<void> {
    const bcdev = { ...RESOLVED_BCDEV, server };
    const session: EnvToolSession = {
      bcdev,
      envId: bcdev.serverInstance,
      createdEnvId: "created",
      publishTestApps: async () => {},
      publishApps: [],
      // Mirrors the real teardown: "deleted" only when the environment was actually deleted.
      async teardown(o) {
        return o.keepEnv || o.quarantined ? undefined : "deleted";
      },
    };
    await runFromCli(
      {
        ...RUN_CONFIG_BCDEV,
        configPath: await writeTempConfig(),
        dbPath,
        keepEnv: opts.keepEnv ?? false,
      },
      {
        validateSelectorIdsForProject: async () => {},
        quarantineDir: scratch("lethal-r360-q-"),
        resolveEnvToolSession: async () => ({ effectiveConfig: { bcdev }, envSession: session }),
        // R654: was an unused `AlRunnerBackend`; runSession is stubbed.
        buildBackend: async () => ({}) as ExecutionBackend,
        runSession: async (cfg) => {
          const key = quarantineResourceKey({
            server: cfg.resourceServer ?? "",
            serverInstance: cfg.resourceServerInstance ?? "",
          });
          const runId = cfg.store.createRun({
            testScope: [],
            coverageMode: "procedure",
            identityScheme: IDENTITY_SCHEME,
            buildSymbols: [],
            projectPath: "P",
            backend: "bcdev",
            appVersion: "0.0.0.0",
            resourceKey: key,
          });
          cfg.store.recordArtifact(runId, {
            batchIndex: 0,
            appVersion: "1.0.0.1",
            appId: "df1aa9ff-6539-4c86-a9d0-ad702b61ac9a",
            artifactId: randomBytes(16).toString("hex"),
            sha256: "a".repeat(64),
            bundle: tinyBundle(server),
          });
          cfg.store.finishRun(runId, { batchCount: 1, baselineGreen: true });
          return opts.report ?? FAKE_REPORT;
        },
      },
    );
  }
  const bundles = (dbPath: string) => {
    const store = new ResultsStore(dbPath);
    try {
      return (store.db.query("SELECT COUNT(*) AS n FROM installed_bundles").get() as { n: number })
        .n;
    } finally {
      store.close();
    }
  };

  it("two runs that each created and deleted their own environment leave no bundle", async () => {
    const dbPath = testDbPath("r.sqlite");
    await envRun(dbPath, "https://env-one");
    expect(bundles(dbPath)).toBe(0);
    await envRun(dbPath, "https://env-two");
    expect(bundles(dbPath)).toBe(0);
  });

  it("a kept (--keep-env) or quarantined environment keeps its bundle", async () => {
    const dbPath = testDbPath("r.sqlite");
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await envRun(dbPath, "https://env-kept", { keepEnv: true });
      expect(bundles(dbPath)).toBe(1);
      await envRun(dbPath, "https://env-quarantined", { report: QUARANTINED_FAKE_REPORT });
      expect(bundles(dbPath)).toBe(2);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("runFromCli hands the run's own output paths to the session (R363)", () => {
  it("names the resolved --db with its sidecars, --out and --progress-out", async () => {
    const configPath = await writeTempConfig();
    const dir = scratch("lethal-r363-");
    const db = testDbPath("results.db");
    const parsed: RunCliConfig = {
      ...RUN_CONFIG_BCDEV,
      backendKind: "al-runner-v3",
      configPath,
      dbPath: db,
      outPath: join(dir, "report.json"),
      progressOutPath: join(dir, "events.ndjson"),
    };
    let seen: readonly string[] | undefined;
    let seenConfig: string | undefined;
    await runFromCli(parsed, {
      validateSelectorIdsForProject: async () => {},
      // R654: was an unused `AlRunnerBackend`; runSession is stubbed.
      buildBackend: async () => ({}) as ExecutionBackend,
      runSession: async (cfg) => {
        seen = cfg.excludeOutputs;
        seenConfig = cfg.configPath;
        return FAKE_REPORT;
      },
    });
    // R668: the --config file is excluded too (drift), and handed over for the identity rule.
    expect(seen).toEqual([
      db,
      `${db}-wal`,
      `${db}-shm`,
      `${db}-journal`,
      join(dir, "report.json"),
      join(dir, `report.json.partial-${process.pid}`), // R1587: the name it is written under first
      join(dir, "events.ndjson"),
      configPath,
    ]);
    expect(seenConfig).toBe(configPath);
  });
});

// ————————————————————————————————————————————————————————————————————————
// Task 7 review, Important 3 — `buildBackend` must refuse to silently fall back to
// `ContainerDeployer`/altool for a bcdev config that has an `envTool` section configured but was
// not given an env-tool deploy to publish through (the worker-backend loop is the one call site
// that used to omit it).
// ————————————————————————————————————————————————————————————————————————
describe("buildBackend (Important 3 — never silently drop the env-tool publisher)", () => {
  it("throws when bcdev + envTool is configured but no env-tool deploy was supplied", async () => {
    const configFile: LethalConfigFile = {
      bcdev: RESOLVED_BCDEV,
      envTool: resolveModeCfg("env-4711"),
    };
    // Reachable without a real alc/altool install: the check fires before `defaultAlToolPaths()`.
    await expect(buildBackend(RUN_CONFIG_BCDEV, configFile, "C:/scratch")).rejects.toThrow(
      /no env-tool deploy was supplied/,
    );
  });
});

// ————————————————————————————————————————————————————————————————————————
// R21: the env-tool publish path never constructs a `ContainerDeployer`, so altool.exe is
// irrelevant to it — only alc.exe (compilation, which is always local) is genuinely required
// there. `buildBackend`'s "could not locate..." message must name only what the CHOSEN path
// actually uses.
// ————————————————————————————————————————————————————————————————————————
describe("buildBackend (R21 — accurate alc/altool requirement per path)", () => {
  const configFile: LethalConfigFile = {
    bcdev: RESOLVED_BCDEV,
    envTool: resolveModeCfg("env-4711"),
  };
  const deploy = {
    client: new EnvToolClient(resolveModeCfg("env-4711"), {
      spawn: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }),
    }),
    publishBlock: { command: ["publish"] },
    envId: "env-4711",
  };
  const missingAlToolPaths = async () => undefined;

  it("names only alc.exe (not altool.exe) when the env-tool deploy path is taken", async () => {
    await expect(
      buildBackend(RUN_CONFIG_BCDEV, configFile, "C:/scratch", deploy, {
        alToolPaths: missingAlToolPaths,
      }),
    ).rejects.toThrow(/could not locate alc\.exe under/);
    // The differentiator: must not ALSO claim altool.exe is required on this path.
    const err = await buildBackend(RUN_CONFIG_BCDEV, configFile, "C:/scratch", deploy, {
      alToolPaths: missingAlToolPaths,
    }).catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
    expect(err).not.toContain("altool.exe");
  });

  it("still names both alc.exe and altool.exe on the ordinary ContainerDeployer path (no envToolDeploy)", async () => {
    const err = await buildBackend(
      RUN_CONFIG_BCDEV,
      { bcdev: RESOLVED_BCDEV },
      "C:/scratch",
      undefined,
      {
        alToolPaths: missingAlToolPaths,
      },
    ).catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
    expect(err).toContain("alc.exe/altool.exe");
  });
});

// ————————————————————————————————————————————————————————————————————————
// R674 (R18's warning, back): R654 S3 deleted the .NET al-runner's session branch, which printed
// it, so `--backend al-runner-v3` ignored a configured `envTool` section without a word. Warned,
// not refused: a config file is often shared across `--backend` choices.
// ————————————————————————————————————————————————————————————————————————
describe("runFromCli (R674 — envTool configured but ignored under al-runner-v3)", () => {
  async function writeConfigWithEnvTool(): Promise<string> {
    const dir = scratch("lethal-cfgtest-");
    const path = join(dir, "lethal.config.json");
    await writeFile(path, JSON.stringify({ envTool: { toolPath: "tool.exe" } }), "utf8");
    return path;
  }

  // The warning is decided right after the config is read. Each test also pins how its run ENDS
  // (no error on v3; bcdev's later "no bcdev section" refusal), so a throw that came before the
  // check could not make a no-warning test pass by never reaching it.
  async function warningsOf(
    parsed: RunCliConfig,
  ): Promise<{ warnings: string[]; error: string | undefined }> {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    let error: string | undefined;
    try {
      await runFromCli(parsed, {
        validateSelectorIdsForProject: async () => {},
        resolveEnvToolSession: async () => ({ effectiveConfig: {} }),
        // The faked `runSession` never touches the backend, so a stub is enough.
        buildBackend: async () => ({}) as ExecutionBackend,
        runSession: async () => FAKE_REPORT,
      }).catch((e: unknown) => {
        error = e instanceof Error ? e.message : String(e);
      });
      // Captured BEFORE mockRestore(), which clears .mock.calls.
      return { warnings: warnSpy.mock.calls.map((c) => String(c[0])), error };
    } finally {
      warnSpy.mockRestore();
    }
  }

  it("warns, naming the backend, when envTool is configured and --backend al-runner-v3 cannot use it", async () => {
    const { warnings, error } = await warningsOf({
      ...RUN_CONFIG_BCDEV,
      backendKind: "al-runner-v3",
      configPath: await writeConfigWithEnvTool(),
      dbPath: ":memory:",
    });
    expect(error).toBeUndefined();
    expect(
      warnings.some(
        (w) =>
          w.includes("envTool") && w.includes("IGNORED") && w.includes("--backend al-runner-v3"),
      ),
    ).toBe(true);
  });

  it("does not warn under al-runner-v3 when no envTool section is configured", async () => {
    const { warnings, error } = await warningsOf({
      ...RUN_CONFIG_BCDEV,
      backendKind: "al-runner-v3",
      configPath: await writeTempConfig(),
      dbPath: ":memory:",
    });
    expect(error).toBeUndefined();
    expect(warnings.some((w) => w.includes("envTool"))).toBe(false);
  });

  it("does not warn under bcdev, where the envTool section takes effect", async () => {
    const { warnings, error } = await warningsOf({
      ...RUN_CONFIG_BCDEV,
      configPath: await writeConfigWithEnvTool(),
      dbPath: ":memory:",
    });
    // The run ends at bcdev's own later refusal, so the check above it was reached.
    expect(error).toContain('missing the "bcdev" section');
    expect(warnings.some((w) => w.includes("envTool") && w.includes("IGNORED"))).toBe(false);
  });

  // R1450: a run that uses the evidence store says that the slowdown check can miss a slow server.
  it("R1450: a bcdev run that uses replayEvidenceStore says so once; one that only names it does not", async () => {
    const path = join(scratch("lethal-cfgtest-"), "lethal.config.json");
    await writeFile(
      path,
      JSON.stringify({
        bcdev: {
          ...BCDEV_RAW,
          coverageMode: "fenced",
          replayEvidenceStore: "/x/evidence.sqlite",
        },
      }),
      "utf8",
    );
    const run = {
      ...RUN_CONFIG_BCDEV,
      configPath: path,
      dbPath: ":memory:",
      groupRuns: { requestCeilingMs: 420_000 }, // the prune refuses any other
    };
    const said = async () =>
      (await warningsOf(run)).warnings.filter((w) => w.includes("R1450")).length;
    const before = process.env.LETHAL_BC_REACH_PRUNE ?? ""; // empty is read as unset
    try {
      process.env.LETHAL_BC_REACH_PRUNE = "";
      expect(await said()).toBe(0);
      process.env.LETHAL_BC_REACH_PRUNE = "on";
      expect(await said()).toBe(1);
    } finally {
      process.env.LETHAL_BC_REACH_PRUNE = before;
    }
  });
});

// ————————————————————————————————————————————————————————————————————————
// Task 7 review, Important 4 — `coverageMode` (the env-tool fallback for when bc-dev-mcp cannot
// reach the environment) had no `BcDevConfigSection` field and nothing forwarded one, so `"none"`
// could never actually be selected by a `lethal run`. `bcDevBackendConfig` is the pure seam
// `buildBackend` uses to shape `BcDevMcpBackend`'s config — tested directly, mirroring exactly how
// `port` (an existing, working pass-through) is proven.
// ————————————————————————————————————————————————————————————————————————
describe("bcDevBackendConfig (Important 4 — coverageMode config surface)", () => {
  it("forwards coverageMode when present, exactly like port", () => {
    const c: BcDevConfigSection = { ...RESOLVED_BCDEV, port: 7050, coverageMode: "none" };
    const cfg = bcDevBackendConfig(c, "C:/proj");
    expect(cfg.coverageMode).toBe("none");
    expect(cfg.port).toBe(7050);
  });

  it("R1546: the config's company reaches the backend, which names it as a part a run is measured with", async () => {
    const backend = (c: BcDevConfigSection) => new BcDevMcpBackend(bcDevBackendConfig(c, "p"));
    expect(await backend({ ...RESOLVED_BCDEV, company: "B" }).buildTools()).toEqual({
      company: "B",
    });
    const { company: _, ...none } = bcDevBackendConfig(RESOLVED_BCDEV, "p");
    expect(await new BcDevMcpBackend(none).buildTools()).toEqual({ company: null });
  });

  it("omits coverageMode when absent, leaving BcDevMcpBackend's own default in effect", () => {
    const cfg = bcDevBackendConfig(RESOLVED_BCDEV, "C:/proj");
    expect(cfg.coverageMode).toBeUndefined();
    expect("coverageMode" in cfg).toBe(false);
  });

  // R58: the same forwarding, for the mode that actually changes which SESSION measures the green
  // set. A widened union with no config surface reaching it is how `"none"` spent a release
  // unselectable.
  it('forwards coverageMode "fenced" (R58)', () => {
    const c: BcDevConfigSection = { ...RESOLVED_BCDEV, coverageMode: "fenced" };
    expect(bcDevBackendConfig(c, "C:/proj").coverageMode).toBe("fenced");
  });
});

// ————————————————————————————————————————————————————————————————————————
// R43: the compiler BUILD is not interchangeable. Measured 2026-07-27 on Continia Document
// Output: `alc 18` writes OPC part names with single-encoded spaces (`Codeunit%2091572%20...`)
// where `alc 17` double-encodes them (`Codeunit%252091572%2520...`), so BC 28 cannot find the
// parts and refuses the package with "Specified part does not exist in the package." — for any
// project whose source file names contain spaces. With no override, the machine's newest AL
// extension decided which compiler ran, and losing that lottery made a real app unpublishable.
// ————————————————————————————————————————————————————————————————————————
describe("buildBackend (R43 — bcdev.alcPath selects the compiler)", () => {
  const deploy = {
    client: new EnvToolClient(resolveModeCfg("env-4711"), {
      spawn: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }),
    }),
    publishBlock: { command: ["publish"] },
    envId: "env-4711",
  };
  const missingAlToolPaths = async () => undefined;

  it("a configured alcPath satisfies the 'no AL extension installed' gate on the env-tool path", async () => {
    // The gate exists to catch "no AL compiler anywhere". An explicit path IS a compiler, so it
    // must not still refuse — otherwise pinning a compiler would require also installing an
    // extension whose compiler is the wrong one.
    const configFile: LethalConfigFile = {
      bcdev: { ...RESOLVED_BCDEV, alcPath: "C:/pinned/alc.exe" },
      envTool: resolveModeCfg("env-4711"),
    };
    const err = await buildBackend(RUN_CONFIG_BCDEV, configFile, "C:/scratch", deploy, {
      alToolPaths: missingAlToolPaths,
    }).catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
    expect(err).not.toContain("could not locate alc.exe");
  });

  it("without alcPath, a missing AL extension is still refused on the env-tool path", async () => {
    // The counterweight: without it, the test above would pass just as well if the gate had been
    // removed outright rather than made satisfiable.
    const configFile: LethalConfigFile = {
      bcdev: RESOLVED_BCDEV,
      envTool: resolveModeCfg("env-4711"),
    };
    await expect(
      buildBackend(RUN_CONFIG_BCDEV, configFile, "C:/scratch", deploy, {
        alToolPaths: missingAlToolPaths,
      }),
    ).rejects.toThrow(/could not locate alc\.exe under/);
  });

  it("the ContainerDeployer path still refuses alcPath alone — that names a COMPILER, not a publisher", async () => {
    // alcPath names a COMPILER, not a publisher. The non-envTool path publishes with altool, so
    // pinning alc must not wave that requirement through and fail later at publish time instead.
    // R64 moved WHICH message says so (a pinned alc now satisfies the compiler half, leaving the
    // publisher half to report itself) but not the refusal.
    const configFile: LethalConfigFile = {
      bcdev: { ...RESOLVED_BCDEV, alcPath: "C:/pinned/alc.exe" },
    };
    const err = await buildBackend(RUN_CONFIG_BCDEV, configFile, "C:/scratch", undefined, {
      alToolPaths: missingAlToolPaths,
    }).catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
    expect(err).toContain("could not locate altool.exe");
  });
});

// ————————————————————————————————————————————————————————————————————————
// R64: the publish TOOL build is not interchangeable either. The AL extension's bundled altool
// 17.0.2273547 silently ignores BC_SERVER_USERNAME/BC_SERVER_PASSWORD for `publishapp` (its
// `auth login` is AAD-only), while the microsoft.dynamics.businesscentral.development.tools 18.x
// dotnet tool reads them and publishes — so compile and publish must be pinnable independently.
// ————————————————————————————————————————————————————————————————————————
describe("resolveAlToolPaths (R43/R64 — config overrides beat the discovered install)", () => {
  const discovered = { alcPath: "C:/ext/alc.exe", altoolPath: "C:/ext/altool.exe" };

  it("falls back to the discovered install when neither override is set", () => {
    expect(resolveAlToolPaths({}, discovered)).toEqual(discovered);
  });

  it("each override wins over the discovered install, independently", () => {
    // Independence is the point: pinning the compiler must not drag publish onto the same build,
    // and vice versa — that combination (17.x alc + 18.x altool) is the one measured to work.
    expect(resolveAlToolPaths({ altoolPath: "C:/dotnet/al.exe" }, discovered)).toEqual({
      alcPath: "C:/ext/alc.exe",
      altoolPath: "C:/dotnet/al.exe",
    });
    expect(resolveAlToolPaths({ alcPath: "C:/pinned/alc.exe" }, discovered)).toEqual({
      alcPath: "C:/pinned/alc.exe",
      altoolPath: "C:/ext/altool.exe",
    });
  });

  it("reports undefined for a half neither the config nor an install supplies", () => {
    expect(resolveAlToolPaths({ altoolPath: "C:/dotnet/al.exe" }, undefined)).toEqual({
      alcPath: undefined,
      altoolPath: "C:/dotnet/al.exe",
    });
  });
});

describe("buildBackend (R64 — bcdev.altoolPath selects the publisher)", () => {
  const missingAlToolPaths = async () => undefined;

  it("alcPath + altoolPath together satisfy the gate with no AL extension installed", async () => {
    // The whole point of the override pair: a machine with no VS Code AL extension (a CI box, a
    // Linux host driving a container) can name both tools itself. Before this, the container path
    // refused with "install the extension" no matter what the config said.
    const configFile: LethalConfigFile = {
      bcdev: {
        ...RESOLVED_BCDEV,
        alcPath: "C:/pinned/alc.exe",
        altoolPath: "C:/dotnet/al.exe",
      },
    };
    const err = await buildBackend(RUN_CONFIG_BCDEV, configFile, "C:/scratch", undefined, {
      alToolPaths: missingAlToolPaths,
    }).catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
    expect(err).not.toContain("could not locate");
  });

  it("altoolPath alone does not satisfy the compiler half", async () => {
    // Counterweight to the test above: it would pass just as well if the gate had been deleted
    // rather than made satisfiable. Compilation is local on every path, so alc is still required.
    const configFile: LethalConfigFile = {
      bcdev: { ...RESOLVED_BCDEV, altoolPath: "C:/dotnet/al.exe" },
    };
    const err = await buildBackend(RUN_CONFIG_BCDEV, configFile, "C:/scratch", undefined, {
      alToolPaths: missingAlToolPaths,
    }).catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
    expect(err).toContain("could not locate alc.exe/altool.exe");
  });
});

/**
 * R19. Publishing the target's TEST apps moved out of provisioning and under the lease, so a
 * concurrent session cannot swap one mid-run behind the attestation fence (which covers the TARGET
 * artifact only).
 *
 * These pin the WIRING, which is the part that can silently vanish: if the fragment stops being
 * produced, the test apps are never published at all — the R31/R56 staleness class, where a gate
 * happily measures a previously published build. Removing the call site used to change nothing any
 * test could see.
 */
describe("afterLeaseAcquiredFor (R19)", () => {
  it("produces a hook that publishes the test apps", async () => {
    let published = 0;
    const session = {
      bcdev: RESOLVED_BCDEV,
      envId: "env-4711",
      publishTestApps: async () => {
        published += 1;
      },
      teardown: async () => {},
    } as unknown as EnvToolSession;

    const fragment = afterLeaseAcquiredFor(session);
    expect(fragment.afterLeaseAcquired).toBeDefined();
    await fragment.afterLeaseAcquired?.();
    expect(published).toBe(1);
  });

  // R403 phase B: the files the hook publishes travel with it, so `runSession` can check the test
  // app's compiled membership on the build the session RUNS (plan §3(b)).
  it("carries the files the hook publishes", () => {
    const session = {
      bcdev: RESOLVED_BCDEV,
      envId: "env-4711",
      publishTestApps: async () => {},
      publishApps: ["dep.app", "tests.app"],
      teardown: async () => undefined,
    } satisfies EnvToolSession;
    expect(afterLeaseAcquiredFor(session).afterLeaseAcquiredPublishes).toEqual([
      "dep.app",
      "tests.app",
    ]);
  });

  it("produces nothing without an env-tool session — nobody asked LethAL to publish test apps", () => {
    expect(afterLeaseAcquiredFor(undefined)).toEqual({});
  });
});
