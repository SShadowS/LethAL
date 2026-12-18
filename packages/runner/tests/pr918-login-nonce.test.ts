/**
 * PR-918 round 3, R1223 form G: every ENTRY of a confirm, kill-pair or reproduction request on a replay daemon carries its
 * own `login-ids.txt` override = the run's login set + one fresh nonce line (a key that can never match a recording, and
 * never another entry's); every other request reads the plain set; the switch off writes neither. The fake serve reads the
 * file, and each entry's override, at the moment each request arrives.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { AlRunnerV3LoginNonceError } from "../src/al-runner-v3-backend";
import {
  CU,
  type FakeRow,
  type LanesRig,
  OPTS,
  TIMEOUT_1S,
  allPass,
  cleanRigs,
  lanesRig,
  ref,
} from "./helpers/v3-lanes-rig";

afterEach(cleanRigs);

const A = ref("A");
const CENSUS_CU = 79197;
const NONCE = /^#nonce:[0-9a-f]{32}$/;
const LOGIN_IDS = "login-ids.txt";

/** M0001's test A is killed; the census codeunit reports M0001 (its login read ran). */
const rows = (m: string, cu: number): FakeRow[] =>
  cu === CENSUS_CU
    ? [{ method: "Census", status: "fail", message: "LETHAL-CENSUS:M0001:read:END" }]
    : [
        {
          method: "A",
          status: m === "M0001" ? "fail" : "pass",
          ...(m === "M0001" ? { message: "killed by A" } : {}),
        },
        { method: "B", status: "pass" },
      ];

interface Seen {
  readonly ids: string[];
  /** The FILE `login-ids.txt` when the request arrived. */
  readonly text: string;
  /** Each entry's own `login-ids.txt` override (`undefined`: none). */
  readonly entries: (string | undefined)[];
}

/**
 * A rig whose fake serve records `login-ids.txt` (file and per-entry) as each request arrives, and prints a `login start:`
 * line the way al-runner does under replay: an entry REPLAYS when an earlier entry of the same daemon had the same login
 * key (its test, its `login-ids.txt` text, its start file), else it keeps a recording. Cumulative per daemon.
 */
async function rig(o: {
  replay: boolean;
  preflight?: boolean;
  pairBatch?: boolean;
  /** PR-921: the echo-drop record lifted (PR-679/680's seam), so no-echo requests are sent; the fake answers each hash. */
  echoDrop?: boolean;
  /** PR-921: bends the rows (a cut answer, to force the echo fallback). */
  rowsOver?: (m: string, cu: number) => FakeRow[] | undefined;
}) {
  const rowsOf = (m: string, cu: number): FakeRow[] => o.rowsOver?.(m, cu) ?? rows(m, cu);
  const seen: Seen[] = [];
  const state = new Map<number, { keys: Set<string>; replayed: number; kept: number }>();
  const replayedByRequest: number[] = [];
  const holder: { r?: LanesRig } = {};
  const r = await lanesRig({
    lanes: 0,
    mutants: ["M0001", "M0002"],
    rows: rowsOf,
    ...(o.replay ? { loginReplay: true } : {}),
    ...(o.preflight === true ? { loginPreflight: true } : {}),
    ...(o.pairBatch === true ? { pairBatch: true } : {}),
    ...(o.echoDrop === true ? { echoDropRecord: true } : {}),
    serve: {
      rows: rowsOf,
      ...(o.echoDrop === true ? { hash: (_entry: string, correct: string) => correct } : {}),
      stderr: (n, req, daemon) => {
        if (req.ids.includes("NONE|census")) return [];
        const body = JSON.parse((holder.r as LanesRig).serve.bodies[n] ?? "{}") as {
          entries?: { test: string; resources: Record<string, string> }[];
        };
        const s = state.get(daemon) ?? { keys: new Set<string>(), replayed: 0, kept: 0 };
        const before = s.replayed;
        for (const e of body.entries ?? []) {
          const key = `${e.test}|${e.resources[LOGIN_IDS] ?? "<file>"}|${e.resources["start-mutant.txt"] ?? ""}`;
          if (s.keys.has(key)) s.replayed += 1;
          else {
            s.keys.add(key);
            s.kept += 1;
          }
        }
        state.set(daemon, s);
        replayedByRequest[n] = s.replayed - before;
        return [
          `login start: ${s.replayed} replayed, ${s.kept} kept (0.1 MB), 0 not imaged, 0 too large, 0 refused by the gate, 0 no key`,
        ];
      },
      hold: async (n, req) => {
        const text = await readFile(
          join((holder.r as LanesRig).scratch, "active", "LethALResources", LOGIN_IDS),
          "utf8",
        ).catch(() => "<missing>");
        const body = JSON.parse((holder.r as LanesRig).serve.bodies[n] ?? "{}") as {
          entries?: { resources: Record<string, string> }[];
        };
        seen.push({
          ids: req.ids,
          text,
          entries: (body.entries ?? []).map((e) => e.resources[LOGIN_IDS]),
        });
      },
    },
  });
  holder.r = r;
  return { r, seen, replayedByRequest };
}
const idsFile = (r: LanesRig) =>
  readFile(join(r.scratch, "active", "LethALResources", LOGIN_IDS), "utf8");

async function baseline(r: LanesRig): Promise<void> {
  r.b.baselinePhase(true);
  try {
    await r.b.activate(null);
    for (const t of r.suite) await r.b.run(t, OPTS);
  } finally {
    await r.b.baselinePhase(false, true);
  }
}
const prefetch = (r: LanesRig, ids: readonly string[]) =>
  r.b.prefetchMutants(
    ids.map((mutantId) => ({ mutantId, refs: [A] })),
    { batchPlans: ids.map((mutantId) => ({ mutantId, refs: [A] })) },
  );
const nonceOf = (text: string | undefined): string | undefined =>
  (text ?? "").split("\n").find((l) => l.startsWith("#"));
/** Every entry of the request carries `plain` + its own nonce line, and no two entries share a text. */
function expectPerEntryNonces(s: Seen, plain: string): void {
  expect(s.entries.length).toBeGreaterThan(0);
  for (const t of s.entries) {
    expect(t?.startsWith(plain)).toBe(true);
    expect(nonceOf(t)).toMatch(NONCE);
  }
  expect(new Set(s.entries).size).toBe(s.entries.length);
}

describe("PR-918 round 3: a nonce PER ENTRY on every confirm, pair and repro request", () => {
  // Red (per entry): make the nonce one text for the whole request (`next` returns a request-wide line).
  test("the kill pair (sendKillPair): every entry carries the set plus its OWN nonce, the file stays the plain set", async () => {
    const { r, seen } = await rig({ replay: true });
    await baseline(r);
    await prefetch(r, ["M0001"]);
    await r.b.activate("M0001");
    const before = seen.length;
    await r.b.sendKillPair("M0001", A);
    const pair = seen.slice(before);
    expect(pair).toHaveLength(1);
    expect(pair[0]?.ids.some((i) => i.startsWith("NONE|"))).toBe(true);
    // the pair is NONE and the mutant, each with its echo and its codeunit entry: four entries, four distinct texts
    expect(pair[0]?.entries.length).toBeGreaterThanOrEqual(2);
    expectPerEntryNonces(pair[0] as Seen, "\n");
    expect(await idsFile(r)).toBe("\n");
  });

  test("the confirm (liveCall after activate(null))", async () => {
    const { r, seen } = await rig({ replay: true });
    await baseline(r);
    await prefetch(r, ["M0001"]);
    await r.b.activate("M0001");
    await r.b.run(A, OPTS);
    const before = seen.length;
    await r.b.activate(null);
    await r.b.run(A, OPTS);
    const confirm = seen.slice(before);
    expect(confirm.length).toBeGreaterThan(0);
    for (const s of confirm) expectPerEntryNonces(s, "\n");
    expect(await idsFile(r)).toBe("\n");
  });

  test("the reproduction (the second activation of a mutant)", async () => {
    const { r, seen } = await rig({ replay: true });
    await baseline(r);
    await prefetch(r, ["M0001"]);
    await r.b.activate("M0001"); // consumes the prefetched rows
    await r.b.run(A, OPTS);
    await r.b.activate(null);
    await r.b.run(A, OPTS);
    const before = seen.length;
    await r.b.activate("M0001"); // the reproduction runs live
    await r.b.run(A, OPTS);
    const repro = seen.slice(before);
    expect(repro.length).toBeGreaterThan(0);
    for (const s of repro) expectPerEntryNonces(s, "\n");
  });

  test("the batched kill pairs (batchKillPairs): all their entries carry distinct nonces", async () => {
    const { r, seen } = await rig({ replay: true, pairBatch: true });
    await baseline(r);
    await prefetch(r, ["M0001"]);
    const pairs = seen.filter((s) => s.ids.some((i) => i.startsWith("NONE#")));
    expect(pairs.length).toBeGreaterThan(0);
    for (const s of pairs) expectPerEntryNonces(s, "\n");
  });

  // Red (per entry): as the first test. Under per-request nonces the pair's four entries share one key and replay 3 times.
  test("a multi-entry confirm request replays 0 on a daemon that keys per entry by the login-ids text it read", async () => {
    const { r, seen, replayedByRequest } = await rig({ replay: true });
    await baseline(r);
    await prefetch(r, ["M0001"]); // body requests: plain keys, so the daemon DOES replay a repeated key (the fake works)
    await r.b.activate("M0001");
    await r.b.run(A, OPTS);
    const before = seen.length;
    await r.b.sendKillPair("M0001", A);
    const n = r.serve.requests.length - 1;
    expect(seen.length).toBe(before + 1);
    expect((seen[before]?.entries.length ?? 0) > 1).toBe(true);
    expect(replayedByRequest[n]).toBe(0);
    // control: the plain requests of this daemon replayed something, so a 0 above is the nonce, not a dead fake
    expect(replayedByRequest.slice(0, n).some((x) => (x ?? 0) > 0)).toBe(true);
  });

  // Red: give every live request the nonce (drop the confirm/pair/repro condition in sendInFlight()).
  test("a FIRST mutant request sent live (a mutant the prefetch did not reach) is a scoring request: it reads the plain set", async () => {
    const { r, seen } = await rig({ replay: true });
    await baseline(r);
    await prefetch(r, ["M0001"]);
    const before = seen.length;
    await r.b.activate("M0002"); // not prefetched: its first run is live
    await r.b.run(A, OPTS);
    const live = seen.slice(before).filter((s) => s.ids.some((i) => i.startsWith("M0002|")));
    expect(live.length).toBeGreaterThan(0);
    for (const s of live) {
      expect(s.text).toBe("\n"); // the plain (empty) set, no nonce line
      expect(s.entries.every((t) => t === undefined)).toBe(true);
    }
    // and its own kill is then confirmed and reproduced with nonces
    const mark = seen.length;
    await r.b.activate(null);
    await r.b.run(A, OPTS);
    await r.b.activate("M0002");
    await r.b.run(A, OPTS);
    for (const s of seen.slice(mark)) expectPerEntryNonces(s, "\n");
  });

  // Red (reuse): hand out the same nonce twice.
  test("two confirm requests in one daemon never share a login-ids.txt text, and no nonce line repeats in the run", async () => {
    const { r, seen } = await rig({ replay: true });
    await baseline(r);
    await prefetch(r, ["M0001"]);
    await r.b.activate("M0001");
    await r.b.run(A, OPTS);
    const before = seen.length;
    for (let i = 0; i < 3; i++) {
      await r.b.activate(null);
      await r.b.run(A, OPTS);
      await r.b.activate("M0001");
      await r.b.run(A, OPTS);
    }
    const live = seen.slice(before);
    expect(live.length).toBeGreaterThanOrEqual(6);
    const texts = live.flatMap((s) => s.entries);
    expect(new Set(texts).size).toBe(texts.length);
    const nonces = texts.map((t) => nonceOf(t));
    expect(new Set(nonces).size).toBe(nonces.length);
    // all on one daemon: the fake started one mutant daemon for them
    expect(new Set(r.serve.requests.slice(-live.length).map((q) => q.daemon)).size).toBe(1);
  });

  test("the nonce line is never an id: it starts with #, and is no manifest id", async () => {
    const { r, seen } = await rig({ replay: true });
    await baseline(r);
    await prefetch(r, ["M0001"]);
    await r.b.activate(null);
    await r.b.run(A, OPTS);
    for (const s of seen)
      for (const t of s.entries) {
        const n = nonceOf(t);
        if (n === undefined) continue;
        expect(n).toMatch(NONCE);
        expect(["M0001", "M0002"]).not.toContain(n);
      }
  });

  // Red: drop the throw in loginEncode (send the confirm plain when the set is undefined).
  test("a confirm on a replay daemon before the census gave the run its login set throws a typed error, never a nonce-less request", async () => {
    const { r, seen } = await rig({ replay: true, preflight: true });
    await baseline(r);
    // no prefetch: the census has not run, so the run has no login set
    await r.b.activate(null);
    const before = seen.length;
    const err = await r.b.run(A, OPTS).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(AlRunnerV3LoginNonceError);
    expect((err as Error).message).toContain("before the census");
    // only the daemon's warm-up (a scoring request) went out; the confirm itself was not sent, plain or not
    expect(seen.length - before).toBe(1);
  });
});

describe("PR-918 round 3: the plain set for body requests, and off", () => {
  test("warm-up and prefetch requests (first-of-key) read the plain set, byte-equal across requests", async () => {
    const { r, seen } = await rig({ replay: true, preflight: true });
    await baseline(r);
    await prefetch(r, ["M0001"]);
    await prefetch(r, ["M0002"]);
    const body = seen.filter((s) =>
      s.ids.some((i) => i.startsWith("M0001|") || i.startsWith("M0002|")),
    );
    expect(body.length).toBeGreaterThanOrEqual(2);
    for (const s of body) {
      expect(s.text).toBe("M0001\n");
      expect(s.entries.every((t) => t === undefined)).toBe(true);
    }
    expect(await idsFile(r)).toBe("M0001\n");
  });

  // A non-empty set: the nonce sits only in the entry's login-ids.txt; the id sits in the start file.
  test("with a non-empty set a confirm entry holds the set and a nonce in login-ids.txt, and the start file holds the id", async () => {
    const { r } = await rig({ replay: true, preflight: true });
    await baseline(r);
    await prefetch(r, ["M0001"]);
    await r.b.activate("M0001");
    await r.b.run(A, OPTS);
    await r.b.activate(null);
    await r.b.run(A, OPTS);
    const last = JSON.parse(r.serve.bodies[r.serve.bodies.length - 1] ?? "{}") as {
      entries?: { resources: Record<string, string> }[];
    };
    const e = last.entries?.[0];
    expect(e?.resources[LOGIN_IDS]?.startsWith("M0001\n#nonce:")).toBe(true);
    expect(e?.resources["start-mutant.txt"]).toBe("NONE"); // the confirm is the NONE run
    expect(await idsFile(r)).toBe("M0001\n");
  });

  test("OFF: no nonce, no login-ids.txt, no start-mutant.txt in any request", async () => {
    const { r, seen } = await rig({ replay: false });
    await baseline(r);
    await prefetch(r, ["M0001"]);
    await r.b.activate("M0001");
    await r.b.run(A, OPTS);
    await r.b.sendKillPair("M0001", A);
    await r.b.activate(null);
    await r.b.run(A, OPTS);
    expect(seen.length).toBeGreaterThan(0);
    for (const s of seen) expect(s.text).toBe("<missing>");
    const bodies = r.serve.bodies.map(
      (b) => JSON.parse(b) as { entries?: { resources: Record<string, string> }[] },
    );
    for (const b of bodies)
      for (const e of b.entries ?? [])
        expect(Object.keys(e.resources)).toEqual(["active-mutant.txt"]);
    void allPass;
    void CU;
  });
});

/**
 * PR-921: form G under PR-680's echo drop. The drop re-encodes the request without echoes and requires the entries to equal
 * the echoed encoding's own; a nonce drawn per ENCODING made that impossible (B-2's smoke: al-runner-v3-echo-drop-mismatch at
 * the first kill pair). Now each entry's nonce is drawn once per REQUEST. Why VERIFY and the v3 gate missed it: no test or
 * leg sent a confirm, pair or repro with replay on AND the echo-drop record lifted; these are that cover.
 * Red: in `encodeGroups`' caller, give `loginEncode` a fresh map per encoding (the old draw), and all four go red.
 */
describe("PR-921: confirm, pair and repro on a replay daemon with the echoes dropped", () => {
  const echoIdsOf = (s: Seen) => s.ids.filter((i) => i.endsWith("|echo"));

  test("the kill pair: sent without echoes (no mismatch), every entry its own nonce", async () => {
    const { r, seen } = await rig({ replay: true, echoDrop: true });
    await baseline(r);
    await prefetch(r, ["M0001"]);
    await r.b.activate("M0001");
    const before = seen.length;
    await r.b.sendKillPair("M0001", A);
    const pair = seen.slice(before);
    expect(pair).toHaveLength(1);
    expect(pair[0]?.ids.some((i) => i.startsWith("NONE|"))).toBe(true);
    expect(echoIdsOf(pair[0] as Seen)).toEqual([]);
    expectPerEntryNonces(pair[0] as Seen, "\n");
  });

  test("the confirm: sent without echoes, every entry its own nonce", async () => {
    const { r, seen } = await rig({ replay: true, echoDrop: true });
    await baseline(r);
    await prefetch(r, ["M0001"]);
    await r.b.activate("M0001");
    await r.b.run(A, OPTS);
    const before = seen.length;
    await r.b.activate(null);
    await r.b.run(A, OPTS);
    const confirm = seen.slice(before);
    expect(confirm.length).toBeGreaterThan(0);
    for (const s of confirm) {
      expect(echoIdsOf(s)).toEqual([]);
      expectPerEntryNonces(s, "\n");
    }
  });

  test("the reproduction: sent without echoes, every entry its own nonce", async () => {
    const { r, seen } = await rig({ replay: true, echoDrop: true });
    await baseline(r);
    await prefetch(r, ["M0001"]);
    await r.b.activate("M0001");
    await r.b.run(A, OPTS);
    await r.b.activate(null);
    await r.b.run(A, OPTS);
    const before = seen.length;
    await r.b.activate("M0001");
    await r.b.run(A, OPTS);
    const repro = seen.slice(before);
    expect(repro.length).toBeGreaterThan(0);
    for (const s of repro) {
      expect(echoIdsOf(s)).toEqual([]);
      expectPerEntryNonces(s, "\n");
    }
  });

  // Red (per request, not per run): keep ONE map for the whole lane, so the re-send reuses the thrown-away request's nonces.
  test("a re-send after the echo fallback carries nonces the thrown-away request did not", async () => {
    const arm = { cut: false };
    const { r, seen } = await rig({
      replay: true,
      echoDrop: true,
      rowsOver: (m, cu) => {
        if (!arm.cut || m !== "NONE" || cu === CENSUS_CU) return undefined;
        arm.cut = false; // one cut answer: the pair takes the fallback and is re-sent with its echoes
        return [
          { method: "A", status: "error", notRun: true, message: TIMEOUT_1S },
          { method: "B", status: "pass" },
        ];
      },
    });
    await baseline(r);
    await prefetch(r, ["M0001"]);
    await r.b.activate("M0001");
    const ev: { kind: string; purpose?: string; discarded?: string; resend?: string }[] = [];
    r.b.setRequestTimedSink((e) => ev.push(e));
    const before = seen.length;
    arm.cut = true;
    await r.b.sendKillPair("M0001", A);
    // the thrown-away pair, the new daemon's warm-up after the timeout (a plain-set request by design), the re-send
    expect(ev.map((e) => [e.kind, e.purpose, e.discarded ?? e.resend])).toEqual([
      ["live", "kill-pair", "echo-fallback"],
      ["warmup", undefined, undefined],
      ["live", "kill-pair", "echo-fallback"],
    ]);
    const pairs = seen.slice(before).filter((s) => s.ids.some((i) => i.startsWith("M0001|")));
    expect(pairs).toHaveLength(2);
    expect(echoIdsOf(pairs[0] as Seen)).toEqual([]);
    expect(echoIdsOf(pairs[1] as Seen).length).toBeGreaterThan(0);
    for (const s of pairs) expectPerEntryNonces(s, "\n");
    // the re-send draws new nonces: none is shared with the thrown-away request
    const all = pairs.flatMap((s) => s.entries.map(nonceOf));
    expect(new Set(all).size).toBe(all.length);
  });
});
