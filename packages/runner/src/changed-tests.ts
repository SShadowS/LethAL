/**
 * Which tests an edit of the test app can have changed, from the source of both sides: the one an
 * older run kept (R1540) and today's. Finer than comparing two digests in one way, and wider in
 * another:
 * - a digest holds every subscriber codeunit, so an edit of ONE mock with hand-bound subscribers
 *   moves every test's digest. Here such an edit counts only for the tests that can bind the mock;
 * - no digest holds the text outside the objects, or the place of a procedure among the `#if`
 *   lines of its codeunit (R1541). Here both count.
 *
 * In doubt a test counts as changed. Each side is walked alone and leaves only hashes, so two
 * models of a large app are never in memory together.
 */
import { type ALSyntaxNode, normalizeAlName, parseAL, wrapRoot } from "@lethal/engine";
import type { TestMethodRef } from "./backend";
import {
  type DigestInputs,
  foldSubscriber,
  reachLines,
  subscriberFold,
  testDigestKey,
  unitKeyMissing,
  unitKeys,
  walkTest,
} from "./test-digest";
import {
  type Proc,
  type ReachState,
  Scanner,
  type Unit,
  buildTestAppModel,
  newReachState,
  normalizeSource,
  sha256,
} from "./testpage-scan";

/** One side of the comparison. `inputs.closedWorld` must be the same on both. */
export interface TestAppSide {
  readonly files: ReadonlyArray<{ readonly path: string; readonly text: string }>;
  readonly tests: readonly TestMethodRef[];
  readonly inputs: DigestInputs;
}

export type ChangeCause =
  /** Code the test reaches, its own included. */
  | "code"
  /** Text outside the objects of a file it reaches, or a member's place among `#if` lines. */
  | "around"
  /** A mock with hand-bound subscribers that it can bind. */
  | "mock"
  /** Code that runs for every test: always-on subscribers, extensions, install code. */
  | "shared"
  | "dependency"
  | "build"
  /** The walk cannot say what the test, or the shared code, reaches. */
  | "unfollowed";

export interface ChangedTests {
  readonly changed: ReadonlyArray<{
    readonly ref: TestMethodRef;
    readonly causes: readonly ChangeCause[];
  }>;
  readonly added: readonly TestMethodRef[];
  readonly gone: readonly TestMethodRef[];
  /**
   * Today's tests of every codeunit that holds one of the above. Tests of one codeunit share its
   * variables, so an edit of one can change what the next one does.
   */
  readonly codeunits: readonly TestMethodRef[];
  /** Why every test counts, when the walk could not tell them apart. */
  readonly everyTest?: string;
}

interface FileFacts {
  /** What no digest holds of this file. Empty for most files. */
  readonly around: string;
  readonly dotnet: string;
  /** An object whose header is split by `#if`: the model does not hold it. */
  readonly splitHeader: boolean;
  /** Codeunit id -> whether its subscribers surely run only while a test holds it bound. */
  readonly handBound: ReadonlyMap<number, boolean>;
}

const SILENT = /comment$|^preproc_(end)?region$/;
const isSilent = (n: ALSyntaxNode): boolean =>
  SILENT.test(n.rawKind) || (n.rawKind === "pragma" && /^#pragma\s+warning\b/i.test(n.text));

/**
 * `node`'s text without its `member`s and without comments, regions and `#pragma warning`. A
 * member leaves its mark only when there is an `#if` or another pragma among them: elsewhere its
 * place says nothing.
 */
function textAround(
  source: string,
  node: ALSyntaxNode,
  member: (n: ALSyntaxNode) => string | undefined,
): { text: string; placed: boolean } {
  const cuts: Array<{ from: number; to: number; mark: string }> = [];
  let placed = false;
  const walk = (n: ALSyntaxNode): void => {
    for (const c of n.namedChildren) {
      const mark = isSilent(c) ? "" : member(c);
      if (mark !== undefined) {
        cuts.push({ from: c.startIndex, to: c.endIndex, mark });
        continue;
      }
      placed ||= c.rawKind === "pragma" || c.rawKind.startsWith("preproc_conditional");
      walk(c);
    }
  };
  walk(node);
  let out = "";
  let at = node.startIndex;
  for (const c of cuts) {
    out += `${source.slice(at, c.from)} ${placed ? c.mark : ""}\n`;
    at = c.to;
  }
  const lines = normalizeSource(out + source.slice(at, node.endIndex)).split("\n");
  return {
    text: lines
      .map((l) => l.trim())
      .filter((l) => l !== "")
      .join("\n"),
    placed,
  };
}

const nameOf = (n: ALSyntaxNode): string | undefined =>
  n.namedChildren.find((c) => c.rawKind === "identifier" || c.rawKind === "quoted_identifier")
    ?.text;

/**
 * Stricter than `Unit.subscriber`, which searches the text: a comment or one `#if` arm must not
 * make an always-on subscriber look like a mock. The property stands directly in the object, says
 * exactly `Manual`, and the codeunit is not single-instance, whose binding could outlive the test
 * codeunit.
 */
function isHandBound(codeunit: ALSyntaxNode): boolean {
  const body = codeunit.namedChildren.find((c) => c.rawKind === "declaration_body");
  const manual = body?.namedChildren.some(
    (c) =>
      c.rawKind === "property" && /^\s*EventSubscriberInstance\s*=\s*Manual\s*;?\s*$/i.test(c.text),
  );
  let maybeSingle = false;
  const walk = (n: ALSyntaxNode): void => {
    for (const c of n.namedChildren) {
      if (c.rawKind === "property")
        maybeSingle ||=
          /SingleInstance/i.test(c.text) &&
          !/^\s*SingleInstance\s*=\s*false\s*;?\s*$/i.test(c.text);
      else if (c.rawKind.startsWith("preproc_")) walk(c);
    }
  };
  if (body !== undefined) walk(body);
  return manual === true && !maybeSingle;
}

function factsOf(source: string): FileFacts {
  const inner: string[] = [];
  const dotnet: string[] = [];
  const handBound = new Map<number, boolean>();
  let splitHeader = false;
  const outer = textAround(source, wrapRoot(parseAL(source)), (n) => {
    if (n.rawKind === "preproc_split_declaration") splitHeader = true;
    if (n.rawKind === "dotnet_declaration") {
      dotnet.push(normalizeSource(n.text));
      return "";
    }
    const name = nameOf(n);
    // An object the model holds is hashed there. One without a readable name stays as text.
    if (!n.rawKind.endsWith("_declaration") || n.rawKind === "namespace_declaration") return;
    if (n.rawKind === "preproc_split_declaration" || name === undefined) return;
    const id = n.namedChildren.find((c) => c.rawKind === "integer")?.text ?? "";
    if (n.rawKind === "codeunit_declaration") {
      handBound.set(Number(id), isHandBound(n) && handBound.get(Number(id)) !== false);
      // Everything but the procedures is in the codeunit's own hash, but not where they stand.
      const members = textAround(source, n, (m) => {
        if (m.rawKind === "attribute_item") return "";
        if (m.rawKind !== "procedure" && m.rawKind !== "trigger_declaration") return undefined;
        return `<${m.rawKind} ${nameOf(m) ?? ""}>`;
      });
      if (members.placed) inner.push(members.text);
    }
    return `<${n.rawKind} ${id} ${name}>`;
  });
  return {
    around: [outer.text, ...inner].filter((t) => t !== "").join("\n"),
    dotnet: dotnet.join("\n"),
    splitHeader,
    handBound,
  };
}

const NAME = String.raw`(?:"[^"]*"|[^\s".,;:()\[\]]+)`;
const CODEUNIT_TYPE = new RegExp(
  String.raw`"[^"]*"|\bcodeunit\s+(${NAME}(?:\s*\.\s*${NAME})*)|\b(codeunit|interface)\b`,
  "gi",
);
const COMMENT = /("[^"]*")|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;

/** Which mocks a piece of code can hold, and so can bind. */
class MockReader {
  private readonly cache = new Map<Unit | Proc, ReadonlySet<Unit>>();
  private readonly byName = new Map<string, Unit[]>();
  /** A mock behind any interface: `extends`, a dependency's interface among them, is not read. */
  private readonly behindInterface: readonly Unit[];
  /** `Proc.idRefs` does not keep a number below 1000. */
  private readonly lowIds: readonly Unit[];

  constructor(readonly mocks: ReadonlySet<Unit>) {
    for (const m of mocks)
      for (const k of new Set([m.name, String(m.id)]))
        this.byName.set(k, [...(this.byName.get(k) ?? []), m]);
    this.behindInterface = [...mocks].filter((m) => m.implements.length > 0);
    this.lowIds = [...mocks].filter((m) => m.id < 1000);
  }

  private named(raw: string): readonly Unit[] {
    const last = new RegExp(`${NAME}\\s*$`).exec(raw)?.[0]?.trim() ?? raw;
    return this.byName.get(normalizeAlName(last.replace(/^"|"$/g, ""))) ?? [];
  }

  private ofType(type: string): readonly Unit[] {
    const out: Unit[] = [];
    const plain = type.replace(COMMENT, (_all, quoted: string | undefined) => quoted ?? " ");
    for (const [, name, word] of plain.matchAll(CODEUNIT_TYPE)) {
      if (name !== undefined) out.push(...this.named(name));
      else if (word?.toLowerCase() === "interface") out.push(...this.behindInterface);
      else if (word !== undefined) out.push(...this.mocks); // a codeunit of no readable name
    }
    return out;
  }

  private read(x: Unit | Proc): ReadonlySet<Unit> {
    const known = this.cache.get(x);
    if (known !== undefined) return known;
    const types = "unit" in x ? [...x.scope.values(), [x.returnType ?? ""]] : x.globals.values();
    const out = new Set([...types].flat().flatMap((t) => this.ofType(t)));
    if ("unit" in x) for (const r of x.idRefs) for (const m of this.named(r)) out.add(m);
    else if (this.mocks.has(x)) out.add(x);
    this.cache.set(x, out);
    return out;
  }

  /** The mocks `code` names, holds or reaches. */
  in(code: Iterable<Unit | Proc>): Set<Unit> {
    const out = new Set(this.lowIds);
    for (const x of code) for (const m of this.read(x)) out.add(m);
    return out;
  }
}

interface TestFacts {
  readonly ref: TestMethodRef;
  readonly code: string;
  readonly around: string;
  readonly followed: boolean;
  /** The keys of the mocks it can bind. */
  readonly mocks: ReadonlySet<string>;
}

/** What one side leaves behind: hashes and names, no model. */
interface SideFacts {
  readonly tests: ReadonlyMap<string, TestFacts>;
  /** Mock key -> hash of it with everything it reaches. */
  readonly mocks: ReadonlyMap<string, string>;
  /** The mocks the shared code can bind. */
  readonly sharedMocks: ReadonlySet<string>;
  /** The hash every digest holds, and the same without the mocks. */
  readonly subscribers: string;
  readonly shared: string;
  readonly everyTest: string | undefined;
}

const hashLines = (lines: readonly string[]): string => sha256([...lines].sort().join("\n"));

/** The facts of one side. Throws `TestDigestError` for a test its source does not declare. */
function sideFacts(side: TestAppSide): SideFacts {
  const facts = new Map(side.files.map((f) => [f.path, factsOf(f.text)]));
  const model = buildTestAppModel(side.files);
  const scanner = new Scanner(model, side.inputs.closedWorld);
  const keys = unitKeys(model);
  const keyOf = (u: Unit): string => keys.get(u) ?? unitKeyMissing(u);
  const aroundLines = (units: Iterable<Unit>): string[] =>
    [...new Set(units)]
      .map((u) => [keyOf(u), facts.get(u.file)?.around ?? ""] as const)
      .filter(([, text]) => text !== "")
      .map(([k, text]) => `${k} ${sha256(text)}`);

  const mocks = new Set(
    model.units.filter((u) => u.subscriber && facts.get(u.file)?.handBound.get(u.id) === true),
  );
  const reader = new MockReader(mocks);
  const next = new Map<Unit, ReadonlySet<Unit>>();
  const mockHashes = new Map<string, string>();
  for (const m of mocks) {
    const st = newReachState();
    foldSubscriber(scanner, m, st);
    scanner.foldIdTargets(st);
    next.set(m, reader.in([...st.units, ...st.procs]));
    const lines = [`C ${m.textHash}`, ...reachLines(st, keys), ...aroundLines([m, ...st.units])];
    mockHashes.set(keyOf(m), hashLines(lines));
  }
  // A bound mock's code can bind another one.
  const bindable = (code: Iterable<Unit | Proc>): Set<string> => {
    const all = reader.in(code);
    for (const m of all) for (const n of next.get(m) ?? []) all.add(n); // a Set visits what is added
    return new Set([...all].map(keyOf));
  };

  const full = subscriberFold(scanner, model, keys);
  const rest = subscriberFold(scanner, model, keys, (u) => !mocks.has(u));
  const everywhere = [
    ...rest.reached.units,
    ...model.units.filter((u) => u.subscriber && !mocks.has(u)),
    ...model.objects.filter((o) => /extension$|^permissionset$|^enum$/.test(o.kind)),
  ];
  const dotnet = [...facts.values()].map((f) => f.dotnet).filter((t) => t !== "");
  const app = sha256(model.fileHashes.join("\n"));

  const tests = new Map<string, TestFacts>();
  for (const [i, ref] of side.tests.entries()) {
    if (i % 1024 === 1023) Bun.gc(false);
    const st: ReachState = walkTest(scanner, model, ref);
    const own = model.units.filter((u) => u.id === ref.codeunitId);
    const lines = reachLines(st, keys);
    if (st.fallback !== undefined) lines.push(`A ${app}`);
    tests.set(testDigestKey(ref), {
      ref,
      code: hashLines(lines),
      around: hashLines(aroundLines([...st.units, ...own])),
      followed: st.fallback === undefined,
      mocks: bindable([
        ...st.units,
        ...st.procs,
        ...own.flatMap((u) => [u, ...u.procs, ...u.triggers]),
      ]),
    });
  }
  const split = [...facts].find(([, f]) => f.splitHeader)?.[0];
  return {
    tests,
    mocks: mockHashes,
    sharedMocks: bindable([...rest.reached.units, ...rest.reached.procs]),
    subscribers: full.hash,
    shared: hashLines([rest.hash, ...aroundLines(everywhere), ...dotnet]),
    everyTest:
      full.fallback ??
      (split !== undefined ? `${split} has an object whose header is split by #if` : undefined),
  };
}

/**
 * The tests that differ between two sides. `mocksEndWithCodeunit`: the runner's record says that a
 * hand-bound subscriber does not outlive its test codeunit; without that every changed mock counts
 * for every test.
 */
export function changedTests(
  was: TestAppSide,
  is: TestAppSide,
  mocksEndWithCodeunit: boolean,
): ChangedTests {
  const a = sideFacts(was);
  Bun.gc(true);
  const b = sideFacts(is);

  const mocks = [...new Set([...a.mocks.keys(), ...b.mocks.keys()])].filter(
    (k) => a.mocks.get(k) !== b.mocks.get(k),
  );
  const everyTest = a.everyTest ?? b.everyTest;
  const forAll = new Set<ChangeCause>();
  if (everyTest !== undefined) forAll.add("unfollowed");
  if (was.inputs.dependencies !== is.inputs.dependencies) forAll.add("dependency");
  if (was.inputs.buildInputs !== is.inputs.buildInputs) forAll.add("build");
  // The last part: what every digest holds moved, and no part read here says why.
  if (a.shared !== b.shared || (a.subscribers !== b.subscribers && mocks.length === 0))
    forAll.add("shared");
  if (mocks.some((m) => !mocksEndWithCodeunit || a.sharedMocks.has(m) || b.sharedMocks.has(m)))
    forAll.add("mock");

  const changed: Array<{ ref: TestMethodRef; causes: readonly ChangeCause[] }> = [];
  const added: TestMethodRef[] = [];
  for (const [key, now] of b.tests) {
    const old = a.tests.get(key);
    if (old === undefined) {
      added.push(now.ref);
      continue;
    }
    const causes = new Set(forAll);
    if (old.code !== now.code) causes.add(old.followed && now.followed ? "code" : "unfollowed");
    if (old.around !== now.around) causes.add("around");
    if (mocks.some((m) => old.mocks.has(m) || now.mocks.has(m))) causes.add("mock");
    if (causes.size > 0) changed.push({ ref: now.ref, causes: [...causes].sort() });
  }
  const gone = [...a.tests].filter(([key]) => !b.tests.has(key)).map(([, t]) => t.ref);
  const ids = new Set([...changed.map((c) => c.ref), ...added, ...gone].map((r) => r.codeunitId));
  return {
    changed,
    added,
    gone,
    codeunits: is.tests.filter((t) => ids.has(t.codeunitId)),
    ...(everyTest !== undefined ? { everyTest } : {}),
  };
}
