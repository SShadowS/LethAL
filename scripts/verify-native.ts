/**
 * R1424: the two native-parser checks CI runs beside verify.ts, so that a passing VERIFY means what a passing CI means.
 * verify.ts runs them when it is FULL or when `engine` is named.
 *
 * They need cargo and the pinned clang. Where one is missing they are SKIPPED by name, in the step's line and in the
 * receipt, and never counted as passed. A missing tool is a FAILURE under CI, and when packages/engine/native/ differs
 * from origin/master (or git cannot say): then nobody has run the tests on that code.
 */
import { clangCc } from "./build-native-parser";

export const NATIVE_DIR = "packages/engine/native";

export const NATIVE_STEPS: readonly { readonly name: string; readonly cmd: readonly string[] }[] = [
  { name: "Rust tests", cmd: ["bun", "scripts/build-native-parser.ts", "--test"] },
  { name: "notices check", cmd: ["bun", "scripts/native-notices.ts", "--check"] },
];

export interface NativeIo {
  /** Why the checks cannot run here (no cargo, no pinned clang), or undefined when they can. */
  missingTool(): string | undefined;
}

/** The real one. `which` and `clang`: test seams. */
export function missingNativeTool(
  which: (cmd: string) => string | null = Bun.which,
  clang: () => string = clangCc,
): string | undefined {
  if (which("cargo") === null) return "cargo is not on PATH";
  try {
    clang();
    return undefined;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/** Whether native/ differs from origin/master: commits, edits and untracked files. True when git cannot say. */
export function nativeChanged(git: (args: string[]) => string): boolean {
  try {
    const base = git(["merge-base", "HEAD", "origin/master"]).trim();
    if (base === "") return true;
    return (
      git(["diff", "--name-only", base, "--", NATIVE_DIR]).trim() !== "" ||
      git(["status", "--porcelain", "--", NATIVE_DIR]).trim() !== ""
    );
  } catch {
    return true;
  }
}

export interface NativeResult {
  readonly ok: boolean;
  readonly lines: readonly string[];
  /** Set when the checks did not run but the run may go on: the receipt must carry it. */
  readonly skipped?: string;
}

export async function nativeStep(o: {
  readonly io: NativeIo;
  readonly ci: boolean;
  readonly git: (args: string[]) => string;
  readonly exec: (cmd: string[]) => Promise<{ code: number; output: string }>;
  readonly log: (output: string) => string;
}): Promise<NativeResult> {
  const missing = o.io.missingTool();
  const names = NATIVE_STEPS.map((s) => s.name).join(", ");
  if (missing !== undefined) {
    const why = o.ci
      ? "CI must run them"
      : nativeChanged(o.git)
        ? `${NATIVE_DIR}/ differs from origin/master, so they must run`
        : undefined;
    if (why !== undefined)
      return { ok: false, lines: [`native checks (${names}): FAIL, ${why}: ${missing}`] };
    return {
      ok: true,
      lines: [`native checks (${names}): SKIPPED, not passed: ${missing}`],
      skipped: `native checks SKIPPED, not passed: ${names}`,
    };
  }
  const lines: string[] = [];
  let ok = true;
  for (const s of NATIVE_STEPS) {
    const r = await o.exec([...s.cmd]);
    if (r.code === 0) {
      lines.push(`native ${s.name}: ok`);
      continue;
    }
    ok = false;
    lines.push(`native ${s.name}: FAIL (exit ${r.code}), log ${o.log(r.output)}`);
    const seen = r.output
      .split(/\r?\n/)
      .filter((l) => /\.\.\. FAILED$|panicked at|^error|out of date/.test(l));
    lines.push(...seen.slice(0, 20).map((l) => `  ${l}`));
  }
  return { ok, lines };
}
