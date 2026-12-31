import { describe, expect, test } from "bun:test";
import {
  type DependencyPackage,
  type DependencyPackages,
  compareDependencyPackages,
  dependencyLines,
} from "../src/dependency-packages";
import {
  APPLICATION_APP_ID,
  type AppDependency,
  type AppInputs,
  type MicrosoftMode,
  appInputsOfAppJson,
  dependencyFingerprint,
} from "../src/digest-inputs";
import { CONTROL_APP_ID } from "../src/harness";
import { buildFakeAppWithEntries } from "./helpers/fake-app";

const TARGET = "11111111-1111-1111-1111-111111111111";
const LIB = "22222222-2222-2222-2222-222222222222";
const SUB = "33333333-3333-3333-3333-333333333333";
const TOOL = "44444444-4444-4444-4444-444444444444";
const MS = "55555555-5555-5555-5555-555555555555";
const RUNNER = "66666666-6666-6666-6666-666666666666";
const SYSTEM = "8874ed3a-0643-4247-9ced-7a7002f7135d";

interface Pkg {
  readonly id: string;
  readonly name: string;
  readonly publisher?: string;
  readonly version?: string;
  readonly needs?: readonly string[];
  /** Entry name to text; none: a package without source. */
  readonly al?: Readonly<Record<string, string>>;
  readonly builtAt?: string;
}
const publisherOf = (id: string) => (id === MS || id === RUNNER ? "Microsoft" : "Maker");
const pkg = (p: Pkg): Uint8Array =>
  new Uint8Array(
    buildFakeAppWithEntries({
      "NavxManifest.xml": `<?xml version="1.0" encoding="utf-8"?><Package xmlns="http://schemas.microsoft.com/navx/2015/manifest"><App Id="${p.id}" Name="${p.name}" Publisher="${p.publisher ?? publisherOf(p.id)}" Version="${p.version ?? "1.0.0.0"}" /><Dependencies>${(
        p.needs ?? []
      )
        .map(
          (id) =>
            `<Dependency Id="${id}" Name="n" Publisher="${publisherOf(id)}" MinVersion="1.0.0.0" />`,
        )
        .join("")}</Dependencies><Build Timestamp="${p.builtAt ?? "2026-01-01"}" /></Package>`,
      ...(p.al ?? {}),
    }),
  );
const inputs = (...ids: string[]): AppInputs =>
  appInputsOfAppJson({
    dependencies: ids.map((id) => ({
      id,
      name: "n",
      publisher: publisherOf(id),
      version: "1.0.0.0",
    })),
  });
const server = (controlNeeds: readonly string[] = []): MicrosoftMode => ({
  kind: "bytes",
  readSystem: async () => pkg({ id: SYSTEM, name: "System", publisher: "Microsoft" }),
  readControl: async () =>
    pkg({ id: CONTROL_APP_ID, name: "LethAL Control", publisher: "LethAL", needs: controlNeeds }),
  controlVersion: async () => "1.0.0.0",
  installed: async () => [{ version: "1.0.0.0" }],
});
const reader =
  (...all: readonly Pkg[]) =>
  async (d: AppDependency) =>
    all.filter((p) => p.id === d.id).map(pkg);

async function walk(o: {
  tests: AppInputs;
  app?: AppInputs;
  packages: readonly Pkg[];
  mode?: MicrosoftMode;
  zips?: Parameters<typeof dependencyFingerprint>[4];
}): Promise<DependencyPackages & { readonly fingerprint: string }> {
  let got: DependencyPackages | undefined;
  const fingerprint = await dependencyFingerprint(
    o.tests,
    reader(...o.packages),
    o.mode ?? { kind: "folder" },
    { id: TARGET, inputs: o.app ?? inputs() },
    o.zips,
    (p) => {
      got = p;
    },
  );
  if (got === undefined) throw new Error("the walk gave no packages");
  return { ...got, fingerprint };
}
const users = (p: DependencyPackages): Record<string, string> =>
  Object.fromEntries(p.packages.map((x) => [x.id, x.usedBy]));

describe("the packages the dependency walk names", () => {
  test("an app the control app, the tests and the app all need is the app's, in both modes", async () => {
    const o = {
      tests: inputs(LIB, TARGET, TOOL),
      app: inputs(LIB),
      packages: [
        { id: LIB, name: "Lib", needs: [SUB] },
        { id: SUB, name: "Sub" },
        { id: TOOL, name: "Tool" },
      ],
    };
    const want = { [LIB]: "app", [SUB]: "app", [TOOL]: "tests" };
    // The control app is walked first, so it is the first to meet LIB.
    const bc = await walk({ ...o, mode: server([LIB]) });
    expect(users(bc)).toEqual(want);
    expect(bc.appRead).toBe(true);
    expect(users(await walk(o))).toEqual(want);
  });

  test("an app only the control app needs, and System, get no row", async () => {
    const got = await walk({
      tests: inputs(LIB),
      packages: [
        { id: LIB, name: "Lib" },
        { id: RUNNER, name: "Runner" },
      ],
      mode: server([RUNNER]),
    });
    expect(users(got)).toEqual({ [LIB]: "tests" });
  });

  test("tests that do not depend on the app: the app's packages are not read", async () => {
    const got = await walk({
      tests: inputs(LIB),
      app: inputs(SUB),
      packages: [{ id: LIB, name: "Lib" }],
    });
    expect([got.appRead, users(got)]).toEqual([false, { [LIB]: "tests" }]);
  });

  test("several packages of one app: every version; a source hash only when all copies hold the same source", async () => {
    const two = async (one: string, other: string, version: string) =>
      (
        await walk({
          tests: inputs(LIB),
          packages: [
            { id: LIB, name: "Lib", version, al: { "src/A.al": one } },
            { id: LIB, name: "Lib", version: "1.0.0.0", al: { "src/A.al": other } },
          ],
        })
      ).packages;
    const lib = { id: LIB, name: "Lib", publisher: "Maker", usedBy: "tests" as const };
    expect(await two("a", "b", "2.0.0.0")).toEqual([{ ...lib, versions: ["1.0.0.0", "2.0.0.0"] }]);
    expect(await two("a", "b", "1.0.0.0")).toEqual([{ ...lib, versions: ["1.0.0.0"] }]);
    const [same] = await two("a", "a", "1.0.0.0");
    expect(same?.sourceSha256).toBeDefined();
  });

  test("a source zip gives its own version", async () => {
    const zips = async () => [
      { bytes: new Uint8Array([1]), inputs: inputs(), version: "28.4.0.0" },
    ];
    const zipped = await walk({ tests: inputs(MS), packages: [], zips });
    expect(zipped.packages[0]?.versions).toEqual(["28.4.0.0"]);
  });

  test("the declared mode does not read Microsoft's apps, so it gives no list", async () => {
    const o = { tests: inputs(LIB, MS), packages: [{ id: LIB, name: "Lib" }] };
    await expect(walk({ ...o, mode: { kind: "declared" } })).rejects.toThrow(
      "the walk gave no packages",
    );
  });

  test("a Microsoft package gets no source hash, another one does", async () => {
    const al = { "src/A.al": "a" };
    const got = await walk({
      tests: inputs(MS, LIB),
      packages: [
        { id: MS, name: "Base", al },
        { id: LIB, name: "Lib", al },
      ],
    });
    expect(got.packages.map((p) => [p.name, p.sourceSha256 !== undefined])).toEqual([
      ["Lib", true],
      ["Base", false],
    ]);
  });

  // Recorded with the code from before this change (/coord/handoff/PR-1016/pins.log): a stored run must still match.
  test("the fingerprint itself did not change, in every mode", async () => {
    const o = {
      tests: appInputsOfAppJson({
        application: "28.0.0.0",
        platform: "28.0.0.0",
        dependencies: [LIB, TARGET, MS].map((id) => ({
          id,
          name: "n",
          publisher: publisherOf(id),
          version: "1.0.0.0",
        })),
      }),
      app: inputs(SUB),
      packages: [
        { id: LIB, name: "Lib", al: { "src/A.al": "a" } },
        { id: SUB, name: "Sub" },
        { id: MS, name: "Base" },
        { id: APPLICATION_APP_ID, name: "Application", publisher: "Microsoft" },
      ],
    };
    const noBase = o.packages.filter((p) => p.id !== MS);
    const zips = async (d: AppDependency) =>
      d.id === MS ? [{ bytes: new Uint8Array([1]), inputs: inputs(), version: "1.0.0.0" }] : [];
    expect({
      bytes: (await walk({ ...o, mode: server([MS]) })).fingerprint,
      folder: (await walk(o)).fingerprint,
      zips: (await walk({ ...o, packages: noBase, zips })).fingerprint,
      declared: await dependencyFingerprint(
        o.tests,
        reader(...o.packages),
        { kind: "declared" },
        { id: TARGET, inputs: o.app },
      ),
    }).toEqual({
      bytes: "40c01e5c51aad12babdb89bb937fcc673218048e9489f5298da085321a49c792",
      folder: "b92430143ac0ffc0de5a183cf01c1b6ca995f7d3f3f51dbd388024706d1c6618",
      zips: "841cddea7703ff6571b2f1433bfdbda573e8356043caac5f10a22a772bb114bc",
      declared: "224a683c05c006527c4c3f17dd01b3205c5914c90e87cbfb36b1ec0eec5495f2",
    });
  });
});

const row = (o: Partial<DependencyPackage> = {}): DependencyPackage => ({
  id: LIB,
  name: "Lib",
  publisher: "Maker",
  versions: ["1.0.0.0"],
  usedBy: "app",
  sourceSha256: "s1",
  ...o,
});
const side = (...packages: DependencyPackage[]): DependencyPackages => ({
  appRead: true,
  packages,
});
const said = (a: DependencyPackages | undefined, b: DependencyPackages | undefined) =>
  dependencyLines(compareDependencyPackages(a, b));
const noSource = (o: Partial<DependencyPackage> = {}): DependencyPackage => {
  const { sourceSha256: _, ...rest } = row(o);
  return rest;
};

describe("what the merged report says", () => {
  test("equal packages: nothing", () => {
    expect(said(side(row()), side(row()))).toEqual([]);
  });

  test("another version is named once, with who needs it", () => {
    const lines = said(side(row({ usedBy: "tests" })), side(row({ versions: ["1.1.0.0"] })));
    expect(lines[0]).toBe(
      'dependency package "Lib" by Maker (needed by the app): al-runner 1.0.0.0, BC 1.1.0.0',
    );
    expect(lines[1]).toContain("was not checked with the other");
    expect(lines).toHaveLength(2);
  });

  test("other code at the same version is named; the same code built at another time is not", async () => {
    const at = (body: string, builtAt: string, name = "src/A.al") =>
      walk({
        tests: inputs(LIB, TARGET),
        packages: [{ id: LIB, name: "Lib", al: { [name]: body }, builtAt }],
      });
    const one = await at("exit(1)", "2026-01-01");
    const later = await at("exit(1)", "2026-02-02");
    expect(later.fingerprint).not.toBe(one.fingerprint);
    expect(said(one, later)).toEqual([]);
    expect(said(one, await at("exit(1)", "2026-01-01", "src/B%20C.al"))).toEqual([]);
    expect(said(one, await at("exit(2)", "2026-01-01"))[0]).toContain(
      "the same version 1.0.0.0, but other AL source",
    );
  });

  test("two files with the same content count twice", async () => {
    const of = (al: Record<string, string>) =>
      walk({ tests: inputs(LIB, TARGET), packages: [{ id: LIB, name: "Lib", al }] });
    const lines = said(await of({ "A.al": "x", "B.al": "x" }), await of({ "A.al": "x" }));
    expect(lines[0]).toContain("but other AL source");
  });

  test("one side without source: it could not be compared, never equal", () => {
    for (const [a, b] of [
      [noSource(), row()],
      [row(), noSource()],
      [noSource(), noSource()],
    ] as const) {
      const lines = said(side(a), side(b));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("could not be compared, because a package holds no source that");
    }
  });

  test("needed on one side only: says which, and what can cause it", () => {
    expect(said(side(row()), side())[0]).toContain("only the al-runner run needed it (1.0.0.0)");
    expect(said(side(), side(row()))[0]).toContain("only the BC run needed it (1.0.0.0)");
    expect(said(side(), side(row()))[0]).toContain("another version of a package that needs it");
  });

  test("a version that is none is not known: never the same, even when equal, and never another major", () => {
    for (const none of ["$(app_currentVersion)", ""]) {
      const ms = (v: string) => side(noSource({ publisher: "Microsoft", versions: [v] }));
      for (const [a, b] of [
        [none, "28.4.0.0"],
        ["28.4.0.0", none],
        [none, none],
      ] as const) {
        expect(said(ms(a), ms(b))).toEqual([
          "dependency packages: Microsoft's packages, compared by version only: 1 package whose version is not known",
        ]);
      }
      expect(said(side(row({ versions: [none] })), side(row({ versions: [none] })))[0]).toContain(
        "the version that ran is not known",
      );
    }
  });

  test("an old package beside the right one in al-runner's folders is not another major", () => {
    const ms = (...versions: string[]) => side(noSource({ publisher: "Microsoft", versions }));
    const lines = said(ms("27.5.0.0", "28.4.0.0"), ms("28.4.0.0"));
    expect(lines[0]).toContain("al-runner 27.5.0.0 or 28.4.0.0, BC 28.4.0.0");
    expect(lines[0]).not.toContain("ANOTHER BC MAJOR");
    expect(said(ms("26.0.0.0", "27.5.0.0"), ms("28.4.0.0"))[0]).toContain("ANOTHER BC MAJOR");
  });

  test("several versions on al-runner are all named", () => {
    const lines = said(side(noSource({ versions: ["1.0.0.0", "2.0.0.0"] })), side(row()));
    expect(lines[0]).toContain("al-runner 1.0.0.0 or 2.0.0.0, BC 1.0.0.0");
    expect(lines[0]).toContain("al-runner had more than one");
  });

  test("Microsoft: one line, by version only, another major first; every one in the JSON", () => {
    const ms = (id: string, name: string, v: string) =>
      noSource({ id, name, publisher: "Microsoft", versions: [v] });
    const a = side(ms(MS, "Base", "28.4.0.0"), ms(SUB, "Any", "28.4.0.0"));
    expect(said(a, a)).toEqual([]);
    const minor = side(ms(MS, "Base", "28.5.0.0"), ms(SUB, "Any", "28.5.0.0"));
    expect(said(a, minor)[0]).toStartWith("dependency packages: Microsoft's packages, compared by");
    const major = side(ms(MS, "Base", "29.0.0.0"), ms(SUB, "Any", "28.5.0.0"));
    const lines = said(a, major);
    expect(lines[0]).toStartWith("dependency packages: ANOTHER BC MAJOR VERSION.");
    expect(lines[0]).toContain("2 packages with another version (Base: al-runner 28.4.0.0, BC 29");
    expect(lines).toHaveLength(2);
    expect(
      compareDependencyPackages(a, major)
        .differences.map((d) => d.name)
        .sort(),
    ).toEqual(["Any", "Base"]);
  });

  test("a report without the packages: not known, named by side, and nothing else", () => {
    expect(said(undefined, side(row()))).toEqual([
      "dependency packages: not known whether they differ, because the al-runner run does not say which it used",
    ]);
    expect(said(side(row()), undefined)[0]).toContain("because the BC run does not say");
    expect(said(undefined, undefined)[0]).toContain("the al-runner run and the BC run");
  });

  test("tests that do not depend on the app: not known for the app, never none", () => {
    expect(said({ appRead: false, packages: [] }, side())).toEqual([
      "dependency packages: not known for the app itself in the al-runner run, because its test app does not depend on it",
    ]);
  });
});
