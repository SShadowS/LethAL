import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  DependencyUnreadableError,
  type MicrosoftMode,
  type NotCompared,
  appInputsOfAppJson,
  dependencyFingerprint,
  describeNotCompared,
  packageContentDigest,
} from "../src/digest-inputs";
import type { InstalledPackage } from "../src/harness";
import { fakeMicrosoftMode } from "./helpers/microsoft-mode";
import {
  type ManifestOptions,
  manifestOf,
  navxPackage,
  navxWrap,
  zipOf,
} from "./helpers/navx-package";

// R1582: BC writes a package without AL source anew at each download. INVENTED packages: the shapes are those measured on bc3.
const DEP = "22222222-2222-2222-2222-222222222222";
const FILE_1 = "aaaaaaaa-0000-4000-8000-000000000001";
const FILE_2 = "aaaaaaaa-0000-4000-8000-000000000002";
const T1 = "2026-12-31T16:48:06.2233940+00:00";
const T2 = "2026-12-31T16:48:07.1134473+00:00";

interface Served extends ManifestOptions {
  /** Which download: another header id, other entry times. */
  readonly download?: number;
  readonly symbols?: string;
  readonly al?: string;
}
const entries = (o: Served) =>
  [
    [
      "NavxManifest.xml",
      manifestOf({ timestamp: T1, ...o, id: DEP, name: "Dep", version: "1.0.0.0" }),
    ],
    ["SymbolReference.json", o.symbols ?? "{}"],
    ...(o.al !== undefined ? [["src/Dep.al", o.al] as const] : []),
  ] as const;
const served = (o: Served = {}) =>
  new Uint8Array(navxPackage({ id: o.download ?? 1, time: o.download ?? 1, entries: entries(o) }));

const sha = (s: string | Uint8Array) => createHash("sha256").update(s).digest("hex");
const row = (packageId?: string): InstalledPackage => ({
  version: "1.0.0.0",
  ...(packageId !== undefined ? { packageId } : {}),
});
// The manifests name one more dependency, so that id is served as an app of its own.
const OTHER = "99999999-8888-7777-6666-555555555555";
const other = new Uint8Array(
  navxPackage({
    entries: [
      [
        "NavxManifest.xml",
        `<?xml version="1.0" encoding="utf-8"?><Package xmlns="http://schemas.microsoft.com/navx/2015/manifest"><App Id="${OTHER}" Name="Other" Publisher="Invented" Version="1.0.0.0" /></Package>`,
      ],
      ["src/Other.al", "// other"],
    ],
  }),
);

async function walk(
  pkg: Uint8Array,
  installed: InstalledPackage = row(FILE_1),
  mode?: MicrosoftMode,
): Promise<{ fp: string; notCompared: readonly NotCompared[] }> {
  const base = fakeMicrosoftMode();
  if (base.kind !== "bytes") throw new Error("fakeMicrosoftMode is not bytes mode");
  let notCompared: readonly NotCompared[] = [];
  const fp = await dependencyFingerprint(
    appInputsOfAppJson({
      dependencies: [{ id: DEP, name: "Dep", publisher: "Invented", version: "1.0.0.0" }],
    }),
    async (d) => [d.id === DEP ? pkg : other],
    mode ?? { ...base, installed: async (id) => [id === DEP ? installed : row()] },
    undefined,
    undefined,
    undefined,
    (n) => {
      notCompared = n;
    },
  );
  return { fp, notCompared };
}

describe("R1582: a dependency without AL source on a BC server", () => {
  test("two downloads of one build are the same", async () => {
    const [a, b] = [served({ download: 1 }), served({ download: 2 })];
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(false);
    const [x, y] = [await walk(a), await walk(b)];
    expect(x.fp).toBe(y.fp);
    expect([x.notCompared, y.notCompared]).toEqual([[], []]);
  });

  test("another build time alone is a change: a rebuild that changed only a procedure's body", async () => {
    expect((await walk(served({ timestamp: T2 }))).fp).not.toBe((await walk(served())).fp);
  });

  test("another installed package id alone is a change", async () => {
    expect((await walk(served(), row(FILE_2))).fp).not.toBe((await walk(served())).fp);
  });

  test("other symbols alone are a change", async () => {
    // The same length, so only the entry's text can show it.
    expect((await walk(served({ symbols: "[]" }))).fp).not.toBe((await walk(served())).fp);
  });

  test("the package id's letter case is no change", async () => {
    expect((await walk(served(), row(FILE_1.toUpperCase()))).fp).toBe((await walk(served())).fp);
  });

  // Each of these keeps the raw bytes, so two downloads differ, and says why.
  const NO_TIME = "no usable build time";
  const NO_ID = "no usable package id";
  const RAW: readonly (readonly [string, Served, InstalledPackage, string])[] = [
    ["an empty <Build />", { build: "<Build />" }, row(FILE_1), NO_TIME],
    ["no <Build> element", { build: "" }, row(FILE_1), NO_TIME],
    ["an empty Timestamp", { timestamp: "" }, row(FILE_1), NO_TIME],
    ["a Timestamp that is a date only", { timestamp: "2026-12-31" }, row(FILE_1), NO_TIME],
    ["a placeholder Timestamp", { timestamp: "0001-01-01T00:00:00Z" }, row(FILE_1), NO_TIME],
    ["two <Build> elements", { extra: `<Build Timestamp="${T1}" />` }, row(FILE_1), NO_TIME],
    ["a row without a package id", {}, row(), NO_ID],
    ["a package id of zeros", {}, row("00000000-0000-0000-0000-000000000000"), NO_ID],
    ["a package id that is no GUID", {}, row("1"), NO_ID],
  ];
  for (const [label, o, installed, why] of RAW) {
    test(`${label}: not comparable, so two downloads differ and the package is named`, async () => {
      const a = await walk(served({ ...o, download: 1 }), installed);
      const b = await walk(served({ ...o, download: 2 }), installed);
      expect(a.fp).not.toBe(b.fp);
      expect(b.notCompared).toHaveLength(1);
      const text = describeNotCompared(b.notCompared, a.notCompared);
      expect(text).toContain(`"Dep" (${DEP})`);
      expect(text).toContain(why);
    });
  }

  test("a header of another shape (a signature after the zip) keeps the raw bytes", async () => {
    const signed = (download: number) =>
      new Uint8Array(
        Buffer.concat([navxWrap(zipOf({ entries: entries({}) }), download), Buffer.from("SIGN")]),
      );
    const [a, b] = [await walk(signed(1)), await walk(signed(2))];
    expect(a.fp).not.toBe(b.fp);
    expect(describeNotCompared(b.notCompared, a.notCompared)).toContain(
      "signed or has an unknown shape",
    );
  });

  test("a Ready-to-Run wrapper and a package with an unreadable entry keep the raw bytes, named", async () => {
    const wrapper = (id: number) =>
      new Uint8Array(
        navxPackage({
          id,
          entries: [
            ["readytorunappmanifest.json", JSON.stringify({ EmbeddedAppId: DEP })],
            ["Dep.app", Buffer.from(served())],
          ],
        }),
      );
    const twice = (id: number) =>
      new Uint8Array(
        navxPackage({ id, entries: [...entries({}), ["SymbolReference.json", "again"]] }),
      );
    for (const [make, why] of [
      [wrapper, "Ready-to-Run"],
      [twice, "duplicate zip entry name"],
    ] as const) {
      const [a, b] = [await walk(make(1)), await walk(make(2))];
      expect(a.fp).not.toBe(b.fp);
      expect(describeNotCompared(b.notCompared, a.notCompared)).toContain(why);
    }
  });

  test("a package that moves between the two forms is a change", async () => {
    expect((await walk(served(), row())).fp).not.toBe((await walk(served())).fp);
  });

  test("a package WITH source keeps its raw bytes, and is not named", async () => {
    const [a, b] = [1, 2].map((download) => served({ al: "// source", download }));
    if (a === undefined || b === undefined) throw new Error("unreachable");
    const [x, y] = [await walk(a), await walk(b)];
    expect(x.fp).not.toBe(y.fp);
    expect(y.notCompared).toEqual([]);
    // The line is the raw sha256, as before R1582: no installed package id moves it.
    expect((await walk(a, row(FILE_2))).fp).toBe(x.fp);
    const base = fakeMicrosoftMode();
    const system = base.kind === "bytes" ? await base.readSystem() : undefined;
    if (!(system instanceof Uint8Array)) throw new Error("the fake serves no System package");
    const lines = [
      `P content c1:${packageContentDigest(Buffer.from(system), "System")}`,
      `X ${DEP} ${sha(a)}`,
      `X ${OTHER} ${sha(other)}`,
    ];
    expect(x.fp).toBe(sha(lines.sort().join("\n")));
  });

  test("al-runner's folder mode keeps the raw bytes of a package without source", async () => {
    const folder: MicrosoftMode = { kind: "folder" };
    const [x, y] = [
      await walk(served({ download: 1 }), row(), folder),
      await walk(served({ download: 2 }), row(), folder),
    ];
    expect(x.fp).not.toBe(y.fp);
    expect(y.notCompared).toEqual([]);
    const lines = [
      "K folder",
      `X ${DEP} ${sha(served({ download: 1 }))}`,
      `X ${OTHER} ${sha(other)}`,
    ];
    expect(x.fp).toBe(sha(lines.sort().join("\n")));
  });

  test("a failed read of the installed row stays an error, never a raw line", async () => {
    const base = fakeMicrosoftMode();
    if (base.kind !== "bytes") throw new Error("fakeMicrosoftMode is not bytes mode");
    for (const rows of [async () => Promise.reject(new Error("HTTP 500")), async () => []]) {
      await expect(walk(served(), row(), { ...base, installed: rows })).rejects.toBeInstanceOf(
        DependencyUnreadableError,
      );
    }
    await expect(
      walk(served(), row(), { ...base, installed: async () => [row(FILE_1), row(FILE_1)] }),
    ).rejects.toBeInstanceOf(DependencyUnreadableError);
  });

  test("describeNotCompared names only the packages whose bytes moved", () => {
    const p = (name: string, sha256: string): NotCompared => ({ id: name, name, why: "w", sha256 });
    expect(describeNotCompared([p("a", "1")], [p("a", "1")])).toBeUndefined();
    const text = describeNotCompared([p("a", "1"), p("b", "3")], [p("a", "1"), p("b", "2")]);
    expect(text).toContain('"b" (b): w');
    expect(text).not.toContain('"a"');
  });
});
