/**
 * PR-918 step 2, round 1 (artifact side): the login-replay variant of the resource selector, its three resource
 * files, the echo that reads both start and body file, and the entries check that takes a login-set id from
 * `start-mutant.txt`. The AL itself is proven only by an offline `alc` compile (see the commit message); these
 * tests pin its shape, which is where a wrong guard would show.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emitResourceSelector } from "@lethal/schemata";
import { assertEntriesWellFormed, emitSelectorEcho } from "../src/al-runner-v3-entries";
import { installResourceSelector } from "../src/resource-selector";

const ART = "0123456789abcdef0123456789abcdef";
const roots: string[] = [];
afterAll(async () => {
  for (const r of roots) await rm(r, { recursive: true, force: true });
});

// The bytes of today's selector (switch off), as an inline literal: a change here is a new proof on every BC server.
const TODAY = `codeunit 50000 "Mutation Selector"
{
    SingleInstance = true;
    InherentPermissions = X;

    var
        Loaded: Boolean;
        ActiveId: Text;

    procedure Active(MutantId: Text): Boolean
    begin
        if GetExecutionContext() <> ExecutionContext::Normal then
            exit(false);
        if not Loaded then begin
            ActiveId := NavApp.GetResourceAsText('active-mutant.txt', TextEncoding::UTF8);
            Loaded := true;
        end;
        exit(MutantId = ActiveId);
    end;

    procedure Reached(MutantId: Text)
    begin
        // ponytail: al-runner has no channel back to LethAL, so reach is not measured there (GH-24).
    end;

    procedure ArtifactId(): Text
    begin
        exit('${ART}');
    end;

    procedure TargetAppId(): Text
    begin
        exit('');
    end;
}
`;

const staged = async (loginReplay?: boolean): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "lethal-pr918-sel-"));
  roots.push(dir);
  await writeFile(join(dir, "app.json"), JSON.stringify({ id: "x", runtime: "17.0" }));
  await (loginReplay === undefined
    ? installResourceSelector(dir, 50000, ART)
    : installResourceSelector(dir, 50000, ART, loginReplay));
  return dir;
};
const exists = (p: string) =>
  stat(p).then(
    () => true,
    () => false,
  );

const ON = emitResourceSelector({
  objectId: 50000,
  artifactId: ART,
  targetAppId: "",
  loginReplay: true,
});
const activeBody = ON.slice(ON.indexOf("procedure Active("), ON.indexOf("procedure Reached("));

describe("PR-918 round 1: the switch off is today's artifact, byte for byte", () => {
  // Red: make the emitter or the installer emit anything for `loginReplay: false` / absent.
  test("selector text, active-mutant.txt, and no start-mutant.txt or login-ids.txt", async () => {
    for (const flag of [undefined, false]) {
      const dir = await staged(flag);
      expect(await readFile(join(dir, "MutationSelector.Codeunit.al"), "utf8")).toBe(TODAY);
      expect(await readFile(join(dir, "LethALResources", "active-mutant.txt"), "utf8")).toBe(
        "NONE",
      );
      expect(await exists(join(dir, "LethALResources", "start-mutant.txt"))).toBe(false);
      expect(await exists(join(dir, "LethALResources", "login-ids.txt"))).toBe(false);
    }
    expect(emitResourceSelector({ objectId: 50000, artifactId: ART, targetAppId: "" })).toBe(TODAY);
    expect(
      emitResourceSelector({
        objectId: 50000,
        artifactId: ART,
        targetAppId: "",
        loginReplay: false,
      }),
    ).toBe(TODAY);
  });

  test("the echo is today's text with the switch off", () => {
    expect(emitSelectorEcho(79198, false)).toBe(emitSelectorEcho(79198));
    expect(emitSelectorEcho(79198)).not.toContain("start-mutant.txt");
  });
});

describe("PR-918 round 1: the login-replay selector", () => {
  test("it writes all three resources: NONE, NONE and an empty login set", async () => {
    const dir = await staged(true);
    const res = (n: string) => readFile(join(dir, "LethALResources", n), "utf8");
    expect(await res("active-mutant.txt")).toBe("NONE");
    expect(await res("start-mutant.txt")).toBe("NONE");
    // an empty set is one newline: alc refuses a zero-byte resource (AL0866)
    expect(await res("login-ids.txt")).toBe("\n");
    expect(await readFile(join(dir, "MutationSelector.Codeunit.al"), "utf8")).toBe(ON);
    expect(JSON.parse(await readFile(join(dir, "app.json"), "utf8")).resourceFolders).toEqual([
      "LethALResources",
    ]);
  });

  test("it is SingleInstance, Normal-context only, and keeps Active, Reached, ArtifactId, TargetAppId (parity)", () => {
    expect(ON).toContain("SingleInstance = true;");
    for (const p of ["Active(", "Reached(", "ArtifactId(", "TargetAppId("]) {
      expect(ON).toContain(`procedure ${p}`);
    }
    expect(activeBody.indexOf("GetExecutionContext() <> ExecutionContext::Normal")).toBeGreaterThan(
      -1,
    );
    // the context guard comes before any resource read
    expect(activeBody.indexOf("ExecutionContext::Normal")).toBeLessThan(
      activeBody.indexOf("LoadLoginIds"),
    );
    // the census procedure exists in this variant only
    expect(ON).toContain("procedure CensusIds(): Text");
    expect(
      emitResourceSelector({ objectId: 50000, artifactId: ART, targetAppId: "" }),
    ).not.toContain("CensusIds");
  });

  // Red: let Active() fall through to the id comparison in CENSUS mode, or stop recording the asked ids.
  test("CENSUS: Active() is false for every id before any comparison, and the ids asked are recorded", () => {
    expect(ON).toContain("if Content.Trim() = 'CENSUS' then begin");
    const census = activeBody.slice(
      activeBody.indexOf("if CensusOn then begin"),
      activeBody.indexOf("if LoginSet.ContainsKey"),
    );
    expect(census).toContain("Asked.Add(MutantId)");
    expect(census).toContain("exit(false)");
    expect(census).not.toContain("exit(MutantId");
    expect(activeBody.indexOf("CensusOn")).toBeLessThan(activeBody.indexOf("LoginSet.ContainsKey"));
    // CensusIds returns every recorded id
    expect(ON).toContain("foreach Id in Asked do begin");
  });

  test("a set id is compared with start-mutant.txt, every other id with active-mutant.txt, both read lazily", () => {
    const setBranch = activeBody.slice(
      activeBody.indexOf("if LoginSet.ContainsKey(MutantId) then begin"),
      activeBody.indexOf("if not BodyLoaded"),
    );
    expect(setBranch).toContain("GetResourceAsText('start-mutant.txt'");
    expect(setBranch).toContain("exit(MutantId = StartId)");
    expect(setBranch).not.toContain("active-mutant.txt");
    const body = activeBody.slice(activeBody.indexOf("if not BodyLoaded"));
    expect(body).toContain("GetResourceAsText('active-mutant.txt'");
    expect(body).toContain("exit(MutantId = BodyId)");
    expect(body).not.toContain("start-mutant.txt");
    // each file only behind its own Loaded flag
    expect(setBranch).toContain("if not StartLoaded then begin");
    expect(body).toContain("if not BodyLoaded then begin");
  });

  test("login-ids.txt is read once into a Dictionary; a nonce line only adds a key no id equals", () => {
    const load = ON.slice(ON.indexOf("local procedure LoadLoginIds()"));
    expect(load).toContain("if SetLoaded then");
    expect((load.match(/GetResourceAsText\('login-ids\.txt'/g) ?? []).length).toBe(1);
    expect(load).toContain("Content.Replace(CR, '').Split(LF)");
    expect(load).toContain("LoginSet.Add(Line.Trim(), true)");
    // Active() only ever asks LoginSet about the id it was given, so a line that is no id changes no answer
    expect(activeBody.match(/LoginSet\./g)).toEqual(["LoginSet."]);
    expect(activeBody).toContain("LoginSet.ContainsKey(MutantId)");
  });

  test("the login-path subscriber reads login-ids.txt unconditionally, on the premise stand-in's event", () => {
    const sub = ON.slice(
      ON.indexOf("[EventSubscriber("),
      ON.indexOf("local procedure LoadLoginIds()"),
    );
    expect(sub).toContain(
      "[EventSubscriber(ObjectType::Codeunit, Codeunit::\"Guided Experience\", 'OnRegisterManualSetup', '', false, false)]",
    );
    expect(sub).toContain("LoadLoginIds();");
    expect(sub).not.toContain("if ");
    expect(sub).not.toContain("GetExecutionContext");
    // the static emitter and today's resource selector carry no subscriber
    expect(TODAY).not.toContain("EventSubscriber");
  });
});

describe("PR-918 round 1: the echo and the entries check", () => {
  // Red: make the ON echo read only active-mutant.txt.
  test("the ON echo reads both files and vouches from whichever holds the id", () => {
    const echo = emitSelectorEcho(79198, true);
    expect(echo).toContain("GetResourceAsText('active-mutant.txt'");
    expect(echo).toContain("GetResourceAsText('start-mutant.txt'");
    expect(echo).toContain("if t = 'NONE' then");
    expect(echo).toContain("t := s;");
    expect(echo).toContain("Error('LETHAL-ECHO:%1:%2', t, r);");
  });

  const entry = (id: string, resources: Record<string, string>, test: string) => ({
    id,
    resources,
    test,
  });
  const ECHO = "Codeunit79198.";
  const CU = "Codeunit79100.";
  const startFile = (id: string) => ({ "active-mutant.txt": "NONE", "start-mutant.txt": id });

  test("a login-set id in start-mutant.txt is well formed with the switch on, and refused with it off", () => {
    const xs = [entry("M5|echo", startFile("M5"), ECHO), entry("M5|79100", startFile("M5"), CU)];
    expect(() => assertEntriesWellFormed(xs, ECHO, true, true)).not.toThrow();
    expect(() => assertEntriesWellFormed(xs, ECHO, true)).toThrow(/override/);
  });

  test("with the switch on, an id named in both files, or in the wrong group, is refused", () => {
    const both = [entry("M5|echo", { "active-mutant.txt": "M5", "start-mutant.txt": "M5" }, ECHO)];
    expect(() => assertEntriesWellFormed(both, ECHO, true, true)).toThrow(/start-mutant\.txt/);
    const wrong = [entry("M6|echo", startFile("M5"), ECHO)];
    expect(() => assertEntriesWellFormed(wrong, ECHO, true, true)).toThrow(/does not belong/);
  });

  test("with the switch on, a body id (start NONE or absent) is still well formed", () => {
    for (const r of [
      { "active-mutant.txt": "M7", "start-mutant.txt": "NONE" },
      { "active-mutant.txt": "M7" },
    ]) {
      const xs = [entry("M7|echo", r, ECHO), entry("M7|79100", r, CU)];
      expect(() => assertEntriesWellFormed(xs, ECHO, true, true)).not.toThrow();
    }
  });
});
