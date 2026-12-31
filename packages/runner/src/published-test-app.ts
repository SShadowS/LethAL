import { createHash } from "node:crypto";
import { listPackageEntries, readPackageEntry } from "./app-package";
import { describeThrown } from "./describe-error";
import { armFilteredTestsInAlSource, testsInAlSource } from "./discovery";
import { STALE_TEST_APP_REMEDY } from "./stale-test-app";

/**
 * R139 check 2 — ask the SERVER what test app it has, before measuring anything.
 *
 * Check 1 (`stale-test-app.ts`) refuses once the server has already answered "found 0" for a test
 * the source declares. It works, and it is reactive: the operator pays a whole baseline round trip
 * to learn it, which on the table fixture is minutes. This module answers the same question from a
 * single read taken before the baseline starts.
 *
 * WHAT IS COMPARED, AND WHY NOT A VERSION STRING ALONE. The row asked for identity rather than
 * versions, and the reason is recorded on it: the second time this bit, the test project's
 * `.alpackages` held a stale BUILD of the target at an UNCHANGED version string, so a version
 * comparison would have reported everything in order. The published package the dev endpoint hands
 * back carries the app's own AL SOURCE, so the strong comparison is available without LethAL
 * compiling the test app it deliberately does not own: parse the published source with the SAME
 * parser discovery uses locally and compare the declared test sets. The version is compared too and
 * reported, because it is what an operator recognises, but it is never the only evidence.
 *
 * WHAT IT DOES NOT DO. It does not refuse. A mismatch is not automatically an error — an operator
 * may deliberately measure an older test app — and check 1 still refuses on the authoritative
 * signal (the server's own words) if the run really is measuring a suite the source does not
 * describe. Adding a second refusal on a DERIVED signal would risk a false refusal without adding
 * safety.
 */

/** The identity a published `.app` package can be read for. */
export interface PublishedApp {
  /** From `NavxManifest.xml`'s `Version` attribute. */
  readonly version: string;
  /**
   * Qualified test names the PUBLISHED package's own AL source declares.
   *
   * `undefined` means UNKNOWN, never "none": a publisher may exclude source, and reporting an empty
   * set there would make every locally declared test look missing. An empty ARRAY is a real answer
   * (source present, no `[Test]` in it).
   */
  readonly tests?: readonly string[];
}

/** What the local project declares, for `comparePublishedTestApp` to compare against. */
export interface LocalTestApp {
  /** From the test project's `app.json`. */
  readonly version: string;
  /** Qualified test names `discoverTests` found in the test project's source. */
  readonly tests: readonly string[];
}

export interface PublishedTestAppComparison {
  readonly localVersion: string;
  readonly publishedVersion: string;
  /** Locally declared tests the published package does not declare, sorted. Empty when comparable and equal. */
  readonly missingTests: readonly string[];
  /** False when the published package carried no source, so only versions could be compared. */
  readonly testsComparable: boolean;
}

/** `App` element attributes live on one line in every package BC produces; read the version off it. */
const MANIFEST_ENTRY = "NavxManifest.xml";
const VERSION_ATTRIBUTE = /<App\b[^>]*\bVersion="([^"]+)"/;

/** Package paths whose contents are AL source. BC nests the project's own layout under `src/`. */
export function isAlSourceEntry(name: string): boolean {
  return name.toLowerCase().endsWith(".al");
}

/**
 * PR-558 (R1279, the build review's N9): one hash over a SET of AL source files' CONTENTS, so a local test folder and a
 * published test-app package (whose entry paths need not match the folder's) compare equal exactly when they hold the
 * same files. Each file is normalised AT BYTE LEVEL (a leading UTF-8 BOM dropped, CR LF read as LF; never decoded, so
 * two files in another encoding that differ in one character never hash equal: review N2), hashed alone, and the
 * sorted per-file hashes are hashed together. Paths are not part of it: a moved file is the same test source. Folding
 * CR LF also makes a multi-line string literal's CRLF and LF variants equal, which is accepted.
 */
export function alSourceSetSha256(contents: Iterable<Uint8Array>): string {
  const each: string[] = [];
  for (const c of contents) {
    const start = c.length >= 3 && c[0] === 0xef && c[1] === 0xbb && c[2] === 0xbf ? 3 : 0;
    const out: number[] = [];
    for (let i = start; i < c.length; i++) {
      if (c[i] === 0x0d && c[i + 1] === 0x0a) continue; // the LF that follows is kept
      out.push(c[i] as number);
    }
    each.push(createHash("sha256").update(Uint8Array.from(out)).digest("hex"));
  }
  return createHash("sha256").update(each.sort().join("\n")).digest("hex");
}

/**
 * PR-558: `alSourceSetSha256` over a published package's `.al` entries, or `undefined` when it holds none (a
 * source-less package, R932): what BC will run cannot then be compared, and the hybrid gate refuses the unknown.
 * Throws (as `listPackageEntries` does) on a package it cannot read.
 */
export function publishedAlSourceSetSha256(pkg: Uint8Array): string | undefined {
  // The raw entry bytes (never `publishedAlSources`' decoded text: see `alSourceSetSha256`).
  const buf = Buffer.from(pkg);
  const names = listPackageEntries(buf).filter(isAlSourceEntry);
  if (names.length === 0) return undefined;
  return alSourceSetSha256(
    names.map((n) => {
      const e = readPackageEntry(buf, n);
      if (e === null)
        throw new Error(`publishedAlSourceSetSha256: entry ${n} was listed but cannot be read`);
      return e;
    }),
  );
}

/**
 * Reads a published `.app` package's identity.
 *
 * Throws when the package carries no manifest or no readable version: that is a corrupt or
 * unexpected payload, and this project's convention is to fail loudly on one rather than return a
 * plausible default. The CALLER decides whether an unreadable package should stop anything — for
 * check 2 it never does.
 */
export function parsePublishedApp(
  pkg: Buffer,
  options: {
    /** R403 phase B: when the session runs the arm-FILTERED suite, the test app's derived symbol
     *  set, so the published source is filtered exactly as the local source was (both sides of the
     *  comparison alike). Absent: every arm is read, as the unfiltered suite is. */
    readonly buildSymbols?: readonly string[];
  } = {},
): PublishedApp {
  const manifest = readPackageEntry(pkg, MANIFEST_ENTRY);
  if (manifest === null) {
    throw new Error(
      `published package carries no ${MANIFEST_ENTRY}, so it is not a BC app package (entries: ${listPackageEntries(pkg).slice(0, 10).join(", ")})`,
    );
  }
  const match = VERSION_ATTRIBUTE.exec(manifest.toString("utf8"));
  const version = match?.[1];
  if (version === undefined) {
    throw new Error(`published package's ${MANIFEST_ENTRY} carries no App Version attribute`);
  }

  const sourceEntries = listPackageEntries(pkg).filter(isAlSourceEntry);
  if (sourceEntries.length === 0) return { version };

  const tests: string[] = [];
  for (const entry of sourceEntries) {
    const source = readPackageEntry(pkg, entry);
    if (source === null) continue;
    const text = source.toString("utf8");
    const refs =
      options.buildSymbols === undefined
        ? testsInAlSource(entry, text)
        : armFilteredTestsInAlSource(entry, text, options.buildSymbols);
    for (const ref of refs) {
      tests.push(`${ref.codeunitName}.${ref.method}`);
    }
  }
  return { version, tests };
}

/**
 * R-372: the published package's own AL source, as `{ path, text }` per `.al` entry, for R-278's
 * per-test digest. It is the body the server RUNS, where the test project's disk may hold a newer,
 * unpublished edit. An empty array means the package carries no source (measured: alc 18 always
 * includes it, `scripts/r372-package-source-probe/RESULTS.md`; kept for builds not measured).
 */
export function publishedAlSources(pkg: Buffer): Array<{ path: string; text: string }> {
  const out: Array<{ path: string; text: string }> = [];
  for (const entry of listPackageEntries(pkg).filter(isAlSourceEntry)) {
    const source = readPackageEntry(pkg, entry);
    if (source !== null) out.push({ path: entry, text: source.toString("utf8") });
  }
  // R1541: in the order `readTestAppSources` gives a folder. A digest numbers an object that stands
  // in two files by that order, and alc packs in another one (R1445).
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * C02-05: the `<App>` element's Id, Name, Publisher and Version, from the same manifest entry
 * `parsePublishedApp` reads. Throws, like `parsePublishedApp`, on a package without them.
 */
export function readAppIdentity(pkg: Buffer): {
  readonly id: string;
  readonly name: string;
  readonly publisher: string;
  readonly version: string;
} {
  const manifest = readPackageEntry(pkg, MANIFEST_ENTRY);
  if (manifest === null) {
    throw new Error(`package carries no ${MANIFEST_ENTRY}, so it is not a BC app package`);
  }
  const app = /<App\b[^>]*>/.exec(manifest.toString("utf8"))?.[0];
  if (app === undefined) throw new Error(`package's ${MANIFEST_ENTRY} carries no App element`);
  const attr = (k: string): string => {
    const v = new RegExp(`\\s${k}="([^"]*)"`).exec(app)?.[1];
    if (v === undefined) throw new Error(`package's ${MANIFEST_ENTRY} App element has no ${k}`);
    return v;
  };
  return {
    id: attr("Id"),
    name: attr("Name"),
    publisher: attr("Publisher"),
    version: attr("Version"),
  };
}

const READY_TO_RUN_MANIFEST = "readytorunappmanifest.json";

/**
 * R268: a symbol package's real app. A plain package carries `NavxManifest.xml` at its root and is
 * returned as it is. A Ready-to-Run wrapper, which Microsoft ships for some builds and alc accepts
 * (R820: a BC 29 dev endpoint serves System Application, Base Application and Business Foundation
 * this way), does not: it holds a `readytorunappmanifest.json` naming `EmbeddedAppId` and the real
 * app as ONE embedded `.app`. Only that exact shape is unwrapped, and the embedded app's own manifest
 * must agree with `EmbeddedAppId`. Anything else throws, never a guess: an unidentified package could
 * be the target.
 */
export function unwrapSymbolPackage(bytes: Buffer): Buffer {
  const r2r = readPackageEntry(bytes, READY_TO_RUN_MANIFEST);
  if (r2r === null || readPackageEntry(bytes, MANIFEST_ENTRY) !== null) return bytes;
  let embeddedId: unknown;
  try {
    const parsed = JSON.parse(r2r.toString("utf8").replace(/^\u{FEFF}/u, "")) as {
      EmbeddedAppId?: unknown;
    } | null;
    embeddedId = parsed?.EmbeddedAppId;
  } catch (err) {
    throw new Error(`Ready-to-Run ${READY_TO_RUN_MANIFEST} is not JSON: ${describeThrown(err)}`);
  }
  if (typeof embeddedId !== "string") {
    throw new Error(`Ready-to-Run ${READY_TO_RUN_MANIFEST} carries no string EmbeddedAppId`);
  }
  const inner = listPackageEntries(bytes).filter((e) => e.toLowerCase().endsWith(".app"));
  const [only] = inner;
  if (inner.length !== 1 || only === undefined) {
    throw new Error(
      `Ready-to-Run package must hold exactly one embedded .app, found ${inner.length}`,
    );
  }
  const innerBytes = readPackageEntry(bytes, only);
  if (innerBytes === null) throw new Error(`Ready-to-Run package lost its entry ${only}`);
  let id: string;
  try {
    id = readAppIdentity(innerBytes).id;
  } catch (err) {
    // Named by entry, so a refusal from the inner app is distinguishable from the outer one's.
    throw new Error(`Ready-to-Run embedded ${only}: ${describeThrown(err)}`);
  }
  if (id.toLowerCase() !== embeddedId.toLowerCase()) {
    throw new Error(
      `Ready-to-Run embedded app ${only} has Id ${id}, which does not match EmbeddedAppId ${embeddedId}`,
    );
  }
  return innerBytes;
}

/** A symbol package's identity, through a Ready-to-Run wrapper when it is one. */
export function symbolPackageIdentity(bytes: Buffer): ReturnType<typeof readAppIdentity> {
  return readAppIdentity(unwrapSymbolPackage(bytes));
}

/** R268: the app id of a symbol package. */
export function symbolPackageId(bytes: Buffer): string {
  return symbolPackageIdentity(bytes).id;
}

export function comparePublishedTestApp(
  local: LocalTestApp,
  published: PublishedApp,
): PublishedTestAppComparison {
  const publishedTests = published.tests;
  const testsComparable = publishedTests !== undefined;
  const have = new Set(publishedTests ?? []);
  const missingTests = testsComparable
    ? [...local.tests].filter((t) => !have.has(t)).sort()
    : ([] as string[]);
  return {
    localVersion: local.version,
    publishedVersion: published.version,
    missingTests,
    testsComparable,
  };
}

/**
 * The operator-facing line, or `undefined` when there is nothing to say.
 *
 * Silence on a healthy run is a requirement, not a nicety: a check that speaks every run is a check
 * operators learn to scroll past, and this one has to be read on the two runs a year it matters.
 */
export function publishedTestAppWarning(c: PublishedTestAppComparison): string | undefined {
  const versions = `the container has ${c.publishedVersion}, this project's app.json declares ${c.localVersion}`;

  if (c.missingTests.length > 0) {
    return (
      `[lethal] the published test app does not declare ${c.missingTests.length} test(s) this project's source does (${versions}): ` +
      `${c.missingTests.join(", ")}. Those tests cannot run, so every mutant covered only by them would be recorded no-coverage ` +
      `and the run would report a plausible score for a suite that never ran. ${STALE_TEST_APP_REMEDY}`
    );
  }
  if (c.publishedVersion === c.localVersion) return undefined;
  if (!c.testsComparable) {
    return `[lethal] the published test app's version differs from this project's (${versions}), and its test set could not be compared because the published package carries no source. If you have not published the current test project, do that before reading any number in this report.`;
  }
  return `[lethal] the published test app's version differs from this project's (${versions}), but it declares every test this project's source does, so the suite being measured is the one the source describes. A matching test set is not a matching build: test BODIES may still differ.`;
}
