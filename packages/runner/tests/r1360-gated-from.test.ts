// R1360 (PR-704): a plain copy of a gated build (no `.gated` beside it, no `dotnet-sidecar/`, as PR-685's
// itest requires) is admitted by the `.gated` of the build folder it was copied from, read in place, when
// that folder is one of LethAL's own builds (directly under the build root), its `al-runner` has the copy's
// bytes and its `.gated` names them. Every other case is refused by name.
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AlRunnerV3UngatedBuildError,
  V3_GATED_FROM_ENV,
  checkGated,
} from "../src/al-runner-v3-pin";
import { type GatedBuildEntry, findV3Pin, resetAdoptedV3Pins } from "../src/al-runner-v3-pins";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const V = "al-runner 3.0.0-alpha.99 (fff001360)";
const ROOT_PIN = "alpha.12-d4bc8d3a5";
const gatedText = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ version: V, binarySha256: sha("bin"), lethalCommit: "a".repeat(40), ...over });

/** The test's build root: every `gatedFrom` must sit directly under it. */
let root = "";
afterEach(async () => {
  resetAdoptedV3Pins();
  delete process.env[V3_GATED_FROM_ENV];
  if (root !== "") await rm(root, { recursive: true, force: true });
  root = "";
});

/** A source build folder `<root>/build` and a plain copy `<root>/copy/al-runner`; returns their paths. */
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

const listed = {
  track: "release",
  lethalCommit: "b".repeat(40),
  gatedAt: "2026-12-06T00:00:00Z",
  readingsFrom: ROOT_PIN,
} as unknown as GatedBuildEntry;

describe("R1360: a plain copy names the gated folder it was copied from", () => {
  test("a byte-identical copy is admitted, by the option and by the env, and nothing is copied", async () => {
    const { copy, source } = await setup({});
    const g = await checkGated(copy, V, { gatedFrom: source, gatedRoot: root });
    expect(g.binarySha256).toBe(sha("bin"));
    expect(g.version).toBe(V);
    process.env[V3_GATED_FROM_ENV] = source;
    expect((await checkGated(copy, V, { gatedRoot: root })).binarySha256).toBe(sha("bin"));
    expect(existsSync(join(root, "copy", ".gated"))).toBe(false);
  });

  test("a link to a build folder (the shape of `current`) is admitted: the resolved folder is read", async () => {
    const { copy } = await setup({});
    await symlink(join(root, "build"), join(root, "current"));
    const g = await checkGated(copy, V, { gatedFrom: join(root, "current"), gatedRoot: root });
    expect(g.binarySha256).toBe(sha("bin"));
  });

  test("a folder not directly under the build root is refused by name, even with matching bytes", async () => {
    const { copy, source } = await setup({});
    await refusal(
      checkGated(copy, V, { gatedFrom: source, gatedRoot: join(root, "copy") }),
      "which is not a build folder directly under",
    );
    // The production default: a temp folder is not under /work/tools/al-runner-v3.
    await refusal(checkGated(copy, V, { gatedFrom: source }), "not a build folder directly under");
  });

  test("a source al-runner that differs from the copy is refused, even when its .gated names the copy", async () => {
    const { copy, source } = await setup({ sourceBytes: "other" });
    await refusal(
      checkGated(copy, V, { gatedFrom: source, gatedRoot: root }),
      "holds a different binary",
    );
  });

  test("a source .gated naming another sha256 is refused by name", async () => {
    const { copy, source } = await setup({
      sourceBytes: "bin",
      sourceGated: gatedText({ binarySha256: sha("x") }),
    });
    await refusal(checkGated(copy, V, { gatedFrom: source, gatedRoot: root }), `pins ${sha("x")}`);
  });

  test("a source .gated naming another version is refused by name", async () => {
    const { copy, source } = await setup({ sourceGated: gatedText({ version: "al-runner 9" }) });
    await refusal(
      checkGated(copy, V, { gatedFrom: source, gatedRoot: root }),
      'pins "al-runner 9"',
    );
  });

  test("a missing source folder is refused by name, and the refusal says to unset the env", async () => {
    const { copy } = await setup({});
    const nowhere = join(root, "nowhere");
    await refusal(
      checkGated(copy, V, { gatedFrom: nowhere, gatedRoot: root }),
      `${V3_GATED_FROM_ENV}=${nowhere} does not exist`,
    );
    await refusal(
      checkGated(copy, V, { gatedFrom: nowhere, gatedRoot: root }),
      `Unset ${V3_GATED_FROM_ENV}`,
    );
  });

  test("a source folder with no .gated is refused by name", async () => {
    const { copy, source } = await setup({ sourceGated: null });
    await refusal(checkGated(copy, V, { gatedFrom: source, gatedRoot: root }), "has no .gated");
  });

  test("a source folder with no al-runner is refused by name", async () => {
    const { copy, source } = await setup({ sourceBytes: null });
    await refusal(checkGated(copy, V, { gatedFrom: source, gatedRoot: root }), "has no al-runner");
  });

  test("a .gated beside the copy still decides: a valid source does not override it", async () => {
    const { copy, source } = await setup({});
    await writeFile(join(root, "copy", ".gated"), gatedText({ binarySha256: sha("x") }));
    await refusal(checkGated(copy, V, { gatedFrom: source, gatedRoot: root }), `pins ${sha("x")}`);
  });

  test("a refused source is never rescued by the manifest", async () => {
    const { copy, source } = await setup({ sourceGated: null });
    await refusal(
      checkGated(copy, V, { gatedFrom: source, gatedRoot: root, findBuild: () => listed }),
      "has no .gated",
    );
    // The control: with no source named, the same manifest entry admits it.
    expect((await checkGated(copy, V, { findBuild: () => listed })).source).toBe("manifest");
  });

  test("an empty value is no source: the manifest decides", async () => {
    const { copy } = await setup({});
    expect((await checkGated(copy, V, { gatedFrom: "", findBuild: () => listed })).source).toBe(
      "manifest",
    );
    process.env[V3_GATED_FROM_ENV] = "";
    expect((await checkGated(copy, V, { findBuild: () => listed })).source).toBe("manifest");
  });

  test("the option wins over the env", async () => {
    const { copy, source } = await setup({});
    process.env[V3_GATED_FROM_ENV] = join(root, "nowhere");
    const g = await checkGated(copy, V, { gatedFrom: source, gatedRoot: root });
    expect(g.binarySha256).toBe(sha("bin"));
  });

  test("candidate mode never reads it", async () => {
    const { copy } = await setup({});
    const g = await checkGated(copy, V, {
      candidate: true,
      gatedFrom: join(root, "nowhere"),
      gatedRoot: root,
    });
    expect(g.lethalCommit).toBe("");
  });

  test("the source .gated's readingsFrom is adopted, as a .gated beside the binary would be", async () => {
    const { copy, source } = await setup({ sourceGated: gatedText({ readingsFrom: ROOT_PIN }) });
    await checkGated(copy, V, { gatedFrom: source, gatedRoot: root });
    expect(findV3Pin(V, sha("bin"))?.id).toBe(ROOT_PIN);
  });

  test("with no source named, the ungated refusal names the env", async () => {
    const { copy } = await setup({});
    await refusal(checkGated(copy, V, { findBuild: () => undefined }), V3_GATED_FROM_ENV);
  });
});
