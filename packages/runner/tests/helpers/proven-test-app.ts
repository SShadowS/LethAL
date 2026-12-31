import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PackageUnread } from "../../src/backend";
import {
  type MicrosoftMode,
  appInputsOfPackage,
  dependencyFingerprint,
  publishedPackageReader,
  targetOf,
} from "../../src/digest-inputs";
import { BASE_APPLICATION_ID } from "../../src/hybrid-gate";
import { readAppIdentity } from "../../src/published-test-app";
import { type QuarantineRecord, QuarantineStore } from "../../src/quarantine-store";
import { buildFakeAppWithEntries } from "./fake-app";
import { fakeMicrosoftMode } from "./microsoft-mode";

/** R932: the real Windows BC served package (pkg-a, 1933 bytes), stored as base64 because `*.app` is gitignored. */
export function r932PkgA(): Uint8Array {
  const b64 = readFileSync(
    join(import.meta.dir, "..", "fixtures", "r932", "pkg-a.app.b64"),
    "utf8",
  );
  return new Uint8Array(Buffer.from(b64.trim(), "base64"));
}

/**
 * R495: what a real bcdev backend gives a session and the in-memory fakes lacked: the SERVED
 * test-app package and the server's installed versions. With both, the run's test-app identity is
 * proven (exactly one installed row at the package's own version) and resume, history and the R192
 * snapshot may use it. A fake without them records no identity and lends nothing, as it should.
 */
export const TEST_APP = {
  id: "5b1f0c3e-7a2d-4e6b-9c8f-1d2e3f4a5b6c",
  name: "Sandbox Tests",
  publisher: "LethAL",
} as const;

/** The test project's own `app.json`, which names the package the session asks the server for. */
export function testAppJson(version = "1.0.0.0"): string {
  return JSON.stringify({ ...TEST_APP, version });
}

/** A served test-app package: a manifest at `version`, one empty `.al` entry (R932: a package with
 *  no `.al` proves no identity) and no SymbolReference.json (so no compiled membership: the same
 *  suite as no read). */
export function testAppPackage(
  version = "1.0.0.0",
  tag = "",
  /** AL text by file name, placed under `src/`. A test whose warnings or snapshot must match a
   *  package that publishes no extra tests passes its test project's real source here. */
  sources: Readonly<Record<string, string>> = { "Empty.al": "// R932: carries source" },
): Uint8Array {
  const NS = 'xmlns="http://schemas.microsoft.com/navx/2015/manifest"';
  return new Uint8Array(
    buildFakeAppWithEntries({
      "NavxManifest.xml": `<?xml version="1.0" encoding="utf-8"?><Package ${NS}><App Id="${TEST_APP.id}" Name="${TEST_APP.name}" Publisher="${TEST_APP.publisher}" Version="${version}" />${tag}</Package>`,
      ...Object.fromEntries(Object.entries(sources).map(([name, text]) => [`src/${name}`, text])),
    }),
  );
}

/** R1281 (PR-561): the BC build and control version `servesTestApp`'s server reports. */
export const SERVED_BC_BUILD = { bcBuild: "28.4.53241.56590", controlVersion: "1.0.0.32" } as const;

/**
 * R1555: the server a fake bcdev session runs on, spread into its `SessionConfig`. `--skip-known-survivors` lends only
 * between two runs on one KNOWN server, so without it every history test would skip nothing, for that reason alone. The
 * store holds no quarantine and forgets a new one: a strand in one test must not refuse the next.
 */
export const ONE_SERVER: {
  readonly resourceServer: string;
  readonly resourceServerInstance: string;
  readonly quarantineStore: QuarantineStore;
} = {
  resourceServer: "http://one-server",
  resourceServerInstance: "BC",
  quarantineStore: new (class extends QuarantineStore {
    override async read(): Promise<null> {
      return null;
    }
    override async record(rec: Omit<QuarantineRecord, "generation">): Promise<QuarantineRecord> {
      return { ...rec, generation: 1 };
    }
  })("never-read"),
};

/** The members a fake bcdev backend needs for a proven identity: it serves `pkg`, installed at its own
 *  version, on one BC build (`SERVED_BC_BUILD`, read by `readSessionBuild`; any other app id reads as not
 *  installed). Spread into a fake (`Object.assign`) or delegated to by its class. */
export function servesTestApp(pkg: Uint8Array | PackageUnread = testAppPackage()): {
  fetchPublishedAppPackage: () => Promise<Uint8Array | PackageUnread>;
  microsoftMode: () => MicrosoftMode;
  installedVersions: (appId: string) => Promise<readonly string[]>;
  controlVersion: () => Promise<string>;
} {
  return {
    fetchPublishedAppPackage: async () => pkg,
    microsoftMode: () => servedIsInstalled(() => pkg),
    installedVersions: async (appId) =>
      appId === BASE_APPLICATION_ID ? [SERVED_BC_BUILD.bcBuild] : [],
    controlVersion: async () => SERVED_BC_BUILD.controlVersion,
  };
}

/** R496: the dependency fingerprint a session against `servesTestApp(pkg)` records for the target
 *  project in `projectDir`, for a seeded row that must match it. */
export async function servedTestAppDeps(
  projectDir: string,
  pkg: Uint8Array = testAppPackage(),
): Promise<string> {
  return dependencyFingerprint(
    appInputsOfPackage(pkg),
    publishedPackageReader(async () => pkg),
    servedIsInstalled(() => pkg),
    await targetOf(projectDir),
  );
}

/** A server whose one installed row of the test app is at the version of the package it serves
 *  now (`served()`), as after an ordinary publish. A failed read (`{ unread }`) installs nothing. */
export function servedIsInstalled(served: () => Uint8Array | PackageUnread): MicrosoftMode {
  const base = fakeMicrosoftMode();
  if (base.kind !== "bytes") throw new Error("fakeMicrosoftMode is not bytes mode");
  return {
    ...base,
    installed: async (id) => {
      if (id !== TEST_APP.id) return base.installed(id);
      const pkg = served();
      return pkg instanceof Uint8Array ? [readAppIdentity(Buffer.from(pkg)).version] : [];
    },
  };
}
