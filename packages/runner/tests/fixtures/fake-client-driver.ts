// PR-479: a FAKE bcdev-client sidecar. It speaks the real driver's protocol (see src/client-driver.ts) and can misbehave.
// Usage: bun fake-client-driver.ts <mode> <logFile>. Every stdin line it receives is appended to <logFile>.
// It touches no server and reads no login.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const [mode = "ok", logFile = ""] = process.argv.slice(2);
const lines: string[] = [];
let wake: (() => void) | undefined;
let closed = false;
void (async () => {
  const dec = new TextDecoder();
  let rest = "";
  for await (const chunk of Bun.stdin.stream()) {
    rest += dec.decode(chunk, { stream: true });
    for (let i = rest.indexOf("\n"); i >= 0; i = rest.indexOf("\n")) {
      const l = rest.slice(0, i);
      rest = rest.slice(i + 1);
      if (logFile !== "") appendFileSync(logFile, `${l}\n`);
      lines.push(l);
      wake?.();
    }
  }
  closed = true;
  wake?.();
})();

async function read(): Promise<string> {
  while (lines.length === 0) {
    if (closed) {
      // As the real driver: a closed stdin is `stdin-closed`, then its finally closes the /cs session and says `closed`.
      const detail = { error: "stdin-closed", message: "stdin closed before the go" };
      console.log(JSON.stringify({ step: "error", ok: false, ms: 1, detail }));
      if (logFile !== "")
        appendFileSync(logFile, `${JSON.stringify({ marker: "closed-on-stdin" })}\n`);
      const state = { state: "Closed", ended: false };
      console.log(JSON.stringify({ step: "closed", ok: true, ms: 1, detail: state }));
      process.exit(7);
    }
    await new Promise<void>((r) => {
      wake = r;
    });
  }
  return lines.shift() ?? "";
}
const out = (step: string, ok: boolean, detail?: unknown) =>
  console.log(JSON.stringify({ step, ok, ms: 1, ...(detail !== undefined ? { detail } : {}) }));
const fail = (
  error: string,
  message: string,
  code: number,
  extra: Record<string, unknown> = {},
): never => {
  out("error", false, { error, message, ...extra });
  process.exit(code);
};
async function waitGo(go: string): Promise<void> {
  const l = JSON.parse(await read()) as { go?: string };
  if (l.go !== go) fail("unexpected-go", `wanted ${go}, got ${JSON.stringify(l)}`, 3);
}

const command = JSON.parse(await read()) as {
  codeunitId?: number;
  collectCoverage?: boolean;
  checkStartingSuite?: boolean;
  mode?: string;
  restore?: Settings;
}; // the command
// PR-511 amendment 4: a page that KEEPS the three coverage settings between ops, as the real suite record does. They live
// in a small state file beside the log file (the test's own temp dir). A test may write the file first to set "the user's"
// values; none there means No/0/0. Without a log file they live in memory only.
type Settings = { trackAllSessions: string; trackingType: string; ccMap: string };
const stateFile = logFile === "" ? "" : `${logFile}.settings.json`;
let memory: Settings = { trackAllSessions: "No", trackingType: "0", ccMap: "0" };
const readSettings = (): Settings =>
  stateFile !== "" && existsSync(stateFile)
    ? (JSON.parse(readFileSync(stateFile, "utf8")) as Settings)
    : memory;
const writeSettings = (s: Settings): void => {
  memory = s;
  if (stateFile !== "") writeFileSync(stateFile, JSON.stringify(s));
};
// PR-511: only an explicit collectCoverage: true gets coverage (marked in the log file so a test sees what happened).
const collect = command.collectCoverage === true;
const mark = (marker: string) => {
  if (logFile !== "") appendFileSync(logFile, `${JSON.stringify({ marker })}\n`);
};
if (mode === "bad-json") {
  console.log("this is not json");
  await Bun.sleep(100);
  process.exit(0);
}
if (mode === "die-before-opened") {
  console.error("first-chance System.IO.FileNotFoundException: System.ServiceModel");
  process.exit(9);
}
if (mode === "bad-command") fail("bad-command", "webClientBaseUrl", 5);
if (mode === "stall-open") await Bun.sleep(60_000);
if (mode === "open-session-error") fail("session-error", "open session: session state InError", 6);
const found = readSettings();
const opened = { companyParameter: { reflectedProperties: [], via: "url-query" } };
if (mode === "stall-after-settings-found") {
  // R1335: `opened` and `settings-found` in ONE write, so the found values are queued before `opened()` returns and
  // the 12-step readback budget starts. The session takes a queued line before it looks at its deadline, so the
  // values are held however slowly this process runs; only the stall below meets the budget. As two writes, a loaded
  // host could deliver `settings-found` after the 0.6 s budget had expired, and the restore answered "none".
  console.log(
    [
      JSON.stringify({ step: "opened", ok: true, ms: 1, detail: opened }),
      JSON.stringify({
        step: "settings-found",
        ok: true,
        ms: 1,
        detail: { coverageSettingsFound: found },
      }),
    ].join("\n"),
  );
  // The driver then hangs before its readback: the TypeScript side kills it, and must still hold the values.
  await Bun.sleep(60_000);
}
out("opened", true, opened);
// Round 3b: the found values in their own line, before any set (as the real driver does).
out("settings-found", true, { coverageSettingsFound: found });
// Restore mode (amendment 4 item 2): set the three values back, read them back, close. No op, no bind.
if (command.mode === "restore") {
  if (mode === "restore-fails")
    fail("coverage-setting-mismatch", "CCMap reads 2, wanted 1", 3, {
      coverageSettingsFound: found,
    });
  if (command.restore === undefined) fail("bad-command", "restore", 5);
  writeSettings(command.restore as Settings);
  mark(`restored:${JSON.stringify(command.restore)}`);
  out("readback", true, { restored: true, coverageSettingsFound: found });
  out("closed", true, { state: "Closed", ended: false });
  process.exit(0);
}
// Addendum item 7: the run's first op reads the suite's first viewport before the range is set.
if (command.checkStartingSuite === true) mark("starting-suite-checked");
if (command.checkStartingSuite === true && mode === "default-disabled")
  fail(
    "client-default-suite-has-disabled-tests",
    "suite 'DEFAULT' has test(s) switched off (Run = false): Old Test",
    3,
    { coverageSettingsFound: found },
  );
// PR-479 review S2: the real driver sends `error`, then closes its session and sends `closed`. A slow close is
// marked in the log file when it is sent, so a test can tell whether the client waited for it.
if (mode === "error-slow-close") {
  out("error", false, { error: "company-mismatch", message: "CurrentCompanyName reads OTHER" });
  await Bun.sleep(1000);
  if (logFile !== "") appendFileSync(logFile, `${JSON.stringify({ marker: "closed-sent" })}\n`);
  out("closed", true, { state: "Closed", ended: false });
  process.exit(3);
}
// The read-back refusals come BEFORE ready and before go:bind: no op exists yet, so nothing wedges.
if (mode === "wrong-company")
  fail("company-mismatch", "CurrentCompanyName reads OTHER, wanted CRONUS", 3);
if (mode === "run-false") fail("run-flag-false", "Run is not set on: M2", 3);
if (mode === "missing-row")
  fail("methods-mismatch", "page lines [M1] differ from declared [M1, M2]", 3);
if (mode === "missing-control")
  fail("control-missing", "control 'CurrentCompanyName' not on 'Test Tool'", 3);
// Every op sets its three values and reads them back (amendment 4 item 1): No/3/2 collecting, No/0/0 otherwise.
const want: Settings = collect
  ? { trackAllSessions: "No", trackingType: "3", ccMap: "2" }
  : { trackAllSessions: "No", trackingType: "0", ccMap: "0" };
writeSettings(want);
mark(`settings-set:${want.trackAllSessions}/${want.trackingType}/${want.ccMap}`);
if (mode === "settings-readback-mismatch")
  fail("coverage-setting-mismatch", "CCTrackingType reads 2, wanted the value just set", 3, {
    coverageSettingsFound: found,
  });
out("readback", true, {
  methods: ["M1", "M2"],
  complete: mode !== "long-codeunit",
  coverageSettingsFound: found,
});
if (collect) mark("coverage-settings-set"); // the real driver sets and reads back the CC settings here, before ready
if (collect && mode === "coverage-setting-refused")
  fail("coverage-setting-mismatch", "CCTrackingType reads 2, wanted 3", 3);
out("ready", true);
await waitGo("bind");
if (mode === "bind-refused") fail("bind-refused", "Bound=No, Reason=not registered", 3);
out("bound", true, { bound: "Yes", reason: "" });
if (mode === "stall-before-ran") await Bun.sleep(60_000);
if (mode === "driver-deadline") fail("deadline", "no 'All tests executed.' within 1s", 4);
// The page's TestResultJson, measured on bcwin (PR-478 client-op-result.md): ONE text per codeunit, its methods in
// `testResults`, `result` 2 for a success and 1 for a failure.
const t = { startTime: "2026-11-27T16:45:01.000Z", finishTime: "2026-11-27T16:45:01.100Z" };
const M1 = { method: "M1", ...t, result: 2 };
const M2 = { method: "M2", ...t, result: 2 };
const M2_FAIL = { method: "M2", ...t, result: 1, message: "Assert.AreEqual failed" };
const M2_FAIL_ERR = { method: "M2", ...t, result: 1, errorMessage: "Assert.IsTrue failed" };
const ON_RUN = { method: "OnRun", ...t, result: 2 };
const codeunitText = (methods: unknown[], codeUnit = command.codeunitId ?? 0) =>
  JSON.stringify({
    name: "Fake Tests",
    codeUnit,
    codeunitName: "Fake Tests",
    applicationID: "{00000000-0000-0000-0000-000000000000}",
    applicationName: "Fake Tests App",
    ...t,
    result: methods.some((m) => (m as { result: number }).result === 1) ? 1 : 2,
    testResults: methods,
  });
const results: Record<string, string[]> = {
  "fail-m2": [codeunitText([M1, M2_FAIL])],
  "fail-m2-error-message": [codeunitText([M1, M2_FAIL_ERR])],
  "empty-results": [],
  onrun: [codeunitText([ON_RUN, M1, M2])],
  "other-codeunit": [codeunitText([M1, M2], 99999)],
  // Amendment 6: the first viewport read-back passed, but a declared M2 sat beyond it with Run = false and never ran.
  "hidden-run-false": [codeunitText([M1])],
};
// PR-511: the measured chunk sequence (amendment 2 item 2): one chunk per test named `<codeunit id>,<method>`, rows
// `<type>,<object id>,<line>,<?>,<hits>` joined by \r\n, then an empty `Done.` chunk. Codeunit 50200 is the TARGET of the
// tests' line map (A on lines 3-6, B on lines 8-11); the codeunit in the command is the test codeunit.
const cu = command.codeunitId ?? 0;
const chunkM1 = {
  info: `${cu},M1`,
  text: `Codeunit,${cu},10,0,1\r\nCodeunit,50200,5,0,3\r\nCodeunit,50200,4,0,0`,
};
const chunkM2 = { info: `${cu},M2`, text: `Codeunit,${cu},20,0,1\r\nCodeunit,50200,10,0,2` };
const DONE = { info: "Done.", text: "" };
const coverageDetail: Record<string, unknown> = {
  "coverage-error": {
    coverage: [chunkM1],
    coverageError: {
      name: "coverage-over-cap",
      message: "no 'Done.' within 3 GetCodeCoverage call(s)",
    },
  },
  "coverage-none": {},
  // M2 ran (the page says so) but its chunk is missing: the sequence is otherwise well formed.
  "coverage-one-chunk": { coverage: [chunkM1, DONE] },
  // Round 3b: a Page row inside the id ranges (M1 reached page 50150), one outside them (dropped).
  "coverage-page": {
    coverage: [
      { ...chunkM1, text: `${chunkM1.text}\r\nPage,50150,1,0,2\r\nPage,60000,1,0,2` },
      chunkM2,
      DONE,
    ],
  },
  "coverage-malformed": {
    coverage: [{ ...chunkM1, text: "Codeunit,50200,5,0,1,7" }, chunkM2, DONE],
  },
};
function coverageOf(): Record<string, unknown> {
  if (!collect) return {};
  mark("coverage-downloaded");
  return (
    (coverageDetail[mode] as Record<string, unknown> | undefined) ?? {
      coverage: [chunkM1, chunkM2, DONE],
    }
  );
}
out("ran", true, { results: results[mode] ?? [codeunitText([M1, M2])], ...coverageOf() });
await waitGo("end");
out("ended", true, { ended: "Yes", reason: "" });
if (mode === "chatty-after-end") {
  out("closed", true, { state: "Closed", ended: true });
  await Bun.sleep(5000);
  process.exit(0);
}
await waitGo("close");
if (mode === "close-dies") process.exit(1); // S3: End and the final Deactivate are done; the close never answers
out("closed", true, { state: "Closed", ended: true });
process.exit(0);
