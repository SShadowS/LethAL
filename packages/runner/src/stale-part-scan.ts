/**
 * R1486 (upstream #11038): which tests are not scored on al-runner because they read a page part after a host field edit.
 * Not scored, not "never sent": on the serve-entries transport an entry runs a whole codeunit, so such a test may still execute
 * there (it keeps the state it carries to later tests, as on BC); its row is never read. Because its false failure would stop
 * the tests after it, `alRunnerV3.stopGroups` is refused while any test is refused here (`StalePartStopGroupsError`).
 *
 * al-runner (edge-ea26b3cf3) does not refresh a page part's rows after a HOST field's validate writes them; BC does. A test that
 * edits a host field and then reads the part can pass on BC and fail on al-runner, which would kill a mutant BC would not. A false
 * kill is a wrong verdict, so the shape is refused on al-runner until #11038 is fixed (the caller scans only when
 * `!isBcServer(caps.kind)`).
 *
 * A static reading over the session's one parse of the test app (`TestAppModel`), in the style of restrictive-default.ts. A test
 * is refused when, on ONE TestPage variable, in statement order:
 * - a host field edit comes first: `<tp>.<control>.SetValue(..)`, `.Validate(..)`, `.Value := x`, or `.Value(x)` (three segments:
 *   on a TestPage a three-segment chain is a control of the page itself; `.Value` with no argument and not assigned is a read);
 * - and a part field read comes later: `<tp>.<part>.<field>.Value | AssertEquals | AsInteger | AsDecimal | AsDate | AsBoolean |
 *   AsTime | AsDateTime` (four segments).
 * Same-codeunit procedures are followed to depth 5 (plain calls, calls inside `with`, and `this.X(..)`); a TestPage passed as an
 * argument maps to the callee's parameter. Each `[HandlerFunctions]` handler of the test is walked as its own root (a page
 * handler receives the TestPage as a parameter). AL has no `TestPart` type and a procedure cannot return a TestPage (AL0134,
 * AL0159), so a part is reached only through a TestPage.
 *
 * Measured NOT affected (both runners, R1486's invented repro): a part's own action, a part field edit whose validate writes sibling rows, a
 * host action, and host navigation (`Next`). Only a host FIELD edit's validate leaves the part stale. They are not refused.
 *
 * Documented limits:
 * - the walk is flat: every branch and every `#if` arm counts, so an edit in an untaken branch refuses the test;
 * - wider than the shape on purpose: it does not resolve whether the host validate writes the part's source table (that needs the
 *   page and table sources, often BaseApp's). A refusal only withholds a test (a possible lost kill), never a wrong verdict;
 * - another codeunit's procedures (a library helper) are not followed: a host edit made there is missed;
 * - statement order is source order: in a loop that reads the part and then edits the host, the second pass's read is missed;
 * - a part inside a part (`<tp>.<part>.<subpart>.<field>`, five segments) is not matched.
 */
import { normalizeAlName } from "@lethal/engine";
import type { TestMethodRef } from "./backend";
import { testKeyOf } from "./selection";
import type { Proc, TestAppModel, Unit } from "./testpage-scan";

/** An exact prefix, like `TESTPAGE_NOT_RUN_PREFIX`, so classification reads the VERDICT. It must not match the TestPage or permission regexes. */
export const STALE_PART_NOT_RUN_PREFIX =
  "not scored: LethAL refused this test, because it reads a page part after editing a host field and al-runner may show the part's old rows; it may still execute inside its codeunit's run, but its result is never read";

/** R1486: `alRunnerV3.stopGroups` is on while a test is stale-part refused (see the header). */
export class StalePartStopGroupsError extends Error {
  constructor(readonly tests: readonly string[]) {
    super(
      `"alRunnerV3.stopGroups" is on, and ${tests.length} test(s) are not scored because they read a page part after a host field edit (R1486, upstream #11038): ${tests.join(", ")}. Such a test may still execute inside its codeunit's run, and a false failure there would stop the tests after it under stop groups, deciding their verdicts. Turn "alRunnerV3.stopGroups" off for this test app. A run in which no test is refused this way is not affected.`,
    );
    this.name = "StalePartStopGroupsError";
  }
}

export function stalePartNotRunMessage(reason: string): string {
  return `${STALE_PART_NOT_RUN_PREFIX} (${reason}).`;
}

export function isStalePartNotRunMessage(text: string | undefined): boolean {
  return text?.startsWith(STALE_PART_NOT_RUN_PREFIX) ?? false;
}

export const STALE_PART_DIAGNOSIS =
  "LethAL did not score these tests on al-runner (one may still execute inside its codeunit's run, but its result is never " +
  "read). Each one edits a field of a TestPage's host page (SetValue, or " +
  "Value assigned or called with an argument) and later reads a field of one of that page's parts, found by reading the test " +
  "source before the run. al-runner does not refresh a part's rows after a host field's validate writes them, and Business " +
  "Central does (upstream #11038), so the test could fail on al-runner and kill a mutant BC would not. The rule is wider than " +
  "the shape: it does not check that the validate writes the part's table. Mutants these tests alone cover are reported without them.";

const EDIT_MEMBERS = new Set(["setvalue", "validate"]);
const PART_READS = new Set([
  "value",
  "assertequals",
  "asinteger",
  "asdecimal",
  "asdate",
  "asboolean",
  "astime",
  "asdatetime",
]);
const MAX_DEPTH = 5;
const TESTPAGE_TYPE = /^testpage\b/i;

/** Split on dots outside double quotes; each segment loses its quotes. */
function segments(chain: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (const ch of chain) {
    if (ch === '"') quoted = !quoted;
    if (ch === "." && !quoted) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim().replace(/^"|"$/g, ""));
}

const isTestPage = (types: readonly string[] | undefined): boolean =>
  (types ?? []).some((t) => TESTPAGE_TYPE.test(t.replace(/\s+/g, " ").trim()));

interface State {
  /** TestPage identity -> the host control first edited on it. */
  readonly edited: Map<string, string>;
  reason: string | undefined;
}

/** `bound` maps a parameter name (normalised) to the caller's TestPage identity. */
function walk(
  proc: Proc,
  unit: Unit,
  depth: number,
  bound: ReadonlyMap<string, string>,
  stack: Set<Proc>,
  st: State,
): void {
  if (stack.has(proc) || depth > MAX_DEPTH) return;
  stack.add(proc);
  const identOf = (raw: string): string | undefined => {
    const n = normalizeAlName(raw);
    const b = bound.get(n);
    if (b !== undefined) return b;
    if (proc.scope.has(n))
      return isTestPage(proc.scope.get(n)) ? `${proc.display}|${n}` : undefined;
    return isTestPage(unit.globals.get(n)) ? `global|${n}` : undefined;
  };
  /** Follows a call of a same-codeunit procedure, binding TestPage arguments to its parameters. */
  const follow = (
    name: string,
    args: number,
    argFacts: NonNullable<Proc["sites"]>[number]["argFacts"],
  ) => {
    const target = unit.procs.find((p) => p.name === normalizeAlName(name) && p.params === args);
    if (target === undefined) return;
    const next = new Map<string, string>();
    for (const f of argFacts) {
      if (f.k !== "expr" || f.recv.k !== "name") continue;
      const id = identOf(f.recv.name);
      const param = target.paramNames[f.at];
      if (id !== undefined && param !== undefined) next.set(normalizeAlName(param), id);
    }
    walk(target, unit, depth + 1, next, stack, st);
  };
  for (const s of proc.sites ?? []) {
    if (st.reason !== undefined) break;
    if (s.kind === "member") {
      const segs = segments(`${s.receiver}.${s.member}`);
      const [first, control, field, last] = segs;
      if (first === undefined) continue;
      // `this.Helper(..)` is a same-codeunit call.
      if (segs.length === 2 && control !== undefined && normalizeAlName(first) === "this") {
        follow(control, s.args, s.argFacts);
        continue;
      }
      const id = identOf(first);
      if (id === undefined) continue;
      if (segs.length === 3 && control !== undefined && field !== undefined) {
        const m = normalizeAlName(field);
        if (EDIT_MEMBERS.has(m) || (m === "value" && (s.assigned === true || s.args >= 1)))
          if (!st.edited.has(id)) st.edited.set(id, control);
      } else if (segs.length === 4 && control !== undefined && field !== undefined) {
        const m = normalizeAlName(last ?? "");
        const edit = st.edited.get(id);
        // `.Value := x` and `.Value(x)` on a part field are edits, not reads
        if (
          edit !== undefined &&
          PART_READS.has(m) &&
          s.assigned !== true &&
          !(m === "value" && s.args >= 1)
        )
          st.reason = `TestPage variable ${first} edits host field ${edit} and then reads part ${control}.${field}`;
      }
    } else follow(s.name, s.args, s.argFacts);
  }
  stack.delete(proc);
}

/** Refused tests, keyed by `testKeyOf`, with the reason. A test the model cannot find is not refused. */
export function staleSessionPartRefused(
  model: TestAppModel,
  tests: readonly TestMethodRef[],
): Map<string, string> {
  const out = new Map<string, string>();
  for (const t of tests) {
    for (const unit of model.units.filter((u) => u.id === t.codeunitId)) {
      const decl = unit.procs.find((p) => p.name === normalizeAlName(t.method) && p.params === 0);
      if (decl === undefined) continue;
      // The test, then each `[HandlerFunctions]` handler as its own root: a page handler gets the
      // TestPage as its parameter and can edit and read it there.
      const roots = [decl, ...decl.handlers.flatMap((h) => unit.procs.filter((p) => p.name === h))];
      const reason = roots
        .map((root) => {
          const st: State = { edited: new Map(), reason: undefined };
          walk(root, unit, 0, new Map(), new Set(), st);
          return st.reason;
        })
        .find((r) => r !== undefined);
      if (reason !== undefined) {
        out.set(testKeyOf(t), reason);
        break;
      }
    }
  }
  return out;
}
