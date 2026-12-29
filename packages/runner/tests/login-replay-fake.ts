// PR-918: a fake al-runner's answers to the `login-replay` fact's requests, replayed from the RECORDED edge-add508f78 answers
// (`__fixtures__/login-replay/*.json`, written from the fact's own probe, R1518). Shared by the contract tests'
// `fakeServe` (every leg-C test that expects all facts to read `matches`) and by the fact's own tests.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  LOGIN_IDS_CASE_REQUESTS,
  LOGIN_REPLAY_MODES,
  type LoginReplayApp,
} from "../src/al-runner-v3-login-replay-fact";

export interface RecordedRequest {
  readonly order: readonly string[];
  readonly rows: readonly string[];
  readonly lines: readonly string[];
}
export type Recorded = Readonly<Record<string, readonly RecordedRequest[]>>;

const load = (f: string): Recorded =>
  JSON.parse(
    readFileSync(join(import.meta.dir, "__fixtures__", "login-replay", f), "utf8"),
  ) as Recorded;
/** The probe's answers on edge-add508f78: key `<mode>-<arm>`, one entry per request. */
export const RECORDED: Readonly<Record<LoginReplayApp, Recorded>> = {
  p443: load("pr443-app-add508f78.json"),
  p918: load("pr918-app-add508f78.json"),
};
/** The same on c45721d7d, before al-runner #11026: the old counts and the old CHECK lines. */
export const RECORDED_BEFORE_11026: Readonly<Record<LoginReplayApp, Recorded>> = {
  p443: load("pr443-app-c45721d7d.json"),
  p918: load("pr918-app-c45721d7d.json"),
};

/** What one request puts on the wire: the rows, its stderr lines, and whether the `request N done` marker and the data-off note are there. */
export interface FakeAnswer {
  rows: string[];
  lines: string[];
  marker: boolean;
  dataOffNote: boolean;
}
export type FakeEdit = (
  a: FakeAnswer,
  ctx: { app: LoginReplayApp; key: string; index: number },
) => FakeAnswer;

const ROW = /^([^:]+):([^:]+):(pass|fail)(?:\((.*)\))?$/;
const CU: Readonly<Record<string, number>> = {
  A: 50840,
  B: 50841,
  C: 50860,
  D: 50861,
  F: 50862,
  G: 50871,
  H: 50872,
};

/**
 * Case 3's answers, one `login start:` line per request. CHECK variable unset: recorded on edge-add508f78 (R1518), replayed
 * 0,1,1,2,3,3. Variable SET (any value, "0" included): CHECK mode, nothing replays, and each line ends in `; replay vs run: N
 * checked, 0 differ; no kept start: 0` (derived from the recorded CHECK lines of the other two apps, not recorded itself).
 */
const TAIL = "0 not imaged, 0 too large, 0 refused by the gate, 0 no key";
export const IDS_UNSET = [
  `login start: 0 replayed, 1 kept (0.0 MB), ${TAIL}`,
  `login start: 1 replayed, 1 kept (0.0 MB), ${TAIL}`,
  `login start: 1 replayed, 2 kept (0.0 MB), ${TAIL}`,
  `login start: 2 replayed, 2 kept (0.0 MB), ${TAIL}`,
  `login start: 3 replayed, 2 kept (0.0 MB), ${TAIL}`,
  `login start: 3 replayed, 3 kept (0.0 MB), ${TAIL}`,
  `login start: 1 replayed, 1 kept (0.0 MB), ${TAIL}`,
  `login start: 1 replayed, 1 kept (0.0 MB), ${TAIL}`,
];
const IDS_SET = [
  [1, 0],
  [1, 1],
  [2, 1],
  [2, 2],
  [2, 3],
  [3, 3],
  [1, 1],
  [1, 1],
].map(
  ([kept, checked]) =>
    `login start: 0 replayed, ${kept} kept (0.0 MB), ${TAIL}; replay vs run: ${checked} checked, 0 differ; no kept start: 0`,
);

/** One fake daemon (one spawn): counts its requests, and reads its arm from the env LethAL gave it. */
export class LoginReplayFake {
  private n = 0;
  private readonly nonces = new Set<string>();
  constructor(
    private readonly env: Readonly<Record<string, string | undefined>> | undefined,
    private readonly edit?: FakeEdit,
  ) {}

  static handles(req: Record<string, unknown>): boolean {
    return (
      Array.isArray(req.sourcePaths) &&
      /login-replay[\\/]+(p(443|918)|ids)$/.test(String(req.sourcePaths[0]))
    );
  }

  /** Case 3's daemon: one test row per request and the recorded start line (CHECK read by PRESENCE, as the binary does). */
  private idsAnswer(req: Record<string, unknown>): {
    tests: Record<string, unknown>[];
    stderr: string;
  } {
    if (this.env?.ALRUNNER_LOGIN_REPLAY !== "1")
      throw new Error("case 3 runs on an ON daemon only");
    const index = this.n++;
    const lines = this.env?.ALRUNNER_LOGIN_REPLAY_CHECK !== undefined ? IDS_SET : IDS_UNSET;
    // The answers below are only true for what the recorded requests SENT, so the fake checks that: the codeunit, and a
    // `login-ids.txt` that is plain or holds a nonce line no request before it held (a walk's text is the file on disk).
    const e = (
      req.entries as { id: string; test: string; resources: Record<string, string> }[] | undefined
    )?.[0];
    const kind = LOGIN_IDS_CASE_REQUESTS[index] ?? "?";
    const text =
      e?.resources["login-ids.txt"] ??
      readFileSync(
        // one test sends Windows-style paths
        join(
          String((req.sourcePaths as string[])[0]).replaceAll("\\", "/"),
          "LethALResources",
          "login-ids.txt",
        ),
        "utf8",
      );
    const nonce = /^M0001\n(#nonce:\S+)\n$/.exec(text)?.[1];
    const walk = kind.startsWith("walk-");
    const sent = [
      walk ? req.strictOrder === true && e === undefined : e?.id === `r${index + 1}-${kind}`,
      walk
        ? String(req.excludeTests) === "Codeunit50872."
        : e?.test === (kind.startsWith("H-") ? "Codeunit50872." : "Codeunit50871."),
      kind.endsWith("plain") ? text === "M0001\n" : nonce !== undefined && !this.nonces.has(nonce),
    ];
    if (sent.includes(false))
      throw new Error(`case 3 request ${index + 1} (${kind}) is not what was recorded: ${sent}`);
    if (nonce !== undefined) this.nonces.add(nonce);
    const line = lines[index];
    if (line === undefined) throw new Error(`no recorded case 3 answer for request ${index + 1}`);
    const stderr = [
      ...(index === 0
        ? ["note: test data is off: could not download the demo data of build 28.0.1.2"]
        : []),
      `  ${line}`,
      `[server] request ${index + 1} done in 1 ms`,
    ];
    const letter = kind.startsWith("H-") ? "H" : "G";
    return {
      tests: [
        {
          ...(e !== undefined ? { entry: e.id } : {}),
          name: `Codeunit${CU[letter]}.${letter}1_Body`,
          status: "pass",
        },
      ],
      stderr: `${stderr.join("\n")}\n`,
    };
  }

  /** The wire lines of this request: `tests` (stdout test lines) and `stderr` (text for the daemon's stderr). */
  answer(req: Record<string, unknown>): { tests: Record<string, unknown>[]; stderr: string } {
    if (/ids$/.test(String(Array.isArray(req.sourcePaths) ? req.sourcePaths[0] : "")))
      return this.idsAnswer(req);
    const app: LoginReplayApp = /p443$/.test(
      String(Array.isArray(req.sourcePaths) ? req.sourcePaths[0] : ""),
    )
      ? "p443"
      : "p918";
    const arm =
      this.env?.ALRUNNER_LOGIN_REPLAY !== "1"
        ? "off"
        : this.env?.ALRUNNER_LOGIN_REPLAY_CHECK !== undefined // by PRESENCE, as the binary does ("0" is CHECK mode too)
          ? "on-check"
          : "on";
    const mode = req.testIsolation === "codeunit" ? LOGIN_REPLAY_MODES[1] : LOGIN_REPLAY_MODES[0];
    const key = `${mode}-${arm}`;
    const index = this.n++;
    const rec = RECORDED[app][key]?.[index];
    if (rec === undefined)
      throw new Error(`no recorded answer for ${app} ${key} request ${index + 1}`);
    let a: FakeAnswer = {
      rows: [...rec.rows],
      lines: [...rec.lines],
      marker: true,
      dataOffNote: true,
    };
    if (this.edit !== undefined) a = this.edit(a, { app, key, index });
    const tests = a.rows.map((r) => {
      const m = ROW.exec(r);
      if (m === null) return { name: r, entry: "e?", status: "fail" };
      const [, entry = "", method = "", status = "", message] = m;
      return {
        entry,
        name: `Codeunit${CU[method.charAt(0)] ?? 0}.${method}`,
        status,
        ...(message !== undefined ? { message } : {}),
      };
    });
    const stderr = [
      ...(index === 0 && a.dataOffNote
        ? ["note: test data is off: could not download the demo data of build 28.0.1.2"]
        : []),
      ...a.lines.map((l) => `  ${l}`),
      ...(a.marker ? [`[server] request ${index + 1} done in 1 ms`] : []),
    ];
    return { tests, stderr: `${stderr.join("\n")}\n` };
  }
}
