/**
 * R635: the wire of the v3 `serve` + `entries` transport (plan
 * `docs/superpowers/plans/2026-10-22-r635-v3-serve-entries.md`, r3, §2, §3, §6): the echo test
 * codeunit, the encoder (one GROUP per mutant: its echo entry first, then one entry per covering
 * codeunit, every entry with an explicit `active-mutant.txt` override), and the decoder, which
 * attributes rows only through the table of entries LethAL sent, never through the answer's own
 * grouping. The request shape and every edge used here are measured (`/coord/handoff/R-635/measure.md`).
 */
import {
  SELECTOR_CENSUS_MARKER,
  SELECTOR_LOGIN_IDS_RESOURCE_NAME,
  SELECTOR_RESOURCE_NAME,
  SELECTOR_RESOURCE_NONE,
  SELECTOR_START_RESOURCE_NAME,
} from "@lethal/schemata";
import { isTimeoutLine, ranAfterRefusedRow, withRanAfterHeads } from "./al-runner-rows";
import type { V3Row } from "./al-runner-v3-backend";

/** §2: the echo, a test codeunit in `active/` at the manifest's `selectorIds.controlId`. */
export const SELECTOR_ECHO_FILENAME = "LethALSelectorEcho.Codeunit.al";

/** §2: errors `LETHAL-ECHO:<the override text>:<what the selector's cached read says>`. */
export function emitSelectorEcho(objectId: number, loginReplay = false): string {
  // PR-918: with the login-replay selector the override text sits in the start file for a login-set id, so the
  // echo reads both files and vouches for the id from whichever holds it (the body file wins when it holds one).
  const read = loginReplay
    ? `        t := NavApp.GetResourceAsText('${SELECTOR_RESOURCE_NAME}', TextEncoding::UTF8);
        s := NavApp.GetResourceAsText('${SELECTOR_START_RESOURCE_NAME}', TextEncoding::UTF8);
        if t = '${SELECTOR_RESOURCE_NONE}' then
            t := s;`
    : `        t := NavApp.GetResourceAsText('${SELECTOR_RESOURCE_NAME}', TextEncoding::UTF8);`;
  return `codeunit ${objectId} "LethAL Selector Echo"
{
    Subtype = Test;

    [Test]
    procedure Echo()
    var
        Selector: Codeunit "Mutation Selector";
        t: Text;${loginReplay ? "\n        s: Text;" : ""}
        r: Text;
    begin
${read}
        if Selector.Active(t) then
            r := 'true'
        else
            r := 'false';
        Error('LETHAL-ECHO:%1:%2', t, r);
    end;
}
`;
}

/** PR-918: the census test codeunit's file (login-replay only), in `active/` at the manifest's `selectorIds.tableId`. */
export const CENSUS_TEST_FILENAME = "LethALLoginCensus.Codeunit.al";

/**
 * PR-918: reports the ids the login asked while `login-ids.txt` read CENSUS, the way the echo reports: an error text,
 * `LETHAL-CENSUS:<id,id,...>:<read|noread>:END`. `CensusIds()` and `LoginRead()` exist on the login-replay selector only.
 * `read` says the login-path subscriber really ran in this session: if it did not, the nonce changes nothing and the
 * premise of form G does not hold for this project.
 */
export function emitCensusTest(objectId: number): string {
  return `codeunit ${objectId} "LethAL Login Census"
{
    Subtype = Test;

    [Test]
    procedure Census()
    var
        Selector: Codeunit "Mutation Selector";
        Read: Text;
    begin
        if Selector.LoginRead() then
            Read := 'read'
        else
            Read := 'noread';
        Error('LETHAL-CENSUS:%1:%2:END', Selector.CensusIds(), Read);
    end;
}
`;
}

/**
 * PR-918: the ids a census row's message reports, or a reason it cannot be read (never an empty default). A census whose
 * login-path subscriber did not run (`noread`) is not readable: the project's login never raised the event, so the nonce
 * would change nothing.
 */
export function parseCensusMessage(
  message: string | undefined,
): { readonly ids: readonly string[] } | { readonly why: string } {
  const m = /LETHAL-CENSUS:([^:]*):(read|noread):END/.exec(message ?? "");
  if (m === null)
    return { why: `no LETHAL-CENSUS text in ${JSON.stringify((message ?? "").slice(0, 120))}` };
  if (m[2] !== "read")
    return {
      why: "the login-path read did not run: the login never raised OnRegisterManualSetup in the census session, so a nonce in login-ids.txt would change nothing for this project",
    };
  const ids = (m[1] ?? "").split(",").filter((x) => x !== "");
  return { ids: [...new Set(ids)].sort() };
}

/** The only echo message that vouches for override `m` (exact match, §6). */
export const echoMessage = (m: string): string => `LETHAL-ECHO:${m}:true`;

/**
 * R1327 step 2 (PR-679): al-runner's `entrySummary.resourcesHash` recipe (tool-protocol.md, `entries`, at
 * 2dc353892): SHA-256, lowercase hex, over the (name, text) pairs sorted by the UTF-8 bytes of the name then
 * of the text, each written as u64-LE name length, name, u64-LE text length, text.
 */
export function resourcesDigest(resources: Readonly<Record<string, string>>): string {
  const enc = new TextEncoder();
  const cmp = (a: Uint8Array, b: Uint8Array): number => Buffer.compare(a, b);
  const pairs = Object.entries(resources)
    .map(([n, t]) => [enc.encode(n), enc.encode(t)] as const)
    .sort((a, b) => cmp(a[0], b[0]) || cmp(a[1], b[1]));
  const h = new Bun.CryptoHasher("sha256");
  const len = (n: number): Uint8Array => {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, BigInt(n), true);
    return b;
  };
  for (const [n, t] of pairs) {
    h.update(len(n.length));
    h.update(n);
    h.update(len(t.length));
    h.update(t);
  }
  return h.digest("hex");
}

/** PR-679: the code of a group a no-echo request cannot vouch for by `resourcesHash`. */
export const RESOURCES_HASH_MISMATCH = "entries-resources-hash-mismatch";

/**
 * PR-679, condition 2 (PR-885: also a group sent WITH its echo): judges one group by every entry's `resourcesHash` (two passes:
 * the caller keeps none of the group's rows before this answers). `summaryOf(id)` is the entry's summary
 * (undefined: none); `rowsOf(e)` its rows.
 * - a wrong or empty hash, or a missing one on an entry with a row that ran: `{ why }`, the group refuses;
 * - a missing hash on an entry whose every row is `notRun` (al-runner gives none to an entry skipped
 *   after a timeout): listed in `hashlessNotRun`; it cannot kill, and its rows go to today's refusal handling.
 */
export function groupHashVerdict(
  group: readonly SentEntry[],
  summaryOf: (id: string) => Readonly<Record<string, unknown>> | undefined,
  rowsOf: (e: SentEntry) => readonly V3Row[],
): { readonly why: string } | { readonly hashlessNotRun: readonly string[] } {
  const hashless: string[] = [];
  for (const e of group) {
    if (e.echo)
      return {
        why: `${RESOURCES_HASH_MISMATCH}: entry ${e.id} is an echo in a group judged by resourcesHash (R1327)`,
      };
    const want = resourcesDigest(e.resources);
    const got = summaryOf(e.id)?.resourcesHash;
    if (got === undefined || got === null) {
      const rows = rowsOf(e);
      if (rows.length > 0 && rows.every((r) => r.notRun === true)) {
        hashless.push(e.id);
        continue;
      }
      return {
        why: `${RESOURCES_HASH_MISMATCH}: ${e.mutantId}'s entry ${e.id} reports no resourcesHash, not ${want} (R1327)`,
      };
    }
    if (got !== want) {
      return {
        why: `${RESOURCES_HASH_MISMATCH}: ${e.mutantId}'s entry ${e.id} reports resourcesHash ${JSON.stringify(got)}, not ${want} (R1327)`,
      };
    }
  }
  return { hashlessNotRun: hashless };
}

/** 256 is LethAL's cap per request, not upstream's. */
export const ENTRIES_CHUNK_CAP = 256;

/**
 * R987: the memory one request's entries may take. A serve daemon holds every entry's state until
 * the request ends: Contoso Coffee Demo's tests cost about 77 MB an entry, so 256 entries took the
 * daemon to 21 GB (`/coord/handoff/R-972/`). 4 GiB keeps it inside `--peak serve` (8 GiB) with its
 * own floor and LethAL's process beside it.
 */
export const ENTRIES_REQUEST_BUDGET_BYTES = 4 * 1024 ** 3;

/** R987: at most this many entries of codeunits no request has measured yet go in one request. */
export const ENTRIES_UNMEASURED_CAP = 16;

/**
 * R987: how many of `groups`, from the front, the next request takes. `costOf(call)` is the recent
 * price of a call (max of the last K readings; PR-246) per entry (bytes its daemon grew during a request, over the request's
 * entries), `undefined` if no request has measured it. Groups are taken whole, in order, while the
 * request stays within `ENTRIES_CHUNK_CAP` entries, `ENTRIES_UNMEASURED_CAP` entries of unmeasured
 * calls, and `ENTRIES_REQUEST_BUDGET_BYTES` of measured cost; the first group is always taken (a
 * larger one goes alone, as in `chunkGroups`). An echo entry is LethAL's own codeunit: counted as an
 * entry, never as a cost. PR-679 (review S4): counted even when the request drops its echoes, so the
 * fallback re-send with echoes never passes the cap.
 */
export function groupsThatFit(
  groups: readonly EntryGroup[],
  costOf: (call: number) => number | undefined,
): number {
  let entries = 0;
  let unmeasured = 0;
  let bytes = 0;
  let n = 0;
  for (const g of groups) {
    let gUnmeasured = 0;
    let gBytes = 0;
    for (const cu of g.codeunits) {
      const c = costOf(cu);
      if (c === undefined) gUnmeasured += 1;
      else gBytes += c;
    }
    const gEntries = g.codeunits.length + 1;
    if (
      n > 0 &&
      (entries + gEntries > ENTRIES_CHUNK_CAP ||
        unmeasured + gUnmeasured > ENTRIES_UNMEASURED_CAP ||
        bytes + gBytes > ENTRIES_REQUEST_BUDGET_BYTES)
    )
      break;
    entries += gEntries;
    unmeasured += gUnmeasured;
    bytes += gBytes;
    n += 1;
  }
  return n;
}

/** One mutant (or `NONE`) and the covering codeunits it needs, in one request. */
export interface EntryGroup {
  /** The override text: `NONE` or a mutant id. */
  readonly mutantId: string;
  /**
   * R778 (A1): the group's own key, when one request holds several groups with one override (a kill
   * pair's `NONE` groups). It is the override itself, or the override, `#` and a suffix. Ids,
   * results and re-sends go by key; the override text never changes. Default: `mutantId`.
   */
  readonly key?: string;
  readonly codeunits: readonly number[];
  /**
   * PR-102: a kill pair's cut: the killer's method. Both entries of the pair leave out every test after
   * it. Set only by the two pair builders. The sender keeps it only in a request it flags
   * `runSelectedOnly` (`withoutThrough` drops it otherwise); isolated entries ignore it.
   */
  readonly through?: string;
}

/** PR-102: `g` as an ordinary group, without its pair cut. */
export const withoutThrough = ({ through: _through, ...rest }: EntryGroup): EntryGroup => rest;

/** One sent entry, as the decoder's table holds it. */
export interface SentEntry {
  readonly id: string;
  /** The override text (`NONE` or a mutant id). */
  readonly mutantId: string;
  /** R778: the group's key (`mutantId` unless the group set one). */
  readonly key: string;
  /** The codeunit the entry selects; for the echo, the echo codeunit. */
  readonly codeunit: number;
  readonly echo: boolean;
  readonly resources: Readonly<Record<string, string>>;
  readonly test: string;
  /** R857: `--isolate-tests` only: the call id of the one test this entry runs (see `callOf`). */
  readonly call?: number;
  /** R857: `--isolate-tests` only: the longer test names that `test` would also select. */
  readonly excludeTests?: readonly string[];
}

/** The key an entry's rows are kept under: its codeunit, or under `--isolate-tests` its one test. */
export const callOf = (e: SentEntry): number => e.call ?? e.codeunit;

/** R857: what one test's request selects. `test` matches by text, so it needs `excludeTests`. */
export interface IsolatedSelection {
  readonly codeunit: number;
  readonly test: string;
  readonly excludeTests?: readonly string[];
}

/**
 * R857: selects exactly `method` of `codeunit`. Measured on edge 6bb821b98: `Codeunit1.Alpha` also
 * selects `AlphaTwo`, in any case, so every other test whose name starts with it is excluded.
 * `others` are the codeunit's discovered methods; a test discovery did not see gives a second row,
 * which `suiteMissing` refuses.
 */
export function isolatedSelection(
  codeunit: number,
  method: string,
  others: readonly string[],
): IsolatedSelection {
  const name = `Codeunit${codeunit}.${method}`;
  const lower = method.toLowerCase();
  const longer = others.filter((o) => {
    const m = o.toLowerCase();
    return m !== lower && m.startsWith(lower);
  });
  return {
    codeunit,
    test: name,
    ...(longer.length > 0 ? { excludeTests: longer.map((o) => `Codeunit${codeunit}.${o}`) } : {}),
  };
}

/** §3: a request that breaks the encoder's rules. A caller-contract violation: the session stops. */
export class AlRunnerV3EntriesEncodeError extends Error {
  constructor(why: string) {
    super(`al-runner-v3 entries encoder: ${why} (R635 plan §3)`);
    this.name = "AlRunnerV3EntriesEncodeError";
  }
}

/**
 * §3, §6: a refusal by name (`al-runner-v3-entries-no-baseline-rows`, `-batch-refused`,
 * `-warmup-disagrees`). In the prefetch it stops the session; on a live request the causing ref is
 * a transport failure and every later run is too.
 */
export class AlRunnerV3EntriesRefusedError extends Error {
  constructor(
    readonly code: string,
    why: string,
  ) {
    super(`${code}: ${why} (R635 plan §3, §6)`);
    this.name = "AlRunnerV3EntriesRefusedError";
  }
}

/**
 * §3: the entries of `groups`, in order, each group's echo first; checked before it is returned.
 * R857: `isolated` turns a call id of a group into its one test; absent, or `undefined` for an id,
 * the id is a codeunit. R1004: `excluded` names the tests (`Codeunit<id>.<method>`) a plain
 * codeunit entry leaves out (`excludeTests`); absent, or empty for a codeunit, it runs them all.
 * PR-20 (L4): it is asked per group, so a mutant's entry can leave out the tests after its last
 * covering one.
 */
export function encodeGroups(
  groups: readonly EntryGroup[],
  echoCodeunit: number,
  isolated?: (call: number) => IsolatedSelection | undefined,
  excluded?: (codeunit: number, group: EntryGroup) => readonly string[] | undefined,
  /** PR-679: false sends no echo entry; every group is then judged by `resourcesHash` (`groupHashVerdict`). */
  echo = true,
  /**
   * PR-918: the login-replay run's state. A login-set id travels in `start-mutant.txt` (the body file holds NONE), every
   * other id in the body file (the start file holds NONE). `census`: `login-ids.txt` reads CENSUS, where `Active()` is false
   * for every id, so no scoring entry may be encoded. Absent: today's entries.
   */
  loginReplay?: {
    readonly set: ReadonlySet<string>;
    readonly census: boolean;
    /**
     * R1223, form G: a confirm, kill-pair or reproduction request. EVERY entry of it (an echo too) gets its own
     * `login-ids.txt` = `ids` + `next(entry id)` (its nonce line), so no entry's login key can match another entry's recording.
     * PR-921: keyed by the entry id, so the caller gives an entry the SAME nonce in every encoding of one request.
     */
    readonly nonce?: { readonly ids: string; readonly next: (entryId: string) => string };
  },
): SentEntry[] {
  if (loginReplay?.census === true) {
    throw new AlRunnerV3EntriesEncodeError(
      "login-ids.txt reads CENSUS, where Active() is false for every id: no scoring entry may be encoded (PR-918)",
    );
  }
  const out: SentEntry[] = [];
  for (const g of groups) {
    const inSet = loginReplay?.set.has(g.mutantId) === true;
    const resources: Record<string, string> =
      loginReplay === undefined
        ? { [SELECTOR_RESOURCE_NAME]: g.mutantId }
        : {
            [SELECTOR_RESOURCE_NAME]: inSet ? SELECTOR_RESOURCE_NONE : g.mutantId,
            [SELECTOR_START_RESOURCE_NAME]: inSet ? g.mutantId : SELECTOR_RESOURCE_NONE,
          };
    const key = g.key ?? g.mutantId;
    const nonce = loginReplay?.nonce;
    const base = resources;
    // one copy per entry: each carries its own nonce line (the entries of a pair never share a login key)
    const resourcesOfEntry = (id: string): Record<string, string> =>
      nonce === undefined
        ? base
        : { ...base, [SELECTOR_LOGIN_IDS_RESOURCE_NAME]: `${nonce.ids}${nonce.next(id)}\n` };
    if (echo)
      out.push({
        id: `${key}|echo`,
        mutantId: g.mutantId,
        key,
        codeunit: echoCodeunit,
        echo: true,
        resources: resourcesOfEntry(`${key}|echo`),
        test: `Codeunit${echoCodeunit}.`,
      });
    for (const cu of g.codeunits) {
      const one = isolated?.(cu);
      if (one !== undefined) {
        out.push({
          id: `${key}|${one.codeunit}|${Math.abs(cu)}`,
          mutantId: g.mutantId,
          key,
          codeunit: one.codeunit,
          echo: false,
          resources: resourcesOfEntry(`${key}|${one.codeunit}|${Math.abs(cu)}`),
          test: one.test,
          call: cu,
          ...(one.excludeTests !== undefined ? { excludeTests: one.excludeTests } : {}),
        });
        continue;
      }
      const leftOut = excluded?.(cu, g);
      out.push({
        id: `${key}|${cu}`,
        mutantId: g.mutantId,
        key,
        codeunit: cu,
        echo: false,
        resources: resourcesOfEntry(`${key}|${cu}`),
        test: `Codeunit${cu}.`,
        ...(leftOut !== undefined && leftOut.length > 0 ? { excludeTests: leftOut } : {}),
      });
    }
  }
  assertEntriesWellFormed(out, `Codeunit${echoCodeunit}.`, echo, loginReplay?.set);
  return out;
}

/**
 * PR-94: which positions of `order` (a codeunit's baseline test names, lower-case, in order) v3 would
 * leave out for `excludeTests`. v3 matches by a lower-cased `contains`: a pattern with a dot over
 * `codeunit<id>.<name>`, a pattern without a dot over the method name only. So an excluded name also
 * takes every test whose name it starts (#8059). One flag per POSITION, so a duplicated name cannot
 * hide a gap.
 */
export function effectiveExclusion(
  codeunit: number,
  order: readonly string[],
  excludeTests: readonly string[] | undefined,
): boolean[] {
  const ex = (excludeTests ?? []).map((n) => n.toLowerCase());
  return order.map((name) =>
    ex.some((x) => (x.includes(".") ? `codeunit${codeunit}.${name}` : name).includes(x)),
  );
}

/**
 * PR-94: the tests of `order` that a FLAGGED entry must have run (not effectively excluded) and that
 * have no row, or more than their count in `order`, in `rowMethods`. v3's discovery scan is shallow
 * (a `[Test]` with another attribute on the same line is missed), so under `runSelectedOnly` a test
 * LethAL knows can fail to run; the caller then re-sends the request unflagged.
 */
export function missingKeptTests(
  codeunit: number,
  order: readonly string[],
  excludeTests: readonly string[] | undefined,
  rowMethods: readonly string[],
): string[] {
  const gone = effectiveExclusion(codeunit, order, excludeTests);
  const want = new Map<string, number>();
  for (const [i, name] of order.entries()) if (!gone[i]) want.set(name, (want.get(name) ?? 0) + 1);
  const got = new Map<string, number>();
  for (const m of rowMethods) got.set(m.toLowerCase(), (got.get(m.toLowerCase()) ?? 0) + 1);
  return [...want].filter(([name, n]) => got.get(name) !== n).map(([name]) => name);
}

/**
 * PR-94: may this request carry `runSelectedOnly: true`? Only when every non-echo entry runs a prefix of
 * its codeunit's baseline order (the excluded tests are a suffix, by position) and at least one entry
 * leaves something out. `testsOf` gives a codeunit's baseline order and its discovered names, both
 * lower-case. `refused`: an entry's exclusion is not a suffix by position (a gap); a discovered/baseline
 * mismatch is not counted. A request with an isolated or alone entry (`call`), or with a codeunit in
 * `neverFlag` (PR-94: its flagged answer missed a kept test), is neither flagged nor refused here.
 * Unflagged does not make a gap harmless: since al-runner 10618714b the left-out test is skipped anyway
 * (R1094), and a gap can turn other tests' rows into refusals, flag or no flag (R1390).
 */
export function selectedOnlyDecision(
  sent: readonly SentEntry[],
  testsOf: (codeunit: number) => {
    readonly baseline: readonly string[];
    readonly discovered: readonly string[];
  },
  neverFlag: ReadonlySet<number> = new Set(),
): { readonly flag: boolean; readonly refused: boolean; readonly skipped: number } {
  let ok = true;
  let gapped = false;
  let skipped = 0;
  let anyEffective = false;
  for (const e of sent) {
    if (e.echo) continue;
    if (e.call !== undefined || neverFlag.has(e.codeunit))
      return { flag: false, refused: false, skipped: 0 };
    const { baseline, discovered } = testsOf(e.codeunit);
    const base = new Set(baseline);
    const disc = new Set(discovered);
    if (base.size !== disc.size || [...base].some((n) => !disc.has(n))) ok = false;
    const gone = effectiveExclusion(e.codeunit, baseline, e.excludeTests);
    const first = gone.indexOf(true);
    if (first >= 0) {
      anyEffective = true;
      if (gone.slice(first).some((g) => !g)) gapped = true;
      skipped += gone.filter(Boolean).length;
    }
  }
  const flag = ok && !gapped && anyEffective;
  return { flag, refused: gapped, skipped: flag ? skipped : 0 };
}

/**
 * §3: throws unless every entry has a string `test` (#5702 ignores an array), a list
 * `excludeTests` if any, a unique id (#5703), an id prefix (the group key, R778) that is its override
 * text or that text, `#` and a suffix, one override per key, and every key exactly one echo entry
 * (`test` = `echoTest`), first in its one contiguous group (review r1 item 2). PR-679: with `echo` false,
 * no entry may be an echo, and each key is still one contiguous group.
 */
export function assertEntriesWellFormed(
  entries: readonly object[],
  echoTest: string,
  echo = true,
  /**
   * PR-918: the run's login set, with the login-replay selector; absent with the switch off. An id of the set sits in
   * `start-mutant.txt`, any other in the body file. R1622: the selector drops an id in the wrong file, so its mutant would
   * never be active and read as survived: such an entry is refused here, in both directions.
   */
  loginSet?: ReadonlySet<string>,
): void {
  const ids = new Set<string>();
  const closed = new Set<string>();
  const overrideOf = new Map<string, string>();
  let current: string | undefined;
  for (const x of entries) {
    const e = x as Readonly<Record<string, unknown>>;
    const id = String(e.id);
    if (typeof e.test !== "string") {
      throw new AlRunnerV3EntriesEncodeError(`entry ${id}'s test is not a string (#5702)`);
    }
    if (e.excludeTests !== undefined && !Array.isArray(e.excludeTests)) {
      throw new AlRunnerV3EntriesEncodeError(`entry ${id}'s excludeTests is not a list`);
    }
    if (ids.has(id)) throw new AlRunnerV3EntriesEncodeError(`duplicate entry id ${id} (#5703)`);
    ids.add(id);
    const bar = id.indexOf("|");
    const prefix = bar < 0 ? id : id.slice(0, bar);
    const resources = e.resources as Record<string, unknown> | undefined;
    let override = resources?.[SELECTOR_RESOURCE_NAME];
    if (loginSet !== undefined) {
      // PR-918: CENSUS never reaches a scoring entry, even as an entry's own override of login-ids.txt.
      if (resources?.[SELECTOR_LOGIN_IDS_RESOURCE_NAME] === SELECTOR_CENSUS_MARKER) {
        throw new AlRunnerV3EntriesEncodeError(
          `entry ${id} carries ${SELECTOR_LOGIN_IDS_RESOURCE_NAME} = ${SELECTOR_CENSUS_MARKER}: a scoring entry never reads the census (PR-918)`,
        );
      }
      // One id lives in exactly one file: the other holds NONE.
      const start = resources?.[SELECTOR_START_RESOURCE_NAME];
      if (typeof start === "string" && start !== SELECTOR_RESOURCE_NONE) {
        if (override !== SELECTOR_RESOURCE_NONE) {
          throw new AlRunnerV3EntriesEncodeError(
            `entry ${id} names ${JSON.stringify(start)} in ${SELECTOR_START_RESOURCE_NAME} and ${JSON.stringify(override)} in ${SELECTOR_RESOURCE_NAME}`,
          );
        }
        if (!loginSet.has(start)) {
          throw new AlRunnerV3EntriesEncodeError(
            `entry ${id} names ${JSON.stringify(start)} in ${SELECTOR_START_RESOURCE_NAME}, but it is not in the login set, so no guard would find it active (R1622)`,
          );
        }
        override = start;
      } else if (typeof override === "string" && loginSet.has(override)) {
        throw new AlRunnerV3EntriesEncodeError(
          `entry ${id} names ${JSON.stringify(override)} in ${SELECTOR_RESOURCE_NAME}, but it is in the login set, so no guard would find it active (R1622)`,
        );
      }
    }
    // R778 (A1): the id prefix is the group's KEY: the override itself, or the override, `#` and a
    // suffix; every entry of a key has the one override.
    if (
      typeof override !== "string" ||
      !(override === prefix || prefix.startsWith(`${override}#`)) ||
      (overrideOf.get(prefix) ?? override) !== override
    ) {
      throw new AlRunnerV3EntriesEncodeError(
        `entry ${id}'s override text ${JSON.stringify(override)} does not belong to its group key ${prefix}`,
      );
    }
    overrideOf.set(prefix, override);
    const isEcho = e.test === echoTest;
    if (!echo && isEcho) {
      throw new AlRunnerV3EntriesEncodeError(
        `${prefix} has an echo entry in a request sent without echoes`,
      );
    }
    if (prefix !== current) {
      if (current !== undefined) closed.add(current);
      if (closed.has(prefix)) {
        throw new AlRunnerV3EntriesEncodeError(
          `${prefix} has entries in two groups of one request`,
        );
      }
      if (echo && !isEcho) {
        throw new AlRunnerV3EntriesEncodeError(
          `${prefix}'s group does not start with its echo entry`,
        );
      }
      current = prefix;
    } else if (isEcho) {
      throw new AlRunnerV3EntriesEncodeError(`${prefix} has more than one echo entry`);
    }
  }
}

/** §3: chunks of at most `cap` entries, cut only BETWEEN groups; a larger group goes alone. */
export function chunkGroups(
  groups: readonly EntryGroup[],
  cap: number = ENTRIES_CHUNK_CAP,
): EntryGroup[][] {
  const out: EntryGroup[][] = [];
  let chunk: EntryGroup[] = [];
  let size = 0;
  for (const g of groups) {
    const n = g.codeunits.length + 1;
    if (chunk.length > 0 && size + n > cap) {
      out.push(chunk);
      chunk = [];
      size = 0;
    }
    chunk.push(g);
    size += n;
  }
  if (chunk.length > 0) out.push(chunk);
  return out;
}

/** What `AlRunnerServer.runEntries` hands back: the raw lines, grouped by type only. */
export interface EntriesAnswer {
  readonly tests: readonly Readonly<Record<string, unknown>>[];
  readonly entrySummaries: readonly Readonly<Record<string, unknown>>[];
  readonly summary: Readonly<Record<string, unknown>>;
  /**
   * R895: present only on a PARTIAL answer, cut at a streamed timeout row (`stopAtTimeout`): the
   * entry id and test name of that row. Such an answer has no entry summaries and an empty summary.
   */
  readonly cut?: { readonly entry: string; readonly test: string };
}

/** R895: where a partial answer was cut: the entry id and the test of the timeout row. */
export interface SentCut {
  readonly entry: string;
  readonly test: string;
}

const COUNT_KEYS = ["passed", "failed", "errors", "notRun", "total"] as const;
type Counts = Record<(typeof COUNT_KEYS)[number], number>;

/** al-runner's own counts of the RAW rows: a PR-635 rewritten row (`ranAfterRefused`) was a fail. */
function countsOf(rows: readonly V3Row[]): Counts {
  const raw = rows.filter((r) => r.ranAfterRefused === undefined);
  return {
    passed: raw.filter((r) => r.status === "pass" && !r.notRun).length,
    failed: rows.length - raw.length + raw.filter((r) => r.status === "fail" && !r.notRun).length,
    errors: raw.filter((r) => r.status === "error").length,
    notRun: raw.filter((r) => r.notRun).length,
    total: rows.length,
  };
}

/**
 * One serve test line as a `V3Row` (`Codeunit<n>.<method>`), or why it is not one. R782: with
 * `fields` (a build whose pin records #5798 fixed) the codeunit and method come from the row's own
 * `codeunit` and `method`, both required, and `name` must equal `Codeunit<codeunit>.<method>`;
 * without it the name is parsed and a dotted method never matches (today's refusal).
 */
export function serveRow(line: Readonly<Record<string, unknown>>, fields = false): V3Row | string {
  const { name, status, message, stackTrace, notRun, durationMs, flagged, clock } = line;
  let m: RegExpExecArray | string[] | null = null;
  if (fields) {
    const { codeunit, method } = line;
    if (typeof codeunit === "number" && Number.isInteger(codeunit) && typeof method === "string") {
      if (name !== `Codeunit${codeunit}.${method}`) {
        return `a test line whose codeunit/method disagree with its name (R782): ${JSON.stringify(line).slice(0, 200)}`;
      }
      m = [String(name), String(codeunit), method];
    }
  } else if (typeof name === "string") {
    m = /^Codeunit(\d+)\.([^.]+)$/.exec(name);
  }
  if (
    m === null ||
    (status !== "pass" && status !== "fail" && status !== "error") ||
    (message !== undefined && typeof message !== "string") ||
    (stackTrace !== undefined && typeof stackTrace !== "string") ||
    (notRun !== undefined && typeof notRun !== "boolean") ||
    (flagged !== undefined && typeof flagged !== "boolean") ||
    (durationMs !== undefined && typeof durationMs !== "number") ||
    (clock !== undefined && typeof clock !== "string")
  ) {
    return `a test line without v3's row shape: ${JSON.stringify(line).slice(0, 200)}`;
  }
  const after = ranAfterRefusedRow(status, message, notRun, line.ranAfterRefused);
  if (typeof after === "string")
    return `a test line: ${after}: ${JSON.stringify(line).slice(0, 200)}`;
  return {
    codeunit: Number(m[1]),
    method: m[2] ?? "",
    name: String(name),
    status,
    ...(typeof durationMs === "number" ? { durationMs } : {}),
    ...(typeof clock === "string" ? { clock } : {}),
    ...(typeof message === "string" ? { message } : {}),
    ...(typeof stackTrace === "string" ? { stackTrace } : {}),
    notRun: notRun === true,
    ...(flagged === true ? { flagged: true as const } : {}),
    ...after, // PR-635: a fail after a refused step is a withheld kill
  };
}

/**
 * §3, §6: the rows of each SENT entry, or why the whole request is invalid. The answer's grouping
 * is never trusted: `entrySummary` ids equal the sent ids in sent order; every row names a sent
 * id; an entry's rows are all of its sent codeunit (the echo: exactly one row); no `(entry, name)`
 * twice; each `entrySummary` equals its rows; the `summary` equals the sums.
 */
export function decodeEntriesAnswer(
  sent: readonly SentEntry[],
  answer: EntriesAnswer,
  fields = false,
):
  | { readonly rows: ReadonlyMap<string, readonly V3Row[]>; readonly cut?: SentCut }
  | { readonly why: string } {
  const cut = answer.cut;
  const cutIndex = cut === undefined ? -1 : sent.findIndex((e) => e.id === cut.entry);
  if (cut !== undefined) {
    // R895: a partial answer is accepted only with its marker, and the marker must name a sent
    // entry; it carries no summaries at all (they come at the end of a request).
    if (cutIndex < 0) return { why: `the cut marker names entry ${cut.entry}, which was not sent` };
    if (answer.entrySummaries.length > 0) {
      return { why: "a partial (cut) answer carries entrySummary lines" };
    }
    const last = answer.tests.at(-1);
    if (last === undefined || String(last.entry) !== cut.entry || String(last.name) !== cut.test) {
      return {
        why: `the cut marker (${cut.entry}, ${cut.test}) is not the answer's last test line`,
      };
    }
  } else {
    const ids = answer.entrySummaries.map((s) => String(s.entry));
    if (ids.join("\n") !== sent.map((e) => e.id).join("\n")) {
      return { why: `entrySummary ids [${ids.join(", ")}] are not the sent ids in sent order` };
    }
  }
  const byId = new Map(sent.map((e) => [e.id, e]));
  const rows = new Map<string, V3Row[]>(sent.map((e) => [e.id, []]));
  for (const t of answer.tests) {
    const id = String(t.entry);
    const e = byId.get(id);
    if (e === undefined) return { why: `a row names entry ${id}, which was not sent` };
    const r = serveRow(t, fields);
    if (typeof r === "string") return { why: r };
    if (r.codeunit !== e.codeunit) {
      return { why: `entry ${id} holds ${r.name}, not a row of codeunit ${e.codeunit}` };
    }
    if (cutIndex >= 0 && sent.indexOf(e) > cutIndex) {
      return { why: `entry ${id} has a row after the cut at entry ${cut?.entry ?? "?"}` };
    }
    const mine = rows.get(id) ?? [];
    if (mine.some((x) => x.name === r.name)) return { why: `entry ${id} names ${r.name} twice` };
    mine.push(r);
    rows.set(id, mine);
  }
  // PR-635 amendment 4: each entry's ran-after heads, from its own rows in al-runner's order.
  for (const [id, list] of rows) rows.set(id, withRanAfterHeads(list));
  if (cut !== undefined) return { rows, cut: { entry: cut.entry, test: cut.test } };
  const sums: Counts = { passed: 0, failed: 0, errors: 0, notRun: 0, total: 0 };
  for (const e of sent) {
    // The echo's "exactly one row" is `echoMismatch`'s: a wrong echo errors its group.
    const c = countsOf(rows.get(e.id) ?? []);
    const s = answer.entrySummaries.find((x) => String(x.entry) === e.id) ?? {};
    for (const k of COUNT_KEYS) {
      if (s[k] !== c[k]) {
        return {
          why: `entry ${e.id}'s entrySummary ${k} ${String(s[k])} is not its ${c[k]} row(s)`,
        };
      }
      sums[k] += c[k];
    }
  }
  for (const k of COUNT_KEYS) {
    if (answer.summary[k] !== sums[k]) {
      return {
        why: `the summary's ${k} ${String(answer.summary[k])} is not the entries' ${sums[k]}`,
      };
    }
  }
  return { rows };
}

/**
 * PR-865: al-runner's text for a row `stopAfterTimeout` skipped (its `stop.rs`, measured on c45721d7d), exact. Group 1 is
 * the test that timed out. An `OnRun` timeout's text names the trigger and never matches: those answers fall back.
 */
export const V3_TIMEOUT_SKIP_TEXT =
  /^NotRun: out-of-scope: the test (Codeunit\d+\..+) was stopped at the time limit before it, and stopAfterTimeout \(--stop-after-timeout\) runs no test of its codeunit or of a later entry after a timeout$/;

/** PR-865: any row that names the stop, whatever the rest of its text says: such a row never reaches a verdict. */
const namesTimeoutStop = (line: Readonly<Record<string, unknown>>): boolean =>
  typeof line.message === "string" &&
  line.message.includes("stopAfterTimeout (--stop-after-timeout)");

/** PR-865: what the answer of a request sent WITHOUT echoes and WITH `stopAfterTimeout` is. */
export type TimeoutStopReading =
  /** No timeout row and no skipped row: an answer like any other. */
  | { readonly kind: "ordinary" }
  /** The partial answer R895 would have given, cut after the timeout row, with every entry's hash beside it. */
  | { readonly kind: "proven"; readonly answer: EntriesAnswer }
  /** Keeps no verdict: close the daemon and send the groups again with their echoes. */
  | { readonly kind: "fallback"; readonly why: string };

/**
 * PR-865 (R1413; `docs/superpowers/specs/2026-12-14-pr865-one-wait-per-timeout.md`, "The rule"): is `full` a proven cut?
 * `isKept`: a refusal row the daemon would be kept after. The caller keeps `full.entrySummaries` for the hashes.
 */
export function readTimeoutStop(
  sent: readonly SentEntry[],
  full: EntriesAnswer,
  fields: boolean,
  isKept: (r: V3Row) => boolean,
): TimeoutStopReading {
  const fallback = (why: string): TimeoutStopReading => ({ kind: "fallback", why });
  if (full.cut !== undefined) return fallback("the request gave no summary after its timeout row");
  const at = full.tests.findIndex(isTimeoutLine);
  const timedOut = full.tests[at];
  if (timedOut === undefined) {
    // A hidden (left-out) test that times out, or a timeout al-runner does not trust, stops the request with no
    // timeout row: its skipped rows would read as refusals.
    return full.tests.some(namesTimeoutStop)
      ? fallback("tests were skipped after a timeout that has no row")
      : { kind: "ordinary" };
  }
  const whole = decodeEntriesAnswer(sent, full, fields); // 1: ids, order, counts
  if ("why" in whole) return fallback(whole.why);
  const name = String(timedOut.name);
  if (full.tests.slice(0, at).some(namesTimeoutStop))
    return fallback("a skipped row before the timeout row"); // 2
  const skipped = (t: Readonly<Record<string, unknown>>): boolean =>
    t.notRun === true &&
    t.status === "error" &&
    V3_TIMEOUT_SKIP_TEXT.exec(String(t.message))?.[1] === name;
  if (!full.tests.slice(at + 1).every(skipped))
    return fallback(`a row after ${name}'s timeout is not its skip`); // 3
  const answer: EntriesAnswer = {
    tests: full.tests.slice(0, at + 1),
    entrySummaries: [],
    summary: {},
    cut: { entry: String(timedOut.entry), test: name },
  };
  const decoded = decodeEntriesAnswer(sent, answer, fields);
  if ("why" in decoded) return fallback(decoded.why);
  const cutAt = sent.findIndex((e) => e.id === answer.cut?.entry);
  const standing = sent.slice(0, cutAt + 1);
  const rowsOf = (e: SentEntry): readonly V3Row[] => decoded.rows.get(e.id) ?? [];
  const summaryOf = (id: string) => full.entrySummaries.find((s) => String(s.entry) === id);
  // 4: a timeout row is `notRun`, so `groupHashVerdict` alone accepts the timed-out entry without a hash.
  if (typeof summaryOf(String(timedOut.entry))?.resourcesHash !== "string")
    return fallback(`${name}'s entry has no resourcesHash`);
  for (const key of new Set(standing.map((e) => e.key))) {
    const v = groupHashVerdict(
      standing.filter((e) => e.key === key),
      summaryOf,
      rowsOf,
    );
    if ("why" in v) return fallback(v.why);
  }
  // 5: the `kept` fallback sends again on the SAME daemon, which a timeout forbids.
  if (standing.some((e) => rowsOf(e).some(isKept)))
    return fallback("a kept refusal before the timeout");
  return { kind: "proven", answer };
}

/** §6: why the echo rows do not vouch for override `m`, or `undefined` when they do (exact match). */
export function echoMismatch(rows: readonly V3Row[], m: string): string | undefined {
  const r = rows[0];
  if (rows.length !== 1 || r === undefined) return `the echo has ${rows.length} row(s)`;
  if (r.notRun) return `the echo did not run (notRun: ${r.message ?? ""})`;
  if (r.status === "pass") return "the echo passed, so it never reported what it read";
  if (r.message !== echoMessage(m)) {
    return `the echo said ${JSON.stringify(r.message ?? "")}, not ${JSON.stringify(echoMessage(m))}`;
  }
  return undefined;
}

/**
 * §6 (review r1 item 7, N3): every row of every entry is `notRun` with ONE reason that is not a
 * timeout and not one of `isSafe`: the whole request was refused (an install-time resource read
 * refuses every override entry). Returns the reason.
 */
export function batchRefusalReason(
  rows: ReadonlyMap<string, readonly V3Row[]>,
  isSafe: (message: string) => boolean,
  isTimeout: (message: string) => boolean,
): string | undefined {
  const all = [...rows.values()];
  if (all.some((rs) => rs.length === 0)) return undefined;
  const flat = all.flat();
  const first = flat[0]?.message;
  if (first === undefined || isSafe(first) || isTimeout(first)) return undefined;
  return flat.every((r) => r.notRun && r.message === first) ? first : undefined;
}
