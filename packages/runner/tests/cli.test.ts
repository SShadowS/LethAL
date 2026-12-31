import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDENTITY_SCHEME } from "@lethal/schemata";
import type { SelectorConfig } from "@lethal/schemata";
import type { ActivationConfig } from "../src/activation";
import { AlRunnerV3ServeFallbackWarmupError } from "../src/al-runner-v3-backend";
import type { CompiledArtifact } from "../src/artifact";
import type {
  BackendCapabilities,
  BackendStatus,
  ExecutionBackend,
  TestMethodRef,
  TestVerdict,
} from "../src/backend";
import { hashTargetSource, readTargetSource } from "../src/baseline-snapshot";
import { BcDevMcpBackend } from "../src/bcdev-backend";
import type { BcDevConfigSection, LethalConfigFile, RunCliConfig } from "../src/cli";
import { runFromCli } from "../src/cli";
import { NOTHING_SCORED_EXIT_CODE, QUARANTINED_EXIT_CODE, exitCodeForReport } from "../src/cli";
import { clearQuarantineFromCli } from "../src/cli";
import {
  dryRunFromCli,
  dryRunLargeScopeNote,
  loadDryRunConfig,
  printDryRun,
  restoreNotice,
} from "../src/cli";
import {
  DRY_RUN_REFUSED,
  FLAG_OWNERS,
  RUN_FLAGS,
  SKIP_KNOWN_SURVIVORS_REMOVED,
  VALID_SUBCOMMANDS,
  VERIFY_FLAGS,
  VERIFY_NOT_ALL_KILLED_EXIT_CODE,
  VERIFY_REFUSED_EXIT_CODE,
  verifyFlagRefusal,
  verifyFromCli,
} from "../src/cli";
import {
  clearQuarantine,
  forceResetLeaseFromCli,
  helpText,
  leaseSessionFor,
  odataBaseUrl,
  odataCfgFor,
  parseCliConfig,
  performForceResetLease,
  permissionCanaryFor,
  prepareBcdevReadOnly,
  readOnlyEnvConfig,
  resolveForceResetLeaseConfig,
  resolveSelectorIds,
  resourceIdentityFor,
  validateBcDevConfig,
  validateSelectorIdsConfig,
  validateSelectorIdsForProject,
} from "../src/cli";
import { EnvToolClient } from "../src/env-tool";
import type { EnvToolConfigSection } from "../src/env-tool";
import type { RunEvent } from "../src/events";
import {
  CONTROL_APP_ID,
  MIN_CONTROL_VERSION,
  UnfilteredExtensionsQueryError,
} from "../src/harness";
import { InstalledBundleError, bundleOfParts, openInstalledBundle } from "../src/installed-bundle";
import { readOwnStoreHangs } from "../src/known-hangs";
import { LeaseClient, LeaseUnavailableError } from "../src/lease";
import { defaultQuarantineDir, generateMutationSet } from "../src/orchestrator";
import { QuarantineStore } from "../src/quarantine-store";
import type { SessionReport } from "../src/report";
import { quarantineResourceKey } from "../src/resource-key";
import { ResultsStore } from "../src/store";
import { TestProjectNestedError } from "../src/verify";
import {
  VERIFY_EXIT,
  VerifyError,
  type VerifyOutput,
  refusalOutput,
  type runVerify,
} from "../src/verify";
import { tinyBundle } from "./helpers/bundle";
import { stalledResponse } from "./helpers/lease-wire";
import { fakeMicrosoftMode } from "./helpers/microsoft-mode";
import { removeRunScratchAfterAll, scratchDirs } from "./helpers/scratch";
import { testDbPath } from "./helpers/test-db";

const scratch = scratchDirs();
removeRunScratchAfterAll();

/**
 * R89. `--resume` is a BOOLEAN flag, so `parseArgs` puts the next word in `positionals`, where
 * nothing read it. MEASURED before the fix: `lethal run --resume 3` — an operator asking for run 3
 * — parsed to `resume: "last"` and would have carried verdicts from whichever run happened to be
 * most recent. `--resume last` and `--resume total-garbage` behaved identically.
 *
 * That is the worst shape this flag has. `--resume` exists to reuse hours of prior work; reusing
 * the WRONG hours appears in no count, and the report would truthfully say it resumed — just from a
 * run the operator never named.
 *
 * These pin the refusal by VALUE (which argument was rejected, and whether the message names
 * `--resume-run`), not merely that something threw — a guard that rejected everything, including
 * the legitimate `campaign` verbs, would pass a presence-only assertion.
 */
describe("R912: --time-budget <seconds>", () => {
  const base = ["--project", "P", "--tests", "T", "--backend", "bcdev"];
  const parse = (...extra: string[]) => parseCliConfig(["run", ...extra, ...base]);

  test("a positive integer reaches the config as timeBudgetSeconds", () => {
    expect(parse("--time-budget", "900")).toMatchObject({ timeBudgetSeconds: 900 });
    expect("timeBudgetSeconds" in parse()).toBe(false);
  });

  for (const bad of ["0", "-5", "1.5", "abc", ""]) {
    test(`"${bad}" is refused by name`, () => {
      expect(() => parse(`--time-budget=${bad}`)).toThrow(
        /--time-budget must be a positive integer/,
      );
    });
  }

  // R917: a real command previews with --dry-run added, so a dry run reads the real run's
  // --time-budget, --tests and --allow-large-run (and says what the run does with each).
  test("R917: a dry run reads it, and --tests and --allow-large-run, into its config", () => {
    expect(parse("--dry-run", "--time-budget", "60", "--allow-large-run")).toMatchObject({
      mode: "dry-run",
      timeBudgetSeconds: 60,
      testDir: "T",
      allowLargeRun: true,
    });
    const bare = parseCliConfig(["run", "--project", "P", "--dry-run"]);
    expect(bare).not.toHaveProperty("timeBudgetSeconds");
    expect(bare).not.toHaveProperty("testDir");
    expect(bare).not.toHaveProperty("allowLargeRun");
    expect(() => parse("--dry-run", "--time-budget", "0")).toThrow(/must be a positive integer/);
  });
  test("R917: a dry run checks --tests as the real run does, and says back each of the three flags", async () => {
    const root = join(tmpdir(), `lethal-r917-${process.pid}`);
    const app = join(root, "app");
    const tests = join(root, "tests");
    await mkdir(join(app, "src"), { recursive: true });
    await mkdir(tests, { recursive: true });
    // Over the 1000-site pre-flight limit, so the large-scope note shows. PR-406: 260 statements give 1,042 sites
    // (4 each, plus the exit), just over the limit. 700 gave 2,802 and about 2 s per dry run, which put this test at
    // the 5 s timeout under load. Too few statements fail the "will refuse this scope" assertion below, never pass.
    const body = Array.from({ length: 260 }, () => "        if X > 1 then X := 2;").join("\n");
    await writeFile(
      join(app, "src", "Big.Codeunit.al"),
      `codeunit 79000 "Big"\n{\n    procedure F(X: Integer): Integer\n    begin\n${body}\n        exit(X);\n    end;\n}\n`,
    );
    await writeFile(join(tests, "app.json"), "{}");
    const base = {
      mode: "dry-run" as const,
      projectDir: app,
      dbPath: join(root, "lethal.sqlite"),
      configPath: join(root, "lethal.config.json"),
    };
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      lines.push(a.map(String).join(" "));
    });
    try {
      // The real run's own first check (R-445): a test project inside the target is refused.
      await expect(dryRunFromCli({ ...base, testDir: join(app, "src") })).rejects.toThrow(
        TestProjectNestedError,
      );
      await expect(dryRunFromCli({ ...base, testDir: join(root, "none") })).rejects.toThrow(
        /no such folder/,
      );
      expect(await dryRunFromCli({ ...base, testDir: tests, timeBudgetSeconds: 60 })).toBe(0);
      expect(lines.some((l) => l.startsWith(`tests: ${tests}`))).toBe(true);
      expect(lines.some((l) => l.startsWith("time budget: 60 s"))).toBe(true);
      expect(lines.some((l) => l.includes("'lethal run' will refuse this scope"))).toBe(true);
      lines.length = 0;
      expect(await dryRunFromCli({ ...base, allowLargeRun: true })).toBe(0);
      expect(lines.some((l) => l.includes("will run this scope anyway"))).toBe(true);
      expect(lines.some((l) => l.includes("will refuse this scope"))).toBe(false);
    } finally {
      log.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });
  test("R917 (review r1): an empty --tests is refused in a dry run, as in a real run", () => {
    expect(() => parseCliConfig(["run", "--project", "P", "--dry-run", "--tests", ""])).toThrow(
      /--tests needs a folder/,
    );
  });
  test("R1502: an empty --db, --out or --progress-out is refused by name, on every command", () => {
    const run = ["run", "--project", "P", "--tests", "T", "--backend", "bcdev"];
    const cases: [string, string[]][] = [
      ["db", run],
      ["out", run],
      ["progress-out", run],
      ["db", ["run", "--project", "P", "--dry-run"]],
      ["out", ["run", "--project", "P", "--dry-run"]],
      ["db", ["clear-ceiling", "--project", "P", "--server", "http://h", "--instance", "BC"]],
      ["out", ["init", "--project", "P"]],
    ];
    for (const [flag, argv] of cases) {
      expect(() => parseCliConfig(argv)).not.toThrow();
      expect(() => parseCliConfig([...argv, `--${flag}`, ""])).toThrow(
        `--${flag} was given as an empty string`,
      );
    }
  });
  test("R917: the large-scope note says what --allow-large-run does, and following it works", () => {
    expect(dryRunLargeScopeNote(1200, false)).toContain("'lethal run' will refuse this scope");
    expect(dryRunLargeScopeNote(1200, false)).toContain("pass --allow-large-run");
    expect(dryRunLargeScopeNote(1200, true)).toContain("will run this scope anyway");
    expect(dryRunLargeScopeNote(1200, true)).not.toContain("refuse");
  });
  test("PR-84: a note for a run that already has --only says the limit counts sites", () => {
    const narrowed = dryRunLargeScopeNote(1200, false, true);
    expect(narrowed).toContain("counts mutation SITES, not files");
    expect(narrowed).toContain("--operator / --exclude-operator");
    expect(narrowed).toContain("--allow-large-run");
    expect(dryRunLargeScopeNote(1200, false)).not.toContain("counts mutation SITES");
  });
});

describe("parseCliConfig: a shared flag the subcommand does not own is REFUSED", () => {
  const base = ["--project", "P", "--tests", "T", "--backend", "bcdev"];

  // `parseArgs` runs strict over ONE option table for every subcommand, so `campaign`'s flags parse
  // fine on `run` and then do nothing. R151 refused `--json` for exactly that reason and applied it
  // to that one flag; six others were still silently accepted, measured 2026-08-27.
  //
  // Pinned as a TABLE rather than one case each. This fixed list does NOT catch a flag added to the
  // shared option set without an owner: it only names the flags it names. "flags are read or
  // refused, never ignored" (C02-07, below) is the test that does, against the parsed config.
  const UNOWNED_ON_RUN: ReadonlyArray<readonly [string, readonly string[]]> = [
    ["json", ["--json"]],
    ["report", ["--report", "x.json"]],
    ["manifest", ["--manifest", "x.json"]],
    ["stage", ["--stage", "demo"]],
    ["expect-mutants", ["--expect-mutants", "5"]],
    ["top", ["--top", "3"]],
    ["force", ["--force"]],
  ];

  for (const [flag, argv] of UNOWNED_ON_RUN) {
    test(`--${flag} on \`run\` throws, and names the subcommand that owns it`, () => {
      expect(() => parseCliConfig(["run", ...argv, ...base])).toThrow(
        new RegExp(`--${flag} is only accepted by`),
      );
    });
  }

  test("--report names --out, because that is the mistake it is actually made for", () => {
    // The failure this closes: `lethal run --report r.json` completed normally and wrote NOTHING.
    // A run that wrote no report and a run that wrote one elsewhere looked identical.
    expect(() => parseCliConfig(["run", "--report", "r.json", ...base])).toThrow(/--out/);
  });

  test("the owning subcommand still accepts its own flag", () => {
    // The refusal must not be so broad that it breaks the flag's real home. `campaign` gets past
    // argv parsing here; whether the manifest exists is a later concern.
    expect(() =>
      parseCliConfig([
        "campaign",
        "compare",
        "--manifest",
        "m.json",
        "--stage",
        "s",
        "--report",
        "r.json",
      ]),
    ).not.toThrow(/is only accepted by/);
  });

  test("a boolean flag is refused only when actually PASSED, never on its default", () => {
    // `force`/`json` default to `false` in the shared table, so "absent" and "false" are one value.
    // Refusing on falsiness would reject every ordinary run — this is the red-check for that.
    expect(() => parseCliConfig(["run", ...base])).not.toThrow();
  });
});

describe("parseCliConfig — R89, a stray positional is refused, never ignored", () => {
  const base = ["--project", "P", "--tests", "T", "--backend", "bcdev"];

  test("`--resume 3` is refused, and the message says a run WAS being named", () => {
    // The dangerous one: silently became `--resume last` and resumed a run nobody asked for.
    expect(() => parseCliConfig(["run", "--resume", "3", ...base])).toThrow(/"3"/);
    // Asserted on text UNIQUE to the numeric branch. Both branches mention `--resume-run <id>`, so
    // a `/--resume-run/` match could not tell them apart — a red-check found exactly that: removing
    // the numeric branch left this test green. The sentence below exists only when the stray
    // argument looked like a run id, which is when the operator most needs to be told.
    expect(() => parseCliConfig(["run", "--resume", "3", ...base])).toThrow(
      /would have silently used that one instead/,
    );
  });

  test("a NON-numeric stray does NOT claim the operator was naming a run", () => {
    // The other side of the same branch: the numeric hint must not fire for `--resume last`, or it
    // would tell the operator to use `--resume-run last`, which is not a thing.
    expect(() => parseCliConfig(["run", "--resume", "last", ...base])).not.toThrow(
      /would have silently used that one instead/,
    );
  });

  test("`--resume last` is refused — the word was never read", () => {
    expect(() => parseCliConfig(["run", "--resume", "last", ...base])).toThrow(/"last"/);
  });

  test("a stray positional with no --resume at all is still refused", () => {
    expect(() => parseCliConfig(["run", "wat", ...base])).toThrow(/unexpected argument/);
  });

  test("bare `--resume` still means the most recent run", () => {
    const parsed = parseCliConfig(["run", "--resume", ...base]) as { resume?: unknown };
    expect(parsed.resume).toBe("last");
  });

  test("`--resume-run 3` still names a run — the guard must not eat the supported spelling", () => {
    const parsed = parseCliConfig(["run", "--resume-run", "3", ...base]) as { resume?: unknown };
    expect(parsed.resume).toBe(3);
  });

  test("`campaign` keeps its own positional verb", () => {
    // The allowlist half. A guard applied to every subcommand broke all eight campaign tests, which
    // is how the scope was found — recorded here so nobody re-widens it.
    expect(() => parseCliConfig(["campaign", "anchors", "--project", "P"])).not.toThrow(
      /unexpected argument/,
    );
  });
});

describe("parseCliConfig", () => {
  test("missing --project throws a clear error", () => {
    expect(() => parseCliConfig(["run", "--tests", "t", "--backend", "bcdev"])).toThrow(
      "missing required --project",
    );
  });

  test("--dry-run only requires --project (no --tests/--backend)", () => {
    const parsed = parseCliConfig(["run", "--project", "proj", "--dry-run"]);
    // R90: `dbPath`/`configPath` default exactly as they do for a real run, so a dry run can
    // report the tier's MEASURED publish bracket. Both are read best-effort and never created —
    // a dry run in a project with neither file still works, it just has no bracket to report.
    expect(parsed).toEqual({
      mode: "dry-run",
      projectDir: "proj",
      dbPath: join("proj", "lethal.sqlite"),
      configPath: join("proj", "lethal.config.json"),
    });
  });

  test("missing --tests (non-dry-run) throws a clear error", () => {
    expect(() => parseCliConfig(["run", "--project", "proj", "--backend", "bcdev"])).toThrow(
      "missing required --tests",
    );
  });

  test("missing --backend (non-dry-run) throws a clear error", () => {
    expect(() => parseCliConfig(["run", "--project", "proj", "--tests", "t"])).toThrow(
      "missing required --backend",
    );
  });

  test("unknown --backend value throws a clear error", () => {
    expect(() =>
      parseCliConfig(["run", "--project", "proj", "--tests", "t", "--backend", "nope"]),
    ).toThrow('unknown --backend "nope"');
  });

  // R654: was the retired .NET al-runner; bcdev is the vehicle now.
  test("valid bcdev args fill in defaults for db/config", () => {
    const parsed = parseCliConfig([
      "run",
      "--project",
      "proj",
      "--tests",
      "t",
      "--backend",
      "bcdev",
    ]);
    expect(parsed).toEqual({
      mode: "run",
      projectDir: "proj",
      testDir: "t",
      backendKind: "bcdev",
      dbPath: join("proj", "lethal.sqlite"),
      configPath: join("proj", "lethal.config.json"),
      skipKnownSurvivors: false,
      workers: 1,
      keepEnv: false,
      allowExpiringEnv: false,
    });
  });

  test("R1565: --skip-known-survivors is refused with what to use instead, on every subcommand and with a value", () => {
    const run = ["run", "--project", "proj", "--tests", "t", "--backend", "bcdev"];
    for (const argv of [
      [...run, "--skip-known-survivors"],
      [...run, "--skip-known-survivors=true"],
      ["run", "--project", "proj", "--dry-run", "--skip-known-survivors"],
      ["doctor", "--skip-known-survivors"],
    ]) {
      expect(() => parseCliConfig(argv)).toThrow(SKIP_KNOWN_SURVIVORS_REMOVED);
    }
    for (const named of ["--changed-since <ref>", "only the changed lines", "--changed-tests"]) {
      expect(SKIP_KNOWN_SURVIVORS_REMOVED).toContain(named);
    }
    expect(helpText("0.0.0")).not.toContain("skip-known-survivors");
  });

  test("explicit --db/--out/--config are honored", () => {
    const parsed = parseCliConfig([
      "run",
      "--project",
      "proj",
      "--tests",
      "t",
      "--backend",
      "bcdev",
      "--db",
      "custom.sqlite",
      "--out",
      "report.json",
      "--config",
      "custom.config.json",
    ]);
    expect(parsed).toEqual({
      mode: "run",
      projectDir: "proj",
      testDir: "t",
      backendKind: "bcdev",
      dbPath: "custom.sqlite",
      configPath: "custom.config.json",
      skipKnownSurvivors: false,
      outPath: "report.json",
      workers: 1,
      keepEnv: false,
      allowExpiringEnv: false,
    });
  });

  test("run subcommand is accepted (C1)", () => {
    const parsed = parseCliConfig(["run", "--project", "proj", "--dry-run"]);
    expect(parsed.mode).toBe("dry-run");
  });

  test("unknown subcommand is rejected with a clear error (C1)", () => {
    expect(() => parseCliConfig(["frobnicate", "--project", "proj", "--dry-run"])).toThrow(
      /unknown subcommand: got "frobnicate", expected one of: run/,
    );
  });

  test("missing subcommand is rejected with a clear error (C1)", () => {
    expect(() => parseCliConfig(["--project", "proj", "--dry-run"])).toThrow(
      /unknown subcommand: got none, expected one of: run/,
    );
  });
});

/** RUST-03 S2.2: the hidden `lethal native-check`, which release CI runs on every compiled binary. */
describe("native-check", () => {
  const REPO = join(import.meta.dir, "..", "..", "..");
  const CLI = join(REPO, "packages", "runner", "src", "cli.ts");

  /**
   * The two tests below spawn a real `bun` subprocess, which passes alone in well under a second
   * but can push past Bun's 5 s default test timeout when something else is loading the machine (a
   * full `bun test` run, or a live itest at the same time). See HOOK_TIMEOUT_MS in
   * campaign-subcommands.test.ts (R335) for the measured shape of this failure.
   */
  const SPAWN_TEST_TIMEOUT_MS = 60_000;

  test("parses to its own mode", () => {
    expect(parseCliConfig(["native-check"])).toEqual({ mode: "native-check" });
  });

  test("takes no flags and no positionals, so it can never fall through to a run", () => {
    expect(() => parseCliConfig(["native-check", "--project", "x"])).toThrow(/--project/);
    expect(() => parseCliConfig(["native-check", "extra"])).toThrow(/unexpected argument/);
  });

  test("is not advertised", () => {
    expect(helpText("0.0.0")).not.toContain("native-check");
    let message = "";
    try {
      parseCliConfig(["frobnicate"]);
    } catch (e) {
      message = e instanceof Error ? e.message : String(e);
    }
    expect(message).toContain("expected one of: run");
    expect(message).not.toContain("native-check");
  });

  test(
    "source mode parses the snippet through the addon",
    () => {
      const r = Bun.spawnSync(["bun", CLI, "native-check"], { cwd: REPO });
      expect(r.exitCode).toBe(0);
      expect(r.stdout.toString().trim()).toMatch(
        /^native \S+ clang version 23\.1\.2.* nodes [1-9]\d*$/,
      );
    },
    SPAWN_TEST_TIMEOUT_MS,
  );

  test(
    "a missing embedded addon fails with NativeParserMissingError, never a parse",
    () => {
      // The compiled binary requires the key its build defined; defining one with no .node on disk
      // is exactly a release binary that shipped without its addon.
      const r = Bun.spawnSync(
        ["bun", "--define", '__LETHAL_NATIVE_KEY__="linux-riscv64"', CLI, "native-check"],
        { cwd: REPO },
      );
      expect(r.exitCode).not.toBe(0);
      expect(r.stdout.toString()).toBe("");
      const err = r.stderr.toString();
      expect(err).toContain("NativeParserMissingError");
      expect(err).toContain("linux-riscv64");
      expect(err).toContain("bun scripts/build-native-parser.ts");
    },
    SPAWN_TEST_TIMEOUT_MS,
  );
});

/**
 * `lethal campaign freeze | anchors | compare` — argument marshaling only. The gates themselves,
 * and the git wiring they rest on, are exercised against a REAL repository in
 * `campaign-subcommands.test.ts`.
 */
describe("parseCliConfig — lethal campaign (subsystem D)", () => {
  const BASE = [
    "--manifest",
    "docs/campaign/x/campaign.json",
    "--stage",
    "rung1",
    "--report",
    "r.json",
  ];

  test("freeze parses into a campaign config carrying every field", () => {
    expect(parseCliConfig(["campaign", "freeze", ...BASE, "--expect-mutants", "148"])).toEqual({
      mode: "campaign",
      action: "freeze",
      manifestPath: "docs/campaign/x/campaign.json",
      stage: "rung1",
      reportPath: "r.json",
      expectedMutantCount: 148,
    });
  });

  test("anchors and compare parse without an expected count", () => {
    expect(parseCliConfig(["campaign", "anchors", ...BASE])).toEqual({
      mode: "campaign",
      action: "anchors",
      manifestPath: "docs/campaign/x/campaign.json",
      stage: "rung1",
      reportPath: "r.json",
    });
    expect(parseCliConfig(["campaign", "compare", ...BASE])).toEqual({
      mode: "campaign",
      action: "compare",
      manifestPath: "docs/campaign/x/campaign.json",
      stage: "rung1",
      reportPath: "r.json",
    });
  });

  test("anchors carries --project through for the notInstrumented reconciliation", () => {
    const parsed = parseCliConfig(["campaign", "anchors", ...BASE, "--project", "proj"]);
    expect(parsed).toMatchObject({ mode: "campaign", action: "anchors", projectDir: "proj" });
  });

  test("an unknown or missing verb is rejected, naming the three", () => {
    expect(() => parseCliConfig(["campaign", "frobnicate", ...BASE])).toThrow(
      /expected one of: freeze, anchors, compare/,
    );
    expect(() => parseCliConfig(["campaign", ...BASE])).toThrow(/no verb/);
  });

  test("each required flag is refused by name when absent", () => {
    expect(() =>
      parseCliConfig(["campaign", "anchors", "--stage", "rung1", "--report", "r.json"]),
    ).toThrow(/--manifest/);
    expect(() =>
      parseCliConfig(["campaign", "anchors", "--manifest", "m.json", "--report", "r.json"]),
    ).toThrow(/--stage/);
    expect(() =>
      parseCliConfig(["campaign", "anchors", "--manifest", "m.json", "--stage", "rung1"]),
    ).toThrow(/--report/);
  });

  test("an empty flag value is refused, not treated as absent", () => {
    // `--manifest "$M"` with an unset shell variable must not reach `readCampaignManifest("")`.
    expect(() =>
      parseCliConfig([
        "campaign",
        "anchors",
        "--manifest",
        "",
        "--stage",
        "r",
        "--report",
        "r.json",
      ]),
    ).toThrow(/--manifest/);
    expect(() =>
      parseCliConfig([
        "campaign",
        "anchors",
        "--manifest",
        "m",
        "--stage",
        "",
        "--report",
        "r.json",
      ]),
    ).toThrow(/--stage/);
    expect(() =>
      parseCliConfig(["campaign", "anchors", "--manifest", "m", "--stage", "r", "--report", ""]),
    ).toThrow(/--report/);
  });

  test("freeze REQUIRES --expect-mutants, as a positive integer", () => {
    expect(() => parseCliConfig(["campaign", "freeze", ...BASE])).toThrow(/--expect-mutants/);
    for (const bad of ["0", "-1", "2.5", "many", ""]) {
      expect(() =>
        parseCliConfig(["campaign", "freeze", ...BASE, "--expect-mutants", bad]),
      ).toThrow(/--expect-mutants/);
    }
  });

  test("a flag that does not apply to the verb is REFUSED, never silently ignored", () => {
    // The count anchors/compare gate against is the pre-committed one in the committed anchor
    // config or baseline. Accepting --expect-mutants here would look like it constrained that.
    expect(() =>
      parseCliConfig(["campaign", "anchors", ...BASE, "--expect-mutants", "148"]),
    ).toThrow(/--expect-mutants applies to/);
    expect(() =>
      parseCliConfig(["campaign", "compare", ...BASE, "--expect-mutants", "148"]),
    ).toThrow(/--expect-mutants applies to/);
    expect(() =>
      parseCliConfig(["campaign", "freeze", ...BASE, "--expect-mutants", "148", "--project", "p"]),
    ).toThrow(/--project applies to/);
    expect(() => parseCliConfig(["campaign", "compare", ...BASE, "--project", "p"])).toThrow(
      /--project applies to/,
    );
  });

  test("R355: --json is read by compare and refused by freeze and anchors", () => {
    expect(parseCliConfig(["campaign", "compare", ...BASE, "--json"])).toMatchObject({
      action: "compare",
      json: true,
    });
    expect(() =>
      parseCliConfig(["campaign", "freeze", ...BASE, "--expect-mutants", "1", "--json"]),
    ).toThrow(/--json applies to `lethal campaign compare`/);
    expect(() => parseCliConfig(["campaign", "anchors", ...BASE, "--json"])).toThrow(
      /--json applies to `lethal campaign compare`/,
    );
  });
});

describe("validateBcDevConfig", () => {
  const full = {
    mcpCommand: ["bun", "x", "bc-dev-mcp"],
    server: "http://bc",
    serverInstance: "BC",
    company: "CRONUS",
    username: "u",
    password: "p",
    packageCachePath: "C:/.alpackages",
    controlSymbolPath: "C:/lethal-control.app",
  };

  test("passes through a complete section", () => {
    expect(validateBcDevConfig(full)).toEqual(full);
  });

  test("missing section entirely throws", () => {
    expect(() => validateBcDevConfig(undefined)).toThrow('missing the "bcdev" section');
  });

  test("reports every missing field by name", () => {
    const { username, password, ...partial } = full;
    expect(() => validateBcDevConfig(partial)).toThrow(/username, password/);
  });

  test("empty mcpCommand array counts as missing", () => {
    expect(() => validateBcDevConfig({ ...full, mcpCommand: [] })).toThrow(/mcpCommand/);
  });

  test("PR-42: stopHungSessions true or false passes; any other value is refused by name", () => {
    for (const stopHungSessions of [true, false]) {
      expect(validateBcDevConfig({ ...full, stopHungSessions })).toEqual({
        ...full,
        stopHungSessions,
      });
    }
    for (const bad of ["true", 1, null]) {
      expect(() =>
        validateBcDevConfig({ ...full, stopHungSessions: bad as unknown as boolean }),
      ).toThrow(`"stopHungSessions" ${JSON.stringify(bad)} is not true or false`);
    }
  });

  test("R681: every accepted coverageMode passes", () => {
    for (const coverageMode of ["procedure", "none", "fenced"] as const) {
      expect(validateBcDevConfig({ ...full, coverageMode })).toEqual({ ...full, coverageMode });
    }
  });

  test('R681: an unknown coverageMode ("line", a typo) is refused by name, listing the accepted values', () => {
    for (const bad of ["line", "Fenced", "fenced "]) {
      expect(() => validateBcDevConfig({ ...full, coverageMode: bad as "fenced" })).toThrow(
        `"coverageMode" ${JSON.stringify(bad)} is not one of "procedure", "none", "fenced"`,
      );
    }
  });
});

describe("odataBaseUrl", () => {
  // Verified against a real BC server (2026-07-18): the OData/web-service endpoint listens on
  // port 7048, not whatever port (or none, i.e. 80) `server` carries — 80 returns 404, 7048
  // serves OData. Mirrors bc-mcp's already-working `deriveODataUrl`.
  test("injects port 7048 when the server URL has none", () => {
    expect(odataBaseUrl("http://Cronus28", "BC")).toBe("http://cronus28:7048/BC");
  });

  test("replaces an explicit non-7048 port", () => {
    expect(odataBaseUrl("http://Cronus28:80", "BC")).toBe("http://cronus28:7048/BC");
  });

  test("leaves an already-correct port 7048 alone", () => {
    expect(odataBaseUrl("http://Cronus28:7048", "BC")).toBe("http://cronus28:7048/BC");
  });
});

// t7 (5C-B2): buildBackend's HarnessVerifier and leaseSessionFor's own separate one used to build
// this object inline, independently — the two could silently drift if either grew a field. Both
// now call this single helper; these tests pin its own shape down directly (buildBackend itself
// is not unit-tested — it needs a real alc.exe/AL-extension install — so this is the closest
// direct seam for the extraction).
describe("odataCfgFor (t7: the shared OData config both buildBackend and leaseSessionFor build from)", () => {
  const FULL_SECTION: BcDevConfigSection = {
    mcpCommand: ["bun", "x", "bc-dev-mcp"],
    server: "http://Cronus281",
    serverInstance: "BC",
    tenant: "default",
    company: "CRONUS Danmark A/S",
    username: "u",
    password: "p",
    packageCachePath: "C:/.alpackages",
    controlSymbolPath: "C:/lethal-control.app",
  };

  test("builds baseUrl (via odataBaseUrl) + company/username/password/tenant", () => {
    expect(odataCfgFor(FULL_SECTION)).toEqual({
      baseUrl: "http://cronus281:7048/BC",
      company: "CRONUS Danmark A/S",
      username: "u",
      password: "p",
      tenant: "default",
    });
  });

  test("omits the tenant key entirely when absent (exactOptionalPropertyTypes)", () => {
    const { tenant: _tenant, ...withoutTenant } = FULL_SECTION;
    const cfg = odataCfgFor(withoutTenant);
    expect(cfg).not.toHaveProperty("tenant");
    expect(cfg).toEqual({
      baseUrl: "http://cronus281:7048/BC",
      company: "CRONUS Danmark A/S",
      username: "u",
      password: "p",
    });
  });

  // item 6 (6c fix wave 1): the baseUrl preference is exercised only indirectly by the tests
  // above (FULL_SECTION never sets it) — these two make the preference itself the assertion.
  test("uses baseUrl verbatim when present, instead of the derived container URL", () => {
    const withBaseUrl: BcDevConfigSection = {
      ...FULL_SECTION,
      baseUrl: "https://host/env-4711",
    };
    expect(odataCfgFor(withBaseUrl).baseUrl).toBe("https://host/env-4711");
  });

  test("derives the port-7048 container URL from server/serverInstance when baseUrl is absent", () => {
    expect(FULL_SECTION).not.toHaveProperty("baseUrl");
    expect(odataCfgFor(FULL_SECTION).baseUrl).toBe("http://cronus281:7048/BC");
  });
});

// R654: the vehicle backend is bcdev (was the retired .NET al-runner, the one backend that took
// --workers > 1; R671).
describe("parseCliConfig — worker flags", () => {
  test("defaults to a single worker", () => {
    const p = parseCliConfig(["run", "--project", "p", "--tests", "t", "--backend", "bcdev"]);
    if (p.mode !== "run") throw new Error("expected a run config");
    expect(p.workers).toBe(1);
  });

  test("accepts --workers 1", () => {
    const p = parseCliConfig([
      "run",
      "--project",
      "p",
      "--tests",
      "t",
      "--backend",
      "bcdev",
      "--workers",
      "1",
    ]);
    if (p.mode !== "run") throw new Error("expected a run config");
    expect(p.workers).toBe(1);
  });

  // R671: the flag had no effect once the worker fan-out was gone, so it is refused by name.
  test("--compile-concurrency is refused by name", () => {
    expect(() =>
      parseCliConfig([
        "run",
        "--project",
        "p",
        "--tests",
        "t",
        "--backend",
        "bcdev",
        "--compile-concurrency",
        "2",
      ]),
    ).toThrow(/compile-concurrency/);
  });

  test("rejects a non-positive worker count with a clear message", () => {
    expect(() =>
      parseCliConfig([
        "run",
        "--project",
        "p",
        "--tests",
        "t",
        "--backend",
        "bcdev",
        "--workers",
        "0",
      ]),
    ).toThrow(/--workers must be a positive integer/);
  });

  test("rejects --backend bcdev with --workers > 1", () => {
    expect(() =>
      parseCliConfig([
        "run",
        "--project",
        "p",
        "--tests",
        "t",
        "--backend",
        "bcdev",
        "--workers",
        "2",
      ]),
    ).toThrow(/--workers > 1 is not supported with --backend bcdev/);
  });

  test("accepts --backend bcdev with --workers 1 (default)", () => {
    const p = parseCliConfig(["run", "--project", "p", "--tests", "t", "--backend", "bcdev"]);
    if (p.mode !== "run") throw new Error("expected a run config");
    expect(p.workers).toBe(1);
  });

  test("accepts --backend bcdev with an explicit --workers 1", () => {
    const p = parseCliConfig([
      "run",
      "--project",
      "p",
      "--tests",
      "t",
      "--backend",
      "bcdev",
      "--workers",
      "1",
    ]);
    if (p.mode !== "run") throw new Error("expected a run config");
    expect(p.workers).toBe(1);
  });
});

// R3: --selector-id/--control-id/--table-id override the three injected object ids
// (DEFAULT_SELECTOR_IDS) independently.
describe("parseCliConfig — selector id flags", () => {
  test("no flags given: selectorIdOverrides is absent entirely", () => {
    const p = parseCliConfig(["run", "--project", "p", "--tests", "t", "--backend", "bcdev"]);
    if (p.mode !== "run") throw new Error("expected a run config");
    expect(p.selectorIdOverrides).toBeUndefined();
    expect("selectorIdOverrides" in p).toBe(false);
  });

  test("all three flags populate selectorIdOverrides", () => {
    const p = parseCliConfig([
      "run",
      "--project",
      "p",
      "--tests",
      "t",
      "--backend",
      "bcdev",
      "--selector-id",
      "50002",
      "--control-id",
      "50001",
      "--table-id",
      "50000",
    ]);
    if (p.mode !== "run") throw new Error("expected a run config");
    expect(p.selectorIdOverrides).toEqual({
      selectorId: 50002,
      controlId: 50001,
      tableId: 50000,
    });
  });

  test("a single flag overrides only that one id", () => {
    const p = parseCliConfig([
      "run",
      "--project",
      "p",
      "--tests",
      "t",
      "--backend",
      "bcdev",
      "--selector-id",
      "50002",
    ]);
    if (p.mode !== "run") throw new Error("expected a run config");
    expect(p.selectorIdOverrides).toEqual({ selectorId: 50002 });
  });

  test("rejects a non-positive --selector-id", () => {
    expect(() =>
      parseCliConfig([
        "run",
        "--project",
        "p",
        "--tests",
        "t",
        "--backend",
        "bcdev",
        "--selector-id",
        "0",
      ]),
    ).toThrow(/--selector-id must be a positive integer/);
  });

  test("rejects a non-numeric --control-id", () => {
    expect(() =>
      parseCliConfig([
        "run",
        "--project",
        "p",
        "--tests",
        "t",
        "--backend",
        "bcdev",
        "--control-id",
        "not-a-number",
      ]),
    ).toThrow(/--control-id must be a positive integer/);
  });

  test("rejects a non-integer --table-id", () => {
    expect(() =>
      parseCliConfig([
        "run",
        "--project",
        "p",
        "--tests",
        "t",
        "--backend",
        "bcdev",
        "--table-id",
        "1.5",
      ]),
    ).toThrow(/--table-id must be a positive integer/);
  });
});

describe("resolveSelectorIds", () => {
  test("no overrides at all: falls back to DEFAULT_SELECTOR_IDS", () => {
    expect(resolveSelectorIds({}, undefined)).toEqual({
      selectorId: 79199,
      controlId: 79198,
      tableId: 79197,
    });
  });

  test("CLI override wins over config file and default", () => {
    expect(resolveSelectorIds({ selectorId: 1 }, { selectorId: 2, controlId: 3 })).toEqual({
      selectorId: 1,
      controlId: 3,
      tableId: 79197,
    });
  });

  test("config file wins over the default when no CLI override is given", () => {
    expect(resolveSelectorIds({}, { selectorId: 2, controlId: 3, tableId: 4 })).toEqual({
      selectorId: 2,
      controlId: 3,
      tableId: 4,
    });
  });

  test("per-field resolution: each id picks its own source independently", () => {
    expect(resolveSelectorIds({ tableId: 9 }, { selectorId: 2 })).toEqual({
      selectorId: 2,
      controlId: 79198,
      tableId: 9,
    });
  });
});

describe("validateSelectorIdsConfig", () => {
  test("undefined section is fine — returned as-is", () => {
    expect(validateSelectorIdsConfig(undefined)).toBeUndefined();
  });

  test("a well-formed section (partial) is returned unchanged", () => {
    const section = { selectorId: 79150 };
    expect(validateSelectorIdsConfig(section)).toEqual(section);
  });

  test("a well-formed section (all three) is returned unchanged", () => {
    const section = { selectorId: 79150, controlId: 79151, tableId: 79152 };
    expect(validateSelectorIdsConfig(section)).toEqual(section);
  });

  test("rejects a non-object section, naming what was actually given", () => {
    // A malformed lethal.config.json — bare JSON.parse means this compiles fine at the type level
    // (`as LethalConfigFile`) but is wrong at runtime, exactly the shape validateBcDevConfig etc.
    // already guard against.
    expect(() => validateSelectorIdsConfig("nope" as unknown as Partial<SelectorConfig>)).toThrow(
      /"selectorIds" section must be an object/,
    );
  });

  test("rejects an array section", () => {
    expect(() => validateSelectorIdsConfig([] as unknown as Partial<SelectorConfig>)).toThrow(
      /"selectorIds" section must be an object/,
    );
  });

  test("rejects a non-integer field, naming it", () => {
    expect(() => validateSelectorIdsConfig({ selectorId: 1.5 } as Partial<SelectorConfig>)).toThrow(
      /invalid field\(s\).*selectorId/s,
    );
  });

  test("rejects a non-positive field, naming it", () => {
    expect(() => validateSelectorIdsConfig({ controlId: 0 })).toThrow(
      /invalid field\(s\).*controlId/s,
    );
  });

  test("names every invalid field at once", () => {
    expect(() =>
      validateSelectorIdsConfig({ selectorId: -1, controlId: 0, tableId: 79150 }),
    ).toThrow(/selectorId, controlId/);
  });
});

describe("parseCliConfig — clear-quarantine subcommand (Task 13)", () => {
  test("parses --server/--instance", () => {
    const parsed = parseCliConfig([
      "clear-quarantine",
      "--server",
      "http://Cronus281",
      "--instance",
      "BC",
    ]);
    expect(parsed).toEqual({
      mode: "clear-quarantine",
      server: "http://Cronus281",
      serverInstance: "BC",
    });
  });

  test("half an identity throws, with or without --config", () => {
    expect(() => parseCliConfig(["clear-quarantine", "--instance", "BC"])).toThrow(
      "must be given together",
    );
    expect(() => parseCliConfig(["clear-quarantine", "--server", "http://Cronus281"])).toThrow(
      "must be given together",
    );
    expect(() =>
      parseCliConfig(["clear-quarantine", "--server", "http://x", "--config", "c.json"]),
    ).toThrow("must be given together");
  });

  test("issue #29: --config alone is accepted; neither --config nor a pair throws", () => {
    expect(parseCliConfig(["clear-quarantine", "--config", "c.json"])).toEqual({
      mode: "clear-quarantine",
      configPath: "c.json",
    });
    expect(() => parseCliConfig(["clear-quarantine"])).toThrow("name the tier with --server");
  });

  test("an EMPTY --server/--instance stays an error even with --config", () => {
    const empty = ["clear-quarantine", "--server", "", "--instance", "", "--config", "c.json"];
    expect(() => parseCliConfig(empty)).toThrow("empty string");
    expect(() =>
      parseCliConfig([
        "clear-quarantine",
        "--server",
        "",
        "--instance",
        "BC",
        "--config",
        "c.json",
      ]),
    ).toThrow("empty string");
    expect(() =>
      parseCliConfig(["clear-quarantine", "--server", "S", "--instance", "", "--config", "c.json"]),
    ).toThrow("empty string");
  });
});

// ————————————————————————————————————————————————————————————————————————
// 5C-B2: `lethal force-reset-lease` — design §8 step 2 of the operator recovery procedure
// (fixtures/README.md's "Recovering from container-needs-recycle"). Mirrors clear-quarantine's
// --server/--instance flag handling, plus a --config it needs (unlike clear-quarantine) to
// authenticate the live HarnessInfo/ForceResetLease OData calls.
// ————————————————————————————————————————————————————————————————————————
describe("parseCliConfig — force-reset-lease subcommand (5C-B2)", () => {
  test("parses --server/--instance/--config", () => {
    const parsed = parseCliConfig([
      "force-reset-lease",
      "--server",
      "http://Cronus281",
      "--instance",
      "BC",
      "--config",
      "lethal.config.json",
    ]);
    expect(parsed).toEqual({
      mode: "force-reset-lease",
      server: "http://Cronus281",
      serverInstance: "BC",
      configPath: "lethal.config.json",
    });
  });

  // Minor 3, fix round 1: without a --project flag, an operator whose envTool.resolve command
  // references {projectDir} had no way to unblock themselves mid-recovery — resolveForceResetLeaseConfig
  // fell back to "" and renderCommand throws. Mirrors doctor's own optional --project (cli.ts).
  test("parses an optional --project, threaded as projectDir", () => {
    const parsed = parseCliConfig([
      "force-reset-lease",
      "--server",
      "http://Cronus281",
      "--instance",
      "BC",
      "--config",
      "lethal.config.json",
      "--project",
      "C:/proj",
    ]);
    expect(parsed).toEqual({
      mode: "force-reset-lease",
      server: "http://Cronus281",
      serverInstance: "BC",
      configPath: "lethal.config.json",
      projectDir: "C:/proj",
    });
  });

  test("omitting --project leaves projectDir absent, not an empty string", () => {
    const parsed = parseCliConfig([
      "force-reset-lease",
      "--server",
      "http://Cronus281",
      "--instance",
      "BC",
      "--config",
      "lethal.config.json",
    ]);
    expect(parsed).not.toHaveProperty("projectDir");
  });

  test("missing --server throws a clear error", () => {
    expect(() =>
      parseCliConfig(["force-reset-lease", "--instance", "BC", "--config", "c.json"]),
    ).toThrow("missing required --server");
  });

  test("missing --instance throws a clear error", () => {
    expect(() =>
      parseCliConfig(["force-reset-lease", "--server", "http://Cronus281", "--config", "c.json"]),
    ).toThrow("missing required --instance");
  });

  test("missing --config throws a clear error naming why it's needed", () => {
    expect(() =>
      parseCliConfig(["force-reset-lease", "--server", "http://Cronus281", "--instance", "BC"]),
    ).toThrow(/missing required --config/);
  });
});

// ————————————————————————————————————————————————————————————————————————
// Task 13 folded fix (Task 11 review, Important-1): `runSession`'s quarantine consult only fires
// when `SessionConfig.resourceServer`/`resourceServerInstance` are BOTH present, but `cli.ts` did
// not source them from the loaded config file — so quarantine was silently INERT for every real
// CLI-driven bcdev session (a stranded tier would never be detected, and a new strand could never
// be durably recorded). `resourceIdentityFor` is the smallest separable seam that maps the loaded
// config file to those two `SessionConfig` fields; these tests pin the fix down directly, without
// exercising `main()`/`runFromCli` end to end (which would need a live/mocked backend).
// ————————————————————————————————————————————————————————————————————————
describe("resourceIdentityFor (Task 13 folded fix — cli.ts sources quarantine identity)", () => {
  const bcdevRunConfig = {
    mode: "run" as const,
    projectDir: "proj",
    testDir: "t",
    backendKind: "bcdev" as const,
    dbPath: "db",
    configPath: "cfg",
    skipKnownSurvivors: false,
    workers: 1,
    keepEnv: false,
    allowExpiringEnv: false,
  };

  test("bcdev session sources resourceServer/resourceServerInstance from the bcdev config section", () => {
    const configFile = {
      bcdev: {
        mcpCommand: ["bun", "x", "bc-dev-mcp"],
        server: "http://Cronus281",
        serverInstance: "BC",
        company: "CRONUS",
        username: "u",
        password: "p",
        packageCachePath: "C:/.alpackages",
        controlSymbolPath: "C:/lethal-control.app",
      },
    };
    expect(resourceIdentityFor(bcdevRunConfig, configFile)).toEqual({
      resourceServer: "http://Cronus281",
      resourceServerInstance: "BC",
    });
  });

  test("al-runner-v3 session has no shared tier — returns no identity fields", () => {
    expect(resourceIdentityFor({ ...bcdevRunConfig, backendKind: "al-runner-v3" }, {})).toEqual({});
  });

  test("bcdev session with an incomplete bcdev config section throws (same validation as buildBackend)", () => {
    const configFile = { bcdev: { server: "http://Cronus281" } };
    expect(() => resourceIdentityFor(bcdevRunConfig, configFile)).toThrow(/missing required field/);
  });

  // Layer 5C-B1 Task 8: the exact same "wired in the orchestrator but never sourced by cli.ts"
  // shape as the fix above, one layer up — a bcdev session with no `SessionConfig.lease` takes no
  // machine-global lease at all, and `BcDevMcpBackend.run()` then fails loudly on the first
  // mutant ("no lease bound"). al-runner publishes nothing to a shared container and gets none.
  test("bcdev session is given a lease client + serverGeneration reader; al-runner is not", () => {
    const configFile = {
      bcdev: {
        mcpCommand: ["bun", "x", "bc-dev-mcp"],
        server: "http://Cronus281",
        serverInstance: "BC",
        company: "CRONUS",
        username: "u",
        password: "p",
        packageCachePath: "C:/.alpackages",
        controlSymbolPath: "C:/lethal-control.app",
      },
    };
    const wired = leaseSessionFor(bcdevRunConfig, configFile);
    expect(wired.lease?.client).toBeInstanceOf(LeaseClient);
    expect(typeof wired.lease?.serverGeneration).toBe("function");
    expect(leaseSessionFor({ ...bcdevRunConfig, backendKind: "al-runner-v3" }, configFile)).toEqual(
      {},
    );
  });

  // R26: the same "wired in the orchestrator but never sourced by cli.ts" shape once more — a
  // bcdev session with no `SessionConfig.permissionCanary` silently never measures whether the
  // permission mock is stripping its test bodies, and the report says nothing at all about it.
  test("bcdev session is given a permission canary; al-runner is not (no fenced path to measure)", () => {
    const configFile = {
      bcdev: {
        mcpCommand: ["bun", "x", "bc-dev-mcp"],
        server: "http://Cronus281",
        serverInstance: "BC",
        company: "CRONUS",
        username: "u",
        password: "p",
        packageCachePath: "C:/.alpackages",
        controlSymbolPath: "C:/lethal-control.app",
      },
    };
    const wired = permissionCanaryFor(bcdevRunConfig, configFile);
    expect(typeof wired.permissionCanary).toBe("function");
    expect(
      permissionCanaryFor({ ...bcdevRunConfig, backendKind: "al-runner-v3" }, configFile),
    ).toEqual({});
  });

  test("bcdev session with an incomplete bcdev config section throws, same as the lease wiring", () => {
    expect(() => permissionCanaryFor(bcdevRunConfig, { bcdev: { server: "http://x" } })).toThrow(
      /missing required field/,
    );
  });
});

// ————————————————————————————————————————————————————————————————————————
// Task 13: `clear-quarantine` (spec §10) — operator-proven clear via `store.clear(key, gen)`.
// ————————————————————————————————————————————————————————————————————————
describe("clearQuarantine (Task 13)", () => {
  async function freshStore(): Promise<QuarantineStore> {
    const dir = scratch("lethal-cli-quarantine-");
    return new QuarantineStore(dir);
  }

  test("clearing a recorded tier removes it and reports cleared, then a second run reports not-quarantined", async () => {
    const store = await freshStore();
    const key = quarantineResourceKey({ server: "http://Cronus281", serverInstance: "BC" });
    await store.record({
      resourceKey: key,
      opKind: "test-run",
      detail: "prior strand",
      recordedAtIso: "2026-07-20T10:00:00.000Z",
    });

    expect(await clearQuarantine(store, key)).toBe("cleared");
    expect(await store.read(key)).toBeNull();

    expect(await clearQuarantine(store, key)).toBe("not-quarantined");
  });

  test("a tier that was never quarantined reports not-quarantined", async () => {
    const store = await freshStore();
    const key = quarantineResourceKey({ server: "http://Cronus281", serverInstance: "BC" });
    expect(await clearQuarantine(store, key)).toBe("not-quarantined");
  });

  // Issue #29: `--config` resolves the tier. The config is an env-tool one (the case the flag is
  // for): the tool's `resolve` step supplies baseUrl, so the tier is "https://host|env-4711".
  const ENVTOOL_CONFIG = {
    bcdev: {
      mcpCommand: ["bun", "mcp"],
      company: "CRONUS",
      controlSymbolPath: "c.app",
      packageCachePath: ".alpackages",
    },
    envTool: {
      toolPath: process.execPath,
      envId: "env-4711",
      resolve: [
        {
          command: ["-e", "console.log(JSON.stringify({url:'https://host/env-4711'}))"],
          reads: { baseUrl: "url" },
        },
        {
          command: ["-e", "console.log(JSON.stringify({u:'admin',p:'hunter2'}))"],
          reads: { username: "u", password: "p" },
        },
      ],
      publish: { command: ["publish", "{envId}", "{appFile}"] },
    },
  };

  // R835: a private folder. In a serial run one fake home serves every file, so a record left in
  // the default store reaches a later file, and cli-envtool.test.ts's teardown tests read that tier.
  async function quarantineWith(key: string, dir: string): Promise<QuarantineStore> {
    const store = new QuarantineStore(join(dir, "quarantine"));
    await store.record({
      resourceKey: key,
      opKind: "test-run",
      detail: "prior strand",
      recordedAtIso: "2026-07-20T10:00:00.000Z",
    });
    return store;
  }

  test("issue #29: --config clears the tier the config resolves to, and no other", async () => {
    const dir = scratch("lethal-cli-quarantine-config-");
    const configPath = join(dir, "lethal.config.json");
    await writeFile(configPath, JSON.stringify(ENVTOOL_CONFIG));
    const resolvedKey = "https://host|env-4711";
    const otherKey = quarantineResourceKey({ server: "http://other", serverInstance: "BC" });
    const store = await quarantineWith(resolvedKey, dir);
    await store.record({
      resourceKey: otherKey,
      opKind: "test-run",
      detail: "unrelated tier",
      recordedAtIso: "2026-07-20T10:00:00.000Z",
    });
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(
        await clearQuarantineFromCli(
          { mode: "clear-quarantine", configPath },
          join(dir, "quarantine"),
        ),
      ).toBe(0);
      expect(log).toHaveBeenCalledWith("cleared");
      // The tier the operator did not type is shown, as clear-ceiling does.
      expect(log).toHaveBeenCalledWith(`resolved tier from ${configPath}: ${resolvedKey}`);
      expect(await store.read(resolvedKey)).toBeNull();
      expect(await store.read(otherKey)).not.toBeNull();
    } finally {
      log.mockRestore();
    }
  });

  test("issue #29: an explicit --server/--instance pair wins over --config", async () => {
    const dir = scratch("lethal-cli-quarantine-config-");
    const configPath = join(dir, "lethal.config.json");
    await writeFile(configPath, JSON.stringify(ENVTOOL_CONFIG));
    const resolvedKey = "https://host|env-4711";
    const store = await quarantineWith(resolvedKey, dir);
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      await clearQuarantineFromCli(
        {
          mode: "clear-quarantine",
          server: "http://elsewhere",
          serverInstance: "BC",
          configPath,
        },
        join(dir, "quarantine"),
      );
      expect(log).toHaveBeenCalledWith("not-quarantined");
      expect(log).not.toHaveBeenCalledWith(`resolved tier from ${configPath}: ${resolvedKey}`);
      expect(log.mock.calls.flat().join("\n")).not.toContain("resolved tier");
      expect(await store.read(resolvedKey)).not.toBeNull();
    } finally {
      log.mockRestore();
    }
  });

  test("issue #29: with neither a pair nor a config the command throws and clears nothing", async () => {
    await expect(clearQuarantineFromCli({ mode: "clear-quarantine" })).rejects.toThrow(
      "neither --server/--instance nor --config",
    );
  });

  test("R835: with no folder given it reads the default store, and these tests leave nothing there", async () => {
    // The tier cli-envtool.test.ts's teardown tests read: a leftover turns them red on a reused worker.
    expect(
      await new QuarantineStore(defaultQuarantineDir()).read("https://host|env-4711"),
    ).toBeNull();
    const home = scratch("lethal-cli-quarantine-home-");
    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      const key = quarantineResourceKey({ server: "http://default-dir", serverInstance: "BC" });
      const store = new QuarantineStore(defaultQuarantineDir());
      await store.record({
        resourceKey: key,
        opKind: "test-run",
        detail: "prior strand",
        recordedAtIso: "2026-07-20T10:00:00.000Z",
      });
      await clearQuarantineFromCli({
        mode: "clear-quarantine",
        server: "http://default-dir",
        serverInstance: "BC",
      });
      expect(log).toHaveBeenCalledWith("cleared");
    } finally {
      log.mockRestore();
      process.env.HOME = saved.HOME;
      process.env.USERPROFILE = saved.USERPROFILE;
    }
  });

  // The "stale" outcome (a clear computed against a generation the store no longer holds because
  // a NEWER strand was recorded in between) is exercised at the `QuarantineStore.clear` level in
  // quarantine-store.test.ts ("a stale clear (older generation) does NOT erase a newer record")
  // — `clearQuarantine` above is a thin, race-free pass-through of whatever `store.clear` returns
  // (it always clears against the generation it JUST read), so re-asserting that outcome here
  // would only re-test `QuarantineStore` through an extra layer of indirection, not this seam.
});

// ————————————————————————————————————————————————————————————————————————
// 5C-B2: `performForceResetLease` — the actual read-then-reset mechanics behind
// `lethal force-reset-lease` (design §8 step 2). Kept separate from the CLI I/O wrapper (like
// `clearQuarantine`/`clearQuarantineFromCli` above) specifically so THIS — reading the CURRENT
// serverGeneration live and echoing exactly that value into ForceResetLease — is directly
// unit-testable against an injected fetchFn, without a real config file or process.argv.
// ————————————————————————————————————————————————————————————————————————
describe("performForceResetLease (5C-B2)", () => {
  const CFG: ActivationConfig = {
    baseUrl: "http://bc:7048/BC",
    company: "CRONUS Danmark A/S",
    username: "u",
    password: "p",
    tenant: "default",
  };

  /** Routes to a HarnessInfo response carrying `serverGeneration`, or a ForceResetLease response
   *  carrying `resetBody` — mirrors harness.test.ts's `info()` shape (protocol v2, the two fixed
   *  Codeunit/codeunit arrays) so `HarnessVerifier.verify()` inside `performForceResetLease`
   *  actually succeeds. Captures the `expectedGeneration` the ForceResetLease call was sent, so a
   *  test can assert it against the LIVE generation the HarnessInfo leg returned — the exact
   *  property that makes the generation echo meaningful rather than decorative. */
  function routerFetch(opts: {
    serverGeneration: string;
    resetBody: Record<string, unknown>;
    onForceReset?: (expectedGeneration: string) => void;
  }): typeof fetch {
    return (async (url: unknown, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("LethALControl_HarnessInfo")) {
        return new Response(
          JSON.stringify({
            value: JSON.stringify({
              appId: CONTROL_APP_ID,
              // R28: tracks the client's own minimum, so this fake never has to be revisited when
              // the minimum moves — and never fails the version gate for a reason no test here is
              // about.
              semver: MIN_CONTROL_VERSION,
              protocolVersion: 2,
              serverGeneration: opts.serverGeneration,
              databaseId: "f".repeat(32),
              workDate: "2026-11-19",
              tenantCountReachable: false,
              isolationModes: ["Codeunit"],
              testTypes: ["codeunit"],
            }),
          }),
          { status: 200 },
        );
      }
      if (u.includes("LethALControl_ForceResetLease")) {
        const body = JSON.parse(String(init?.body)) as { expectedGeneration?: unknown };
        opts.onForceReset?.(
          typeof body.expectedGeneration === "string" ? body.expectedGeneration : "",
        );
        return new Response(JSON.stringify({ value: JSON.stringify(opts.resetBody) }), {
          status: 200,
        });
      }
      throw new Error(`performForceResetLease test: unexpected URL ${u}`);
    }) as typeof fetch;
  }

  // THE load-bearing property: ForceResetLease's whole authorization is an echo of the CURRENT
  // serverGeneration, read live immediately before the reset. This is the assertion the
  // red-check must prove is load-bearing (see the task report) — a version that hardcodes or
  // caches the echo instead of threading the HarnessInfo read through would still return a
  // plausible "reset" outcome here (the fake server doesn't validate the echo), but `echoed`
  // would silently diverge from `liveGen`.
  test("echoes the LIVE serverGeneration read from HarnessInfo into ForceResetLease", async () => {
    const liveGen = "a".repeat(32);
    let echoed: string | undefined;
    const fetchFn = routerFetch({
      serverGeneration: liveGen,
      resetBody: { reset: true, serverGeneration: "b".repeat(32), epoch: 9 },
      onForceReset: (g) => {
        echoed = g;
      },
    });
    const result = await performForceResetLease(CFG, fetchFn);
    expect(echoed).toBe(liveGen);
    expect(result).toEqual({
      outcome: "reset",
      oldGeneration: liveGen,
      newGeneration: "b".repeat(32),
      newEpoch: 9,
    });
  });

  test("a refused reset (stale generation) surfaces as a typed 'refused' outcome, not a throw", async () => {
    const liveGen = "c".repeat(32);
    const fetchFn = routerFetch({
      serverGeneration: liveGen,
      resetBody: { reset: false, reason: "generation-changed" },
    });
    const result = await performForceResetLease(CFG, fetchFn);
    expect(result).toEqual({
      outcome: "refused",
      oldGeneration: liveGen,
      reason: "generation-changed",
    });
  });

  // R504 C10: a ForceResetLease whose body never finishes rejects within the bound, never as a
  // reset. Without the bound this test times out.
  test("C10: a stalled ForceResetLease body rejects LeaseUnavailableError, never a reset", async () => {
    const harness = routerFetch({
      serverGeneration: "a".repeat(32),
      resetBody: { reset: true, serverGeneration: "b".repeat(32), epoch: 9 },
    });
    const fetchFn = (async (url: unknown, init?: RequestInit) =>
      String(url).includes("LethALControl_ForceResetLease")
        ? stalledResponse(init?.signal, true)
        : harness(url as string, init)) as typeof fetch;
    const err = await performForceResetLease({ ...CFG, timeoutMs: 20 }, fetchFn).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(LeaseUnavailableError);
    expect(String(err)).toMatch(
      /LethALControl_ForceResetLease (body not read|gave no answer) within 20 ms/,
    );
  });
});

// ————————————————————————————————————————————————————————————————————————
// R51 follow-on: `resolveForceResetLeaseConfig` — `forceResetLeaseFromCli` used to call
// `validateBcDevConfig(configFile.bcdev)` DIRECTLY, which throws on an envTool config (server/
// serverInstance/username/password are legitimately absent — the tool resolves them at runtime).
// A real campaign had to hand-materialise a resolved copy with a one-off script mid-recovery.
// Mirrors `buildDoctorDeps`'s `resolvedBcdev` (doctor-cli.test.ts) — same algorithm, same hard
// read-only boundary (ONLY `envTool.resolve` blocks; never create/start/publish/downloadSymbols).
// ————————————————————————————————————————————————————————————————————————
describe("resolveForceResetLeaseConfig (R51 follow-on)", () => {
  const BCDEV_RAW = {
    mcpCommand: ["bun", "mcp"],
    company: "CRONUS",
    controlSymbolPath: "C:/lethal-control.app",
    // Deliberately NO server/username/password/packageCachePath — an env-tool config never
    // spells these out on disk; the tool resolves them at runtime.
  };

  function envToolConfigFixture(): LethalConfigFile {
    return {
      bcdev: BCDEV_RAW,
      envTool: {
        toolPath: "tool.exe",
        envId: "env-4711",
        resolve: [
          { command: ["env", "get", "{envId}", "--json"], reads: { baseUrl: "url" } },
          {
            command: ["env", "users", "{envId}", "--json"],
            reads: { username: "u", password: "p" },
          },
        ],
        publish: { command: ["publish", "{envId}", "{appFile}"] },
        // No packageCachePath declared above, so validateEnvToolConfig requires this.
        downloadSymbols: { command: ["env", "download-symbols", "{envId}"] },
      },
    };
  }

  function fakeSpawn(spawned: string[]) {
    return async (argv: readonly string[]) => {
      const line = argv.join(" ");
      spawned.push(line);
      if (line.includes("env get")) {
        return { exitCode: 0, stdout: '{"url":"https://host/env-4711"}', stderr: "" };
      }
      if (line.includes("env users")) {
        return { exitCode: 0, stdout: '{"u":"admin","p":"hunter2"}', stderr: "" };
      }
      return { exitCode: 0, stdout: "{}", stderr: "" };
    };
  }

  // The task brief's own Step 1 pinning test.
  test("force-reset-lease resolves an envTool config the way run does", async () => {
    const cfg = envToolConfigFixture();
    const spawned: string[] = [];
    await expect(
      resolveForceResetLeaseConfig(cfg, {
        makeEnvToolClient: (c) => new EnvToolClient(c, { spawn: fakeSpawn(spawned) }),
      }),
    ).resolves.toMatchObject({
      server: expect.any(String),
      serverInstance: expect.any(String),
    });
  });

  test("resolves the actual connection fields, not placeholders", async () => {
    const cfg = envToolConfigFixture();
    const spawned: string[] = [];
    const resolved = await resolveForceResetLeaseConfig(cfg, {
      makeEnvToolClient: (c) => new EnvToolClient(c, { spawn: fakeSpawn(spawned) }),
    });
    expect(resolved.server).toBe("https://host");
    expect(resolved.serverInstance).toBe("env-4711");
    expect(resolved.username).toBe("admin");
    expect(resolved.password).toBe("hunter2");
    expect(resolved.baseUrl).toBe("https://host/env-4711");
  });

  // The provisioning-boundary claim, proven rather than asserted: spawns EXACTLY the two
  // configured `resolve` blocks and nothing shaped like create/start/publish/downloadSymbols —
  // this function must never be able to provision or bill as a side effect of a recovery command.
  test("spawns ONLY the configured resolve blocks — never create/start/publish/downloadSymbols", async () => {
    const cfg = envToolConfigFixture();
    const spawned: string[] = [];
    await resolveForceResetLeaseConfig(cfg, {
      makeEnvToolClient: (c) => new EnvToolClient(c, { spawn: fakeSpawn(spawned) }),
    });
    expect(spawned).toEqual([
      "tool.exe env get env-4711 --json",
      "tool.exe env users env-4711 --json",
    ]);
    for (const cmd of spawned) {
      expect(cmd).not.toMatch(/download-symbols|publish|create|start/);
    }
  });

  // A direct (non-envTool) config is unchanged — delegates straight to the SAME validator `run`
  // uses, never a second parse.
  test("a config with no envTool section delegates straight to validateBcDevConfig", async () => {
    const resolvedBcdev: BcDevConfigSection = {
      mcpCommand: ["bun", "mcp"],
      server: "http://Cronus281",
      serverInstance: "BC",
      company: "CRONUS",
      username: "admin",
      password: "hunter2",
      packageCachePath: "C:/pkg",
      controlSymbolPath: "C:/lethal-control.app",
    };
    const configFile: LethalConfigFile = { bcdev: resolvedBcdev };
    await expect(resolveForceResetLeaseConfig(configFile)).resolves.toEqual(resolvedBcdev);
  });

  test("a bcdev section missing required fields (no envTool) throws exactly as validateBcDevConfig does", async () => {
    const configFile: LethalConfigFile = {};
    await expect(resolveForceResetLeaseConfig(configFile)).rejects.toThrow(
      /missing the "bcdev" section/,
    );
  });

  // Important 2, fix round 1: `packageCachePath` is structurally required by `validateBcDevConfig`
  // but this recovery command never dereferences it — the fixture above already omits a static
  // `packageCachePath` (legal, since `downloadSymbols` is declared), so every test in this
  // describe block already exercises the default. Pinned explicitly here so a future change to
  // `packageCachePathDefault` (shared with `buildDoctorDeps`'s `resolvedBcdev`) is caught by name.
  test("packageCachePath defaults to <projectDir>/.alpackages when the config leaves it to downloadSymbols", async () => {
    const cfg = envToolConfigFixture();
    const spawned: string[] = [];
    const resolved = await resolveForceResetLeaseConfig(cfg, {
      projectDir: "C:/proj",
      makeEnvToolClient: (c) => new EnvToolClient(c, { spawn: fakeSpawn(spawned) }),
    });
    expect(resolved.packageCachePath).toBe(join("C:/proj", ".alpackages"));
  });

  // Minor 3, fix round 1: without --project, {projectDir} placeholders in a resolve block have no
  // value and `renderCommand` throws BY NAME — proven here, then proven UNBLOCKED once a
  // projectDir is supplied, so the flag genuinely closes the gap rather than merely parsing.
  test("--project unblocks a resolve block that references {projectDir}; omitting it throws by name", async () => {
    const cfg: LethalConfigFile = {
      bcdev: {
        mcpCommand: ["bun", "mcp"],
        company: "CRONUS",
        controlSymbolPath: "C:/lethal-control.app",
      },
      envTool: {
        toolPath: "tool.exe",
        envId: "env-4711",
        resolve: [
          {
            command: ["env", "get", "{envId}", "--json", "--cwd", "{projectDir}"],
            reads: { baseUrl: "url", username: "u", password: "p" },
          },
        ],
        publish: { command: ["publish", "{envId}", "{appFile}"] },
        downloadSymbols: { command: ["env", "download-symbols", "{envId}"] },
      },
    };
    const spawn = async () => ({
      exitCode: 0,
      stdout: '{"url":"https://host/env-4711","u":"admin","p":"hunter2"}',
      stderr: "",
    });

    await expect(
      resolveForceResetLeaseConfig(cfg, {
        makeEnvToolClient: (c) => new EnvToolClient(c, { spawn }),
      }),
    ).rejects.toThrow(/no value available for placeholder \{projectDir\}/);

    await expect(
      resolveForceResetLeaseConfig(cfg, {
        projectDir: "C:/proj",
        makeEnvToolClient: (c) => new EnvToolClient(c, { spawn }),
      }),
    ).resolves.toMatchObject({ server: expect.any(String) });
  });

  // Minor 4, fix round 1: the two fail-loudly EnvToolError guards had no test of their own.
  //
  // Reaching them is not as simple as omitting a `reads` key: `EnvToolClient.run` itself throws
  // if a block's DECLARED `reads` key fails to resolve to a non-empty string/number
  // (env-tool.ts's `run`), and `validateEnvToolConfig`'s "envTool.resolve must produce X" check
  // (env-tool.ts, `blocksOf`) already refuses a config where NO block anywhere — including
  // `createEnv`/`startEnv`/`readyWhen`, which count toward "produced" but are never spawned by
  // this READ-ONLY resolver — declares a `reads` for it. So the only way `resolveForceResetLeaseConfig`'s
  // OWN post-loop `undefined` check can fire is a create-mode config (`envId` absent) where the
  // key is declared as produced by `createEnv` (a block this resolver correctly never spawns,
  // by design — the provisioning boundary) rather than by any `resolve[]` block: structurally
  // valid per `validateEnvToolConfig`, genuinely unresolved by a resolver that spawns ONLY
  // `resolve`.
  describe("fail-loudly guards", () => {
    const CREATE_MODE_BCDEV = {
      mcpCommand: ["bun", "mcp"],
      company: "CRONUS",
      controlSymbolPath: "C:/lethal-control.app",
      packageCachePath: "C:/pkg", // sidesteps the unrelated downloadSymbols requirement
    };

    test("baseUrl declared as produced by createEnv (never spawned here) throws 'produced no baseUrl'", async () => {
      const cfg: LethalConfigFile = {
        bcdev: CREATE_MODE_BCDEV,
        envTool: {
          toolPath: "tool.exe",
          // No envId => create mode, which is what makes createEnv/startEnv/readyWhen/
          // publishApps/deleteEnv all required below — none of them is ever spawned by
          // resolveForceResetLeaseConfig; only the fixture needs them, to pass validateEnvToolConfig.
          createEnv: { command: ["env", "create"], reads: { envId: "id", baseUrl: "url" } },
          startEnv: { command: ["env", "start", "{envId}"] },
          readyWhen: {
            command: ["env", "get", "{envId}"],
            reads: { status: "status" },
            equals: "Running",
          },
          publishApps: ["TestApp"],
          deleteEnv: { command: ["env", "delete", "{envId}"] },
          // The ONLY block this resolver actually spawns — produces username/password, not baseUrl.
          resolve: [{ command: ["fetch-creds"], reads: { username: "u", password: "p" } }],
          publish: { command: ["publish", "{envId}", "{appFile}"] },
        },
      };
      const spawn = async () => ({
        exitCode: 0,
        stdout: '{"u":"admin","p":"hunter2"}',
        stderr: "",
      });
      await expect(
        resolveForceResetLeaseConfig(cfg, {
          makeEnvToolClient: (c) => new EnvToolClient(c, { spawn }),
        }),
      ).rejects.toThrow(/envTool\.resolve produced no baseUrl/);
    });

    test("username/password declared as produced by createEnv (never spawned here) throws 'produced no username/password'", async () => {
      const cfg: LethalConfigFile = {
        bcdev: CREATE_MODE_BCDEV,
        envTool: {
          toolPath: "tool.exe",
          createEnv: {
            command: ["env", "create"],
            reads: { envId: "id", username: "u", password: "p" },
          },
          startEnv: { command: ["env", "start", "{envId}"] },
          readyWhen: {
            command: ["env", "get", "{envId}"],
            reads: { status: "status" },
            equals: "Running",
          },
          publishApps: ["TestApp"],
          deleteEnv: { command: ["env", "delete", "{envId}"] },
          // The ONLY block this resolver actually spawns — produces baseUrl, not credentials.
          resolve: [{ command: ["fetch-url"], reads: { baseUrl: "url" } }],
          publish: { command: ["publish", "{envId}", "{appFile}"] },
        },
      };
      const spawn = async () => ({
        exitCode: 0,
        stdout: '{"url":"https://host/env-4711"}',
        stderr: "",
      });
      await expect(
        resolveForceResetLeaseConfig(cfg, {
          makeEnvToolClient: (c) => new EnvToolClient(c, { spawn }),
        }),
      ).rejects.toThrow(/envTool\.resolve produced no username\/password/);
    });
  });
});

// ————————————————————————————————————————————————————————————————————————
// R51 follow-on, continued: `forceResetLeaseFromCli`'s OWN wiring. The tests above call
// `resolveForceResetLeaseConfig` DIRECTLY and never exercise the one line inside
// `forceResetLeaseFromCli` that actually calls it — a red-check on that call site alone found
// zero test coverage. This closes the gap: a REAL config file on disk (envTool-shaped, no
// server/username/password), a fake env-tool spawn, and a fake HarnessInfo/ForceResetLease
// router — driving the exact path `lethal force-reset-lease --config <envtool.json>` takes.
// Reverting `forceResetLeaseFromCli`'s `resolveConfig(configFile)` call back to the old direct
// `validateBcDevConfig(configFile.bcdev)` makes THIS test reject with "missing required
// field(s): server, serverInstance, username, password" instead of completing the reset.
// ————————————————————————————————————————————————————————————————————————
describe("forceResetLeaseFromCli — the wiring (R51 follow-on)", () => {
  test("resolves an envTool config file end-to-end and completes the reset", async () => {
    const dir = scratch("lethal-force-reset-envtool-");
    const configPath = join(dir, "lethal.config.json");
    const configFile: LethalConfigFile = {
      bcdev: {
        mcpCommand: ["bun", "mcp"],
        company: "CRONUS",
        controlSymbolPath: "C:/lethal-control.app",
      },
      envTool: {
        toolPath: "tool.exe",
        envId: "env-4711",
        resolve: [
          { command: ["env", "get", "{envId}", "--json"], reads: { baseUrl: "url" } },
          {
            command: ["env", "users", "{envId}", "--json"],
            reads: { username: "u", password: "p" },
          },
        ],
        publish: { command: ["publish", "{envId}", "{appFile}"] },
        downloadSymbols: { command: ["env", "download-symbols", "{envId}"] },
      },
    };
    await writeFile(configPath, JSON.stringify(configFile), "utf8");

    const spawn = async (argv: readonly string[]) => {
      const line = argv.join(" ");
      if (line.includes("env get")) {
        return { exitCode: 0, stdout: '{"url":"https://host/env-4711"}', stderr: "" };
      }
      if (line.includes("env users")) {
        return { exitCode: 0, stdout: '{"u":"admin","p":"hunter2"}', stderr: "" };
      }
      return { exitCode: 0, stdout: "{}", stderr: "" };
    };

    const liveGen = "d".repeat(32);
    const fetchFn = (async (url: unknown) => {
      const u = String(url);
      if (u.includes("LethALControl_HarnessInfo")) {
        return new Response(
          JSON.stringify({
            value: JSON.stringify({
              appId: CONTROL_APP_ID,
              semver: MIN_CONTROL_VERSION,
              protocolVersion: 2,
              serverGeneration: liveGen,
              databaseId: "f".repeat(32),
              workDate: "2026-11-19",
              tenantCountReachable: false,
              isolationModes: ["Codeunit"],
              testTypes: ["codeunit"],
            }),
          }),
          { status: 200 },
        );
      }
      if (u.includes("LethALControl_ForceResetLease")) {
        return new Response(
          JSON.stringify({
            value: JSON.stringify({ reset: true, serverGeneration: "e".repeat(32), epoch: 3 }),
          }),
          { status: 200 },
        );
      }
      throw new Error(`forceResetLeaseFromCli wiring test: unexpected URL ${u}`);
    }) as typeof fetch;

    const exitCode = await forceResetLeaseFromCli(
      {
        mode: "force-reset-lease",
        server: "https://host",
        serverInstance: "env-4711",
        configPath,
      },
      {
        makeEnvToolClient: (c) => new EnvToolClient(c, { spawn }),
        fetchFn,
      },
    );
    expect(exitCode).toBe(0);
  });

  // R504 C10 (M3): the reset was sent and only its answer was lost, so it may have landed. The
  // CLI's own timeout is the 30 s default, so this body fails at once after the headers instead
  // of stalling: the same lost-answer fact, through the same LeaseUnavailableError.
  test("C10: a lost ForceResetLease answer says the reset may have been applied", async () => {
    const dir = scratch("lethal-force-reset-lost-");
    const configPath = join(dir, "lethal.config.json");
    const configFile: LethalConfigFile = {
      bcdev: {
        mcpCommand: ["bun", "mcp"],
        company: "CRONUS",
        controlSymbolPath: "C:/lethal-control.app",
      },
      envTool: {
        toolPath: "tool.exe",
        envId: "env-4711",
        resolve: [
          { command: ["env", "get", "{envId}", "--json"], reads: { baseUrl: "url" } },
          {
            command: ["env", "users", "{envId}", "--json"],
            reads: { username: "u", password: "p" },
          },
        ],
        publish: { command: ["publish", "{envId}", "{appFile}"] },
        downloadSymbols: { command: ["env", "download-symbols", "{envId}"] },
      },
    };
    await writeFile(configPath, JSON.stringify(configFile), "utf8");
    const spawn = async (argv: readonly string[]) => {
      const line = argv.join(" ");
      if (line.includes("env get")) {
        return { exitCode: 0, stdout: '{"url":"https://host/env-4711"}', stderr: "" };
      }
      if (line.includes("env users")) {
        return { exitCode: 0, stdout: '{"u":"admin","p":"hunter2"}', stderr: "" };
      }
      return { exitCode: 0, stdout: "{}", stderr: "" };
    };
    const fetchFn = (async (url: unknown) => {
      const u = String(url);
      if (u.includes("LethALControl_HarnessInfo")) {
        return new Response(
          JSON.stringify({
            value: JSON.stringify({
              appId: CONTROL_APP_ID,
              semver: MIN_CONTROL_VERSION,
              protocolVersion: 2,
              serverGeneration: "d".repeat(32),
              databaseId: "f".repeat(32),
              workDate: "2026-11-19",
              tenantCountReachable: false,
              isolationModes: ["Codeunit"],
              testTypes: ["codeunit"],
            }),
          }),
          { status: 200 },
        );
      }
      if (u.includes("LethALControl_ForceResetLease")) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.error(new Error("socket closed mid-body"));
            },
          }),
          { status: 200 },
        );
      }
      throw new Error(`C10: unexpected URL ${u}`);
    }) as typeof fetch;
    const err = await forceResetLeaseFromCli(
      { mode: "force-reset-lease", server: "https://host", serverInstance: "env-4711", configPath },
      { makeEnvToolClient: (c) => new EnvToolClient(c, { spawn }), fetchFn },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String(err)).toContain("ForceResetLease may have been applied");
    expect(String(err)).toContain("socket closed mid-body");
  });

  /**
   * R506/R507: `forceResetLeaseFromCli` over an env-tool config (as C10), with HarnessInfo and
   * ForceResetLease answered by the given functions. Returns what it rejected with.
   */
  async function cliRejection(answers: {
    readonly harnessInfo?: () => Promise<Response>;
    readonly forceReset: () => Promise<Response>;
  }): Promise<unknown> {
    const dir = scratch("lethal-force-reset-r506-");
    const configPath = join(dir, "lethal.config.json");
    const configFile: LethalConfigFile = {
      bcdev: {
        mcpCommand: ["bun", "mcp"],
        company: "CRONUS",
        controlSymbolPath: "C:/lethal-control.app",
      },
      envTool: {
        toolPath: "tool.exe",
        envId: "env-4711",
        resolve: [
          { command: ["env", "get", "{envId}", "--json"], reads: { baseUrl: "url" } },
          {
            command: ["env", "users", "{envId}", "--json"],
            reads: { username: "u", password: "p" },
          },
        ],
        publish: { command: ["publish", "{envId}", "{appFile}"] },
        downloadSymbols: { command: ["env", "download-symbols", "{envId}"] },
      },
    };
    await writeFile(configPath, JSON.stringify(configFile), "utf8");
    const spawn = async (argv: readonly string[]) => {
      const line = argv.join(" ");
      if (line.includes("env get")) {
        return { exitCode: 0, stdout: '{"url":"https://host/env-4711"}', stderr: "" };
      }
      if (line.includes("env users")) {
        return { exitCode: 0, stdout: '{"u":"admin","p":"hunter2"}', stderr: "" };
      }
      return { exitCode: 0, stdout: "{}", stderr: "" };
    };
    const harnessInfo =
      answers.harnessInfo ??
      (async () =>
        new Response(
          JSON.stringify({
            value: JSON.stringify({
              appId: CONTROL_APP_ID,
              semver: MIN_CONTROL_VERSION,
              protocolVersion: 2,
              serverGeneration: "d".repeat(32),
              databaseId: "f".repeat(32),
              workDate: "2026-11-19",
              tenantCountReachable: false,
              isolationModes: ["Codeunit"],
              testTypes: ["codeunit"],
            }),
          }),
          { status: 200 },
        ));
    const fetchFn = (async (url: unknown) => {
      const u = String(url);
      if (u.includes("LethALControl_HarnessInfo")) return harnessInfo();
      if (u.includes("LethALControl_ForceResetLease")) return answers.forceReset();
      throw new Error(`cliRejection: unexpected URL ${u}`);
    }) as typeof fetch;
    return forceResetLeaseFromCli(
      { mode: "force-reset-lease", server: "https://host", serverInstance: "env-4711", configPath },
      { makeEnvToolClient: (c) => new EnvToolClient(c, { spawn }), fetchFn },
    ).catch((e: unknown) => e);
  }

  // R506 C10c (R-504 minor 3): only an error status proves the reset was not applied.
  test("C10c: an HTTP 500 from ForceResetLease says 'could not complete', never 'may have been applied'", async () => {
    const err = await cliRejection({
      forceReset: async () => new Response("boom", { status: 500 }),
    });
    expect(String(err)).toContain("could not complete the reset");
    expect(String(err)).not.toContain("may have been applied");
  });

  test("C10d: a non-abort connect error on ForceResetLease says it may have been applied", async () => {
    const err = await cliRejection({
      forceReset: async () => {
        throw new TypeError("connect ECONNRESET");
      },
    });
    expect(String(err)).toContain("ForceResetLease may have been applied");
    expect(String(err)).toContain("ECONNRESET");
  });

  test("C10e: a 2xx ForceResetLease answer with no reset boolean says it may have been applied", async () => {
    const err = await cliRejection({
      forceReset: async () =>
        new Response(JSON.stringify({ value: JSON.stringify({}) }), { status: 200 }),
    });
    expect(String(err)).toContain("ForceResetLease may have been applied");
  });

  describe("R1504: the printed clear-quarantine names the tier that was reset", () => {
    const bcdev = {
      mcpCommand: ["bun", "mcp"],
      server: "http://bc-host:7149",
      serverInstance: "BC",
      company: "CRONUS",
      username: "admin",
      password: "hunter2",
      packageCachePath: ".alpackages",
      controlSymbolPath: "c.app",
    };
    /** Resets as typed beside `config`, then runs the printed command on a store with a record for `recordFor`. */
    async function resetThenClear(
      typed: { server: string; serverInstance: string },
      config: Record<string, unknown>,
      recordFor: { server: string; serverInstance: string },
    ): Promise<{ next: string; cleared: boolean; resetUrl: string }> {
      const dir = scratch("lethal-force-reset-next-");
      const configPath = join(dir, "lethal.config.json");
      await writeFile(configPath, JSON.stringify({ bcdev: { ...bcdev, ...config } }), "utf8");
      const store = new QuarantineStore(join(dir, "quarantine"));
      const key = quarantineResourceKey(recordFor);
      await store.record({
        resourceKey: key,
        opKind: "test-run",
        detail: "prior strand",
        recordedAtIso: "2026-12-22T10:00:00.000Z",
      });
      let resetUrl = "";
      const fetchFn = (async (url: unknown) => {
        const u = String(url);
        const reset = u.includes("LethALControl_ForceResetLease");
        if (reset) resetUrl = u;
        const value = reset
          ? { reset: true, serverGeneration: "e".repeat(32), epoch: 3 }
          : {
              appId: CONTROL_APP_ID,
              semver: MIN_CONTROL_VERSION,
              protocolVersion: 2,
              serverGeneration: "d".repeat(32),
              databaseId: "f".repeat(32),
              workDate: "2026-11-19",
              tenantCountReachable: false,
              isolationModes: ["Codeunit"],
              testTypes: ["codeunit"],
            };
        return new Response(JSON.stringify({ value: JSON.stringify(value) }), { status: 200 });
      }) as typeof fetch;
      const lines: string[] = [];
      const log = spyOn(console, "log").mockImplementation((...a: unknown[]) => {
        lines.push(a.join(" "));
      });
      try {
        await forceResetLeaseFromCli(
          { mode: "force-reset-lease", ...typed, configPath },
          { fetchFn },
        );
        const next = lines.find((l) => l.includes("reset OK")) ?? "";
        const command = /`lethal (clear-quarantine [^`]+)`/.exec(next)?.[1];
        if (command === undefined) throw new Error(`no command printed: ${next}`);
        const parsed = parseCliConfig(command.split(" "));
        if (parsed.mode !== "clear-quarantine") throw new Error(`parsed as ${parsed.mode}`);
        await clearQuarantineFromCli(parsed, join(dir, "quarantine"));
        return { next, cleared: (await store.read(key)) === null, resetUrl };
      } finally {
        log.mockRestore();
      }
    }
    const HINT = "exact server text of the run's config";

    test("typed without the config's port: the command clears the run's record", async () => {
      for (const config of [{}, { baseUrl: "http://bc-host:7148/BC/", port: 7149 }]) {
        const r = await resetThenClear(
          { server: "http://bc-host", serverInstance: "BC" },
          config,
          bcdev,
        );
        expect(r.cleared).toBe(true);
        expect(r.next).not.toContain(HINT);
      }
    });

    test("another server than the config's: its record is neither cleared nor named", async () => {
      const r = await resetThenClear({ server: "http://other", serverInstance: "BC" }, {}, bcdev);
      expect(r.resetUrl).toContain("http://other:7048/");
      expect(r.cleared).toBe(false);
      expect(r.next).not.toContain("bc-host");
      expect(r.next).toContain("--server http://other --instance BC");
      expect(r.next).toContain(HINT);
    });

    test("another port or another instance is not the config's tier", async () => {
      for (const typed of [
        { server: "http://bc-host:7049", serverInstance: "BC" },
        { server: "http://bc-host:7149", serverInstance: "BC2" },
      ]) {
        const r = await resetThenClear(typed, {}, bcdev);
        expect(r.cleared).toBe(false);
        expect(r.next).toContain(`--server ${typed.server} --instance ${typed.serverInstance}`);
        expect(r.next).toContain(HINT);
      }
    });

    test("a baseUrl path that holds both instances is matched on the config's own instance", async () => {
      const r = await resetThenClear(
        { server: "http://bc-host", serverInstance: "BC2" },
        { baseUrl: "http://bc-host:7148/BC2/BC" },
        bcdev,
      );
      expect(r.cleared).toBe(false);
      expect(r.next).toContain("--server http://bc-host --instance BC2");
      expect(r.next).toContain(HINT);
    });
  });

  // R507 R8: a refused redirect on ForceResetLease stays the refusal itself, with the warning that
  // it was sent; a refusal on the HarnessInfo read before it passes through untouched.
  test("R8: a refusal on ForceResetLease is the refusal itself and says the reset may have been applied", async () => {
    const err = await cliRejection({
      forceReset: async () => {
        throw new UnfilteredExtensionsQueryError("refused: unfiltered extensions query R433");
      },
    });
    expect(err).toBeInstanceOf(UnfilteredExtensionsQueryError);
    expect(String(err)).toContain("may have been applied");
    expect(String(err)).toContain("refused: unfiltered extensions query R433");
  });

  test("R8: a refusal on the HarnessInfo read before it passes through without 'may have been applied'", async () => {
    const err = await cliRejection({
      harnessInfo: async () => {
        throw new UnfilteredExtensionsQueryError("refused: unfiltered extensions query R433");
      },
      forceReset: async () => {
        throw new Error("ForceResetLease must not be sent");
      },
    });
    expect(err).toBeInstanceOf(UnfilteredExtensionsQueryError);
    expect(String(err)).not.toContain("may have been applied");
    expect(String(err)).toContain("refused: unfiltered extensions query R433");
  });
});

// R654 removed the .NET al-runner's canary (R7/R8): `announceAlRunnerCanary` and
// `withAlRunnerCanary` went with it.

// ————————————————————————————————————————————————————————————————————————
/**
 * R111 — the ONE read-only env-tool resolution. Two commands used to carry ~50 near-identical
 * lines each, and the two copies had already drifted once (`packageCachePath`, which made
 * `lethal doctor` throw on configs `run` accepted).
 *
 * The property that matters is that a read-only caller can never provision or bill. These tests
 * assert it STRUCTURALLY — on the config the client is handed, not just on what got spawned —
 * because a spawn assertion only proves what today's code does, while a config with no `publish`
 * block cannot grow a publish call at all.
 */
describe("prepareBcdevReadOnly — R111", () => {
  function envToolCfg(): LethalConfigFile {
    return {
      bcdev: {
        mcpCommand: ["bun", "mcp"],
        company: "CRONUS",
        controlSymbolPath: "c.app",
      } as unknown as BcDevConfigSection,
      envTool: {
        toolPath: "tool.exe",
        envId: "env-4711",
        resolve: [
          { command: ["env", "get", "{envId}", "--json"], reads: { baseUrl: "url" } },
          {
            command: ["env", "users", "{envId}", "--json"],
            reads: { username: "u", password: "p" },
          },
        ],
        publish: { command: ["publish", "{envId}", "{appFile}"] },
        createEnv: { command: ["env", "create"] },
        startEnv: { command: ["env", "start", "{envId}"] },
        deleteEnv: { command: ["env", "delete", "{envId}"] },
        downloadSymbols: { command: ["env", "download-symbols", "{envId}"] },
      },
    };
  }

  function spawnStub(spawned: string[]) {
    return async (argv: readonly string[]) => {
      const line = argv.join(" ");
      spawned.push(line);
      if (line.includes("env get")) {
        return { exitCode: 0, stdout: '{"url":"https://host/env-4711"}', stderr: "" };
      }
      if (line.includes("env users")) {
        return { exitCode: 0, stdout: '{"u":"admin","p":"hunter2"}', stderr: "" };
      }
      return { exitCode: 0, stdout: "{}", stderr: "" };
    };
  }

  test("readOnlyEnvConfig strips every MUTATING block and keeps everything else", () => {
    const full = envToolCfg().envTool;
    if (full === undefined) throw new Error("fixture has no envTool section");
    const stripped = readOnlyEnvConfig(full as EnvToolConfigSection);
    expect(stripped.publish).toBeUndefined();
    expect(stripped.createEnv).toBeUndefined();
    expect(stripped.startEnv).toBeUndefined();
    expect(stripped.deleteEnv).toBeUndefined();
    expect(stripped.downloadSymbols).toBeUndefined();
    expect(stripped.readyWhen).toBeUndefined();
    // Everything a resolve still needs survives — a strip that took `toolPath` or `resolve` with
    // it would make every read-only command fail rather than be safe.
    expect(stripped.toolPath).toBe("tool.exe");
    expect(stripped.envId).toBe("env-4711");
    expect(stripped.resolve).toHaveLength(2);
  });

  test("the CLIENT is built from the stripped config — the boundary is data, not a comment", async () => {
    // The structural half. A spawn assertion says what today's code does; this says what a future
    // edit inside the helper COULD do, which is the property the row asked to make structural.
    const seen: EnvToolConfigSection[] = [];
    const spawned: string[] = [];
    await prepareBcdevReadOnly(envToolCfg(), {
      runId: "doctor",
      makeEnvToolClient: (c) => {
        seen.push(c);
        return new EnvToolClient(c, { spawn: spawnStub(spawned) });
      },
    }).bcdev();
    expect(seen).toHaveLength(1);
    const handed = seen[0];
    expect(handed?.publish).toBeUndefined();
    expect(handed?.createEnv).toBeUndefined();
    expect(handed?.startEnv).toBeUndefined();
    expect(handed?.deleteEnv).toBeUndefined();
    expect(handed?.downloadSymbols).toBeUndefined();
  });

  test("spawns ONLY the resolve blocks", async () => {
    const spawned: string[] = [];
    await prepareBcdevReadOnly(envToolCfg(), {
      runId: "doctor",
      makeEnvToolClient: (c) => new EnvToolClient(c, { spawn: spawnStub(spawned) }),
    }).bcdev();
    expect(spawned).toEqual([
      "tool.exe env get env-4711 --json",
      "tool.exe env users env-4711 --json",
    ]);
  });

  test("memoizes: two consumers of the resolution spawn the tool once", async () => {
    // `runDoctor` runs several checks concurrently and each needs the resolved identity.
    const spawned: string[] = [];
    const r = prepareBcdevReadOnly(envToolCfg(), {
      runId: "doctor",
      makeEnvToolClient: (c) => new EnvToolClient(c, { spawn: spawnStub(spawned) }),
    });
    await Promise.all([r.resolved(), r.bcdev(), r.resolved()]);
    expect(spawned).toHaveLength(2); // the two resolve blocks, once each
  });

  test("carries the caller's runId into placeholder substitution", async () => {
    // The ONE thing the two callers differ in, so a tool that names things after `{runId}` can
    // tell a diagnostic probe from a recovery.
    const cfg = envToolCfg();
    const withRunId: LethalConfigFile = {
      ...cfg,
      envTool: {
        ...(cfg.envTool as EnvToolConfigSection),
        resolve: [
          {
            command: ["env", "get", "{envId}", "--tag", "{runId}", "--json"],
            reads: { baseUrl: "url" },
          },
          {
            command: ["env", "users", "{envId}", "--json"],
            reads: { username: "u", password: "p" },
          },
        ],
      },
    };
    const spawned: string[] = [];
    await prepareBcdevReadOnly(withRunId, {
      runId: "force-reset-lease",
      makeEnvToolClient: (c) => new EnvToolClient(c, { spawn: spawnStub(spawned) }),
    }).bcdev();
    expect(spawned[0]).toContain("--tag force-reset-lease");
  });

  test("force-reset-lease reaches the tool through the STRIPPED config too", async () => {
    // The call site, not the helper: `resolveForceResetLeaseConfig` delegating is what makes the
    // boundary real for that command, and asserting it here is what would catch a future rewrite
    // that quietly went back to building its own client.
    const seen: EnvToolConfigSection[] = [];
    const spawned: string[] = [];
    await resolveForceResetLeaseConfig(envToolCfg(), {
      makeEnvToolClient: (c) => {
        seen.push(c);
        return new EnvToolClient(c, { spawn: spawnStub(spawned) });
      },
    });
    expect(seen[0]?.publish).toBeUndefined();
    expect(seen[0]?.downloadSymbols).toBeUndefined();
  });
});

describe("exitCodeForReport (R190)", () => {
  const report = (over: { quarantined?: unknown; caveats?: readonly string[] }) => ({
    ...(over.quarantined !== undefined ? { quarantined: over.quarantined as never } : {}),
    validity: { caveats: over.caveats ?? [] },
  });
  test("a completed run exits 0, whatever its score", () => {
    expect(exitCodeForReport(report({ caveats: ["narrowed", "baseline-red"] }))).toBe(0);
  });
  test("a run that measured nothing exits 4", () => {
    expect(exitCodeForReport(report({ caveats: ["narrowed", "all-errors"] }))).toBe(
      NOTHING_SCORED_EXIT_CODE,
    );
  });
  test("a quarantined run exits 3, and quarantine wins over nothing-scored", () => {
    expect(exitCodeForReport(report({ quarantined: { reason: "x" } }))).toBe(QUARANTINED_EXIT_CODE);
    expect(
      exitCodeForReport(report({ quarantined: { reason: "x" }, caveats: ["all-errors"] })),
    ).toBe(QUARANTINED_EXIT_CODE);
  });
  test("the two codes are distinct from each other and from the plain error exit", () => {
    expect(new Set([0, 1, QUARANTINED_EXIT_CODE, NOTHING_SCORED_EXIT_CODE]).size).toBe(4);
  });
});

describe("issue #21: --dry-run needs no config file", () => {
  test("parse marks an explicit --config, and only then", () => {
    expect(parseCliConfig(["run", "--project", "p", "--dry-run"])).not.toHaveProperty(
      "configExplicit",
    );
    expect(
      parseCliConfig(["run", "--project", "p", "--dry-run", "--config", "c.json"]),
    ).toMatchObject({ configPath: "c.json", configExplicit: true });
  });
  test("an absent DEFAULTED config is no config; an absent explicit one still throws", async () => {
    const dir = scratch("lethal-dry-");
    const path = join(dir, "lethal.config.json");
    expect(await loadDryRunConfig(path, false)).toBeUndefined();
    await expect(loadDryRunConfig(path, true)).rejects.toThrow("cannot read config file");
  });
  test("a present but invalid config throws even when defaulted", async () => {
    const dir = scratch("lethal-dry-");
    const path = join(dir, "lethal.config.json");
    await writeFile(path, "{ not json");
    await expect(loadDryRunConfig(path, false)).rejects.toThrow("not valid JSON");
  });
});

describe("issue #22: the restore notice names the version to beat", () => {
  test("the stamp and the smallest version above it", () => {
    const n = restoreNotice("30.0.20721.13876");
    expect(n).toContain("30.0.20721.13876");
    expect(n).toContain("30.0.20721.13877");
    expect(n).toContain("republish your test app");
  });
});
// C02-06 fix round 1: the config's preprocessor symbols reach runSession from the CLI, so the
// report names them and the recorded target source hash covers them. Driven through the REAL
// runFromCli and runSession; only the backend is a fake (no deploy, every test passes).
describe("runFromCli: preprocessorSymbols reach the session (C02-06)", () => {
  // R654: the local-runner fake is al-runner-v3 (was the retired .NET al-runner).
  class PassingBackend implements ExecutionBackend {
    capabilities(): BackendCapabilities {
      return {
        coverage: "none",
        deploy: "none",
        isolation: "session",
        kind: "al-runner-v3",
        authoritative: false,
      };
    }
    async runnerBuild(): Promise<{ version: string; binarySha256: string }> {
      return { version: "alrunner 3.0.0-test", binarySha256: "b".repeat(64) };
    }
    async status(): Promise<BackendStatus> {
      return { ok: true, details: "fake" };
    }
    async deploy(): Promise<CompiledArtifact | null> {
      return null;
    }
    async compileCheck(): Promise<void> {}
    async activate(): Promise<void> {}
    async run(ref: TestMethodRef): Promise<TestVerdict> {
      return { ref, outcome: "pass", durationMs: 1 };
    }
  }

  test("the config's preprocessorSymbols reach the report and the recorded source hash", async () => {
    const root = scratch("lethal-cli-symbols-");
    const projectDir = join(root, "app");
    const testDir = join(root, "tests");
    await mkdir(projectDir, { recursive: true });
    await mkdir(testDir, { recursive: true });
    await writeFile(
      join(projectDir, "app.json"),
      JSON.stringify({
        id: "0f2b7c5e-4d3a-4917-8a1c-3b4a8d9f1027",
        name: "Symbols Fixture",
        publisher: "LethAL",
        version: "1.0.0.0",
        idRanges: [{ from: 79000, to: 79199 }],
      }),
    );
    await writeFile(
      join(projectDir, "Logic.Codeunit.al"),
      `codeunit 79000 "Sandbox Logic"
{
    procedure IsOverBudget(Amount: Decimal; Budget: Decimal): Boolean
    begin
        exit(Amount > Budget);
    end;
}
`,
    );
    await writeFile(
      join(testDir, "app.json"),
      JSON.stringify({ name: "Run Verify Tests", publisher: "LethAL", version: "1.0.0.0" }),
    );
    await writeFile(
      join(testDir, "Tests.Codeunit.al"),
      `codeunit 79100 "Sandbox Tests"
{
    Subtype = Test;

    [Test]
    procedure OverBudgetDetected()
    begin
    end;
}
`,
    );
    const configPath = join(root, "lethal.config.json");
    await writeFile(configPath, JSON.stringify({ preprocessorSymbols: ["X"] }));
    const dbPath = testDbPath("lethal.sqlite");
    const parsed: RunCliConfig = {
      mode: "run",
      projectDir,
      testDir,
      backendKind: "al-runner-v3",
      dbPath,
      configPath,
      skipKnownSurvivors: false,
      workers: 1,
      keepEnv: false,
      allowExpiringEnv: false,
    };
    const report = await runFromCli(parsed, {
      validateSelectorIdsForProject: async () => {},
      buildBackend: async () => new PassingBackend(),
    });
    expect(report.preprocessorSymbols).toEqual(["X"]);
    const store = new ResultsStore(dbPath);
    const row = store.db.query("SELECT source_sha256 FROM runs").get() as {
      source_sha256: string | null;
    };
    store.close();
    expect(row.source_sha256).toBe(await hashTargetSource(projectDir, ["X"]));
    // And it is not the hash without the symbol, so the symbol is what is being compared.
    expect(row.source_sha256).not.toBe(await hashTargetSource(projectDir, []));
  });

  // R1468: the default known hangs read the run's own store when the backend is built. That must be before this run
  // opens the store, so its last finished run is the earlier one and nothing of this run's stands in the way.
  test("R1468: when the backend is built, the own store's earlier finished run is readable", async () => {
    const root = scratch("lethal-cli-own-store-");
    const projectDir = join(root, "app");
    const testDir = join(root, "tests");
    await mkdir(projectDir, { recursive: true });
    await mkdir(testDir, { recursive: true });
    await writeFile(
      join(projectDir, "app.json"),
      JSON.stringify({
        id: "0f2b7c5e-4d3a-4917-8a1c-3b4a8d9f1027",
        name: "Own Store Fixture",
        publisher: "LethAL",
        version: "1.0.0.0",
        idRanges: [{ from: 79000, to: 79199 }],
      }),
    );
    await writeFile(
      join(projectDir, "Logic.Codeunit.al"),
      `codeunit 79000 "Sandbox Logic"
{
    procedure IsOverBudget(Amount: Decimal; Budget: Decimal): Boolean
    begin
        exit(Amount > Budget);
    end;
}
`,
    );
    await writeFile(
      join(testDir, "app.json"),
      JSON.stringify({ name: "Own Store Tests", publisher: "LethAL", version: "1.0.0.0" }),
    );
    await writeFile(
      join(testDir, "Tests.Codeunit.al"),
      `codeunit 79100 "Sandbox Tests"
{
    Subtype = Test;

    [Test]
    procedure OverBudgetDetected()
    begin
    end;
}
`,
    );
    const configPath = join(root, "lethal.config.json");
    await writeFile(configPath, JSON.stringify({}));
    const dbPath = testDbPath("lethal.sqlite");
    const parsed: RunCliConfig = {
      mode: "run",
      projectDir,
      testDir,
      backendKind: "al-runner-v3",
      dbPath,
      configPath,
      skipKnownSurvivors: false,
      workers: 1,
      keepEnv: false,
      allowExpiringEnv: false,
    };
    const seen: ReturnType<typeof readOwnStoreHangs>[] = [];
    const build = async (p: { readonly dbPath?: string }) => {
      if (p.dbPath !== undefined) seen.push(readOwnStoreHangs(p.dbPath));
      return new PassingBackend();
    };
    await runFromCli(parsed, {
      validateSelectorIdsForProject: async () => {},
      buildBackend: build,
    });
    await runFromCli(parsed, {
      validateSelectorIdsForProject: async () => {},
      buildBackend: build,
    });
    const store = new ResultsStore(dbPath);
    const runs = store.db.query("SELECT id FROM runs ORDER BY id").all() as { id: number }[];
    store.close();
    expect(runs).toHaveLength(2);
    // The first run: no store yet. The second: the first run, finished, read without a line.
    expect(seen.map((s) => [s.hangs?.runId, s.line === undefined])).toEqual([
      [undefined, false],
      [runs[0]?.id, true],
    ]);
  });

  // PR-42: the bcdev section's `stopHungSessions: true` turns the stop on for the backend AND the
  // session (report caveat, resume), as the flag does; absent or false, or on another backend, not.
  test("PR-42: a bcdev section's stopHungSessions reaches the backend and the session", async () => {
    const bcdev = {
      mcpCommand: ["bc-dev-mcp"],
      server: "http://bc:7049",
      serverInstance: "BC",
      company: "CRONUS",
      username: "u",
      password: "p",
      packageCachePath: "/x/symbols",
      controlSymbolPath: "/x/control.app",
    };
    const seen = async (
      backendKind: RunCliConfig["backendKind"],
      stop: boolean | undefined,
      flag: boolean,
      envTool = false,
    ): Promise<[boolean | undefined, boolean | undefined]> => {
      const root = scratch("lethal-cli-stop-");
      const projectDir = join(root, "app");
      const testDir = join(root, "tests");
      await mkdir(projectDir, { recursive: true });
      await mkdir(testDir, { recursive: true });
      await writeFile(
        join(projectDir, "app.json"),
        JSON.stringify({
          id: "0f2b7c5e-4d3a-4917-8a1c-3b4a8d9f1027",
          name: "Stop Fixture",
          publisher: "LethAL",
          version: "1.0.0.0",
          idRanges: [{ from: 79000, to: 79199 }],
        }),
      );
      await writeFile(
        join(testDir, "app.json"),
        JSON.stringify({ name: "Stop Tests", publisher: "LethAL", version: "1.0.0.0" }),
      );
      const configPath = join(root, "lethal.config.json");
      await writeFile(
        configPath,
        JSON.stringify({
          bcdev: { ...bcdev, ...(stop !== undefined ? { stopHungSessions: stop } : {}) },
          ...(envTool
            ? { envTool: { toolPath: "tool.exe", publish: { command: ["publish"] } } }
            : {}),
        }),
      );
      const parsed: RunCliConfig = {
        mode: "run",
        projectDir,
        testDir,
        backendKind,
        dbPath: testDbPath("lethal.sqlite"),
        configPath,
        skipKnownSurvivors: false,
        workers: 1,
        keepEnv: false,
        allowExpiringEnv: false,
        ...(flag ? { stopHungSessions: true } : {}),
      };
      let backendSaw: boolean | undefined;
      let sessionSaw: boolean | undefined;
      const sentinel = new Error("PR-42 sentinel");
      await expect(
        runFromCli(parsed, {
          validateSelectorIdsForProject: async () => {},
          // the environment tool is never started; the config passes through unchanged
          resolveEnvToolSession: async (_p, cfg) => ({ effectiveConfig: cfg }),
          buildBackend: async (p) => {
            backendSaw = p.stopHungSessions;
            return new PassingBackend();
          },
          runSession: async (cfg) => {
            sessionSaw = cfg.stopHungSessions;
            throw sentinel;
          },
        }),
      ).rejects.toBe(sentinel);
      return [backendSaw, sessionSaw];
    };
    expect(await seen("bcdev", true, false)).toEqual([true, true]);
    expect(await seen("bcdev", undefined, false)).toEqual([undefined, undefined]);
    expect(await seen("bcdev", false, false)).toEqual([undefined, undefined]);
    // the flag still turns it on with the config saying false
    expect(await seen("bcdev", false, true)).toEqual([true, true]);
    // another backend ignores the bcdev section
    expect(await seen("al-runner-v3", true, false)).toEqual([undefined, undefined]);
    // an envTool config provisions another environment: the section's yes does not reach it
    expect(await seen("bcdev", true, false, true)).toEqual([undefined, undefined]);
  });

  // PR-100: `lethal run` folds its own events and prints the TIMING section once, on stderr, at the end.
  test("PR-100: run prints the TIMING section once at the end; partial when the run did not finish", async () => {
    const root = scratch("lethal-cli-pr100-");
    const projectDir = join(root, "app");
    const testDir = join(root, "tests");
    await mkdir(projectDir, { recursive: true });
    await mkdir(testDir, { recursive: true });
    await writeFile(
      join(projectDir, "app.json"),
      JSON.stringify({
        id: "0f2b7c5e-4d3a-4917-8a1c-3b4a8d9f1027",
        name: "Timing Fixture",
        publisher: "LethAL",
        version: "1.0.0.0",
        idRanges: [{ from: 79000, to: 79199 }],
      }),
    );
    await writeFile(
      join(testDir, "app.json"),
      JSON.stringify({ name: "Timing Tests", publisher: "LethAL", version: "1.0.0.0" }),
    );
    const configPath = join(root, "lethal.config.json");
    await writeFile(configPath, JSON.stringify({}));
    const parsed: RunCliConfig = {
      mode: "run",
      projectDir,
      testDir,
      backendKind: "al-runner-v3",
      dbPath: join(root, "lethal.sqlite"),
      configPath,
      skipKnownSurvivors: false,
      workers: 1,
      keepEnv: false,
      allowExpiringEnv: false,
    };
    const canned = { validity: { caveats: [] }, mutants: [] } as unknown as SessionReport;
    const scoredEvent = (id: string) => ({
      type: "mutant-scored",
      verdict: "killed",
      batchIndex: 0,
      mutant: { mutantId: id },
    });
    /** Runs `lethal run` with a fake session per attempt; returns what reached stderr, and how it ended. */
    const drive = async (
      attempts: ((send: (e: Record<string, unknown>) => void) => SessionReport)[],
    ): Promise<{ written: string[]; outcome: "returned" | Error }> => {
      const written: string[] = [];
      const spy = spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
        written.push(String(chunk));
        return true;
      }) as typeof process.stderr.write);
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      let n = 0;
      try {
        await runFromCli(parsed, {
          validateSelectorIdsForProject: async () => {},
          resolveEnvToolSession: async (_p, cfg) => ({ effectiveConfig: cfg }),
          buildBackend: async () => new PassingBackend(),
          runSession: async (cfg) => {
            const send = (e: Record<string, unknown>) => {
              // As the real emitter does: a subscriber that throws costs the others nothing.
              for (const s of cfg.emit ?? []) {
                try {
                  s(e as unknown as RunEvent);
                } catch {}
              }
            };
            const run = attempts[n++];
            if (run === undefined) throw new Error("more attempts than the test scripted");
            return run(send);
          },
        });
        return { written, outcome: "returned" };
      } catch (err) {
        return { written, outcome: err instanceof Error ? err : new Error(String(err)) };
      } finally {
        spy.mockRestore();
        warn.mockRestore();
      }
    };
    const timingOf = (w: string[]) => w.filter((x) => x.startsWith("TIMING"));
    const finishedRun = (send: (e: Record<string, unknown>) => void) => {
      send({ type: "phase-left", phase: "mutants", elapsedMs: 8000 });
      send(scoredEvent("M1"));
      send(scoredEvent("M2"));
      send({ type: "session-finished", elapsedMs: 1 });
      return canned;
    };
    const FINISHED_TEXT =
      "TIMING\n  phases: mutants 8.0 s\n  per covered mutant: 4.00 s (2 scored with coverage over the mutants phase)\n";

    // the normal return path
    const normal = await drive([finishedRun]);
    expect(normal.outcome).toBe("returned");
    expect(timingOf(normal.written)).toEqual([FINISHED_TEXT]);

    // a run that threw before it finished: partial, and the run's own error is what comes out
    const sentinel = new Error("PR-100 sentinel");
    const threw = await drive([
      (send) => {
        send({ type: "phase-left", phase: "mutants", elapsedMs: 8000 });
        throw sentinel;
      },
    ]);
    expect(threw.outcome).toBe(sentinel);
    const partial = timingOf(threw.written);
    expect(partial).toHaveLength(1);
    expect(partial[0]?.startsWith("TIMING (partial: the run did not finish)")).toBe(true);

    // R786's one-shot retry: ONE section, from the attempt that stood (the dropped attempt is not in it)
    const fallback = await drive([
      (send) => {
        send({ type: "phase-left", phase: "mutants", elapsedMs: 1000 });
        throw new AlRunnerV3ServeFallbackWarmupError("Codeunit1.T", "Company");
      },
      finishedRun,
    ]);
    expect(fallback.outcome).toBe("returned");
    expect(timingOf(fallback.written)).toEqual([FINISHED_TEXT]);

    // a throw inside the fold costs one stderr line and neither the run's report nor its error
    const broken = await drive([
      (send) => {
        send({ type: "mutant-scored", verdict: "killed" }); // no `mutant`: the fold throws
        send({ type: "session-finished", elapsedMs: 1 });
        return canned;
      },
    ]);
    expect(broken.outcome).toBe("returned");
    expect(timingOf(broken.written)).toEqual([]);
    expect(
      broken.written.filter((x) => x.includes("the TIMING section could not be written")),
    ).toHaveLength(1);
  });

  // R214: the same project, with a `#if X` arm. The config's symbols decide which arm is mutated.
  const R214_LOGIC = `codeunit 79000 "Sandbox Logic"
{
    procedure IsOverBudget(Amount: Decimal; Budget: Decimal): Boolean
    begin
#if X
        exit(Amount > Budget);
#else
        exit(Amount >= Budget);
#endif
    end;
}
`;
  async function r214Project(): Promise<{ root: string; projectDir: string; testDir: string }> {
    const root = scratch("lethal-cli-r214-");
    const projectDir = join(root, "app");
    const testDir = join(root, "tests");
    await mkdir(projectDir, { recursive: true });
    await mkdir(testDir, { recursive: true });
    await writeFile(
      join(projectDir, "app.json"),
      JSON.stringify({
        id: "0f2b7c5e-4d3a-4917-8a1c-3b4a8d9f1027",
        name: "Symbols Fixture",
        publisher: "LethAL",
        version: "1.0.0.0",
        idRanges: [{ from: 79000, to: 79199 }],
      }),
    );
    await writeFile(join(projectDir, "Logic.Codeunit.al"), R214_LOGIC);
    await writeFile(
      join(testDir, "Tests.Codeunit.al"),
      `codeunit 79100 "Sandbox Tests"
{
    Subtype = Test;

    [Test]
    procedure OverBudgetDetected()
    begin
    end;
}
`,
    );
    return { root, projectDir, testDir };
  }

  test("R214: the config's symbols decide which #if arm the session mutates", async () => {
    const { root, projectDir, testDir } = await r214Project();
    const configPath = join(root, "lethal.config.json");
    await writeFile(configPath, JSON.stringify({ preprocessorSymbols: ["X"] }));
    const parsed: RunCliConfig = {
      mode: "run",
      projectDir,
      testDir,
      backendKind: "al-runner-v3",
      dbPath: testDbPath("lethal.sqlite"),
      configPath,
      skipKnownSurvivors: false,
      workers: 1,
      keepEnv: false,
      allowExpiringEnv: false,
    };
    const report = await runFromCli(parsed, {
      validateSelectorIdsForProject: async () => {},
      buildBackend: async () => new PassingBackend(),
    });
    expect(report.mutants.some((m) => m.line === 6)).toBe(true);
    expect(report.mutants.some((m) => m.line === 8)).toBe(false);
  });

  test("R214: --dry-run counts the sites of the build the config names", async () => {
    const { root, projectDir } = await r214Project();
    const paths = { dbPath: testDbPath("lethal.sqlite"), configPath: join(root, "none.json") };
    const outPath = join(root, "dry-run.json");
    const printed: string[] = [];
    const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      printed.push(args.map(String).join(" "));
    });
    try {
      await printDryRun(projectDir, undefined, { ...paths, outPath, preprocessorSymbols: ["X"] });
    } finally {
      log.mockRestore();
    }
    const count = Number(/(\d+) mutant site\(s\)/.exec(printed.join("\n"))?.[1]);
    const sitesWith = async (symbols: readonly string[]) =>
      (await generateMutationSet(projectDir, { preprocessorSymbols: symbols })).files.reduce(
        (n, f) => n + f.specs.length,
        0,
      );
    expect(count).toBe(await sitesWith(["X"]));
    // The two arms hold the same number of sites (measured: 3 and 3), so the count alone cannot
    // tell the builds apart. The listing's lines can: the X arm is line 6, the #else arm line 8.
    const listing = JSON.parse(await readFile(outPath, "utf8")) as {
      batches: { sites: { line: number }[] }[];
    };
    const lines = new Set(listing.batches.flatMap((b) => b.sites.map((x) => x.line)));
    expect(lines.has(6)).toBe(true);
    expect(lines.has(8)).toBe(false);
  });

  test("PR-84: --dry-run with --only above the site limit says the limit counts sites", async () => {
    const { root, projectDir } = await r214Project();
    const body = Array.from({ length: 700 }, (_, i) => `        exit(Amount > Budget + ${i});`);
    await writeFile(
      join(projectDir, "Logic.Codeunit.al"),
      `codeunit 79000 "Sandbox Logic"
{
    procedure IsOverBudget(Amount: Decimal; Budget: Decimal): Boolean
    begin
${body.join("\n")}
    end;
}
`,
    );
    const paths = { dbPath: testDbPath("lethal.sqlite"), configPath: join(root, "none.json") };
    const printed: string[] = [];
    const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      printed.push(args.map(String).join(" "));
    });
    try {
      await printDryRun(projectDir, ["Logic.Codeunit.al"], {
        ...paths,
        outPath: join(root, "dry-run.json"),
      });
    } finally {
      log.mockRestore();
    }
    expect(printed.join("\n")).toContain("counts mutation SITES");
  });

  test("R205: --dry-run lists the source snapshot, not an edit made after it", async () => {
    const { root, projectDir } = await r214Project();
    const snapshot = await readTargetSource(projectDir);
    const logic = join(projectDir, "Logic.Codeunit.al");
    await writeFile(logic, `\n\n\n${await readFile(logic, "utf8")}`);
    const listingOf = async (source?: ReadonlyMap<string, Buffer>) => {
      const outPath = join(root, `dry-run-${source === undefined ? "disk" : "snap"}.json`);
      const log = spyOn(console, "log").mockImplementation(() => {});
      try {
        await printDryRun(projectDir, undefined, {
          dbPath: testDbPath("lethal.sqlite"),
          configPath: join(root, "none.json"),
          outPath,
          preprocessorSymbols: ["X"],
          ...(source !== undefined ? { source } : {}),
        });
      } finally {
        log.mockRestore();
      }
      const listing = JSON.parse(await readFile(outPath, "utf8")) as {
        batches: { sites: { line: number }[] }[];
      };
      return new Set(listing.batches.flatMap((b) => b.sites.map((x) => x.line)));
    };
    const pinned = await listingOf(snapshot);
    expect(pinned.has(6)).toBe(true);
    expect(pinned.has(9)).toBe(false);
    expect((await listingOf()).has(9)).toBe(true); // the disk really moved
  });

  // R205: `main`'s dry-run branch must hand its snapshot to the listing. A FOLDER named `*.al` is
  // not in the snapshot (it holds files only), but a disk enumeration lists it and then fails to
  // read it, so the real CLI succeeds only when the snapshot reaches `printDryRun`.
  test("R205: `lethal run --dry-run` lists from its snapshot, not a fresh disk walk", async () => {
    const { root, projectDir } = await r214Project();
    await mkdir(join(projectDir, "Folder.al"));
    const configPath = join(root, "lethal.config.json");
    await writeFile(configPath, "{}");
    const outPath = join(root, "dry-run.json");
    const cli = join(import.meta.dir, "..", "src", "cli.ts");
    const proc = Bun.spawn(
      [
        "bun",
        cli,
        "run",
        "--project",
        projectDir,
        "--dry-run",
        "--config",
        configPath,
        "--db",
        testDbPath("lethal.sqlite"),
        "--out",
        outPath,
      ],
      { stdout: "pipe", stderr: "pipe", env: process.env },
    );
    const stderr = await new Response(proc.stderr).text();
    expect(`${await proc.exited} ${stderr}`).toStartWith("0 ");
    const listing = JSON.parse(await readFile(outPath, "utf8")) as { files: number };
    expect(listing.files).toBe(1);
  }, 60_000);

  // The R214 dry-run test calls printDryRun directly, so it cannot see main() drop the config's symbols on
  // the way. This one runs the real CLI as a subprocess, which is the only way to reach main().
  test("R214: `lethal run --dry-run --config` lists the arm the config's symbols build", async () => {
    const { root, projectDir } = await r214Project();
    const configPath = join(root, "lethal.config.json");
    await writeFile(configPath, JSON.stringify({ preprocessorSymbols: ["X"] }));
    const outPath = join(root, "dry-run.json");
    const cli = join(import.meta.dir, "..", "src", "cli.ts");
    const proc = Bun.spawn(
      [
        "bun",
        cli,
        "run",
        "--project",
        projectDir,
        "--dry-run",
        "--config",
        configPath,
        "--db",
        testDbPath("lethal.sqlite"),
        "--out",
        outPath,
      ],
      { stdout: "pipe", stderr: "pipe", env: process.env },
    );
    const stderr = await new Response(proc.stderr).text();
    expect(await proc.exited).toBe(0);
    expect(stderr).toContain("(symbols: X)");
    const listing = JSON.parse(await readFile(outPath, "utf8")) as {
      batches: { sites: { line: number }[] }[];
    };
    const lines = new Set(listing.batches.flatMap((b) => b.sites.map((x) => x.line)));
    expect(lines.has(6)).toBe(true);
    expect(lines.has(8)).toBe(false);
  }, 60_000);
});

// R358 review C1, then R360: a clean `lethal run` removes its scratch folder, and `lethal verify`
// reads the installed batch's files from the store (step 3d's bundle). Driven through the REAL
// runFromCli, runSession and verifyFromCli against one store; only the backends are fakes. The
// verify fake stops at `compileTestApp`, the first backend call after `loadInstalledArtifact`, so
// reaching it with the folder already gone proves verify read the stored files.
describe("lethal run then lethal verify on one store (R358)", () => {
  // R654: the local-runner fake is al-runner-v3 (was the retired .NET al-runner).
  class DeployingBackend implements ExecutionBackend {
    capabilities(): BackendCapabilities {
      return {
        coverage: "none",
        deploy: "publish",
        isolation: "session",
        kind: "al-runner-v3",
        authoritative: false,
      };
    }
    async runnerBuild(): Promise<{ version: string; binarySha256: string }> {
      return { version: "alrunner 3.0.0-test", binarySha256: "b".repeat(64) };
    }
    async status(): Promise<BackendStatus> {
      return { ok: true, details: "fake" };
    }
    async deploy(dir: string): Promise<CompiledArtifact | null> {
      const appManifest = JSON.parse(await readFile(join(dir, "app.json"), "utf8")) as {
        id: string;
        version: string;
      };
      const mutantManifest = JSON.parse(
        await readFile(join(dir, "mutant-manifest.json"), "utf8"),
      ) as CompiledArtifact["mutantManifest"];
      const appPath = join(dir, "fake.app");
      await writeFile(appPath, mutantManifest.artifactId);
      return {
        artifactId: mutantManifest.artifactId,
        appId: appManifest.id,
        appVersion: appManifest.version,
        appPath,
        sha256: Bun.SHA256.hash(new TextEncoder().encode(mutantManifest.artifactId), "hex"),
        mutantManifest,
        appManifest: appManifest as unknown as Record<string, unknown>,
      };
    }
    async compileCheck(): Promise<void> {}
    async activate(): Promise<void> {}
    async run(ref: TestMethodRef): Promise<TestVerdict> {
      return { ref, outcome: "pass", durationMs: 1 };
    }
  }

  // R261: the app's idRanges EXCLUDE the default selector ids (79197..79199), so the run needs the
  // --selector-id overrides below, exactly the case verify used to fail on.
  const OVERRIDES: SelectorConfig = { selectorId: 79050, controlId: 79051, tableId: 79052 };

  /** `lethal-XXXXXX` run folders in this test process's private temp folder (the R358 preload). */
  const runFolders = () =>
    new Set(readdirSync(tmpdir()).filter((e) => /^lethal-[A-Za-z0-9]{6}$/.test(e)));

  async function runThenArtifact(backend: ExecutionBackend = new DeployingBackend()) {
    const root = scratch("lethal-run-verify-");
    const projectDir = join(root, "app");
    const testDir = join(root, "tests");
    await mkdir(projectDir, { recursive: true });
    await mkdir(testDir, { recursive: true });
    await writeFile(
      join(projectDir, "app.json"),
      JSON.stringify({
        id: "0f2b7c5e-4d3a-4917-8a1c-3b4a8d9f1027",
        name: "Run Verify Fixture",
        publisher: "LethAL",
        version: "1.0.0.0",
        idRanges: [{ from: 79000, to: 79099 }],
      }),
    );
    await writeFile(
      join(projectDir, "Logic.Codeunit.al"),
      `codeunit 79000 "Sandbox Logic"
{
    procedure IsOverBudget(Amount: Decimal; Budget: Decimal): Boolean
    begin
        exit(Amount > Budget);
    end;
}
`,
    );
    await writeFile(
      join(testDir, "app.json"),
      JSON.stringify({ name: "Run Verify Tests", publisher: "LethAL", version: "1.0.0.0" }),
    );
    await writeFile(
      join(testDir, "Tests.Codeunit.al"),
      `codeunit 79100 "Sandbox Tests"
{
    Subtype = Test;

    [Test]
    procedure OverBudgetDetected()
    begin
    end;
}
`,
    );
    const configPath = join(root, "lethal.config.json");
    const bcdev = {
      mcpCommand: ["bun", "x", "bc-dev-mcp"],
      server: "http://x",
      serverInstance: "BC",
      company: "CRONUS",
      username: "u",
      password: "p",
      packageCachePath: "C:/.alpackages",
      controlSymbolPath: "C:/lethal-control.app",
    };
    await writeFile(configPath, JSON.stringify({ bcdev }));
    const dbPath = testDbPath("lethal.sqlite");
    // The REAL id check runs here: the overrides pass it, the config's defaults would not.
    const report = await runFromCli(
      {
        mode: "run",
        projectDir,
        testDir,
        backendKind: "al-runner-v3",
        dbPath,
        configPath,
        skipKnownSurvivors: false,
        workers: 1,
        keepEnv: false,
        allowExpiringEnv: false,
        selectorIdOverrides: OVERRIDES,
      },
      { buildBackend: async () => backend },
    );
    const survivor = report.mutants.find((m) => m.verdict === "survived");
    const artifactId = report.artifacts?.[0]?.artifactId;
    if (survivor === undefined || artifactId === undefined) {
      throw new Error("R358 fixture: the run produced no survivor or no artifact");
    }
    return { root, projectDir, testDir, configPath, bcdev, dbPath, survivor, artifactId };
  }

  function verifyBackendFake(onReach: (artifactId: string) => void): BcDevMcpBackend {
    return Object.assign(Object.create(BcDevMcpBackend.prototype), {
      capabilities: (): BackendCapabilities => ({
        coverage: "none",
        deploy: "publish",
        isolation: "session",
        kind: "bcdev",
        authoritative: true,
      }),
      compileTestApp: async (_dir: string, target: { artifactId: string }) => {
        onReach(target.artifactId);
        throw new Error("R358 fake: verify reached compileTestApp");
      },
      // R-385: verify reads Microsoft dependencies, System and the control app by bytes.
      microsoftMode: () => fakeMicrosoftMode(),
      // R687: the source run is al-runner-v3, which reads no installed list (no `I` line), so this
      // fake has none either; otherwise the prototype's real read would run.
      installedApps: undefined,
      close: async () => {},
    }) as BcDevMcpBackend;
  }

  /** Verify through the REAL id check against app.json, recording the ids it was handed. */
  async function verifyOnce(ctx: Awaited<ReturnType<typeof runThenArtifact>>) {
    let reachedWith: string | undefined;
    let stop: boolean | undefined;
    const handed: SelectorConfig[] = [];
    let printed = "";
    const outcome = await verifyFromCli(
      {
        mode: "verify",
        dbPath: ctx.dbPath,
        artifact: ctx.artifactId,
        testDir: ctx.testDir,
        survivors: [`${ctx.survivor.batchIndex}/${ctx.survivor.mutantCode}`],
        configPath: ctx.configPath,
      },
      {
        write: (s) => {
          printed += s;
        },
        buildBackend: async (inputs, _config, _dir, _deploy, _deps, selectorIds) => {
          if (selectorIds === undefined) throw new Error("verify passed no selector ids");
          stop = inputs.stopHungSessions;
          handed.push(selectorIds);
          await validateSelectorIdsForProject(inputs.projectDir, selectorIds);
          return verifyBackendFake((id) => {
            reachedWith = id;
          });
        },
      },
    ).catch((err: unknown) => (err instanceof Error ? err.message : String(err)));
    return { outcome, printed, handed, reachedWith, stop };
  }

  // PR-42: verify runs mutants on bcdev, so the bcdev section's standing yes reaches its backend.
  test("PR-42: verify's backend gets the stop when the bcdev section says stopHungSessions true, not otherwise", async () => {
    const ctx = await runThenArtifact();
    const off = await verifyOnce(ctx);
    expect(off.outcome).toBe("R358 fake: verify reached compileTestApp");
    expect(off.stop).toBeUndefined();
    await writeFile(
      ctx.configPath,
      JSON.stringify({ bcdev: { ...ctx.bcdev, stopHungSessions: true } }),
    );
    const on = await verifyOnce(ctx);
    expect(on.outcome).toBe("R358 fake: verify reached compileTestApp");
    expect(on.stop).toBe(true);
  });

  test("verify reads the installed batch's files from the store after the run removed its folder (R360)", async () => {
    const before = runFolders();
    const ctx = await runThenArtifact();
    // R360: the clean run removed its scratch folder, so nothing verify reads can come from it.
    expect([...runFolders()].filter((e) => !before.has(e))).toEqual([]);
    const v = await verifyOnce(ctx);
    expect(v.printed).toBe("");
    expect(v.outcome).toBe("R358 fake: verify reached compileTestApp");
    expect(v.reachedWith).toBe(ctx.artifactId);
  });

  test("R261: a source run given --selector-id overrides verifies with those overrides", async () => {
    const ctx = await runThenArtifact();
    const v = await verifyOnce(ctx);
    expect(v.handed).toEqual([OVERRIDES]);
    expect(v.outcome).toBe("R358 fake: verify reached compileTestApp");
  });

  test("R261: verify still uses the installed build's ids after the config's defaults change", async () => {
    const ctx = await runThenArtifact();
    await writeFile(
      ctx.configPath,
      JSON.stringify({
        bcdev: ctx.bcdev,
        selectorIds: { selectorId: 79060, controlId: 79061, tableId: 79062 },
      }),
    );
    const v = await verifyOnce(ctx);
    expect(v.handed).toEqual([OVERRIDES]);
    expect(v.outcome).toBe("R358 fake: verify reached compileTestApp");
  });

  test("R261: a manifest without selector ids refuses by name before any backend is built", async () => {
    const ctx = await runThenArtifact();
    // A manifest with no ids, re-hashed into the trusted record so only the missing ids differ.
    // R360: the manifest verify reads is the stored bundle's, so the bundle and its payload
    // digest are rewritten, not a file in the (removed) scratch folder.
    const store = new ResultsStore(ctx.dbPath);
    const rec = store.artifactRecordById(ctx.artifactId);
    const rows = rec === null ? null : store.installedBundle(rec.runId, rec.batchIndex);
    if (rec === null || rows === null || rec.payloadSha256 === null) {
      throw new Error("R261 fixture: no stored bundle");
    }
    const opened = openInstalledBundle(rows, {
      runId: rec.runId,
      batchIndex: rec.batchIndex,
      payloadSha256: rec.payloadSha256,
    });
    const { selectorIds: _dropped, ...rest } = JSON.parse(opened.manifestText);
    const rewritten = bundleOfParts({
      appBytes: opened.appBytes,
      appJsonText: opened.appJsonText,
      manifestText: JSON.stringify(rest),
      files: opened.alSources,
    });
    store.close();
    const db = new Database(ctx.dbPath);
    db.query(
      "UPDATE batch_artifacts SET manifest_sha256 = ?, payload_sha256 = ? WHERE artifact_id = ?",
    ).run(Bun.SHA256.hash(JSON.stringify(rest), "hex"), rewritten.payloadSha256, ctx.artifactId);
    db.query(
      "UPDATE installed_bundles SET manifest_gz = ? WHERE run_id = ? AND batch_index = ?",
    ).run(rewritten.manifestGz, rec.runId, rec.batchIndex);
    db.close();
    const v = await verifyOnce(ctx);
    expect(v.handed).toEqual([]);
    const out = JSON.parse(v.printed);
    expect(out.refused.reason).toBe("artifact-files-unusable");
    expect(out.refused.detail).toContain("selector ids");
    expect(out.exitCode).toBe(VERIFY_REFUSED_EXIT_CODE);
  });

  // R-260: on a fully valid source run (recorded source hash, installed bundle, selector ids), a
  // nested --tests is refused by name before the config is read and before any backend is built.
  // Without the CLI guard the valid-config call reaches buildBackend, and the tripwire call reads
  // its (missing) config file.
  test("R-260: verify refuses a nested test project before the config read and the backend build", async () => {
    const ctx = await runThenArtifact();
    const nested = join(ctx.projectDir, "test");
    await mkdir(nested);
    let built = 0;
    const attempt = async (configPath: string) => {
      let printed = "";
      const outcome = await verifyFromCli(
        {
          mode: "verify",
          dbPath: ctx.dbPath,
          artifact: ctx.artifactId,
          testDir: nested,
          survivors: [`${ctx.survivor.batchIndex}/${ctx.survivor.mutantCode}`],
          configPath,
        },
        {
          write: (s) => {
            printed += s;
          },
          buildBackend: async () => {
            built++;
            throw new Error("R-260 tripwire: verify reached buildBackend");
          },
        },
      ).catch((err: unknown) => (err instanceof Error ? err.message : String(err)));
      return { outcome, printed };
    };
    for (const configPath of [ctx.configPath, join(ctx.root, "tripwire-no-such-config.json")]) {
      const { outcome, printed } = await attempt(configPath);
      expect(outcome).toBe(VERIFY_REFUSED_EXIT_CODE);
      const out = JSON.parse(printed);
      expect(out.refused.reason).toBe("test-project-nested");
      expect(out.refused.detail).toContain("--tests");
    }
    expect(built).toBe(0);
  });

  test("R-384: verifyFromCli hands --no-reach-filter and its stderr writer to runVerify", async () => {
    const ctx = await runThenArtifact();
    const seen: Array<Parameters<typeof runVerify>> = [];
    for (const noReachFilter of [true, undefined]) {
      await verifyFromCli(
        {
          mode: "verify",
          dbPath: ctx.dbPath,
          artifact: ctx.artifactId,
          testDir: ctx.testDir,
          survivors: [`${ctx.survivor.batchIndex}/${ctx.survivor.mutantCode}`],
          configPath: ctx.configPath,
          ...(noReachFilter !== undefined ? { noReachFilter } : {}),
        },
        {
          write: () => {},
          buildBackend: async () => verifyBackendFake(() => {}),
          runVerify: async (...a) => {
            seen.push(a);
            return refusalOutput(new VerifyError("no-tests-to-run", "fake"), {
              totalMs: 0,
            }) as VerifyOutput;
          },
        },
      );
    }
    expect(seen.map(([args]) => args.noReachFilter)).toEqual([true, undefined]);
    expect(seen.every(([, deps]) => typeof deps.log === "function")).toBe(true);
    // R1542: verify's own store and config are left out of the app's files. Red: drop `ownFiles` in `verifyFromCli`.
    for (const [, deps] of seen)
      expect(deps.ownFiles).toEqual(expect.arrayContaining([ctx.dbPath, ctx.configPath]));
  });

  test("verify removes its scratch directory when the backend build fails (R358)", async () => {
    const ctx = await runThenArtifact();
    let scratchRoot: string | undefined;
    const buildErr = new Error("no backend");
    await expect(
      verifyFromCli(
        {
          mode: "verify",
          dbPath: ctx.dbPath,
          artifact: ctx.artifactId,
          testDir: ctx.testDir,
          survivors: [`${ctx.survivor.batchIndex}/${ctx.survivor.mutantCode}`],
          configPath: ctx.configPath,
        },
        {
          write: () => {},
          buildBackend: async (_inputs, _config, dir) => {
            scratchRoot = dir;
            throw buildErr;
          },
        },
      ),
    ).rejects.toBe(buildErr);
    expect(scratchRoot).toBeDefined();
    expect(existsSync(scratchRoot ?? "")).toBe(false);
  });

  test("R360 I4: a published .app that vanished fails the run by name and keeps its folder", async () => {
    class VanishingBackend extends DeployingBackend {
      override async deploy(dir: string): Promise<CompiledArtifact | null> {
        const compiled = await super.deploy(dir);
        if (compiled !== null) await rm(compiled.appPath);
        return compiled;
      }
    }
    const before = runFolders();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const err = await runThenArtifact(new VanishingBackend()).catch((e: unknown) => e);
    const warned = warn.mock.calls.map((c) => c.join(" "));
    warn.mockRestore();
    expect(err).toBeInstanceOf(InstalledBundleError);
    expect((err as Error).message).toContain("fake.app");
    const kept = [...runFolders()].filter((e) => !before.has(e));
    expect(kept).toHaveLength(1);
    expect(
      warned.some((w) =>
        w.includes(`[lethal] kept scratch folder ${join(tmpdir(), kept[0] ?? "")}`),
      ),
    ).toBe(true);
  });
});

describe("C02-06: lethal verify (Task 7)", () => {
  const A = "a".repeat(32);
  const VERIFY_ARGS = [
    "verify",
    "--db",
    "r.sqlite",
    "--artifact",
    A,
    "--tests",
    "t",
    "--survivors",
    "0/M0001",
  ];

  test("verify parses --db, --artifact, --tests and repeatable --survivors", () => {
    expect(
      parseCliConfig([
        "verify",
        "--db",
        "r.sqlite",
        "--artifact",
        A,
        "--tests",
        "t",
        "--survivors",
        "0/M0001,0/M0002",
        "--survivors",
        "0/M0003",
      ]),
    ).toEqual({
      mode: "verify",
      dbPath: "r.sqlite",
      artifact: A,
      testDir: "t",
      survivors: ["0/M0001,0/M0002", "0/M0003"],
    });
    expect(parseCliConfig([...VERIFY_ARGS, "--config", "c.json"])).toMatchObject({
      configPath: "c.json",
    });
  });

  test("R-371: --max-new-tests parses a count, is absent unless given, and refuses a non-count", () => {
    expect(parseCliConfig([...VERIFY_ARGS, "--max-new-tests", "120"])).toMatchObject({
      maxNewTests: 120,
    });
    expect(parseCliConfig([...VERIFY_ARGS, "--max-new-tests", "0"])).toMatchObject({
      maxNewTests: 0,
    });
    expect("maxNewTests" in parseCliConfig(VERIFY_ARGS)).toBe(false);
    for (const bad of ["-1", "1.5", "abc", ""]) {
      expect(() => parseCliConfig([...VERIFY_ARGS, `--max-new-tests=${bad}`]), bad).toThrow(
        /--max-new-tests must be a non-negative integer/,
      );
    }
  });

  test("R-384: --no-reach-filter sets noReachFilter on verify, and is absent unless given", () => {
    expect(parseCliConfig([...VERIFY_ARGS, "--no-reach-filter"])).toMatchObject({
      noReachFilter: true,
    });
    expect("noReachFilter" in parseCliConfig(VERIFY_ARGS)).toBe(false);
  });

  test("R-384: run and campaign refuse --no-reach-filter by name", () => {
    const messageOf = (argv: readonly string[]): string => {
      try {
        parseCliConfig([...argv]);
      } catch (e) {
        return e instanceof Error ? e.message : String(e);
      }
      throw new Error(`${argv.join(" ")} was accepted`);
    };
    const run = ["run", "--project", "p", "--tests", "t", "--backend", "bcdev"];
    expect(messageOf([...run, "--no-reach-filter"])).toBe(
      "--no-reach-filter is only accepted by `lethal verify`, not `lethal run`. It turns off lethal verify's coverage reach filter.",
    );
    expect(messageOf(["campaign", "compare", "--no-reach-filter"])).toBe(
      "--no-reach-filter is only accepted by `lethal verify`, not `lethal campaign`. It turns off lethal verify's coverage reach filter.",
    );
  });

  test("R-384: verify's flag-list refusal names --no-reach-filter", () => {
    expect(VERIFY_FLAGS.has("no-reach-filter")).toBe(true);
    expect(verifyFlagRefusal("x")).toBe(
      "--x is not accepted by `lethal verify`, which reads only --db, --artifact, --tests, --survivors, --config, --max-new-tests and --no-reach-filter. Its JSON goes to stdout.",
    );
  });

  test("verify refuses every shared flag outside its allowlist, --out and --report included", () => {
    const others = Object.entries(RUN_FLAGS).filter(([flag]) => !VERIFY_FLAGS.has(flag));
    expect(others.map(([f]) => f)).toContain("out");
    expect(others.map(([f]) => f)).toContain("report");
    for (const [flag, spec] of others) {
      const extra = spec.type === "boolean" ? [`--${flag}`] : [`--${flag}`, "x"];
      expect(() => parseCliConfig([...VERIFY_ARGS, ...extra]), flag).toThrow(`--${flag}`);
    }
  });

  test("run refuses --artifact and --survivors", () => {
    const run = ["run", "--project", "p", "--tests", "t", "--backend", "bcdev"];
    expect(() => parseCliConfig([...run, "--artifact", A])).toThrow(/--artifact.*lethal verify/);
    expect(() => parseCliConfig([...run, "--survivors", "0/M0001"])).toThrow(
      /--survivors.*lethal verify/,
    );
  });

  test("verify requires --db and --artifact", () => {
    const without = (flag: string) => {
      const i = VERIFY_ARGS.indexOf(flag);
      return [...VERIFY_ARGS.slice(0, i), ...VERIFY_ARGS.slice(i + 2)];
    };
    for (const flag of ["--db", "--artifact", "--tests", "--survivors"]) {
      expect(() => parseCliConfig(without(flag)), flag).toThrow(`missing required ${flag}`);
    }
  });

  test("verify refuses a config with an envTool section", async () => {
    const root = scratch("lethal-verify-cli-");
    const project = join(root, "proj");
    await mkdir(project);
    // R-260: the test project must exist beside the target, or verify refuses it first.
    await mkdir(join(root, "t"));
    await writeFile(
      join(project, "lethal.config.json"),
      JSON.stringify({ bcdev: { server: "http://x", serverInstance: "BC" }, envTool: {} }),
    );
    await writeFile(join(project, "app.json"), "{}");
    const dbPath = testDbPath("r.sqlite");
    const store = new ResultsStore(dbPath);
    const runId = store.createRun({
      testScope: [],
      coverageMode: "procedure",
      identityScheme: IDENTITY_SCHEME,
      buildSymbols: [],
      projectPath: project,
      backend: "bcdev",
      appVersion: "0.0.0.0",
    });
    store.recordArtifact(runId, {
      bundle: tinyBundle(),
      batchIndex: 0,
      appVersion: "1.0.0.0",
      appId: "df1aa9ff-6539-4c86-a9d0-ad702b61ac9a",
      artifactId: A,
      sha256: "1".repeat(64),
    });
    store.close();
    let printed = "";
    let built = 0;
    const code = await verifyFromCli(
      { mode: "verify", dbPath, artifact: A, testDir: join(root, "t"), survivors: ["0/M0001"] },
      {
        write: (s) => {
          printed += s;
        },
        buildBackend: async () => {
          built++;
          throw new Error("must not build a backend for an envTool config");
        },
      },
    );
    expect(code).toBe(VERIFY_REFUSED_EXIT_CODE);
    const out = JSON.parse(printed);
    expect(out.refused.reason).toBe("unsupported-config");
    expect(out.refused.detail).toContain("envTool");
    expect(out.exitCode).toBe(6);
    expect(out.results).toEqual([]);
    expect(built).toBe(0);
  });

  test("verify refuses a project without app.json before building the backend, and closes the store", async () => {
    const root = scratch("lethal-verify-cli-");
    const project = join(root, "proj");
    await mkdir(project);
    // A valid config, so only the missing app.json can stop it.
    await writeFile(
      join(project, "lethal.config.json"),
      JSON.stringify({ bcdev: { server: "http://x", serverInstance: "BC" } }),
    );
    const dbPath = testDbPath("r.sqlite");
    const store = new ResultsStore(dbPath);
    const runId = store.createRun({
      testScope: [],
      coverageMode: "procedure",
      identityScheme: IDENTITY_SCHEME,
      buildSymbols: [],
      projectPath: project,
      backend: "bcdev",
      appVersion: "0.0.0.0",
    });
    store.recordArtifact(runId, {
      bundle: tinyBundle(),
      batchIndex: 0,
      appVersion: "1.0.0.0",
      appId: "df1aa9ff-6539-4c86-a9d0-ad702b61ac9a",
      artifactId: A,
      sha256: "1".repeat(64),
    });
    store.close();
    let printed = "";
    let built = 0;
    const code = await verifyFromCli(
      { mode: "verify", dbPath, artifact: A, testDir: join(root, "t"), survivors: ["0/M0001"] },
      {
        write: (s) => {
          printed += s;
        },
        buildBackend: async () => {
          built++;
          throw new Error("validateSelectorIdsForProject: cannot read app.json");
        },
      },
    );
    expect(code).toBe(VERIFY_REFUSED_EXIT_CODE);
    const out = JSON.parse(printed);
    expect(out.refused.reason).toBe("project-unreadable");
    expect(out.refused.detail).toContain("app.json");
    expect(out.results).toEqual([]);
    expect(built).toBe(0);
    // Windows refuses to delete a file an open handle holds: this passes only if the store closed.
    rmSync(dbPath);
  });

  test("VERIFY_NOT_ALL_KILLED_EXIT_CODE and VERIFY_REFUSED_EXIT_CODE are 5 and 6, and 3 and 4 are reused", () => {
    expect(VERIFY_NOT_ALL_KILLED_EXIT_CODE).toBe(5);
    expect(VERIFY_REFUSED_EXIT_CODE).toBe(6);
    expect(VERIFY_EXIT.notAllKilled).toBe(VERIFY_NOT_ALL_KILLED_EXIT_CODE);
    expect(VERIFY_EXIT.refused).toBe(VERIFY_REFUSED_EXIT_CODE);
    expect(VERIFY_EXIT.quarantined).toBe(QUARANTINED_EXIT_CODE);
    expect(VERIFY_EXIT.nothingMeasured).toBe(NOTHING_SCORED_EXIT_CODE);
  });
});

/**
 * C02-07. Every invocation shape an agent or operator uses: one per subcommand, plus the modes and
 * verbs whose parse branches read different flags. Argv fixtures only.
 */
const INVOCATIONS: ReadonlyArray<{ readonly sub: string; readonly argv: readonly string[] }> = [
  { sub: "run", argv: ["run", "--project", "P", "--tests", "T", "--backend", "bcdev"] },
  // R654: the retired .NET al-runner was the one backend that accepted --workers > 1 (R671). Every
  // backend now refuses it at parse, so --workers is read by being supplied (1) and refused by name.
  {
    sub: "run",
    argv: ["run", "--project", "P", "--tests", "T", "--backend", "bcdev", "--workers", "1"],
  },
  { sub: "run", argv: ["run", "--project", "P", "--dry-run"] },
  // R1298: --accept-baseline-drift is read only beside a resume flag.
  {
    sub: "run",
    argv: ["run", "--project", "P", "--tests", "T", "--backend", "bcdev", "--resume"],
  },
  // PR-171: --confirm-sample and --confirm-seed are read only beside --confirm-from.
  {
    sub: "run",
    argv: [
      "run",
      "--project",
      "P",
      "--tests",
      "T",
      "--backend",
      "bcdev",
      "--confirm-from",
      "v3.json",
    ],
  },
  // --max-changed-tests is read only beside --changed-tests.
  {
    sub: "run",
    argv: ["run", "--project", "P", "--tests", "T", "--backend", "bcdev", "--changed-tests"],
  },
  // PR-556: --hybrid-from needs --hybrid-audit, and --hybrid-seed is read only beside --hybrid-from.
  {
    sub: "run",
    argv: [
      "run",
      "--project",
      "P",
      "--tests",
      "T",
      "--backend",
      "bcdev",
      "--hybrid-from",
      "v3.json",
      "--hybrid-audit",
      "0",
    ],
  },
  { sub: "confirm-merge", argv: ["confirm-merge", "v3.json", "bc.json", "--out", "c.json"] },
  { sub: "hybrid-merge", argv: ["hybrid-merge", "v3.json", "bc.json", "--out", "h.json"] }, // PR-556
  { sub: "init", argv: ["init", "--project", "P"] },
  { sub: "clear-quarantine", argv: ["clear-quarantine", "--server", "S", "--instance", "I"] },
  { sub: "clear-quarantine", argv: ["clear-quarantine", "--config", "C"] },
  { sub: "clear-ceiling", argv: ["clear-ceiling", "--project", "P", "--config", "C"] },
  // `--server`/`--instance` are a pair on clear-ceiling (R112): one alone is refused-other, so the
  // pair needs its own invocation for "every owner reads" to see them read.
  {
    sub: "clear-ceiling",
    argv: ["clear-ceiling", "--project", "P", "--server", "S", "--instance", "I"],
  },
  {
    sub: "force-reset-lease",
    argv: ["force-reset-lease", "--server", "S", "--instance", "I", "--config", "C"],
  },
  { sub: "doctor", argv: ["doctor", "--config", "C"] },
  { sub: "explain", argv: ["explain", "r.json"] },
  {
    sub: "export",
    argv: [
      "export",
      "r.json",
      "--format",
      "mutation-elements",
      "--project",
      "P",
      "--out",
      "o.json",
    ],
  },
  {
    sub: "campaign",
    argv: [
      "campaign",
      "freeze",
      "--manifest",
      "m",
      "--stage",
      "s",
      "--report",
      "r",
      "--expect-mutants",
      "5",
    ],
  },
  {
    sub: "campaign",
    argv: ["campaign", "anchors", "--manifest", "m", "--stage", "s", "--report", "r"],
  },
  {
    sub: "campaign",
    argv: ["campaign", "compare", "--manifest", "m", "--stage", "s", "--report", "r"],
  },
  {
    sub: "verify",
    argv: [
      "verify",
      "--db",
      "d",
      "--artifact",
      "0123456789abcdef0123456789abcdef",
      "--survivors",
      "0/M0001",
      "--tests",
      "T",
    ],
  },
];

/** Values that satisfy a flag's own validator, so "read" is not confused with "refused a bad value".
 *  Every other string flag gets `zz-<flag>`, a value no default can equal. */
const VALUE: Readonly<Record<string, string>> = {
  // PR-209: the one profile name; any other is refused by name.
  profile: "slim",
  lines: "src/A.al:1-2",
  // PR-311: a valid session kind; any other is refused by name.
  "ci-session-kind": "headless",
  thresholds: "70,50",
  top: "3",
  "expect-mutants": "7",
  workers: "2",
  "max-guards-per-batch": "5",
  "mutant-timeout-ms": "200000",
  "time-budget": "300",
  "baseline-timeout-ms": "200000",
  "max-methods-per-call": "4",
  "request-ceiling-ms": "250000",
  "resume-run": "2",
  "selector-id": "50100",
  "control-id": "50101",
  "table-id": "50102",
  format: "mutation-elements",
  "max-new-tests": "60",
  "confirm-sample": "5",
  "confirm-noted": "only-alone", // PR-858
  "max-changed-tests": "7",
  "hybrid-audit": "7", // PR-556
  // R1086: two environment variable NAMES.
  "credentials-env": "BC_USER,BC_PASSWORD",
  // R654: valid on every platform, so the dry-run invocation (no --backend) reads it everywhere.
  backend: "bcdev",
};

/** R654: the backends `parseCliConfig` accepts on THIS platform. al-runner-v3 is refused off
 *  Linux (`refuseV3Platform`), so on Windows bcdev is the only valid value. */
const VALID_BACKENDS: readonly string[] =
  process.platform === "linux" ? ["bcdev", "al-runner-v3"] : ["bcdev"];

/** MEASURED exemption: flags `run --dry-run` accepts and ignores. R266 emptied it: `--out` now
 *  writes the listing and every other execution flag is refused. It may not grow. */
const DRY_RUN_IGNORES: ReadonlySet<string> = new Set<string>([]);

/**
 * NAMED exception: a flag the parse STORES (so "reads" by the parsed-config oracle) whose value a
 * precedence rule can override at runtime. A parsed-config change is not proof of runtime use, so
 * each such case is listed here, with the rule that overrides it, rather than hidden inside "reads".
 * Found by reading every `*FromCli` consumer of each parsed field for a conditional read
 * (C02-07 Task 1).
 */
const PRECEDENCE_OVERRIDES: ReadonlyArray<{
  readonly argv: readonly string[];
  readonly flag: string;
  readonly rule: string;
}> = [
  {
    argv: ["clear-ceiling", "--project", "P", "--server", "S", "--instance", "I"],
    flag: "config",
    rule: "resolveTierIdentity: an explicit --server/--instance pair wins; the config is not opened",
  },
  {
    argv: ["clear-quarantine", "--server", "S", "--instance", "I"],
    flag: "config",
    rule: "resolveTierIdentity: an explicit --server/--instance pair wins; the config is not opened",
  },
];

type Outcome = "reads" | "ignores" | "refused-by-owner" | "refused-other";

/** More values a flag's validator accepts, for flags an invocation already SUPPLIES. Such a flag is
 *  measured by changing its value, and `VALUE[flag]` or `zz-<flag>` can equal the supplied value or
 *  be refused (`--backend zz-backend`). Candidates are tried in order, skipping the supplied one. */
const OTHER_VALUES: Readonly<Record<string, readonly string[]>> = {
  backend: VALID_BACKENDS,
  artifact: ["fedcba9876543210fedcba9876543210"],
  survivors: ["1/M0002"],
};

/**
 * What the parse does with `--<flag>` on `argv`, measured by the parsed config: an absent flag is
 * appended; a supplied one has its value changed (a boolean is removed). "reads" means the parsed
 * config changed, "ignores" that it did not. One more case reads: a supplied flag whose every other
 * value is refused by a message that starts with the flag's own name (`--format`, whose only value
 * today is `mutation-elements`): the value alone decided the outcome, so the parse read it.
 */
function outcome(argv: readonly string[], flag: string): Outcome {
  const spec = RUN_FLAGS[flag as keyof typeof RUN_FLAGS] as { readonly type: string };
  const at = argv.indexOf(`--${flag}`);
  const supplied = argv[at + 1];
  const variants: string[][] =
    at < 0
      ? [
          [
            ...argv,
            ...(spec.type === "boolean"
              ? [`--${flag}`]
              : [`--${flag}`, VALUE[flag] ?? `zz-${flag}`]),
          ],
        ]
      : spec.type === "boolean"
        ? [argv.filter((_, i) => i !== at)]
        : [...(OTHER_VALUES[flag] ?? []), VALUE[flag], `zz-${flag}`]
            .filter((v): v is string => v !== undefined && v !== supplied)
            .map((v) => argv.map((a, i) => (i === at + 1 ? v : a)));
  const before = JSON.stringify(parseCliConfig([...argv]));
  let refusal = "";
  for (const changed of variants) {
    let after: string;
    try {
      after = JSON.stringify(parseCliConfig(changed));
    } catch (e) {
      refusal = (e as Error).message;
      continue;
    }
    return after === before ? "ignores" : "reads";
  }
  if (at >= 0 && spec.type !== "boolean" && refusal.startsWith(`--${flag} `)) return "reads";
  return /is only accepted by|is not accepted by/.test(refusal)
    ? "refused-by-owner"
    : "refused-other";
}

describe("C02-07: flags are read or refused, never ignored", () => {
  test("every invocation parses bare, so each case isolates one flag", () => {
    for (const { argv } of INVOCATIONS)
      expect(() => parseCliConfig([...argv]), argv.join(" ")).not.toThrow();
  });

  test("every shared flag has an owner", () => {
    const owned = new Set(FLAG_OWNERS.map((r) => r.flag));
    expect(Object.keys(RUN_FLAGS).filter((f) => !owned.has(f))).toEqual([]);
    expect(FLAG_OWNERS.length).toBe(owned.size);
  });

  test("every row has an owner", () => {
    // A row with `owners: []` would pass the test above, make "every owner reads" vacuous and make
    // "every non-owner refuses" demand a refusal everywhere, including where the flag is read.
    expect(FLAG_OWNERS.filter((r) => r.owners.length === 0).map((r) => r.flag)).toEqual([]);
  });

  test("the precedence overrides are exact", () => {
    // Each entry must still be STORED by the parse; an entry the parse stopped storing is stale.
    for (const { argv, flag } of PRECEDENCE_OVERRIDES) {
      expect(outcome(argv, flag), `${argv.slice(0, 1).join(" ")} --${flag}`).toBe("reads");
    }
    expect(PRECEDENCE_OVERRIDES.map((o) => `${o.argv[0]} --${o.flag}`)).toEqual([
      "clear-ceiling --config",
      "clear-quarantine --config",
    ]);
  });

  test("R1450: --help says what --tier-slowdown-stop can miss", () => {
    expect(helpText("0.0.0").replace(/\s+/g, " ")).toContain(
      "It can miss a server that was slow from the start",
    );
  });

  test("every flag's owners are where --help documents it", () => {
    // The independent spec for ownership, in both directions: the subcommands a flag appears under
    // in `--help` (its usage lines, plus the option lines of each per-subcommand section such as
    // the `RUN` or `CLEAR-CEILING` heading) must equal its FLAG_OWNERS row. Measured on
    // lethal/lane-code ca6eef2: equal for all 46 flags. A missing, extra or empty owner, or a flag
    // documented nowhere, fails here even though the refusal fires before the branch reads it.
    const lines = helpText("0.0.0").split("\n");
    const homes = new Map<string, Set<string>>();
    const add = (flag: string, sub: string) => {
      if (!(flag in RUN_FLAGS)) return;
      const s = homes.get(flag) ?? new Set<string>();
      s.add(sub);
      homes.set(flag, s);
    };
    let sectionSub = "";
    for (const line of lines) {
      const usage = line.match(/^\s+lethal ([a-z-]+)/);
      if (usage) {
        for (const m of line.matchAll(/--([a-z][a-z0-9-]+)/g)) add(m[1] ?? "", usage[1] ?? "");
        continue;
      }
      const heading = line.match(/^([A-Z][A-Z-]+)\b/);
      if (heading) {
        const sub = (heading[1] ?? "").toLowerCase();
        sectionSub = (VALID_SUBCOMMANDS as readonly string[]).includes(sub) ? sub : "";
        continue;
      }
      const option = line.match(/^\s+(?:-[a-zA-Z], )?--([a-z][a-z0-9-]+)/);
      if (option && sectionSub !== "") add(option[1] ?? "", sectionSub);
    }
    for (const { flag, owners } of FLAG_OWNERS) {
      expect([...(homes.get(flag) ?? [])].sort(), `--${flag}`).toEqual([...owners].sort());
    }
  });

  test("no invocation ignores a flag it accepts", () => {
    // The oracle is the parsed config, not FLAG_OWNERS: a flag that parses and changes nothing is
    // the `--report`-on-`run` bug (R176), whatever the table says.
    const ignored: string[] = [];
    for (const { argv } of INVOCATIONS) {
      for (const flag of Object.keys(RUN_FLAGS)) {
        if (outcome(argv, flag) !== "ignores") continue;
        const dry = argv.includes("--dry-run");
        if (dry && DRY_RUN_IGNORES.has(flag)) continue;
        ignored.push(`${argv.slice(0, 2).join(" ")}${dry ? " --dry-run" : ""} --${flag}`);
      }
    }
    expect(ignored).toEqual([]);
  });

  test("R266: every execution flag is refused by name under --dry-run", () => {
    for (const flag of DRY_RUN_REFUSED) {
      const spec = RUN_FLAGS[flag as keyof typeof RUN_FLAGS] as { readonly type: string };
      const argv = [
        "run",
        "--project",
        "p",
        "--dry-run",
        `--${flag}`,
        ...(spec.type === "boolean" ? [] : ["1"]),
      ];
      expect(() => parseCliConfig(argv), flag).toThrow(`--${flag} has no effect with --dry-run`);
    }
    // R917: --tests and --allow-large-run left the list (a dry run reads them).
    // PR-77: --fail-on-survivors joined it (a dry run prints no survivors).
    // PR-171: --confirm-from, --confirm-sample and --confirm-seed joined it.
    // PR-311: --ci-session-kind joined it (a dry run runs no test).
    // PR-472: --no-kill-ledger joined it (a dry run orders no tests).
    // PR-479: --experimental-client-mode joined it (a dry run builds no backend).
    // PR-466: --tier-slowdown-stop joined it (a dry run runs no test).
    // PR-521 (R1252): --selector-id, --control-id and --table-id left it (a dry run checks the ids against idRanges).
    // PR-556: --hybrid-from, --hybrid-audit and --hybrid-seed joined it (a dry run gates nothing).
    // PR-739: --al-runner-measure joined it (a dry run runs no al-runner build).
    // PR-858: --confirm-noted joined it.
    // R1298: --accept-baseline-drift joined it (a dry run resumes nothing).
    // R1412: --kill-ledger joined it (a dry run orders no tests).
    // --changed-tests and --max-changed-tests joined it (a dry run opens no store of older runs).
    // R1565: --skip-known-survivors left it (the flag is gone and is refused before any mode).
    expect(DRY_RUN_REFUSED.length).toBe(29);
  });

  test("R377: --dry-run reads an optional --backend, validated as run validates it", () => {
    const dry = (...extra: string[]) =>
      parseCliConfig(["run", "--project", "p", "--dry-run", ...extra]);
    expect(dry("--backend", "bcdev")).toMatchObject({ backendKind: "bcdev" });
    expect(dry()).not.toHaveProperty("backendKind");
    expect(() => dry("--backend", "alrunner")).toThrow('unknown --backend "alrunner"');
  });

  test("the dry-run exemption is exact", () => {
    const dry = INVOCATIONS.find((i) => i.argv.includes("--dry-run"));
    if (dry === undefined) throw new Error("no dry-run invocation");
    const measured = Object.keys(RUN_FLAGS).filter((f) => outcome(dry.argv, f) === "ignores");
    expect(new Set(measured)).toEqual(new Set(DRY_RUN_IGNORES));
  });

  test("every owner reads its flag in at least one of its invocations", () => {
    for (const { flag, owners } of FLAG_OWNERS) {
      // R266: `--dry-run` is measured by its own mode below; adding it to a real run now refuses
      // (the execution flags that run carries), and removing it from the dry run refuses on the
      // missing --tests, so the toggle oracle cannot see it read.
      if (flag === "dry-run") {
        expect(parseCliConfig(["run", "--project", "P", "--dry-run"]).mode).toBe("dry-run");
        continue;
      }
      // R857: only v3 reads it, and v3 parses only on Linux, so no invocation here can show it read;
      // r762-probe-cache.test.ts measures both sides, this table's bcdev runs show the refusal.
      if (flag === "isolate-tests") continue;
      // PR-739: likewise; pr739-al-runner-measure.test.ts measures it read on Linux and refused off v3.
      if (flag === "al-runner-measure") continue;
      // PR-77: the flag is refused without a line filter and no invocation here carries one;
      // changed-line-survivors.test.ts measures it read (with --lines and --changed-since) and refused.
      if (flag === "fail-on-survivors") continue;
      for (const sub of owners) {
        const mine = INVOCATIONS.filter((i) => i.sub === sub);
        // A flag the invocation already supplies is measured too, by changing its value.
        const results = mine.map((i) => outcome(i.argv, flag));
        expect(results, `${sub} --${flag}`).toContain("reads");
      }
    }
  });

  test("every non-owner refuses by ownership", () => {
    for (const { flag, owners } of FLAG_OWNERS) {
      for (const { sub, argv } of INVOCATIONS) {
        if ((owners as readonly string[]).includes(sub)) continue;
        expect(outcome(argv, flag), `${argv.slice(0, 2).join(" ")} --${flag}`).toBe(
          "refused-by-owner",
        );
      }
    }
  });

  test("an ownership refusal names every subcommand that reads the flag", () => {
    // The agent reference promises this, so a refusal is a pointer to the right subcommand.
    for (const { flag, owners } of FLAG_OWNERS) {
      const other = INVOCATIONS.find((i) => !(owners as readonly string[]).includes(i.sub));
      if (other === undefined) continue;
      const extra = VALUE[flag] ?? `zz-${flag}`;
      const spec = RUN_FLAGS[flag as keyof typeof RUN_FLAGS] as { readonly type: string };
      let message = "";
      try {
        parseCliConfig([...other.argv, `--${flag}`, ...(spec.type === "boolean" ? [] : [extra])]);
      } catch (e) {
        message = (e as Error).message;
      }
      for (const o of owners)
        expect(message, `--${flag} on ${other.sub}`).toContain(`\`lethal ${o}\``);
    }
  });

  test("explain --out is refused and says the JSON goes to stdout", () => {
    expect(() => parseCliConfig(["explain", "r.json", "--out", "e.json"])).toThrow(/stdout/);
  });
});
