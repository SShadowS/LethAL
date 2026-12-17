/**
 * PR-918 round 3, R1223 form G: every confirm, kill-pair and reproduction request on a replay daemon holds `login-ids.txt` =
 * the run's login set + one fresh nonce line (a key that can never match a recording); every other request reads the plain
 * set; the switch off writes neither. The fake serve reads the file at the moment each request arrives.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CU,
  type FakeRow,
  type LanesRig,
  OPTS,
  allPass,
  cleanRigs,
  lanesRig,
  ref,
} from "./helpers/v3-lanes-rig";

afterEach(cleanRigs);

const A = ref("A");
const CENSUS_CU = 79197;
const NONCE = /^#nonce:[0-9a-f]{32}$/;

/** M0001's test A is killed; the census codeunit reports M0001. */
const rows = (m: string, cu: number): FakeRow[] =>
  cu === CENSUS_CU
    ? [{ method: "Census", status: "fail", message: "LETHAL-CENSUS:M0001:END" }]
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
  readonly text: string;
}

/** A rig whose fake serve records `login-ids.txt` as each request arrives. */
async function rig(o: { replay: boolean; preflight?: boolean; pairBatch?: boolean }) {
  const seen: Seen[] = [];
  const starts = new Map<number, number>();
  const holder: { r?: LanesRig } = {};
  const r = await lanesRig({
    lanes: 0,
    mutants: ["M0001", "M0002"],
    rows,
    ...(o.replay ? { loginReplay: true } : {}),
    ...(o.preflight === true ? { loginPreflight: true } : {}),
    ...(o.pairBatch === true ? { pairBatch: true } : {}),
    serve: {
      rows,
      // a replay daemon's `login start:` line, cumulative, one per request (the guard check reads it)
      stderr: (_n, req, daemon) => {
        if (req.ids.includes("NONE|census")) return [];
        const k = (starts.get(daemon) ?? 0) + 1;
        starts.set(daemon, k);
        return [
          `login start: ${k} replayed, ${k} kept (0.1 MB), 0 not imaged, 0 too large, 0 refused by the gate, 0 no key`,
        ];
      },
      hold: async (_n, req) => {
        const text = await readFile(
          join((holder.r as LanesRig).scratch, "active", "LethALResources", "login-ids.txt"),
          "utf8",
        ).catch(() => "<missing>");
        seen.push({ ids: req.ids, text });
      },
    },
  });
  holder.r = r;
  return { r, seen };
}
const idsFile = (r: LanesRig) =>
  readFile(join(r.scratch, "active", "LethALResources", "login-ids.txt"), "utf8");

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
const nonceOf = (text: string): string | undefined =>
  text.split("\n").find((l) => l.startsWith("#"));
const withMutant = (seen: Seen[], m: string) =>
  seen.filter((s) => s.ids.some((i) => i.startsWith(`${m}|`)));

describe("PR-918 round 3: the nonce on every confirm, pair and repro request", () => {
  // Red (path): skip the nonce for kind "live" in send().
  test("the kill pair (sendKillPair): the plain set plus one nonce line while it is in flight, the plain set after", async () => {
    const { r, seen } = await rig({ replay: true });
    await baseline(r);
    await prefetch(r, ["M0001"]);
    await r.b.activate("M0001");
    const before = seen.length;
    await r.b.sendKillPair("M0001", A);
    const pair = seen.slice(before);
    expect(pair).toHaveLength(1);
    expect(pair[0]?.ids.some((i) => i.startsWith("NONE|"))).toBe(true);
    expect(pair[0]?.text.startsWith("\n")).toBe(true); // the plain (empty) set first
    expect(nonceOf(pair[0]?.text ?? "")).toMatch(NONCE);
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
    for (const s of confirm) expect(nonceOf(s.text)).toMatch(NONCE);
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
    for (const s of repro) expect(nonceOf(s.text)).toMatch(NONCE);
  });

  test("the batched kill pairs (batchKillPairs)", async () => {
    const { r, seen } = await rig({ replay: true, pairBatch: true });
    await baseline(r);
    await prefetch(r, ["M0001"]);
    const pairs = seen.filter((s) => s.ids.some((i) => i.startsWith("NONE#")));
    expect(pairs.length).toBeGreaterThan(0);
    for (const s of pairs) expect(nonceOf(s.text)).toMatch(NONCE);
  });

  // Red: give every live request the nonce (drop the confirm/pair/repro condition in send()).
  test("a FIRST mutant request sent live (a mutant the prefetch did not reach) is a scoring request: it reads the plain set", async () => {
    const { r, seen } = await rig({ replay: true });
    await baseline(r);
    await prefetch(r, ["M0001"]);
    const before = seen.length;
    await r.b.activate("M0002"); // not prefetched: its first run is live
    await r.b.run(A, OPTS);
    const live = seen.slice(before).filter((s) => s.ids.some((i) => i.startsWith("M0002|")));
    expect(live.length).toBeGreaterThan(0);
    for (const s of live) expect(s.text).toBe("\n"); // the plain (empty) set, no nonce line
    // and its own kill is then confirmed and reproduced with nonces
    const mark = seen.length;
    await r.b.activate(null);
    await r.b.run(A, OPTS);
    await r.b.activate("M0002");
    await r.b.run(A, OPTS);
    for (const s of seen.slice(mark)) expect(nonceOf(s.text)).toMatch(NONCE);
  });

  // Red (reuse): hand out the same nonce twice.
  test("two confirm requests in one daemon never share login-ids.txt text, and no nonce line repeats in the run", async () => {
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
    const texts = live.map((s) => s.text);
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
    for (const s of seen) {
      const n = nonceOf(s.text);
      if (n === undefined) continue;
      expect(n).toMatch(NONCE);
      expect(["M0001", "M0002"]).not.toContain(n);
    }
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
    for (const s of body) expect(s.text).toBe("M0001\n");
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
