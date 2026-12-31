import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runIdentityOrdinals, writeInstrumentedProject } from "@lethal/schemata";
import type { MutantManifestEntry } from "@lethal/schemata";
import { readTargetSource } from "../src/baseline-snapshot";
import { DiscoveredPathError, isEnumeratedAl } from "../src/line-filter";
import {
  SLIM_OPTIONS,
  generateMutationSet,
  identityOrdinalsOf,
  operatorTiers,
  planArtifacts,
} from "../src/orchestrator";
import { identityKeyOf, serializeKey } from "../src/selection";
import { removeScratchDir } from "./helpers/scratch";

/**
 * R421: discovered paths are normalised to `/` ONCE, at discovery, so a project gives the same
 * file order, mutant ids, batches and manifest on Windows as on Linux.
 *
 * Each case runs `generateMutationSet` twice over one source snapshot: keyed with `/` (as Linux's
 * readdir gives it), and keyed with `\` with `platform: "win32"`, which simulates Bun's readdir on
 * Windows. The platform is needed because off win32 a `\` in a file name is refused (Task 1a).
 * Snapshots only, so these run on every host.
 */

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) removeScratchDir(d);
});

async function tempDir(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "lethal-r421-"));
  dirs.push(d);
  return d;
}

/** Three mutants per file: `empty-block`, `conditional-boundary`, `return-value` (M-a1). */
const body = (kind: string, id: number, name: string): string => `${kind} ${id} "${name}"
{
    procedure Pick(Value: Integer): Integer
    begin
        if Value > 10 then
            exit(1);
        exit(0);
    end;
}
`;

const APP_JSON = JSON.stringify({
  id: "11111111-2222-3333-4444-555555555555",
  name: "p",
  publisher: "p",
  version: "1.0.0.0",
  idRanges: [{ from: 79000, to: 79199 }],
  runtime: "13.0",
});

const SELECTOR_IDS = { selectorId: 79849, controlId: 79848, tableId: 79847 };
const ARTIFACT_ID = "0123456789abcdef0123456789abcdef";

/** `files` keyed with `/`, plus `app.json`; `sep` "\\" re-keys every `.al` path with `\`. */
function snapshotOf(files: Record<string, string>, sep: "/" | "\\"): Map<string, Buffer> {
  const snap = new Map<string, Buffer>();
  for (const [p, s] of Object.entries(files)) snap.set(p.replaceAll("/", sep), Buffer.from(s));
  snap.set("app.json", Buffer.from(APP_JSON));
  return snap;
}

/** Generates both forms over one empty project dir (the snapshot is the source). */
async function bothForms(files: Record<string, string>) {
  const projectDir = await tempDir();
  // PR-209: the counts and batch plans pinned below are the OLD default set's (`--profile slim`);
  // the claim is that the path form changes nothing, which no operator affects.
  const slash = await generateMutationSet(projectDir, {
    ...SLIM_OPTIONS,
    source: snapshotOf(files, "/"),
  });
  const back = await generateMutationSet(projectDir, {
    ...SLIM_OPTIONS,
    source: snapshotOf(files, "\\"),
    // Simulates Bun's readdir on Windows.
    platform: "win32",
  });
  return { slash, back };
}

async function manifestOf(
  files: Parameters<typeof writeInstrumentedProject>[0]["files"],
  // R307: identity ordinals are numbered once over the whole run, so a batch takes them from
  // every file of the run, as the orchestrator does.
  runFiles: Parameters<typeof writeInstrumentedProject>[0]["files"] = files,
): Promise<Buffer> {
  const targetDir = await tempDir();
  await writeInstrumentedProject({
    targetDir,
    files,
    identityOrdinals: runIdentityOrdinals(runFiles, operatorTiers),
    selectorIds: SELECTOR_IDS,
    artifactId: ARTIFACT_ID,
    targetAppId: "11111111-2222-3333-4444-555555555555",
    operatorTiers,
  });
  return readFile(join(targetDir, "mutant-manifest.json"));
}

const FOO_FOOBAR = {
  "src/Foo/A.Table.al": body("table", 79100, "Twin"),
  "src/FooBar.Codeunit.al": body("codeunit", 79100, "Twin"),
  "src/Zed.Codeunit.al": body("codeunit", 79101, "Zed"),
};

test("1. subfolder order is pinned: `src/Foo/A` before `src/FooBar` in both separator forms", async () => {
  const { slash, back } = await bothForms(FOO_FOOBAR);
  const expected = ["src/Foo/A.Table.al", "src/FooBar.Codeunit.al", "src/Zed.Codeunit.al"];
  for (const set of [slash, back]) {
    const paths = set.files.map((f) => f.path);
    expect(paths).toEqual(expected);
    expect(paths.some((p) => p.includes("\\"))).toBe(false);
  }
});

test("2. the manifest of the `\\` form uses `/`, numbers `src/Foo/A` first, and equals the `/` form byte for byte", async () => {
  const { slash, back } = await bothForms(FOO_FOOBAR);
  const backBytes = await manifestOf(back.files);
  const manifest = JSON.parse(backBytes.toString("utf8")) as {
    mutants: readonly MutantManifestEntry[];
  };
  expect(manifest.mutants.length).toBe(9);
  for (const m of manifest.mutants) expect(m.file.includes("\\")).toBe(false);
  const first = manifest.mutants
    .filter((m) => ["M0001", "M0002", "M0003"].includes(m.mutantId))
    .map((m) => m.file);
  expect(first).toEqual(["src/Foo/A.Table.al", "src/Foo/A.Table.al", "src/Foo/A.Table.al"]);
  const slashBytes = await manifestOf(slash.files);
  expect(backBytes.toString("utf8")).toBe(slashBytes.toString("utf8"));
});

test("3. batching keeps identity: the twin in `src/Foo0` shares a batch with `src/Foo/A` and gets ordinal 1 in both forms", async () => {
  const { slash, back } = await bothForms({
    "src/Foo/A.Table.al": body("table", 79100, "Twin"),
    "src/Foo0.Codeunit.al": body("codeunit", 79100, "Twin"),
    "src/FooBar.Codeunit.al": body("codeunit", 79101, "Other"),
  });
  const keysOf = async (files: typeof slash.files) => {
    const batches = planArtifacts(files, { maxGuardsPerBatch: 6 });
    expect(batches.map((b) => b.map((f) => f.path))).toEqual([
      ["src/Foo/A.Table.al", "src/Foo0.Codeunit.al"],
      ["src/FooBar.Codeunit.al"],
    ]);
    const rows: Array<{ file: string; ordinal: number; key: string }> = [];
    for (const batch of batches) {
      const manifest = JSON.parse((await manifestOf(batch, files)).toString("utf8")) as {
        mutants: readonly MutantManifestEntry[];
      };
      for (const m of manifest.mutants) {
        rows.push({
          file: m.file,
          ordinal: m.identityOrdinal ?? 0,
          key: serializeKey(identityKeyOf(m)),
        });
      }
    }
    return rows;
  };
  const slashRows = await keysOf(slash.files);
  const backRows = await keysOf(back.files);
  const foo0 = backRows.filter((r) => r.file === "src/Foo0.Codeunit.al");
  expect(foo0.map((r) => r.ordinal)).toEqual([1, 1, 1]);
  expect(backRows).toEqual(slashRows);
});

test("4. CONTROL, green before and after: orders that do not depend on the separator stay put in both forms", async () => {
  const a = await bothForms({
    "src/Foo/A.Table.al": body("table", 79100, "Twin"),
    "src/Foo.Codeunit.al": body("codeunit", 79100, "Twin"),
  });
  for (const set of [a.slash, a.back]) {
    expect(set.files.map((f) => f.path.replaceAll("\\", "/"))).toEqual([
      "src/Foo.Codeunit.al",
      "src/Foo/A.Table.al",
    ]);
  }
  const b = await bothForms({
    "src/foo/a.table.al": body("table", 79100, "Twin"),
    "src/foobar.codeunit.al": body("codeunit", 79100, "Twin"),
  });
  for (const set of [b.slash, b.back]) {
    expect(set.files.map((f) => f.path.replaceAll("\\", "/"))).toEqual([
      "src/foo/a.table.al",
      "src/foobar.codeunit.al",
    ]);
  }
});

test("5. sandbox-data's manifest is byte-identical from a `\\`-keyed snapshot and from the plain readdir", async () => {
  const fixtureDir = join(import.meta.dir, "../../../fixtures/sandbox-data");
  const snap = await readTargetSource(fixtureDir);
  const back = new Map<string, Buffer>();
  for (const [k, v] of snap) back.set(k.replaceAll("/", "\\"), v);
  const hashOf = async (set: Awaited<ReturnType<typeof generateMutationSet>>) => {
    const targetDir = await tempDir();
    await writeInstrumentedProject({
      targetDir,
      files: set.files,
      identityOrdinals: identityOrdinalsOf(set),
      selectorIds: { selectorId: 60000, controlId: 60001, tableId: 60002 },
      artifactId: ARTIFACT_ID,
      targetAppId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      operatorTiers,
    });
    const bytes = await readFile(join(targetDir, "mutant-manifest.json"));
    return createHash("sha256").update(bytes).digest("hex");
  };
  // R281 re-pinned (was b754095f...588e): one mutant gained `run-trigger-skipped-delete`.
  // R-457 re-pinned (was 5e997a85...5e4e): seven mutants gained `run-trigger-forced`.
  // R254 re-pinned (was db3667dd...a82f): the reportextension arm is instrumented, ids move +15.
  // R459 re-pinned (was b1d589cd...5e21): provenance only, every `flip-boolean-literal` entry's
  // operatorVersion 1.0.0 -> 1.1.0; sites, tags and ids unchanged.
  // R474 re-pinned (was 105d129b...b83f): every entry gains `memberHash`, the only change.
  // R477 re-pinned (was db5aef54...b4e7): provenance only, `validate-to-assign` 1.1.0 -> 1.2.0.
  // R276 re-pinned (was 59942c7a...4e81): `gapId` values only (a gap's line span and LF text are
  // hashed instead of its byte offsets and raw text); sites, ids and every other field unchanged.
  // R-463: re-recorded for R-463's DataBandExt arm, ruling orchestrator 2026-10-09 (was
  // c83bdd08...23eb); 4 new arm entries, ids +4 after DataBandExt, proven in id-shift-proof.txt.
  // R731: toggle-blank-string's operatorVersion 1.1.0 is the only change (was dc2c1f19...da48).
  // R752: toggle-blank-string's operatorVersion 1.1.1 is the only change (was a7dba8bc...0835).
  // R855 re-pinned (was cf442b39...3d4): swap-call-arguments operatorVersion 1.1.0, plus new delete-* mutants.
  // R926: every statement-grain entry gains `reachLine` (was bc2c6465...83bc).
  // R983: 6 comparison blank toggles gain `equivalenceRisk`, the only change (was 80056228...d41c).
  // R976: the 106 `empty-block` entries gain `reachLine`, the only change (was 5dd124ad...a9fb).
  // R984: 2 comparison `shift-integer` entries gain `equivalenceRisk`, the only change (was 5cadd234...f28a).
  // R985: toggle-blank-temporal 2.0.0 and its 17540102D texts, the only change (was 0f9af9e9...7242).
  // PR-586 (R1290): every entry with a `reachLine` gains `bcReachLine`, the only change (was c6df40c4...b7ca; the same
  // manifest per-file-refusal.test.ts pins, checked there with `bcReachLine` stripped back to it).
  // PR-588: call/foreach/exit joined the measured list (was 83655a6d...).
  // R14: `ClassifyLevel`'s `empty-block` astHash, the only change (was d67ffd90...e669).
  // R1521: `memberHash` holds where the member stands, the only change (was 97edace5...9e41).
  // R1564: two deleted `SetLoadFields` gain `equivalenceRisk`, the only change (was 083adc88...94f7).
  const pinned = "03d42a6fcbd42224f54d481242ddc349a27603af84289a94a72369c8d492fbfe";
  // PR-209: `pinned` is the OLD default set's hash (`--profile slim`).
  expect(
    await hashOf(await generateMutationSet(fixtureDir, { ...SLIM_OPTIONS, emit: () => {} })),
  ).toBe(pinned);
  expect(
    await hashOf(
      await generateMutationSet(fixtureDir, {
        ...SLIM_OPTIONS,
        source: back,
        platform: "win32",
        emit: () => {},
      }),
    ),
  ).toBe(pinned);
});

test("6. two discovered names that are one path once `\\` reads as `/` are refused by name", async () => {
  const projectDir = await tempDir();
  const source = new Map<string, Buffer>([
    ["src\\A.Codeunit.al", Buffer.from(body("codeunit", 79100, "A"))],
    ["src/A.Codeunit.al", Buffer.from(body("codeunit", 79100, "A"))],
    ["app.json", Buffer.from(APP_JSON)],
  ]);
  let err: unknown;
  try {
    await generateMutationSet(projectDir, { source, platform: "win32" });
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(DiscoveredPathError);
  if (!(err instanceof DiscoveredPathError)) return;
  expect(err.paths).toEqual(["src/A.Codeunit.al", "src\\A.Codeunit.al"]);
  expect(err.message).toBe(
    'two discovered files have the same path once "\\" is read as "/": "src/A.Codeunit.al" and "src\\A.Codeunit.al". Refusing rather than reading one of them and dropping the other.',
  );
});

/** Task 1a's refusal text for a raw name holding a literal `\`, on `platform`. */
const backslashRefusal = (raw: string, platform: string): string =>
  `cannot use the file "${raw}": its name contains a backslash. On ${platform} a backslash is an ordinary file-name character, but LethAL writes every path with "/", so this file would be recorded as "${raw.replaceAll("\\", "/")}", which does not exist, and its batch would not compile. Rename the file.`;

test("7. off win32 a literal `\\` in a file name is refused by name", async () => {
  const projectDir = await tempDir();
  const source = new Map<string, Buffer>([
    ["src/a\\b.Codeunit.al", Buffer.from(body("codeunit", 79100, "B"))],
    ["src/Zed.Codeunit.al", Buffer.from(body("codeunit", 79101, "Zed"))],
    ["app.json", Buffer.from(APP_JSON)],
  ]);
  let err: unknown;
  try {
    await generateMutationSet(projectDir, { source, platform: "linux" });
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(DiscoveredPathError);
  if (!(err instanceof DiscoveredPathError)) return;
  expect(err.paths).toEqual(["src/a\\b.Codeunit.al"]);
  expect(err.message).toBe(
    'cannot use the file "src/a\\b.Codeunit.al": its name contains a backslash. On linux a backslash is an ordinary file-name character, but LethAL writes every path with "/", so this file would be recorded as "src/a/b.Codeunit.al", which does not exist, and its batch would not compile. Rename the file.',
  );
});

test("8. on win32 the same snapshot is accepted, the `\\` read as a separator", async () => {
  const projectDir = await tempDir();
  const source = new Map<string, Buffer>([
    ["src/a\\b.Codeunit.al", Buffer.from(body("codeunit", 79100, "B"))],
    ["src/Zed.Codeunit.al", Buffer.from(body("codeunit", 79101, "Zed"))],
    ["app.json", Buffer.from(APP_JSON)],
  ]);
  const set = await generateMutationSet(projectDir, { source, platform: "win32" });
  expect(set.files.map((f) => f.path)).toEqual(["src/Zed.Codeunit.al", "src/a/b.Codeunit.al"]);
});

test("8a. isEnumeratedAl reads a name by the GIVEN platform's rules, not the host's", () => {
  // Off win32 `\` is a file-name character: `x\MutationFoo...` is one name, not a generated file.
  expect(isEnumeratedAl("src/x\\MutationFoo.Codeunit.al", "linux")).toBe(true);
  expect(isEnumeratedAl("src/x\\MutationFoo.Codeunit.al", "darwin")).toBe(true);
  // On win32 `\` is a separator, so the same name IS a generated `MutationFoo` file.
  expect(isEnumeratedAl("src/x\\MutationFoo.Codeunit.al", "win32")).toBe(false);
  expect(isEnumeratedAl("src\\MutationFoo.Codeunit.al", "win32")).toBe(false);
  // Separator-independent cases agree on both.
  for (const platform of ["linux", "win32"] as const) {
    expect(isEnumeratedAl("src/MutationFoo.Codeunit.al", platform)).toBe(false);
    expect(isEnumeratedAl("src/Foo.Codeunit.al", platform)).toBe(true);
    expect(isEnumeratedAl("src/Foo.txt", platform)).toBe(false);
  }
});

test("8b. off win32 a `\\` name whose part after the `\\` starts with `Mutation` is refused, not skipped as a generated file", async () => {
  const projectDir = await tempDir();
  const source = new Map<string, Buffer>([
    ["src/x\\MutationFoo.Codeunit.al", Buffer.from(body("codeunit", 79100, "B"))],
    ["src/Zed.Codeunit.al", Buffer.from(body("codeunit", 79101, "Zed"))],
    ["app.json", Buffer.from(APP_JSON)],
  ]);
  let err: unknown;
  try {
    await generateMutationSet(projectDir, { source, platform: "linux" });
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(DiscoveredPathError);
  if (!(err instanceof DiscoveredPathError)) return;
  expect(err.paths).toEqual(["src/x\\MutationFoo.Codeunit.al"]);
  expect(err.message).toBe(backslashRefusal("src/x\\MutationFoo.Codeunit.al", "linux"));
});

test.skipIf(process.platform === "win32")(
  "9. on a real POSIX disk, with no platform option, a file named `src/a\\b.Codeunit.al` is refused by name",
  async () => {
    const projectDir = await tempDir();
    await mkdir(join(projectDir, "src"), { recursive: true });
    await writeFile(join(projectDir, "app.json"), APP_JSON);
    await writeFile(join(projectDir, "src", "a\\b.Codeunit.al"), body("codeunit", 79100, "B"));
    await writeFile(join(projectDir, "src", "Zed.Codeunit.al"), body("codeunit", 79101, "Zed"));
    let err: unknown;
    try {
      await generateMutationSet(projectDir);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(DiscoveredPathError);
    if (!(err instanceof DiscoveredPathError)) return;
    expect(err.paths).toEqual(["src/a\\b.Codeunit.al"]);
    expect(err.message).toBe(backslashRefusal("src/a\\b.Codeunit.al", process.platform));
  },
);
