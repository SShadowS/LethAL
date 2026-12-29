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
  closedWorldTag,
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
  /** Code that runs for every test (always-on subscribers, extensions, install code), and objects
   *  no walk follows to a test (an enum). */
  | "shared"
  /** The tests of its codeunit stand in another order. */
  | "order"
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
  /** The older tests of those codeunits, under the names they had then. */
  readonly thenTests: readonly TestMethodRef[];
  /** Why every test counts, when the walk could not tell them apart. */
  readonly everyTest?: string;
  /** Edited, new or deleted code that no test is seen to reach, on either side: a road to it is not read here. */
  readonly unseen: readonly string[];
}

interface FileFacts {
  /** What no digest holds of this file. Empty for most files. */
  readonly around: string;
  readonly dotnet: string;
  /** An object whose header is split by `#if`: the model does not hold it. */
  readonly splitHeader: boolean;
  /** Codeunit id -> whether its subscribers surely run only while a test holds it bound. */
  readonly handBound: ReadonlyMap<number, boolean>;
  /** The ids of the codeunits that say `[EventSubscriber(` anywhere. */
  readonly subscribing: ReadonlySet<number>;
}

const SILENT = /comment$|^preproc_(end)?region$/;
const isSilent = (n: ALSyntaxNode): boolean =>
  SILENT.test(n.rawKind) || (n.rawKind === "pragma" && /^#pragma\s+warning\b/i.test(n.text));

/**
 * `node`'s text without its `member`s and without comments, regions and `#pragma warning`. A
 * member leaves its mark only where its place says something: inside an `#if`, and everywhere when
 * there is another pragma, which holds for what follows it.
 */
function textAround(
  source: string,
  node: ALSyntaxNode,
  member: (n: ALSyntaxNode) => string | undefined,
): { text: string; placed: boolean } {
  const cuts: Array<{ from: number; to: number; mark: string; inArm: boolean }> = [];
  let pragma = false;
  let arms = false;
  const walk = (n: ALSyntaxNode, inArm: boolean): void => {
    for (const c of n.namedChildren) {
      const mark = isSilent(c) ? "" : member(c);
      if (mark !== undefined) {
        cuts.push({ from: c.startIndex, to: c.endIndex, mark, inArm });
        continue;
      }
      const conditional = c.rawKind.startsWith("preproc_conditional");
      pragma ||= c.rawKind === "pragma";
      arms ||= conditional;
      walk(c, inArm || conditional);
    }
  };
  walk(node, false);
  let out = "";
  let at = node.startIndex;
  for (const c of cuts) {
    out += `${source.slice(at, c.from)} ${pragma || c.inArm ? c.mark : ""}\n`;
    at = c.to;
  }
  const lines = normalizeSource(out + source.slice(at, node.endIndex)).split("\n");
  return {
    text: lines
      .map((l) => l.trim())
      .filter((l) => l !== "")
      .join("\n"),
    placed: pragma || arms,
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
  const subscribing = new Set<number>();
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
      if (/\[\s*EventSubscriber\s*\(/i.test(n.text)) subscribing.add(Number(id));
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
    subscribing,
  };
}

const QUOTED = String.raw`"(?:[^"]|"")*"`;
const NAME = String.raw`(?:${QUOTED}|[^\s".,;:()\[\]]+)`;
const CODEUNIT_TYPE = new RegExp(
  String.raw`${QUOTED}|\bcodeunit\s+(${NAME}(?:\s*\.\s*${NAME})*)|\b(interface)\b`,
  "gi",
);
const COMMENT = new RegExp(String.raw`(${QUOTED})|/\*[\s\S]*?\*/|//[^\n]*`, "g");
const LAST_NAME = new RegExp(`${NAME}\\s*$`);

/** Which mocks a piece of code can hold, and so can bind. */
class MockReader {
  private readonly cache = new Map<Unit | Proc, ReadonlySet<Unit>>();
  private readonly byName = new Map<string, Unit[]>();
  /** A mock behind any interface: `extends`, a dependency's interface among them, is not read. */
  private readonly behindInterface: readonly Unit[];

  constructor(readonly mocks: ReadonlySet<Unit>) {
    for (const m of mocks)
      for (const k of new Set([m.name, String(m.id)]))
        this.byName.set(k, [...(this.byName.get(k) ?? []), m]);
    this.behindInterface = [...mocks].filter((m) => m.implements.length > 0);
  }

  private named(raw: string): readonly Unit[] {
    const last = LAST_NAME.exec(raw)?.[0]?.trim() ?? raw;
    const name = /^\d+$/.test(last) ? String(Number(last)) : last.replace(/^"|"$/g, "");
    return this.byName.get(normalizeAlName(name)) ?? [];
  }

  private ofType(type: string): readonly Unit[] {
    const out: Unit[] = [];
    const plain = type.replace(COMMENT, (_all, quoted: string | undefined) => quoted ?? " ");
    for (const [, name, anInterface] of plain.matchAll(CODEUNIT_TYPE)) {
      if (name !== undefined) out.push(...this.named(name));
      else if (anInterface !== undefined) out.push(...this.behindInterface);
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
    const out = new Set<Unit>();
    for (const x of code) for (const m of this.read(x)) out.add(m);
    return out;
  }
}

interface TestFacts {
  readonly ref: TestMethodRef;
  readonly code: string;
  readonly around: string;
  readonly followed: boolean;
  /** Where it stands among the procedures of the test app. */
  readonly place: number;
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
  /** The hash of all code and text that every test can feel, the mocks left out. */
  readonly shared: string;
  readonly everyTest: string | undefined;
  /** Every piece of code by its key: its hash, and whether a test, a mock or the shared code reaches it. */
  readonly pieces: ReadonlyMap<string, { readonly hash: string; readonly seen: boolean }>;
}

const hashLines = (lines: readonly string[]): string => sha256([...lines].sort().join("\n"));

/** The kinds of object whose code the walk follows to the tests that reach it. */
const WALKED = /^(table|page|report|query|xmlport)$/;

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
  let unfollowed: string | undefined;
  const seen = new Set<Unit | Proc>();
  const see = (st: Pick<ReachState, "units" | "procs">): void => {
    for (const x of [...st.units, ...st.procs]) seen.add(x);
  };
  const foldWhole = (us: Iterable<Unit>): ReachState => {
    const st = newReachState();
    for (const u of us) foldSubscriber(scanner, u, st);
    scanner.foldIdTargets(st);
    unfollowed ??= st.fallback;
    see(st);
    return st;
  };
  for (const m of mocks) {
    const st = foldWhole([m]);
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

  const rest = subscriberFold(scanner, model, keys, (u) => !mocks.has(u));
  unfollowed ??= rest.fallback;
  see(rest.reached);
  // The fold misses a subscriber with an `#if` between its attribute and its procedure, and every
  // object the walk does not follow, an enum among them (R1541).
  const missed = model.units.filter(
    (u) => !u.subscriber && facts.get(u.file)?.subscribing.has(u.id) === true,
  );
  const missedReach = foldWhole(missed);
  const objects = model.objects.filter((o) => !WALKED.test(o.kind));
  const sharedUnits = [...rest.reached.units, ...missedReach.units];
  const shared = [
    rest.hash,
    ...[...missed, ...objects].map((u) => `O ${keyOf(u)} ${u.textHash}`),
    ...reachLines(missedReach, keys),
    ...aroundLines([...sharedUnits, ...objects]),
    ...[...facts.values()].map((f) => f.dotnet).filter((t) => t !== ""),
  ];
  const app = sha256(model.fileHashes.join("\n"));
  const places = new Map(
    model.units.flatMap((u) => u.procs.map((p) => `${u.id}::${p.name}`)).map((k, i) => [k, i]),
  );

  const tests = new Map<string, TestFacts>();
  for (const [i, ref] of side.tests.entries()) {
    if (i % 1024 === 1023) Bun.gc(false);
    const st: ReachState = walkTest(scanner, model, ref);
    see(st);
    const own = model.units.filter((u) => u.id === ref.codeunitId);
    const lines = reachLines(st, keys);
    if (st.fallback !== undefined) lines.push(`A ${app}`);
    tests.set(testDigestKey(ref), {
      ref,
      code: hashLines(lines),
      around: hashLines(aroundLines(st.units)),
      followed: st.fallback === undefined,
      place: places.get(`${ref.codeunitId}::${normalizeAlName(ref.method)}`) ?? -1,
      mocks: bindable([
        ...st.units,
        ...st.procs,
        ...own.flatMap((u) => [u, ...u.procs, ...u.triggers]),
      ]),
    });
  }
  const split = [...facts].find(([, f]) => f.splitHeader)?.[0];
  const pieces = new Map<string, { hash: string; seen: boolean }>();
  for (const u of [...model.units, ...model.objects.filter((o) => WALKED.test(o.kind))]) {
    // A subscriber's whole text is in a hash that some test, or every test, answers for.
    if (u.subscriber || missed.includes(u)) continue;
    pieces.set(keyOf(u), { hash: u.partsHash, seen: seen.has(u) });
    // Another object's `partsHash` holds its procedures too.
    if (u.kind === "codeunit")
      for (const p of u.procs) pieces.set(p.key, { hash: p.spanHash, seen: seen.has(p) });
  }
  return {
    pieces,
    tests,
    mocks: mockHashes,
    sharedMocks: bindable([...sharedUnits, ...rest.reached.procs, ...missedReach.procs]),
    shared: hashLines(shared),
    everyTest:
      unfollowed ??
      (split !== undefined ? `${split} has an object whose header is split by #if` : undefined),
  };
}

/**
 * The codeunits whose tests stand in another order: a test can see what the one before it left in
 * the codeunit's variables. Only tests of both sides are compared.
 */
function reordered(a: SideFacts, b: SideFacts): Set<number> {
  const out = new Set<number>();
  const last = new Map<number, number>();
  const both = [...b.tests].flatMap(([key, now]) => {
    const old = a.tests.get(key);
    return old === undefined ? [] : [{ id: now.ref.codeunitId, was: old.place, is: now.place }];
  });
  for (const t of both.sort((x, y) => x.is - y.is)) {
    if ((last.get(t.id) ?? -1) > t.was) out.add(t.id);
    last.set(t.id, t.was);
  }
  return out;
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
  if (closedWorldTag(was.inputs.closedWorld) !== closedWorldTag(is.inputs.closedWorld))
    throw new Error("changed-tests.ts: the two sides were read under different closed worlds");
  if (was.inputs.installed !== undefined || is.inputs.installed !== undefined)
    throw new Error("changed-tests.ts: a server's installed apps are not compared here");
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
  if (a.shared !== b.shared) forAll.add("shared");
  const binders = [a, b].flatMap((s) => [
    s.sharedMocks,
    ...[...s.tests.values()].map((t) => t.mocks),
  ]);
  // The last part: an edited mock that nothing here can bind is bound by a road not read here.
  const forEvery = (m: string): boolean =>
    !mocksEndWithCodeunit ||
    a.sharedMocks.has(m) ||
    b.sharedMocks.has(m) ||
    (a.mocks.has(m) && b.mocks.has(m) && !binders.some((s) => s.has(m)));
  if (mocks.some(forEvery)) forAll.add("mock");
  const order = reordered(a, b);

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
    if (order.has(now.ref.codeunitId)) causes.add("order");
    if (mocks.some((m) => old.mocks.has(m) || now.mocks.has(m))) causes.add("mock");
    if (causes.size > 0) changed.push({ ref: now.ref, causes: [...causes].sort() });
  }
  const gone = [...a.tests].filter(([key]) => !b.tests.has(key)).map(([, t]) => t.ref);
  const ids = new Set([...changed.map((c) => c.ref), ...added, ...gone].map((r) => r.codeunitId));
  // Code that a test reaches on one side is in that test's hash, so the test counts as changed.
  const unseen = [...new Set([...a.pieces.keys(), ...b.pieces.keys()])].filter((k) => {
    const [then, now] = [a.pieces.get(k), b.pieces.get(k)];
    return then?.hash !== now?.hash && then?.seen !== true && now?.seen !== true;
  });
  return {
    unseen: unseen.sort(),
    changed,
    added,
    gone,
    codeunits: is.tests.filter((t) => ids.has(t.codeunitId)),
    thenTests: was.tests.filter((t) => ids.has(t.codeunitId)),
    ...(everyTest !== undefined ? { everyTest } : {}),
  };
}
