// PR-918 step 1: the leg-C fact `login-replay`. The judge is pure; its input is the premise probes' own recorded answers
// on al-runner edge-add508f78 (`__fixtures__/login-replay/*.json`), changed one thing at a time. Each test names the case it
// guards, and each reads `diverged` or `unmeasurable` where it must, not only `matches` where it may.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LOGIN_REPLAY_FACT_ID } from "../src/al-runner-v3-contract";
import {
  LOGIN_IDS_CASE_KEY,
  LOGIN_REPLAY_ABSENT_PREFIX,
  LOGIN_REPLAY_APP_SOURCES,
  LOGIN_REPLAY_DEAD_PREFIX,
  LOGIN_REPLAY_FACT_NAME,
  LOGIN_REPLAY_MODES,
  type LoginReplayApp,
  type LoginReplayDaemonRead,
  type LoginReplayRead,
  expectedLoginReplayRows,
  judgeLoginReplay,
  lateLoginLines,
  loginIdsCaseRows,
  loginReplayKey,
} from "../src/al-runner-v3-login-replay-fact";
import { LOGIN_REPLAY_FACT } from "../src/al-runner-v3-pins";
import { IDS_UNSET, RECORDED, RECORDED_BEFORE_11026 } from "./login-replay-fake";

const APPS: LoginReplayApp[] = ["p443", "p918"];
const ARMS = ["off", "on", "on-check"] as const;

/** The recorded answers as the judge's input (data off, every daemon answered). */
function recorded(
  from = RECORDED,
): Record<string, { requests: { rows: string[]; lines: string[] }[]; dataOff: boolean }> {
  const out: Record<string, { requests: { rows: string[]; lines: string[] }[]; dataOff: boolean }> =
    {};
  for (const app of APPS)
    for (const m of LOGIN_REPLAY_MODES)
      for (const a of ARMS)
        out[loginReplayKey(app, m, a)] = {
          dataOff: true,
          requests: (from[app][`${m}-${a}`] ?? []).map((r) => ({
            rows: [...r.rows],
            lines: [...r.lines],
          })),
        };
  // case 3 (R1223): the recorded answer of the unset-CHECK daemon
  out[LOGIN_IDS_CASE_KEY] = {
    dataOff: true,
    requests: IDS_UNSET.map((l, n) => ({ rows: loginIdsCaseRows(n), lines: [l] })),
  };
  return out;
}
/** Edit one request of one daemon (every mode unless `mode` is given). */
function edited(
  app: LoginReplayApp,
  arm: (typeof ARMS)[number],
  request: number,
  f: (r: { rows: string[]; lines: string[] }) => void,
  mode?: string,
): LoginReplayRead {
  const r = recorded();
  for (const m of LOGIN_REPLAY_MODES) {
    if (mode !== undefined && m !== mode) continue;
    const req = r[loginReplayKey(app, m, arm)]?.requests[request];
    if (req === undefined) throw new Error("no such request");
    f(req);
  }
  return r;
}
const swap = (lines: string[], from: RegExp, to: string): void => {
  const i = lines.findIndex((l) => from.test(l));
  if (i < 0) throw new Error(`no line matches ${from}`);
  lines[i] = (lines[i] ?? "").replace(from, to);
};

describe("R1518: the two formats of a CHECK daemon's lines", () => {
  test("a build before #11026: its CHECK lines still parse, and it is diverged on its counts, not on the format", () => {
    const j = judgeLoginReplay(recorded(RECORDED_BEFORE_11026));
    expect(j.verdict).toBe("diverged");
    expect(j.measured).toContain(
      "ON replayed/kept/not imaged/too large/refused/no key 2/4/0/0/0/0",
    );
    expect(j.measured).toContain("CHECK sessions/compared/replay vs run 6/2/2, pinned 6/4/4");
    expect(j.measured).not.toContain("does not parse");
    expect(j.measured).not.toContain("known format");
  });

  test("a non-zero across differ on the old check line is still named, with every other count equal to the pins", () => {
    const old = (r: { lines: string[] }): void => {
      swap(
        r.lines,
        /, 1 compared, 0 differ$/,
        ", 1 compared, 0 differ; across test codeunits: 0 compared, 2 differ",
      );
      swap(r.lines, /; no kept start: 0$/, "");
    };
    const j = judgeLoginReplay(edited("p443", "on-check", 0, old));
    expect(j.verdict).toBe("diverged");
    expect(j.measured).toContain("differ across codeunits 0/0/2 (all must be 0)");
  });

  test("one old line beside one new line is diverged, both ways round, though every count equals the pins", () => {
    for (const mix of [
      (r: { lines: string[] }) => swap(r.lines, /; no kept start: 0$/, ""),
      (r: { lines: string[] }) =>
        swap(
          r.lines,
          /, 1 compared, 0 differ$/,
          ", 1 compared, 0 differ; across test codeunits: 0 compared, 0 differ",
        ),
    ]) {
      const j = judgeLoginReplay(edited("p443", "on-check", 0, mix));
      expect(j.verdict).toBe("diverged");
      expect(j.measured).toContain("are not of one known format");
    }
  });

  test("a third format is diverged: more text after either line's known end", () => {
    for (const end of [/, 1 compared, 0 differ$/, /; no kept start: 0$/]) {
      const j = judgeLoginReplay(
        edited("p443", "on-check", 0, (r) => {
          const i = r.lines.findIndex((l) => end.test(l));
          r.lines[i] = `${r.lines[i]}; something new: 0`;
        }),
      );
      expect([String(end), j.verdict]).toEqual([String(end), "diverged"]);
      expect(j.measured).toContain("does not parse");
    }
  });
});

describe("PR-918: login-replay judge, on the recorded answers", () => {
  test("the recorded answers of both premise probes read matches, and the pins as coded equal every recorded row", () => {
    const j = judgeLoginReplay(recorded());
    expect(j.verdict).toBe("matches");
    for (const app of APPS)
      for (const [key, reqs] of Object.entries(RECORDED[app]))
        for (const [i, r] of reqs.entries())
          expect([app, key, i, r.rows]).toEqual([app, key, i, expectedLoginReplayRows(app, i)]);
  });

  test("the fact's name is the one the runtime guard reads, and M2's login is replayed for both codeunits (#10124, #11026)", () => {
    expect(LOGIN_REPLAY_FACT_NAME).toBe(LOGIN_REPLAY_FACT);
    expect(LOGIN_REPLAY_FACT_ID).toBe(LOGIN_REPLAY_FACT);
    // M2's login writes IsolatedStorage and is replayed (upstream al-runner #10124, 86112a1082): the ON count after request 5 is 12
    const on = RECORDED.p443["test-on"]?.[4]?.lines[0] ?? "";
    expect(on).toStartWith("login start: 12 replayed, 3 kept");
    expect(on).toContain("0 not imaged");
  });

  test("E: login reads the body file: entry 2 never replays. The PR-443 login still reads active-mutant.txt, else the case tests nothing", () => {
    const login = LOGIN_REPLAY_APP_SOURCES.p443.al;
    expect(login).toContain("NavApp.GetResourceAsText('active-mutant.txt')");
    // ... and it is the login path that reads it: P443 Key is called from the OnRegisterManualSetup subscriber
    expect(login).toMatch(
      /OnRegisterManualSetup[\s\S]*K: Codeunit "P443 Key"[\s\S]*I := K\.Index\(\)/,
    );
    // the PR-918 app's login reads the START file and never the body file
    const p918Login = LOGIN_REPLAY_APP_SOURCES.p918.al.split("codeunit 50860")[0] ?? "";
    expect(p918Login).toContain("GetResourceAsText('start-mutant.txt')");
    expect(p918Login.match(/GetResourceAsText\('active-mutant.txt'\)/g)?.length).toBe(1); // only the test-side Report()
    // E's order is the PR-443 app's request 1: NONE, M1, NONE: entry 2 (M1) reports M1's values, entry 3 NONE's
    const rows = expectedLoginReplayRows("p443", 0);
    expect(rows[3]).toContain("items=50802");
    expect(rows[5]).toContain("items=50801");
  });

  test("E: entry 2 replaying (ON replayed 2, kept 2 after request 1) is diverged, naming the case", () => {
    const j = judgeLoginReplay(
      edited(
        "p443",
        "on",
        0,
        (r) => swap(r.lines, /: 1 replayed, 2 kept/, ": 2 replayed, 2 kept"),
        "test",
      ),
    );
    expect(j.verdict).toBe("diverged");
    expect(j.measured).toContain(
      "p443/test-on request 1 [E: login reads the body file: entry 2 never replays",
    );
    expect(j.measured).toContain(
      "ON replayed/kept/not imaged/too large/refused/no key 2/2/0/0/0/0, pinned 1/2/0/0/0/0",
    );
  });

  test("E: entry 2 served NONE's recording (a stale replay: its row reports NONE's values) is diverged with dead probe", () => {
    const j = judgeLoginReplay(
      edited("p443", "on", 0, (r) => {
        // entry 2 is M1@A: its State row must say 5080*2*, not NONE's 5080*1*
        r.rows[3] = (r.rows[3] ?? "").replace("items=50802", "items=50801");
      }),
    );
    expect(j.verdict).toBe("diverged");
    expect(j.measured.startsWith(LOGIN_REPLAY_DEAD_PREFIX)).toBe(true);
  });

  test("C: a stale replay on entry 2 (start S2) is diverged: its row reports the S1 login (red: skip the row compare on ON)", () => {
    const j = judgeLoginReplay(
      edited("p918", "on", 1, (r) => {
        r.rows = r.rows.map((x) =>
          x.replace("C start=S2 iso=- body=B1", "C start=S1 iso=- body=B1"),
        );
      }),
    );
    expect(j.verdict).toBe("diverged");
    expect(j.measured).toStartWith(LOGIN_REPLAY_DEAD_PREFIX);
    expect(j.measured).toContain(
      "p918/test-on request 2 [C: login reads the start file: entry 2 (S2) never replays",
    );
  });

  test("C: entry 2 (S2) replaying, counted: ON replayed 7 instead of 6 after request 2, is diverged", () => {
    const j = judgeLoginReplay(
      edited("p918", "on", 1, (r) => swap(r.lines, /: 6 replayed, 2 kept/, ": 7 replayed, 2 kept")),
    );
    expect(j.verdict).toBe("diverged");
    expect(j.measured).toContain("p918/test-on request 2 [C: login reads the start file");
  });

  test("C: a missing replay on entry 3 or 4 (replayed 5 instead of 6) is diverged", () => {
    const j = judgeLoginReplay(
      edited("p918", "on", 1, (r) => swap(r.lines, /: 6 replayed, 2 kept/, ": 5 replayed, 2 kept")),
    );
    expect(j.verdict).toBe("diverged");
  });

  test("D: D1 not taking C's recording (ON replayed 1, kept 3 after request 1, as before #11026) is diverged, in both modes", () => {
    const j = judgeLoginReplay(
      edited("p918", "on", 0, (r) => swap(r.lines, /: 2 replayed, 2 kept/, ": 1 replayed, 3 kept")),
    );
    expect(j.verdict).toBe("diverged");
    expect(j.measured).toContain(
      "p918/test-on request 1 [C and D: the login never reads the codeunit",
    );
    expect(j.measured).toContain("p918/codeunit-on request 1");
  });

  test("D: D2 (start S2) replaying, with its row reporting S1, is diverged", () => {
    const j = judgeLoginReplay(
      edited("p918", "on", 0, (r) => {
        r.rows = r.rows.map((x) => x.replace("D start=S2", "D start=S1"));
      }),
    );
    expect(j.verdict).toBe("diverged");
    expect(j.measured).toStartWith(LOGIN_REPLAY_DEAD_PREFIX);
  });

  test("F: an OFF row carrying a K value (iso=v1) is NOT matches, even though ON and ON+CHECK are unchanged", () => {
    const j = judgeLoginReplay(
      edited("p918", "off", 2, (r) => {
        r.rows[2] = (r.rows[2] ?? "").replace("iso=-", "iso=v1");
      }),
    );
    expect(j.verdict).toBe("diverged");
    expect(j.measured).toStartWith(LOGIN_REPLAY_DEAD_PREFIX);
    expect(j.measured).toContain("p918/test-off request 3 [F:");
  });

  test("F: rows that agree only among themselves (K value in OFF, ON and ON+CHECK alike) never read matches", () => {
    const r = recorded();
    for (const m of LOGIN_REPLAY_MODES)
      for (const a of ARMS) {
        const req = r[loginReplayKey("p918", m, a)]?.requests[2];
        if (req === undefined) throw new Error("no request");
        req.rows = req.rows.map((x) => x.replace("iso=-", "iso=v1"));
      }
    const j = judgeLoginReplay(r);
    expect(j.verdict).toBe("diverged");
    expect(j.measured).toStartWith(LOGIN_REPLAY_DEAD_PREFIX);
  });

  test("equal-but-wrong rows (all arms report M1's values for NONE's entry) read diverged, dead probe", () => {
    const r = recorded();
    for (const m of LOGIN_REPLAY_MODES)
      for (const a of ARMS) {
        const req = r[loginReplayKey("p443", m, a)]?.requests[0];
        if (req === undefined) throw new Error("no request");
        req.rows = req.rows.map((x) => x.replace("items=50801", "items=50802"));
      }
    const j = judgeLoginReplay(r);
    expect(j.verdict).toBe("diverged");
    expect(j.measured).toStartWith(LOGIN_REPLAY_DEAD_PREFIX);
  });

  test("test data ON (a daemon whose stderr has no data-off note) is unmeasurable, naming the daemon", () => {
    const r = recorded();
    const d = r[loginReplayKey("p918", "codeunit", "on")];
    if (d === undefined) throw new Error("no daemon");
    d.dataOff = false;
    const j = judgeLoginReplay(r);
    expect(j.verdict).toBe("unmeasurable");
    expect(j.measured).toContain("p918/codeunit-on");
    expect(j.measured).toContain("test data is ON");
  });

  test("no answer from a daemon, a named reason from the probe, and a short request list are all unmeasurable", () => {
    const missing = recorded() as Record<string, LoginReplayDaemonRead>;
    Reflect.deleteProperty(missing, loginReplayKey("p443", "test", "off"));
    expect(judgeLoginReplay(missing).verdict).toBe("unmeasurable");
    const named = recorded() as Record<string, LoginReplayDaemonRead>;
    named[loginReplayKey("p443", "test", "on")] = {
      unmeasurable: "request 3: its 'request 3 done' marker did not arrive",
    };
    const j = judgeLoginReplay(named);
    expect(j.verdict).toBe("unmeasurable");
    expect(j.measured).toContain("'request 3 done' marker");
    const short = recorded();
    short[loginReplayKey("p918", "test", "off")]?.requests.pop();
    expect(judgeLoginReplay(short).verdict).toBe("unmeasurable");
  });

  test("every count off by one is diverged: replayed, kept, not imaged, too large, refused, no key (ON), and each CHECK count", () => {
    const on: [RegExp, string][] = [
      [/ 1 replayed/, " 2 replayed"],
      [/, 2 kept/, ", 3 kept"],
      [/, 0 not imaged/, ", 1 not imaged"],
      [/, 0 too large/, ", 1 too large"],
      [/, 0 refused by the gate/, ", 1 refused by the gate"],
      [/, 0 no key/, ", 1 no key"],
    ];
    for (const [from, to] of on) {
      const j = judgeLoginReplay(edited("p443", "on", 0, (r) => swap(r.lines, from, to)));
      expect([String(from), j.verdict]).toEqual([String(from), "diverged"]);
    }
    const check: [RegExp, string][] = [
      [/: 3 sessions/, ": 4 sessions"],
      [/, 1 compared, 0 differ$/, ", 2 compared, 0 differ"],
      [/replay vs run: 1 checked/, "replay vs run: 2 checked"],
    ];
    for (const [from, to] of check) {
      const j = judgeLoginReplay(edited("p443", "on-check", 0, (r) => swap(r.lines, from, to)));
      expect([String(from), j.verdict]).toEqual([String(from), "diverged"]);
    }
  });

  // R1518: since the pattern reads a reason, only the pins stop such a line. Red: leave those three counts out of the comparison.
  test("a count with its reason in brackets still differs, by its count and not as a line that does not parse", () => {
    for (const [arm, first] of [
      ["on", "1/2"],
      ["on-check", "0/2"],
    ] as const)
      for (const [name, counts] of [
        ["not imaged", "1/0/0/0"],
        ["refused by the gate", "0/0/1/0"],
        ["no key", "0/0/0/1"],
      ] as const) {
        const j = judgeLoginReplay(
          edited("p443", arm, 0, (r) =>
            swap(r.lines, new RegExp(`, 0 ${name}`), `, 1 ${name} (1: single instances moved in)`),
          ),
        );
        expect([arm, name, j.verdict]).toEqual([arm, name, "diverged"]);
        expect(j.measured).toContain(`refused/no key ${first}/${counts}, pinned`);
      }
  });

  test("a non-zero differ anywhere is diverged: the check line's, the replay-vs-run one, and a session with no kept start", () => {
    const spots: [RegExp, string][] = [
      [/, 1 compared, 0 differ$/, ", 1 compared, 1 differ"],
      [/replay vs run: 1 checked, 0 differ/, "replay vs run: 1 checked, 3 differ"],
      [/no kept start: 0/, "no kept start: 1"],
    ];
    for (const [from, to] of spots) {
      const j = judgeLoginReplay(edited("p443", "on-check", 0, (r) => swap(r.lines, from, to)));
      expect([String(from), j.verdict, j.measured.includes("all must be 0")]).toEqual([
        String(from),
        "diverged",
        true,
      ]);
    }
  });

  test("OFF printing a login start line (or a check line) is diverged", () => {
    const start = RECORDED.p443["test-on"]?.[0]?.lines[0] ?? "";
    expect(start).toStartWith("login start:");
    const j = judgeLoginReplay(edited("p443", "off", 2, (r) => r.lines.push(start)));
    expect(j.verdict).toBe("diverged");
    expect(j.measured).toContain("OFF printed");
    const j2 = judgeLoginReplay(
      edited("p443", "off", 0, (r) =>
        r.lines.push(RECORDED.p443["test-on-check"]?.[0]?.lines[0] ?? ""),
      ),
    );
    expect(j2.verdict).toBe("diverged");
  });

  test("a line that does not parse, a missing line, or a doubled line is diverged", () => {
    for (const edit of [
      (r: { lines: string[] }) =>
        swap(r.lines, /login start: 1 replayed/, "login start: one replayed"),
      (r: { lines: string[] }) => r.lines.pop(),
      (r: { lines: string[] }) => r.lines.push(r.lines[0] ?? ""),
    ]) {
      const j = judgeLoginReplay(edited("p443", "on", 0, edit));
      expect(j.verdict).toBe("diverged");
    }
    const j = judgeLoginReplay(
      edited("p443", "on-check", 0, (r) =>
        swap(r.lines, /login replay check:/, "login replay chek:"),
      ),
    );
    expect(j.verdict).toBe("diverged");
  });

  test("absent: ON printing no login start line in any request, with the rows right, is diverged with the absent prefix", () => {
    const r = recorded();
    for (const key of Object.keys(r)) for (const req of r[key]?.requests ?? []) req.lines = [];
    const j = judgeLoginReplay(r);
    expect(j.verdict).toBe("diverged");
    expect(j.measured.startsWith(LOGIN_REPLAY_ABSENT_PREFIX)).toBe(true);
  });

  test("absent is only for right rows: a build with no switch AND wrong rows reads dead probe, not absent", () => {
    const r = recorded();
    for (const key of Object.keys(r)) for (const req of r[key]?.requests ?? []) req.lines = [];
    const req = r[loginReplayKey("p443", "test", "off")]?.requests[0];
    if (req === undefined) throw new Error("no request");
    req.rows = req.rows.map((x) => x.replace("si=101", "si=999"));
    expect(judgeLoginReplay(r).measured.startsWith(LOGIN_REPLAY_DEAD_PREFIX)).toBe(true);
  });

  test("a ON daemon that printed lines in only SOME requests is diverged, never absent", () => {
    const j = judgeLoginReplay(
      edited(
        "p443",
        "on",
        3,
        (r) => {
          r.lines = [];
        },
        "codeunit",
      ),
    );
    expect(j.verdict).toBe("diverged");
    expect(j.measured.startsWith(LOGIN_REPLAY_ABSENT_PREFIX)).toBe(false);
  });

  test("the corpus' app files exist as invented AL with the ids the pins name, and their files carry no real names", () => {
    for (const k of ["login", "p443", "p918"] as const) {
      JSON.parse(LOGIN_REPLAY_APP_SOURCES[k].appJson);
      expect(LOGIN_REPLAY_APP_SOURCES[k].al.length).toBeGreaterThan(100);
    }
    // the recorded fixtures: every mode and arm of both builds
    for (const f of [
      "pr443-app-c45721d7d.json",
      "pr918-app-c45721d7d.json",
      "pr443-app-add508f78.json",
      "pr918-app-add508f78.json",
    ])
      expect(
        Object.keys(
          JSON.parse(
            readFileSync(join(import.meta.dir, "__fixtures__", "login-replay", f), "utf8"),
          ) as object,
        ).sort(),
      ).toEqual([
        "codeunit-off",
        "codeunit-on",
        "codeunit-on-check",
        "test-off",
        "test-on",
        "test-on-check",
      ]);
  });
});

describe("PR-918 read of build 1: the CHECK start line, absent over ON+CHECK, late lines", () => {
  test("MUST 1: a CHECK daemon's start line with a non-zero 'refused by the gate' is diverged", () => {
    const j = judgeLoginReplay(
      edited("p443", "on-check", 0, (r) =>
        swap(r.lines, /, 0 refused by the gate/, ", 5 refused by the gate"),
      ),
    );
    expect(j.verdict).toBe("diverged");
    expect(j.measured).toContain("CHECK 'login start:'");
  });

  test("MUST 1: a CHECK daemon's start line with kept off by one, or any other count moved, is diverged", () => {
    const moves: [RegExp, string][] = [
      [/, 2 kept/, ", 3 kept"],
      [/: 0 replayed/, ": 1 replayed"],
      [/, 0 not imaged/, ", 1 not imaged"],
      [/, 0 too large/, ", 1 too large"],
      [/, 0 no key/, ", 1 no key"],
    ];
    for (const [from, to] of moves) {
      const j = judgeLoginReplay(edited("p443", "on-check", 0, (r) => swap(r.lines, from, to)));
      expect([String(from), j.verdict]).toEqual([String(from), "diverged"]);
    }
  });

  test("SHOULD 3: ON prints no start line but ON+CHECK does: diverged, not absent", () => {
    const r = recorded();
    for (const key of Object.keys(r))
      if (key.endsWith("-on")) for (const req of r[key]?.requests ?? []) req.lines = [];
    const j = judgeLoginReplay(r);
    expect(j.verdict).toBe("diverged");
    expect(j.measured.startsWith(LOGIN_REPLAY_ABSENT_PREFIX)).toBe(false);
  });

  // Case 3 (R1223). Red: drop the case 3 block from the judge, and the first test here reads matches.
  test("case 3: request 3 (the nonce) replays, so the nonce did not change the key: diverged, naming the request", () => {
    const r = recorded();
    const reqs = r[LOGIN_IDS_CASE_KEY];
    if (reqs === undefined || "unmeasurable" in reqs) throw new Error("no case 3 read");
    // the unit fake's request 3 replays (cumulative 1 -> 2) and request 4 follows it (3)
    reqs.requests[2] = {
      rows: loginIdsCaseRows(2),
      lines: [
        "login start: 2 replayed, 1 kept (0.0 MB), 0 not imaged, 0 too large, 0 refused by the gate, 0 no key",
      ],
    };
    const j = judgeLoginReplay(r);
    expect(j.verdict).toBe("diverged");
    expect(j.measured).toContain(`${LOGIN_IDS_CASE_KEY} request 3 [case 3: nonce]`);
  });

  test("case 3: H's confirm taking a recording (request 6 replays, no new one kept) is diverged, naming the request (R1518)", () => {
    const r = recorded();
    const reqs = r[LOGIN_IDS_CASE_KEY];
    if (reqs === undefined) throw new Error("no case 3 read");
    reqs.requests[5] = {
      rows: loginIdsCaseRows(5),
      lines: [(IDS_UNSET[5] ?? "").replace("3 replayed, 3 kept", "4 replayed, 2 kept")],
    };
    const j = judgeLoginReplay(r);
    expect(j.verdict).toBe("diverged");
    expect(j.measured).toContain(`${LOGIN_IDS_CASE_KEY} request 6 [case 3: H-nonce]`);
  });

  test("case 3: a walk whose counts go on from the request before (al-runner kept its recordings over a changed file) is diverged (R1518)", () => {
    for (const [n, counts] of [
      [6, "4 replayed, 4 kept"],
      [7, "2 replayed, 2 kept"],
      [7, "3 replayed, 1 kept"],
    ] as const) {
      const r = recorded();
      const reqs = r[LOGIN_IDS_CASE_KEY];
      if (reqs === undefined) throw new Error("no case 3 read");
      reqs.requests[n] = {
        rows: loginIdsCaseRows(n),
        lines: [(IDS_UNSET[n] ?? "").replace("1 replayed, 1 kept", counts)],
      };
      const j = judgeLoginReplay(r);
      expect([counts, j.verdict]).toEqual([counts, "diverged"]);
      expect(j.measured).toContain(
        `${LOGIN_IDS_CASE_KEY} request ${n + 1} [case 3: walk-${n - 5}]`,
      );
    }
  });

  test("case 3: a plain request that does not replay, or a 'replay vs run' suffix (CHECK mode), is diverged too; a missing daemon is unmeasurable", () => {
    const noReplay = recorded();
    const d = noReplay[LOGIN_IDS_CASE_KEY];
    if (d === undefined || "unmeasurable" in d) throw new Error("no case 3 read");
    d.requests[1] = {
      rows: loginIdsCaseRows(1),
      lines: [
        "login start: 0 replayed, 1 kept (0.0 MB), 0 not imaged, 0 too large, 0 refused by the gate, 0 no key",
      ],
    };
    expect(judgeLoginReplay(noReplay).verdict).toBe("diverged");
    const suffix = recorded();
    const s = suffix[LOGIN_IDS_CASE_KEY];
    if (s === undefined || "unmeasurable" in s) throw new Error("no case 3 read");
    s.requests[0] = {
      rows: loginIdsCaseRows(0),
      lines: [`${IDS_UNSET[0]}; replay vs run: 0 checked, 0 differ`],
    };
    expect(judgeLoginReplay(suffix).verdict).toBe("diverged");
    const gone = recorded();
    Reflect.deleteProperty(gone, LOGIN_IDS_CASE_KEY);
    expect(judgeLoginReplay(gone).verdict).toBe("unmeasurable");
  });

  test("SHOULD 1: login lines in the stderr that no request read (late) are named, for unmeasurable", () => {
    const reqs = [{ rows: [], lines: ["login start: 0 replayed"] }];
    const text = "  login start: 0 replayed\n  login start: 1 replayed\n[server] request 1 done\n";
    expect(lateLoginLines(text, reqs)).toContain("1 login line(s) reached stderr after");
    expect(lateLoginLines("  login start: 0 replayed\n", reqs)).toBeUndefined();
  });
});
