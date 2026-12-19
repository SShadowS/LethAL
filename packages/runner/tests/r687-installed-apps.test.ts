import { beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initParser } from "@lethal/engine";
import type { ActivationConfig } from "../src/activation";
import type { ExecutionBackend } from "../src/backend";
import {
  DependencyUnreadableError,
  InstalledAppsError,
  changedInstalledIds,
  installedAppsDigest,
  installedAppsLines,
  installedExclusions,
  readAppJsonId,
  readInstalledApps,
} from "../src/digest-inputs";
import { testsInAlSource } from "../src/discovery";
import { CONTROL_APP_ID, HarnessVerificationError, HarnessVerifier } from "../src/harness";
import { explainNewTests, testDigestsOfModel } from "../src/test-digest";
import { buildTestAppModel } from "../src/testpage-scan";
import { verifyInstalledApps } from "../src/verify";

/**
 * R687: the installed-app list in every BC test digest. Pure parts here (the `I` line, its
 * exclusions, the control read); the run side (the two reads, the env-tool order) is in
 * orchestrator.test.ts beside R-372's and R373's tests. Fakes count their calls; no clock.
 */

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const row = (id: string, version: string) => ({ id, version });

describe("R687 installedAppsLines / installedAppsDigest", () => {
  test("sorted `id version` lines, minus the excluded ids (compared lowercase)", () => {
    const rows = [row(C, "3.0.0.0"), row(A, "1.0.0.0"), row(B, "2.0.0.0")];
    expect(installedAppsLines(rows, new Set([B.toUpperCase()]))).toEqual([
      `${A} 1.0.0.0`,
      `${C} 3.0.0.0`,
    ]);
  });

  test("the digest is order-free, and moves on a version change, an add and a remove", () => {
    const none = new Set<string>();
    const base = installedAppsDigest([row(A, "1.0.0.0"), row(B, "2.0.0.0")], none);
    expect(installedAppsDigest([row(B, "2.0.0.0"), row(A, "1.0.0.0")], none)).toBe(base);
    expect(installedAppsDigest([row(A, "1.0.0.1"), row(B, "2.0.0.0")], none)).not.toBe(base);
    expect(installedAppsDigest([row(A, "1.0.0.0")], none)).not.toBe(base);
    expect(
      installedAppsDigest([row(A, "1.0.0.0"), row(B, "2.0.0.0"), row(C, "1.0.0.0")], none),
    ).not.toBe(base);
  });

  test("an empty list after exclusion is a real value, and differs from a non-empty one", () => {
    const empty = installedAppsDigest([row(A, "1.0.0.0")], new Set([A]));
    expect(empty).toMatch(/^[0-9a-f]{64}$/);
    expect(installedAppsDigest([row(A, "1.0.0.0"), row(B, "1.0.0.0")], new Set([A]))).not.toBe(
      empty,
    );
  });

  test("a malformed row is refused by name, never skipped", () => {
    for (const bad of [
      { id: A },
      { id: "{AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA}", version: "1.0.0.0" },
      { id: A, version: "1.0" },
      { id: A, version: 1 },
      null,
    ]) {
      expect(() => installedAppsLines([bad as never], new Set())).toThrow(InstalledAppsError);
    }
  });

  test("installedExclusions always holds the control app", () => {
    expect(installedExclusions([A]).has(CONTROL_APP_ID)).toBe(true);
    expect(installedExclusions([A.toUpperCase()]).has(A)).toBe(true);
    expect(installedExclusions([]).has(B)).toBe(false);
  });

  test("changedInstalledIds names each id that moved, once", () => {
    expect(
      changedInstalledIds([`${A} 1.0.0.0`, `${B} 1.0.0.0`], [`${A} 1.0.0.1`, `${B} 1.0.0.0`]),
    ).toEqual([A]);
    expect(changedInstalledIds([`${A} 1.0.0.0`], [`${A} 1.0.0.0`, `${C} 1.0.0.0`])).toEqual([C]);
    expect(changedInstalledIds([`${A} 1.0.0.0`], [`${A} 1.0.0.0`])).toEqual([]);
  });
});

describe("R687 readInstalledApps", () => {
  test("a backend with no installedApps (al-runner) answers undefined, so no I line", async () => {
    expect(await readInstalledApps({}, new Set())).toBeUndefined();
  });

  test("a failing read throws; it is never an empty list", async () => {
    await expect(
      readInstalledApps(
        {
          installedApps: async () => {
            throw new Error("boom");
          },
        },
        new Set(),
      ),
    ).rejects.toThrow("boom");
  });

  test("the lines and digest leave out the excluded ids only", async () => {
    let calls = 0;
    const got = await readInstalledApps(
      {
        installedApps: async () => {
          calls++;
          return [row(A, "1.0.0.0"), row(B, "1.0.0.0")];
        },
      },
      new Set([A]),
    );
    expect(calls).toBe(1);
    expect(got?.lines).toEqual([`${B} 1.0.0.0`]);
    expect(got?.digest).toBe(installedAppsDigest([row(B, "1.0.0.0")], new Set()));
  });

  test("readAppJsonId reads the id lowercase and refuses a missing one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lethal-r687-"));
    try {
      writeFileSync(join(dir, "app.json"), JSON.stringify({ id: A.toUpperCase() }));
      expect(await readAppJsonId(dir)).toBe(A);
      writeFileSync(join(dir, "app.json"), JSON.stringify({ name: "x" }));
      await expect(readAppJsonId(dir)).rejects.toThrow(/has no id/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("R687 the I line in the digests and the parts", () => {
  beforeAll(async () => {
    await initParser();
  });
  const files = [
    {
      path: "T.al",
      text: `codeunit 50100 "T"\n{\n    Subtype = Test;\n\n    [Test]\n    procedure A()\n    begin\n    end;\n}\n`,
    },
  ];
  const base = { dependencies: "d", buildInputs: "b" };
  const model = () => buildTestAppModel(files);
  const tests = () => files.flatMap((f) => testsInAlSource(f.path, f.text));
  const x = "x".repeat(64);
  const y = "y".repeat(64);

  test("a different installed digest moves every digest, and the cause is installed-apps", () => {
    const m = model();
    const t = tests();
    const was = testDigestsOfModel(m, t, { ...base, installed: x });
    const now = testDigestsOfModel(m, t, { ...base, installed: y });
    expect(Object.keys(was.digests).length).toBeGreaterThan(0);
    for (const [k, d] of Object.entries(was.digests)) expect(now.digests[k]).not.toBe(d);
    const ref = t.map((r) => ({ ref: r, recorded: true }));
    expect([
      ...explainNewTests(m, { ...base, installed: y }, ref, was.parts).causes.keys(),
    ]).toEqual(["installed-apps"]);
    // The same digest: nothing moves and no cause is named.
    const same = testDigestsOfModel(m, t, { ...base, installed: x });
    expect(same.digests).toEqual(was.digests);
    expect([
      ...explainNewTests(m, { ...base, installed: x }, ref, was.parts).causes.keys(),
    ]).toEqual(["reach"]);
  });

  test("al-runner v3: no installed input gives no I line and no recorded part", () => {
    const m = model();
    const t = tests();
    const without = testDigestsOfModel(m, t, base);
    expect(without.parts.installed).toBeUndefined();
    const withI = testDigestsOfModel(m, t, { ...base, installed: x });
    expect(withI.parts.installed).toBe(x.slice(0, 16));
    for (const [k, d] of Object.entries(withI.digests)) expect(without.digests[k]).not.toBe(d);
    expect(Object.values(without.digests).every((d) => d.startsWith("v4:"))).toBe(true);
  });

  test("the D line (dependencies) is its own input: only the list moving leaves it unchanged", () => {
    const m = model();
    const t = tests();
    const a = testDigestsOfModel(m, t, { ...base, installed: x });
    const b = testDigestsOfModel(m, t, { ...base, installed: y });
    expect(a.parts.dependencies).toBe(b.parts.dependencies);
    expect(a.parts.installed).not.toBe(b.parts.installed);
  });
});

describe("R687 HarnessVerifier.fetchInstalledApps", () => {
  const CFG: ActivationConfig = {
    baseUrl: "http://bc:7048/BC",
    company: "CRONUS Danmark A/S",
    username: "u",
    password: "p",
    tenant: "default",
  };
  const fakeFetch = (status: number, body: unknown) => {
    const calls: Array<{ url: string; body: string }> = [];
    const fetchFn = (async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), body: String(init?.body ?? "") });
      return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
    }) as typeof fetch;
    return { calls, fetchFn };
  };
  const answer = (inner: unknown) => ({ value: JSON.stringify(inner) });

  test("posts no argument to InstalledApps and reads the rows", async () => {
    const f = fakeFetch(200, answer({ installedApps: [row(A, "1.0.0.0"), row(B, "2.0.0.1")] }));
    expect(await new HarnessVerifier(CFG, f.fetchFn).fetchInstalledApps()).toEqual([
      row(A, "1.0.0.0"),
      row(B, "2.0.0.1"),
    ]);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]?.url).toBe(
      "http://bc:7048/BC/ODataV4/LethALControl_InstalledApps?company=CRONUS+Danmark+A%2FS&tenant=default",
    );
    expect(JSON.parse(f.calls[0]?.body ?? "")).toEqual({});
  });

  test("a missing list, or a row that is not {id, version}, throws; never a plausible empty list", async () => {
    for (const inner of [
      {},
      { installedApps: "x" },
      { installedApps: [{ id: A }] },
      { installedApps: [{ id: A, version: 1 }] },
      { installedApps: [null] },
    ]) {
      const f = fakeFetch(200, answer(inner));
      await expect(new HarnessVerifier(CFG, f.fetchFn).fetchInstalledApps()).rejects.toThrow(
        /InstalledApps answered/,
      );
    }
  });

  test("an empty list is an answer when the control app really sends one", async () => {
    const f = fakeFetch(200, answer({ installedApps: [] }));
    expect(await new HarnessVerifier(CFG, f.fetchFn).fetchInstalledApps()).toEqual([]);
  });

  // The orchestrator's ruling (2026-12-19): 1.0.0.36 is not the minimum. An older control app has no
  // InstalledApps (BC answers 404); the read fails BY NAME, with the control's version, never an empty list.
  test("an older control app (404 on InstalledApps) fails by name, with its version", async () => {
    const harnessInfo = {
      appId: CONTROL_APP_ID,
      semver: "1.0.0.29",
      protocolVersion: 2,
      serverGeneration: "g".repeat(32),
      databaseId: "d".repeat(32),
      workDate: "2026-11-19",
      tenantCountReachable: false,
      isolationModes: ["Codeunit"],
      testTypes: ["codeunit"],
    };
    const fetchFn = (async (url: unknown) =>
      String(url).includes("_InstalledApps")
        ? new Response("No HTTP resource was found", { status: 404 })
        : new Response(JSON.stringify(answer(harnessInfo)), { status: 200 })) as typeof fetch;
    const err = await new HarnessVerifier(CFG, fetchFn).fetchInstalledApps().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(HarnessVerificationError);
    expect((err as HarnessVerificationError).status).toBe(404);
    expect(String((err as Error).message)).toContain(
      "LethAL Control 1.0.0.29 has no InstalledApps action",
    );
    expect(String((err as Error).message)).toContain("1.0.0.36");
  });

  test("a 404 whose control version cannot be read still fails by name", async () => {
    const f = fakeFetch(404, "no such action");
    await expect(new HarnessVerifier(CFG, f.fetchFn).fetchInstalledApps()).rejects.toThrow(
      "LethAL Control of an unknown version has no InstalledApps action",
    );
  });
});

// Verify's side: the list it reads fresh, minus the project's target, its test app and the
// control app; and the wiring that hands it to the plan (a red check found the call site untested).
describe("R687 verifyInstalledApps and runVerify's wiring", () => {
  const TARGET = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const TESTAPP = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  const dirsWith = () => {
    const root = mkdtempSync(join(tmpdir(), "r687-verify-"));
    const projectDir = join(root, "app");
    const testDir = join(root, "test");
    for (const [dir, id] of [
      [projectDir, TARGET],
      [testDir, TESTAPP],
    ] as const) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "app.json"),
        JSON.stringify({ id, name: `n-${id}`, publisher: "p", version: "1.0.0.0" }),
      );
    }
    return { root, projectDir, testDir };
  };
  const backendListing = (reads: () => Promise<readonly { id: string; version: string }[]>) =>
    ({ installedApps: reads }) as unknown as ExecutionBackend;
  const own = () => [
    row(TARGET, "1.0.0.1"),
    row(TESTAPP, "1.0.0.2"),
    row(CONTROL_APP_ID, "1.0.0.36"),
  ];

  test("the project's target, its test app and the control app are left out; another app is in", async () => {
    const d = dirsWith();
    try {
      const first = await verifyInstalledApps(
        backendListing(async () => [...own(), row(A, "1.0.0.0")]),
        d.testDir,
        d.projectDir,
      );
      expect(first).toBe(installedAppsDigest([row(A, "1.0.0.0")], new Set<string>()));
      const ownMoved = await verifyInstalledApps(
        backendListing(async () => [
          row(TARGET, "9.0.0.0"),
          row(TESTAPP, "9.0.0.0"),
          row(CONTROL_APP_ID, "9.0.0.0"),
          row(A, "1.0.0.0"),
        ]),
        d.testDir,
        d.projectDir,
      );
      expect(ownMoved).toBe(first);
      const otherMoved = await verifyInstalledApps(
        backendListing(async () => [...own(), row(A, "2.0.0.0")]),
        d.testDir,
        d.projectDir,
      );
      expect(otherMoved).not.toBe(first);
    } finally {
      rmSync(d.root, { recursive: true, force: true });
    }
  });

  test("a read that fails, or a malformed row, is dependency-unreadable, never an empty list", async () => {
    const d = dirsWith();
    try {
      await expect(
        verifyInstalledApps(
          backendListing(async () => {
            throw new InstalledAppsError("the server did not answer");
          }),
          d.testDir,
          d.projectDir,
        ),
      ).rejects.toBeInstanceOf(DependencyUnreadableError);
      await expect(
        verifyInstalledApps(
          backendListing(async () => [row("not-a-guid", "1.0.0.0")]),
          d.testDir,
          d.projectDir,
        ),
      ).rejects.toBeInstanceOf(DependencyUnreadableError);
    } finally {
      rmSync(d.root, { recursive: true, force: true });
    }
  });

  test("an older control app (no InstalledApps): verify refuses dependency-unreadable, naming the version", async () => {
    const d = dirsWith();
    try {
      const err = await verifyInstalledApps(
        backendListing(async () => {
          throw new HarnessVerificationError(
            "LethAL Control 1.0.0.29 has no InstalledApps action (it came in 1.0.0.36, R687)",
            404,
          );
        }),
        d.testDir,
        d.projectDir,
      ).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(DependencyUnreadableError);
      expect(String((err as Error).message)).toContain("LethAL Control 1.0.0.29");
    } finally {
      rmSync(d.root, { recursive: true, force: true });
    }
  });

  test("a backend with no installedApps (no server) gives no I line input", async () => {
    const d = dirsWith();
    try {
      expect(
        await verifyInstalledApps({} as unknown as ExecutionBackend, d.testDir, d.projectDir),
      ).toBeUndefined();
    } finally {
      rmSync(d.root, { recursive: true, force: true });
    }
  });

  test("runVerify hands verifyInstalledApps to planVerify as `installed` (source pin)", async () => {
    const src = await Bun.file(join(import.meta.dir, "../src/verify.ts")).text();
    const call = src.slice(src.indexOf("const plan = await planVerify({"));
    expect(call.slice(0, call.indexOf("});"))).toContain(
      "installed: () => verifyInstalledApps(backend, args.testDir, projectPath)",
    );
  });
});
