// R1360 (PR-704): a plain copy of a gated build (no `.gated` beside it, no `dotnet-sidecar/`, as PR-685's
// itest requires) is admitted by the `.gated` of the folder it was copied from, read in place, when the
// bytes are identical and that `.gated` names them. Every other case is refused by name.
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AlRunnerV3UngatedBuildError,
  V3_GATED_FROM_ENV,
  checkGated,
} from "../src/al-runner-v3-pin";
import { type GatedBuildEntry, resetAdoptedV3Pins } from "../src/al-runner-v3-pins";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const V = "al-runner 3.0.0-alpha.99 (fff001360)";
const gatedText = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ version: V, binarySha256: sha("bin"), lethalCommit: "a".repeat(40), ...over });

let root = "";
afterEach(async () => {
  resetAdoptedV3Pins();
  delete process.env[V3_GATED_FROM_ENV];
  if (root !== "") await rm(root, { recursive: true, force: true });
  root = "";
});

/** A source build folder and a plain copy folder; returns their paths. */
async function setup(opts: {
  readonly copyBytes?: string;
  readonly sourceBytes?: string | null;
  readonly sourceGated?: string | null;
}): Promise<{ copy: string; source: string }> {
  root = await mkdtemp(join(tmpdir(), "lethal-r1360-"));
  const source = join(root, "build");
  const copyDir = join(root, "copy");
  await mkdir(source);
  await mkdir(copyDir);
  const copy = join(copyDir, "al-runner");
  await writeFile(copy, opts.copyBytes ?? "bin");
  if (opts.sourceBytes !== null)
    await writeFile(join(source, "al-runner"), opts.sourceBytes ?? "bin");
  if (opts.sourceGated !== null)
    await writeFile(join(source, ".gated"), opts.sourceGated ?? gatedText());
  return { copy, source };
}

const refusal = async (p: Promise<unknown>, text: string) => {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(AlRunnerV3UngatedBuildError);
  expect(String((err as Error).message)).toContain(text);
};

describe("R1360: a plain copy names the gated folder it was copied from", () => {
  test("a byte-identical copy is admitted, by the option and by the env, and nothing is copied", async () => {
    const { copy, source } = await setup({});
    const g = await checkGated(copy, V, { gatedFrom: source });
    expect(g.binarySha256).toBe(sha("bin"));
    expect(g.version).toBe(V);
    process.env[V3_GATED_FROM_ENV] = source;
    expect((await checkGated(copy, V)).binarySha256).toBe(sha("bin"));
    expect(existsSync(join(root, "copy", ".gated"))).toBe(false);
  });

  test("a copy whose bytes differ from the source's al-runner is refused by name", async () => {
    const { copy, source } = await setup({ copyBytes: "other" });
    await refusal(checkGated(copy, V, { gatedFrom: source }), "holds a different binary");
  });

  test("a source .gated naming another sha256 is refused by name", async () => {
    const { copy, source } = await setup({ sourceGated: gatedText({ binarySha256: sha("x") }) });
    await refusal(checkGated(copy, V, { gatedFrom: source }), `pins ${sha("x")}`);
  });

  test("a source .gated naming another version is refused by name", async () => {
    const { copy, source } = await setup({ sourceGated: gatedText({ version: "al-runner 9" }) });
    await refusal(checkGated(copy, V, { gatedFrom: source }), 'pins "al-runner 9"');
  });

  test("a missing source folder is refused by name", async () => {
    const { copy } = await setup({});
    await refusal(
      checkGated(copy, V, { gatedFrom: join(root, "nowhere") }),
      `${V3_GATED_FROM_ENV}=${join(root, "nowhere")} does not exist`,
    );
  });

  test("a source folder with no .gated is refused by name", async () => {
    const { copy, source } = await setup({ sourceGated: null });
    await refusal(checkGated(copy, V, { gatedFrom: source }), "has no .gated");
  });

  test("a source folder with no al-runner is refused by name", async () => {
    const { copy, source } = await setup({ sourceBytes: null });
    await refusal(checkGated(copy, V, { gatedFrom: source }), "has no al-runner");
  });

  test("a .gated beside the copy still decides: a valid source does not override it", async () => {
    const { copy, source } = await setup({});
    await writeFile(join(root, "copy", ".gated"), gatedText({ binarySha256: sha("x") }));
    await refusal(checkGated(copy, V, { gatedFrom: source }), `pins ${sha("x")}`);
  });

  test("a refused source is never rescued by the manifest", async () => {
    const { copy, source } = await setup({ sourceGated: null });
    const listed = {
      track: "release",
      lethalCommit: "b".repeat(40),
      gatedAt: "2026-12-06T00:00:00Z",
      readingsFrom: "alpha.12-d4bc8d3a5",
    } as unknown as GatedBuildEntry;
    await refusal(
      checkGated(copy, V, { gatedFrom: source, findBuild: () => listed }),
      "has no .gated",
    );
    // The control: with no source named, the same manifest entry admits it.
    expect((await checkGated(copy, V, { findBuild: () => listed })).source).toBe("manifest");
  });

  test("with no source named, the ungated refusal names the env", async () => {
    const { copy } = await setup({});
    await refusal(checkGated(copy, V, { findBuild: () => undefined }), V3_GATED_FROM_ENV);
  });
});
