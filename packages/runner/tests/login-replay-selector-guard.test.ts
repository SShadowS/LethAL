/**
 * The login-replay selector (R1469), RUN: the emitted AL of `Active()` and its helpers is turned into JavaScript, with
 * counters on the resource files and on the dictionary. A guard asks `Active()` at every mutated site, so what one call
 * does is paid millions of times: once both files are read, it may compare and nothing else.
 */
import { describe, expect, test } from "bun:test";
import { emitResourceSelector } from "@lethal/schemata";

const AL = emitResourceSelector({
  objectId: 50000,
  artifactId: "0123456789abcdef0123456789abcdef",
  targetAppId: "",
  loginReplay: true,
});

/**
 * The selector as it stood until this change (fa578d001), its two procedures that decide an answer: a look-up in the login
 * set on every call. Kept as a literal: the new one must answer as this one for every content of the files, and the cost
 * test must go red on it.
 */
const BEFORE = `
    procedure Active(MutantId: Text): Boolean
    begin
        if GetExecutionContext() <> ExecutionContext::Normal then
            exit(false);
        LoadLoginIds();
        if CensusOn then begin
            if not Asked.Contains(MutantId) then
                Asked.Add(MutantId);
            exit(false);
        end;
        if LoginSet.ContainsKey(MutantId) then begin
            if not StartLoaded then begin
                StartId := NavApp.GetResourceAsText('start-mutant.txt', TextEncoding::UTF8);
                StartLoaded := true;
            end;
            exit(MutantId = StartId);
        end;
        if not BodyLoaded then begin
            BodyId := NavApp.GetResourceAsText('active-mutant.txt', TextEncoding::UTF8);
            BodyLoaded := true;
        end;
        exit(MutantId = BodyId);
    end;

    local procedure LoadLoginIds()
    var
        Content: Text;
        Line: Text;
        Lines: List of [Text];
        CR: Text[1];
        LF: Text[1];
    begin
        if SetLoaded then
            exit;
        Content := NavApp.GetResourceAsText('login-ids.txt', TextEncoding::UTF8);
        SetLoaded := true;
        if Content.Trim() = 'CENSUS' then begin
            CensusOn := true;
            exit;
        end;
        CR[1] := 13;
        LF[1] := 10;
        Lines := Content.Replace(CR, '').Split(LF);
        foreach Line in Lines do
            if (Line.Trim() <> '') and not LoginSet.ContainsKey(Line.Trim()) then
                LoginSet.Add(Line.Trim(), true);
    end;
`;

/** The body of procedure `name`, from its outer `begin` to its outer `end;`, as JavaScript statements. */
function jsOf(al: string, name: string): string {
  const m = new RegExp(
    `\\n    (?:local )?procedure ${name}\\([^\\n]*\\n(?:    var\\n(?:        [^\\n]*\\n)*)?    begin\\n([\\s\\S]*?)\\n    end;`,
  ).exec(al);
  const body = m?.[1];
  if (body === undefined) throw new Error(`the emitted selector has no procedure ${name}`);
  return body
    .split("\n")
    .map((l) => l.replace(/^\s*\/\/.*$/, ""))
    .join("\n")
    .replace(/GetExecutionContext\(\) <> ExecutionContext::Normal/g, "!NORMAL")
    .replace(/NavApp\.GetResourceAsText\(('[^']*'), TextEncoding::UTF8\)/g, "READ($1)")
    .replace(/(\w+)\[1\] := (\d+);/g, "$1 = String.fromCharCode($2);")
    .replace(/foreach (\w+) in (\w+) do/g, "for ($1 of $2)")
    .replace(/\bif ([\s\S]*?) then\b/g, (_, c: string) => {
      const js = c
        .replace(/<>/g, "!==")
        .replace(/(?<![!=<>])=(?!=)/g, "===")
        .replace(/\bnot\b/g, "!")
        .replace(/\band\b/g, "&&")
        .replace(/\bor\b/g, "||");
      return `if (${js})`;
    })
    .replace(/exit\(([^;]*)\);/g, (_, e: string) => {
      const js = e.replace(/(?<![!=<>])=(?!=)/g, "===").replace(/\bor\b/g, "||");
      return `return (${js});`;
    })
    .replace(/\bexit;/g, "return;")
    .replace(/:=/g, "=")
    .replace(/\bbegin\b/g, "{")
    .replace(/\bend;/g, "}")
    .replace(/\.Trim\(\)/g, ".trim()")
    .replace(/\.Replace\(/g, ".replaceAll(")
    .replace(/\.Split\(/g, ".split(");
}

interface Session {
  readonly active: (id: string) => boolean;
  /** Dictionary calls so far. */
  readonly lookups: () => number;
  /** Resource files read so far, in order. */
  readonly reads: readonly string[];
  readonly asked: readonly string[];
}

type Make = (...a: unknown[]) => (id: string) => boolean;
const made = new Map<string, Make>();
/** The selector `al` as a function that gives one session's `Active()`, translated once per text. */
function makeOf(al: string): Make {
  const had = made.get(al);
  if (had !== undefined) return had;
  const helpers = [...al.matchAll(/\n {4}local procedure (Load\w+)\(\)\n/g)].map((m) => m[1] ?? "");
  const make = new Function(
    "NORMAL",
    "READ",
    "LoginSet",
    "Asked",
    `let SetLoaded = false, StartLoaded = false, BodyLoaded = false, CensusOn = false, StartId = '', BodyId = '';
     let Content, Line, Lines, CR, LF;
     ${helpers.map((h) => `function ${h}() {\n${jsOf(al, h)}\n}`).join("\n")}
     return function Active(MutantId) {\n${jsOf(al, "Active")}\n};`,
  ) as Make;
  made.set(al, make);
  return make;
}

/** One al-runner session: fresh SingleInstance state over the given resource files. */
function session(files: Readonly<Record<string, string>>, normal = true, al = AL): Session {
  const reads: string[] = [];
  const asked: string[] = [];
  let lookups = 0;
  const keys = new Map<string, boolean>();
  const LoginSet = {
    ContainsKey: (k: string) => {
      lookups++;
      return keys.has(k);
    },
    Add: (k: string, v: boolean) => keys.set(k, v),
  };
  const READ = (n: string): string => {
    reads.push(n);
    const text = files[n];
    if (text === undefined) throw new Error(`no resource ${n}`);
    return text;
  };
  const Asked = {
    Contains: (id: string) => asked.includes(id),
    Add: (id: string) => asked.push(id),
  };
  return {
    active: makeOf(al)(normal, READ, LoginSet, Asked),
    lookups: () => lookups,
    reads,
    asked,
  };
}

const BODY = "active-mutant.txt";
const START = "start-mutant.txt";
const IDS = "login-ids.txt";
const SET = ["M0001", "M0002"];
const files = (body: string, start: string, ids = `${SET.join("\n")}\n`) => ({
  [BODY]: body,
  [START]: start,
  [IDS]: ids,
});

describe("R1622: what a guard costs with login replay on", () => {
  // Red: look the id up in the login set on every call, as the selector of 18 December 2026 did.
  test("once both files are read, a guard reads no file and asks no dictionary", () => {
    for (const s of [session(files("M0100", "NONE")), session(files("NONE", "M0001"))]) {
      s.active("M0001"); // the login's guard
      s.active("M0100"); // the test's first guard
      const before = { lookups: s.lookups(), reads: s.reads.length };
      for (let i = 0; i < 1000; i++) s.active(`M${String(i).padStart(4, "0")}`);
      expect({ lookups: s.lookups(), reads: s.reads.length }).toEqual(before);
    }
  });

  test("the counter sees a look-up per guard: the selector before this change makes one each time", () => {
    const s = session(files("M0100", "NONE"), true, BEFORE);
    s.active("M0001");
    s.active("M0100");
    const before = s.lookups();
    for (let i = 0; i < 1000; i++) s.active(`M${String(i).padStart(4, "0")}`);
    expect(s.lookups() - before).toBe(1000);
  });

  test("one guard with a body id is enough to get there", () => {
    const s = session(files("M0100", "NONE"));
    expect(s.active("M0100")).toBe(true);
    const before = s.lookups();
    expect(s.active("M0100")).toBe(true);
    expect(s.active("M0001")).toBe(false);
    expect(s.lookups()).toBe(before);
  });
});

describe("R1622: what a guard answers with login replay on", () => {
  // The rule: an id of the login set is active when the START file holds it, any other id when the BODY file does.
  const rule = (id: string, body: string, start: string): boolean =>
    SET.includes(id) ? id === start : id === body;
  const texts = ["NONE", "M0001", "M0002", "M0100", "M0101"];
  // NONE too: the echo of an unmutated entry asks for it, and both files hold it then
  const ids = ["M0001", "M0002", "M0100", "M0101", "M0999", "NONE"];
  // Red: drop either line that clears an id standing in the wrong file.
  test("the rule, and the selector before this change, for every content of the two files and every order of three ids", () => {
    let asked = 0;
    for (const body of texts)
      for (const start of texts)
        for (const a of ids)
          for (const b of ids)
            for (const c of ids) {
              const s = session(files(body, start));
              const old = session(files(body, start), true, BEFORE);
              for (const id of [a, b, c]) {
                const got = s.active(id);
                const was = old.active(id);
                if (got !== was || got !== rule(id, body, start))
                  throw new Error(
                    `body ${body}, start ${start}, asked ${a} ${b} ${c}: ${id} -> ${got}, before ${was}`,
                  );
                asked++;
              }
            }
    expect(asked).toBe(25 * 216 * 3);
  });

  /**
   * A replayed login: al-runner keeps the variables that the login of one entry left, and uses them for another entry when
   * the files that the login READ are the same. So the files change under a live session, all but those it has read.
   * Red: set the body flag without reading the body file, or read the body file in the login-set branch.
   */
  test("after a login recorded with one entry, the next entry's guards answer from its own files", () => {
    const logins = [[], ["M0001"], ["M0001", "M0002"], ["M0100"], ["M0100", "M0001"]];
    let replayed = 0;
    let otherBody = 0;
    for (const login of logins)
      for (const body of texts)
        for (const start of texts)
          for (const nextBody of texts)
            for (const nextStart of texts)
              for (const a of ids)
                for (const b of ids) {
                  const live: Record<string, string> = files(body, start);
                  const s = session(live);
                  for (const id of login) s.active(id);
                  const next: Record<string, string> = files(nextBody, nextStart);
                  if (s.reads.some((n) => live[n] !== next[n])) continue; // another key: no replay
                  Object.assign(live, next);
                  replayed++;
                  if (body !== nextBody) otherBody++;
                  const fresh = session(next, true, BEFORE);
                  for (const id of login) fresh.active(id);
                  for (const id of [a, b]) {
                    const got = s.active(id);
                    const want = fresh.active(id);
                    if (got !== want)
                      throw new Error(
                        `login ${login} with ${body}/${start}, then ${nextBody}/${nextStart}, asked ${a} ${b}: ${id} -> ${got}, a real login ${want}`,
                      );
                  }
                }
    expect(replayed).toBeGreaterThan(0);
    expect(otherBody).toBeGreaterThan(0); // a recording that served another body mutant, which is what replay is for
  });

  /** One entry on a recording: the login ran with `recorded`'s files, then `next`'s come in. `undefined`: another key, no replay. */
  const onRecording = (
    login: readonly string[],
    recorded: Record<string, string>,
    next: Record<string, string>,
  ): Session | undefined => {
    const live = { ...recorded };
    const s = session(live);
    for (const id of login) s.active(id);
    if (s.reads.some((n) => live[n] !== next[n])) return undefined;
    Object.assign(live, next);
    return s;
  };
  const answers = (s: Session | undefined) =>
    s === undefined
      ? "no replay"
      : ["M0100", "M0101", "M0001", "NONE"].filter((id) => s.active(id));

  // Red: read the body file in the login, or keep a remembered text that the body file did not give.
  test("two body mutants in a row on one recording: each is active in its own entry, and only there", () => {
    const recorded = files("M0100", "NONE");
    for (const login of [[], ["M0001"], ["M0001", "M0002"]]) {
      expect(answers(onRecording(login, recorded, files("M0100", "NONE")))).toEqual(["M0100"]);
      expect(answers(onRecording(login, recorded, files("M0101", "NONE")))).toEqual(["M0101"]);
      expect(answers(onRecording(login, recorded, files("NONE", "NONE")))).toEqual(["NONE"]);
    }
  });

  test("a login-set mutant after a body mutant: a login that asked an id of the set is not replayed, one that asked none answers for the new mutant", () => {
    const recorded = files("M0100", "NONE");
    const next = files("NONE", "M0001");
    expect(answers(onRecording(["M0001"], recorded, next))).toBe("no replay");
    expect(answers(onRecording([], recorded, next))).toContain("M0001");
    expect(answers(onRecording([], recorded, next))).not.toContain("M0100");
    // and back: a body mutant after the login-set mutant
    expect(answers(onRecording(["M0001"], next, recorded))).toBe("no replay");
    expect(answers(onRecording([], next, recorded))).toEqual(["M0100"]);
  });

  // LethAL never sends this state (`assertEntriesWellFormed`), so nothing but this test would see a fault in it.
  test("both files hold an id: each is active by its own file, the whole session long", () => {
    const s = session(files("M0100", "M0001"));
    for (let round = 0; round < 3; round++)
      expect(["M0001", "M0002", "M0100", "M0101"].map((id) => s.active(id))).toEqual([
        true,
        false,
        true,
        false,
      ]);
  });

  test("nonce lines, blank lines and CRLF in login-ids.txt change no answer", () => {
    const s = session(files("M0100", "M0002", "M0001\r\n\r\nM0002\r\n#nonce:00ff\r\n"));
    expect(["M0001", "M0002", "M0100", "M0101"].map((id) => s.active(id))).toEqual([
      false,
      true,
      true,
      false,
    ]);
  });

  test("an empty login set: every id is a body id", () => {
    const s = session(files("M0001", "NONE", "\n"));
    expect([s.active("M0001"), s.active("M0002"), s.active("M0001")]).toEqual([true, false, true]);
  });

  // Red: read the body file before the login-set branch returns: then no login replays for another mutant.
  test("a login that asks only ids of the set never reads the body file", () => {
    const s = session(files("M0100", "NONE"));
    for (const id of [...SET, ...SET]) s.active(id);
    expect(s.reads).toEqual([IDS, START]);
  });

  test("census: false for every id, each id recorded once, no mutant file read", () => {
    const s = session(files("M0100", "M0001", "CENSUS"));
    for (const id of ["M0001", "M0100", "M0001"]) expect(s.active(id)).toBe(false);
    expect([...s.asked]).toEqual(["M0001", "M0100"]);
    expect(s.reads).toEqual([IDS]);
  });

  test("install and upgrade sessions: false, and nothing is read (R887)", () => {
    const s = session(files("M0100", "M0001"), false);
    for (const id of ["M0001", "M0100"]) expect(s.active(id)).toBe(false);
    expect(s.reads).toEqual([]);
  });
});
