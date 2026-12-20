/**
 * R1484 (PR-935): known upstream pairs. A build that carries `present` but not `fixedBy` is exposed to a named
 * difference from BC. The update script holds such a build (no `current` move, no shipped row) unless an ack names it;
 * an acknowledged build's record carries `warnFacts["known-pair:<id>"]`, and a session prints the caveat from this
 * list, which ships with the runner (spec 2026-12-20-pr935-known-upstream-pair.md).
 */
import RAW_KNOWN_PAIRS from "./al-runner-v3-known-pairs.json";

export interface KnownPairAck {
  /** The build's commit as in its version line, e.g. `ea26b3cf3`. */
  readonly build: string;
  readonly check: string;
  readonly date: string;
  readonly ruledBy: string;
}

export interface KnownPair {
  readonly id: string;
  /** Full sha of the upstream commit whose arrival opens the exposure. */
  readonly present: string;
  /** Full sha of the upstream fix, or `null` until there is one. */
  readonly fixedBy: string | null;
  readonly issue: string;
  readonly caveat: string;
  readonly acks: readonly KnownPairAck[];
}

/** The warn-fact key a record carries for pair `id`. */
export const knownPairFactKey = (id: string): string => `known-pair:${id}`;
export const KNOWN_PAIR_NOTICE = "al-runner-v3-known-pair";

const SHA = /^[0-9a-f]{40}$/;
const str = (v: unknown): v is string => typeof v === "string" && v !== "";

/** Strict: any fault throws by name (never a plausible empty list). */
export function parseKnownPairs(raw: unknown): readonly KnownPair[] {
  if (!Array.isArray(raw)) throw new Error("al-runner-v3-known-pairs: not an array");
  const ids = new Set<string>();
  return raw.map((x: unknown) => {
    const e = (typeof x === "object" && x !== null ? x : {}) as Record<string, unknown>;
    const bad = (why: string) => new Error(`al-runner-v3-known-pairs: ${String(e.id)}: ${why}`);
    if (!str(e.id) || ids.has(e.id)) throw bad("no id, or a duplicate");
    ids.add(e.id);
    if (!str(e.present) || !SHA.test(e.present)) throw bad("present must be a full sha");
    if (e.fixedBy !== null && !(str(e.fixedBy) && SHA.test(e.fixedBy)))
      throw bad("fixedBy must be a full sha or null");
    if (!str(e.issue) || !str(e.caveat)) throw bad("issue and caveat are required");
    if (!Array.isArray(e.acks)) throw bad("acks must be a list");
    const builds = new Set<string>();
    for (const a of e.acks as unknown[]) {
      const k = (typeof a === "object" && a !== null ? a : {}) as Record<string, unknown>;
      if (!str(k.build) || !/^[0-9a-f]{7,40}$/.test(k.build))
        throw bad("an ack needs a build commit");
      if (!str(k.check) || !str(k.date) || !str(k.ruledBy))
        throw bad(`ack ${k.build}: check, date and ruledBy are required`);
      if (builds.has(k.build)) throw bad(`ack ${k.build}: a duplicate`);
      builds.add(k.build);
    }
    return e as unknown as KnownPair;
  });
}

let memo: readonly KnownPair[] | undefined;
export function knownPairs(): readonly KnownPair[] {
  memo ??= parseKnownPairs(RAW_KNOWN_PAIRS);
  return memo;
}

/**
 * The session's notice lines for a gated record's warn facts. An id the list does not know still gets a line naming
 * it: fail loudly, never a silent skip.
 */
export function knownPairNoticeLines(
  warnFacts: Readonly<Record<string, string>> | undefined,
  pairs: readonly KnownPair[] = knownPairs(),
): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(warnFacts ?? {})) {
    if (!k.startsWith("known-pair:")) continue;
    const id = k.slice("known-pair:".length);
    const p = pairs.find((x) => x.id === id);
    const mark = v === "acknowledged" ? "" : `${v.toUpperCase()}: `;
    out.push(
      p === undefined
        ? `[lethal] ${KNOWN_PAIR_NOTICE}: ${id}: ${mark}this build is recorded as exposed to known upstream pair ${id}, which this runner's list does not name; read R1484`
        : `[lethal] ${KNOWN_PAIR_NOTICE}: ${id}: ${mark}${p.caveat} (${p.issue})`,
    );
  }
  return out;
}
