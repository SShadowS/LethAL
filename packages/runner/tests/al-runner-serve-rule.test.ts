// R612's daemon keep rule (`serveDaemonReusable`), the rule alone. Moved unchanged from
// `al-runner-backend.test.ts` by R654 S1 (plan docs/superpowers/plans/2026-10-22-r654-retire-dotnet-alrunner.md),
// with the rule, which v3 uses, now in `al-runner-server.ts`.
import { describe, expect, test } from "bun:test";
import {
  AlRunnerServeDuplicateRowError,
  V3_SERVE_SAFE_REFUSALS,
  keepNearMiss,
  knownNearMissVariant,
  serveDaemonReusable,
} from "../src/al-runner-server";

// PR-244: a reworded kept refusal shows as a near-miss; a kept text, an unrelated one and the two
// pre-committed variants do not warn.
describe("PR-244: keepNearMiss", () => {
  // PERF-10's reworded Company text: a near-miss when PR-244 was built, KEPT since bugs' widening (master c3355859).
  const PERF10 =
    "NotRun: out-of-scope: FindSet on the Company table: the database may hold companies this runtime does not know; name them with --companies NAME[,NAME...] (serve: the `companies` field); `all` needs test data (ADR-046 decision 4a)";
  // A synthetic rewording: a clause inserted MID-sentence into `page-no-record-onopenpage`'s text, which no suffix
  // widening of that entry would accept, so it stays unkept.
  const REWORDED =
    "NotRun: out-of-scope: a page opened without a record whose OnOpenPage, as the runner now explains, left Rec where its view has no row";
  // PR-411 keeps DO's exact RunRequestPage line, so the near-miss here is an unmeasured variant of it (a tail added).
  const REPORT =
    "NotRun: out-of-scope: a parameters string without the XML declaration in this form, given to Report.RunRequestPage (which character BC's filter error names is not pinned) in another form";
  const CASCADE_TAIL =
    "NotRun: out-of-scope: a test before this one in the codeunit did not pass (SomeInventedTest: failed (Assert.IsTrue failed. invented message) and left a manual event subscription bound that it would have unbound later: the bindings this test starts with are not BC's; this failure is not trusted: An error was expected inside an ASSERTERROR statement.";

  // PR-244 amendment 2 (bugs' keep audit): 12 PR56 entries that never match on `current`, because al-runner appends
  // " (not pinned)"; real lines from the PR-213/PR-175 repros (al-runner's own messages).
  const NOT_PINNED: readonly (readonly [string, string])[] = [
    [
      "asdecimal-text-control",
      "NotRun: out-of-scope: AsDecimal of a Text control whose text has digits but is no number (not pinned)",
    ],
    [
      "dotnet-copilot-platform-authorization",
      "NotRun: out-of-scope: DotNet ALCopilotFunctions.IsPlatformAuthorizationConfigured for a Microsoft caller or other arguments (not pinned)",
    ],
    [
      "geturl-object-type-or-arguments",
      "NotRun: out-of-scope: GetUrl(ClientType::ODataV4; the call had 5 arguments): this object type or argument list (not pinned)",
    ],
    [
      "geturl-company-characters",
      "NotRun: out-of-scope: GetUrl(ClientType::SOAP; the call had 2 arguments): a company of other characters than letters, digits and space (not pinned)",
    ],
    [
      "gotokey-statement-no-row",
      "NotRun: out-of-scope: GoToKey, GoToRecord or the move back of a Find...Field call, as a statement for a key no row has, on a page that is neither a list nor a part (not pinned)",
    ],
    [
      "yaml-blank-line-nested",
      "NotRun: out-of-scope: ReadFromYaml of a carriage return or a blank line in a nested, list or flow form (not pinned)",
    ],
    [
      "yaml-flow-quoted-key",
      "NotRun: out-of-scope: ReadFromYaml of a flow mapping entry with this quoted key (not pinned)",
    ],
    [
      "yaml-list-indent",
      "NotRun: out-of-scope: ReadFromYaml of a mapping item in a list at another indent than 4 (not pinned)",
    ],
    [
      "yaml-null-or-number",
      "NotRun: out-of-scope: ReadFromYaml of a null form or a number other than `null` and a whole number (not pinned)",
    ],
    [
      "xmlport-import-header",
      "NotRun: out-of-scope: XmlPort import: the row of table element Header stored before its child rows is gone after them (not pinned)",
    ],
    [
      "page-no-record-onopenpage",
      "NotRun: out-of-scope: a page opened without a record whose OnOpenPage left Rec where its view has no row (not pinned)",
    ],
    [
      "part-visible-other-shape",
      "NotRun: out-of-scope: an action that makes a part visible, other than the pinned shape (a Document page opened with OpenEdit, on a stored row without an unsaved edit, whose action body only sets the variable, shows a linked part without a repeater that was hidden since the page opened): the host page or its source table has other code, an extension, a subscriber or other properties than the measured one (not pinned)",
    ],
  ];
  test("amendment 2: each never-matching ' (not pinned)' line names its own keep entry with every word found", () => {
    expect(NOT_PINNED.length).toBe(12);
    for (const [entry, text] of NOT_PINNED) {
      const nm = keepNearMiss(text);
      expect([entry, nm?.entry, nm?.found === nm?.size]).toEqual([entry, entry, true]);
    }
  });

  test("a text reworded mid-sentence names its entry (page-no-record-onopenpage) with every word found", () => {
    const nm = keepNearMiss(REWORDED);
    expect(nm?.entry).toBe("page-no-record-onopenpage");
    expect(nm?.found).toBe(nm?.size);
    expect(knownNearMissVariant("page-no-record-onopenpage", REWORDED)).toBeUndefined();
  });
  test("a kept text is never a near-miss: the original Company text, and PERF-10's rewording now that it is kept", () => {
    expect(
      keepNearMiss(
        "NotRun: out-of-scope: FindSet on the Company table: the database may hold companies this runtime does not know (ADR-046 decision 4a)",
      ),
    ).toBeUndefined();
    expect(keepNearMiss(PERF10)).toBeUndefined();
  });
  // R1539. Red: count the words of all of an entry's forms together again, as before (every one of these is then silent).
  test("each form of an entry with several forms is judged by itself: a new ending of a kept cascade is a near-miss", () => {
    const text = (kind: string, end: string) =>
      `NotRun: out-of-scope: an earlier test of this codeunit, T2_Second, changed ${kind} that existed before it: what the rollback of TestIsolation = Function leaves of it is not measured${end}`;
    for (const t of [
      text("number sequence 'S'", "; no cell has a Report.Run() that nobody measured"),
      text("number sequence 'S'", "; no cell has an IsolatedStorage change (Delete)"),
      text("isolated storage key 'K'", "; no cell has a report run"),
      text("number sequence 'S'", ""),
    ])
      expect([t, keepNearMiss(t)?.entry]).toEqual([t, "cascade-existing-state"]);
    // Every word of the form, and none of the entry's lookarounds. Red: count a lookaround's words too.
    expect(
      keepNearMiss(text("number sequence 'S'", "; no cell has an IsolatedStorage change (Delete)")),
    ).toEqual({ entry: "cascade-existing-state", found: 18, size: 18 });
    // al-runner's second sentence holds too few of the kept words. Red: drop the `cascade` condition.
    expect(
      keepNearMiss(
        "NotRun: out-of-scope: an earlier test of this codeunit changed number sequence 'S', and then T2_Second ran: what the later tests read of it is not measured; no cell of the assumption that served it has a test that did not pass between the draws and a read",
      )?.entry,
    ).toBe("cascade-existing-state");
    // Another refusal that only quotes such a change. Red: let the `cascade` condition look anywhere in the text.
    expect(
      keepNearMiss(
        "NotRun: out-of-scope: an earlier test of this codeunit (T changed number sequence x) was stopped at the time limit, and --skip-after-timeout does not run the rest of the codeunit",
      ),
    ).toBeUndefined();
  });
  // R1539. Red: ask 7 words of the nearest form.
  test("an entry of 7 words whose nearest form has 6 still gives a near-miss", () => {
    expect(
      [
        "KeyRef.FieldCount on a KeyRef that was never assigned (not pinned)",
        "ordering of the character U+516C (no known collation weight)",
      ].map((t) => keepNearMiss(`NotRun: out-of-scope: ${t}`)?.entry),
    ).toEqual(["keyref-method-never-assigned", "collation-no-weight-measured"]);
  });
  test("an unrelated unkept refusal is not a near-miss", () => {
    expect(
      keepNearMiss(
        "NotRun: out-of-scope: use of an XmlPort whose schema the runtime does not model",
      ),
    ).toBeUndefined();
  });
  test("the Report.RunRequestPage variant is a near-miss of its entry and a known variant", () => {
    const nm = keepNearMiss(REPORT);
    // PR-411: the nearest entry is now the row that keeps DO's exact RunRequestPage line
    expect(nm?.entry).toBe("run-request-page-parameters-no-xml-declaration");
    expect(knownNearMissVariant(nm?.entry ?? "", REPORT)).toBeDefined();
  });
  test("the ASSERTERROR cascade tail is a near-miss of cascade-manual-binding and a known variant", () => {
    const nm = keepNearMiss(CASCADE_TAIL);
    expect(nm?.entry).toBe("cascade-manual-binding");
    expect(knownNearMissVariant(nm?.entry ?? "", CASCADE_TAIL)).toBeDefined();
  });
});

// The measured texts (`/coord/handoff/R-612/measure.md`, probe `main.stdout`), verbatim.
const HTTP =
  "NotRun: out-of-scope: an outbound HTTP request with no [HttpClientHandler] bound to the test: the runtime never opens a connection (ADR-027)";
const COMMIT =
  "NotRun: out-of-scope: Commit inside a test under TestIsolation = Function: what the runner keeps is not pinned";
const CASCADE =
  "NotRun: out-of-scope: an earlier test of this codeunit was refused while it ran (HttpGet: did not run (an outbound HTTP request with no [HttpClientHandler] bound to the test: the runtime never opens a ): it can change session state the analysis does not follow, so the state it would have left is not BC's; this failure is not trusted: after a refusal";
const ONRUN =
  "NotRun: out-of-scope: OnRun failed (runner behaviour not pinned): Arithmetic operation resulted in an overflow.";
const NO_CALLEE =
  "NotRun: out-of-scope: R612 Broken.DoesNotCompile: call `NoSuchProcedure(1)` has no callee the checker resolved";
const PANIC_TEST =
  "NotRun: out-of-scope: runtime panic (bug): requested by ALRUNNER_DEBUG_PANIC_IN";
const PANIC_CASCADE =
  "NotRun: out-of-scope: an earlier test of this codeunit panicked (a runtime bug), so the rest of it was not run";
const DUP_KEY =
  "NotRun: out-of-scope: the test ends while the error of a duplicate-key Insert into table Data Key Probe is deferred: whether the test runner raises it at the end of the test is not pinned";

describe("serveDaemonReusable, the rule alone", () => {
  // Each row its own name: under v3 a repeated name throws (M-3).
  let rowSeq = 0;
  const r = (status: string, o: { message?: string; notRun?: boolean } = {}) => ({
    name: `C.X${++rowSeq}`,
    status,
    ...o,
  });
  test("v2 is today's condition: every row pass or fail, notRun ignored", () => {
    expect(serveDaemonReusable([r("pass"), r("fail")], "v2")).toBe(true);
    expect(serveDaemonReusable([r("pass", { notRun: true })], "v2")).toBe(true);
    expect(serveDaemonReusable([r("error", { notRun: true, message: COMMIT })], "v2")).toBe(false);
    expect(serveDaemonReusable([], "v2")).toBe(true);
  });
  test("R705: a no-callee row closes the v3 daemon", () => {
    expect(
      serveDaemonReusable(
        [
          { name: "C.NC1", status: "pass" },
          { name: "C.NC2", status: "error", notRun: true, message: NO_CALLEE },
        ],
        "v3",
      ),
    ).toBe(false);
  });
  test("v3 keeps on each of the four entries, and on pass/fail without notRun", () => {
    for (const m of [HTTP, COMMIT, CASCADE, ONRUN]) {
      expect([
        m,
        serveDaemonReusable([r("pass"), r("error", { notRun: true, message: m })], "v3"),
      ]).toEqual([m, true]);
    }
    expect(serveDaemonReusable([r("pass"), r("fail", { notRun: false })], "v3")).toBe(true);
  });
  // R635: the edge build's Commit wording, measured clean (`/coord/handoff/R-635/edge-reasons.md`).
  const EDGE_COMMIT =
    "NotRun: out-of-scope: Commit inside a test under TestIsolation = Function is not supported yet: no corpus test pins whether BC keeps the committed rows for the next test (corpus issue 645). Run this codeunit with TestIsolation = Codeunit (al-runner: --isolation codeunit, the default)";
  test("R635: v3 keeps on the edge build's Commit wording", () => {
    expect(serveDaemonReusable([r("error", { notRun: true, message: EDGE_COMMIT })], "v3")).toBe(
      true,
    );
  });
  test("R635: the edge Commit wording is anchored at both ends (a tail or a prefix closes)", () => {
    for (const m of [`${EDGE_COMMIT} after a timeout`, `x${EDGE_COMMIT}`]) {
      expect([m, serveDaemonReusable([r("error", { notRun: true, message: m })], "v3")]).toEqual([
        m,
        false,
      ]);
    }
  });
  // R808: today's http wording (alpha.7, alpha.12), exact (`/coord/handoff/R-808/probe.md`).
  const HTTP_TODAY =
    "NotRun: out-of-scope: an outbound HTTP request that a test handler does not answer: the runtime never opens a connection (ADR-027). To run the test, bind an [HttpClientHandler] that answers the request, or set TestHttpRequestPolicy = BlockOutboundRequests on the test codeunit to get BC's error for it";
  const keeps = (m: string, notRun = true): boolean =>
    serveDaemonReusable([r("error", { notRun, message: m })], "v3");
  test("R808 (a): v3 keeps on today's exact http text", () => {
    expect(keeps(HTTP_TODAY)).toBe(true);
  });
  test("R808 (c): alpha.2's http wording still keeps", () => {
    expect(keeps(HTTP)).toBe(true);
  });
  test("R808 (b): v3 closes on today's text plus a tail, a prefix of it, a reworded sentence, notRun false, or an unknown text", () => {
    const cases: [string, string, boolean][] = [
      ["tail", `${HTTP_TODAY} after a timeout`, true],
      ["tail with a newline", `${HTTP_TODAY}\nx`, true],
      ["prefix of it", HTTP_TODAY.slice(0, HTTP_TODAY.indexOf(" To run the test")), true],
      ["reworded", HTTP_TODAY.replace("does not answer", "answers"), true],
      ["notRun false", HTTP_TODAY, false],
      ["unknown", "NotRun: out-of-scope: an outbound HTTP request that nobody knows", true],
    ];
    for (const [what, m, notRun] of cases) expect([what, keeps(m, notRun)]).toEqual([what, false]);
  });
  test("v3 closes on a timeout row and both panic wordings", () => {
    for (const m of ["Test exceeded 3s timeout.", PANIC_TEST, PANIC_CASCADE]) {
      expect([m, serveDaemonReusable([r("error", { notRun: true, message: m })], "v3")]).toEqual([
        m,
        false,
      ]);
    }
  });
  for (const [c, m] of [
    [
      "c",
      "NotRun: out-of-scope: OnRun failed (runner behaviour not pinned): runtime panic (bug): boom",
    ],
    [
      "d",
      "NotRun: out-of-scope: OnRun failed (runner behaviour not pinned): the OnRun panicked (a runtime bug) at x",
    ],
    [
      "e",
      "NotRun: out-of-scope: an earlier test of this codeunit was refused while it ran (Y: runtime panic (bug): z)",
    ],
  ] as const) {
    test(`T3 (${c}): no entry with a tail keeps a panic`, () => {
      expect(serveDaemonReusable([r("error", { notRun: true, message: m })], "v3")).toBe(false);
    });
  }
  // Build review r1 I-1: a tail must not keep a timeout, a wall-time stop or ANY panic (an
  // #5698 fix would put the OnRun timeout inside the onrun-failed tail). One test per word,
  // and a case variant each, so each word's red check names its own test.
  const ONRUN_TAIL = "NotRun: out-of-scope: OnRun failed (runner behaviour not pinned): ";
  const CASCADE_TAIL =
    "NotRun: out-of-scope: an earlier test of this codeunit was refused while it ran (";
  for (const [c, m] of [
    ["f timeout", `${ONRUN_TAIL}Test exceeded 3s timeout.`],
    ["f timeout case", `${ONRUN_TAIL}TIMEOUT after 3s`],
    ["f timed out", `${ONRUN_TAIL}the trigger timed out`],
    ["f timed out case", `${CASCADE_TAIL}X: Timed Out)`],
    ["f exceeded", `${ONRUN_TAIL}CPU limit Exceeded`],
    ["f wall", `${ONRUN_TAIL}stopped at 10 times N of WALL time`],
    ["f wall cascade", `${CASCADE_TAIL}X: stopped on wall time)`],
    ["f deadline", `${ONRUN_TAIL}Deadline reached`],
    // Bugs' finding: a TIMEOUT-caused cascade row, alone in the answer (no timeout row beside it).
    [
      "g time limit cascade",
      `${CASCADE_TAIL}X: did not run (the test used more than the Time Limit): this failure is not trusted`,
    ],
    ["f panicked at", `${ONRUN_TAIL}thread 'worker' panicked at src/run.rs:10:5`],
    ["f panic case", `${CASCADE_TAIL}X: PANIC in the runtime)`],
  ] as const) {
    test(`T3 (${c}): a tail never keeps a timeout, a wall-time stop or a panic`, () => {
      expect(serveDaemonReusable([r("error", { notRun: true, message: m })], "v3")).toBe(false);
    });
  }
  test("M-3: the rule itself throws on a duplicate name under v3, never under v2", () => {
    const dup = [
      { ...r("pass"), name: "C.D" },
      { ...r("fail"), name: "C.D" },
    ];
    expect(() => serveDaemonReusable(dup, "v3")).toThrow(AlRunnerServeDuplicateRowError);
    expect(serveDaemonReusable(dup, "v2")).toBe(true);
    expect(serveDaemonReusable([r("pass"), r("pass")], "v3")).toBe(true);
  });
  test("v3 closes on every unknown kind", () => {
    const unknown = [
      r("error", { notRun: true, message: DUP_KEY }),
      r("error", { notRun: true, message: `${HTTP} and more` }),
      r("error", { notRun: true, message: `${COMMIT}.` }),
      r("error", { notRun: true }),
      r("error", { message: COMMIT }),
      r("error", { notRun: false, message: COMMIT }),
      r("fail", { notRun: true, message: COMMIT }),
      r("pass", { notRun: true }),
      r("skipped", { notRun: true, message: COMMIT }),
    ];
    for (const row of unknown) {
      expect([row, serveDaemonReusable([r("pass"), row], "v3")]).toEqual([row, false]);
    }
  });
  // R672 (plan 2026-10-23-r672-v3-refusal-prefix.md §1c): a refusal written as a plain pass/fail
  // (no notRun) says the runtime's state is not trusted, so v3 closes the daemon on it.
  const REFUSAL = "NotRun: out-of-scope: x";
  // R675: and on a plain pass/fail that holds the marker after ANY text (an Assert quoting it too).
  test("R672/R675: v3 closes on a plain fail or pass that holds the refusal marker anywhere", () => {
    for (const row of [
      r("fail", { notRun: false, message: REFUSAL }),
      r("fail", { notRun: false, message: `Error: ${REFUSAL}` }),
      r("pass", { message: `X.Y: ${REFUSAL}` }),
      r("fail", { message: `Runtime error: ${REFUSAL}` }),
      r("pass", { message: `Runtime error: ${REFUSAL}` }),
      r("fail", { message: `a::b: ${REFUSAL}` }),
      r("fail", { message: `A: B: ${REFUSAL}` }),
      r("fail", { message: `Assert.AreEqual failed. Expected: ${REFUSAL}` }),
    ]) {
      expect([row, serveDaemonReusable([row], "v3")]).toEqual([row, false]);
    }
  });
  test("R672/R675: v3 still keeps on a plain fail, a pass and every R612 keep-list refusal; v2 is unchanged", () => {
    for (const row of [
      r("fail", { message: "boom" }),
      r("fail", { message: "out-of-scope: x" }),
      r("pass"),
      ...[HTTP, COMMIT, CASCADE, ONRUN].map((message) => r("error", { notRun: true, message })),
    ]) {
      expect([row, serveDaemonReusable([row], "v3")]).toEqual([row, true]);
    }
    expect(serveDaemonReusable([r("fail", { notRun: false, message: REFUSAL })], "v2")).toBe(true);
  });

  // R945: the seven families R-937's probe measured clean (`/coord/handoff/R-937/probe/README.md`,
  // invented AL, edge-42af5d384), each keeping on the probe's exact texts and on texts of the same
  // shape from Cryptography Management's run, and closing on everything around them.
  const P = "NotRun: out-of-scope: ";
  const R945: Record<string, { keeps: string[]; closes: string[] }> = {
    "dotnet-exception": {
      keeps: [
        `${P}DotNet System.Convert.FromBase64String raised the .NET exception System.FormatException: The input is not a valid Base-64 string as it contains a non-base 64 character, more than two padding characters, or an illegal character among the padding characters.; the text AL would see is not pinned (ADR-014 section 7)`,
        `${P}DotNet new System.IO.MemoryStream raised the .NET exception System.ArgumentOutOfRangeException: capacity ('-1') must be a non-negative value. (Parameter 'capacity')`,
        `${P}DotNet new System.Guid raised the .NET exception System.FormatException: Unrecognized Guid format.; the text AL would see is not pinned (ADR-014 section 7)`,
        // Probe round 3 (one refuser per type), the texts verbatim.
        `${P}DotNet System.Convert.ToBase64String raised the .NET exception System.ArgumentNullException: Value cannot be null. (Parameter 'inArray'); the text AL would see is not pinned (ADR-014 section 7)`,
        `${P}DotNet System.Security.Cryptography.RSACryptoServiceProvider.FromXmlString raised the .NET exception System.Security.Cryptography.CryptographicException: The provided XML could not be read. <- System.Xml.XmlException: Unexpected end of file while parsing Name has occurred. Line 1, position 19.; the text AL would see is not pinned (ADR-014 section 7)`,
        `${P}DotNet System.Security.Cryptography.RSACryptoServiceProvider.Decrypt raised the .NET exception Interop+Crypto+OpenSslCryptographicException: error:02000072:rsa routines::padding check failed; the text AL would see is not pinned (ADR-014 section 7)`,
        `${P}DotNet System.Convert.ToInt32 raised the .NET exception System.ArgumentException: Invalid Base.; the text AL would see is not pinned (ADR-014 section 7)`,
        `${P}DotNet System.Xml.XmlDocument.AppendChild raised the .NET exception System.NullReferenceException: Object reference not set to an instance of an object.; the text AL would see is not pinned (ADR-014 section 7)`,
        `${P}DotNet System.Xml.XmlDocument.SelectNodes raised the .NET exception System.Xml.XPath.XPathException: Expression must evaluate to a node-set.; the text AL would see is not pinned (ADR-014 section 7)`,
      ],
      closes: [
        // Build review: a type the probe did not measure closes, whatever its message says.
        `${P}DotNet System.Threading.SemaphoreSlim.Wait raised the .NET exception System.TimeoutException: Time out has expired.`,
        `${P}DotNet System.IO.MemoryStream.Write raised the .NET exception System.ObjectDisposedException: Cannot access a closed Stream.`,
        `${P}DotNet System.X.Y raised the .NET exception System.OutOfMemoryException: x`,
        `${P}DotNet System.X.Y raised the .NET exception System.FormatExceptionX: x`,
        `${P}DotNet System.X.Y raised the .NET exception System.FormatException; x`,
        `${P}DotNet System X.Y raised the .NET exception System.FormatException: x`,
        `${P}DotNet System.Convert.FromBase64String raised the .NET exception System.TimeoutException: The operation has timed out.`,
        `${P}DotNet System.X.Y raised the .NET exception System.Exception: Test exceeded 3s timeout.`,
        `${P}DotNet System.X.Y raised the .NET exception System.Exception: boom\nNotRun: out-of-scope: anything`,
        `${P}DotNet System.X.Y raised the .NET exception`,
        `x${P}DotNet System.X.Y raised the .NET exception System.Exception: boom`,
      ],
    },
    "dotnet-no-object": {
      keeps: [
        `${P}DotNet System.Text.StringBuilder.Append: 'System.Text.StringBuilder.Append' is an instance member and the variable holds no object`,
      ],
      closes: [
        `${P}DotNet System.Text.StringBuilder.Append: 'System.Text.StringBuilder.Append' is an instance member and the variable holds no object after a timeout`,
        // An array type's member: never measured.
        `${P}DotNet System.Security.Cryptography.KeySizes[].GetValue: 'System.Security.Cryptography.KeySizes[].GetValue' is an instance member and the variable holds no object`,
      ],
    },
    "dotnet-assembly": {
      keeps: [
        `${P}DotNet new R937Missing.Lib.Thing: assembly 'R937Missing.Lib' could not be loaded: FileNotFoundException: Could not load file or assembly 'R937Missing.Lib, Culture=neutral, PublicKeyToken=null'. The system cannot find the file specified. Searched the .NET runtime's own assemblies, then: /work/tools/al-runtime-rs/cache/artifacts/28.4.53241.53758/service. To use it, pass a folder that holds R937Missing.Lib.dll with --dotnet-assembly-dir.`,
      ],
      closes: [
        `${P}DotNet new R.Thing: assembly 'R' could not be loaded: FileNotFoundException: the load timed out`,
        `${P}DotNet new R.Thing: assembly 'R' could not be loaded: BadImageFormatException: x`,
        // Build review: a dependency that failed after the assembly itself loaded: never measured.
        `${P}DotNet new R.Thing: assembly 'R' could not be loaded: FileNotFoundException: Could not load file or assembly 'R' or one of its dependencies. The system cannot find the file specified. x`,
        `${P}DotNet new R Thing: assembly 'R' could not be loaded: FileNotFoundException: Could not load file or assembly 'R'. The system cannot find the file specified. x`,
      ],
    },
    "dotnet-member": {
      keeps: [
        `${P}DotNet System.Text.StringBuilder.NoSuchMethod: member 'NoSuchMethod' not found on 'System.Text.StringBuilder'`,
        `${P}DotNet System.Text.StringBuilder.NoSuchProp: property, field or method 'NoSuchProp' not found on 'System.Text.StringBuilder'`,
        `${P}DotNet System.Text.StringBuilder.NoSuchProp: settable property or field 'NoSuchProp' not found on 'System.Text.StringBuilder'`,
      ],
      closes: [
        `${P}DotNet System.Text.StringBuilder.NoSuchMethod: member 'NoSuchMethod' not found on 'System.Text.StringBuilder' (panic)`,
        `${P}DotNet System.Text.StringBuilder.X: event 'X' not found on 'System.Text.StringBuilder'`,
        `${P}DotNet System.Text.String Builder.X: member 'X' not found on 'System.Text.StringBuilder'`,
      ],
    },
    "dotnet-overload": {
      keeps: [
        `${P}DotNet System.Text.StringBuilder.Append: System.Text.StringBuilder.Append has no overload taking 7 argument(s) of the given types (String, String, String, String, String, String, String)`,
        `${P}DotNet new System.Security.Cryptography.X509Certificates.CertificateRequest: new System.Security.Cryptography.X509Certificates.CertificateRequest has no overload taking 4 argument(s) of the given types (String, RSACryptoServiceProvider, null, RSASignaturePadding)`,
      ],
      closes: [
        `${P}DotNet System.Text.StringBuilder.Append: System.Text.StringBuilder.Append has no overload taking 7 argument(s) of the given types (String) and then a timeout`,
        `${P}DotNet System.Text.String Builder.Append: System.Text.StringBuilder.Append has no overload taking 1 argument(s) of the given types (String)`,
      ],
    },
    "stream-never-created": {
      keeps: [
        `${P}use of an InStream that was never created`,
        `${P}use of an OutStream that was never created`,
      ],
      closes: [
        // Never produced by the probe (F1): still closes.
        `${P}InStream method on an unassigned Variant`,
        `${P}OutStream method on an unassigned Variant`,
        // PR-191 keeps `use of an unassigned XmlElement` (family y2-xml); an XmlDocument was never measured.
        `${P}use of an unassigned XmlDocument`,
        `${P}use of an InStream that was never created x`,
      ],
    },
    "dotnet-policy-timezone": {
      keeps: [
        `${P}DotNet System.TimeZoneInfo.Local: refused by policy: member 'System.TimeZoneInfo.Local' (time zone that bypasses the host)`,
      ],
      closes: [
        // Another policy refusal: never measured.
        `${P}DotNet System.Environment.SetEnvironmentVariable: refused by policy: member 'System.Environment.SetEnvironmentVariable' (a member the runtime does not implement for a registry type (never forwarded to .NET, ADR-014 section 1))`,
        // Build review: another member under the same rule: only TimeZoneInfo.Local was measured.
        `${P}DotNet System.DateTime.Now: refused by policy: member 'System.DateTime.Now' (time zone that bypasses the host)`,
      ],
    },
  };
  // R981 (coord R-967): the no-provider family, measured clean on two platform tables.
  R945["platform-no-provider"] = {
    keeps: [
      `${P}store error platform table 'Api Web Service' (2000000193) has no provider`,
      `${P}store error platform table 'Tenant Media Set' (2000000183) has no provider`,
      // an Insert's wording (no "store error"), measured clean too
      `${P}platform table 'Api Web Service' (2000000193) has no provider`,
    ],
    closes: [
      // a tail after the measured wording, and a write that is not the measured read
      `${P}store error platform table 'Api Web Service' (2000000193) has no provider for writes`,
      `${P}store error platform table 'Api Web Service' has no provider`,
      `${P}Insert on virtual table 'Tenant Media': its rows are computed, not stored`,
    ],
  };
  // R968 (coord R-955): a partner project's two restart families, measured clean (`/coord/handoff/R-955/restart/`).
  R945["company-findset"] = {
    keeps: [
      `${P}FindSet on the Company table: the database may hold companies this runtime does not know (ADR-046 decision 4a)`,
    ],
    closes: [
      // a tail, or another Company access never measured. (PR-56: FindFirst and IsEmpty were measured and
      // are kept by `company-table-read`; Insert, Delete and the like still close.)
      `${P}Insert on the Company table: the database may hold companies this runtime does not know (ADR-046 decision 4a)`,
      `${P}Delete on the Company table: the database may hold companies this runtime does not know (ADR-046 decision 4a)`,
      `${P}Find.First on the Company table: the database may hold companies this runtime does not know (ADR-046 decision 4a)`,
      `${P}FindSet on the Company table: the database may hold companies this runtime does not know (ADR-046 decision 4a) after a timeout`,
    ],
  };
  R945["cascade-existing-state"] = {
    keeps: [
      `${P}an earlier test of this codeunit, B_Changes, changed an isolated storage key or a number sequence that existed before it: what the rollback of TestIsolation = Function leaves of it is not measured (only a new key's IsolatedStorage.Set and a new NumberSequence.Insert are)`,
      `${P}an earlier test of this codeunit, Post_WhenX_ThenY, changed an isolated storage key or a number sequence that existed before it: what the rollback of TestIsolation = Function leaves of it is not measured (only a new key's IsolatedStorage.Set and a new NumberSequence.Insert are)`,
      // R1000 (coord R-989): edge-847b1fa5a's per-kind texts, as R-984 (DO) and the R-989 probe measured them
      `${P}an earlier test of this codeunit, MultipleSalesInvoiceXML_WhenSendingThreeInvoices_ShouldCreateThreeFiles, changed number sequence 'TableSeq32' that existed before it: what the rollback of TestIsolation = Function leaves of it is not measured (only a new NumberSequence.Insert is)`,
      `${P}an earlier test of this codeunit, A_NextTwice, changed number sequence 'CA3B3700-E56F-4BD6-A070-4F1AE1D97E85' that existed before it: what the rollback of TestIsolation = Function leaves of it is not measured (only a new NumberSequence.Insert is)`,
      `${P}an earlier test of this codeunit, A_ChangesKey, changed isolated storage key 'R989KEY20' that existed before it: what the rollback of TestIsolation = Function leaves of it is not measured (only a new key's IsolatedStorage.Set is)`,
      // PR-515: #9572 (e05f17f89) rewords the note; the entry keeps by its stable prefix and one parenthesised note
      `${P}an earlier test of this codeunit, B_ChangesSeq, changed number sequence 'R1000SEQ' that existed before it: what the rollback of TestIsolation = Function leaves of it is not measured (only a new NumberSequence.Insert and the shapes of assumption runner-function-storage are)`,
      `${P}an earlier test of this codeunit, B_ChangesKey, changed isolated storage key 'R1000KEY' that existed before it: what the rollback of TestIsolation = Function leaves of it is not measured (only a new key's IsolatedStorage.Set and the shapes of assumption runner-function-storage are)`,
      // PR-515: R1000's "a kind with the other kind's tail" are kept now: the note after the prefix is free text
      `${P}an earlier test of this codeunit, A_NextTwice, changed number sequence 'TableSeq32' that existed before it: what the rollback of TestIsolation = Function leaves of it is not measured (only a new key's IsolatedStorage.Set is)`,
      `${P}an earlier test of this codeunit, A_ChangesKey, changed isolated storage key 'R989KEY20' that existed before it: what the rollback of TestIsolation = Function leaves of it is not measured (only a new NumberSequence.Insert is)`,
      // R1481 (PR-515 amendment 2): edge-ea26b3cf3's number-sequence text ends with one clause, not a note
      `${P}an earlier test of this codeunit, B_ChangesSeq, changed number sequence 'R1000SEQ' that existed before it: what the rollback of TestIsolation = Function leaves of it is not measured; no cell has an OnRun that did more than read`,
      `${P}an earlier test of this codeunit, A_NextTwice, changed number sequence 'CA3B3700-E56F-4BD6-A070-4F1AE1D97E85' that existed before it: what the rollback of TestIsolation = Function leaves of it is not measured; no cell has an OnRun that did more than read`,
    ],
    closes: [
      // R1000: an unquoted or empty name, a quote inside the name, another kind
      `${P}an earlier test of this codeunit, A_NextTwice, changed number sequence TableSeq32 that existed before it: what the rollback of TestIsolation = Function leaves of it is not measured (only a new NumberSequence.Insert is)`,
      `${P}an earlier test of this codeunit, A_NextTwice, changed number sequence '' that existed before it: what the rollback of TestIsolation = Function leaves of it is not measured (only a new NumberSequence.Insert is)`,
      `${P}an earlier test of this codeunit, A_NextTwice, changed number sequence 'a'b' that existed before it: what the rollback of TestIsolation = Function leaves of it is not measured (only a new NumberSequence.Insert is)`,
      `${P}an earlier test of this codeunit, A_NextTwice, changed a report that existed before it: what the rollback of TestIsolation = Function leaves of it is not measured (only a new NumberSequence.Insert is)`,
      // another cascade cause, or the measured one with a tail, or no test name
      `${P}an earlier test of this codeunit, B_Changes, changed a table that existed before it: what the rollback of TestIsolation = Function leaves of it is not measured (only a new key's IsolatedStorage.Set and a new NumberSequence.Insert are)`,
      `${P}an earlier test of this codeunit, B_Changes, changed an isolated storage key or a number sequence that existed before it: what the rollback of TestIsolation = Function leaves of it is not measured (only a new key's IsolatedStorage.Set and a new NumberSequence.Insert are) panic`,
      `${P}an earlier test of this codeunit, changed an isolated storage key or a number sequence that existed before it: what the rollback of TestIsolation = Function leaves of it is not measured (only a new key's IsolatedStorage.Set and a new NumberSequence.Insert are)`,
      // review: a "name" holding a comma could be two causes joined; a partner project's 792 rows hold none
      `${P}an earlier test of this codeunit, X, changed a table, then B_Changes, changed an isolated storage key or a number sequence that existed before it: what the rollback of TestIsolation = Function leaves of it is not measured (only a new key's IsolatedStorage.Set and a new NumberSequence.Insert are)`,
      // PR-515: the same opening, another family after the prefix point; no note; two notes; a note holding a bracket
      `${P}an earlier test of this codeunit, B_ChangesSeq, changed number sequence 'R1000SEQ' that existed before it: what BC does is not pinned (docs/probes-needed.md)`,
      `${P}an earlier test of this codeunit, B_ChangesSeq, changed number sequence 'R1000SEQ' that existed before it: what the rollback of TestIsolation = Function leaves of it is not measured`,
      `${P}an earlier test of this codeunit, B_ChangesSeq, changed number sequence 'R1000SEQ' that existed before it: what the rollback of TestIsolation = Function leaves of it is not measured (only a new NumberSequence.Insert is) (and more)`,
      `${P}an earlier test of this codeunit, B_ChangesSeq, changed number sequence 'R1000SEQ' that existed before it: what the rollback of TestIsolation = Function leaves of it is not measured (only a new NumberSequence.Insert (x) is)`,
      // PR-515: an unrelated refusal (invented: no entry keeps it)
      `${P}XmlPort.Import of a stream that no cell measures (only a new XmlPort is)`,
      // PR-515 amendment 1: the note is a free-text tail, so SAFE_TAIL's words close it, and so does any line break
      `${P}an earlier test of this codeunit, B_ChangesSeq, changed number sequence 'R1000SEQ' that existed before it: what the rollback of TestIsolation = Function leaves of it is not measured (timeout)`,
      `${P}an earlier test of this codeunit, B_ChangesSeq, changed number sequence 'R1000SEQ' that existed before it: what the rollback of TestIsolation = Function leaves of it is not measured (thread 'main' panicked at src/x.rs:1:1)`,
      `${P}an earlier test of this codeunit, B_ChangesSeq, changed number sequence 'R1000SEQ' that existed before it: what the rollback of TestIsolation = Function leaves of it is not measured (only a new NumberSequence.Insert Exceeded the wall time is)`,
      `${P}an earlier test of this codeunit, B_ChangesSeq, changed number sequence 'R1000SEQ' that existed before it: what the rollback of TestIsolation = Function leaves of it is not measured (ok\rthen more)`,
      `${P}an earlier test of this codeunit, B_ChangesSeq, changed number sequence 'R1000SEQ' that existed before it: what the rollback of TestIsolation = Function leaves of it is not measured (ok then more)`,
      // R1481 (PR-515 amendment 2): the clause is kept for the number-sequence kind only; every unseen ending closes
      ...[
        // another kind with the same clause (not measured)
        "isolated storage key 'R1000KEY'",
        "an isolated storage key or a number sequence",
      ].map(
        (kind) =>
          `${P}an earlier test of this codeunit, B_Changes, changed ${kind} that existed before it: what the rollback of TestIsolation = Function leaves of it is not measured; no cell has an OnRun that did more than read`,
      ),
      ...[
        "; timeout",
        "; thread 'main' panicked at src/x.rs:1:1",
        // lethal-code's read: SAFE_TAIL reaches past the clause's first words
        "; no cell has an OnRun that did more than read thread 'main' panicked at src/x.rs:1:1",
        "; no cell has an OnRun; that did more than read",
        " (only a new NumberSequence.Insert is); no cell has an OnRun that did more than read",
        "; no cell has an OnRun that did more than read (only a new NumberSequence.Insert is)",
        "; no cell has an OnRun (that) did more than read",
        "; no cell has an OnRun\rthat did more than read",
        ";no cell has an OnRun that did more than read",
        "; ",
        ": no cell has an OnRun that did more than read",
        ". no cell has an OnRun that did more than read",
        "; no cell has an OnRun NotRun: out-of-scope: FindSet on the Company table",
      ].map(
        (end) =>
          `${P}an earlier test of this codeunit, B_ChangesSeq, changed number sequence 'R1000SEQ' that existed before it: what the rollback of TestIsolation = Function leaves of it is not measured${end}`,
      ),
    ],
  };
  // R1539: the one ending with brackets that a real project met. al-runner's other texts close until one meets them.
  const SEQ_HEAD = `${P}an earlier test of this codeunit, B_ChangesSeq, changed number sequence 'R1000SEQ' that existed before it: what the rollback of TestIsolation = Function leaves of it is not measured`;
  const INSIDE =
    "; no cell has a Commit(), a Codeunit.Run, a trapped error or another report inside a report";
  R945["cascade-existing-state"].keeps.push(SEQ_HEAD + INSIDE);
  R945["cascade-existing-state"].closes.push(
    // measured safe with invented code only: two endings, and the second sentence
    `${SEQ_HEAD}; no cell has a Commit() that raised an error`,
    `${SEQ_HEAD}; no cell has an IsolatedStorage change (Set)`,
    `${P}an earlier test of this codeunit changed number sequence 'S', and then B_Fails ran: what the later tests read of it is not measured; no cell of the assumption that served it has a test that did not pass between the draws and a read`,
    // cut short, reworded, another call with brackets, more after it, al-runner's suffix (no real line), a storage key
    `${SEQ_HEAD}; no cell has a Commit()`,
    `${SEQ_HEAD}; no cell has a Commit(), a Codeunit.Run or another report inside a report`,
    `${SEQ_HEAD}; no cell has a Report.Run() that raised an error`,
    `${SEQ_HEAD}${INSIDE}; and more`,
    `${SEQ_HEAD}${INSIDE} (timeout)`,
    `${SEQ_HEAD}${INSIDE}, in an earlier test, A_First`,
    (SEQ_HEAD + INSIDE).replace("number sequence", "isolated storage key"),
  );
  // R1599: edge-fae476988's longer words for that ending, and the one form of the second sentence that a real project met.
  const PDF = `${INSIDE} that is saved as Pdf`;
  const THEN = (shape: string, kind = "number sequence 'S'", ran = "B_Opens") =>
    `${P}an earlier test of this codeunit changed ${kind}, and then ${ran} ran: what the later tests read of it is not measured; no cell of the assumption that served it has ${shape}`;
  const PAGE = "a page or TestPage operation between the draws and a read";
  R945["cascade-existing-state"].keeps.push(
    SEQ_HEAD + PDF,
    THEN(PAGE),
    THEN(PAGE, "number sequence 'S'", "Opens A Page"), // a quoted AL name may hold spaces
  );
  R945["cascade-existing-state"].closes.push(
    // al-runner gives these too; no real project met them
    `${SEQ_HEAD}${PDF}, in an earlier test, A_First`,
    THEN(`${PDF.replace("; no cell has ", "")} between the draws and a read`),
    THEN("a page or TestPage operation, in an earlier test, A_First between the draws and a read"),
    // reworded, cut short, more after it, a storage key, no or two test names
    `${SEQ_HEAD}${INSIDE} that is saved as Xml`,
    `${SEQ_HEAD}; no cell has a report run that is saved as Pdf (x)`,
    `${SEQ_HEAD}${PDF}; and more`,
    THEN("a page or TestPage operation"),
    THEN(`${PAGE}; and more`),
    THEN(PAGE, "isolated storage key 'K'"),
    THEN(PAGE, "number sequence 'S'", ""),
    THEN(PAGE, "number sequence 'S'", "B_Opens, C_Opens"),
    // the same with a test name that holds spaces: the name part must not reach past the name
    ...[
      `${PDF.replace("; no cell has ", "")} between the draws and a read`,
      "a page or TestPage operation, in an earlier test, A First between the draws and a read",
      "a page or TestPage operation",
      "a test that did not pass between the draws and a read",
      `${PAGE}; and more`,
      `${PAGE}, in an earlier test, A First`,
    ].map((shape) => THEN(shape, "number sequence 'S'", "Opens A Page")),
    THEN(PAGE, "number sequence 'S'", "Opens A Page, in an earlier test, A First"),
    `${SEQ_HEAD}${PDF}, in an earlier test, A First`,
  );
  // R998 (coord R-998): DO's mutant-phase families, each text measured clean (`/coord/handoff/R-998/probe/`).
  const RR = (m: string) =>
    `${P}RecordRef.${m} on a RecordRef that is not open: BC's error text, and whether Get(RecordId) opens the table of the RecordId, are not pinned (docs/probes-needed.md)`;
  R945["recordref-not-open"] = {
    keeps: ["FieldCount", "FindSet", "SetRecFilter", "SetLoadFields"].map(RR),
    // a method never measured, and the other RecordRef "not open" wording al-runner has
    // (PR-56: only FilterGroup is added, by `recordref-method-not-open`; PR-93 measured FindFirst, KeyIndex and
    // GetFilters and keeps them there, so FindLast stands in as the unmeasured method)
    closes: ["Get", "FindLast", "CopyLinks", "ReadPermission"]
      .map(RR)
      .concat([
        `${P}RecordRef.FieldCount by this overload on a RecordRef that is not open (not pinned)`,
      ]),
  };
  R945["fieldref-never-assigned"] = {
    keeps: [
      `${P}FieldRef.Class on a FieldRef that was never assigned: what BC does (an error, or a no-op) is not pinned (docs/probes-needed.md)`,
    ],
    // PR-56: only Active and Caption are added (`fieldref-method-never-assigned`); PR-93 measured Value and keeps
    // it there, so Name stands in as the unmeasured method
    closes: [
      `${P}FieldRef.Name on a FieldRef that was never assigned: what BC does (an error, or a no-op) is not pinned (docs/probes-needed.md)`,
      `${P}FieldRef.Class on a FieldRef that was never assigned`,
    ],
  };
  R945["gettable-unassigned-variant"] = {
    keeps: [`${P}RecordRef.GetTable of an unassigned Variant`],
    closes: [
      `${P}RecordRef.GetTable of a RecordRef that is not open`,
      `${P}RecordRef.GetTable of Text 'x'`,
      `${P}RecordRef.GetTable of an unassigned Variant (not pinned)`,
    ],
  };
  // R1517: GetUrl's list of served forms, as builds before al-runner #10675 word it and as edge-3d397c152 does.
  const GU = (list: string, type = "Table", n = "4", end = " are pinned)") =>
    `${P}GetUrl(ClientType::Default or Windows) of object type ${type} with ${n} arguments (only a page or a report, ${list}${end}`;
  const GU_OLD = "and a page with a record and UseFilters false, or true for Default,";
  const GU_NEW =
    "a page with a record, and a Report, Table, Codeunit, Query or XmlPort with a Record or RecordRef";
  R945["geturl-unpinned-object-type"] = {
    keeps: [GU(GU_OLD), GU(GU_OLD, "Page", "5"), GU(GU_NEW), GU(GU_NEW, "Query")],
    closes: [
      GU("a page with a record,"),
      GU(
        "a page with a record, and a Report, Table, Codeunit or XmlPort with a Record or RecordRef",
      ),
      GU(`${GU_OLD} ${GU_NEW}`),
      GU(`${GU_NEW}, and an Enum`),
      GU(GU_NEW, "Table", "4", " are pinned"),
      GU(GU_NEW, "Table", "4", " are pinned) (not pinned)"),
      GU(GU_NEW, "Table 5"),
    ],
  };
  // R1009 (coord PR-29): the stale-buffer refusal, measured clean (`/coord/handoff/R1009-keep/probe/`).
  const SB = (t: string, tail = " (not pinned)") =>
    `${P}a stale ${t} buffer from its own write, after a lock other than LockTable or a ReadIsolation read in the open transaction${tail}`;
  // R1498: edge-53a5b8e20's second text
  const SBR = (t: string, tail = " (not pinned)") =>
    `${P}a stale ${t} buffer from its own write, beside a RecordRef lock, in a shape no cell has${tail}`;
  R945["stale-buffer-after-lock"] = {
    keeps: [
      SB("Issued Reminder Header"),
      SB("R1009 Keep Row"),
      SBR("Serve Stale Row"),
      SBR("Issued Reminder Header"),
    ],
    closes: [
      // R1498: other endings of the same guard, and the new text cut, with a tail, or joined to the old one
      `${P}a stale Issued Reminder Header buffer from its own write, after a Truncate in the open transaction (not pinned)`,
      `${P}a stale Issued Reminder Header buffer from its own write, beside a RecordRef lock (not pinned)`,
      // the same words after another head (al-runner's stale_own_modify.rs)
      `${P}Modify(true) through a stale Issued Reminder Header buffer read from a committed row, beside a RecordRef lock, in a shape no cell has: whether OnModify runs first is not pinned`,
      `${P}a stale Issued Reminder Header buffer from its own write, beside a Record lock, in a shape no cell has (not pinned)`,
      SBR("Issued Reminder Header", " (not pinned) again"),
      SBR("Issued Reminder Header", ""),
      SB(
        "Issued Reminder Header",
        ", beside a RecordRef lock, in a shape no cell has (not pinned)",
      ),
      `${P}a Delete through a stale Issued Reminder Header buffer, with triggers or events: not pinned`,
      `${P}a stale Issued Reminder Header buffer from its own write, after a rollback other than a failed guarded Codeunit.Run in the open transaction (not pinned)`,
      SB("Issued Reminder Header", " (not pinned) again"),
      SB("Issued Reminder Header", ""),
    ],
  };
  // R1019 (coord PR-14): the manual-binding cascade, measured clean (`/coord/handoff/PR-14/probe/`).
  const MB = (failed: string, tail = "") =>
    `${P}a test before this one in the codeunit did not pass (${failed}) and left a manual event subscription bound that it would have unbound later: the bindings this test starts with are not BC's; this failure is not trusted: The binding of codeunit 51402 was unsuccessful. The codeunit has already been bound.${tail}`;
  R945["cascade-manual-binding"] = {
    keeps: [
      // the probe's text, and Filter Tokens' shape (al-runner cuts the inner message, so its parentheses do not balance)
      MB("A1BindThenFail: failed (planted)"),
      MB(
        "MakeDateTimeFilter: failed (Assert.AreEqual failed. Expected:<12/24/2026 11:00 AM> (Text). Actual:<CHRISTMAS 11:00:00> (Te",
      ),
    ],
    closes: [
      // a timeout or panic in the failing test's message, a tail, another cause, no codeunit number
      MB("A1: failed (the test used more than the time limit)"),
      MB("A1: failed (Timeout)"),
      MB("A1: failed (panicked at x)"),
      MB("A1: failed (planted)", " (not pinned)"),
      `${P}a test before this one in the codeunit did not pass (A1: failed (planted)) and changed a table that existed before it`,
      `${P}a test before this one in the codeunit did not pass (A1: failed (planted)) and left a manual event subscription bound that it would have unbound later: the bindings this test starts with are not BC's; this failure is not trusted: The binding of codeunit was unsuccessful. The codeunit has already been bound.`,
      // a line break inside the failing message
      MB("A1: failed (line one\nline two)"),
      // review: a prefix before the refusal, and the text without its `NotRun: out-of-scope: ` head
      `x${MB("A1: failed (planted)")}`,
      MB("A1: failed (planted)").replace(P, ""),
    ],
  };
  // PR-18 lever 1: a partner project's two restart families, measured clean (`/coord/handoff/PR-18/probe/`).
  R945["zip-dispose-over-held-bytes"] = {
    keeps: [
      `${P}DotNet System.IO.Compression.ZipArchive.Dispose: a .NET write over the bytes an AL OutStream held before the call (what the Blob then holds is not pinned)`,
    ],
    closes: [
      // another member, another type, the same text with a tail
      `${P}DotNet System.IO.Compression.ZipArchive.CreateEntry: a .NET write over the bytes an AL OutStream held before the call (what the Blob then holds is not pinned)`,
      `${P}DotNet System.IO.Compression.ZipArchiveEntry.Dispose: a .NET write over the bytes an AL OutStream held before the call (what the Blob then holds is not pinned)`,
      `${P}DotNet System.IO.Compression.ZipArchive.Dispose: a .NET write over the bytes an AL OutStream held before the call (what the Blob then holds is not pinned) (timeout)`,
    ],
  };
  R945["format-region-std4"] = {
    keeps: [
      `${P}Format of a value (standard format 4) while CurrReport.FormatRegion is 'en-GB' is not pinned (docs/probes-needed.md)`,
    ],
    closes: [
      // another region, another standard format, an unquoted region, no doc pointer
      `${P}Format of a value (standard format 4) while CurrReport.FormatRegion is 'da-DK' is not pinned (docs/probes-needed.md)`,
      `${P}Format of a value (standard format 9) while CurrReport.FormatRegion is 'en-GB' is not pinned (docs/probes-needed.md)`,
      `${P}Format of a value (standard format 4) while CurrReport.FormatRegion is en-GB is not pinned (docs/probes-needed.md)`,
      `${P}Format of a value (standard format 4) while CurrReport.FormatRegion is 'en-GB' is not pinned`,
    ],
  };
  // R1043: DO's caption family, measured clean (`/coord/handoff/PR-18/probe-caption/`).
  R945["caption-no-source-table"] = {
    keeps: [
      `${P}the caption of a page with DataCaptionExpression and no source table (not pinned)`,
    ],
    closes: [
      // the page-extension wording, a page with a source table, no "(not pinned)", a tail
      `${P}the caption of a page extension with DataCaptionExpression and no source table (not pinned)`,
      `${P}the caption of a page with DataCaptionExpression and a source table (not pinned)`,
      `${P}the caption of a page with DataCaptionExpression and no source table`,
      `${P}the caption of a page with DataCaptionExpression and no source table (not pinned) (timeout)`,
    ],
  };
  // PR-47: DO t6's GoToKey refusal, measured clean (`/coord/handoff/PR-47/`). The sibling is not kept.
  R945["gotokey-desc-last-row-above-window"] = {
    keeps: [
      `${P}GoToKey on a list that opened on the last row of its descending view, with more rows above the rows it holds than a window (not pinned)`,
      // R1493: edge-b9ee01f4a's second text, an unmeasured target of a measured cell
      `${P}GoToKey on a list that opened on the last row of its descending view, for a row of the view that no case measures with this many rows above the rows held (not pinned)`,
    ],
    closes: [
      // R1493's text: no "(not pinned)", a tail, the ascending wording, the two tails crossed
      `${P}GoToKey on a list that opened on the last row of its descending view, for a row of the view that no case measures with this many rows above the rows held`,
      `${P}GoToKey on a list that opened on the last row of its descending view, for a row of the view that no case measures with this many rows above the rows held (not pinned) again`,
      `${P}GoToKey on a list that opened on the last row of its ascending view, for a row of the view that no case measures with this many rows above the rows held (not pinned)`,
      `${P}GoToKey on a list that opened on the last row of its descending view, for a row of the view that no case measures with more rows above the rows it holds than a window (not pinned)`,
      `${P}GoToKey on a list that opened on the last row of its descending view, with more rows above the rows it holds than a window (not pinned) again`,
      `${P}GoToKey on a list that opened on the last row of its descending view, with more rows above the rows it holds than a window`,
      `${P}GoToKey on a list that opened on the last row of its ascending view, with more rows above the rows it holds than a window (not pinned)`,
      // the sibling: a key other than the primary key, after a move or a GoToKey
      `${P}GoToKey on a list in a key other than the primary key, after a move or a GoToKey (not pinned)`,
    ],
  };
  // PR-53: DO t7's SetFilter-Boolean refusal, measured clean (`/coord/handoff/PR-53/`). Any digits are kept.
  R945["setfilter-boolean-language-words"] = {
    keeps: [
      `${P}SetFilter: a Boolean filter value under GlobalLanguage 1030 (the words of that language are not pinned)`,
      `${P}SetFilter: a Boolean filter value under GlobalLanguage 1 (the words of that language are not pinned)`,
    ],
    closes: [
      // reworded, a non-number, no number, an extra tail, another filter type
      `${P}SetFilter: a Boolean filter value under GlobalLanguage 1030 (the words are not pinned)`,
      `${P}SetFilter: a Boolean filter value under GlobalLanguage abc (the words of that language are not pinned)`,
      `${P}SetFilter: a Boolean filter value under GlobalLanguage (the words of that language are not pinned)`,
      `${P}SetFilter: a Boolean filter value under GlobalLanguage 1030 (the words of that language are not pinned) (timeout)`,
      `${P}SetFilter: a Date filter value under GlobalLanguage 1030 (the words of that language are not pinned)`,
    ],
  };
  // PR-54: DO's File.DownloadFromStream refusal, measured clean (`/coord/handoff/PR-54/census.md`). One text, no variable part.
  R945["download-from-stream-needs-client"] = {
    keeps: [
      `${P}File.DownloadFromStream needs a client (a browser round trip), which a headless run has not`,
    ],
    closes: [
      // reworded, a tail, its sibling UploadIntoStream, a timeout word
      `${P}File.DownloadFromStream needs a client, which a headless run has not`,
      `${P}File.DownloadFromStream needs a client (a browser round trip), which a headless run has not (not pinned)`,
      `${P}File.UploadIntoStream needs a client (a browser round trip), which a headless run has not`,
      `${P}File.DownloadFromStream needs a client (a browser round trip), which a headless run has not (timeout)`,
    ],
  };
  // PR-54: DO's ZipArchive-on-no-zip refusal, measured clean. The exception message is pinned whole.
  R945["zip-archive-invalid-data"] = {
    keeps: [
      `${P}DotNet new System.IO.Compression.ZipArchive raised the .NET exception System.IO.InvalidDataException: End of Central Directory record could not be found.; the text AL would see is not pinned (ADR-014 section 7)`,
    ],
    closes: [
      // another message, another exception type, another member (Dispose), no ADR tail, an extra tail
      `${P}DotNet new System.IO.Compression.ZipArchive raised the .NET exception System.IO.InvalidDataException: Number of entries expected in End Of Central Directory does not correspond to number of entries in Central Directory.; the text AL would see is not pinned (ADR-014 section 7)`,
      `${P}DotNet new System.IO.Compression.ZipArchive raised the .NET exception System.TimeoutException: End of Central Directory record could not be found.; the text AL would see is not pinned (ADR-014 section 7)`,
      `${P}DotNet System.IO.Compression.ZipArchive.Dispose raised the .NET exception System.IO.InvalidDataException: End of Central Directory record could not be found.; the text AL would see is not pinned (ADR-014 section 7)`,
      `${P}DotNet new System.IO.Compression.ZipArchive raised the .NET exception System.IO.InvalidDataException: End of Central Directory record could not be found.`,
      `${P}DotNet new System.IO.Compression.ZipArchive raised the .NET exception System.IO.InvalidDataException: End of Central Directory record could not be found.; the text AL would see is not pinned (ADR-014 section 7) (timeout)`,
    ],
  };
  for (const [entry, { keeps: k, closes: c }] of Object.entries(R945)) {
    test(`R945 ${entry}: keeps on each measured text; closes on a tail, a prefix, a timeout word or an unmeasured sibling`, () => {
      for (const m of k) expect([m, keeps(m)]).toEqual([m, true]);
      for (const m of [...c, ...k.map((x) => `${x}\n`), ...k.map((x) => `x${x}`)])
        expect([m, keeps(m)]).toEqual([m, false]);
      for (const m of k) expect([m, keeps(m, false)]).toEqual([m, false]);
    });
  }

  // PR-515: the prefix rule must not overlap another entry. Red: loosen `cascade` (or this entry) so one text is
  // kept by two entries, which would hide which family a refusal belongs to.
  test("PR-515: each cascade-existing-state text is kept by that entry alone", () => {
    const texts = R945["cascade-existing-state"]?.keeps ?? [];
    expect(texts.length).toBeGreaterThan(8);
    for (const m of texts) {
      const by = Object.entries(V3_SERVE_SAFE_REFUSALS)
        .filter(([, re]) => re.test(m))
        .map(([e]) => e);
      expect([m, by]).toEqual([m, ["cascade-existing-state"]]);
    }
  });
});
