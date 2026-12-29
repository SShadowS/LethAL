/** R1536: which extracted BC build can answer a .NET call, the warning, and what a run records of it. */
import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BuildInputs, buildInputsRefusal, parseBuildInputs } from "../src/build-inputs";
import { ServiceFolders, extractedBuilds } from "../src/extracted-builds";
import { withExtractedBuilds } from "./helpers/extracted-builds";

const NAMED = "28.4.1.100";
const NEWER = "28.9.1.100";
const OLDER = "28.4.1.99";

const net = (version: string) => ({
  "Microsoft.Dynamics.Nav.Server.runtimeconfig.json": JSON.stringify({
    runtimeOptions: {
      frameworks: [
        { name: "Microsoft.AspNetCore.App", version: "9.0.0" },
        { name: "Microsoft.NETCore.App", version },
      ],
    },
  }),
});

describe("R1536: extractedBuilds", () => {
  test("no artifact folder: nothing", async () => {
    await withExtractedBuilds(async () => expect(extractedBuilds(NAMED, [])).toEqual({}));
  });

  // Red: take only a NEWER build as the other one.
  test("the named build is not extracted: the newest of its major can answer, also an older one", async () => {
    await withExtractedBuilds(async ({ extract }) => {
      await extract("27.9.9.9", { "Answer.dll": "x" }); // another major never does
      expect(extractedBuilds(NAMED, [])).toEqual({});
      await extract("28.4.1.9", { "Answer.dll": "x" });
      await extract(OLDER, { "Answer.dll": "x" }); // 99 is above 9: compared as numbers
      expect(extractedBuilds(NAMED, [])).toEqual({
        other: { build: OLDER, only: ["answer.dll"] },
      });
    });
  });

  // Red: name the other build whatever it holds.
  test("the named build is extracted: another one can answer only with an assembly that is nowhere else", async () => {
    await withExtractedBuilds(async ({ extract, dir }) => {
      const own = await extract(NAMED, { "Answer.dll": "1", "Add-ins/Qr/Code.dll": "1" });
      await extract(NEWER, { "answer.DLL": "2", "Add-ins/Other/code.dll": "2", "notes.txt": "2" });
      expect(extractedBuilds(NAMED, [])).toEqual({ own });
      await extract(NEWER, { "Add-ins/Deep/Er/New.dll": "2" });
      expect(extractedBuilds(NAMED, []).other).toEqual({ build: NEWER, only: ["new.dll"] });
      const user = await mkdtemp(join(dir, "user-"));
      await writeFile(join(user, "New.dll"), "3");
      expect(extractedBuilds(NAMED, [user])).toEqual({ own });
    });
  });

  // al-runner takes the .NET major from the newest build it finds, whatever folder it is given.
  // Red: compare file names only; or read `runtimeOptions.framework`, which al-runner does not.
  test("the same files, but another .NET, or none that al-runner can read: the other build counts", async () => {
    await withExtractedBuilds(async ({ extract }) => {
      const own = await extract(NAMED, { "Answer.dll": "1", ...net("8.0.0") });
      await extract(NEWER, { "Answer.dll": "1", ...net("8.0.5") });
      expect(extractedBuilds(NAMED, [])).toEqual({ own, ownDotnet: "8" });
      const same = await new ServiceFolders(NAMED, []).reference();
      const running = new ServiceFolders(NAMED, []);
      await running.reference();

      await extract(NEWER, net("10.0.0"));
      const other = { build: NEWER, only: [], dotnet: "10" };
      expect(extractedBuilds(NAMED, [])).toEqual({ own, ownDotnet: "8", other });
      expect(await running.changed(false)).toEqual([expect.stringContaining("(.NET 10)")]);
      const ten = new ServiceFolders(NAMED, []);
      expect(ten.warning()).toContain(`names another .NET (10, BC ${NAMED}: 8)`);
      expect(ten.warning()).not.toContain("assemblyProbingPaths"); // a folder of the user's brings no .NET
      expect(await ten.reference()).not.toBe(same);

      await extract(NEWER, {
        "Microsoft.Dynamics.Nav.Server.runtimeconfig.json":
          '{"runtimeOptions":{"framework":{"name":"Microsoft.NETCore.App","version":"8.0.0"}}}',
      });
      const unread = new ServiceFolders(NAMED, []);
      expect(unread.found.other).toEqual({ build: NEWER, only: [] });
      expect(unread.warning()).toContain(
        "names no .NET version that can be read, so al-runner can refuse every .NET call",
      );
      expect(unread.warning()).not.toMatch(/then uses|can be false|assemblyProbingPaths/);
      expect(await ten.changed(false)).toEqual([expect.stringContaining("(.NET not known)")]);
    });
  });

  // Red: let the walk throw; or take what it could not list for nothing.
  test("a linked folder below Add-ins: no throw, and what cannot be listed counts as another answer", async () => {
    await withExtractedBuilds(async ({ extract, dir }) => {
      const own = await extract(NAMED, { "Answer.dll": "1", "Add-ins/Qr/Code.dll": "1" });
      const newer = await extract(NEWER, { "Answer.dll": "1", "Add-ins/Qr/Code.dll": "1" });
      expect(extractedBuilds(NAMED, [])).toEqual({ own });
      await symlink(dir, join(newer, "Add-ins", "linked"), "junction");
      expect(extractedBuilds(NAMED, [])).toEqual({ own, other: { build: NEWER, only: [] } });
      expect(new ServiceFolders(NAMED, []).warning()).toContain("could not be listed");
    });
  });

  test("the named build is the newest: an older one never answers", async () => {
    await withExtractedBuilds(async ({ extract }) => {
      const own = await extract(NAMED, { "Answer.dll": "1" });
      await extract(OLDER, { "Old.dll": "1" });
      expect(extractedBuilds(NAMED, [])).toEqual({ own });
    });
  });
});

describe("R1536: ServiceFolders", () => {
  test("the warning names both builds and every way out, and is not said without another build", async () => {
    await withExtractedBuilds(async ({ extract }) => {
      expect(new ServiceFolders(NAMED, []).warning()).toBeUndefined();
      await extract(NEWER, { "Answer.dll": "2", "New.dll": "2", ...net("8.0.0") });
      const without = new ServiceFolders(NAMED, []).warning();
      expect(without).toContain(`BC ${NAMED} (alRunnerV3.bcVersion) is not extracted`);
      expect(without).toContain(`extract BC ${NAMED}, or remove BC ${NEWER}`);
      expect(without).not.toContain("assemblyProbingPaths"); // the .NET version would still be the other's
      await extract(NAMED, { "Answer.dll": "1", ...net("8.0.0") });
      const beside = new ServiceFolders(NAMED, []).warning();
      expect(beside).toContain('"assemblyProbingPaths"');
      expect(beside).toContain("holds 1 assembly file(s) that BC");
      expect(beside).toContain("for example new.dll");
      expect(beside).not.toContain("extract BC");
      await extract(NAMED, { "New.dll": "1" });
      expect(new ServiceFolders(NAMED, []).warning()).toBeUndefined();
    });
  });

  // Red: leave out the other build's name, or the content.
  test("the recorded value: absent without a build, and another content or another build is another value", async () => {
    await withExtractedBuilds(async ({ extract, sandbox }) => {
      const now = () => new ServiceFolders(NAMED, []).reference();
      expect(await now()).toBeUndefined();
      await extract(NAMED, { "Answer.dll": "1" });
      const first = await now();
      expect(first).toMatch(/^[0-9a-f]{64}$/);
      expect(await now()).toBe(first);
      await extract(NAMED, { "Answer.dll": "2" });
      const second = await now();
      expect(second).not.toBe(first);
      await extract(NEWER, { "New.dll": "2" });
      const third = await now();
      expect(third).not.toBe(second);
      await rm(join(sandbox, NAMED), { recursive: true });
      expect([first, second, third]).not.toContain(await now());
    });
  });

  test("a change during a run: a file, the named build, or another build that can answer; not one that cannot", async () => {
    await withExtractedBuilds(async ({ extract, sandbox }) => {
      const none = new ServiceFolders(NAMED, []);
      await none.reference();
      const own = await extract(NAMED, { "Answer.dll": "1" });
      expect(await none.changed(false)).toEqual([`BC ${NAMED}, extracted now`]);

      const s = new ServiceFolders(NAMED, []);
      await s.reference();
      await extract(NEWER, { "Answer.dll": "2" });
      expect(await s.changed(false)).toEqual([]);
      await extract(NEWER, { "New.dll": "2" });
      expect(await s.changed(false)).toEqual([expect.stringContaining(`and is ${NEWER}`)]);
      await rm(join(sandbox, NEWER), { recursive: true });
      expect(await s.changed(false)).toEqual([]);
      await writeFile(join(own, "Answer.dll"), "other");
      expect(await s.changed(false)).toEqual([expect.stringContaining("Answer.dll (changed)")]);
    });
  });
});

describe("R1536: BuildInputs.dotnetHost", () => {
  const base: BuildInputs = { lethal: "l", appFiles: {}, mutantTimeoutMs: "auto" };

  test("equal lends; another value, a new one, a missing one and an unknown one do not; the session goes on", () => {
    const a = { ...base, dotnetHost: "a".repeat(64) };
    const b = { ...base, dotnetHost: "b".repeat(64) };
    const unknown = { ...base, dotnetHost: null };
    expect(buildInputsRefusal(1, base, base)).toBeUndefined();
    expect(buildInputsRefusal(1, a, a)).toBeUndefined();
    for (const [was, now, back] of [
      [a, b, true],
      [base, a, true],
      [a, base, true],
      [unknown, a, false],
      [unknown, unknown, false],
    ] as const) {
      const r = buildInputsRefusal(1, was, now);
      expect(r).toMatchObject({ part: "dotnetHost", goesOn: true });
      expect(r?.wayBack !== undefined).toBe(back);
    }
  });

  test("it is stored and read back; a malformed one is refused", () => {
    const row = { ...base, dotnetHost: "x" };
    expect(parseBuildInputs(JSON.stringify(row), 1)).toEqual(row);
    expect(() => parseBuildInputs(JSON.stringify({ ...base, dotnetHost: 3 }), 1)).toThrow(
      "corrupt",
    );
  });
});

test("the helper gives the real home back", () => {
  expect(process.env.HOME ?? "").not.toStartWith(join(tmpdir(), "r1536-"));
});
