/**
 * `lethal campaign freeze | anchors | compare` — the gate machinery that already existed, with the
 * two things it was missing: a records directory that comes from a manifest instead of a constant,
 * and a git check that makes "committed before the run" mechanical rather than trusted.
 *
 * **This module is where `assertCommitted` becomes real.** `campaign-git.ts` is pure by design and
 * says so in its own header: it TRUSTS `deps.status(path)` completely and has no way to verify that
 * the answer it gets is even about the path it asked about. That is the right scope for a pure
 * function, and it means the whole fail-closed guarantee lives here, in the wiring. Four measured
 * facts about real git (2.55.0.windows.3) shape every line of it — each one makes git answer
 * "nothing to report", which `assertCommitted` correctly reads as CLEAN:
 *
 *  1. `git status --porcelain -- docs/missing.md`, for a path that does not exist: exit 0, empty
 *     output. A pre-commitment that was never written would therefore PASS. Closed by checking the
 *     path exists on disk, and by requiring git to say it is TRACKED (below), before asking about
 *     its cleanliness.
 *  2. The same for a GITIGNORED, never-committed file — it exists, it is not committed, and
 *     `status` says nothing about it at all.
 *  3. The same for a whitespace-only pathspec (`"   "`): exit 0, empty output, no error. (The empty
 *     STRING is a `fatal:`, so it fails closed on its own; the whitespace one does not, which is
 *     the dangerous half. `campaign-git.ts` refuses an empty ARRAY but passes a blank PATH straight
 *     through to `deps.status`.) Closed by refusing a blank path before git is invoked at all.
 *  4. A pathspec is a GLOB by default: `git ls-files -- 'docs/[ab]tricky.md'` returns BOTH that
 *     file and `docs/atricky.md`. Closed by `--literal-pathspecs` on every invocation, and pinned
 *     by the echo check below rather than by trusting the flag.
 *
 * **How git is invoked, and why it is invoked that way.**
 *  - An ARGV ARRAY through `Bun.spawn`, never a shell string: a path holding a space, a quote or a
 *    glob character reaches git as exactly one argument and cannot be re-split into two pathspecs
 *    (which git would then answer about separately, and — both being nonexistent — silently).
 *  - `-z`, so paths come back NUL-terminated and NEVER quoted. With default `core.quotePath`, plain
 *    `--porcelain` renders `docs/café.md` as `"docs/caf\303\251.md"` — a different string from the
 *    one the caller passed, which no operator can grep for and no comparison can match.
 *  - `--literal-pathspecs`, so the path is a path and not a pattern (fact 4).
 *  - `--no-optional-locks`, because a gate must not write to the repository it is inspecting.
 *  - A NON-ZERO exit is a refusal, never a pass — a path outside the repository is `fatal:` with
 *    exit 128, and "the check could not run" must never be reported as "the check passed".
 *  - `git ls-files -z -- <path>` ECHOES BACK the paths its pathspec resolved to, and this module
 *    requires that echo to be exactly one path equal to the one it asked about. That is the
 *    independent verification `assertCommitted` structurally cannot do: an answer about some other
 *    file, or about several files, can no longer be read as an answer about this one. It is the
 *    same identity-echo discipline `RunMutant` already uses for mutant activation.
 *
 * **What this CANNOT detect, stated so the guarantee is not read as absolute.** This gate asks git
 * whether a file differs from HEAD; it cannot ask whether the CONTENT was honest when it was
 * committed. Two consequences, both measured:
 *  - `git update-index --assume-unchanged` / `--skip-worktree` makes git report a genuinely edited
 *    file as clean, so the echo passes and this gate passes. Deliberately NOT closed: it is
 *    strictly weaker than simply committing the edited pre-commitment, which no git check can
 *    detect at all, and the failure this whole subsystem is aimed at is CARELESSNESS (writing the
 *    file after the run, or forgetting to commit it) rather than evasion.
 *  - Committing an edit after the run passes for the same reason. What makes that visible is the
 *    git HISTORY — the pre-commitment's commit must predate the run — which is a review question,
 *    not a `git status` question.
 * The honest claim is therefore narrow: nothing UNCOMMITTED, untracked, ignored, staged-only,
 * modified or missing can reach these gates unnoticed.
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  coverageModeMismatch,
  isCoverageMode,
  parseStageBaseline,
  stageBackendMismatch,
  stageModeUnverified,
} from "../itest/baseline-guard";
import {
  type MutantComparison,
  compareMutants,
  normalizeForComparison,
} from "../itest/mutant-equality";
import { type BackendKind, type CoverageMode, isBcdevClient } from "./backend";
import { assertCardinality } from "./campaign-anchors";
import { parseAnchorConfig, runAnchorCheck } from "./campaign-anchors-run";
import { freezeStageTo } from "./campaign-freeze";
import { UncommittedPathError, assertCommitted } from "./campaign-git";
import { findRepoRoot, readCampaignManifest, resolveRecordsDirIn } from "./campaign-manifest";
import { ClientNeverMixedError } from "./client-mode";
import { type SessionReport, refuseUnfinishedRecheck } from "./report";
import { refuseRetiredV2Report } from "./v2-retired";

/** One `git` invocation's raw result. */
export interface GitCommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs `git` with the given argv (no shell) and resolves its exit code and streams. */
export type GitRunner = (args: readonly string[]) => Promise<GitCommandResult>;

/**
 * Thrown when git could not be made to answer the question this gate asked — a non-zero exit, or
 * an answer that is provably about something other than the path requested. Distinct from
 * `UncommittedPathError` (a named path really is dirty) and from `CampaignGitContractError` (the
 * caller called this wrong): this one means the CHECK DID NOT RUN, which is the outcome a gate
 * must never round down to "passed".
 *
 * Extends `Error` directly, per CLAUDE.md's typed-error separation rule.
 */
export class CampaignGitInvocationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CampaignGitInvocationError";
  }
}

/** Global git options every invocation here carries — see this module's header for each one. */
const GIT_READONLY_LITERAL = ["--no-optional-locks", "--literal-pathspecs"] as const;

/** The real runner: an argv array, no shell, rooted at `repoRoot`. */
export function createRepoGitRunner(repoRoot: string): GitRunner {
  return async (args) => {
    const proc = Bun.spawn(["git", ...args], {
      cwd: repoRoot,
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    });
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { code: await proc.exited, stdout, stderr };
  };
}

/** `-z` output is NUL-TERMINATED, not NUL-separated, so the final split element is always empty. */
function nulRecords(stdout: string): string[] {
  return stdout.split("\0").filter((s) => s.length > 0);
}

function describeFailedGit(what: string, path: string, r: GitCommandResult): string {
  return (
    `campaign: \`git ${what}\` for "${path}" exited ${r.code} — the committed-before-the-run check ` +
    `could not be evaluated, which is a refusal, not a pass. git said: ${r.stderr.trim() || "(nothing)"}`
  );
}

/**
 * The paths `git ls-files` resolves the pathspec to — exactly one, equal to `path`, or this
 * throws. See the header: this echo is the only independent evidence that git's answer is about
 * the path that was asked about. Zero paths means git does not track it at all (never committed,
 * or committed only inside `.gitignore`'s blind spot), which is reported by the caller as
 * "not committed" rather than as an invocation failure.
 */
async function trackedEcho(git: GitRunner, path: string): Promise<readonly string[]> {
  const r = await git([...GIT_READONLY_LITERAL, "ls-files", "-z", "--", path]);
  if (r.code !== 0) throw new CampaignGitInvocationError(describeFailedGit("ls-files", path, r));
  const echoed = nulRecords(r.stdout);
  if (echoed.length === 0) return echoed;
  if (echoed.length !== 1 || echoed[0] !== path) {
    throw new CampaignGitInvocationError(
      `campaign: asked git about "${path}" and it answered about ${JSON.stringify(echoed)}. A cleanliness answer that is not provably about the path requested cannot be used as one — refusing. (A pathspec expanded as a glob, or a directory rather than a file, both look like this.)`,
    );
  }
  return echoed;
}

/**
 * `git status --porcelain -z` for exactly one path, rendered as the single string
 * `assertCommitted`'s `deps.status` contract expects: `""` when clean, and otherwise the porcelain
 * records joined with `"; "` — the `-z` NUL separators turned into something a human reads, with
 * each record's two status characters (`??`, ` M`, `R `, ...) left exactly as git wrote them so
 * `campaign-git.ts`'s own wording logic still sees them.
 */
async function porcelainStatus(git: GitRunner, path: string): Promise<string> {
  const r = await git([...GIT_READONLY_LITERAL, "status", "--porcelain", "-z", "--", path]);
  if (r.code !== 0) throw new CampaignGitInvocationError(describeFailedGit("status", path, r));
  return nulRecords(r.stdout).join("; ");
}

export interface CampaignCommittedDeps {
  readonly git: GitRunner;
  /** Absolute path to the repository root the paths are relative to, and git's working directory. */
  readonly repoRoot: string;
}

/** Refuses a path shape git would answer about silently or wrongly — see facts 3 and 4 in the
 *  header. Anything that is not a plain, non-blank, repository-relative path is refused. */
function assertUsablePathspec(path: string, repoRoot: string): void {
  if (typeof path !== "string" || path.trim().length === 0) {
    throw new CampaignGitInvocationError(
      `campaign: refusing to check a blank or whitespace-only path (${JSON.stringify(path)}). Measured: \`git status --porcelain -- '   '\` exits 0 and reports NOTHING, which this gate would otherwise read as 'clean' for a path it never actually checked.`,
    );
  }
  if (path.includes("\0")) {
    throw new CampaignGitInvocationError(
      `campaign: refusing a path containing a NUL byte (${JSON.stringify(path)}).`,
    );
  }
  if (isAbsolute(path) || /^[A-Za-z]:/.test(path)) {
    throw new CampaignGitInvocationError(
      `campaign: "${path}" is absolute; this gate speaks repository-relative paths only, so that the path it checks and the path git echoes back are directly comparable.`,
    );
  }
  const rel = relative(repoRoot, resolve(repoRoot, path));
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new CampaignGitInvocationError(
      `campaign: "${path}" resolves outside the repository root "${repoRoot}". git answers \`fatal:\` for such a pathspec, and a gate that cannot ask its question has not passed it.`,
    );
  }
}

/**
 * The composed check: every path in `paths` exists on disk, is TRACKED by git (echo-verified), and
 * is clean. Resolves only when all three hold for all of them.
 *
 * Three separate refusals rather than one, each naming EVERY offending path rather than the first:
 * `CampaignGitInvocationError` for a path git cannot be asked about, `UncommittedPathError` for
 * paths that do not exist or are not tracked, and then `assertCommitted`'s own
 * `UncommittedPathError` for paths that are tracked but dirty. The middle one is a deliberate
 * pre-check rather than a synthesised status string: `assertCommitted`'s contract is that
 * `deps.status` returns what GIT said, and fabricating a plausible porcelain line for a file git
 * never mentioned would be this project's signature bug wearing the right costume.
 */
export async function assertCampaignPathsCommitted(
  paths: readonly string[],
  deps: CampaignCommittedDeps,
): Promise<void> {
  if (paths.length === 0) {
    throw new CampaignGitInvocationError(
      "campaign: refusing an empty paths array — a gate asked to verify nothing must not be able " +
        "to report success.",
    );
  }
  for (const p of paths) assertUsablePathspec(p, deps.repoRoot);

  const missing = paths.filter((p) => !existsSync(join(deps.repoRoot, p)));
  if (missing.length > 0) {
    throw new UncommittedPathError(
      `campaign: refusing — ${missing.length} pre-commitment path(s) DO NOT EXIST:\n${missing.map((p) => `  - "${p}"`).join("\n")}\n\nA pre-commitment that does not exist cannot have been committed before the run. Note that git does not object to this on its own: \`git status --porcelain -- <missing path>\` exits 0 and prints nothing, which reads exactly like 'clean'.`,
      missing,
    );
  }

  const untracked: string[] = [];
  for (const p of paths) {
    if ((await trackedEcho(deps.git, p)).length === 0) untracked.push(p);
  }
  if (untracked.length > 0) {
    throw new UncommittedPathError(
      `campaign: refusing — ${untracked.length} path(s) are not known to git at all (untracked, or ignored):\n${untracked.map((p) => `  - "${p}"`).join("\n")}\n\nA file that was never added is not a pre-commitment, and \`git status --porcelain\` says NOTHING about an ignored one — which is why this is checked with \`git ls-files\` instead of inferred from a clean status.`,
      untracked,
    );
  }

  await assertCommitted(paths, { status: (p) => porcelainStatus(deps.git, p) });
}

// ---------------------------------------------------------------------------------------------
// The subcommands
// ---------------------------------------------------------------------------------------------

/** What every `lethal campaign` subcommand takes. */
export interface CampaignArgsBase {
  /** Path to the campaign manifest (`{ recordsDir, campaignId }`), as given on the command line. */
  readonly manifestPath: string;
  /** The campaign stage this invocation is about. It NAMES the committed files
   *  (`<stage>.precommit.md`, `<stage>.anchors.json`, `<stage>.baseline.json`), so it is validated
   *  as a single filename component and never a path. The name is the campaign author's to choose —
   *  the 2026-08-03 campaign's stages are `rung1`, `rung2`, `rung3`, and those files are unchanged
   *  by this flag's rename. */
  readonly stage: string;
  /** The report a run produced with `--out`. Not itself a committed record. */
  readonly reportPath: string;
  /** Phase notifications, in order. `"assert-committed"` is always first. */
  readonly onStep?: (step: string) => void;
  /** Where the human-readable lines go. Defaults to `console.log`. */
  readonly log?: (line: string) => void;
  /** Injected git runner; defaults to the real one, rooted at the manifest's repository. */
  readonly git?: GitRunner;
}

export interface CampaignFreezeArgs extends CampaignArgsBase {
  /** The mutant count pre-committed BEFORE the run. Never derived from the report — a count taken
   *  from the report being checked makes the cardinality assertion compare a report against itself
   *  and pass on every report ever produced, including an empty one. */
  readonly expectedMutantCount: number;
}

export interface CampaignAnchorsArgs extends CampaignArgsBase {
  /** Only used when the committed anchor config sets `reconcileNotInstrumented`. */
  readonly projectDir?: string;
}

/** A stage names files; it is not a path. `../stage1` or `sub/stage1` would place (or read) a
 *  campaign's records outside the directory the manifest designated, which is the whole thing
 *  `resolveRecordsDir`'s containment checks exist to prevent — reintroducing it one layer up. */
const STAGE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

interface ResolvedCampaign {
  readonly recordsDir: string;
  readonly repoRoot: string;
  readonly campaignId: string;
  readonly manifestRel: string;
  readonly git: GitRunner;
  readonly log: (line: string) => void;
  readonly step: (name: string) => void;
  /** `<recordsDir>/<stage>.<suffix>`, absolute. */
  readonly file: (suffix: string) => string;
  /** The same file as a repository-relative, forward-slash path — what git is asked about. */
  readonly rel: (abs: string) => string;
}

function toRepoRelative(repoRoot: string, abs: string): string {
  const rel = relative(repoRoot, abs);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new CampaignGitInvocationError(
      `campaign: "${abs}" is not inside the repository root "${repoRoot}", so it cannot be checked for being committed. Refusing rather than checking nothing.`,
    );
  }
  // git speaks forward slashes on every platform, including Windows, and the echo check compares
  // the path it sent against the path git sent back — so they must be spelled the same way.
  return rel.split(sep).join("/");
}

/**
 * Reads the manifest, locates the repository IT lives in, and resolves the records directory
 * against that root.
 *
 * The repository root comes from the MANIFEST's own directory, not from `import.meta.dir`: a
 * `bun build --compile` binary has no repository at `import.meta.dir` at all (it resolves against
 * Bun's virtual root — R50 measured that class of failure), and a checkout can legitimately drive
 * a campaign whose records live in a different repository. The manifest is a real file in the
 * campaign's own repository, so walking up from it is the resolution that works in both.
 */
function resolveCampaign(args: CampaignArgsBase): ResolvedCampaign {
  const { stage } = args;
  if (typeof stage !== "string" || !STAGE_RE.test(stage)) {
    throw new Error(
      `campaign: invalid --stage ${JSON.stringify(stage)}. A stage names the committed files (<stage>.precommit.md, <stage>.anchors.json, <stage>.baseline.json) inside the records directory, so it must be a single plain name matching ${STAGE_RE.source} — not a path.`,
    );
  }
  const manifestAbs = resolve(args.manifestPath);
  const manifest = readCampaignManifest(manifestAbs);
  const repoRoot = findRepoRoot(manifestAbs);
  const recordsDir = resolveRecordsDirIn(repoRoot, manifest);
  const log = args.log ?? ((line: string) => console.log(line));
  return {
    recordsDir,
    repoRoot,
    campaignId: manifest.campaignId,
    manifestRel: toRepoRelative(repoRoot, manifestAbs),
    git: args.git ?? createRepoGitRunner(repoRoot),
    log,
    step: (name) => args.onStep?.(name),
    file: (suffix) => join(recordsDir, `${stage}.${suffix}`),
    rel: (abs) => toRepoRelative(repoRoot, abs),
  };
}

/** The manifest is checked alongside the stage's own records: a manifest edited after the run can
 *  redirect `recordsDir` at a different (or freshly minted) set of records, which is the same
 *  failure as editing the pre-commitment, one level up. */
function committedPaths(c: ResolvedCampaign, records: readonly string[]): string[] {
  return [c.manifestRel, ...records.map((abs) => c.rel(abs))];
}

function announceChecked(c: ResolvedCampaign, paths: readonly string[]): void {
  c.log(
    `[campaign] ${c.campaignId}: ${paths.length} committed path(s) verified — ${paths.join(", ")}`,
  );
}

/**
 * `lethal campaign freeze` — archive a stage's report and freeze its per-mutant verdicts, refusing
 * unless the manifest and the stage's committed records are clean in git FIRST.
 *
 * The ordering is not cosmetic. `assertMatchesBaseline` (baseline-guard.ts) RECORDS a baseline when
 * none exists, so a freeze that ran before the git check and refused after it would have minted
 * `<stage>.baseline.json` from the very run it then rejected — and every later stage would compare
 * against that.
 */
export async function runCampaignFreeze(args: CampaignFreezeArgs): Promise<number> {
  const c = resolveCampaign(args);
  const precommit = c.file("precommit.md");
  const anchors = c.file("anchors.json");
  const baseline = c.file("baseline.json");

  // The anchor config and the baseline are conditional because not every stage has them (stages
  // `rung2` and `rung3` of the 2026-08-03 campaign carry no anchors.json, and the first freeze of a
  // stage is where its baseline is minted). Both are named in the printed list when they ARE
  // checked, so a check that did not run is visible rather than implied.
  const records = [precommit, ...[anchors, baseline].filter((p) => existsSync(p))];
  const paths = committedPaths(c, records);
  c.step("assert-committed");
  await assertCampaignPathsCommitted(paths, { git: c.git, repoRoot: c.repoRoot });
  announceChecked(c, paths);

  // A count typed on the command line AFTER a run is not a pre-commitment. When the stage has a
  // committed anchor config, that file's `expectedMutantCount` is the pre-commitment, and the two
  // must agree — a disagreement means one of them was written after seeing the results.
  c.step("cross-check-expected");
  if (existsSync(anchors)) {
    const cfg = parseAnchorConfig(JSON.parse(await readFile(anchors, "utf8")), anchors);
    if (cfg.expectedMutantCount !== args.expectedMutantCount) {
      throw new Error(
        `campaign freeze: --expect-mutants ${args.expectedMutantCount} contradicts the pre-committed expectedMutantCount ${cfg.expectedMutantCount} in ${anchors}. The committed file is the pre-commitment; a number supplied on the command line after the run is not. Refusing rather than freezing against whichever one was typed last.`,
      );
    }
  }

  c.step("freeze");
  await freezeStageTo(args.reportPath, args.stage, args.expectedMutantCount, c.recordsDir);
  return 0;
}

/**
 * `lethal campaign anchors` — run the stage's pre-committed anchor gate over a report. Returns 0
 * when every checked anchor passed, 1 when one failed; throws when the gate could not be evaluated
 * at all (uncommitted records, unreadable report, invalid config, cardinality mismatch).
 */
export async function runCampaignAnchors(args: CampaignAnchorsArgs): Promise<number> {
  const c = resolveCampaign(args);
  const precommit = c.file("precommit.md");
  const anchors = c.file("anchors.json");
  const paths = committedPaths(c, [precommit, anchors]);
  c.step("assert-committed");
  await assertCampaignPathsCommitted(paths, { git: c.git, repoRoot: c.repoRoot });
  announceChecked(c, paths);

  // PR-479: anchors are pre-committed against a headless run's coverage; a bcdev-client report has none.
  const read = JSON.parse(await readFile(args.reportPath, "utf8")) as {
    backend?: unknown;
    alRunnerMeasure?: unknown;
  } & Pick<SessionReport, "recheckUnfinished">;
  refuseUnfinishedRecheck(read, args.reportPath);
  // PR-739: no gate accepts a measurement of an al-runner build.
  if (read.alRunnerMeasure !== undefined)
    throw new Error(
      `campaign anchors: ${args.reportPath} is a measure-mode run (--al-runner-measure ${String(read.alRunnerMeasure)}); a measurement of an al-runner build is never checked against a stage's anchors (PR-739).`,
    );
  const ran = read.backend;
  if (typeof ran === "string" && isBcdevClient(ran as BackendKind)) {
    throw new ClientNeverMixedError(
      "campaign anchors",
      `${args.reportPath} ran on ${ran}, and a stage's anchors are pre-committed against a headless run's coverage`,
    );
  }

  const outcome = await runAnchorCheck({
    reportPath: args.reportPath,
    configPath: anchors,
    ...(args.projectDir !== undefined ? { projectDir: args.projectDir } : {}),
    ...(args.onStep !== undefined ? { onStep: args.onStep } : {}),
  });
  for (const line of outcome.lines) c.log(line);
  return outcome.ok ? 0 : 1;
}

/**
 * R355: the version of `lethal campaign compare --json`'s document. New with R355, so 1. Bumped
 * when a field is renamed, removed or changes meaning, or when a value domain changes in either
 * direction; an added field does not bump it (`schemas/README.md` §Versioning).
 * 2 (R556): added the REQUIRED `identity` block and widened `identical` from the verdicts to the
 * verdicts plus the mutated text where both sides record a hash. `campaign-compare-v1.schema.json`
 * stays as published, so a stored v1 document stays checkable.
 */
export const CAMPAIGN_COMPARE_SCHEMA_VERSION = 2;

/**
 * R355: what compare knows about the two coverage modes. `verified: false` REQUIRES `statement`,
 * so a comparison whose mode could not be checked cannot be reported without saying so. A stage
 * frozen before R355 records no mode, and a report written before R252 records none either; both
 * are compared, never assumed. Two recorded modes that differ never reach here: compare refuses.
 */
export type CompareCoverageMode =
  | { readonly verified: true; readonly coverageMode: CoverageMode }
  | {
      readonly verified: false;
      readonly stageCoverageMode: CoverageMode | null;
      readonly reportCoverageMode: CoverageMode | null;
      readonly statement: string;
    };

/**
 * R556: what compare knows about mutant identity. `verified: true` only when the stage and the
 * report record the same identity scheme AND every paired mutant's mutated text was checked by its
 * hash AND at least one was (no paired row checks nothing, which is never "verified").
 * Otherwise `statement` says what was not checked: a stage frozen before R556 (no scheme, no hash),
 * a report with no scheme or no text (a redacted copy), or a scheme change. None is a refusal: keys
 * of unchanged mutants still compare, and the verdicts are compared either way.
 */
export type CompareIdentity =
  | { readonly verified: true; readonly identityScheme: number }
  | {
      readonly verified: false;
      readonly stageIdentityScheme: number | null;
      readonly reportIdentityScheme: number | null;
      /** Mutants whose mutated text could not be checked by its hash. */
      readonly textUnverified: number;
      readonly statement: string;
    };

/** R355: `lethal campaign compare`'s result, printed by `--json`. */
export interface CampaignCompareResult {
  readonly campaignCompareSchemaVersion: number;
  readonly stage: string;
  readonly baselinePath: string;
  readonly mutantCount: number;
  /**
   * True when every mutant matches: its verdicts, and its mutated text where both sides record a
   * hash (R556). Says nothing about the mode or what could not be checked: read `coverage` and
   * `identity`.
   */
  readonly identical: boolean;
  readonly differences: readonly string[];
  readonly coverage: CompareCoverageMode;
  readonly identity: CompareIdentity;
}

function compareIdentity(
  stage: string,
  stageScheme: number | undefined,
  reportScheme: number | undefined,
  cmp: MutantComparison,
): CompareIdentity {
  // `textVerified > 0`: with no row paired (every key moved), nothing was checked, and "all of
  // nothing verified" is the empty-vs-empty match this project refuses to call a pass.
  if (
    stageScheme !== undefined &&
    stageScheme === reportScheme &&
    cmp.textUnverified === 0 &&
    cmp.textVerified > 0
  ) {
    return { verified: true, identityScheme: stageScheme };
  }
  const notCaught = "a mutant changed under an unchanged key is not caught there";
  let statement: string;
  if (stageScheme === undefined) {
    statement = `identity UNVERIFIED: stage ${stage} predates R556 (no identity scheme, no mutated-text hash), so a mutant changed under an unchanged key is not caught. Re-freeze the stage to make this comparison check the text.`;
  } else if (reportScheme === undefined) {
    statement = `identity UNVERIFIED: the report records no identityScheme, so its keys may have been minted under another scheme; ${cmp.textUnverified} mutant(s) text-UNVERIFIED, ${notCaught}.`;
  } else if (stageScheme !== reportScheme) {
    statement =
      cmp.textVerified === 0
        ? `identity scheme changed (${stageScheme} -> ${reportScheme}), UNVERIFIED: no mutant's mutated text could be checked by its hash, so ${notCaught.replace(" there", "")}.`
        : `identity scheme changed (${stageScheme} -> ${reportScheme}): ${cmp.textVerified} mutant(s) checked by their mutated-text hash, ${cmp.textUnverified} text-UNVERIFIED (no hash on one side, or a twin's hash shared within its group).`;
  } else if (cmp.textUnverified === 0) {
    statement =
      "identity UNVERIFIED: no mutant paired with the stage under an unchanged key, so no mutated text was checked.";
  } else {
    statement = `identity UNVERIFIED for ${cmp.textUnverified} mutant(s): no mutated-text hash on one side (a stage frozen before R556, or a redacted report), so ${notCaught}.`;
  }
  return {
    verified: false,
    stageIdentityScheme: stageScheme ?? null,
    reportIdentityScheme: reportScheme ?? null,
    textUnverified: cmp.textUnverified,
    statement,
  };
}

function compareCoverage(
  stage: string,
  stageMode: CoverageMode | undefined,
  reportMode: CoverageMode | undefined,
): CompareCoverageMode {
  if (stageMode !== undefined && reportMode !== undefined) {
    if (stageMode !== reportMode) {
      throw coverageModeMismatch("campaign compare", stage, stageMode, reportMode);
    }
    return { verified: true, coverageMode: stageMode };
  }
  const reasons: string[] = [];
  if (stageMode === undefined) reasons.push(stageModeUnverified(stage));
  if (reportMode === undefined) {
    reasons.push(
      "coverage mode UNVERIFIED: the report records no coverageMode (written before R252), so the mode it ran under is unknown. A matching no-coverage or survived verdict proves nothing across coverage modes.",
    );
  }
  return {
    verified: false,
    stageCoverageMode: stageMode ?? null,
    reportCoverageMode: reportMode ?? null,
    statement: reasons.join(" "),
  };
}

/**
 * `lethal campaign compare` — diff a report against the stage's COMMITTED per-mutant baseline,
 * writing nothing.
 *
 * The difference from `freeze` is the whole reason this is its own verb: `assertMatchesBaseline`
 * mints a baseline when the file is absent, which is right for the run that establishes a stage and
 * catastrophic for a comparison — it would report "matches" against a file it had just written out
 * of the report it was comparing. So a missing baseline is a REFUSAL here, and nothing on disk is
 * created or modified on any path through this function.
 *
 * R355: refuses by name when the stage and the report both record a coverage mode and they differ.
 * When either records none, it still compares, and the result carries the unverified statement,
 * on the console and in `coverage`.
 */
export async function compareCampaignStage(args: CampaignArgsBase): Promise<CampaignCompareResult> {
  const c = resolveCampaign(args);
  const precommit = c.file("precommit.md");
  const baselinePath = c.file("baseline.json");
  const paths = committedPaths(c, [precommit, baselinePath]);
  c.step("assert-committed");
  // A baseline that does not exist is refused by the existence check inside this call, naming the
  // file — see `assertCampaignPathsCommitted`.
  await assertCampaignPathsCommitted(paths, { git: c.git, repoRoot: c.repoRoot });
  announceChecked(c, paths);

  const baseline = parseStageBaseline(
    await readFile(baselinePath, "utf8"),
    baselinePath,
    "campaign compare reads the committed stage baseline `campaign freeze` wrote; refusing to compare against it.",
  );
  const report = JSON.parse(await readFile(args.reportPath, "utf8")) as SessionReport;
  // R654 F3: a report of the retired .NET al-runner is refused by name.
  refuseRetiredV2Report(report, args.reportPath);
  refuseUnfinishedRecheck(report, args.reportPath);
  // PR-739: a measurement of an al-runner build is never compared with a stage.
  if (report.alRunnerMeasure !== undefined)
    throw new Error(
      `campaign compare: ${args.reportPath} is a measure-mode run (--al-runner-measure ${report.alRunnerMeasure}); a measurement of an al-runner build is never compared with a stage (PR-739).`,
    );
  const reportMode: unknown = report.coverageMode;
  if (reportMode !== undefined && !isCoverageMode(reportMode)) {
    throw new Error(
      `campaign compare: ${args.reportPath} records an unknown coverageMode ${JSON.stringify(reportMode)}. Refusing to compare a report whose mode cannot be read.`,
    );
  }

  // PR-479: a bcdev-client report and a headless stage (or the other way round) are never compared.
  const backendMixed = stageBackendMismatch(
    "campaign compare",
    args.stage,
    baseline.backend,
    report.backend,
  );
  if (backendMixed !== undefined) throw backendMixed;

  // Cardinality first, exactly as in `freeze` and `anchors`, with the committed baseline's own
  // length as the pre-commitment: a truncated report would otherwise be reported as "these N
  // mutants all agree", which is true and beside the point.
  c.step("cardinality");
  assertCardinality(report, baseline.entries.length, `${args.stage} compare`);

  c.step("coverage-mode");
  const coverage = compareCoverage(args.stage, baseline.coverageMode, reportMode);

  c.step("compare");
  const reportScheme: unknown = report.identityScheme;
  if (reportScheme !== undefined && !Number.isInteger(reportScheme)) {
    throw new Error(
      `campaign compare: ${args.reportPath} records a non-integer identityScheme ${JSON.stringify(reportScheme)}. Refusing to compare a report whose identity scheme cannot be read.`,
    );
  }
  const schemeOfReport = reportScheme as number | undefined;
  // R556: hashes compare row by row only under one recorded scheme (see `compareMutants`).
  const cmp = compareMutants(baseline.entries, normalizeForComparison(report), {
    sameScheme: baseline.identityScheme !== undefined && baseline.identityScheme === schemeOfReport,
  });
  const identity = compareIdentity(args.stage, baseline.identityScheme, schemeOfReport, cmp);
  const differences = cmp.differences;
  const n = baseline.entries.length;
  if (differences.length === 0) {
    const unverified = [
      ...(coverage.verified ? [] : ["coverage mode UNVERIFIED"]),
      ...(identity.verified ? [] : ["identity UNVERIFIED"]),
    ];
    c.log(
      coverage.verified && unverified.length === 0
        ? `[compare] ${args.stage}: identical — all ${n} mutant(s) match the committed baseline at ${baselinePath}, both under coverageMode "${coverage.coverageMode}"`
        : `[compare] ${args.stage}: verdicts match, ${unverified.join(", ")}, all ${n} mutant(s) match the committed baseline at ${baselinePath}`,
    );
  } else {
    c.log(
      `[compare] ${args.stage}: ${differences.length} per-mutant difference(s) against the committed baseline at ${baselinePath}:`,
    );
    for (const d of differences) c.log(`[compare]   - ${d}`);
    c.log(`[compare] RESULT: DIFFERENT (${differences.length} mutant(s))`);
  }
  if (!coverage.verified) c.log(`[compare] ${coverage.statement}`);
  if (!identity.verified) c.log(`[compare] ${identity.statement}`);
  return {
    campaignCompareSchemaVersion: CAMPAIGN_COMPARE_SCHEMA_VERSION,
    stage: args.stage,
    baselinePath,
    mutantCount: n,
    identical: differences.length === 0,
    differences,
    coverage,
    identity,
  };
}

/** `compareCampaignStage` as an exit code: 0 when every verdict matches, 1 otherwise. */
export async function runCampaignCompare(args: CampaignArgsBase): Promise<number> {
  return (await compareCampaignStage(args)).identical ? 0 : 1;
}
