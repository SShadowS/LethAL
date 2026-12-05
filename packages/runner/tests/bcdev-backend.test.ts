import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdir, readFile, readdir, rm, stat, utimes } from "node:fs/promises";
import { join } from "node:path";
import { initParser, parseAL, wrapRoot } from "@lethal/engine";
import { ownTimeout } from "@lethal/engine/own-timeout";
import { CONTROL_SELECTOR_FILENAME, emitMutationSelector } from "@lethal/schemata";
import { getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AnySchema } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { z } from "zod";
import { GATE_WARNINGS } from "../itest/gate-expected";
import { AppMethodIndex } from "../src/app-package";
import {
  AlcCompileError,
  ArtifactCompiler,
  ArtifactPrepareError,
  DeploymentError,
  InstalledArtifactError,
  defaultArtifactIo,
  removeWithRetry,
} from "../src/artifact";
import type { ArtifactIo, CompileInput, CompiledArtifact } from "../src/artifact";
import type { BoundArtifact, TestMethodRef } from "../src/backend";
import { hashPackage } from "../src/baseline-snapshot";
import {
  BcDevAloneUnsupportedError,
  NO_RESULT_FOR_METHOD,
  PublishFailedError,
  BcDevMcpBackend as RealBcDevMcpBackend,
  controlLeftoverWarning,
} from "../src/bcdev-backend";
import type { BcDevConfig, BcDevDeployment } from "../src/bcdev-backend";
import { DeploymentVerifier } from "../src/deployment-verifier";
import {
  CONTROL_APP_ID,
  HarnessVerificationError,
  UnfilteredExtensionsQueryError,
} from "../src/harness";
import type { HarnessVerifier } from "../src/harness";
import type { Lease } from "../src/lease";
import { type LineMap, type RenamedMemberNames, coverageRefusedObjects } from "../src/line-map";
import { requiresUnsafeLatch } from "../src/operation-outcome";
import type { LeaseFence } from "../src/orchestrator";
import { ContainerDeployer } from "../src/publisher";
import type { SpawnFn } from "../src/publisher";
import {
  type ControlState,
  type RunMutantManyResult,
  RunMutantTransport,
} from "../src/run-mutant-transport";
import { buildCoverageIndex, coverageFilter } from "../src/selection";
import { BaselineWorkDateUnstableError } from "../src/workdate-guard";
import { buildFakeApp, buildFakeAppWithEntries } from "./helpers/fake-app";
import { scratchDirs } from "./helpers/scratch";

const scratch = scratchDirs();

/**
 * R552: a backend owns a package-cache copy from its first compile until `close()`, as `cli.ts`
 * calls it in a `finally`. Most tests here never close, so every backend this file builds is
 * closed after each test; the R358 preload then fails the file if a copy outlives that. The
 * lifecycle itself is pinned by the R552 tests, which close explicitly.
 */
const opened: RealBcDevMcpBackend[] = [];
class BcDevMcpBackend extends RealBcDevMcpBackend {
  constructor(...args: ConstructorParameters<typeof RealBcDevMcpBackend>) {
    super(...args);
    opened.push(this);
  }
}
afterEach(async () => {
  for (const b of opened.splice(0)) await b.close().catch(() => {});
});

const ref = { codeunitId: 79100, codeunitName: "Sandbox Tests", method: "PostingUpdatesTotal" };

const TEST_ARTIFACT_ID = "0123456789abcdef0123456789abcdef";
const TEST_APP_ID = "11111111-1111-1111-1111-111111111111";

/** A held lease fixture (Layer 5C-B1) — `lastCompletedOpSeq: 4` so tests can assert the FIRST
 * `run(coverage:"none")` after `setLease()` sends `opSeq: 5` (design §5: exactly-next). */
const FAKE_LEASE: Lease = {
  epoch: 2,
  token: "tok-xyz",
  serverGeneration: "gen-abc",
  lastCompletedOpSeq: 4,
  expiresAt: "2026-07-24T00:05:00.000Z",
};

/** Writes the compile inputs deploy()'s prepare step reads from an instrumented dir. */
async function writeDeployInputs(
  dir: string,
  manifestExtra: Record<string, unknown> = {},
): Promise<void> {
  await Bun.write(
    join(dir, "app.json"),
    JSON.stringify({
      id: TEST_APP_ID,
      name: "Fixture",
      publisher: "LethAL",
      version: "1.0.20653.100",
      // Real artifact manifests declare their ranges, and the fenced coverage path REFUSES a
      // manifest without them (the unfiltered 300 s hang, R58 unknown #4) — a shared fixture
      // that omits them would make every default-mode deploy test fail for the wrong reason.
      idRanges: [{ from: 79000, to: 79199 }],
    }),
  );
  await Bun.write(
    join(dir, "mutant-manifest.json"),
    JSON.stringify({
      selectorIds: { selectorId: 1, controlId: 2, tableId: 3 },
      artifactId: TEST_ARTIFACT_ID,
      mutants: [],
      ...manifestExtra,
    }),
  );
}

/**
 * `BcDevConfig.controlSymbolPath`/`packageCachePath` (Task 8): `deploy()`/`compileCheck()` now
 * unconditionally `cp`/`mkdir` a REAL LethAL Control symbol into `packageCachePath` via
 * `stageForCompile` — for any test that actually calls one of those, the fields must point at a
 * real file/dir the test controls, never a fake "C:/fake/..." string (that would try to write
 * outside the test's own tmp dir on the real filesystem). Both are rooted under `dir` so a
 * single `rm(dir, { recursive: true })` cleans everything up. The symbol fixture lives in its
 * own NESTED subdirectory (never a direct child of `dir` named `*.app`) so it can never be
 * mistaken for a compiled artifact by a test's own `readdir(dir)`-based `.app`-count assertion.
 */
async function controlStaging(
  dir: string,
): Promise<Pick<BcDevConfig, "controlSymbolPath" | "packageCachePath">> {
  const fixtureDir = join(dir, "control-fixture");
  await mkdir(fixtureDir, { recursive: true });
  const controlSymbolPath = join(fixtureDir, "lethal-control.app");
  await Bun.write(controlSymbolPath, "fake-lethal-control-app-bytes");
  return { controlSymbolPath, packageCachePath: join(dir, ".alpackages") };
}

/**
 * `BcDevConfig` staging fields for a backend that never calls `deploy()`/`compileCheck()` in a
 * given test — `stageForCompile` (and hence these two fields) is never read, so the values only
 * need to satisfy the type, never the filesystem.
 */
const UNUSED_STAGING_CFG = {
  controlSymbolPath: "C:/unused/lethal-control.app",
  packageCachePath: "C:/unused/.alpackages",
};

/**
 * A minimal, valid `BcDevConfig` for tests that only touch `capabilities()`/`status()` and never
 * `deploy()`/`compileCheck()` — same shape as the literal repeated across `makeBackend` and the
 * activate/bookkeeping tests below, factored out for Task 5's `coverageMode`/`port` tests so they
 * don't have to restate every field just to layer on one override.
 */
function baseConfig(): BcDevConfig {
  return {
    mcpCommand: ["unused"],
    project: "/al",
    server: "http://bc",
    serverInstance: "BC",
    // These tests exercise the HUB path almost exclusively, so the shared fixture pins it
    // explicitly: the session default flipped to "fenced" (R58 rollout, spec step 5), and a
    // test that means "hub mode" must SAY "hub mode" rather than inherit whichever default is
    // current. The one test that IS about the default strips this key — see describe below.
    coverageMode: "procedure",
    ...UNUSED_STAGING_CFG,
  };
}

/**
 * A `BcDevDeployment` stub for tests that need a `deployment` object to exist (so
 * `this.deployment?.harnessVerifier` resolves) but never call `deploy()`/`compileCheck()` — the
 * compiler/deployer/verifier fields are structurally present but never read. Callers overriding
 * `harnessVerifier` (e.g. the coverageMode:"none" status() tests) spread over this.
 */
function deploymentStub(): BcDevDeployment {
  return {
    compiler: {} as ArtifactCompiler,
    deployer: {} as ContainerDeployer,
    verifier: {} as DeploymentVerifier,
    harnessVerifier: fakeHarnessVerifier(),
  };
}

/**
 * `stageForCompile` (Task 8) creates `${instrumentedDir}-staged` as a SIBLING directory via a
 * real `cp` — outside whatever tmp dir a test passed to `deploy()`, so it survives that dir's
 * own cleanup and leaks under the OS tmp root unless removed explicitly. (`compileCheck()`
 * cleans its own staged copy internally — this helper is only needed after `deploy()`.)
 */
async function rmStaged(instrumentedDir: string): Promise<void> {
  await removeWithRetry(`${instrumentedDir}-staged`);
}

/**
 * No-op fake `HarnessVerifier` — `verify()` resolves immediately, never throws. Cast through
 * `unknown`: since Layer 5C-B1 `verify()` returns `HarnessDetails` (protocol version, the
 * container's `serverGeneration`, and whether design §7's tenant gate was actually enforced), so
 * a bare `{ verify }` object no longer structurally overlaps the class. Nothing in `deploy()`
 * reads the returned details — the orchestrator does, via its own verifier — so a resolved
 * placeholder is enough here.
 */
function fakeHarnessVerifier(workDate = "2026-11-19"): HarnessVerifier {
  return {
    verify: async () => ({
      protocolVersion: 2,
      serverGeneration: "f".repeat(32),
      workDate,
      tenantGate: "unenforced" as const,
    }),
  } as unknown as HarnessVerifier;
}

/**
 * The real ArtifactCompiler + ContainerDeployer + DeploymentVerifier composition with only
 * the process/network edges faked: `spawn` writes a real (hand-built) .app zip wherever alc's
 * `/out:` argument points, and the verifier's fetch reports `reportedIdentity`
 * (default: the fixture artifact id, i.e. a verified deploy) — but ONLY once a publish has
 * actually been observed (an altool `publishapp` spawn call). Before that, it reports a
 * different, well-formed artifact id, exactly like `PhaseBackend` in orchestrator.test.ts
 * models a failed publish. This is deliberate, not incidental: if `BcDevMcpBackend.deploy()`
 * ever called `verify()` before `publish()`, this fake would report the pre-publish id and
 * the deploy would fail on an identity mismatch — without the statefulness, verify() would
 * report a match unconditionally and a publish/verify reordering would sail through silently.
 */
function makeDeployment(
  outputDir: string,
  symbolReference: unknown,
  opts: { spawn?: SpawnFn; reportedIdentity?: string; harnessVerifier?: HarnessVerifier } = {},
): BcDevDeployment {
  // Tracks whether ContainerDeployer.publish() has actually invoked altool. Wraps whichever
  // spawn ends up running (default or a test's own `opts.spawn` override) so the tracking
  // stays accurate regardless of which one produced the .app.
  let published = false;
  const baseSpawn: SpawnFn =
    opts.spawn ??
    (async (argv) => {
      const out = argv.find((a) => a.startsWith("/out:"))?.slice("/out:".length);
      if (argv[0]?.includes("alc") && out !== undefined) {
        await Bun.write(out, buildFakeApp(symbolReference));
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    });
  const spawn: SpawnFn = async (argv, spawnOpts) => {
    const res = await baseSpawn(argv, spawnOpts);
    if (argv[1] === "publishapp") published = true;
    return res;
  };
  const compiler = new ArtifactCompiler(
    { alcPath: "C:/fake/alc.exe", packageCachePath: "C:/fake/.alpackages", outputDir },
    { ...defaultArtifactIo, spawn },
  );
  const deployer = new ContainerDeployer(
    {
      altoolPath: "C:/fake/altool.exe",
      server: "http://bc",
      serverInstance: "BC",
      username: "u",
      password: "p",
    },
    { ...defaultArtifactIo, spawn },
  );
  const fetchFn = (async (_url: unknown, _init?: RequestInit) =>
    new Response(
      JSON.stringify({
        value: opts.reportedIdentity ?? (published ? TEST_ARTIFACT_ID : "f".repeat(32)),
      }),
      { status: 200 },
    )) as typeof fetch;
  const verifier = new DeploymentVerifier(
    { baseUrl: "http://bc:7048/BC", company: "CRONUS", username: "u", password: "p" },
    fetchFn,
  );
  return {
    compiler,
    deployer,
    verifier,
    harnessVerifier: opts.harnessVerifier ?? fakeHarnessVerifier(),
  };
}

// SDK 1.29.0's McpServer.tool()/registerTool() validates arguments through a Zod schema
// (see node_modules/@modelcontextprotocol/sdk/dist/esm/server/zod-compat.js). A permissive
// passthrough object schema lets the fake tools receive whatever shape the adapter sends
// without the fake server needing to mirror the production request shape.
// Cast to the SDK's `AnySchema`: the SDK now carries its own zod 4 copy, and checking this zod 3
// schema against its generics overflows the compiler's instantiation depth (TS2589). The runtime
// schema is unchanged.
const anyArgs = z.object({}).passthrough() as unknown as AnySchema;

function makeBackend(
  runHandler: (args: unknown) => unknown,
  statusHandler: (args: unknown) => unknown = () => "fake",
  overrides: Partial<BcDevConfig> = {},
) {
  const server = new McpServer({ name: "fake-bc-dev", version: "0.0.0" });
  // `await` matters here: a handler that returns a never-resolving Promise (the timeout
  // scenario) must keep this tool call pending, not synchronously serialize the Promise
  // object itself (JSON.stringify(new Promise(...)) resolves to "{}" instantly otherwise).
  server.registerTool("bcdev_test_run", { inputSchema: anyArgs }, async (args: unknown) => ({
    content: [{ type: "text" as const, text: JSON.stringify(await runHandler(args)) }],
  }));
  // status() treats the response's text content as an opaque details string (no JSON
  // parsing), so the fake tool returns statusHandler's result as plain text.
  server.registerTool("bcdev_status", { inputSchema: anyArgs }, async (args: unknown) => ({
    content: [{ type: "text" as const, text: String(await statusHandler(args)) }],
  }));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  void server.connect(serverTransport);
  return new BcDevMcpBackend(
    {
      mcpCommand: ["unused"],
      project: "/al",
      server: "http://bc",
      serverInstance: "BC",
      // Hub-path tests say so explicitly — the session default is "fenced" since the R58
      // rollout, and these fakes speak `bcdev_test_run`/`bcdev_status`, not RunMutant.
      coverageMode: "procedure",
      ...UNUSED_STAGING_CFG,
      ...overrides,
    },
    () => clientTransport,
  );
}

/** `run()` never resolves the deadline race until its timer wins: a callTool that never
 * settles is exactly the harness `makeBackend` already supports (see the pre-existing
 * "bcdev has no runner-confirmed timeout" test below) — this is a thin named wrapper over it. */
function makeBackendWithHangingRun(): BcDevMcpBackend {
  return makeBackend(() => new Promise(() => {}) as never);
}

/**
 * Fails inside `connect()` itself — before any MCP handshake, let alone a `callTool` dispatch
 * — by throwing straight out of the injected `transportFactory`. `BcDevMcpBackend.connect()`
 * calls `this.transportFactory(env)` before constructing the `Client` or awaiting
 * `client.connect(transport)`, so this proves the failure is provably pre-dispatch: no fake
 * MCP server is ever wired up for this backend.
 */
function makeBackendWhoseConnectThrows(message: string): BcDevMcpBackend {
  return new BcDevMcpBackend(
    {
      mcpCommand: ["unused"],
      project: "/al",
      server: "http://bc",
      serverInstance: "BC",
      ...UNUSED_STAGING_CFG,
    },
    () => {
      throw new Error(message);
    },
  );
}

/**
 * Wraps a real, linked `InMemoryTransport` so the initialize handshake (and any other
 * non-tool-call message) passes through untouched — `client.connect()` completes normally —
 * but the `tools/call` request that `run()` dispatches rejects instead of reaching the fake
 * server. This is what distinguishes "rejected after dispatch" from
 * `makeBackendWhoseConnectThrows`: here `connect()` succeeds first.
 */
function makeRejectAfterDispatchTransport(inner: Transport, failMessage: string): Transport {
  const wrapper: Transport = {
    start: () => inner.start(),
    send: (message, options) => {
      if ((message as { method?: string }).method === "tools/call") {
        return Promise.reject(new Error(failMessage));
      }
      return inner.send(message, options);
    },
    close: () => inner.close(),
  };
  inner.onmessage = (message, extra) => wrapper.onmessage?.(message, extra);
  inner.onclose = () => wrapper.onclose?.();
  inner.onerror = (error) => wrapper.onerror?.(error);
  return wrapper;
}

function makeBackendWhoseCallRejectsAfterDispatch(message: string): BcDevMcpBackend {
  const server = new McpServer({ name: "fake-bc-dev", version: "0.0.0" });
  server.registerTool("bcdev_test_run", { inputSchema: anyArgs }, async () => ({
    content: [{ type: "text" as const, text: JSON.stringify({ results: [] }) }],
  }));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  void server.connect(serverTransport);
  return new BcDevMcpBackend(
    {
      mcpCommand: ["unused"],
      project: "/al",
      server: "http://bc",
      serverInstance: "BC",
      ...UNUSED_STAGING_CFG,
    },
    () => makeRejectAfterDispatchTransport(clientTransport, message),
  );
}

/**
 * Like `makeBackend`, but also wires the real compile/publish/verify composition (see
 * `makeDeployment`) and calls `backend.deploy()` — needed because `run()`'s coverage
 * resolution reads the compiled app's own `SymbolReference.json` (see app-package.ts),
 * populated only by `deploy()`. Returns the backend plus a cleanup function the caller must
 * run (removes the temp dir the fake compile wrote into).
 */
async function makeBackendWithDeploy(
  runHandler: (args: unknown) => unknown,
  symbolReference: unknown,
  instrumentedDir?: string,
  runMutantTransportFactory?: (
    targetAppId: string,
    artifactId: string,
    controlState: ControlState,
  ) => RunMutantTransport,
  buildSymbols?: readonly string[],
  manifestExtra?: Record<string, unknown>,
): Promise<{
  backend: BcDevMcpBackend;
  artifact: CompiledArtifact;
  deployDir: string;
  cleanup: () => Promise<void>;
}> {
  const server = new McpServer({ name: "fake-bc-dev", version: "0.0.0" });
  server.registerTool("bcdev_test_run", { inputSchema: anyArgs }, async (args: unknown) => ({
    content: [{ type: "text" as const, text: JSON.stringify(await runHandler(args)) }],
  }));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  void server.connect(serverTransport);

  const outputDir = scratch("lethal-bcdev-backend-test-");
  const deployDir = instrumentedDir ?? outputDir;
  await writeDeployInputs(deployDir, manifestExtra);
  const backend = new BcDevMcpBackend(
    {
      mcpCommand: ["unused"],
      project: "/al",
      server: "http://bc",
      serverInstance: "BC",
      // Hub-path fixture — see baseConfig() for why the mode is pinned explicitly.
      coverageMode: "procedure",
      ...(await controlStaging(outputDir)),
    },
    () => clientTransport,
    makeDeployment(outputDir, symbolReference),
    runMutantTransportFactory,
  );
  if (buildSymbols !== undefined) backend.useBuildSymbols(buildSymbols);
  const artifact = await backend.deploy(deployDir);
  return {
    backend,
    artifact,
    deployDir,
    cleanup: async () => {
      await rmStaged(deployDir);
      await rm(outputDir, { recursive: true, force: true });
    },
  };
}

// C02-04b Task 6: `attach` binds a FRESH backend to an artifact a first backend already
// installed. It must never compile or publish, and it must bind nothing unless the server's
// registry names the same artifact.
describe("BcDevMcpBackend.attach", () => {
  const SYMBOLS = {
    Codeunits: [{ Id: 70000, Name: "Some Codeunit", Methods: [{ Id: 222, Name: "Post" }] }],
  };
  const hubRun = () => ({
    results: [
      {
        codeunitId: 79100,
        method: "PostingUpdatesTotal",
        status: "passed",
        durationMs: 1,
        output: "",
      },
    ],
    coverage: [
      {
        testObjectId: 79100,
        testMethodId: 111,
        coveredProcedures: [{ objectType: 5, objectId: 70000, methodId: 222 }],
      },
    ],
  });

  /** A second backend over the first one's output: records argv and every factory call. */
  async function attachSetup(opts: {
    reportedIdentity?: string;
    fetch500?: boolean;
    coverageMode?: "procedure" | "fenced";
    alSources?: { path: string; text: string }[];
    renamedMemberNames?: RenamedMemberNames;
  }) {
    const first = await makeBackendWithDeploy(hubRun, SYMBOLS);
    const argv: string[][] = [];
    const factoryCalls: Array<[string, string]> = [];
    const spawn: SpawnFn = async (a) => {
      argv.push([...a]);
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const outputDir = scratch("lethal-bcdev-attach-");
    const base = makeDeployment(outputDir, SYMBOLS, {
      spawn,
      reportedIdentity: opts.reportedIdentity ?? TEST_ARTIFACT_ID,
    });
    const deployment: BcDevDeployment = opts.fetch500
      ? {
          ...base,
          verifier: new DeploymentVerifier(
            { baseUrl: "http://bc:7048/BC", company: "CRONUS", username: "u", password: "p" },
            (async () => new Response("boom", { status: 500 })) as unknown as typeof fetch,
          ),
        }
      : base;
    const server = new McpServer({ name: "fake-bc-dev", version: "0.0.0" });
    server.registerTool("bcdev_test_run", { inputSchema: anyArgs }, async () => ({
      content: [{ type: "text" as const, text: JSON.stringify(hubRun()) }],
    }));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    void server.connect(serverTransport);
    const backend = new BcDevMcpBackend(
      {
        ...baseConfig(),
        ...(opts.coverageMode !== undefined ? { coverageMode: opts.coverageMode } : {}),
        ...(await controlStaging(outputDir)),
      },
      () => clientTransport,
      deployment,
      (appId, artifactId, controlState) => {
        factoryCalls.push([appId, artifactId]);
        return { controlState } as unknown as RunMutantTransport;
      },
    );
    const bound = {
      appId: first.artifact.appId,
      artifactId: first.artifact.artifactId,
      sha256: first.artifact.sha256,
      appPath: first.artifact.appPath,
      instrumentedDir: first.deployDir,
      // What `loadInstalledArtifact` hands over: the bytes it hashed. "procedure" coverage reads
      // no source, so the source fields are empty here.
      appBytes: new Uint8Array(await readFile(first.artifact.appPath)),
      appJsonText: JSON.stringify({ idRanges: [{ from: 70000, to: 70099 }] }),
      alSources: opts.alSources ?? [],
      renamedMemberNames: opts.renamedMemberNames ?? new Map(),
      manifestObjectKeys: new Set<string>(),
    };
    return {
      backend,
      bound,
      argv,
      factoryCalls,
      cleanup: async () => {
        await first.cleanup();
        await rm(outputDir, { recursive: true, force: true });
      },
    };
  }

  test("attach binds the transport to the installed artifact without compiling or publishing", async () => {
    const s = await attachSetup({});
    try {
      await s.backend.attach(s.bound);
      expect(s.factoryCalls).toEqual([[TEST_APP_ID, TEST_ARTIFACT_ID]]);
      expect(s.argv.some((a) => a.some((x) => x.includes("alc")))).toBe(false);
      expect(s.argv.some((a) => a.includes("publishapp"))).toBe(false);
      const v = await s.backend.run(ref, { coverage: "procedure", timeoutMs: 5000 });
      expect(v.coverage?.entries[0]?.procedure).toBe("Post");
    } finally {
      await s.cleanup();
    }
  });

  // R298, run 002 re-review M3: the installed-artifact path (`indexInstalled`) names a wrapped
  // declared object at index time too, in both the fenced and the hub branch.
  for (const coverageMode of ["fenced", "procedure"] as const) {
    test(`attach names a #if-wrapped declared object's refusal at index time (${coverageMode})`, async () => {
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      const s = await attachSetup({
        coverageMode,
        alSources: [
          {
            path: "src/Some.Codeunit.al",
            text: `namespace X;
#if not CLEAN27
codeunit 70000 "Some Codeunit"
{
    procedure Post()
    begin
    end;
}
#endif
`,
          },
        ],
      });
      try {
        warn.mockClear();
        await s.backend.attach(s.bound);
        const said = warn.mock.calls.map((c) => String(c[0]));
        expect(said.filter((x) => x.includes("coverage refused"))).toEqual([
          "[lethal] coverage refused for Codeunit:70000 (src/Some.Codeunit.al): it is declared inside, or after, a #if ... #endif object wrapper, and how the compiled arm's lines are numbered is not yet measured (R300). Its mutants read no-coverage.",
        ]);
      } finally {
        warn.mockRestore();
        await s.cleanup();
      }
    });
  }

  // R497: the installed path hands the build's symbols to the line map too. With them the same
  // one-arm file (compiled under no symbols) is admitted; without them it is refused as above.
  test("R497: attach (fenced) with the build's symbols admits the wrapped object, nothing refused", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const s = await attachSetup({
      coverageMode: "fenced",
      alSources: [
        {
          path: "src/Some.Codeunit.al",
          text: `namespace X;
#if not CLEAN27
codeunit 70000 "Some Codeunit"
{
    procedure Post()
    begin
    end;
}
#endif
`,
        },
      ],
    });
    try {
      s.backend.useBuildSymbols([]);
      warn.mockClear();
      await s.backend.attach(s.bound);
      const said = warn.mock.calls.map((c) => String(c[0]));
      expect(said.filter((x) => x.includes("coverage refused"))).toEqual([]);
      expect(await s.backend.coverageRefusals()).toEqual(new Map());
    } finally {
      warn.mockRestore();
      await s.cleanup();
    }
  });

  // R318 review I1: the in-memory path names a renamed member from the VERIFIED manifest's
  // coverage names, as `buildLineMap` does from the manifest on disk. The source re-parses with an
  // ERROR node (in `Other`), so the tree alone would name nothing on lines 8 and 9.
  test("attach (fenced) names a renamed member from the bound artifact's manifest names (R318)", async () => {
    const s = await attachSetup({
      coverageMode: "fenced",
      alSources: [
        {
          path: "src/Some.Codeunit.al",
          text: `codeunit 70000 "Some Codeunit"
{
#if R318A
    procedure Pick(X: Integer): Integer
#else
    procedure Choose(X: Integer): Integer
#endif
    begin
        X := X + 1;
        exit(X);
    end;

    procedure Other()
    begin
        X := ;
    end;
}
`,
        },
      ],
      renamedMemberNames: new Map([["codeunit:70000", [["Pick", "Choose"]]]]),
    });
    try {
      await s.backend.attach(s.bound);
      const map = (s.backend as unknown as { lineMap?: LineMap }).lineMap;
      expect([8, 9].map((n) => map?.lookup("Codeunit", 70000, n))).toEqual(["Pick", "Pick"]);
      expect(map?.isNamingGap("Codeunit", 70000, 8)).toBe(false);
    } finally {
      await s.cleanup();
    }
  });

  test("attach refuses a server that reports another artifact, and binds no transport", async () => {
    const s = await attachSetup({ reportedIdentity: "b".repeat(32) });
    try {
      const err = await s.backend.attach(s.bound).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(InstalledArtifactError);
      expect(err).toMatchObject({ reason: "mismatch" });
      expect((err as InstalledArtifactError).detail).toContain("b".repeat(32));
      expect(s.factoryCalls).toEqual([]);
    } finally {
      await s.cleanup();
    }
  });

  test("attach fails closed when the server cannot say", async () => {
    const s = await attachSetup({ fetch500: true });
    try {
      await expect(s.backend.attach(s.bound)).rejects.toMatchObject({ reason: "unavailable" });
      expect(s.factoryCalls).toEqual([]);
    } finally {
      await s.cleanup();
    }
  });

  // Review r1 fix 2: attach indexes the bytes the preflight verified and never re-reads appPath,
  // so a file changed or removed after the preflight cannot reach the index.
  test("attach indexes the verified in-memory bytes, never the file at appPath", async () => {
    const s = await attachSetup({});
    try {
      await s.backend.attach({ ...s.bound, appPath: join(s.bound.instrumentedDir, "missing.app") });
      expect(s.factoryCalls).toEqual([[TEST_APP_ID, TEST_ARTIFACT_ID]]);
      const v = await s.backend.run(ref, { coverage: "procedure", timeoutMs: 5000 });
      expect(v.coverage?.entries[0]?.procedure).toBe("Post");
    } finally {
      await s.cleanup();
    }
  });

  test("attach refuses bytes it cannot index as local-copy-unreadable, after the registry agreed", async () => {
    const s = await attachSetup({});
    try {
      const err = await s.backend
        .attach({ ...s.bound, appBytes: new Uint8Array([1, 2, 3]) })
        .catch((e: unknown) => e);
      expect(err).toMatchObject({ reason: "local-copy-unreadable" });
      expect(s.factoryCalls).toEqual([]);
    } finally {
      await s.cleanup();
    }
  });

  test("a refused attach unbinds the transport an earlier attach had bound", async () => {
    const s = await attachSetup({});
    const transportOf = () =>
      (s.backend as unknown as { runMutantTransport?: unknown }).runMutantTransport;
    try {
      await s.backend.attach(s.bound);
      expect(transportOf()).toBeDefined();
      const err = await s.backend
        .attach({ ...s.bound, appBytes: new Uint8Array([1, 2, 3]) })
        .catch((e: unknown) => e);
      expect(err).toMatchObject({ reason: "local-copy-unreadable" });
      expect(transportOf()).toBeUndefined();
    } finally {
      await s.cleanup();
    }
  });

  test("InstalledArtifactError is not a DeploymentError or an AlcCompileError", () => {
    const err = new InstalledArtifactError("mismatch", "x");
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(DeploymentError);
    expect(err).not.toBeInstanceOf(AlcCompileError);
    expect(Object.getPrototypeOf(InstalledArtifactError.prototype)).toBe(Error.prototype);
  });
});

describe("BcDevMcpBackend.run", () => {
  // PR-671 §1 rests on this, and the prune refuses a backend without it.
  test("R582: bcdev declares the kill-reproduction rule (R577)", () => {
    expect(makeBackend(() => ({})).killsMustReproduce).toBe(true);
  });

  test("maps a passing result and resolves procedure coverage from the compiled app", async () => {
    const { backend, cleanup } = await makeBackendWithDeploy(
      () => ({
        results: [
          {
            codeunitId: 79100,
            method: "PostingUpdatesTotal",
            status: "passed",
            durationMs: 42,
            output: "",
          },
        ],
        coverage: [
          {
            testObjectId: 79100,
            testMethodId: 111,
            coveredProcedures: [{ objectType: 5, objectId: 70000, methodId: 222 }],
          },
        ],
      }),
      { Codeunits: [{ Id: 70000, Name: "Some Codeunit", Methods: [{ Id: 222, Name: "Post" }] }] },
    );
    try {
      const v = await backend.run(ref, { coverage: "procedure", timeoutMs: 5000 });
      expect(v.outcome).toBe("pass");
      // Wall-clock, not the payload's in-VM 42ms: the orchestrator derives each
      // mutant's timeout budget from this, so it must include round-trip overhead.
      expect(v.durationMs).not.toBe(42);
      expect(v.durationMs).toBeGreaterThanOrEqual(0);
      expect(v.coverage?.entries[0]?.procedure).toBe("Post");
      expect(v.coverage?.entries[0]?.objectType).toBe("Codeunit");
    } finally {
      await cleanup();
    }
  });

  // R254, hub direction. MEASURED on Cronus28 (scripts/r254-probe/README.md): a test calling only
  // the extension's `Classify` reported exactly `22:91601` methodId 1710736425. The base REPORT
  // shares the id 91601 here on purpose, with a method of the SAME id, so a lookup or a conversion
  // that drops the kind and keys by id alone resolves the wrong object.
  test("R254: a 22:<id> row names the REPORTEXTENSION's method, never the same-id report's", async () => {
    const symbols = {
      ReportExtensions: [
        { Id: 91601, Name: "R254 Probe RepExt", Methods: [{ Id: 1710736425, Name: "Classify" }] },
      ],
      Reports: [
        { Id: 91601, Name: "R254 Same Id Report", Methods: [{ Id: 1710736425, Name: "OnReport" }] },
      ],
    };
    for (const sr of [symbols, { Namespaces: [{ Name: "Probe", ...symbols }] }]) {
      const index = AppMethodIndex.fromSymbolReference(sr);
      expect(index.lookup(22, 91601, 1710736425)).toBe("Classify");
      expect(index.declaredObjects().has("reportextension:91601")).toBe(true);
      expect(index.lookup(3, 91601, 1710736425)).toBe("OnReport");
      expect(index.lookup(14, 91601, 1710736425)).toBeUndefined();
      expect(index.lookup(15, 91601, 1710736425)).toBeUndefined();
    }
    const { backend, cleanup } = await makeBackendWithDeploy(
      () => ({
        results: [
          {
            codeunitId: 79100,
            method: "PostingUpdatesTotal",
            status: "passed",
            durationMs: 1,
            output: "",
          },
        ],
        coverage: [
          {
            testObjectId: 79100,
            testMethodId: 111,
            coveredProcedures: [
              { objectType: 22, objectId: 91601, methodId: 1710736425 },
              { objectType: 3, objectId: 91601, methodId: 1710736425 },
            ],
          },
        ],
      }),
      symbols,
    );
    try {
      const v = await backend.run(ref, { coverage: "procedure", timeoutMs: 5000 });
      expect(v.coverage?.entries).toEqual([
        { objectType: "ReportExtension", objectId: 91601, procedure: "Classify" },
        { objectType: "Report", objectId: 91601, procedure: "OnReport" },
      ]);
    } finally {
      await cleanup();
    }
  });

  // R63: the pre-fix behaviour expanded an unresolvable methodId to EVERY local procedure in the
  // object. Measured on Continia Document Output: one genuinely-executed local credited five
  // tests with all ten locals of the codeunit, and 77 mutants in procedures those tests cannot
  // reach were scored `survived` against them — confident, non-empty, WRONG covering sets. The
  // expansion's doc comment called it safe because it "never hides a real kill"; it manufactures
  // false survivors instead. An unresolvable member is now emitted at OBJECT level, which lands
  // in `byObject` (sound, one precision level coarser) and never invents member credit.
  test("emits an unresolvable methodId at OBJECT level, never expanded to local-procedure guesses", async () => {
    const dir = scratch("lethal-bcdev-backend-local-");
    await Bun.write(
      join(dir, "SandboxLogic.Codeunit.al"),
      [
        'codeunit 79000 "Sandbox Logic"',
        "{",
        "    procedure ApplyAudit(Amount: Decimal)",
        "    begin",
        "        LogAudit(Amount);",
        "    end;",
        "",
        "    local procedure LogAudit(Amount: Decimal)",
        "    begin",
        "    end;",
        "}",
        "",
      ].join("\n"),
    );
    const { backend, cleanup } = await makeBackendWithDeploy(
      () => ({
        results: [
          {
            codeunitId: 79100,
            method: "ClampPercentRuns",
            status: "passed",
            durationMs: 1,
            output: "",
          },
        ],
        coverage: [
          {
            testObjectId: 79100,
            testMethodId: 111,
            // methodId 999 belongs to LogAudit but is absent from SymbolReference.json (it's
            // `local`) — only ApplyAudit's own methodId (333) resolves directly.
            coveredProcedures: [
              { objectType: 5, objectId: 79000, methodId: 333 },
              { objectType: 5, objectId: 79000, methodId: 999 },
            ],
          },
        ],
      }),
      {
        Codeunits: [
          { Id: 79000, Name: "Sandbox Logic", Methods: [{ Id: 333, Name: "ApplyAudit" }] },
        ],
      },
      dir,
    );
    try {
      const v = await backend.run(
        { codeunitId: 79100, codeunitName: "Sandbox Tests", method: "ClampPercentRuns" },
        { coverage: "procedure", timeoutMs: 5000 },
      );
      // ApplyAudit names exactly; methodId 999 says only "79000 executed an unnamed member" —
      // one object-level entry, and crucially NO `LogAudit` member entry.
      expect(v.coverage?.entries).toEqual([
        { objectType: "Codeunit", objectId: 79000, procedure: "ApplyAudit" },
        { objectType: "Codeunit", objectId: 79000 },
      ]);
    } finally {
      await cleanup();
      await rm(dir, { recursive: true, force: true });
    }
  });

  // R61, measured on `sandbox-data` and again on Document Output: the hub payload covers
  // everything the platform executed — Base App (`Codeunit:423`), the test framework
  // (`Codeunit:130011/130012`), LethAL's own control app (`Codeunit:91002`) — and the old code
  // emitted object-level entries for all of it: byObject credit for code the run does not own,
  // one manifest-id coincidence away from R29's shape. Objects outside the compiled artifact's
  // SymbolReference are now skipped, same scope rule the fenced path applies.
  test("skips coverage for objects the compiled artifact does not declare", async () => {
    const dir = scratch("lethal-bcdev-backend-foreign-");
    await Bun.write(
      join(dir, "SandboxLogic.Codeunit.al"),
      [
        'codeunit 79000 "Sandbox Logic"',
        "{",
        "    procedure ApplyAudit(Amount: Decimal)",
        "    begin",
        "    end;",
        "}",
        "",
      ].join("\n"),
    );
    const { backend, cleanup } = await makeBackendWithDeploy(
      () => ({
        results: [
          {
            codeunitId: 79100,
            method: "ClampPercentRuns",
            status: "passed",
            durationMs: 1,
            output: "",
          },
        ],
        coverage: [
          {
            testObjectId: 79100,
            testMethodId: 111,
            coveredProcedures: [
              { objectType: 5, objectId: 79000, methodId: 333 }, // own, resolves
              { objectType: 5, objectId: 423, methodId: 42 }, // Base App — foreign
              { objectType: 5, objectId: 91002, methodId: 7 }, // LethAL Control — foreign
              { objectType: 5, objectId: 130011, methodId: 1 }, // test framework — foreign
            ],
          },
        ],
      }),
      {
        Codeunits: [
          { Id: 79000, Name: "Sandbox Logic", Methods: [{ Id: 333, Name: "ApplyAudit" }] },
        ],
      },
      dir,
    );
    try {
      const v = await backend.run(
        { codeunitId: 79100, codeunitName: "Sandbox Tests", method: "ClampPercentRuns" },
        { coverage: "procedure", timeoutMs: 5000 },
      );
      expect(v.coverage?.entries).toEqual([
        { objectType: "Codeunit", objectId: 79000, procedure: "ApplyAudit" },
      ]);
    } finally {
      await cleanup();
      await rm(dir, { recursive: true, force: true });
    }
  });

  // The false-survivor bug, at its seam. BC DOES report coverage for table-trigger code (measured
  // on Cronus282: table 79300, methodId -1650094725 for one test, 2060272969 for another), but
  // SymbolReference.json records no trigger, so `AppMethodIndex.lookup` returns undefined — and a
  // table whose procedures are all PUBLIC has no local-procedure fallback either. The old code
  // emitted NOTHING for such an observation, so the object lost credit along with the member:
  // `byObject` held only the sibling test whose methodId happened to resolve, `coverageFilter`'s
  // FALLBACK 1 returned that non-empty-but-wrong set, FALLBACK 2 never fired, and every table
  // trigger mutant ran against one irrelevant test. 10 of 20 survivors were false.
  test("credits the OBJECT when a methodId resolves to no name and the object declares no local procedure", async () => {
    const dir = scratch("lethal-bcdev-backend-objlevel-");
    await Bun.write(
      join(dir, "DataMain.Table.al"),
      [
        // Deliberately NO `local procedure` anywhere — both procedures are public, which is the
        // shape of every real app's tables and the reason the local-procedure fallback is empty.
        'table 79300 "Data Main"',
        "{",
        '    fields { field(1; "No."; Code[20]) { trigger OnValidate() begin Touch(); end; } }',
        "",
        "    procedure Touch()",
        "    begin",
        "    end;",
        "",
        "    procedure TouchCount(): Integer",
        "    begin",
        "        exit(1);",
        "    end;",
        "}",
        "",
      ].join("\n"),
    );
    const { backend, cleanup } = await makeBackendWithDeploy(
      () => ({
        results: [
          { codeunitId: 79100, method: "ValidatesNo", status: "passed", durationMs: 1, output: "" },
        ],
        coverage: [
          {
            testObjectId: 79100,
            testMethodId: 111,
            // The real trigger methodId observed live. It is in no SymbolReference.json, and
            // table 79300 declares no local procedure, so BOTH naming routes come up empty.
            coveredProcedures: [{ objectType: 1, objectId: 79300, methodId: -1650094725 }],
          },
        ],
      }),
      { Tables: [{ Id: 79300, Name: "Data Main", Methods: [{ Id: 777, Name: "Touch" }] }] },
      dir,
    );
    try {
      const v = await backend.run(
        { codeunitId: 79100, codeunitName: "Sandbox Data Tests", method: "ValidatesNo" },
        { coverage: "procedure", timeoutMs: 5000 },
      );
      // Not nothing: one entry, naming the object and NO member.
      expect(v.coverage?.entries).toEqual([{ objectType: "Table", objectId: 79300 }]);
      // Absence is the property being ABSENT, never "" — an empty string would key `byMember` as
      // `table:79300::`, colliding with the empty member key a trigger mutant itself builds.
      const [only] = v.coverage?.entries ?? [];
      expect(only === undefined ? "MISSING" : "procedure" in only).toBe(false);
    } finally {
      await cleanup();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("forwards codeunit/method restriction and connection params", async () => {
    let seen: unknown;
    const backend = makeBackend((args) => {
      seen = args;
      return {
        results: [
          {
            codeunitId: 79100,
            method: "PostingUpdatesTotal",
            status: "passed",
            durationMs: 1,
            output: "",
          },
        ],
      };
    });
    // coverage discovery stays on the hub (bcdev_test_run); mutant execution (coverage:"none")
    // now routes to RunMutant, so the hub-path assertions run at coverage:"procedure".
    await backend.run(ref, { coverage: "procedure", timeoutMs: 5000 });
    expect(seen).toMatchObject({
      codeunits: [{ id: 79100, methods: ["PostingUpdatesTotal"] }],
      coverage: "procedure",
      project: "/al",
      server: "http://bc",
      serverInstance: "BC",
    });
  });

  test("maps a failing result", async () => {
    const backend = makeBackend(() => ({
      results: [
        {
          codeunitId: 79100,
          method: "PostingUpdatesTotal",
          status: "failed",
          durationMs: 7,
          output: "expected 2, got 1",
        },
      ],
    }));
    const v = await backend.run(ref, { coverage: "procedure", timeoutMs: 5000 });
    expect(v.outcome).toBe("fail");
    expect(v.failureMessage).toBe("expected 2, got 1");
  });

  test("PR-51 (F1): RunOpts.alone is refused by name, never ignored, and no call goes out", async () => {
    let calls = 0;
    const backend = makeBackend(() => {
      calls += 1;
      return { results: [] };
    });
    await expect(
      backend.run(ref, { coverage: "none", timeoutMs: 5000, alone: true }),
    ).rejects.toBeInstanceOf(BcDevAloneUnsupportedError);
    expect(calls).toBe(0);
  });

  test("bcdev has no runner-confirmed timeout, so its deadline is deadline-exceeded", async () => {
    const backend = makeBackend(() => new Promise(() => {}) as never);
    const v = await backend.run(ref, { coverage: "procedure", timeoutMs: 50 });
    expect(v.outcome).toBe("deadline-exceeded");
  });

  test("transport error yields outcome=error", async () => {
    const backend = makeBackend(() => {
      throw new Error("NST unreachable");
    });
    const v = await backend.run(ref, { coverage: "procedure", timeoutMs: 5000 });
    expect(v.outcome).toBe("error");
    expect(v.failureMessage).toContain("NST unreachable");
  });

  // PR-387: both hub rows below answered without the test body running; the orchestrator reads the flag.
  test("PR-387: a thrown hub handler (isError result) carries bodyNeverRan", async () => {
    const backend = makeBackend(() => {
      throw new Error("NST unreachable");
    });
    const v = await backend.run(ref, { coverage: "procedure", timeoutMs: 5000 });
    expect(v.outcome).toBe("error");
    expect(v.bodyNeverRan).toBe(true);
  });

  test("PR-387: a hub payload with no result for the method carries bodyNeverRan", async () => {
    const backend = makeBackend(() => ({ results: [] }));
    const v = await backend.run(ref, { coverage: "procedure", timeoutMs: 5000 });
    expect(v.outcome).toBe("error");
    expect(v.failureMessage).toBe(NO_RESULT_FOR_METHOD);
    expect(v.bodyNeverRan).toBe(true);
  });

  test("a red hub test (status failed) does not carry bodyNeverRan", async () => {
    const backend = makeBackend(() => ({
      results: [
        {
          codeunitId: 79100,
          method: "PostingUpdatesTotal",
          status: "failed",
          durationMs: 1,
          output: "x",
        },
      ],
    }));
    const v = await backend.run(ref, { coverage: "procedure", timeoutMs: 5000 });
    expect(v.bodyNeverRan).toBeUndefined();
  });

  test("run() deadline is in-flight-unknown (server may still be executing)", async () => {
    // Harness: a transportFactory whose callTool never resolves within the budget.
    const backend = makeBackendWithHangingRun();
    const v = await backend.run(
      { codeunitId: 50000, codeunitName: "T", method: "t1" },
      { coverage: "procedure", timeoutMs: 20 },
    );
    expect(v.outcome).toBe("deadline-exceeded");
    expect(v.operation).toBe("in-flight-unknown");
    expect(requiresUnsafeLatch(v.operation ?? "completed-accepted")).toBe(true);
  });

  test("run() connect failure before dispatch is pre-dispatch-rejected", async () => {
    const backend = makeBackendWhoseConnectThrows("ECONNREFUSED");
    const v = await backend.run(
      { codeunitId: 50000, codeunitName: "T", method: "t1" },
      { coverage: "procedure", timeoutMs: 1000 },
    );
    expect(v.outcome).toBe("error");
    expect(v.operation).toBe("pre-dispatch-rejected");
  });

  test("run() rejection AFTER dispatch is in-flight-unknown", async () => {
    const backend = makeBackendWhoseCallRejectsAfterDispatch("socket hang up");
    const v = await backend.run(
      { codeunitId: 50000, codeunitName: "T", method: "t1" },
      { coverage: "procedure", timeoutMs: 1000 },
    );
    expect(v.outcome).toBe("error");
    expect(v.operation).toBe("in-flight-unknown");
  });
});

describe("BcDevMcpBackend env passthrough", () => {
  // StdioClientTransport's spawn only inherits a fixed OS allowlist (getDefaultEnvironment())
  // unless an explicit `env` is passed — cfg.env (e.g. BC_DEV_USER/BC_DEV_PASSWORD) must reach
  // whatever builds the transport, merged over that default rather than replacing it.
  test("cfg.env reaches the transport factory, merged over the default environment", async () => {
    let capturedEnv: Record<string, string> | undefined;
    const server = new McpServer({ name: "fake-bc-dev", version: "0.0.0" });
    server.registerTool("bcdev_status", { inputSchema: anyArgs }, async () => ({
      content: [{ type: "text" as const, text: "ok" }],
    }));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    void server.connect(serverTransport);
    const backend = new BcDevMcpBackend(
      {
        mcpCommand: ["unused"],
        project: "/al",
        server: "http://bc",
        serverInstance: "BC",
        // Hub-shaped test (status goes to bc-dev-mcp) — pinned, since the default is fenced.
        coverageMode: "procedure",
        env: { BC_DEV_USER: "testuser", BC_DEV_PASSWORD: "testpass" },
        ...UNUSED_STAGING_CFG,
      },
      (env) => {
        capturedEnv = env;
        return clientTransport;
      },
    );
    await backend.status();
    expect(capturedEnv).toEqual({
      ...getDefaultEnvironment(),
      BC_DEV_USER: "testuser",
      BC_DEV_PASSWORD: "testpass",
    });
  });
});

describe("BcDevMcpBackend.status", () => {
  test("maps a healthy status", async () => {
    const backend = makeBackend(
      () => ({ results: [] }),
      () => "NST reachable, 3 tenants",
    );
    const s = await backend.status();
    expect(s.ok).toBe(true);
    expect(s.details).toBe("NST reachable, 3 tenants");
  });

  test("tool error yields ok=false, not a false-healthy status", async () => {
    const backend = makeBackend(
      () => ({ results: [] }),
      () => {
        throw new Error("NST unreachable");
      },
    );
    const s = await backend.status();
    expect(s.ok).toBe(false);
    expect(s.details).toContain("NST unreachable");
  });
});

describe("PublishFailedError (R65/R90)", () => {
  test("extends Error DIRECTLY, never another typed error", () => {
    const e = new PublishFailedError("timed out", {
      guardCount: 660,
      file: "X.al",
      tier: "t",
      detail: "d",
    });
    expect(Object.getPrototypeOf(PublishFailedError)).toBe(Error);
    expect(e).toBeInstanceOf(Error);
  });

  test("carries the guard count and file so the ceiling can be learned", () => {
    const e = new PublishFailedError("timed out", {
      guardCount: 660,
      file: "X.al",
      tier: "t",
      detail: "d",
    });
    expect(e.guardCount).toBe(660);
    expect(e.file).toBe("X.al");
  });

  test("its message is never empty — R65's failure was a bare Error with no text", () => {
    const e = new PublishFailedError("timed out", {
      guardCount: 1,
      file: undefined,
      tier: "t",
      detail: "raw",
    });
    expect(e.message.length).toBeGreaterThan(0);
    expect(e.message).toContain("timed out");
  });

  test("guards against an empty message from the caller too — never just relies on the caller's fallback", () => {
    const e = new PublishFailedError("", { guardCount: 1, file: undefined, tier: "t", detail: "" });
    expect(e.message.length).toBeGreaterThan(0);
  });
});

describe("BcDevMcpBackend.deploy", () => {
  test("invokes compiler then deployer in order and returns the verified CompiledArtifact", async () => {
    const dir = scratch("lethal-bcdev-deploy-test-");
    try {
      await writeDeployInputs(dir);
      const calls: string[][] = [];
      const recordingSpawn: SpawnFn = async (argv) => {
        calls.push([...argv]);
        // deploy() reads the compiled app's own SymbolReference.json right after compile()
        // returns — the fake alc.exe call must actually produce one, same as a real compile.
        const out = argv.find((a) => a.startsWith("/out:"))?.slice("/out:".length);
        if (argv[0]?.includes("alc") && out !== undefined) {
          await Bun.write(out, buildFakeApp({ Codeunits: [] }));
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      };
      const backend = new BcDevMcpBackend(
        {
          mcpCommand: ["unused"],
          project: "/al",
          server: "http://bc",
          serverInstance: "BC",
          ...(await controlStaging(dir)),
        },
        undefined,
        makeDeployment(dir, { Codeunits: [] }, { spawn: recordingSpawn }),
      );
      const artifact = await backend.deploy(dir);
      expect(calls).toHaveLength(2);
      expect(calls[0]?.[0]).toBe("C:/fake/alc.exe");
      expect(calls[1]?.[0]).toBe("C:/fake/altool.exe");
      expect(calls[1]?.[1]).toBe("publishapp");
      expect(artifact.artifactId).toBe(TEST_ARTIFACT_ID);
      expect(artifact.appId).toBe(TEST_APP_ID);
      expect(artifact.appVersion).toBe("1.0.20653.100");
      // No fixed filename anywhere: the .app path is content-addressed per artifact.
      expect(artifact.appPath).not.toContain("lethal-instrumented");
      expect(artifact.appPath).toContain(TEST_ARTIFACT_ID);
    } finally {
      await rmStaged(dir);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("throws a typed DeploymentError when identity reports a different artifact", async () => {
    const dir = scratch("lethal-bcdev-deploy-mismatch-");
    try {
      await writeDeployInputs(dir);
      const backend = new BcDevMcpBackend(
        {
          mcpCommand: ["unused"],
          project: "/al",
          server: "http://bc",
          serverInstance: "BC",
          ...(await controlStaging(dir)),
        },
        undefined,
        makeDeployment(dir, { Codeunits: [] }, { reportedIdentity: "f".repeat(32) }),
      );
      const err = await backend.deploy(dir).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(DeploymentError);
      expect((err as DeploymentError).outcome).toBe("indeterminate");
      expect(String(err)).toMatch(/identity mismatch/);
    } finally {
      await rmStaged(dir);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("throws a typed PublishFailedError — never DeploymentError — when the publish call itself demonstrably fails (R65/R90)", async () => {
    const dir = scratch("lethal-bcdev-deploy-publish-fail-");
    try {
      await writeDeployInputs(dir);
      // Overwrite the shared fixture's empty manifest: three guards, all in ONE file, so
      // PublishFailedError.guardCount/file have something real to carry.
      const mutantEntry = (mutantId: string) => ({
        mutantId,
        file: "Foo.Codeunit.al",
        startIndex: 0,
        endIndex: 1,
        startLine: 1,
        operatorName: "lethal.void-method-call",
        operatorVersion: "1",
        astHash: "h",
        objectType: "codeunit",
        codeunitId: 79100,
        codeunitName: "Foo",
        procedureName: "P1",
        originalText: "a",
        mutatedText: "",
      });
      await Bun.write(
        join(dir, "mutant-manifest.json"),
        JSON.stringify({
          selectorIds: { selectorId: 1, controlId: 2, tableId: 3 },
          artifactId: TEST_ARTIFACT_ID,
          mutants: [mutantEntry("m1"), mutantEntry("m2"), mutantEntry("m3")],
        }),
      );
      // R-307 section 4: the manifest's object must be declared and mapped, or deploy() refuses
      // before it ever reaches the publish this test is about.
      await Bun.write(
        join(dir, "Foo.Codeunit.al"),
        'codeunit 79100 "Foo"\n{\n    procedure P1()\n    begin\n    end;\n}\n',
      );
      // alc "compiles" normally; altool "runs" but reports exit 1, so
      // ContainerDeployer.publish() THROWS — a genuine, observed publish failure, not merely an
      // identity puzzle. reportedIdentity is pinned to a well-formed but WRONG id regardless of
      // whether publishapp was ever called, so verification never confirms either —
      // decidePublishOutcome(false, mismatch) = "failed".
      const failingSpawn: SpawnFn = async (argv) => {
        const out = argv.find((a) => a.startsWith("/out:"))?.slice("/out:".length);
        if (argv[0]?.includes("alc") && out !== undefined) {
          await Bun.write(out, buildFakeApp({ Codeunits: [{ Id: 79100, Name: "Foo" }] }));
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (argv[1] === "publishapp") {
          return { exitCode: 1, stdout: "", stderr: "simulated altool failure" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      };
      const backend = new BcDevMcpBackend(
        {
          mcpCommand: ["unused"],
          project: "/al",
          server: "http://bc",
          serverInstance: "BC",
          ...(await controlStaging(dir)),
        },
        undefined,
        makeDeployment(
          dir,
          { Codeunits: [{ Id: 79100, Name: "Foo" }] },
          {
            spawn: failingSpawn,
            reportedIdentity: "f".repeat(32),
          },
        ),
      );
      const err = await backend.deploy(dir).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PublishFailedError);
      expect(err).not.toBeInstanceOf(DeploymentError);
      const pfe = err as PublishFailedError;
      expect(pfe.guardCount).toBe(3);
      expect(pfe.file).toBe("Foo.Codeunit.al");
      expect(pfe.tier).toBe("http://bc|BC");
      expect(pfe.message.length).toBeGreaterThan(0);
      expect(pfe.message).toContain("altool publishapp failed");
      expect(pfe.detail).toBe(pfe.message);
    } finally {
      await rmStaged(dir);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("injects the LethAL Control dependency into the staged app.json, stages the symbol, leaves the original untouched, and reclaims the staged copy", async () => {
    const dir = scratch("lethal-bcdev-deploy-stage-");
    try {
      await writeDeployInputs(dir);
      let capturedProjectDir: string | undefined;
      // Captured DURING compile(), not re-read after deploy() returns: deploy() now cleans up
      // its staged copy in a `finally` right after compile() settles (Important-1 fix), so by
      // the time this test can inspect anything, `capturedProjectDir` no longer exists on disk.
      let capturedAppJson: { dependencies?: Array<{ id: string }> } | undefined;
      let capturedSymbol: Buffer | undefined;
      const fakeCompiler = {
        compile: async (input: CompileInput) => {
          capturedProjectDir = input.projectDir;
          // R552: the symbol is in the backend's package-cache copy, read DURING compile.
          if (input.packageCacheCopyPath !== undefined) {
            capturedSymbol = await readFile(join(input.packageCacheCopyPath, "lethal-control.app"));
          }
          capturedAppJson = JSON.parse(
            await readFile(join(input.projectDir, "app.json"), "utf8"),
          ) as { dependencies?: Array<{ id: string }> };
          // deploy() reads the returned appPath's own SymbolReference.json right after compile()
          // returns (AppMethodIndex.fromAppFile) — must be a real, readable fake .app zip.
          const appPath = join(dir, "fake.app");
          await Bun.write(appPath, buildFakeApp({ Codeunits: [] }));
          return {
            artifactId: input.artifactId,
            appId: input.appId,
            appVersion: input.appVersion,
            appPath,
            sha256: "0".repeat(64),
            mutantManifest: input.mutantManifest,
            appManifest: input.appManifest,
          };
        },
      } as unknown as ArtifactCompiler;
      const { controlSymbolPath, packageCachePath } = await controlStaging(dir);
      const backend = new BcDevMcpBackend(
        {
          mcpCommand: ["unused"],
          project: "/al",
          server: "http://bc",
          serverInstance: "BC",
          controlSymbolPath,
          packageCachePath,
        },
        undefined,
        {
          compiler: fakeCompiler,
          deployer: { publish: async () => {} } as unknown as ContainerDeployer,
          verifier: {
            verify: async () => ({ status: "accepted" as const }),
          } as unknown as DeploymentVerifier,
          harnessVerifier: fakeHarnessVerifier(),
        },
      );
      await backend.deploy(dir);
      await backend.close();

      expect(capturedProjectDir).toBeDefined();
      expect(capturedAppJson?.dependencies?.some((d) => d.id === CONTROL_APP_ID)).toBe(true);

      // The shared instrumentedDir's own app.json — never mutated. al-runner reads this exact
      // dir directly, so any dependency leaking into it would break al-runner's dependency-free
      // compile.
      const originalAppJson = JSON.parse(await readFile(join(dir, "app.json"), "utf8")) as {
        dependencies?: unknown[];
      };
      expect(originalAppJson.dependencies).toBeUndefined();

      // R552: staged where alc reads it, with the control symbol's own bytes, and NOT in the
      // user's package cache.
      expect(capturedSymbol?.equals(await readFile(controlSymbolPath))).toBe(true);
      expect(await readdir(packageCachePath).catch(() => [])).not.toContain("lethal-control.app");

      // Important-1 fix: deploy() reclaims its staged compile copy once compile() settles —
      // each batch has a distinct batchDir, so leaving `${batchDir}-staged` behind would
      // accumulate one full instrumented-project copy per batch across a session.
      await expect(stat(capturedProjectDir as string)).rejects.toThrow();
    } finally {
      await rmStaged(dir);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test(
    "reclaims the staged compile copy even when compile() throws",
    async () => {
      const dir = scratch("lethal-bcdev-deploy-stage-cleanup-throws-");
      try {
        await writeDeployInputs(dir);
        const fakeCompiler = {
          compile: async () => {
            throw new AlcCompileError("boom");
          },
        } as unknown as ArtifactCompiler;
        const backend = new BcDevMcpBackend(
          {
            mcpCommand: ["unused"],
            project: "/al",
            server: "http://bc",
            serverInstance: "BC",
            ...(await controlStaging(dir)),
          },
          undefined,
          {
            compiler: fakeCompiler,
            deployer: {} as ContainerDeployer,
            verifier: {} as DeploymentVerifier,
            harnessVerifier: fakeHarnessVerifier(),
          },
        );
        await expect(backend.deploy(dir)).rejects.toBeInstanceOf(AlcCompileError);
        // Even on a compile failure, the staged copy must not linger — same `finally` cleanup as
        // the success path above.
        await expect(stat(`${dir}-staged`)).rejects.toThrow();
      } finally {
        await rmStaged(dir);
        await rm(dir, { recursive: true, force: true });
      }
      // R708: a long lock costs 4.5 s in deploy() and 4.5 s more in rmStaged: past Bun's 5 s default.
    },
    ownTimeout(15_000),
  );

  test(
    "R734: an alc rejection in deploy() happens before any publish or verify call",
    async () => {
      const dir = scratch("lethal-bcdev-deploy-alc-before-publish-");
      try {
        await writeDeployInputs(dir);
        const calls = { compile: 0, publish: 0, verify: 0 };
        const backend = new BcDevMcpBackend(
          {
            mcpCommand: ["unused"],
            project: "/al",
            server: "http://bc",
            serverInstance: "BC",
            ...(await controlStaging(dir)),
          },
          undefined,
          {
            compiler: {
              compile: async () => {
                calls.compile++;
                throw new AlcCompileError("Sandbox.al(5,9): error AL0001: boom");
              },
            } as unknown as ArtifactCompiler,
            deployer: {
              publish: async () => {
                calls.publish++;
              },
            } as unknown as ContainerDeployer,
            verifier: {
              verify: async () => {
                calls.verify++;
                return { kind: "absent" };
              },
            } as unknown as DeploymentVerifier,
            harnessVerifier: fakeHarnessVerifier(),
          },
        );
        await expect(backend.deploy(dir)).rejects.toBeInstanceOf(AlcCompileError);
        expect(calls).toEqual({ compile: 1, publish: 0, verify: 0 });
      } finally {
        await rmStaged(dir);
        await rm(dir, { recursive: true, force: true });
      }
    },
    ownTimeout(15_000),
  );

  /** R708: a deployment whose compile throws and whose staged-copy removal is the given fake. */
  async function stagedCleanupBackend(
    dir: string,
    removeDir: (path: string) => Promise<void>,
  ): Promise<BcDevMcpBackend> {
    const fakeCompiler = {
      compile: async () => {
        throw new AlcCompileError("boom");
      },
    } as unknown as ArtifactCompiler;
    return new BcDevMcpBackend(
      {
        mcpCommand: ["unused"],
        project: "/al",
        server: "http://bc",
        serverInstance: "BC",
        ...(await controlStaging(dir)),
      },
      undefined,
      {
        compiler: fakeCompiler,
        deployer: {} as ContainerDeployer,
        verifier: {} as DeploymentVerifier,
        harnessVerifier: fakeHarnessVerifier(),
        removeDir,
      },
    );
  }

  test("R708: a staged copy that cannot be removed is named in a warning and never masks the compile error", async () => {
    const dir = scratch("lethal-bcdev-deploy-stage-cleanup-warns-");
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const removed: string[] = [];
    try {
      await writeDeployInputs(dir);
      const backend = await stagedCleanupBackend(dir, async (path) => {
        removed.push(path);
        // The first call is stageForCompile clearing a stale copy (none here); the second is the
        // cleanup after the compile.
        if (removed.length === 1) return;
        throw Object.assign(new Error("EBUSY: locked"), { code: "EBUSY" });
      });
      await expect(backend.deploy(dir)).rejects.toBeInstanceOf(AlcCompileError);
      expect(removed).toEqual([`${dir}-staged`, `${dir}-staged`]);
      const warned = warn.mock.calls.map((c) => String(c[0]));
      expect(
        warned.filter(
          (m) =>
            m.includes("could not remove the staged compile copy") && m.includes(`${dir}-staged`),
        ).length,
      ).toBe(1);
    } finally {
      warn.mockRestore();
      await rmStaged(dir);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("R708: stageForCompile refuses by name when a stale staged copy is still there after clearing", async () => {
    const dir = scratch("lethal-bcdev-deploy-stage-stale-");
    try {
      await writeDeployInputs(dir);
      await mkdir(`${dir}-staged`, { recursive: true });
      const backend = await stagedCleanupBackend(dir, async () => {});
      const err = await backend.deploy(dir).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ArtifactPrepareError);
      expect(String(err)).toContain(`${dir}-staged`);
    } finally {
      await rmStaged(dir);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("calls harnessVerifier.verify() unconditionally and aborts before compile if it throws", async () => {
    const dir = scratch("lethal-bcdev-deploy-harness-abort-");
    try {
      await writeDeployInputs(dir);
      const compile = mock(async () => {
        throw new Error("compile must not be called");
      });
      const fakeCompiler = { compile } as unknown as ArtifactCompiler;
      const verify = mock(async () => {
        throw new HarnessVerificationError("bad harness");
      });
      const backend = new BcDevMcpBackend(
        {
          mcpCommand: ["unused"],
          project: "/al",
          server: "http://bc",
          serverInstance: "BC",
          ...(await controlStaging(dir)),
        },
        undefined,
        {
          compiler: fakeCompiler,
          deployer: {} as ContainerDeployer,
          verifier: {} as DeploymentVerifier,
          harnessVerifier: { verify } as unknown as HarnessVerifier,
        },
      );
      await expect(backend.deploy(dir)).rejects.toBeInstanceOf(HarnessVerificationError);
      expect(verify).toHaveBeenCalledTimes(1);
      expect(compile).not.toHaveBeenCalled();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("BcDevMcpBackend.compilePlainCheck (R461)", () => {
  test("compiles the dir as given: no Control dependency staged, no altool, no .app left", async () => {
    const dir = scratch("lethal-bcdev-plaincheck-");
    try {
      const plain = join(dir, "plain");
      await mkdir(plain);
      const appJson = JSON.stringify({ id: TEST_APP_ID, name: "Fixture", version: "1.0.0.0" });
      await Bun.write(join(plain, "app.json"), appJson);
      const calls: string[][] = [];
      let appJsonSeen = "";
      const spawn: SpawnFn = async (argv) => {
        calls.push([...argv]);
        const project = argv.find((a) => a.startsWith("/project:"))?.slice("/project:".length);
        if (project !== undefined) appJsonSeen = await readFile(join(project, "app.json"), "utf8");
        const out = argv.find((a) => a.startsWith("/out:"))?.slice("/out:".length);
        if (out !== undefined) await Bun.write(out, "plain-app-bytes");
        return { exitCode: 0, stdout: "", stderr: "" };
      };
      const staging = await controlStaging(dir);
      const backend = new BcDevMcpBackend(
        {
          mcpCommand: ["unused"],
          project: "/al",
          server: "http://bc",
          serverInstance: "BC",
          ...staging,
        },
        undefined,
        makeDeployment(dir, { Codeunits: [] }, { spawn }),
      );
      await backend.compilePlainCheck(plain);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.[0]).toBe("C:/fake/alc.exe");
      expect(calls[0]).toContain(`/project:${plain.replaceAll("\\", "/")}`);
      expect(calls[0]).toContain(
        `/packagecachepath:${staging.packageCachePath.replaceAll("\\", "/")}`,
      );
      expect(appJsonSeen).toBe(appJson);
      expect(await readdir(staging.packageCachePath).catch(() => [])).not.toContain(
        "lethal-control.app",
      );
      expect((await readdir(dir)).filter((f) => f.endsWith(".app"))).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a failed compile leaves no partial plain-check.app, and the error is alc's own", async () => {
    const dir = scratch("lethal-bcdev-plaincheck-fail-");
    try {
      const plain = join(dir, "plain");
      await mkdir(plain);
      await Bun.write(join(plain, "app.json"), "{}");
      // alc writes its output, then exits non-zero: the shape of a crash mid-emit.
      const spawn: SpawnFn = async (argv) => {
        const out = argv.find((a) => a.startsWith("/out:"))?.slice("/out:".length);
        if (out !== undefined) await Bun.write(out, "partial");
        return { exitCode: 1, stdout: "error AL0001: boom", stderr: "" };
      };
      const backend = new BcDevMcpBackend(
        {
          mcpCommand: ["unused"],
          project: "/al",
          server: "http://bc",
          serverInstance: "BC",
          ...(await controlStaging(dir)),
        },
        undefined,
        makeDeployment(dir, { Codeunits: [] }, { spawn }),
      );
      const err = await backend.compilePlainCheck(plain).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AlcCompileError);
      expect((err as Error).message).toContain("error AL0001: boom");
      expect((await readdir(dir)).filter((f) => f.endsWith(".app"))).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("BcDevMcpBackend.compileCheck", () => {
  test("compiles without ever spawning altool (no publish, no verify)", async () => {
    const dir = scratch("lethal-bcdev-compilecheck-test-");
    try {
      await writeDeployInputs(dir);
      const calls: string[][] = [];
      const recordingSpawn: SpawnFn = async (argv) => {
        calls.push([...argv]);
        const out = argv.find((a) => a.startsWith("/out:"))?.slice("/out:".length);
        if (argv[0]?.includes("alc") && out !== undefined) {
          await Bun.write(out, buildFakeApp({ Codeunits: [] }));
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      };
      const backend = new BcDevMcpBackend(
        {
          mcpCommand: ["unused"],
          project: "/al",
          server: "http://bc",
          serverInstance: "BC",
          ...(await controlStaging(dir)),
        },
        undefined,
        makeDeployment(dir, { Codeunits: [] }, { spawn: recordingSpawn }),
      );
      await backend.compileCheck(dir);
      // Exactly the one alc invocation — never altool, unlike deploy()'s 2 calls (see the
      // sibling "invokes compiler then deployer" test above).
      expect(calls).toHaveLength(1);
      expect(calls[0]?.[0]).toBe("C:/fake/alc.exe");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("throws AlcCompileError on a compiler rejection, without ever spawning altool", async () => {
    const dir = scratch("lethal-bcdev-compilecheck-fail-");
    try {
      await writeDeployInputs(dir);
      const calls: string[][] = [];
      const failSpawn: SpawnFn = async (argv) => {
        calls.push([...argv]);
        if (argv[0]?.includes("alc")) return { exitCode: 1, stdout: "", stderr: "AL0001: boom" };
        return { exitCode: 0, stdout: "", stderr: "" };
      };
      const backend = new BcDevMcpBackend(
        {
          mcpCommand: ["unused"],
          project: "/al",
          server: "http://bc",
          serverInstance: "BC",
          ...(await controlStaging(dir)),
        },
        undefined,
        makeDeployment(dir, { Codeunits: [] }, { spawn: failSpawn }),
      );
      const err = await backend.compileCheck(dir).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AlcCompileError);
      expect(calls.some((c) => c[0]?.includes("altool"))).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("deletes the candidate .app it wrote — bisection candidates must not accumulate in outputDir", async () => {
    const dir = scratch("lethal-bcdev-compilecheck-cleanup-");
    try {
      await writeDeployInputs(dir);
      const backend = new BcDevMcpBackend(
        {
          mcpCommand: ["unused"],
          project: "/al",
          server: "http://bc",
          serverInstance: "BC",
          ...(await controlStaging(dir)),
        },
        undefined,
        makeDeployment(dir, { Codeunits: [] }),
      );
      await backend.compileCheck(dir);
      const appsAfter = (await readdir(dir)).filter((f) => f.endsWith(".app"));
      expect(appsAfter).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // Task 14 fold-in: the post-compile cleanup `rm(artifact.appPath, ...)` must be best-effort —
  // a failed cleanup (e.g. a transient Windows file lock) must never mask an already-decided
  // compile result behind an unrelated fs error. Provoked without relying on any OS-specific
  // locking behavior: a fake `writeArtifact` places the "compiled" artifact at a DIRECTORY path
  // instead of a file, so `rm(appPath, { force: true })` (no `recursive: true`) throws on the
  // directory regardless of platform — `force` only ignores a MISSING path, never a real fs
  // error like this one.
  test("compileCheck swallows a cleanup rm failure (does not mask the compile result)", async () => {
    const dir = scratch("lethal-bcdev-compilecheck-rmfail-");
    try {
      await writeDeployInputs(dir);
      const io: ArtifactIo = {
        spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        readArtifact: async () => new Uint8Array([1, 2, 3]),
        writeArtifact: async (_from, to) => {
          await mkdir(to, { recursive: true }); // appPath now names a directory, not a file
        },
      };
      const compiler = new ArtifactCompiler(
        { alcPath: "C:/fake/alc.exe", packageCachePath: "C:/fake/.alpackages", outputDir: dir },
        io,
      );
      const backend = new BcDevMcpBackend(
        {
          mcpCommand: ["unused"],
          project: "/al",
          server: "http://bc",
          serverInstance: "BC",
          ...(await controlStaging(dir)),
        },
        undefined,
        {
          compiler,
          deployer: {} as ContainerDeployer,
          verifier: {} as DeploymentVerifier,
          harnessVerifier: fakeHarnessVerifier(),
        },
      );
      await expect(backend.compileCheck(dir)).resolves.toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // The specific clobber the brief warns about: `deploy()` sets `this.methodIndex` from
  // whatever it just compiled, so `run()`'s coverage resolution can map a wire methodId back to
  // a procedure name. A bisection candidate compiled through compileCheck() must NEVER replace
  // it — it describes the REAL artifact `run()` is about to execute tests against, not a
  // narrowed, possibly-different candidate subset.
  //
  // Proven end to end (not by inspecting private fields): deploy(dirA) compiles a symbol
  // reference naming methodId 333 "ApplyAudit". compileCheck(dirB) then compiles a DIFFERENT
  // candidate whose symbol reference names the SAME methodId "RenamedAudit" — if compileCheck
  // ever reassigned methodIndex, the run below would resolve 333 to "RenamedAudit"; it must
  // still report dirA's "ApplyAudit". (The pre-R63 observable was the local-procedure fallback;
  // that fallback is gone, so the clobber is now observed at the methodIndex itself.)
  test("a candidate compile does not overwrite the coverage index deploy() established", async () => {
    const dirA = scratch("lethal-bcdev-compilecheck-clobber-a-");
    const dirB = scratch("lethal-bcdev-compilecheck-clobber-b-");
    const outputDir = scratch("lethal-bcdev-compilecheck-clobber-out-");
    try {
      await writeDeployInputs(dirA);
      await writeDeployInputs(dirB);
      await Bun.write(
        join(dirA, "SandboxLogic.Codeunit.al"),
        [
          'codeunit 79000 "Sandbox Logic"',
          "{",
          "    procedure ApplyAudit(Amount: Decimal)",
          "    begin",
          "    end;",
          "}",
          "",
        ].join("\n"),
      );
      await Bun.write(
        join(dirB, "SandboxLogic.Codeunit.al"),
        [
          'codeunit 79000 "Sandbox Logic"',
          "{",
          "    procedure RenamedAudit(Amount: Decimal)",
          "    begin",
          "    end;",
          "}",
          "",
        ].join("\n"),
      );
      // Each alc invocation writes the NEXT symbol reference: deploy() sees 333=ApplyAudit,
      // compileCheck() sees 333=RenamedAudit.
      const symbolReferences = [
        {
          Codeunits: [
            { Id: 79000, Name: "Sandbox Logic", Methods: [{ Id: 333, Name: "ApplyAudit" }] },
          ],
        },
        {
          Codeunits: [
            { Id: 79000, Name: "Sandbox Logic", Methods: [{ Id: 333, Name: "RenamedAudit" }] },
          ],
        },
      ];
      let compiles = 0;
      const spawn: SpawnFn = async (argv) => {
        const out = argv.find((a) => a.startsWith("/out:"))?.slice("/out:".length);
        if (argv[0]?.includes("alc") && out !== undefined) {
          const ref = symbolReferences[Math.min(compiles, symbolReferences.length - 1)];
          compiles++;
          await Bun.write(out, buildFakeApp(ref));
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      };
      const deployment = makeDeployment(outputDir, symbolReferences[0] ?? {}, { spawn });
      const server = new McpServer({ name: "fake-bc-dev", version: "0.0.0" });
      server.registerTool("bcdev_test_run", { inputSchema: anyArgs }, async () => ({
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              results: [
                {
                  codeunitId: 79100,
                  method: "ClampPercentRuns",
                  status: "passed",
                  durationMs: 1,
                  output: "",
                },
              ],
              coverage: [
                {
                  testObjectId: 79100,
                  testMethodId: 111,
                  // methodId 333 resolves by name through whichever SymbolReference methodIndex
                  // currently holds — dirA's (correct) or dirB's (the clobber being tested).
                  coveredProcedures: [{ objectType: 5, objectId: 79000, methodId: 333 }],
                },
              ],
            }),
          },
        ],
      }));
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      void server.connect(serverTransport);
      const backend = new BcDevMcpBackend(
        {
          mcpCommand: ["unused"],
          project: "/al",
          server: "http://bc",
          serverInstance: "BC",
          ...(await controlStaging(outputDir)),
        },
        () => clientTransport,
        deployment,
      );

      await backend.deploy(dirA);
      await backend.compileCheck(dirB); // a bisection candidate against a DIFFERENT source tree

      const v = await backend.run(
        { codeunitId: 79100, codeunitName: "Sandbox Tests", method: "ClampPercentRuns" },
        { coverage: "procedure", timeoutMs: 5000 },
      );
      expect(v.coverage?.entries).toEqual([
        { objectType: "Codeunit", objectId: 79000, procedure: "ApplyAudit" },
      ]);
    } finally {
      await rmStaged(dirA); // deploy()'s own staged copy — compileCheck() cleans dirB's internally
      await rm(dirA, { recursive: true, force: true });
      await rm(dirB, { recursive: true, force: true });
      await rm(outputDir, { recursive: true, force: true });
    }
  });
});

// C02-05 Task 5: `compileTestApp`/`publishTestApp` are thin hand-offs to the module in
// test-app-publish.ts (Tasks 3-4, tested exhaustively there). These tests only pin the WIRING:
// the backend's own compiler/control symbol reach compileTestApp, and its own deployer/
// fetchPublishedAppPackage reach publishTestApp, never the MCP client, never a server call for
// compileTestApp.
describe("BcDevMcpBackend.compileTestApp / publishTestApp (C02-05)", () => {
  const TESTS_APP_ID = "22222222-2222-2222-2222-222222222222";
  const navxManifest = (id: string, name: string, version: string) =>
    `<?xml version="1.0" encoding="utf-8"?><Package xmlns="http://schemas.microsoft.com/navx/2015/manifest"><App Id="${id}" Name="${name}" Publisher="LethAL" Version="${version}" /></Package>`;

  function fakeTarget(dir: string): BoundArtifact {
    return {
      appId: TEST_APP_ID,
      artifactId: TEST_ARTIFACT_ID,
      sha256: "b".repeat(64),
      appPath: join(dir, "bound.app"),
      instrumentedDir: dir,
      appBytes: new TextEncoder().encode("fake-bound-app-bytes"),
      appJsonText: "{}",
      alSources: [],
      renamedMemberNames: new Map(),
      manifestObjectKeys: new Set(),
    };
  }

  test("compileTestApp uses the backend's own compiler and control symbol, and calls no server", async () => {
    const dir = scratch("lethal-bcdev-compiletestapp-");
    try {
      await Bun.write(
        join(dir, "app.json"),
        JSON.stringify({
          id: TESTS_APP_ID,
          name: "LethAL Sandbox Tests",
          publisher: "LethAL",
          version: "1.0.0.2",
        }),
      );
      // compileTestApp parses the control symbol's own manifest identity (readAppIdentity), so
      // unlike controlStaging()'s plain-string fixture (deploy()/compileCheck() only `cp` it) this
      // must be a real, parseable package.
      const controlSymbolPath = join(dir, "lethal-control.app");
      await Bun.write(
        controlSymbolPath,
        buildFakeAppWithEntries({
          "NavxManifest.xml": navxManifest(CONTROL_APP_ID, "LethAL Control", "1.0.0.18"),
        }),
      );

      const calls: string[][] = [];
      let cacheFiles: Buffer[] = [];
      const recordingSpawn: SpawnFn = async (argv) => {
        calls.push([...argv]);
        const cache = argv
          .find((a) => a.startsWith("/packagecachepath:"))
          ?.slice("/packagecachepath:".length);
        if (cache !== undefined) {
          cacheFiles = await Promise.all(
            (await readdir(cache)).map((f) => readFile(join(cache, f))),
          );
        }
        const out = argv.find((a) => a.startsWith("/out:"))?.slice("/out:".length);
        if (argv[0]?.includes("alc") && out !== undefined) {
          await Bun.write(out, buildFakeApp({ Codeunits: [] }));
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      };

      // A real (fake) MCP server whose tool handler must never be reached.
      const runHandler = mock((_args: unknown) => ({ results: [] }));
      const server = new McpServer({ name: "fake-bc-dev", version: "0.0.0" });
      server.registerTool("bcdev_test_run", { inputSchema: anyArgs }, async (args: unknown) => ({
        content: [{ type: "text" as const, text: JSON.stringify(runHandler(args)) }],
      }));
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      void server.connect(serverTransport);

      const backend = new BcDevMcpBackend(
        {
          mcpCommand: ["unused"],
          project: "/al",
          server: "http://bc",
          serverInstance: "BC",
          controlSymbolPath,
          packageCachePath: join(dir, ".alpackages-unused"),
        },
        () => clientTransport,
        makeDeployment(dir, { Codeunits: [] }, { spawn: recordingSpawn }),
      );
      const fetchSpy = spyOn(backend, "fetchPublishedAppPackage");

      const app = await backend.compileTestApp(dir, fakeTarget(dir));

      expect(calls).toHaveLength(1); // alc only: no altool, no MCP call, no server read
      expect(calls[0]?.[0]).toBe("C:/fake/alc.exe");
      const controlBytes = await readFile(controlSymbolPath);
      expect(cacheFiles.some((b) => b.equals(controlBytes))).toBe(true);
      expect(runHandler).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(app.appId).toBe(TESTS_APP_ID);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("publishTestApp publishes with the backend's deployer and reads back from dev/packages", async () => {
    const dir = scratch("lethal-bcdev-publishtestapp-");
    try {
      const OLD = buildFakeAppWithEntries({
        "NavxManifest.xml": navxManifest(TESTS_APP_ID, "LethAL Sandbox Tests", "1.0.0.2"),
      });
      const NEW = buildFakeAppWithEntries({
        "NavxManifest.xml": navxManifest(TESTS_APP_ID, "LethAL Sandbox Tests", "1.0.0.2"),
        "src/T.al": "new",
      });
      const appPath = join(dir, "compiled-testapp.app");
      await Bun.write(appPath, NEW);
      const app = {
        appPath,
        sha256: hashPackage(NEW),
        packageHash: hashPackage(NEW),
        identity: `package:${hashPackage(NEW)}`,
        appId: TESTS_APP_ID,
        name: "LethAL Sandbox Tests",
        publisher: "LethAL",
        version: "1.0.0.2",
        compiledAgainst: { artifactId: TEST_ARTIFACT_ID, sha256: "b".repeat(64) },
      };

      const calls: string[][] = [];
      const recordingSpawn: SpawnFn = async (argv) => {
        calls.push([...argv]);
        return { exitCode: 0, stdout: "", stderr: "" };
      };
      const backend = new BcDevMcpBackend(
        {
          mcpCommand: ["unused"],
          project: "/al",
          server: "http://bc",
          serverInstance: "BC",
          env: { BC_DEV_USER: "u", BC_DEV_PASSWORD: "p" },
          ...UNUSED_STAGING_CFG,
        },
        undefined,
        makeDeployment(dir, {}, { spawn: recordingSpawn }),
      );

      // publishTestApp's wrapper calls `this.fetchPublishedAppPackage(k)` with no fetchFn override
      // (production always uses bcFetch), so to observe the URLs it actually builds, the spy
      // forwards to the REAL implementation with a recording fetchFn substituted for bcFetch.
      const seenUrls: string[] = [];
      const queue: Array<Uint8Array | undefined> = [new Uint8Array(OLD), new Uint8Array(NEW)];
      const original = backend.fetchPublishedAppPackage.bind(backend);
      spyOn(backend, "fetchPublishedAppPackage").mockImplementation(
        async (a: { readonly publisher: string; readonly name: string }) =>
          original(a, async (url) => {
            seenUrls.push(String(url));
            const next = queue.shift();
            return next === undefined
              ? new Response("", { status: 404 })
              : new Response(next, { status: 200 });
          }),
      );

      const log: string[] = [];
      const fence: LeaseFence = {
        publish: async (run) => {
          log.push("begin");
          const r = await run();
          log.push("end");
          return r;
        },
      };

      const published = await backend.publishTestApp(fence, app);

      expect(published.sha256).toBe(hashPackage(NEW));
      expect(calls).toHaveLength(1); // altool only: publishTestApp never compiles
      expect(calls[0]?.[0]).toBe("C:/fake/altool.exe");
      expect(calls[0]?.[2]).toBe(appPath);
      expect(seenUrls).toHaveLength(2);
      for (const url of seenUrls) expect(url).toContain("appName=LethAL%20Sandbox%20Tests");
      expect(log).toEqual(["begin", "end"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a backend with no deployment refuses both", async () => {
    const backend = new BcDevMcpBackend({
      mcpCommand: ["unused"],
      project: "/al",
      server: "http://bc",
      serverInstance: "BC",
      ...UNUSED_STAGING_CFG,
    });
    await expect(backend.compileTestApp("C:/unused", fakeTarget("C:/unused"))).rejects.toThrow(
      "BcDevMcpBackend: no compiler/deployer/verifier configured",
    );
    const fence: LeaseFence = { publish: async (run) => run() };
    const app = {
      appPath: "C:/unused/x.app",
      sha256: "0".repeat(64),
      packageHash: "0".repeat(64),
      identity: `package:${"0".repeat(64)}`,
      appId: "x",
      name: "x",
      publisher: "x",
      version: "1.0.0.0",
      compiledAgainst: { artifactId: "a".repeat(32), sha256: "b".repeat(64) },
    };
    await expect(backend.publishTestApp(fence, app)).rejects.toThrow(
      "BcDevMcpBackend: no compiler/deployer/verifier configured",
    );
  });
});

/** A fake RunMutant transport factory backed by a fetch that records each request body and
 *  echoes an identity-matching `status:ran` / `result:2` (pass) response. `attestation` lets a
 *  caller override the echoed `observedAny`/`identityMismatch` wire fields (default: absent,
 *  i.e. `RunMutantTransport` maps them to `{observedAny:false, identityMismatch:false}`). */
function capturingRunMutantFactory(
  bodies: Array<Record<string, unknown>>,
  attestation: { observedAny?: boolean; identityMismatch?: boolean } = {},
) {
  const captureFetch = (async (_url: unknown, init?: RequestInit) => {
    const b = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(b);
    const inner = {
      status: "ran",
      testRunsBefore: 0,
      sessionId: 2037,
      workDate: "2026-11-19",
      targetAppId: b.targetAppId,
      artifactId: b.artifactId,
      attemptId: b.attemptId,
      mutantId: b.mutantId,
      codeunitId: b.testCodeunitId,
      method: b.testMethod,
      codeunitResults: JSON.stringify({ testResults: [{ method: b.testMethod, result: 2 }] }),
      // GH-24: every answer that ran carries this test's own reach attestation (1.0.0.19).
      observedActive: true,
      ...attestation,
    };
    return new Response(JSON.stringify({ value: JSON.stringify(inner) }), { status: 200 });
  }) as typeof fetch;
  return (targetAppId: string, artifactId: string, controlState: ControlState) =>
    new RunMutantTransport(
      {
        baseUrl: "http://bc:7048/BC",
        company: "CRONUS",
        username: "u",
        password: "p",
        tenant: "default",
      },
      targetAppId,
      artifactId,
      captureFetch,
      { controlState },
    );
}

describe("BcDevMcpBackend.activate — bookkeeping (Layer 5C-A)", () => {
  test("activate() never networks and never throws — no active client needed", async () => {
    const backend = new BcDevMcpBackend({
      mcpCommand: ["unused"],
      project: "/al",
      server: "http://bc",
      serverInstance: "BC",
      ...UNUSED_STAGING_CFG,
    });
    await backend.activate("M0007");
    await backend.activate(null);
    // No throw: there is no persistent server-side active state to set anymore.
  });

  test("run(coverage:none) before a successful deploy throws (transport not yet bound)", async () => {
    const backend = new BcDevMcpBackend({
      mcpCommand: ["unused"],
      project: "/al",
      server: "http://bc",
      serverInstance: "BC",
      ...UNUSED_STAGING_CFG,
    });
    await backend.activate("M0007");
    await expect(backend.run(ref, { coverage: "none", timeoutMs: 1000 })).rejects.toThrow(
      /RunMutant transport not configured/,
    );
  });

  // Layer 5C-B1: the transport is bound (deploy() succeeded), but the orchestrator hasn't called
  // setLease() yet — must fail loudly, never send a RunMutant with a missing/fabricated lease
  // tuple (the "empty-vs-empty match" this project treats as its signature bug).
  test("run(coverage:none) with a bound transport but no lease bound throws (setLease not called)", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const { backend, cleanup } = await makeBackendWithDeploy(
      () => ({ results: [] }),
      {},
      undefined,
      capturingRunMutantFactory(bodies),
    );
    try {
      await expect(backend.run(ref, { coverage: "none", timeoutMs: 1000 })).rejects.toThrow(
        /no lease bound/,
      );
      expect(bodies).toHaveLength(0); // never dispatched
    } finally {
      await cleanup();
    }
  });

  test("the activated mutant flows into RunMutant; activate(null) sends baseline", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const { backend, cleanup } = await makeBackendWithDeploy(
      () => ({ results: [] }),
      {},
      undefined,
      capturingRunMutantFactory(bodies),
    );
    try {
      backend.setLease(FAKE_LEASE);
      await backend.activate("M0003");
      const killed = await backend.run(ref, { coverage: "none", timeoutMs: 5000 });
      expect(killed.outcome).toBe("pass"); // fake echoes result:2

      await backend.activate(null);
      await backend.run(ref, { coverage: "none", timeoutMs: 5000 });

      expect(bodies[0]).toMatchObject({
        mutantId: "M0003",
        targetAppId: TEST_APP_ID,
        artifactId: TEST_ARTIFACT_ID,
        testCodeunitId: ref.codeunitId,
        testMethod: ref.method,
        leaseEpoch: FAKE_LEASE.epoch,
        leaseToken: FAKE_LEASE.token,
        serverGeneration: FAKE_LEASE.serverGeneration,
        opSeq: FAKE_LEASE.lastCompletedOpSeq + 1, // seeded from lastCompletedOpSeq, exactly-next
      });
      expect(bodies[1]).toMatchObject({
        mutantId: "",
        opSeq: FAKE_LEASE.lastCompletedOpSeq + 2, // incremented once per RunMutant call issued
      });
    } finally {
      await cleanup();
    }
  });

  // R734 A1: a mutant the redeployed manifest lists as isolated out is refused before any send.
  test("run() refuses a mutant the deployed manifest lists as isolated out; others still run", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const { backend, cleanup } = await makeBackendWithDeploy(
      () => ({ results: [] }),
      {},
      undefined,
      capturingRunMutantFactory(bodies),
      undefined,
      {
        isolatedOut: [
          { mutantId: "M0007", file: "F.al", startIndex: 1, endIndex: 2, operatorName: "op" },
        ],
      },
    );
    try {
      backend.setLease(FAKE_LEASE);
      await backend.activate("M0007");
      await expect(backend.run(ref, { coverage: "none", timeoutMs: 1000 })).rejects.toThrow(
        /not in the deployed artifact's manifest/,
      );
      expect(bodies).toHaveLength(0); // never dispatched
      await backend.activate("M0003");
      await backend.run(ref, { coverage: "none", timeoutMs: 1000 });
      expect(bodies).toHaveLength(1);
    } finally {
      await cleanup();
    }
  });

  // TestVerdict.attestation (backend.ts, design §G) is set by RunMutantTransport and must
  // survive BcDevMcpBackend.runViaTransport()'s pass-through unchanged — this is what lets the
  // orchestrator's clean-attestation gate (Task 5/10) see it from run()'s return value.
  test("bcdev run() carries transport attestation through", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const { backend, cleanup } = await makeBackendWithDeploy(
      () => ({ results: [] }),
      {},
      undefined,
      capturingRunMutantFactory(bodies, { observedAny: true, identityMismatch: false }),
    );
    try {
      backend.setLease(FAKE_LEASE);
      const v = await backend.run(ref, { coverage: "none", timeoutMs: 1000 });
      expect(v.attestation).toEqual({ observedAny: true, identityMismatch: false });
    } finally {
      await cleanup();
    }
  });
});

/** A fake RunMutant transport factory whose fetch always answers `status:"lease-invalid"` with
 *  the given `reason` (or none), echoing the request's own identity fields back — exactly what
 *  ControlApi.RunMutant's BuildStatus does on every phase-1 refusal (it echoes the caller's own
 *  input params regardless of status), so this must echo them too or the transport's identity
 *  guard (§I5) rejects the response before ever reaching the lease-invalid branch. Used to prove
 *  `BcDevMcpBackend.run()`'s pass-through never loses the distinction between a genuine lost
 *  lease and an "op-in-flight" same-attempt duplicate. */
function leaseInvalidRunMutantFactory(reason?: string) {
  const fetchFn = (async (_url: unknown, init?: RequestInit) => {
    const b = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const inner = {
      status: "lease-invalid",
      ...(reason !== undefined ? { reason } : {}),
      targetAppId: b.targetAppId,
      artifactId: b.artifactId,
      attemptId: b.attemptId,
      mutantId: b.mutantId,
      codeunitId: b.testCodeunitId,
      method: b.testMethod,
    };
    return new Response(JSON.stringify({ value: JSON.stringify(inner) }), { status: 200 });
  }) as typeof fetch;
  return (targetAppId: string, artifactId: string, controlState: ControlState) =>
    new RunMutantTransport(
      {
        baseUrl: "http://bc:7048/BC",
        company: "CRONUS",
        username: "u",
        password: "p",
        tenant: "default",
      },
      targetAppId,
      artifactId,
      fetchFn,
      { controlState },
    );
}

// THE BINDING REQUIREMENT (design §5/§8): a lease-invalid RunMutant result must never parse into
// anything a caller could mistake for a successful run, AND the op-in-flight sub-case (the
// caller's own attempt still active server-side) must stay distinguishable from a genuine lost
// lease all the way through BcDevMcpBackend.run()'s pass-through — never silently folded into an
// indistinguishable operation:"lease-lost".
describe("BcDevMcpBackend.run — lease-invalid pass-through (Layer 5C-B1)", () => {
  test("genuine lease-invalid (reason:'lease-invalid') -> error + operation:lease-lost, reason preserved", async () => {
    const { backend, cleanup } = await makeBackendWithDeploy(
      () => ({ results: [] }),
      {},
      undefined,
      leaseInvalidRunMutantFactory("lease-invalid"),
    );
    try {
      backend.setLease(FAKE_LEASE);
      const v = await backend.run(ref, { coverage: "none", timeoutMs: 1000 });
      expect(v.outcome).toBe("error");
      expect(v.operation).toBe("lease-lost");
      expect(v.leaseInvalidReason).toBe("lease-invalid");
      expect(requiresUnsafeLatch(v.operation ?? "completed-accepted")).toBe(true);
    } finally {
      await cleanup();
    }
  });

  test("op-in-flight duplicate claim -> error + operation:lease-lost BUT leaseInvalidReason:'op-in-flight' distinguishes it", async () => {
    const { backend, cleanup } = await makeBackendWithDeploy(
      () => ({ results: [] }),
      {},
      undefined,
      leaseInvalidRunMutantFactory("op-in-flight"),
    );
    try {
      backend.setLease(FAKE_LEASE);
      const v = await backend.run(ref, { coverage: "none", timeoutMs: 1000 });
      expect(v.outcome).toBe("error");
      expect(v.operation).toBe("lease-lost");
      // The distinguishing signal Task 8 must branch on BEFORE treating this as genuine loss.
      expect(v.leaseInvalidReason).toBe("op-in-flight");
    } finally {
      await cleanup();
    }
  });
});

describe("coverageMode", () => {
  // R58 rollout (spec step 5): the default flipped from "procedure" to "fenced" 2026-07-28,
  // gated on the DO differential — one runner for green set and verdicts, locals resolvable by
  // line (R63), and no bc-dev-mcp dependency. "procedure" survives one release as an escape
  // hatch and is then deleted (spec decision 2).
  test("defaults to fenced and probes status through the harness, never bc-dev-mcp", async () => {
    let harnessCalls = 0;
    const harnessVerifier = {
      verify: async () => {
        harnessCalls += 1;
        return { serverGeneration: "g1" } as never;
      },
    };
    // baseConfig() pins "procedure" for the hub tests — the default is only observable without it.
    const { coverageMode: _pinned, ...withoutMode } = baseConfig();
    const backend = new BcDevMcpBackend(
      withoutMode,
      () => {
        throw new Error("bc-dev-mcp must not be contacted by a default-configured backend");
      },
      { ...deploymentStub(), harnessVerifier } as never,
    );
    expect(backend.capabilities().coverage).toBe("fenced");
    const status = await backend.status();
    expect(status.ok).toBe(true);
    expect(harnessCalls).toBe(1);
  });

  test('reports coverage "none" when configured, keeping authoritative true', () => {
    const backend = new BcDevMcpBackend({ ...baseConfig(), coverageMode: "none" });
    expect(backend.capabilities().coverage).toBe("none");
    expect(backend.capabilities().authoritative).toBe(true);
  });

  test("R553: declares its own identity as bcdev", () => {
    expect(new BcDevMcpBackend(baseConfig()).capabilities().kind).toBe("bcdev");
  });

  test('status() in "none" mode probes the harness, never bc-dev-mcp', async () => {
    let harnessCalls = 0;
    const harnessVerifier = {
      verify: async () => {
        harnessCalls += 1;
        return { serverGeneration: "g1" } as never;
      },
    };
    const backend = new BcDevMcpBackend(
      { ...baseConfig(), coverageMode: "none" },
      () => {
        throw new Error("bc-dev-mcp must not be contacted in coverage:none mode");
      },
      { ...deploymentStub(), harnessVerifier } as never,
    );
    const status = await backend.status();
    expect(status.ok).toBe(true);
    expect(harnessCalls).toBe(1);
  });

  test('throws in "none" mode when no harness verifier was provided', async () => {
    const backend = new BcDevMcpBackend({ ...baseConfig(), coverageMode: "none" });
    await expect(backend.status()).rejects.toThrow(/harnessVerifier/);
  });

  // Ledger item m10 (final review): `harnessVerifier.verify()` itself throwing (a real HarnessInfo
  // failure — network error, HTTP 404, malformed response) must map to `{ok: false}` like every
  // other status() failure mode, never rethrow — the orchestrator's readiness gate expects a
  // BackendStatus, not an exception, from status().
  test('status() in "none" mode maps a harnessVerifier.verify() failure to {ok:false}, never a throw', async () => {
    const harnessVerifier = {
      verify: async () => {
        throw new Error("HarnessInfo failed: HTTP 404");
      },
    };
    const backend = new BcDevMcpBackend(
      { ...baseConfig(), coverageMode: "none" },
      () => {
        throw new Error("bc-dev-mcp must not be contacted in coverage:none mode");
      },
      { ...deploymentStub(), harnessVerifier } as never,
    );
    const status = await backend.status();
    expect(status.ok).toBe(false);
    expect(status.details).toContain("HarnessInfo failed");
  });
});

// A path-routed HTTPS portal (Continia) has no listener at bc-dev-mcp's OnPrem fallback port
// (7049) — the resolved port must actually reach the wire call, not just live on the config
// object. Asserted on the arguments bc-dev-mcp's OWN tool handler receives (McpServer +
// InMemoryTransport, the same live-round-trip pattern `makeBackend`/`statusHandler` already use
// in this file), not on a private-method reach-in, since `connectionParams()` is private and the
// wire arguments are the thing that actually matters.
describe("port in connectionParams", () => {
  test("omits port from bcdev_status's arguments when the config sets none", async () => {
    let seenArgs: Record<string, unknown> = {};
    const backend = makeBackend(
      () => ({ results: [] }),
      (args) => {
        seenArgs = args as Record<string, unknown>;
        return "ok";
      },
    );
    await backend.status();
    expect(seenArgs.port).toBeUndefined();
  });

  test("carries port through to bcdev_status's arguments when the config sets one", async () => {
    let seenArgs: Record<string, unknown> = {};
    const backend = makeBackend(
      () => ({ results: [] }),
      (args) => {
        seenArgs = args as Record<string, unknown>;
        return "ok";
      },
      { port: 443 },
    );
    await backend.status();
    expect(seenArgs.port).toBe(443);
  });
});
/**
 * R58 — `coverageMode: "fenced"`: per-procedure coverage collected on the SAME fenced session the
 * mutants run on. The three routing bugs these tests pin were all SILENT: each left the mode
 * looking configured and behaving like the old one.
 */
describe('coverageMode "fenced" (R58)', () => {
  /**
   * A fenced transport factory: records the URL and body of each call and answers with an
   * identity-echoing `ran` result carrying `coverageRows`. A REAL `RunMutantTransport` (not a stub)
   * so the action-name selection and the coverage parsing are both exercised end to end.
   */
  function fencedRunMutantFactory(
    calls: Array<{ url: string; body: Record<string, unknown> }>,
    coverageRows: unknown,
  ) {
    const captureFetch = (async (url: unknown, init?: RequestInit) => {
      const b = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push({ url: String(url), body: b });
      const inner = {
        status: "ran",
        testRunsBefore: 0,
        sessionId: 2037,
        workDate: "2026-11-19",
        targetAppId: b.targetAppId,
        artifactId: b.artifactId,
        attemptId: b.attemptId,
        mutantId: b.mutantId,
        codeunitId: b.testCodeunitId,
        method: b.testMethod,
        codeunitResults: JSON.stringify({ testResults: [{ method: b.testMethod, result: 2 }] }),
        // GH-24: every answer that ran carries this test's own reach attestation (1.0.0.19).
        observedActive: true,
        coverage: coverageRows,
      };
      return new Response(JSON.stringify({ value: JSON.stringify(inner) }), { status: 200 });
    }) as typeof fetch;
    return (targetAppId: string, artifactId: string, controlState: ControlState) =>
      new RunMutantTransport(
        { baseUrl: "http://bc:7048/BC", company: "CRONUS", username: "u", password: "p" },
        targetAppId,
        artifactId,
        captureFetch,
        { controlState },
      );
  }

  /** One codeunit whose lines are counted out, so the assertions below name real boundaries.
   *  1 codeunit 79100 "Ours"   2 {   3 procedure Alpha()   4 begin   5 end;   6 } */
  const OURS_AL = `codeunit 79100 "Ours"
{
    procedure Alpha()
    begin
    end;
}
`;

  /**
   * A deployed fenced backend over a REAL instrumented dir, so the line map is built from source
   * the way production builds it, and scoped by the compiled package's own symbol reference.
   */
  async function fencedBackend(
    calls: Array<{ url: string; body: Record<string, unknown> }>,
    coverageRows: unknown,
    idRangesOverride?: Record<string, unknown>,
    transportFactory: ReturnType<typeof fencedRunMutantFactory> = fencedRunMutantFactory(
      calls,
      coverageRows,
    ),
  ): Promise<{ backend: BcDevMcpBackend; cleanup: () => Promise<void> }> {
    const outputDir = scratch("lethal-fenced-test-");
    await writeDeployInputs(outputDir);
    // The fenced path reads the artifact's OWN idRanges out of this file to build the server-side
    // `Code Coverage."Object ID"` filter — see `coverageObjectIdFilterOf`.
    const appJsonPath = join(outputDir, "app.json");
    const app = JSON.parse(await readFile(appJsonPath, "utf8")) as Record<string, unknown>;
    if (idRangesOverride !== undefined) {
      // The override REPLACES the fixture's ranges: `coverageObjectIdFilterOf` prefers the plural
      // array when both exist, so merely spreading a singular `idRange` over a plural-carrying
      // fixture would silently test the wrong manifest.
      delete app.idRanges;
      delete app.idRange;
    }
    await Bun.write(
      appJsonPath,
      JSON.stringify({
        ...app,
        ...(idRangesOverride ?? { idRanges: [{ from: 79000, to: 79199 }] }),
      }),
    );
    await Bun.write(join(outputDir, "Ours.Codeunit.al"), OURS_AL);
    const backend = new BcDevMcpBackend(
      {
        mcpCommand: ["unused"],
        project: "/al",
        server: "http://bc",
        serverInstance: "BC",
        coverageMode: "fenced",
        ...(await controlStaging(outputDir)),
      },
      () => {
        throw new Error("bc-dev-mcp must not be contacted in fenced mode");
      },
      makeDeployment(outputDir, { Codeunits: [{ Id: 79100, Name: "Ours" }] }),
      transportFactory,
    );
    await backend.deploy(outputDir);
    backend.setLease(FAKE_LEASE);
    backend.baselinePhase(true); // R1131: these tests run no mutant batch; every call is a baseline call
    await backend.activate(null);
    return {
      backend,
      cleanup: async () => {
        await rmStaged(outputDir);
        await rm(outputDir, { recursive: true, force: true });
      },
    };
  }
  /**
   * R53's wiring, and the two places it must NOT fire.
   *
   * The stop ends a session on the user's BC server, so who gets a hook is a safety property, not a
   * plumbing detail. A `RunMutantTransport` subclass records whether `onBudgetExceeded` reached the
   * request — asserting on the REQUEST rather than on a timer firing, so the test says nothing about
   * timing and everything about which runs are eligible.
   */
  describe("BcDevMcpBackend — R53 stop-hung-sessions wiring", () => {
    const ref: TestMethodRef = {
      codeunitId: 79100,
      codeunitName: "Ours",
      method: "Alpha",
    };

    /** Captures the hook's presence on each dispatched request. */
    class HookSpyTransport extends RunMutantTransport {
      static hooks: Array<boolean> = [];
      /** R658 W5: each request's own fence, and each hook, to fire after a later request. */
      static sent: Array<{ attemptId: string; opSeq: number; hook?: (ms: number) => unknown }> = [];
      static stops: Array<{ attemptId: string; opSeq: number }> = [];
      /** R658 W6: the `stopHungSessions` each group call was sent. */
      static manyStops: boolean[] = [];
      override async run(req: Parameters<RunMutantTransport["run"]>[0]) {
        HookSpyTransport.hooks.push(req.onBudgetExceeded !== undefined);
        HookSpyTransport.sent.push({
          attemptId: req.attemptId,
          opSeq: req.lease.opSeq,
          ...(req.onBudgetExceeded !== undefined ? { hook: req.onBudgetExceeded } : {}),
        });
        return await super.run(req);
      }
      override async stopHungRun(req: Parameters<RunMutantTransport["stopHungRun"]>[0]) {
        HookSpyTransport.stops.push({ attemptId: req.attemptId, opSeq: req.lease.opSeq });
        return { stopped: true };
      }
      override async runMany(req: Parameters<RunMutantTransport["runMany"]>[0]) {
        HookSpyTransport.manyStops.push(req.stopHungSessions);
        const none: RunMutantManyResult = {
          kind: "verdicts",
          endedBy: "complete",
          ranCount: 0,
          verdicts: [],
          durationMs: 0,
        };
        return none;
      }
    }
    const resetSpy = () => {
      HookSpyTransport.hooks = [];
      HookSpyTransport.sent = [];
      HookSpyTransport.stops = [];
      HookSpyTransport.manyStops = [];
    };

    function spyFactory() {
      const okFetch = (async (_url: unknown, init?: RequestInit) => {
        const b = JSON.parse(String(init?.body)) as Record<string, unknown>;
        const inner = {
          status: "ran",
          testRunsBefore: 0,
          sessionId: 2037,
          workDate: "2026-11-19",
          targetAppId: b.targetAppId,
          artifactId: b.artifactId,
          attemptId: b.attemptId,
          mutantId: b.mutantId,
          codeunitId: b.testCodeunitId,
          method: b.testMethod,
          codeunitResults: JSON.stringify({ testResults: [{ method: b.testMethod, result: 2 }] }),
          // GH-24: every answer that ran carries this test's own reach attestation (1.0.0.19).
          observedActive: true,
        };
        return new Response(JSON.stringify({ value: JSON.stringify(inner) }), { status: 200 });
      }) as typeof fetch;
      return (targetAppId: string, artifactId: string, controlState: ControlState) =>
        new HookSpyTransport(
          { baseUrl: "http://bc:7048/BC", company: "CRONUS", username: "u", password: "p" },
          targetAppId,
          artifactId,
          okFetch,
          { controlState },
        );
    }

    async function backendWith(stopHungSessions: boolean) {
      const outputDir = scratch("lethal-r53-wire-");
      await writeDeployInputs(outputDir);
      await Bun.write(join(outputDir, "Ours.Codeunit.al"), OURS_AL);
      const backend = new BcDevMcpBackend(
        {
          mcpCommand: ["unused"],
          project: "/al",
          server: "http://bc",
          serverInstance: "BC",
          ...(stopHungSessions ? { stopHungSessions: true } : {}),
          ...(await controlStaging(outputDir)),
        },
        () => {
          throw new Error("bc-dev-mcp must not be contacted here");
        },
        makeDeployment(outputDir, { Codeunits: [{ Id: 79100, Name: "Ours" }] }),
        spyFactory(),
      );
      await backend.deploy(outputDir);
      backend.setLease(FAKE_LEASE);
      backend.baselinePhase(true); // R1131: as in fencedBackend
      return {
        backend,
        cleanup: async () => {
          await rmStaged(outputDir);
          await rm(outputDir, { recursive: true, force: true });
        },
      };
    }

    test("R658 W4: a MUTANT run carries the stop hook when the flag is on", async () => {
      resetSpy();
      const { backend, cleanup } = await backendWith(true);
      try {
        await backend.activate("M0007");
        await backend.run(ref, { coverage: "none", timeoutMs: 1000 });
        expect(HookSpyTransport.hooks).toEqual([true]);
      } finally {
        await cleanup();
      }
    });

    // R658: an UNMUTATED run abandoned at its budget keeps running on the server and holds the
    // lease until an NST restart (measured on bc2), so it always gets the stop.
    test("R658 W1: an UNMUTATED run carries the hook with the flag OFF", async () => {
      resetSpy();
      const { backend, cleanup } = await backendWith(false);
      try {
        await backend.activate(null);
        await backend.run(ref, { coverage: "none", timeoutMs: 1000 });
        expect(HookSpyTransport.hooks).toEqual([true]);
      } finally {
        await cleanup();
      }
    });

    test("R658 W2: an UNMUTATED run carries the hook with the flag ON", async () => {
      resetSpy();
      const { backend, cleanup } = await backendWith(true);
      try {
        await backend.activate(null);
        await backend.run(ref, { coverage: "none", timeoutMs: 1000 });
        expect(HookSpyTransport.hooks).toEqual([true]);
      } finally {
        await cleanup();
      }
    });

    test("R658 W3: with the flag OFF a mutant run carries no hook — R53 stays opt-in for mutants", async () => {
      resetSpy();
      const { backend, cleanup } = await backendWith(false);
      try {
        await backend.activate("M0007");
        await backend.run(ref, { coverage: "none", timeoutMs: 1000 });
        expect(HookSpyTransport.hooks).toEqual([false]);
      } finally {
        await cleanup();
      }
    });

    // The hook fires on a TIMER after its request was built; a later request has moved the
    // counters on, so a hook that re-read them would stop the wrong op.
    test("R658 W5: an unmutated run's hook stops ITS OWN attemptId and opSeq, fired after a later run", async () => {
      resetSpy();
      const { backend, cleanup } = await backendWith(false);
      try {
        await backend.activate(null);
        await backend.run(ref, { coverage: "none", timeoutMs: 1000 });
        await backend.run(ref, { coverage: "none", timeoutMs: 1000 });
        const [first, second] = HookSpyTransport.sent;
        if (first?.hook === undefined || second === undefined) throw new Error("two hooked runs");
        expect(second.opSeq).not.toBe(first.opSeq);
        await first.hook(500);
        expect(HookSpyTransport.stops).toEqual([
          { attemptId: first.attemptId, opSeq: first.opSeq },
        ]);
      } finally {
        await cleanup();
      }
    });

    const oneMethod = {
      methods: [{ ref, budgetMs: 1000 }],
      requestCeilingMs: 5000,
      stopGraceMs: 500,
    };

    test("R658 W6: the warm confirmation's unmutated replay is sent stopHungSessions with the flag OFF", async () => {
      resetSpy();
      const { backend, cleanup } = await backendWith(false);
      try {
        await backend.activate(null);
        await backend.runMany({ ...oneMethod, confirmation: true });
        expect(HookSpyTransport.manyStops).toEqual([true]);
      } finally {
        await cleanup();
      }
    });

    test("R658 W6 twin: a MUTANT group call with the flag OFF is sent stopHungSessions false", async () => {
      resetSpy();
      const { backend, cleanup } = await backendWith(false);
      try {
        await backend.activate("M0007");
        await backend.runMany(oneMethod);
        expect(HookSpyTransport.manyStops).toEqual([false]);
      } finally {
        await cleanup();
      }
    });
  });

  test("capabilities() reports the mode verbatim, still authoritative", () => {
    const backend = new BcDevMcpBackend({ ...baseConfig(), coverageMode: "fenced" });
    expect(backend.capabilities().coverage).toBe("fenced");
    expect(backend.capabilities().authoritative).toBe(true);
  });

  test("status() probes the harness, NEVER bc-dev-mcp — the dependency the mode removes", async () => {
    // The bug this pins: `status()` branched on `=== "none"`, so fenced fell through and probed the
    // hub. It would have succeeded everywhere the hub works and failed only where the mode matters.
    let harnessCalls = 0;
    const harnessVerifier = {
      verify: async () => {
        harnessCalls += 1;
        return { serverGeneration: "g1" } as never;
      },
    };
    const backend = new BcDevMcpBackend(
      { ...baseConfig(), coverageMode: "fenced" },
      () => {
        throw new Error("bc-dev-mcp must not be contacted in fenced mode");
      },
      { ...deploymentStub(), harnessVerifier } as never,
    );
    const status = await backend.status();
    expect(status.ok).toBe(true);
    expect(harnessCalls).toBe(1);
  });

  test("a fenced run goes to RunMutantWithCoverage, not the hub", async () => {
    // The bug this pins: `run()` dispatched on `opts.coverage !== "none"`, so a fenced baseline —
    // which requests coverage — went to the hub, and the mode measured exactly the session it
    // exists to stop using. The MCP transport factory above throws if it is ever contacted.
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const { backend, cleanup } = await fencedBackend(calls, []);
    try {
      const v = await backend.run(ref, { coverage: "fenced", timeoutMs: 1000 });
      expect(v.outcome).toBe("pass");
      expect(calls).toHaveLength(1);
      expect(calls[0]?.url).toContain("LethALControl_RunMutantWithCoverage");
      expect(calls[0]?.body.mutantId).toBe(""); // baseline
    } finally {
      await cleanup();
    }
  });

  test("maps a line inside a procedure to a member entry, and line 0 to an object entry", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const { backend, cleanup } = await fencedBackend(calls, [
      { objectType: 5, objectId: 79100, lineNo: 0, hits: 1 },
      { objectType: 5, objectId: 79100, lineNo: 3, hits: 1 },
      { objectType: 5, objectId: 79100, lineNo: 5, hits: 2 },
    ]);
    try {
      const v = await backend.run(ref, { coverage: "fenced", timeoutMs: 1000 });
      expect(v.coverage?.granularity).toBe("procedure");
      expect(v.coverage?.entries).toEqual([
        { objectType: "Codeunit", objectId: 79100 },
        { objectType: "Codeunit", objectId: 79100, procedure: "Alpha" },
      ]);
    } finally {
      await cleanup();
    }
  });

  test("rows for objects the artifact does not declare are SKIPPED, not errors and not entries", async () => {
    // `CoverageArray` serializes the whole Code Coverage table — Base App, System App, Test Runner,
    // Continia Core. Treating those as errors aborts every real run; emitting them bloats every
    // baseline verdict with hundreds of rows that can never match a mutant.
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const { backend, cleanup } = await fencedBackend(calls, [
      { objectType: 5, objectId: 1, hits: 9, lineNo: 40 }, // Base App codeunit
      { objectType: 1, objectId: 18, hits: 4, lineNo: 100 }, // Table Customer
      { objectType: 5, objectId: 79100, lineNo: 4, hits: 1 },
    ]);
    try {
      const v = await backend.run(ref, { coverage: "fenced", timeoutMs: 1000 });
      expect(v.coverage?.entries).toEqual([
        { objectType: "Codeunit", objectId: 79100, procedure: "Alpha" },
      ]);
    } finally {
      await cleanup();
    }
  });

  test("a covered procedure's many line rows collapse to ONE entry", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const { backend, cleanup } = await fencedBackend(
      calls,
      [3, 4, 5].map((lineNo) => ({ objectType: 5, objectId: 79100, lineNo, hits: 1 })),
    );
    try {
      const v = await backend.run(ref, { coverage: "fenced", timeoutMs: 1000 });
      expect(v.coverage?.entries).toEqual([
        { objectType: "Codeunit", objectId: 79100, procedure: "Alpha" },
      ]);
    } finally {
      await cleanup();
    }
  });

  test("no entry ever carries a blank procedure — it would collide with a trigger mutant's key", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const { backend, cleanup } = await fencedBackend(calls, [
      { objectType: 5, objectId: 79100, lineNo: 2, hits: 1 },
    ]);
    try {
      const v = await backend.run(ref, { coverage: "fenced", timeoutMs: 1000 });
      for (const e of v.coverage?.entries ?? []) expect(e.procedure).not.toBe("");
      expect(v.coverage?.entries).toEqual([{ objectType: "Codeunit", objectId: 79100 }]);
    } finally {
      await cleanup();
    }
  });

  test("PR-578: the declared lines are kept as lineEvidence, sorted and unique, beside the procedure map", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const { backend, cleanup } = await fencedBackend(calls, [
      { objectType: 5, objectId: 79100, lineNo: 5, hits: 2 },
      { objectType: 5, objectId: 79100, lineNo: 3, hits: 1 },
      { objectType: 5, objectId: 79100, lineNo: 3, hits: 4 }, // a repeat row of one line
      { objectType: 5, objectId: 79100, lineNo: 0, hits: 1 }, // object-level: no line
      { objectType: 5, objectId: 1, hits: 9, lineNo: 40 }, // Base App: not declared
      { objectType: 1, objectId: 18, hits: 4, lineNo: 100 }, // Table Customer: not declared
    ]);
    try {
      const v = await backend.run(ref, { coverage: "fenced", timeoutMs: 1000 });
      // The keys `baselineReachOf` builds (`objectKeyOf`), so a later reader needs no translation.
      expect(v.coverage?.lineEvidence).toEqual({ "codeunit:79100": [3, 5] });
      // Nothing that reads the map today moves: still procedure grain, the same entries (row order).
      expect(v.coverage?.granularity).toBe("procedure");
      expect(v.coverage?.entries).toEqual([
        { objectType: "Codeunit", objectId: 79100, procedure: "Alpha" },
        { objectType: "Codeunit", objectId: 79100 },
      ]);
    } finally {
      await cleanup();
    }
  });

  /** PR-590: every `runMany` request a `replayFactory` transport received, in order. */
  const replayRequests: Parameters<RunMutantTransport["runMany"]>[0][] = [];
  /**
   * PR-590: a transport whose RunMutantManyWithCoverage answers ONE method with `rows`, sentinel hit, and whose plain
   * RunMutant answers a pass on 2026-11-19 (the baseline call `replayReady` makes). `entryOver` changes only the
   * method entry, which stays otherwise complete, so a refusal is the one the test names (review S3).
   */
  function replayFactory(
    calls: Array<{ url: string; body: Record<string, unknown> }>,
    rows: unknown,
    entryOver: Record<string, unknown> = {},
    callOver: Record<string, unknown> = {},
  ) {
    const fetchFn = (async (url: unknown, init?: RequestInit) => {
      const b = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push({ url: String(url), body: b });
      const method = "PostingUpdatesTotal";
      if (/LethALControl_RunMutant\?/.test(String(url))) {
        const single = {
          status: "ran",
          testRunsBefore: 0,
          sessionId: 2036,
          workDate: "2026-11-19",
          targetAppId: b.targetAppId,
          artifactId: b.artifactId,
          attemptId: b.attemptId,
          mutantId: b.mutantId,
          codeunitId: b.testCodeunitId,
          method: b.testMethod,
          codeunitResults: JSON.stringify({ testResults: [{ method: b.testMethod, result: 2 }] }),
          observedActive: false,
        };
        return new Response(JSON.stringify({ value: JSON.stringify(single) }), { status: 200 });
      }
      const inner = {
        status: "ran",
        targetAppId: b.targetAppId,
        artifactId: b.artifactId,
        attemptId: b.attemptId,
        mutantId: b.mutantId,
        observedAny: false,
        identityMismatch: false,
        testRunsBefore: 0,
        sessionId: 2037,
        endedBy: "complete",
        ranCount: 1,
        elapsedMs: 50,
        methods: [
          {
            index: 1,
            codeunitId: 79100,
            method,
            lineNo: 20000,
            sessionId: 2037,
            workDate: "2026-11-19",
            codeunitResults: JSON.stringify({ testResults: [{ method, result: 2 }] }),
            durationMs: 40,
            observedActive: false,
            coverage: rows,
            coverageSentinel: true,
            ...entryOver,
          },
        ],
        ...callOver,
      };
      return new Response(JSON.stringify({ value: JSON.stringify(inner) }), { status: 200 });
    }) as typeof fetch;
    // The request the backend hands the transport, so a test can read what the wire cannot (stopHungSessions).
    class SpyMany extends RunMutantTransport {
      override async runMany(req: Parameters<RunMutantTransport["runMany"]>[0]) {
        replayRequests.push(req);
        return super.runMany(req);
      }
    }
    return (targetAppId: string, artifactId: string, controlState: ControlState) =>
      new SpyMany(
        { baseUrl: "http://bc:7048/BC", company: "CRONUS", username: "u", password: "p" },
        targetAppId,
        artifactId,
        fetchFn,
        { controlState },
      );
  }

  const ROWS_578 = [
    { objectType: 5, objectId: 79100, lineNo: 5, hits: 2 },
    { objectType: 5, objectId: 79100, lineNo: 3, hits: 1 },
    { objectType: 5, objectId: 79100, lineNo: 3, hits: 4 },
    { objectType: 5, objectId: 79100, lineNo: 0, hits: 1 },
    { objectType: 5, objectId: 1, hits: 9, lineNo: 40 },
    { objectType: 1, objectId: 18, hits: 4, lineNo: 100 },
  ];

  /** PR-590: control 1.0.0.34, the batch's baseline date set by one baseline call, then out of the bracket. */
  async function replayReady(backend: BcDevMcpBackend): Promise<void> {
    spyOn(backend, "controlVersion").mockResolvedValue("1.0.0.34");
    await backend.run(ref, { coverage: "none", timeoutMs: 1000 });
    backend.baselinePhase(false);
  }
  const replayOpts = {
    methods: [{ ref, budgetMs: 1000 }],
    requestCeilingMs: 9000,
    stopGraceMs: 500,
  };

  test("PR-590: replayLineEvidence gives the cold path's own lineEvidence for the same rows; none declared is {}", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const { backend, cleanup } = await fencedBackend(calls, ROWS_578);
    try {
      const cold = await backend.run(ref, { coverage: "fenced", timeoutMs: 1000 });
      expect(backend.replayLineEvidence(ROWS_578)).toEqual(cold.coverage?.lineEvidence ?? {});
      expect(backend.replayLineEvidence(ROWS_578)).toEqual({ "codeunit:79100": [3, 5] });
      // An empty record IS evidence for a warm test: it executed none of the artifact.
      expect(
        backend.replayLineEvidence([{ objectType: 5, objectId: 1, lineNo: 4, hits: 1 }]),
      ).toEqual({});
    } finally {
      await cleanup();
    }
  });

  test("PR-590: replayCall sends the coverage action unmutated, filtered, stop on, and returns line evidence", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const { backend, cleanup } = await fencedBackend(
      calls,
      [],
      undefined,
      replayFactory(calls, ROWS_578),
    );
    try {
      await replayReady(backend);
      const a = await backend.replayCall({
        methods: [{ ref, budgetMs: 1000 }],
        requestCeilingMs: 900_000,
        stopGraceMs: 30_000,
      });
      expect(calls.map((c) => /LethALControl_(\w+)/.exec(c.url)?.[1])).toEqual([
        "RunMutant",
        "RunMutantManyWithCoverage",
      ]);
      expect(calls[1]?.body.mutantId).toBe("");
      expect(calls[1]?.body.coverageObjectIdFilter).toBe("79000..79199");
      // R658: an unmutated replay always gets the hung-session stop
      expect(replayRequests.at(-1)?.stopHungSessions).toBe(true);
      expect(a).toEqual({
        kind: "verdicts",
        endedBy: "complete",
        testRunsBefore: 0,
        tests: [
          {
            key: "79100.PostingUpdatesTotal",
            outcome: "pass",
            sessionId: 2037,
            lineEvidence: { "codeunit:79100": [3, 5] },
          },
        ],
      });
    } finally {
      await cleanup();
    }
  });

  test("PR-590: replayCall refuses a control below 1.0.0.34 by name, before any call", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const { backend, cleanup } = await fencedBackend(
      calls,
      [],
      undefined,
      replayFactory(calls, ROWS_578),
    );
    try {
      // 1.0.0.33 has the action but drops elapsedMs: refused too
      spyOn(backend, "controlVersion").mockResolvedValue("1.0.0.33");
      backend.baselinePhase(false);
      await expect(
        backend.replayCall({
          methods: [{ ref, budgetMs: 1000 }],
          requestCeilingMs: 9000,
          stopGraceMs: 500,
        }),
      ).rejects.toThrow("bc-reach-prune-control-too-old");
      expect(calls).toEqual([]);
    } finally {
      await cleanup();
    }
  });

  for (const [name, entryOver, needle] of [
    ["a failed sentinel", { coverageSentinel: false }, "coverage-sentinel-missing"],
    ["no coverage block", { coverage: undefined }, "`coverage` is absent"],
    ["a moved start WorkDate", { workDate: "2026-11-20" }, "workdate-changed"],
  ] as const) {
    test(`PR-590: replayCall gives no evidence, with its cause, for ${name}`, async () => {
      const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
      const bad = replayFactory(calls, ROWS_578, entryOver);
      const { backend, cleanup } = await fencedBackend(calls, [], undefined, bad);
      try {
        await replayReady(backend);
        const a = await backend.replayCall(replayOpts);
        expect(a.kind).toBe("call");
        expect(a.why).toContain(needle);
      } finally {
        await cleanup();
      }
    });
  }

  test("PR-590: replayCall refuses a pending mutant and the baseline bracket", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const { backend, cleanup } = await fencedBackend(
      calls,
      [],
      undefined,
      replayFactory(calls, ROWS_578),
    );
    try {
      spyOn(backend, "controlVersion").mockResolvedValue("1.0.0.34");
      // fencedBackend leaves the baseline bracket open
      await expect(backend.replayCall(replayOpts)).rejects.toThrow("inside the baseline bracket");
      await replayReady(backend);
      await backend.activate("M0001");
      await expect(backend.replayCall(replayOpts)).rejects.toThrow("activate(null) first");
    } finally {
      await cleanup();
    }
  });

  test("PR-578: no declared line means no lineEvidence field at all (never an empty record)", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const { backend, cleanup } = await fencedBackend(calls, [
      { objectType: 5, objectId: 79100, lineNo: 0, hits: 1 },
      { objectType: 5, objectId: 1, hits: 9, lineNo: 40 },
    ]);
    try {
      const v = await backend.run(ref, { coverage: "fenced", timeoutMs: 1000 });
      expect(v.coverage).toBeDefined();
      expect(v.coverage !== undefined && "lineEvidence" in v.coverage).toBe(false);
    } finally {
      await cleanup();
    }
  });

  test("a fenced-coverage run with a mutant still pending REFUSES — it would be a mutated baseline", async () => {
    // `runViaTransport` sends `pendingMutantId ?? ""`. A stale id runs the ENTIRE baseline against
    // a mutant: no crash, no error verdict, just a green set measured on mutated code.
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const { backend, cleanup } = await fencedBackend(calls, []);
    try {
      await backend.activate("M0007");
      await expect(backend.run(ref, { coverage: "fenced", timeoutMs: 1000 })).rejects.toThrow(
        /BASELINE run, but mutant M0007 is still pending/,
      );
      expect(calls).toHaveLength(0); // never dispatched
    } finally {
      await cleanup();
    }
  });

  test("mutant runs are unaffected: the plain RunMutant action still carries them", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const { backend, cleanup } = await fencedBackend(calls, []);
    try {
      await backend.activate("M0007");
      const v = await backend.run(ref, { coverage: "none", timeoutMs: 1000 });
      expect(v.outcome).toBe("pass");
      expect(v.coverage).toBeUndefined();
      expect(calls[0]?.url).toContain("LethALControl_RunMutant?");
      expect(calls[0]?.url).not.toContain("WithCoverage");
      expect(calls[0]?.body.mutantId).toBe("M0007");
    } finally {
      await cleanup();
    }
  });
});
/**
 * R58's server-side object filter, and the reason the client half could not ship without it.
 *
 * MEASURED 2026-07-28 on Cronus281, `fixtures/sandbox-app`, control app 1.0.0.8: unfiltered,
 * `RunMutantWithCoverage` did not return HEADERS within 300 s, and the fetch that gave up was
 * classified `in-flight-unknown`, i.e. a durable tier quarantine. The whole test body is three
 * lines — the cost is not the target's code, it is the `Code Coverage` table holding every line the
 * platform recorded during the run (the entire Test Runner and Base App machinery). Filtered to the
 * artifact's own `idRanges` the same call answered in **126 ms with 1,546 bytes**.
 *
 * Only rows for objects the artifact DECLARES can ever be attributed (`buildFencedCoverageMap` rule
 * 1 skips every other one), so the filter throws away nothing the client could have used. It is not
 * load-bearing for CORRECTNESS either — the client re-checks each row against the compiled
 * package's `SymbolReference.json` — which is why a too-wide filter costs only bytes.
 */
describe("fenced coverage — the server-side object-id filter", () => {
  function captureFactory(calls: Array<{ url: string; body: Record<string, unknown> }>) {
    const captureFetch = (async (url: unknown, init?: RequestInit) => {
      const b = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push({ url: String(url), body: b });
      const inner = {
        status: "ran",
        testRunsBefore: 0,
        sessionId: 2037,
        workDate: "2026-11-19",
        targetAppId: b.targetAppId,
        artifactId: b.artifactId,
        attemptId: b.attemptId,
        mutantId: b.mutantId,
        codeunitId: b.testCodeunitId,
        method: b.testMethod,
        codeunitResults: JSON.stringify({ testResults: [{ method: b.testMethod, result: 2 }] }),
        // GH-24: every answer that ran carries this test's own reach attestation (1.0.0.19).
        observedActive: true,
        coverage: [],
      };
      return new Response(JSON.stringify({ value: JSON.stringify(inner) }), { status: 200 });
    }) as typeof fetch;
    return (targetAppId: string, artifactId: string, controlState: ControlState) =>
      new RunMutantTransport(
        { baseUrl: "http://bc:7048/BC", company: "CRONUS", username: "u", password: "p" },
        targetAppId,
        artifactId,
        captureFetch,
        { controlState },
      );
  }

  const OURS_AL = `codeunit 79100 "Ours"
{
    procedure Alpha()
    begin
    end;
}
`;

  async function deployFenced(
    calls: Array<{ url: string; body: Record<string, unknown> }>,
    appJsonExtra: Record<string, unknown>,
  ): Promise<{ backend: BcDevMcpBackend; cleanup: () => Promise<void> }> {
    const outputDir = scratch("lethal-fenced-filter-");
    await writeDeployInputs(outputDir);
    const appJsonPath = join(outputDir, "app.json");
    const app = JSON.parse(await readFile(appJsonPath, "utf8")) as Record<string, unknown>;
    // appJsonExtra REPLACES the fixture's range declaration: `coverageObjectIdFilterOf` prefers
    // the plural array when both exist, so spreading a singular `idRange` (or an empty plural)
    // over a plural-carrying fixture would silently test the wrong manifest.
    delete app.idRanges;
    delete app.idRange;
    await Bun.write(appJsonPath, JSON.stringify({ ...app, ...appJsonExtra }));
    await Bun.write(join(outputDir, "Ours.Codeunit.al"), OURS_AL);
    const backend = new BcDevMcpBackend(
      {
        mcpCommand: ["unused"],
        project: "/al",
        server: "http://bc",
        serverInstance: "BC",
        coverageMode: "fenced",
        ...(await controlStaging(outputDir)),
      },
      () => {
        throw new Error("bc-dev-mcp must not be contacted in fenced mode");
      },
      makeDeployment(outputDir, { Codeunits: [{ Id: 79100, Name: "Ours" }] }),
      captureFactory(calls),
    );
    await backend.deploy(outputDir);
    backend.setLease(FAKE_LEASE);
    backend.baselinePhase(true); // R1131: as in fencedBackend
    await backend.activate(null);
    return {
      backend,
      cleanup: async () => {
        await rmStaged(outputDir);
        await rm(outputDir, { recursive: true, force: true });
      },
    };
  }

  test("sends the artifact's own idRanges as an AL SetFilter expression", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const { backend, cleanup } = await deployFenced(calls, {
      idRanges: [{ from: 79000, to: 79199 }],
    });
    try {
      await backend.run(ref, { coverage: "fenced", timeoutMs: 1000 });
      expect(calls[0]?.body.coverageObjectIdFilter).toBe("79000..79199");
    } finally {
      await cleanup();
    }
  });

  test("joins several ranges with AL's OR separator", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const { backend, cleanup } = await deployFenced(calls, {
      idRanges: [
        { from: 6175200, to: 6175499 },
        { from: 79000, to: 79199 },
      ],
    });
    try {
      await backend.run(ref, { coverage: "fenced", timeoutMs: 1000 });
      expect(calls[0]?.body.coverageObjectIdFilter).toBe("6175200..6175499|79000..79199");
    } finally {
      await cleanup();
    }
  });

  test("accepts the legacy singular idRange a real project may still declare", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const { backend, cleanup } = await deployFenced(calls, {
      idRange: { from: 50000, to: 50099 },
    });
    try {
      await backend.run(ref, { coverage: "fenced", timeoutMs: 1000 });
      expect(calls[0]?.body.coverageObjectIdFilter).toBe("50000..50099");
    } finally {
      await cleanup();
    }
  });

  test("a manifest with NO range refuses at deploy rather than sending an empty filter", async () => {
    // An empty filter is not a benign default — it is the 300 s hang, which the client classifies
    // `in-flight-unknown` and turns into a durable tier quarantine. Failing here names the manifest.
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    await expect(deployFenced(calls, { idRanges: [] })).rejects.toThrow(
      /declares no usable idRanges/,
    );
  });

  test("the plain RunMutant body never carries the filter — its OData signature has no such param", async () => {
    // BC validates an action's request shape BEFORE its body runs (R25), so an extra field on the
    // unchanged action is a request-shape rejection, not an ignored key.
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const { backend, cleanup } = await deployFenced(calls, {
      idRanges: [{ from: 79000, to: 79199 }],
    });
    try {
      await backend.activate("M0007");
      await backend.run(ref, { coverage: "none", timeoutMs: 1000 });
      expect(calls[0]?.url).not.toContain("WithCoverage");
      expect("coverageObjectIdFilter" in (calls[0]?.body ?? {})).toBe(false);
    } finally {
      await cleanup();
    }
  });
});
/**
 * The two ways fenced coverage comes back USELESS while every layer reports success.
 *
 * Neither is an error, neither changes a count, and both surface downstream only as mutants landing
 * `no-coverage` — which reads as "the suite does not cover this code", the reassuring misreading.
 * Measured on Continia Document Output: a 56/56 GREEN fenced baseline attributed 2 procedures where
 * the hub attributed 13, and nothing anywhere said so.
 */
describe("fenced coverage — the thin-coverage diagnostic", () => {
  function factory(calls: Array<{ url: string; body: Record<string, unknown> }>, inner: unknown) {
    const captureFetch = (async (url: unknown, init?: RequestInit) => {
      const b = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push({ url: String(url), body: b });
      const payload = {
        status: "ran",
        testRunsBefore: 0,
        sessionId: 2037,
        workDate: "2026-11-19",
        targetAppId: b.targetAppId,
        artifactId: b.artifactId,
        attemptId: b.attemptId,
        mutantId: b.mutantId,
        codeunitId: b.testCodeunitId,
        method: b.testMethod,
        codeunitResults: JSON.stringify({ testResults: [{ method: b.testMethod, result: 2 }] }),
        // GH-24: every answer that ran carries this test's own reach attestation (1.0.0.19).
        observedActive: true,
        ...(inner as Record<string, unknown>),
      };
      return new Response(JSON.stringify({ value: JSON.stringify(payload) }), { status: 200 });
    }) as typeof fetch;
    return (targetAppId: string, artifactId: string, controlState: ControlState) =>
      new RunMutantTransport(
        { baseUrl: "http://bc:7048/BC", company: "CRONUS", username: "u", password: "p" },
        targetAppId,
        artifactId,
        captureFetch,
        { controlState },
      );
  }

  const OURS_AL = `codeunit 79100 "Ours"
{
    procedure Alpha()
    begin
    end;
}
`;

  // R746: DataNoTrigger's shape (fixtures/sandbox-data): the field's OnValidate body is lines 9-13,
  // its `if` is line 11, the field declaration is line 7.
  const TRIG_AL = `table 79150 "Data No Trigger"
{
    DataClassification = CustomerContent;

    fields
    {
        field(1; "No."; Code[20])
        {
            trigger OnValidate()
            begin
                if StrLen("No.") > 10 then
                    Error('No. too long');
            end;
        }
    }
}
`;

  // R747: extra objects a test wants declared (source files plus their symbol entries).
  interface ExtraObjects {
    files?: Record<string, string>;
    codeunits?: { Id: number; Name: string }[];
    tables?: { Id: number; Name: string }[];
  }
  async function deployed(
    inner: unknown,
    extra: ExtraObjects = {},
  ): Promise<{
    backend: BcDevMcpBackend;
    cleanup: () => Promise<void>;
  }> {
    const outputDir = scratch("lethal-thin-");
    await writeDeployInputs(outputDir);
    for (const [name, text] of Object.entries(extra.files ?? {})) {
      await Bun.write(join(outputDir, name), text);
    }
    const appJsonPath = join(outputDir, "app.json");
    const app = JSON.parse(await readFile(appJsonPath, "utf8")) as Record<string, unknown>;
    await Bun.write(
      appJsonPath,
      JSON.stringify({ ...app, idRanges: [{ from: 79000, to: 79199 }] }),
    );
    await Bun.write(join(outputDir, "Ours.Codeunit.al"), OURS_AL);
    await Bun.write(join(outputDir, "DataNoTrigger.Table.al"), TRIG_AL);
    const backend = new BcDevMcpBackend(
      {
        mcpCommand: ["unused"],
        project: "/al",
        server: "http://bc",
        serverInstance: "BC",
        coverageMode: "fenced",
        ...(await controlStaging(outputDir)),
      },
      () => {
        throw new Error("bc-dev-mcp must not be contacted in fenced mode");
      },
      makeDeployment(outputDir, {
        Codeunits: [{ Id: 79100, Name: "Ours" }, ...(extra.codeunits ?? [])],
        Tables: [{ Id: 79150, Name: "Data No Trigger" }, ...(extra.tables ?? [])],
      }),
      factory([], inner),
    );
    await backend.deploy(outputDir);
    backend.setLease(FAKE_LEASE);
    backend.baselinePhase(true); // R1131: as in fencedBackend
    await backend.activate(null);
    return {
      backend,
      cleanup: async () => {
        await rmStaged(outputDir);
        await rm(outputDir, { recursive: true, force: true });
      },
    };
  }

  test("rows arrived but NONE for a declared object — blames the filter, not the line map", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const { backend, cleanup } = await deployed({
      coverage: [
        { objectType: 5, objectId: 1, lineNo: 40, hits: 3 },
        { objectType: 1, objectId: 18, lineNo: 100, hits: 1 },
      ],
      coverageScannedRows: 2,
      coverageEmittedRows: 2,
      coverageRunMs: 900,
      coverageSerializeMs: 4,
    });
    try {
      await backend.run(ref, { coverage: "fenced", timeoutMs: 1000 });
      const said = warn.mock.calls.map((c) => String(c[0])).join("\n");
      expect(said).toContain("NONE of them for an object this artifact declares");
      expect(said).toContain("server scanned 2, emitted 2");
      // The distinction is the whole point: the line map was never consulted here.
      expect(said).toContain("not the line map, which was never consulted");
    } finally {
      warn.mockRestore();
      await cleanup();
    }
  });

  test("declared-object rows arrived but nothing resolved to a member — blames the line map", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    // Object-level row (line 0) plus a line past the object: both real, neither nameable.
    const { backend, cleanup } = await deployed({
      coverage: [
        { objectType: 5, objectId: 79100, lineNo: 0, hits: 1 },
        { objectType: 5, objectId: 79100, lineNo: 999, hits: 1 },
      ],
    });
    try {
      await backend.run(ref, { coverage: "fenced", timeoutMs: 1000 });
      const said = warn.mock.calls.map((c) => String(c[0])).join("\n");
      expect(said).toContain("no row of Codeunit:79100");
      expect(said).toContain("fell inside a known procedure");
      expect(said).toContain("base-line frame");
    } finally {
      warn.mockRestore();
      await cleanup();
    }
  });

  // R746: through the REAL line map. Each runs one test and returns what it said.
  async function saidFor(coverage: unknown[], extra: ExtraObjects = {}): Promise<string> {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const { backend, cleanup } = await deployed({ coverage }, extra);
    try {
      await backend.run(ref, { coverage: "fenced", timeoutMs: 1000 });
      return warn.mock.calls.map((c) => String(c[0])).join("\n");
    } finally {
      warn.mockRestore();
      await cleanup();
    }
  }
  const T = (lineNo: number) => ({ objectType: 1, objectId: 79150, lineNo, hits: 1 });
  const C = (lineNo: number) => ({ objectType: 5, objectId: 79100, lineNo, hits: 1 });

  test("R746: a row on a trigger body line is silent (the frame is fine)", async () => {
    expect(await saidFor([T(11)])).not.toContain("fenced coverage for");
  });

  test("R746: a row on a gap line (the field declaration, or past the end) warns", async () => {
    for (const line of [7, 999]) {
      const said = await saidFor([T(line)]);
      expect(said).toContain("no row of Table:79150");
      expect(said).toContain("only object-level matching (triggers and local procedures) remains");
    }
  });

  test("R746: trigger row FIRST, then a gap row in the same object, warns", async () => {
    const said = await saidFor([T(11), T(7)]);
    expect(said).toContain("no row of Table:79150");
  });

  test("R746: only line-0 rows are silent (pinned)", async () => {
    expect(await saidFor([T(0), C(0)])).not.toContain("fenced coverage for");
  });

  test("R747: a member row on codeunit 79100 does not hide table 79150's gap row", async () => {
    const said = await saidFor([T(7), C(4)]);
    expect(said).toContain("no row of Table:79150");
    expect(said).not.toContain("Codeunit:79100");
  });

  // R747: LethAL's own selector, written by the real emitter. Its `Active` row is a member row of
  // an object that is not the target; it must not mask the target.
  const SELECTOR_ID = 79399;
  const selectorText = emitMutationSelector({
    selectorId: SELECTOR_ID,
    controlId: SELECTOR_ID + 1,
    tableId: SELECTOR_ID + 2,
    artifactId: "a".repeat(32),
    targetAppId: "00000000-0000-0000-0000-000000000001",
  });
  const ACTIVE_LINE =
    selectorText.split("\n").findIndex((l) => l.includes("exit(ControlState.IsActive(")) + 1;
  const SEL: ExtraObjects = {
    files: { [CONTROL_SELECTOR_FILENAME]: selectorText },
    codeunits: [{ Id: SELECTOR_ID, Name: "Mutation Selector" }],
  };
  const S = () => ({ objectType: 5, objectId: SELECTOR_ID, lineNo: ACTIVE_LINE, hits: 1 });

  test("R747: the selector's Active row exists on a member line (test premise)", async () => {
    expect(ACTIVE_LINE).toBeGreaterThan(0);
    // Selector row alone: a member row, no gap, quiet.
    expect(await saidFor([S()], SEL)).not.toContain("fenced coverage for");
  });

  test("R747: selector Active row plus a target gap row warns, naming the target only", async () => {
    const said = await saidFor([S(), T(7)], SEL);
    expect(said).toContain("no row of Table:79150");
    expect(said).not.toContain(`Codeunit:${SELECTOR_ID}`);
  });

  test("R747: selector row plus target member rows is quiet", async () => {
    expect(await saidFor([S(), C(4), T(11)], SEL)).not.toContain("fenced coverage for");
  });

  test("R747: selector row plus target trigger-only rows is quiet (R746 unchanged)", async () => {
    expect(await saidFor([S(), T(11)], SEL)).not.toContain("fenced coverage for");
  });

  test("R747: two targets, one with a member row, one with only gap rows: names the second only", async () => {
    const said = await saidFor([S(), C(4), T(7)], SEL);
    expect(said).toContain("no row of Table:79150");
    expect(said).not.toContain("Codeunit:79100");
  });

  // R965: two overloads of one name. Lines 5 and 10 are the two bodies.
  const OVER_AL = `codeunit 79170 "Over"
{
    procedure Pick(A: Integer)
    begin
        Message('i');
    end;

    procedure Pick(A: Text)
    begin
        Message('t');
    end;
}
`;
  const OVER: ExtraObjects = {
    files: { "Over.Codeunit.al": OVER_AL },
    codeunits: [{ Id: 79170, Name: "Over" }],
  };
  async function coverageFor(lines: number[]): Promise<unknown> {
    const { backend, cleanup } = await deployed(
      { coverage: lines.map((lineNo) => ({ objectType: 5, objectId: 79170, lineNo, hits: 1 })) },
      OVER,
    );
    try {
      const verdict = await backend.run(ref, { coverage: "fenced", timeoutMs: 1000 });
      return "coverage" in verdict ? verdict.coverage?.entries : undefined;
    } finally {
      await cleanup();
    }
  }

  test("R965: rows in both overloads keep one entry per overload, each with its own index", async () => {
    expect(await coverageFor([5, 10, 5, 10])).toEqual([
      { objectType: "Codeunit", objectId: 79170, procedure: "Pick", overloadIndex: 0 },
      { objectType: "Codeunit", objectId: 79170, procedure: "Pick", overloadIndex: 1 },
    ]);
  });

  test("R965: a row in the second overload alone names the second overload only", async () => {
    expect(await coverageFor([10])).toEqual([
      { objectType: "Codeunit", objectId: 79170, procedure: "Pick", overloadIndex: 1 },
    ]);
  });

  // R748: every notice of one test, as [code, message], through the real line map.
  async function notesFor(
    coverage: unknown[],
    extra: ExtraObjects = {},
  ): Promise<Array<[string, string]>> {
    const { backend, cleanup } = await deployed({ coverage }, extra);
    const seen: Array<[string, string]> = [];
    backend.setNotify((c, m) => seen.push([c, m]));
    try {
      await backend.run(ref, { coverage: "fenced", timeoutMs: 1000 });
      return seen;
    } finally {
      await cleanup();
    }
  }
  const codesOf = (notes: Array<[string, string]>) => notes.map(([c]) => c);
  const BESIDE = "fenced-coverage-gap-beside-members";
  const NO_PROC = "fenced-coverage-no-procedure-lines";

  test("R748: one object with a member row AND a gap row warns beside-members, not no-procedure-lines", async () => {
    const notes = await notesFor([S(), C(4), C(999)], SEL);
    expect(codesOf(notes)).toEqual([BESIDE]);
    const msg = notes[0]?.[1] ?? "";
    expect(msg).toContain("Codeunit:79100 line(s) 999 fell in no known span, beside 1 row(s)");
    expect(msg).toContain("object-relative, in the instrumented source");
    expect(msg).not.toContain(`Codeunit:${SELECTOR_ID}`);
  });

  test("R748: a member row plus a trigger-span row, or a line-0 row, is quiet", async () => {
    const mixed = `table 79180 "Mixed"
{
    fields
    {
        field(1; "No."; Code[20])
        {
            trigger OnValidate()
            begin
                Message('x');
            end;
        }
    }

    procedure P()
    begin
    end;
}
`;
    const extra: ExtraObjects = {
      files: { "Mixed.Table.al": mixed },
      tables: [{ Id: 79180, Name: "Mixed" }],
    };
    const M = (lineNo: number) => ({ objectType: 1, objectId: 79180, lineNo, hits: 1 });
    expect(codesOf(await notesFor([M(15), M(9)], extra))).toEqual([]);
    expect(codesOf(await notesFor([M(15), M(0)], extra))).toEqual([]);
    // Premise: the same object with a true gap row does warn.
    expect(codesOf(await notesFor([M(15), M(999)], extra))).toEqual([BESIDE]);
  });

  test("R748: object A with member rows only, object B with gap rows only: only no-procedure-lines, naming B", async () => {
    const notes = await notesFor([C(4), T(7)]);
    expect(codesOf(notes)).toEqual([NO_PROC]);
    expect(notes[0]?.[1]).toContain("Table:79150");
    expect(notes[0]?.[1]).not.toContain("Codeunit:79100");
  });

  test("R748: gap lines are sorted numerically (9, 10, 100), not as text", async () => {
    const notes = await notesFor([C(4), C(100), C(10), C(9)]);
    expect(codesOf(notes)).toEqual([BESIDE]);
    expect(notes[0]?.[1]).toContain("line(s) 9, 10, 100 fell");
  });

  test("R748: more than 8 gap lines show the first 8 and '+N more'", async () => {
    const gaps = [111, 110, 109, 108, 107, 106, 105, 104, 103, 102, 101].map(C);
    const notes = await notesFor([C(4), ...gaps]);
    expect(codesOf(notes)).toEqual([BESIDE]);
    expect(notes[0]?.[1]).toContain("line(s) 101, 102, 103, 104, 105, 106, 107, 108 +3 more fell");
  });

  test("R748: more than 5 beside-members objects show the first 5 sorted and '+N more object(s)'", async () => {
    const ids = [79170, 79171, 79172, 79173, 79174, 79175, 79176];
    const cu = (id: number, lineNo: number) => ({
      objectType: 5,
      objectId: id,
      lineNo,
      hits: 1,
    });
    const notes = await notesFor(
      // Reverse id order: the cap must still show the lowest five.
      [...ids]
        .reverse()
        .flatMap((id) => [cu(id, 4), cu(id, 999)]),
      {
        files: Object.fromEntries(
          ids.map((id) => [
            `Cu${id}.Codeunit.al`,
            OURS_AL.replace("79100", String(id)).replace('"Ours"', `"Cu ${id}"`),
          ]),
        ),
        codeunits: ids.map((id) => ({ Id: id, Name: `Cu ${id}` })),
      },
    );
    expect(codesOf(notes)).toEqual([BESIDE]);
    const msg = notes[0]?.[1] ?? "";
    expect(msg).toContain("Codeunit:79170");
    expect(msg).toContain("Codeunit:79174");
    expect(msg).not.toContain("Codeunit:79175");
    expect(msg).toContain("+2 more object(s)");
  });

  test("R748: a 2-line shift on the LAST procedure of a second codeunit warns on the second only", async () => {
    const two = `codeunit 79190 "First"
{
    procedure One()
    begin
    end;
}

codeunit 79191 "Second"
{
    procedure Two()
    begin
    end;
}
`;
    const extra: ExtraObjects = {
      files: { "Two.Codeunit.al": two },
      codeunits: [
        { Id: 79190, Name: "First" },
        { Id: 79191, Name: "Second" },
      ],
    };
    const row = (id: number, lineNo: number) => ({ objectType: 5, objectId: id, lineNo, hits: 1 });
    // True lines of Two are 3-5 (object-relative); the rows arrive 2 lines late, so 7 is past its end.
    const notes = await notesFor([row(79190, 4), row(79191, 4), row(79191, 7)], extra);
    expect(codesOf(notes)).toEqual([BESIDE]);
    expect(notes[0]?.[1]).toContain("Codeunit:79191 line(s) 7");
    expect(notes[0]?.[1]).not.toContain("Codeunit:79190");
  });

  test("R748: LETHAL_FENCED_COVERAGE_DUMP records every gap row, with besideMembers", async () => {
    const dir = scratch("lethal-dump-");
    const path = join(dir, "dump.jsonl");
    const before = process.env.LETHAL_FENCED_COVERAGE_DUMP;
    process.env.LETHAL_FENCED_COVERAGE_DUMP = path;
    try {
      // Codeunit 79100: a member row and two gap rows (one repeated line). Table 79150: a gap row only.
      await notesFor([C(4), C(999), C(999), T(7), T(0)]);
    } finally {
      if (before === undefined) Reflect.deleteProperty(process.env, "LETHAL_FENCED_COVERAGE_DUMP");
      else process.env.LETHAL_FENCED_COVERAGE_DUMP = before;
    }
    const lines = (await readFile(path, "utf8")).trim().split("\n");
    expect(lines).toHaveLength(1);
    const rec = JSON.parse(lines[0] ?? "") as { rows: unknown[]; gaps: unknown[] };
    expect(rec.rows).toHaveLength(5);
    expect(rec.gaps).toEqual([
      {
        objectType: "Codeunit",
        objectId: 79100,
        lineNo: 999,
        besideMembers: true,
        inUnnamedMember: false,
      },
      {
        objectType: "Codeunit",
        objectId: 79100,
        lineNo: 999,
        besideMembers: true,
        inUnnamedMember: false,
      },
      {
        objectType: "Table",
        objectId: 79150,
        lineNo: 7,
        besideMembers: false,
        inUnnamedMember: false,
      },
    ]);
  });

  // PR-645 (R1330): the per-test coverage record, read off the verdict the backend returns.
  async function evidenceFor(
    answer: Record<string, unknown>,
    extra: ExtraObjects = {},
  ): Promise<unknown> {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const { backend, cleanup } = await deployed(answer, extra);
    try {
      const v = await backend.run(ref, { coverage: "fenced", timeoutMs: 1000 });
      return v.coverageEvidence;
    } finally {
      warn.mockRestore();
      await cleanup();
    }
  }
  const STATS = { coverageRunMs: 900, coverageSerializeMs: 4 };

  test("PR-645: rows only on undeclared objects record received 2, declared 0", async () => {
    const ev = await evidenceFor({
      coverage: [
        { objectType: 5, objectId: 1, lineNo: 40, hits: 3 },
        { objectType: 1, objectId: 18, lineNo: 100, hits: 1 },
      ],
      coverageScannedRows: 9,
      coverageEmittedRows: 2,
      ...STATS,
    });
    expect(ev).toEqual({
      scanned: 9,
      emitted: 2,
      received: 2,
      declared: 0,
      refused: 0,
      placed: 0,
      gaps: 0,
      procedures: 0,
      objects: 0,
    });
  });

  test("PR-645: rows the server emitted but the answer did not carry show as emitted 542, received 0", async () => {
    const ev = await evidenceFor({
      coverage: [],
      coverageScannedRows: 13049,
      coverageEmittedRows: 542,
      ...STATS,
    });
    expect(ev).toEqual({
      scanned: 13049,
      emitted: 542,
      received: 0,
      declared: 0,
      refused: 0,
      placed: 0,
      gaps: 0,
      procedures: 0,
      objects: 0,
    });
  });

  test("PR-645: a mixed answer splits into placed, gap, object-level and undeclared rows; no stats, no scanned/emitted", async () => {
    // C(4), C(5): two member rows of Alpha (one procedure entry, two placed rows). C(999), C(999): gap
    // rows (one object-level entry). T(11): a trigger-body row (object-level entry, neither placed nor
    // a gap). One undeclared row.
    const ev = await evidenceFor({
      coverage: [
        C(4),
        C(5),
        C(999),
        C(999),
        T(11),
        { objectType: 5, objectId: 1, lineNo: 40, hits: 1 },
      ],
    });
    expect(ev).toEqual({
      received: 6,
      declared: 5,
      refused: 0,
      placed: 2,
      gaps: 2,
      procedures: 1,
      objects: 2,
    });
  });

  test("PR-645: the dump record carries the same evidence", async () => {
    const dir = scratch("lethal-dump-ev-");
    const path = join(dir, "dump.jsonl");
    const before = process.env.LETHAL_FENCED_COVERAGE_DUMP;
    process.env.LETHAL_FENCED_COVERAGE_DUMP = path;
    let ev: unknown;
    try {
      ev = await evidenceFor({ coverage: [C(4)] });
    } finally {
      if (before === undefined) Reflect.deleteProperty(process.env, "LETHAL_FENCED_COVERAGE_DUMP");
      else process.env.LETHAL_FENCED_COVERAGE_DUMP = before;
    }
    const rec = JSON.parse((await readFile(path, "utf8")).trim()) as { evidence?: unknown };
    expect(ev).toBeDefined();
    expect(rec.evidence).toEqual(ev);
  });

  // R753: the "NAMELESS renamed member" source of preproc-instrumentation.test.ts, moved to id 79120,
  // with a named `Solo` added. Lines: the split member 3-10 (both arm names are taken, so it has no
  // coverage name), a blank gap line 11, Pick(T) 12-15, Choose(T) 17-20, Solo 22-24.
  const NAMELESS_SPLIT = `codeunit 79120 "Nameless Split"
{
#if R318A
    procedure Pick(X: Integer): Integer
#else
    procedure Choose(X: Integer): Integer
#endif
    begin
        exit(X + 1);
    end;

    procedure Pick(T: Text): Integer
    begin
        exit(StrLen(T));
    end;

    procedure Choose(T: Text): Integer
    begin
        exit(StrLen(T) + 1);
    end;

    procedure Solo()
    begin
    end;
}
`;
  // R753: a PLAIN procedure whose name is the empty quoted identifier parses cleanly with no name
  // (probed): lines 3-6, and `Named` 8-10. It must stay a gap for the warnings.
  const NAMELESS_PLAIN = `codeunit 79121 "Nameless Plain"
{
    procedure ""(A: Integer): Integer
    begin
        exit(A + 1);
    end;

    procedure Named()
    begin
    end;
}
`;
  // R753: a PLAIN procedure with its name MISSING is a parse error (error recovery): the node is a
  // plain `procedure` with a zero-width identifier. Same lines as above.
  const NAMELESS_MISSING = NAMELESS_PLAIN.replace("79121", "79123")
    .replace('"Nameless Plain"', '"Nameless Missing"')
    .replace('procedure ""(', "procedure (");
  const NAMELESS: ExtraObjects = {
    files: {
      "NamelessSplit.Codeunit.al": NAMELESS_SPLIT,
      "NamelessPlain.Codeunit.al": NAMELESS_PLAIN,
      "NamelessMissing.Codeunit.al": NAMELESS_MISSING,
    },
    codeunits: [
      { Id: 79120, Name: "Nameless Split" },
      { Id: 79121, Name: "Nameless Plain" },
      { Id: 79123, Name: "Nameless Missing" },
    ],
  };
  const NM = (lineNo: number) => ({ objectType: 5, objectId: 79123, lineNo, hits: 1 });
  const NS = (lineNo: number) => ({ objectType: 5, objectId: 79120, lineNo, hits: 1 });
  const NP = (lineNo: number) => ({ objectType: 5, objectId: 79121, lineNo, hits: 1 });

  test("R753: a row in a nameless split member beside a named member's row is quiet", async () => {
    expect(codesOf(await notesFor([NS(22), NS(9)], NAMELESS))).toEqual([]);
    expect(codesOf(await notesFor([NS(22), NS(8), NS(9)], NAMELESS))).toEqual([]);
  });

  test("R753: rows only in a nameless split member are quiet (no no-procedure-lines)", async () => {
    expect(codesOf(await notesFor([NS(8), NS(9)], NAMELESS))).toEqual([]);
  });

  test("R753: a real gap line in the SAME object still warns, and names only that line", async () => {
    const notes = await notesFor([NS(22), NS(9), NS(11)], NAMELESS);
    expect(codesOf(notes)).toEqual([BESIDE]);
    expect(notes[0]?.[1]).toContain("Codeunit:79120 line(s) 11 fell in no known span");
    // With no named member row, the gap row alone still raises no-procedure-lines.
    expect(codesOf(await notesFor([NS(9), NS(11)], NAMELESS))).toEqual([NO_PROC]);
  });

  test("PR-645: a row in a nameless split member counts as a gap, beside a real gap and a placed row", async () => {
    // NS(22): Solo (placed). NS(9): inside the split member with no coverage name (R753). NS(11): the
    // blank line, a real gap. The spec counts R753's rows in `gaps`.
    const ev = await evidenceFor({ coverage: [NS(22), NS(9), NS(11)] }, NAMELESS);
    expect(ev).toMatchObject({ received: 3, declared: 3, placed: 1, gaps: 2, procedures: 1 });
  });

  test("R753: attribution is unchanged: namingGaps still holds the object for an unnamed-member row", async () => {
    const { backend, cleanup } = await deployed({ coverage: [NS(22), NS(9)] }, NAMELESS);
    try {
      const v = await backend.run(ref, { coverage: "fenced", timeoutMs: 1000 });
      expect(v.coverage?.namingGaps).toEqual([{ objectType: "Codeunit", objectId: 79120 }]);
      expect(v.coverage?.entries).toEqual([
        { objectType: "Codeunit", objectId: 79120, procedure: "Solo" },
        { objectType: "Codeunit", objectId: 79120 },
      ]);
    } finally {
      await cleanup();
    }
  });

  test('R753: a nameless PLAIN procedure (named `""`, a clean parse; or name missing, error recovery) stays a gap for the warnings', async () => {
    expect(NAMELESS_MISSING).toContain("procedure (A: Integer)");
    for (const row of [NP, NM]) {
      expect(codesOf(await notesFor([row(9), row(4)], NAMELESS))).toEqual([BESIDE]);
      expect(codesOf(await notesFor([row(4), row(5)], NAMELESS))).toEqual([NO_PROC]);
    }
  });

  test("R753: the dump marks rows in an unnamed split member, and only those", async () => {
    const dir = scratch("lethal-dump-");
    const path = join(dir, "dump.jsonl");
    const before = process.env.LETHAL_FENCED_COVERAGE_DUMP;
    process.env.LETHAL_FENCED_COVERAGE_DUMP = path;
    try {
      await notesFor([NS(22), NS(9), NS(11), NP(4)], NAMELESS);
    } finally {
      if (before === undefined) Reflect.deleteProperty(process.env, "LETHAL_FENCED_COVERAGE_DUMP");
      else process.env.LETHAL_FENCED_COVERAGE_DUMP = before;
    }
    const lines = (await readFile(path, "utf8")).trim().split("\n");
    const rec = JSON.parse(lines[0] ?? "") as { gaps: unknown[] };
    expect(rec.gaps).toEqual([
      {
        objectType: "Codeunit",
        objectId: 79120,
        lineNo: 9,
        besideMembers: true,
        inUnnamedMember: true,
      },
      {
        objectType: "Codeunit",
        objectId: 79120,
        lineNo: 11,
        besideMembers: true,
        inUnnamedMember: false,
      },
      {
        objectType: "Codeunit",
        objectId: 79121,
        lineNo: 4,
        besideMembers: false,
        inUnnamedMember: false,
      },
    ]);
  });

  test("R747: a table and a codeunit with the same id are told apart", async () => {
    const notes = await notesFor(
      [
        { objectType: 5, objectId: 79101, lineNo: 4, hits: 1 },
        { objectType: 1, objectId: 79101, lineNo: 7, hits: 1 },
      ],
      {
        files: {
          "SameCu.Codeunit.al": OURS_AL.replace("79100", "79101").replace('"Ours"', '"Same Cu"'),
          "SameTab.Table.al": TRIG_AL.replace("79150", "79101").replace(
            '"Data No Trigger"',
            '"Same Tab"',
          ),
        },
        codeunits: [{ Id: 79101, Name: "Same Cu" }],
        tables: [{ Id: 79101, Name: "Same Tab" }],
      },
    );
    // R748: the codeunit's member row must not count for the table (keyed by type AND id): the
    // table is a no-member object, so only no-procedure-lines fires.
    expect(codesOf(notes)).toEqual([NO_PROC]);
    expect(notes[0]?.[1]).toContain("no row of Table:79101");
    expect(notes[0]?.[1]).not.toContain("Codeunit:79101");
  });

  test("R747: more than 5 flagged objects are capped with '+N more', sorted, not in row order", async () => {
    const ids = [79160, 79161, 79162, 79163, 79164, 79165, 79166];
    const said = await saidFor(
      // Rows arrive in reverse id order: the cap must still show the lowest five.
      [...ids]
        .reverse()
        .map((id) => ({ objectType: 1, objectId: id, lineNo: 7, hits: 1 })),
      {
        files: Object.fromEntries(
          ids.map((id) => [
            `T${id}.Table.al`,
            TRIG_AL.replace("79150", String(id)).replace('"Data No Trigger"', `"T ${id}"`),
          ]),
        ),
        tables: ids.map((id) => ({ Id: id, Name: `T ${id}` })),
      },
    );
    expect(said).toContain("Table:79160");
    expect(said).toContain("Table:79164");
    expect(said).not.toContain("Table:79165");
    expect(said).toContain("+2 more");
  });

  test("silent when even one line resolves to a member", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const { backend, cleanup } = await deployed({
      coverage: [
        { objectType: 5, objectId: 1, lineNo: 40, hits: 3 },
        { objectType: 5, objectId: 79100, lineNo: 0, hits: 1 },
        { objectType: 5, objectId: 79100, lineNo: 4, hits: 1 },
      ],
    });
    try {
      await backend.run(ref, { coverage: "fenced", timeoutMs: 1000 });
      const said = warn.mock.calls.map((c) => String(c[0])).join("\n");
      expect(said).not.toContain("fenced coverage for");
    } finally {
      warn.mockRestore();
      await cleanup();
    }
  });

  test("silent when the server sent no rows at all — that is a different, already-loud case", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const { backend, cleanup } = await deployed({ coverage: [] });
    try {
      await backend.run(ref, { coverage: "fenced", timeoutMs: 1000 });
      const said = warn.mock.calls.map((c) => String(c[0])).join("\n");
      expect(said).not.toContain("fenced coverage for");
    } finally {
      warn.mockRestore();
      await cleanup();
    }
  });
});

/**
 * R298, Review Focus 1: a #if-wrapped object's fenced coverage rows must produce NO attribution
 * entry of ANY grain. An object-level entry would feed `byObjectUnnamed` and selection's
 * local-procedure fallback, which is attribution by the back door. An unaffected object in the
 * same run must still come back NAMED.
 */
describe("fenced coverage: #if-wrapped objects are refused by name (R298)", () => {
  const BODY = (name: string): string => `{
    procedure ${name}()
    var
        L: Integer;
    begin
        L := 1;
        Message('%1', L);
    end;
}
`;
  const TWO_ARM = `#if CLEAN27\ncodeunit 50103 "Repro B2"\n${BODY("AIf")}#else\ncodeunit 50103 "Repro B2"\n${BODY("AElse")}#endif\n`;
  const PLAIN = `codeunit 50107 Other\n${BODY("R")}`;
  const REFUSED =
    "[lethal] coverage refused for Codeunit:50103 (B2.Codeunit.al): it is declared inside, or after, a #if ... #endif object wrapper, and how the compiled arm's lines are numbered is not yet measured (R300). Its mutants read no-coverage.";

  function factory(coverage: unknown) {
    const captureFetch = (async (_url: unknown, init?: RequestInit) => {
      const b = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const payload = {
        status: "ran",
        testRunsBefore: 0,
        sessionId: 2037,
        workDate: "2026-11-19",
        targetAppId: b.targetAppId,
        artifactId: b.artifactId,
        attemptId: b.attemptId,
        mutantId: b.mutantId,
        codeunitId: b.testCodeunitId,
        method: b.testMethod,
        codeunitResults: JSON.stringify({ testResults: [{ method: b.testMethod, result: 2 }] }),
        observedActive: true,
        coverage,
      };
      return new Response(JSON.stringify({ value: JSON.stringify(payload) }), { status: 200 });
    }) as typeof fetch;
    return (targetAppId: string, artifactId: string, controlState: ControlState) =>
      new RunMutantTransport(
        { baseUrl: "http://bc:7048/BC", company: "CRONUS", username: "u", password: "p" },
        targetAppId,
        artifactId,
        captureFetch,
        { controlState },
      );
  }

  async function deployed(
    coverage: unknown,
    extraFiles: Record<string, string> = {},
    tables: readonly { Id: number; Name: string }[] = [],
    codeunits: readonly { Id: number; Name: string }[] = [],
    symbols?: readonly string[],
  ): Promise<{
    backend: BcDevMcpBackend;
    cleanup: () => Promise<void>;
  }> {
    const outputDir = scratch("lethal-r298-");
    await writeDeployInputs(outputDir);
    const appJsonPath = join(outputDir, "app.json");
    const app = JSON.parse(await readFile(appJsonPath, "utf8")) as Record<string, unknown>;
    await Bun.write(
      appJsonPath,
      JSON.stringify({ ...app, idRanges: [{ from: 50100, to: 50149 }] }),
    );
    await Bun.write(join(outputDir, "B2.Codeunit.al"), TWO_ARM);
    await Bun.write(join(outputDir, "Other.Codeunit.al"), PLAIN);
    for (const [rel, text] of Object.entries(extraFiles))
      await Bun.write(join(outputDir, rel), text);
    const backend = new BcDevMcpBackend(
      {
        mcpCommand: ["unused"],
        project: "/al",
        server: "http://bc",
        serverInstance: "BC",
        coverageMode: "fenced",
        ...(await controlStaging(outputDir)),
      },
      () => {
        throw new Error("bc-dev-mcp must not be contacted in fenced mode");
      },
      makeDeployment(outputDir, {
        Codeunits: [{ Id: 50103, Name: "Repro B2" }, { Id: 50107, Name: "Other" }, ...codeunits],
        Tables: tables,
      }),
      factory(coverage),
    );
    if (symbols !== undefined) backend.useBuildSymbols(symbols);
    await backend.deploy(outputDir);
    backend.setLease(FAKE_LEASE);
    backend.baselinePhase(true); // R1131: as in fencedBackend
    await backend.activate(null);
    return {
      backend,
      cleanup: async () => {
        await rmStaged(outputDir);
        await rm(outputDir, { recursive: true, force: true });
      },
    };
  }

  const ref = { codeunitId: 50140, codeunitName: "Tests", method: "T" };

  // R497: the SAME two-arm file (`#if CLEAN27` / `#else`, the E1 shape) with the build's symbols
  // handed over: `#else` is compiled, so its rows name `AElse`, at H1a's base (1), and nothing is
  // refused. Revert direction: without the handover (the test above) the rows yield nothing.
  test("R497: with the build's symbols the measured two-arm shape is scored, compiled arm only", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const row = (lineNo: number) => ({ objectType: 5, objectId: 50103, lineNo, hits: 1 });
    // The `#else` arm's `AElse` spans file lines 15-21 of TWO_ARM; base 1, so line 19 is `L := 1`.
    const { backend, cleanup } = await deployed([row(19)], {}, [], [], []);
    try {
      const v = await backend.run(ref, { coverage: "fenced", timeoutMs: 1000 });
      expect(v.coverage?.entries).toEqual([
        { objectType: "Codeunit", objectId: 50103, procedure: "AElse" },
      ]);
      expect(await backend.coverageRefusals()).toEqual(new Map());
      const said = warn.mock.calls.map((c) => String(c[0]));
      expect(said.filter((s) => s.includes("coverage refused"))).toHaveLength(0);
    } finally {
      warn.mockRestore();
      await cleanup();
    }
  });

  // PR-590: the warm replay's line evidence drops a refused object's rows, as the cold map does (R298).
  test("PR-590: replayLineEvidence drops a refused (#if-wrapped) object's rows and keeps a plain one's", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const { backend, cleanup } = await deployed([]);
    try {
      const rows = [
        { objectType: 5, objectId: 50103, lineNo: 6, hits: 1 },
        { objectType: 5, objectId: 50107, lineNo: 6, hits: 1 },
      ];
      expect(backend.replayLineEvidence(rows)).toEqual({ "codeunit:50107": [6] });
    } finally {
      warn.mockRestore();
      await cleanup();
    }
  });

  // R497 A2: whatever the line map refuses reaches selection through `coverageRefusals()`.
  test("R497 A2: coverageRefusals() is the line map's whole refused set", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const { backend, cleanup } = await deployed([]);
    try {
      expect([...(await backend.coverageRefusals()).entries()]).toEqual([
        ["codeunit:50103", REFUSED.replace("[lethal] ", "")],
      ]);
    } finally {
      warn.mockRestore();
      await cleanup();
    }
  });

  test("rows for the wrapped object yield NO entry of any grain; the plain object's are named", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const { backend, cleanup } = await deployed([
      { objectType: 5, objectId: 50103, lineNo: 0, hits: 1 },
      { objectType: 5, objectId: 50103, lineNo: 3, hits: 1 },
      { objectType: 5, objectId: 50103, lineNo: 7, hits: 1 },
      { objectType: 5, objectId: 50103, lineNo: 16, hits: 1 },
      { objectType: 5, objectId: 50107, lineNo: 3, hits: 1 },
    ]);
    try {
      const v = await backend.run(ref, { coverage: "fenced", timeoutMs: 1000 });
      expect(v.coverage?.entries).toEqual([
        { objectType: "Codeunit", objectId: 50107, procedure: "R" },
      ]);
      expect(v.coverage?.namingGaps).toBeUndefined();
      // PR-578: a refused object's lines are never line evidence either (reach by the back door).
      expect(v.coverage?.lineEvidence).toEqual({ "codeunit:50107": [3] });
      // A second test in the same session: the refusal is named once per object, not per row
      // and not per test.
      await backend.run(ref, { coverage: "fenced", timeoutMs: 1000 });
      const said = warn.mock.calls.map((c) => String(c[0]));
      expect(said.filter((s) => s === REFUSED)).toHaveLength(1);
      expect(said.filter((s) => s.includes("coverage refused"))).toHaveLength(1);
    } finally {
      warn.mockRestore();
      await cleanup();
    }
  });

  const WRAPPED_TABLE = `#if not CLEAN27
table 50110 "Wrapped T"
{
    fields
    {
        field(1; "No."; Code[20]) { }
    }

    trigger OnInsert()
    begin
        Message('x');
    end;
}
#endif
`;

  test("end to end: a wrapped TABLE trigger reads no-coverage in selection, not all-green", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const files = { "W.Table.al": WRAPPED_TABLE };
    const { backend, cleanup } = await deployed(
      [
        { objectType: 1, objectId: 50110, lineNo: 0, hits: 1 },
        { objectType: 1, objectId: 50110, lineNo: 11, hits: 1 },
        { objectType: 5, objectId: 50107, lineNo: 3, hits: 1 },
      ],
      files,
      [{ Id: 50110, Name: "Wrapped T" }],
    );
    try {
      const v = await backend.run(ref, { coverage: "fenced", timeoutMs: 1000 });
      expect(v.coverage?.entries).toEqual([
        { objectType: "Codeunit", objectId: 50107, procedure: "R" },
      ]);
      await initParser();
      const refused = coverageRefusedObjects(
        Object.entries({ ...files, "B2.Codeunit.al": TWO_ARM, "Other.Codeunit.al": PLAIN }).map(
          ([path, text]) => ({ path, root: wrapRoot(parseAL(text)) }),
        ),
        "bc-shape",
      );
      const other = { codeunitId: 50140, codeunitName: "Tests", method: "U" };
      const index = buildCoverageIndex([
        { ref, ...(v.coverage !== undefined ? { coverage: v.coverage } : {}) },
        { ref: other, coverage: { granularity: "procedure", entries: [] } },
      ]);
      const trigger = {
        mutantId: "M1",
        file: "W.Table.al",
        startIndex: 10,
        endIndex: 20,
        startLine: 11,
        operatorName: "empty-block",
        operatorVersion: "1.0.0",
        astHash: "h",
        objectType: "table",
        codeunitId: 50110,
        codeunitName: "Wrapped T",
        procedureName: "",
        triggerName: "OnInsert",
        originalText: "x",
        mutatedText: "",
      };
      const split = coverageFilter([trigger], index, [ref, other], undefined, false, refused);
      expect(split.covered.has("M1")).toBe(false);
      expect(split.untargetedTriggerCount).toBe(0);
      expect(split.refused.get("M1")).toContain("coverage refused for Table:50110 (W.Table.al)");
    } finally {
      warn.mockRestore();
      await cleanup();
    }
  });

  test("a wrapped object with ZERO rows is still named, once, at deploy (review r1 Important 2)", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const { backend, cleanup } = await deployed([
      { objectType: 5, objectId: 50107, lineNo: 3, hits: 1 },
    ]);
    try {
      // Named by deploy() itself, before any row could arrive.
      expect(warn.mock.calls.map((c) => String(c[0])).filter((s) => s === REFUSED)).toHaveLength(1);
      await backend.run(ref, { coverage: "fenced", timeoutMs: 1000 });
      await backend.run(ref, { coverage: "fenced", timeoutMs: 1000 });
      const said = warn.mock.calls.map((c) => String(c[0]));
      expect(said.filter((s) => s.includes("coverage refused"))).toEqual([REFUSED]);
    } finally {
      warn.mockRestore();
      await cleanup();
    }
  });

  test("when the only declared rows were refused, the thin-coverage warning blames neither the filter nor the base-line frame", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const { backend, cleanup } = await deployed([
      { objectType: 5, objectId: 50103, lineNo: 3, hits: 1 },
      { objectType: 5, objectId: 50103, lineNo: 7, hits: 1 },
    ]);
    try {
      const v = await backend.run(ref, { coverage: "fenced", timeoutMs: 1000 });
      expect(v.coverage?.entries).toEqual([]);
      const said = warn.mock.calls.map((c) => String(c[0])).join("\n");
      expect(said).toContain(REFUSED);
      expect(said).not.toContain("base-line frame");
      expect(said).not.toContain("NONE of them for an object this artifact declares");
    } finally {
      warn.mockRestore();
      await cleanup();
    }
  });
  test("PR-645: rows on a refused (#if-wrapped) object count as refused, not declared", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const { backend, cleanup } = await deployed([
      { objectType: 5, objectId: 50103, lineNo: 3, hits: 1 },
      { objectType: 5, objectId: 50103, lineNo: 7, hits: 1 },
      { objectType: 5, objectId: 50107, lineNo: 7, hits: 1 },
    ]);
    try {
      const v = await backend.run(ref, { coverage: "fenced", timeoutMs: 1000 });
      expect(v.coverageEvidence).toMatchObject({ received: 3, refused: 2, declared: 1 });
    } finally {
      warn.mockRestore();
      await cleanup();
    }
  });
  test("(a) R-307: an R305 split-header object, declared, with no mutant, is refused by name, not thrown", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const SPLIT = `#if not SYM\ncodeunit 50130 "Split" implements IFirst\n#else\ncodeunit 50130 "Split" implements ISecond\n#endif\n${BODY("S")}`;
    const { backend, cleanup } = await deployed(
      [
        { objectType: 5, objectId: 50130, lineNo: 9, hits: 1 },
        { objectType: 5, objectId: 50107, lineNo: 3, hits: 1 },
      ],
      { "Split.Codeunit.al": SPLIT },
      [],
      [{ Id: 50130, Name: "Split" }],
    );
    try {
      const unmapped =
        "[lethal] coverage refused for codeunit:50130: the compiled artifact declares it, but LethAL found no object declaration it can read in the source (an object header split by #if is one such shape, R305). It carries no mutant, so no verdict reads its coverage.";
      expect(warn.mock.calls.map((c) => String(c[0])).filter((s) => s === unmapped)).toHaveLength(
        1,
      );
      // A row for it is dropped like any refused object's row (before R-307 it threw here).
      const v = await backend.run(ref, { coverage: "fenced", timeoutMs: 1000 });
      expect(v.coverage?.entries).toEqual([
        { objectType: "Codeunit", objectId: 50107, procedure: "R" },
      ]);
    } finally {
      warn.mockRestore();
      await cleanup();
    }
  });
});

/**
 * R-307 section 4. One whole-run check per deploy, before publish and so before any baseline: the
 * manifest's objects against the compiled declarations, both directions. `deployed` stops at the
 * first throw and reports whether publish was ever reached.
 */
describe("manifest objects against declarations, before any baseline (R-307 section 4)", () => {
  const BODY = "{\n    procedure P()\n    begin\n    end;\n}\n";
  const PLAIN = `codeunit 50107 Other\n${BODY}`;
  const mutant = (codeunitId: number) => ({
    mutantId: `M${codeunitId}`,
    file: "X.Codeunit.al",
    startIndex: 0,
    endIndex: 1,
    startLine: 1,
    operatorName: "lethal.void-method-call",
    operatorVersion: "1",
    astHash: "h",
    objectType: "codeunit",
    codeunitId,
    codeunitName: "X",
    procedureName: "P",
    originalText: "a",
    mutatedText: "",
  });

  async function deployed(opts: {
    coverageMode: "fenced" | "procedure" | "none";
    files: Record<string, string>;
    codeunits: readonly { Id: number; Name: string }[];
    mutantIds: readonly number[];
  }): Promise<{ err: unknown; published: boolean }> {
    const dir = scratch("lethal-r307-manifest-");
    let published = false;
    try {
      await writeDeployInputs(dir);
      await Bun.write(
        join(dir, "app.json"),
        JSON.stringify({
          id: TEST_APP_ID,
          name: "Fixture",
          publisher: "LethAL",
          version: "1.0.20653.100",
          idRanges: [{ from: 50100, to: 50149 }],
        }),
      );
      await Bun.write(
        join(dir, "mutant-manifest.json"),
        JSON.stringify({
          selectorIds: { selectorId: 1, controlId: 2, tableId: 3 },
          artifactId: TEST_ARTIFACT_ID,
          mutants: opts.mutantIds.map(mutant),
        }),
      );
      for (const [rel, text] of Object.entries(opts.files)) await Bun.write(join(dir, rel), text);
      const symbols = { Codeunits: opts.codeunits };
      const spawn: SpawnFn = async (argv) => {
        if (argv[1] === "publishapp") published = true;
        const out = argv.find((a) => a.startsWith("/out:"))?.slice("/out:".length);
        if (argv[0]?.includes("alc") && out !== undefined) {
          await Bun.write(out, buildFakeApp(symbols));
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      };
      const backend = new BcDevMcpBackend(
        {
          mcpCommand: ["unused"],
          project: "/al",
          server: "http://bc",
          serverInstance: "BC",
          coverageMode: opts.coverageMode,
          ...(await controlStaging(dir)),
        },
        undefined,
        makeDeployment(dir, symbols, { spawn }),
      );
      const err = await backend.deploy(dir).then(
        () => undefined,
        (e: unknown) => e,
      );
      return { err, published };
    } finally {
      await rmStaged(dir);
      await rm(dir, { recursive: true, force: true });
    }
  }

  const A_THROW =
    "line-map: the compiled artifact declares codeunit:50140 but no line map was built for it — every declared object's source is written by LethAL and must be mappable. This is a LethAL bug, not a problem with the project under test.";
  const B_THROW =
    "a mutant is attributed to codeunit:50145, which the compiled app does not declare. It is not named in the run's coverage refusals, so its mutants would read no-coverage with no reason given.";

  test("(b) Direction A: a declared object WITH a mutant and no line-map entry throws, before publish", async () => {
    const { err, published } = await deployed({
      coverageMode: "fenced",
      files: { "Other.Codeunit.al": PLAIN },
      codeunits: [
        { Id: 50107, Name: "Other" },
        { Id: 50140, Name: "No Source" },
      ],
      mutantIds: [50107, 50140],
    });
    expect((err as Error | undefined)?.message).toBe(A_THROW);
    expect(published).toBe(false);
  });

  test("(c) Direction B: a manifest object the compiled app does not declare throws, before publish (fenced and hub)", async () => {
    for (const coverageMode of ["fenced", "procedure"] as const) {
      const { err, published } = await deployed({
        coverageMode,
        files: { "Other.Codeunit.al": PLAIN, "Gone.Codeunit.al": `codeunit 50145 Gone\n${BODY}` },
        codeunits: [{ Id: 50107, Name: "Other" }],
        mutantIds: [50107, 50145],
      });
      expect((err as Error | undefined)?.message).toBe(B_THROW);
      expect(published).toBe(false);
    }
  });

  test("R853: a mutant in a file the parser cannot read stops by name, before publish (fenced and hub)", async () => {
    // Plainly invalid AL, so no grammar fix reads it: P's body has one `end` too few and runs on over Q.
    const lost = `codeunit 50140 "No Source"\n{\n    procedure P()\n    begin\n        begin\n    end;\n\n    procedure Q()\n    begin\n    end;\n}\n`;
    for (const coverageMode of ["fenced", "procedure"] as const) {
      const { err, published } = await deployed({
        coverageMode,
        files: { "Other.Codeunit.al": PLAIN, "Lost.Codeunit.al": lost },
        codeunits: [
          { Id: 50107, Name: "Other" },
          { Id: 50140, Name: "No Source" },
        ],
        mutantIds: [50107, 50140],
      });
      const message = (err as Error | undefined)?.message ?? "";
      expect(message).toContain("Lost.Codeunit.al");
      expect(message).toContain("--exclude <glob>");
      expect(published).toBe(false);
    }
  });

  test("coverage none reads no coverage and checks nothing", async () => {
    const { err, published } = await deployed({
      coverageMode: "none",
      files: { "Other.Codeunit.al": PLAIN },
      codeunits: [{ Id: 50107, Name: "Other" }],
      mutantIds: [50107, 50145],
    });
    expect(err).toBeUndefined();
    expect(published).toBe(true);
  });

  test("(d) exempt: mutants in an R298-wrapped object the build compiles out do not throw (fenced and hub)", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const coverageMode of ["fenced", "procedure"] as const) {
        const { err, published } = await deployed({
          coverageMode,
          files: {
            "Other.Codeunit.al": PLAIN,
            "Wrapped.Codeunit.al": `#if NEVERDEFINED\ncodeunit 50120 Wrapped\n${BODY}#endif\n`,
          },
          codeunits: [{ Id: 50107, Name: "Other" }],
          mutantIds: [50107, 50120],
        });
        expect(err).toBeUndefined();
        expect(published).toBe(true);
      }
    } finally {
      warn.mockRestore();
    }
  });
});
/**
 * R298, review r1 Important 3: the HUB path (`coverageMode: "procedure"`) applies the same
 * refusal. A wrapped object's method ids, named or not, produce no entry, and the refusal is named
 * once at deploy, whether or not a row for the object ever arrives.
 */
describe("hub coverage: #if-wrapped objects are refused by name (R298)", () => {
  const WRAPPED = `#if not CLEAN27
table 50110 "Wrapped T"
{
    fields
    {
        field(1; "No."; Code[20]) { }
    }

    procedure Touch()
    begin
    end;

    trigger OnInsert()
    begin
        Touch();
    end;
}
#endif
`;
  const PLAIN = "codeunit 50107 Other\n{\n    procedure R()\n    begin\n    end;\n}\n";
  const REFUSED =
    "[lethal] coverage refused for Table:50110 (W.Table.al): it is declared inside, or after, a #if ... #endif object wrapper, and how the compiled arm's lines are numbered is not yet measured (R300). Its mutants read no-coverage.";
  const symbols = {
    Tables: [{ Id: 50110, Name: "Wrapped T", Methods: [{ Id: 777, Name: "Touch" }] }],
    Codeunits: [{ Id: 50107, Name: "Other", Methods: [{ Id: 888, Name: "R" }] }],
  };
  const hubRef = { codeunitId: 50140, codeunitName: "Tests", method: "T" };

  async function hub(covered: unknown[], buildSymbols?: readonly string[]) {
    const dir = scratch("lethal-r298-hub-");
    await Bun.write(join(dir, "W.Table.al"), WRAPPED);
    await Bun.write(join(dir, "Other.Codeunit.al"), PLAIN);
    const made = await makeBackendWithDeploy(
      () => ({
        results: [{ codeunitId: 50140, method: "T", status: "passed", durationMs: 1, output: "" }],
        coverage: [{ testObjectId: 50140, testMethodId: 1, coveredProcedures: covered }],
      }),
      symbols,
      dir,
      undefined,
      buildSymbols,
    );
    return {
      ...made,
      cleanup: async () => {
        await made.cleanup();
        await rm(dir, { recursive: true, force: true });
      },
    };
  }

  test("named and unnamed method ids of the wrapped table produce no entry; the plain one is named", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const { backend, cleanup } = await hub([
      { objectType: 1, objectId: 50110, methodId: 777 },
      { objectType: 1, objectId: 50110, methodId: -1650094725 },
      { objectType: 5, objectId: 50107, methodId: 888 },
    ]);
    try {
      const v = await backend.run(hubRef, { coverage: "procedure", timeoutMs: 5000 });
      expect(v.coverage?.entries).toEqual([
        { objectType: "Codeunit", objectId: 50107, procedure: "R" },
      ]);
      const said = warn.mock.calls.map((c) => String(c[0]));
      expect(said.filter((s) => s.includes("coverage refused"))).toEqual([REFUSED]);
    } finally {
      warn.mockRestore();
      await cleanup();
    }
  });

  // R497 (HUB-A, measured): with the build's symbols the one-arm wrapped table (W1's shape) is
  // attributed by method id like any object. Revert direction: the two tests around this one.
  test("R497: with the build's symbols the one-arm wrapped table is attributed, nothing refused", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const { backend, cleanup } = await hub(
      [
        { objectType: 1, objectId: 50110, methodId: 777 },
        { objectType: 5, objectId: 50107, methodId: 888 },
      ],
      [],
    );
    try {
      const v = await backend.run(hubRef, { coverage: "procedure", timeoutMs: 5000 });
      expect(v.coverage?.entries).toEqual([
        { objectType: "Table", objectId: 50110, procedure: "Touch" },
        { objectType: "Codeunit", objectId: 50107, procedure: "R" },
      ]);
      expect(await backend.coverageRefusals()).toEqual(new Map());
      const said = warn.mock.calls.map((c) => String(c[0]));
      expect(said.filter((s) => s.includes("coverage refused"))).toEqual([]);
    } finally {
      warn.mockRestore();
      await cleanup();
    }
  });

  test("with ZERO rows for the wrapped table, it is still named once at deploy", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const { backend, cleanup } = await hub([{ objectType: 5, objectId: 50107, methodId: 888 }]);
    try {
      await backend.run(hubRef, { coverage: "procedure", timeoutMs: 5000 });
      const said = warn.mock.calls.map((c) => String(c[0]));
      expect(said.filter((s) => s.includes("coverage refused"))).toEqual([REFUSED]);
    } finally {
      warn.mockRestore();
      await cleanup();
    }
  });
});

/**
 * R499: real transports, one per deploy, driven directly. "orphan": RunMutant's body is cut short,
 * so the call reads the answer back, and that readback never answers until the test refuses it:
 * the call ends `in-flight-unknown` (not scored) and leaves the readback in flight. "pass": a valid
 * pass, echoed from the request.
 */
function scriptedTransportFetch(run: "orphan" | "pass"): {
  fetchFn: typeof fetch;
  refuse: (message: string) => void;
} {
  let refuseReadback: ((message: string) => void) | undefined;
  const fetchFn = (async (url: unknown, init?: RequestInit) => {
    if (String(url).includes("_GetOpAnswer")) {
      return new Promise<Response>((_resolve, reject) => {
        refuseReadback = (m) => reject(new UnfilteredExtensionsQueryError(m));
      });
    }
    const b = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const inner = {
      status: "ran",
      testRunsBefore: 0,
      sessionId: 2037,
      workDate: "2026-11-19",
      targetAppId: b.targetAppId,
      artifactId: b.artifactId,
      attemptId: b.attemptId,
      mutantId: b.mutantId,
      codeunitId: b.testCodeunitId,
      method: b.testMethod,
      codeunitResults: JSON.stringify({ testResults: [{ method: b.testMethod, result: 2 }] }),
      observedActive: true,
    };
    const body = JSON.stringify({ value: JSON.stringify(inner) });
    if (run === "pass") return new Response(body, { status: 200 });
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(body.slice(0, -1)));
        c.error(new Error("The socket connection was closed unexpectedly."));
      },
    });
    return new Response(stream, { status: 200 });
  }) as typeof fetch;
  return {
    fetchFn,
    refuse: (m) => {
      if (refuseReadback === undefined) throw new Error("no readback in flight to refuse");
      refuseReadback(m);
    },
  };
}

describe("R499: every transport a backend binds shares its one control state", () => {
  const TX_CFG = { baseUrl: "http://bc:7048/BC", company: "CRONUS", username: "u", password: "p" };
  const TX_REQ = {
    ref: { codeunitId: 79100, codeunitName: "Ours Tests", method: "Alpha" },
    mutantId: "M0001",
    attemptId: "a1",
    timeoutMs: 30,
    lease: { epoch: 2, token: "tok-xyz", serverGeneration: "gen-abc", opSeq: 1 },
  } as const;

  /** One deploy per script; transport i uses script i. `drainMs` far above the test timeout. */
  async function deployedTwice(scripts: readonly { fetchFn: typeof fetch }[]) {
    const made: RunMutantTransport[] = [];
    const factory = (appId: string, artifactId: string, controlState: ControlState) => {
      const script = scripts[made.length];
      if (script === undefined) throw new Error("more deploys than scripts");
      const t = new RunMutantTransport(TX_CFG, appId, artifactId, script.fetchFn, {
        controlState,
        drainMs: 60_000,
      });
      made.push(t);
      return t;
    };
    const { backend, deployDir, cleanup } = await makeBackendWithDeploy(
      () => ({ results: [], coverage: [] }),
      { Codeunits: [] },
      undefined,
      factory,
    );
    return { backend, deployDir, cleanup, made };
  }

  const at = (made: readonly RunMutantTransport[], i: number): RunMutantTransport => {
    const t = made[i];
    if (t === undefined) throw new Error(`no transport ${i}`);
    return t;
  };

  test("B1: an orphan of transport A refused during B's scored exit after a re-deploy rejects B's call", async () => {
    const a = scriptedTransportFetch("orphan");
    const b = scriptedTransportFetch("pass");
    const { deployDir, backend, cleanup, made } = await deployedTwice([a, b]);
    try {
      const first = await at(made, 0).run(TX_REQ);
      expect(first.operation).toBe("in-flight-unknown");
      await backend.deploy(deployDir); // binds B
      expect(made).toHaveLength(2);
      const call = at(made, 1)
        .run(TX_REQ)
        .then(
          (v) => v,
          (e: unknown) => e,
        );
      setTimeout(() => a.refuse("late on A"), 50);
      const got = await call;
      expect(got).toBeInstanceOf(UnfilteredExtensionsQueryError);
      expect((got as Error).message).toContain("late on A");
    } finally {
      await cleanup();
    }
  });

  test("B2: a factory that ignores controlState makes deploy throw and binds nothing", async () => {
    const a = scriptedTransportFetch("pass");
    const b = scriptedTransportFetch("pass");
    let calls = 0;
    const factory = (appId: string, artifactId: string, controlState: ControlState) => {
      calls += 1;
      return calls === 1
        ? new RunMutantTransport(TX_CFG, appId, artifactId, a.fetchFn, { controlState })
        : new RunMutantTransport(TX_CFG, appId, artifactId, b.fetchFn); // its own private state
    };
    const { backend, deployDir, cleanup } = await makeBackendWithDeploy(
      () => ({ results: [], coverage: [] }),
      { Codeunits: [] },
      undefined,
      factory,
    );
    try {
      const err = await backend.deploy(deployDir).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain("ignored the controlState argument");
      backend.setLease(FAKE_LEASE);
      await expect(backend.run(ref, { coverage: "none", timeoutMs: 1000 })).rejects.toThrow(
        /transport not configured/,
      );
    } finally {
      await cleanup();
    }
  });

  // R-496's retired-transport case, now against real transports that share the backend's state.
  test("B3: a refusal landing on a RETIRED transport after the re-deploy is surfaced at teardown; a second one is warned", async () => {
    const a = scriptedTransportFetch("orphan");
    const b = scriptedTransportFetch("orphan");
    const { deployDir, backend, cleanup, made } = await deployedTwice([a, b]);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect((await at(made, 0).run(TX_REQ)).operation).toBe("in-flight-unknown");
      await backend.deploy(deployDir); // binds transport B; A is replaced
      expect((await at(made, 1).run(TX_REQ)).operation).toBe("in-flight-unknown");
      // Only NOW does A record a refusal: after the redeploy, before teardown. Then B.
      a.refuse("late on A");
      b.refuse("late on B");
      await backend.drainControlRequests(1000);
      const late = backend.takeLateRefusal();
      expect(late).toBeInstanceOf(UnfilteredExtensionsQueryError);
      expect(late?.message).toContain("late on A");
      // The second refusal was logged, not dropped.
      expect(warn.mock.calls.flat().join("\n")).toContain("late on B");
      expect(backend.takeLateRefusal()).toBeUndefined();
    } finally {
      warn.mockRestore();
      await cleanup();
    }
  });
});

/**
 * R552: the control symbol is staged in a LethAL-owned directory inside the private staged copy and
 * handed to alc as a second `/packagecachepath:` entry. The user's configured `packageCachePath` is
 * never written: compared by name, size, sha256 and mtimeMs, and never empty, so an unchanged
 * listing cannot be empty-vs-empty.
 */
describe("R552: the user's package cache is never written", () => {
  const PAST = new Date("2020-01-02T03:04:05Z");

  async function listing(dir: string): Promise<string[]> {
    const rows: string[] = [];
    for (const name of (await readdir(dir)).sort()) {
      const path = join(dir, name);
      const s = await stat(path);
      const sha = Bun.SHA256.hash(await readFile(path), "hex");
      rows.push(`${name} ${s.size} ${sha} ${s.mtimeMs}`);
    }
    return rows;
  }

  /** A cache that already holds one unrelated package with a fixed past mtime. */
  async function seededCache(dir: string) {
    const staging = await controlStaging(dir);
    await mkdir(staging.packageCachePath, { recursive: true });
    const other = join(staging.packageCachePath, "Microsoft_System_1.0.0.0.app");
    await Bun.write(other, "system-symbol-bytes");
    await utimes(other, PAST, PAST);
    return staging;
  }

  function backendWith(
    dir: string,
    staging: Awaited<ReturnType<typeof seededCache>>,
    spawn?: SpawnFn,
  ) {
    return new BcDevMcpBackend(
      {
        mcpCommand: ["unused"],
        project: "/al",
        server: "http://bc",
        serverInstance: "BC",
        ...staging,
      },
      undefined,
      makeDeployment(dir, { Codeunits: [] }, spawn !== undefined ? { spawn } : {}),
    );
  }

  test("deploy(), compileCheck() and a failed compile leave the cache listing unchanged", async () => {
    const dir = scratch("lethal-r552-cache-unchanged-");
    try {
      await writeDeployInputs(dir);
      const staging = await seededCache(dir);
      const before = await listing(staging.packageCachePath);
      expect(before).toHaveLength(1);

      await backendWith(dir, staging).deploy(dir);
      expect(await listing(staging.packageCachePath)).toEqual(before);

      await backendWith(dir, staging).compileCheck(dir);
      expect(await listing(staging.packageCachePath)).toEqual(before);

      const failSpawn: SpawnFn = async () => ({ exitCode: 1, stdout: "", stderr: "AL0001: boom" });
      await expect(backendWith(dir, staging, failSpawn).deploy(dir)).rejects.toBeInstanceOf(
        AlcCompileError,
      );
      expect(await listing(staging.packageCachePath)).toEqual(before);
    } finally {
      await rmStaged(dir);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a pre-existing stale lethal-control.app keeps its bytes and mtime, and is named by ONE warning (I1, I6)", async () => {
    const dir = scratch("lethal-r552-stale-leftover-");
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await writeDeployInputs(dir);
      const staging = await seededCache(dir);
      const leftover = join(staging.packageCachePath, "lethal-control.app");
      await Bun.write(leftover, "stale-older-control-bytes");
      await utimes(leftover, PAST, PAST);
      const before = await listing(staging.packageCachePath);

      const backend = backendWith(dir, staging);
      await backend.deploy(dir);
      await backend.compileCheck(dir);

      expect(await readFile(leftover, "utf8")).toBe("stale-older-control-bytes");
      expect((await stat(leftover)).mtimeMs).toBe(PAST.getTime());
      expect(await listing(staging.packageCachePath)).toEqual(before);
      const naming = warn.mock.calls.filter((c) => String(c[0]).includes(leftover));
      expect(naming).toHaveLength(1);
    } finally {
      warn.mockRestore();
      await rmStaged(dir);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("the leftover warning matches the name case-insensitively, as the skip does (F3)", async () => {
    const dir = scratch("lethal-r552-warn-case-");
    const cache = join(dir, "cache");
    await mkdir(cache, { recursive: true });
    expect(controlLeftoverWarning(cache)).toBeUndefined();
    await Bun.write(join(cache, "Lethal-Control.app"), "stale");
    expect(controlLeftoverWarning(cache)).toContain(join(cache, "Lethal-Control.app"));
  });

  /** A spawn that records each alc call's `/packagecachepath:` args and what the copy held. */
  function recordingSpawn(exitCode = 0) {
    const calls: { caches: string[]; held: string[]; symbol: Buffer | undefined }[] = [];
    const spawn: SpawnFn = async (argv) => {
      if (argv[0]?.includes("alc")) {
        const caches = argv.filter((a) => a.startsWith("/packagecachepath:"));
        const path = caches[0]?.slice("/packagecachepath:".length) ?? "";
        const held = (await readdir(path).catch(() => [])).sort();
        const symbol = await readFile(join(path, "lethal-control.app")).catch(() => undefined);
        calls.push({ caches, held, symbol });
        const out = argv.find((a) => a.startsWith("/out:"))?.slice("/out:".length);
        if (exitCode === 0 && out !== undefined) {
          await Bun.write(out, buildFakeApp({ Codeunits: [] }));
        }
      }
      return exitCode === 0
        ? { exitCode: 0, stdout: "", stderr: "" }
        : { exitCode, stdout: "", stderr: "AL0001: boom" };
    };
    const copyPath = () => calls[0]?.caches[0]?.slice("/packagecachepath:".length) ?? "";
    return { calls, spawn, copyPath };
  }

  test("alc gets EXACTLY ONE package-cache path: the backend's copy of the user's packages plus the symbol, reused by every compile", async () => {
    const dir = scratch("lethal-r552-argv-");
    try {
      await writeDeployInputs(dir);
      const staging = await seededCache(dir);
      const want = await readFile(staging.controlSymbolPath);
      const rec = recordingSpawn();
      const backend = backendWith(dir, staging, rec.spawn);
      await backend.deploy(dir);
      await backend.compileCheck(dir);
      expect(rec.calls).toHaveLength(2);
      for (const call of rec.calls) {
        expect(call.caches).toHaveLength(1);
        expect(call.caches[0]).toBe(`/packagecachepath:${rec.copyPath()}`);
        expect(call.held).toEqual(["Microsoft_System_1.0.0.0.app", "lethal-control.app"]);
        expect(call.symbol?.equals(want)).toBe(true);
      }
      expect(rec.copyPath()).not.toContain(";");
      expect(rec.copyPath()).not.toBe(staging.packageCachePath);
    } finally {
      await rmStaged(dir);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("close() removes the backend's package-cache copy", async () => {
    const dir = scratch("lethal-r552-close-");
    try {
      await writeDeployInputs(dir);
      const staging = await seededCache(dir);
      const rec = recordingSpawn();
      const backend = backendWith(dir, staging, rec.spawn);
      await backend.deploy(dir);
      expect((await stat(rec.copyPath())).isDirectory()).toBe(true);
      await backend.close();
      await expect(stat(rec.copyPath())).rejects.toThrow();
    } finally {
      await rmStaged(dir);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a session that throws: the copy outlives the failed compile, and the session's finally (close()) removes it", async () => {
    const dir = scratch("lethal-r552-finally-");
    try {
      await writeDeployInputs(dir);
      const staging = await seededCache(dir);
      const rec = recordingSpawn(1);
      const backend = backendWith(dir, staging, rec.spawn);
      let existedAfterThrow = false;
      // The shape of `cli.ts`'s session: the backend is closed in a `finally`.
      const session = async () => {
        try {
          await backend.deploy(dir);
        } finally {
          existedAfterThrow = (await stat(rec.copyPath()).catch(() => undefined)) !== undefined;
          await backend.close();
        }
      };
      await expect(session()).rejects.toBeInstanceOf(AlcCompileError);
      expect(existedAfterThrow).toBe(true);
      await expect(stat(rec.copyPath())).rejects.toThrow();
    } finally {
      await rmStaged(dir);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a throw inside staging after the copy exists leaves no -staged directory", async () => {
    const dir = scratch("lethal-r552-stage-throw-");
    try {
      await writeDeployInputs(dir);
      await Bun.write(join(dir, "app.json"), "{ not json");
      const staging = await seededCache(dir);
      await expect(backendWith(dir, staging).deploy(dir)).rejects.toThrow();
      await expect(stat(`${dir}-staged`)).rejects.toThrow();
    } finally {
      await rmStaged(dir);
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// R1131 (PR-196): the bcdev backend compares every test-running answer's start WorkDate with the batch's baseline.
describe("BcDevMcpBackend — start WorkDate per call (R1131)", () => {
  const ref: TestMethodRef = { codeunitId: 79100, codeunitName: "Ours", method: "Alpha" };
  const OURS = `codeunit 79100 "Ours"
{
    procedure Alpha()
    begin
    end;
}
`;
  /** The control app's answers, scripted: each call takes the next date from `dates`. */
  class DatedTransport extends RunMutantTransport {
    static dates: string[] = [];
    private static next(): string {
      const d = DatedTransport.dates.shift();
      if (d === undefined) throw new Error("DatedTransport: no date scripted for this call");
      return d;
    }
    override async run(req: Parameters<RunMutantTransport["run"]>[0]) {
      return {
        ref: req.ref,
        outcome: "pass" as const,
        durationMs: 5,
        workDate: DatedTransport.next(),
      };
    }
    override async runMany(req: Parameters<RunMutantTransport["runMany"]>[0]) {
      const workDate = DatedTransport.next();
      const verdicts = req.methods.map((m) => ({
        ref: m.ref,
        outcome: "pass" as const,
        durationMs: 5,
        workDate,
      }));
      const r: RunMutantManyResult = {
        kind: "verdicts",
        endedBy: "complete",
        ranCount: verdicts.length,
        verdicts,
        durationMs: 5,
      };
      return r;
    }
  }
  const factory = (targetAppId: string, artifactId: string, controlState: ControlState) =>
    new DatedTransport(
      { baseUrl: "http://bc:7048/BC", company: "CRONUS", username: "u", password: "p" },
      targetAppId,
      artifactId,
      (async (_url: unknown) => new Response("{}")) as typeof fetch,
      { controlState },
    );
  async function backendIn(coverageMode: "none" | "procedure" | "fenced") {
    const outputDir = scratch("lethal-r1131-");
    await writeDeployInputs(outputDir);
    await Bun.write(join(outputDir, "Ours.Codeunit.al"), OURS);
    const notes: string[] = [];
    const backend = new BcDevMcpBackend(
      {
        mcpCommand: ["unused"],
        project: "/al",
        server: "http://bc",
        serverInstance: "BC",
        coverageMode,
        ...(await controlStaging(outputDir)),
      },
      () => {
        throw new Error("bc-dev-mcp must not be contacted here");
      },
      makeDeployment(outputDir, { Codeunits: [{ Id: 79100, Name: "Ours" }] }),
      factory,
    );
    backend.setNotify((code) => notes.push(code));
    await backend.deploy(outputDir);
    backend.setLease(FAKE_LEASE);
    return {
      backend,
      notes,
      cleanup: async () => {
        await rmStaged(outputDir);
        await rm(outputDir, { recursive: true, force: true });
      },
    };
  }
  /** One batch's baseline on `date`, then the bracket closed. */
  async function baselineOn(b: BcDevMcpBackend, date: string) {
    DatedTransport.dates = [date];
    await b.baselinePhase(true);
    await b.activate(null);
    await b.run(ref, { coverage: "none", timeoutMs: 1000 });
    await b.baselinePhase(false);
  }
  const many = { methods: [{ ref, budgetMs: 1000 }], requestCeilingMs: 5000, stopGraceMs: 500 };

  test("the fresh date read at deploy decides reuse once: equal reuses and gives the batch its date; it survives baselinePhase and is cleared by the decision", async () => {
    const { backend, cleanup } = await backendIn("none");
    try {
      // deploy() read the fresh date "2026-11-19" from the harness verifier.
      await backend.baselinePhase(true); // runs between deploy and the decision: must not clear it
      expect(backend.refuseReusedBaselineDate("2026-11-19")).toBeUndefined();
      backend.noteReusedBaseline([]);
      await backend.baselinePhase(false);
      expect(backend.batchWorkDate()).toBe("2026-11-19");
      // Read AND cleared: a second decision with no new deploy has no fresh date.
      expect(backend.refuseReusedBaselineDate("2026-11-19")).toContain("no fresh start WorkDate");
      // The reused batch's date is the compared one: a mutant answer on another date is refused.
      DatedTransport.dates = ["2026-11-20"];
      await backend.activate("M0007");
      const r = await backend.runMany(many);
      expect(r.kind === "call" && r.cause).toBe("workdate-changed");
    } finally {
      await cleanup();
    }
  });

  test("a moved date and a dateless snapshot are refused at the decision", async () => {
    const { backend, cleanup } = await backendIn("none");
    try {
      expect(backend.refuseReusedBaselineDate("2026-11-18")).toContain("2026-11-18");
    } finally {
      await cleanup();
    }
    const again = await backendIn("none");
    try {
      expect(again.backend.refuseReusedBaselineDate(undefined)).toContain(
        "records no start WorkDate",
      );
    } finally {
      await again.cleanup();
    }
  });

  test("an equal date scores normally, and the baseline date is the batch's", async () => {
    const { backend, cleanup } = await backendIn("none");
    try {
      await baselineOn(backend, "2026-11-19");
      expect(backend.batchWorkDate()).toBe("2026-11-19");
      DatedTransport.dates = ["2026-11-19"];
      await backend.activate("M0007");
      const r = await backend.runMany(many);
      expect(r.kind).toBe("verdicts");
      if (r.kind === "verdicts") expect(r.verdicts[0]?.outcome).toBe("pass");
    } finally {
      await cleanup();
    }
  });

  test("a grouped call on another date is a per-mutant call-level workdate-changed, never a verdict", async () => {
    const { backend, cleanup } = await backendIn("none");
    try {
      await baselineOn(backend, "2026-11-19");
      DatedTransport.dates = ["2026-11-20"];
      await backend.activate("M0007");
      const r = await backend.runMany(many);
      expect(r.kind).toBe("call");
      if (r.kind !== "call") return;
      expect(r.cause).toBe("workdate-changed");
      expect(r.methodIndex).toBe(1);
      expect(r.verdict.outcome).toBe("error");
      expect(r.verdict.workDateRefusal).toBe("workdate-changed");
      expect(r.verdict.failureMessage).toContain("2026-11-20");
      expect(r.verdict.failureMessage).toContain("2026-11-19");
    } finally {
      await cleanup();
    }
  });

  test("the rest of the batch is refused too, even on the baseline's date again (ruling A)", async () => {
    const { backend, cleanup } = await backendIn("none");
    try {
      await baselineOn(backend, "2026-11-19");
      DatedTransport.dates = ["2026-11-20", "2026-11-19"];
      await backend.activate("M0007");
      await backend.runMany(many);
      await backend.activate("M0008");
      const again = await backend.run(ref, { coverage: "none", timeoutMs: 1000 });
      expect(again.outcome).toBe("error");
      expect(again.workDateRefusal).toBe("workdate-changed");
      expect(again.failureMessage).toContain("earlier answer in this batch");
    } finally {
      await cleanup();
    }
  });

  test("an unmutated confirmation on another date is a refusal, not a pass", async () => {
    const { backend, cleanup } = await backendIn("none");
    try {
      await baselineOn(backend, "2026-11-19");
      DatedTransport.dates = ["2026-11-20"];
      await backend.activate(null);
      const v = await backend.run(ref, { coverage: "none", timeoutMs: 1000 });
      expect(v.outcome).toBe("error");
      expect(v.workDateRefusal).toBe("workdate-changed");
    } finally {
      await cleanup();
    }
  });

  test("two baseline calls on different dates refuse the batch", async () => {
    const { backend, cleanup } = await backendIn("none");
    try {
      DatedTransport.dates = ["2026-11-19", "2026-11-20"];
      await backend.baselinePhase(true);
      await backend.activate(null);
      await backend.run(ref, { coverage: "none", timeoutMs: 1000 });
      await expect(backend.run(ref, { coverage: "none", timeoutMs: 1000 })).rejects.toBeInstanceOf(
        BaselineWorkDateUnstableError,
      );
    } finally {
      await cleanup();
    }
  });

  test("a new batch's baseline starts clean: the earlier batch's move does not carry over", async () => {
    const { backend, cleanup } = await backendIn("none");
    try {
      await baselineOn(backend, "2026-11-19");
      DatedTransport.dates = ["2026-11-20"];
      await backend.activate("M0007");
      await backend.runMany(many);
      await baselineOn(backend, "2026-11-20");
      DatedTransport.dates = ["2026-11-20"];
      await backend.activate("M0009");
      const r = await backend.runMany(many);
      expect(r.kind).toBe("verdicts");
    } finally {
      await cleanup();
    }
  });

  test("hub mode (coverageMode procedure) compares nothing, reports no date, and says so once", async () => {
    const { backend, notes, cleanup } = await backendIn("procedure");
    try {
      await baselineOn(backend, "2026-11-19");
      await baselineOn(backend, "2026-11-19");
      expect(backend.batchWorkDate()).toBeUndefined();
      DatedTransport.dates = ["2026-11-25"];
      await backend.activate("M0007");
      const r = await backend.runMany(many);
      expect(r.kind).toBe("verdicts");
      expect(notes.filter((c) => c === "workdate-not-compared")).toHaveLength(1);
    } finally {
      await cleanup();
    }
  });

  test("PR-203: each R1131 warning a mode emits is in that mode's gate leg set (bcdev-wrapped hub and fenced)", async () => {
    // A new warning code in a gated mode must reach GATE_WARNINGS through a pre-commitment (R736): PR-196's did not.
    for (const [mode, leg] of [
      ["procedure", "bcdev-wrapped/hub"],
      ["fenced", "bcdev-wrapped/fenced"],
    ] as const) {
      const { backend, notes, cleanup } = await backendIn(mode);
      try {
        await baselineOn(backend, "2026-11-19");
        const r1131 = [...new Set(notes.filter((c) => c.startsWith("workdate-")))];
        const pinned = GATE_WARNINGS[leg] ?? [];
        expect(
          r1131.filter((c) => !pinned.includes(c)),
          leg,
        ).toEqual([]);
        expect(
          pinned.filter((c) => c.startsWith("workdate-") && !r1131.includes(c)),
          leg,
        ).toEqual([]);
      } finally {
        await cleanup();
      }
    }
  });
});
