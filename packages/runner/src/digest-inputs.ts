/**
 * R-371: two of the things a test's digest covers that are not test-app source. (The others: the installed apps, R687,
 * and the test project's other files, R1573, `testFilesDigest`.)
 *
 * 1. The BUILD INPUTS: what in `app.json` changes what compiles (`preprocessorSymbols`, `runtime`,
 *    `features`, `target`, `application`, `platform`). A bcdev run reads them from the PUBLISHED
 *    package's NavxManifest (R-372's rule: the body the server runs), verify and al-runner from the
 *    test project's `app.json`, so both are read into one canonical text that compares equal when
 *    they say the same thing.
 * 2. The DEPENDENCY FINGERPRINT: every dependency the test app runs against, transitive ones too,
 *    by the SHA-256 of the package that RAN: read one at a time, hashed and dropped. The target app
 *    itself is left out: verify requires its source unchanged (`assertSourceUnchanged`), and the
 *    package the server holds for it is the instrumented build of whichever run published last.
 *    Its own dependencies are taken from the target project's `app.json` and walked like any other.
 *    R-385 (bcdev, `MicrosoftMode` `bytes`): Microsoft apps are hashed by bytes too, and each must
 *    have exactly one INSTALLED row at the hashed version. Three roots: the test app's
 *    dependencies; `System` always, plus `Application` (by its id) when any walked app declares
 *    one; and the dependencies of the `LethAL Control` app the server runs (Test Runner, which runs
 *    every test). al-runner-v3 hashes the Microsoft packages in its package folders (`folder`,
 *    R435); a backend with no package folder keeps declared versions (`declared`). Both are
 *    tagged, so neither equals a bytes fingerprint.
 *
 * A package that cannot be read throws `DependencyUnreadableError`: the run then records no
 * digests (`test-digests-unavailable`) and verify refuses, never a partial fingerprint.
 *
 * Stated limits (bytes mode). In each, verify reports the affected tests as OLD (not re-run, no
 * cause) with no warning; only the docs say it can happen.
 * - L0: an INSTALLED app outside the closure (any publisher) that changes a test, for example
 *   through a global event subscriber, is not read by this fingerprint. (R496: every app IN the
 *   closure, any publisher, is checked to be the installed version; before R496 only Microsoft's
 *   were, R434.) R687 NARROWS it: a BC digest also carries the `I` line (`installedAppsDigest`),
 *   the id and version of every installed app except the run's own apps and the control app. The
 *   remainder: `I` covers id and version only, so an outside app republished IN PLACE at the same
 *   version with other content (setup does this, R623) is still not seen. A change reverted
 *   before the run ends (v1, then v2, then v1 between the two reads) is invisible too, as with
 *   R389's guard. L0 is narrowed, not closed. `I` is never folded into this fingerprint: that is also the test-app identity a resume
 *   compares.
 * - L1 (R1582): a package without `.al` entries does not show a change in a procedure's body. BC writes such a package
 *   anew at each download (new package id, new entry times), so its raw bytes never compare equal. `sourceLessLine` takes
 *   it by its entries, the build time in its manifest and the installed row's package id. Not seen: a package changed by
 *   hand that keeps both. That the row holds the PUBLISHED file's id is seen on our own apps only (R1582, docs/gates/servers.md).
 * - L2: a server-only binary update (new service-tier DLLs, no new `System` package) changes how
 *   tests run; whether `System`'s bytes move with it is unmeasured.
 * - L3: the control app's own bytes are not hashed: that would make every recorded test new on
 *   every control-app upgrade. Its version is checked against `MIN_CONTROL_VERSION`, and the live
 *   gates measure its behaviour.
 * Cost: about 4.3 s per run and per verify on Cronus284 (3.2 s to download 14 packages, 68.9 MB;
 * 0.6 s of per-id installed checks; 0.4 s to read the running control version). No cache.
 */
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { listPackageEntries, packageEntries, readPackageEntry } from "./app-package";
import { type PackageUnread, type PublishedPackageRead, isUnread } from "./backend";
import { hasNavxShape, soleBuildTimestamp } from "./baseline-snapshot";
import {
  type DependencyPackage,
  type DependencyPackages,
  isMicrosoftPublisher as isMicrosoft,
} from "./dependency-packages";
import { CONTROL_APP_ID, type InstalledPackage, UnfilteredExtensionsQueryError } from "./harness";
import {
  isAlSourceEntry,
  publishedAlSourceSetSha256,
  readAppIdentity,
  symbolPackageId,
  unwrapSymbolPackage,
} from "./published-test-app";

export interface AppDependency {
  /** Lowercase GUID. */
  readonly id: string;
  readonly name: string;
  readonly publisher: string;
  /** app.json's `version`, the manifest's `MinVersion`: the declared minimum, not the resident. */
  readonly version: string;
}

export interface AppInputs {
  readonly dependencies: readonly AppDependency[];
  readonly application: string | undefined;
  readonly platform: string | undefined;
  /** The canonical build-inputs text, equal for a manifest and the app.json it was built from. */
  readonly buildInputs: string;
}

export class DependencyUnreadableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DependencyUnreadableError";
  }
}

function canonicalBuildInputs(i: {
  runtime: string | undefined;
  target: string | undefined;
  features: readonly string[];
  preprocessorSymbols: readonly string[];
  application: string | undefined;
  platform: string | undefined;
}): string {
  return JSON.stringify({
    runtime: i.runtime ?? "",
    // alc writes Target="Cloud" for an app.json that names none (measured on the fixtures).
    target: (i.target ?? "Cloud").toLowerCase(),
    // The manifest spells a feature in capitals (NOIMPLICITWITH), app.json as written.
    features: [...new Set(i.features.map((f) => f.toLowerCase()))].sort(),
    preprocessorSymbols: [...new Set(i.preprocessorSymbols)].sort(),
    application: i.application ?? "",
    platform: i.platform ?? "",
  });
}

const XML_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};
const unescapeXml = (s: string): string =>
  s.replace(/&(amp|lt|gt|quot|apos);/g, (_, e: string) => XML_ENTITIES[e] ?? "");
const attrOf = (tag: string, name: string): string | undefined => {
  const v = new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
  return v === undefined ? undefined : unescapeXml(v);
};
/** The text of every child element inside `<block>...</block>`, and every `Name` attribute. */
function listIn(xml: string, block: string): string[] {
  const inner = new RegExp(`<${block}>([\\s\\S]*?)</${block}>`).exec(xml)?.[1];
  if (inner === undefined) return [];
  const out: string[] = [];
  for (const m of inner.matchAll(/>([^<]+)</g)) {
    const t = m[1]?.trim();
    if (t !== undefined && t.length > 0) out.push(unescapeXml(t));
  }
  for (const m of inner.matchAll(/\sName="([^"]*)"/g))
    if (m[1] !== undefined) out.push(unescapeXml(m[1]));
  return out;
}

/** A package's NavxManifest.xml, read into the same shape `appInputsOfAppJson` gives. */
export function appInputsOfManifest(xml: string): AppInputs {
  const app = /<App\b[^>]*>/.exec(xml)?.[0];
  if (app === undefined) throw new DependencyUnreadableError("a manifest carries no App element");
  const dependencies: AppDependency[] = [];
  for (const m of xml.matchAll(/<Dependency\b[^>]*>/g)) {
    const tag = m[0];
    const id = attrOf(tag, "Id");
    if (id === undefined)
      throw new DependencyUnreadableError(`a manifest Dependency has no Id: ${tag}`);
    dependencies.push({
      id: id.toLowerCase(),
      name: attrOf(tag, "Name") ?? "",
      publisher: attrOf(tag, "Publisher") ?? "",
      version: attrOf(tag, "MinVersion") ?? attrOf(tag, "Version") ?? "",
    });
  }
  const application = attrOf(app, "Application");
  const platform = attrOf(app, "Platform");
  return {
    dependencies,
    application,
    platform,
    buildInputs: canonicalBuildInputs({
      runtime: attrOf(app, "Runtime"),
      target: attrOf(app, "Target"),
      features: listIn(xml, "Features"),
      preprocessorSymbols: listIn(xml, "PreprocessorSymbols"),
      application,
      platform,
    }),
  };
}

/** A package's own inputs, from its NavxManifest.xml. */
export function appInputsOfPackage(pkg: Uint8Array): AppInputs {
  const manifest = readPackageEntry(Buffer.from(pkg), "NavxManifest.xml");
  if (manifest === null)
    throw new DependencyUnreadableError("a package carries no NavxManifest.xml");
  return appInputsOfManifest(manifest.toString("utf8"));
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

/** A parsed `app.json`. */
export function appInputsOfAppJson(json: unknown): AppInputs {
  const j = (typeof json === "object" && json !== null ? json : {}) as Record<string, unknown>;
  const deps = Array.isArray(j.dependencies) ? j.dependencies : [];
  const dependencies = deps.map((d): AppDependency => {
    const r = (typeof d === "object" && d !== null ? d : {}) as Record<string, unknown>;
    // Old app.json files spell it appId.
    const id = str(r.id) ?? str(r.appId);
    if (id === undefined)
      throw new DependencyUnreadableError(`an app.json dependency has no id: ${JSON.stringify(d)}`);
    return {
      id: id.toLowerCase(),
      name: str(r.name) ?? "",
      publisher: str(r.publisher) ?? "",
      version: str(r.version) ?? "",
    };
  });
  const application = str(j.application);
  const platform = str(j.platform);
  return {
    dependencies,
    application,
    platform,
    buildInputs: canonicalBuildInputs({
      runtime: str(j.runtime),
      target: str(j.target),
      features: strings(j.features),
      preprocessorSymbols: strings(j.preprocessorSymbols),
      application,
      platform,
    }),
  };
}

/**
 * `dir/app.json` read. Fails closed: a missing, unreadable or unparseable app.json throws
 * `DependencyUnreadableError`, never empty inputs. A test project always has one (alc needs it),
 * so no absence is supported; empty inputs would give a credible, narrower digest, and two failed
 * reads would compare equal. `text` is the file as read (R1540).
 */
export async function readAppJsonInputs(dir: string): Promise<AppInputs & { text: string }> {
  let text: string;
  let json: unknown;
  try {
    text = await readFile(join(dir, "app.json"), "utf8");
    json = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (err) {
    throw new DependencyUnreadableError(
      `the test project's app.json (${join(dir, "app.json")}) could not be read: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return { ...appInputsOfAppJson(json), text };
}

/**
 * The packages that ran for one dependency: usually one; several when a package folder holds more
 * than one version of it and which one loaded is not known (every one is hashed). `{ unread }`,
 * naming why, when none can be read (R630).
 */
export type PackageReader = (
  dep: AppDependency,
) => Promise<ReadonlyArray<Uint8Array> | PackageUnread>;

/** R630: ` (<cause>)` for a failed read, appended to the message that refuses on it. */
const causeOf = (r: PublishedPackageRead): string => (isUnread(r) ? ` (${r.unread})` : "");

const sha256 = (b: Uint8Array | string): string =>
  new Bun.CryptoHasher("sha256").update(b).digest("hex");
const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * R-385: Microsoft's `Application` meta app. Every `Microsoft_Application_*.app` manifest under
 * `fixtures/*\/.alpackages` (17) and the package Cronus28 and Cronus284 served carry this App Id.
 * It is walked by id when any walked app declares an `application` property.
 */
export const APPLICATION_APP_ID = "c1335042-3002-4257-bf8a-75c898ccb1b8";

/**
 * R-385: how `dependencyFingerprint` treats Microsoft apps. Required, with no default, so no
 * caller gets either behaviour by leaving it out.
 *
 * - `bytes`: a Microsoft app is hashed by the bytes of the package the SERVER holds, like any
 *   other dependency, and must have exactly one INSTALLED row at the hashed manifest's version
 *   (R496: so must every other dependency the walk hashes, through the same `installed`, which is
 *   the per-app `$filter=id eq <GUID>` read). `System` is always hashed (`readSystem`), and so are the dependencies of the `LethAL Control`
 *   app the server runs (`readControl`, which must report `controlVersion()`): today only Test
 *   Runner, which runs every test.
 * - `declared`: a Microsoft app by id and DECLARED version only (`M <id> <version>`), plus a
 *   `K declared` line so such a fingerprint never equals a bytes one. The fallback for a backend
 *   with no package folder (D6).
 * - `folder` (R435): a Microsoft app is hashed by the bytes of its package in the folders the
 *   backend is handed (al-runner v3's `--package-cache`), walked like any other dependency, with
 *   `Application` queued by its id. No System, no control app, no installed check (v3 publishes
 *   nothing); a Microsoft app missing from the folders is looked up as a `*.Source.zip` in the
 *   backend's artifact cache (`SourceZipReader`, folders first as v3 prefers them), and refuses by
 *   name when found in neither. Tagged `K folder`. Chosen
 *   by `testAppDependencies`; no backend returns it from `microsoftMode`.
 */
export type MicrosoftMode =
  | {
      readonly kind: "bytes";
      readSystem(): Promise<PublishedPackageRead>;
      readControl(): Promise<PublishedPackageRead>;
      controlVersion(): Promise<string>;
      installed(appId: string): Promise<readonly InstalledPackage[]>;
    }
  | { readonly kind: "declared" }
  | { readonly kind: "folder" };

/**
 * PR-457 (R1230): the content digest of the package AS SERVED (a Ready-to-Run wrapper is hashed
 * whole, its embedded app included). Zip timestamps, entry order and compression level do not
 * count. Lines: `H <sha256 of the bytes before the first local header>`, then per entry sorted by
 * raw UTF-8 name bytes `E <name>\t<size>\t<sha256 of the uncompressed bytes>`.
 * `DependencyUnreadableError` naming `what` when any entry cannot be read; never a partial digest.
 * `withHeader` false leaves the `H` line out: only for `sourceLessLine`, which checks the header's shape itself.
 */
export function packageContentDigest(buf: Buffer, what: string, withHeader = true): string {
  try {
    const rows: { nameBytes: Buffer; line: string }[] = [];
    const walk = packageEntries(buf);
    let step = walk.next();
    for (; step.done !== true; step = walk.next()) {
      const e = step.value;
      // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
      if (/[\u0000-\u001f]/.test(e.name)) {
        throw new Error(`entry name ${JSON.stringify(e.name)} holds a control character`);
      }
      rows.push({
        nameBytes: e.nameBytes,
        line: `E ${e.name}\t${e.uncompressedSize}\t${sha256(e.data)}`,
      });
    }
    rows.sort((a, b) => Buffer.compare(a.nameBytes, b.nameBytes));
    const head = withHeader ? [`H ${sha256(buf.subarray(0, step.value.headerEnd))}`] : [];
    return sha256([...head, ...rows.map((r) => r.line)].join("\n"));
  } catch (err) {
    throw new DependencyUnreadableError(
      `the package read for ${what} has no readable content: ${message(err)}`,
    );
  }
}

/** A dependency without AL source that was taken by its raw bytes, because two downloads of it cannot be compared (R1582). */
export interface NotCompared {
  readonly id: string;
  readonly name: string;
  readonly why: string;
  readonly sha256: string;
}

/** Each package with its reason, for a message. */
export const namesOfNotCompared = (packages: readonly NotCompared[]): string =>
  packages.map((p) => `"${p.name}" (${p.id}): ${p.why}`).join("; ");

/** The packages of `now` whose bytes `before` does not hold: each reads as changed, whether it changed or not (R1582). */
export function describeNotCompared(
  now: readonly NotCompared[],
  before: readonly NotCompared[] = [],
): string | undefined {
  const known = new Set(before.map((p) => `${p.id} ${p.sha256}`));
  const moved = now.filter((p) => !known.has(`${p.id} ${p.sha256}`));
  if (moved.length === 0) return undefined;
  return `a dependency without AL source that cannot be compared with an earlier download, so it counts as changed: ${namesOfNotCompared(moved)} (R1582; another dependency may have changed too)`;
}

/** A real date and time: a placeholder such as year 0001 says nothing about the build. */
const BUILD_TIME = /^20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/;
const PACKAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NO_ID = "00000000-0000-0000-0000-000000000000";

/**
 * R1582: what identifies a package WITHOUT `.al` entries on a BC server, or why nothing does (it then stays by raw bytes).
 * `e1:<digest of its entries> <the installed row's package id>`. The build time is in the manifest, so it is in the digest.
 * Both are asked for: a changed procedure body shows in nothing else, and equal entries without them prove nothing.
 */
function sourceLessLine(
  whole: Buffer,
  app: Buffer,
  manifest: string,
  row: InstalledPackage,
  what: string,
): { readonly line: string } | { readonly why: string } {
  if (app !== whole) return { why: "it is a Ready-to-Run package" };
  if (!hasNavxShape(whole)) return { why: "it is signed or has an unknown shape" };
  if (!BUILD_TIME.test(soleBuildTimestamp(manifest)?.value ?? "")) {
    return { why: "its manifest holds no usable build time" };
  }
  const id = row.packageId?.toLowerCase();
  if (id === undefined || !PACKAGE_ID.test(id) || id === NO_ID) {
    return { why: "the server's row of the installed app holds no usable package id" };
  }
  try {
    return { line: `e1:${packageContentDigest(whole, what, false)} ${id}` };
  } catch (err) {
    if (!(err instanceof DependencyUnreadableError)) throw err;
    return { why: err.message };
  }
}

/** A package's identity and manifest, or `DependencyUnreadableError` naming `what`. */
function openPackage(
  bytes: PublishedPackageRead,
  what: string,
): {
  /** The file as served, and the app in it (the same buffer unless it is a Ready-to-Run wrapper). */
  whole: Buffer;
  app: Buffer;
  bytes: Uint8Array;
  identity: ReturnType<typeof readAppIdentity>;
  manifest: string;
  /** PR-457: the content digest (timestamps, entry order and compression do not count). */
  content(): string;
  /** `DependencyPackage.sourceSha256`. It is only named in a report, so files that cannot be read stop nothing. */
  source(): string | undefined;
} {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    throw new DependencyUnreadableError(
      `the package of ${what} could not be read${causeOf(bytes)}`,
    );
  }
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    // R820: a Ready-to-Run wrapper reads as its embedded app. The caller still hashes the file's bytes.
    const app = unwrapSymbolPackage(buf);
    const identity = readAppIdentity(app);
    const manifest = readPackageEntry(app, "NavxManifest.xml");
    if (manifest === null) throw new Error("no NavxManifest.xml");
    return {
      whole: buf,
      app,
      bytes,
      identity,
      manifest: manifest.toString("utf8"),
      content: () => packageContentDigest(buf, what),
      source: () => {
        try {
          return publishedAlSourceSetSha256(app);
        } catch {
          return undefined;
        }
      },
    };
  } catch (err) {
    throw new DependencyUnreadableError(
      `the package read for ${what} is not a readable app package: ${message(err)}`,
    );
  }
}

/**
 * The dependency fingerprint of an app whose inputs are `root`. `target` is the app under test,
 * which is not hashed (see the module comment) but whose own dependencies are walked from its
 * project's `app.json`. Packages are read one at a time, and each is dropped once hashed; the
 * lines are sorted, so the walk order does not matter.
 *
 * `onPackages` gets the packages the test app and the app under test need, for the report. They are not part of the
 * fingerprint. System and what only the control app needs are left out: an al-runner run has neither.
 * `onNotCompared` gets the packages a BC walk could not compare (R1582), for a warning or a refusal.
 */
export async function dependencyFingerprint(
  root: AppInputs,
  read: PackageReader,
  microsoft: MicrosoftMode,
  target?: { readonly id: string; readonly inputs: AppInputs },
  sourceZips?: SourceZipReader,
  onPackages?: (packages: DependencyPackages) => void,
  onNotCompared?: (packages: readonly NotCompared[]) => void,
): Promise<string> {
  const notCompared: NotCompared[] = [];
  const lines = new Set<string>();
  const seen = new Set<string>();
  const queue: AppDependency[] = [];
  const bytesMode = microsoft.kind === "bytes" ? microsoft : undefined;
  const found: FoundPackage[] = [];
  /** Who needs what: the walk meets an app once, so its order cannot say who needs it. */
  const needs = new Map<string, Set<string>>();
  const enqueue = (i: AppInputs, owner: string): void => {
    const ids = needs.get(owner) ?? new Set<string>();
    needs.set(owner, ids);
    for (const d of i.dependencies) ids.add(d.id);
    if (i.application !== undefined) {
      lines.add(`M application ${i.application}`);
      // R-385: a real suite reaches Base and System Application through this meta app.
      if (microsoft.kind !== "declared") {
        ids.add(APPLICATION_APP_ID);
        queue.push({
          id: APPLICATION_APP_ID,
          name: "Application",
          publisher: "Microsoft",
          version: i.application,
        });
      }
    }
    if (i.platform !== undefined) lines.add(`M platform ${i.platform}`);
    queue.push(...i.dependencies);
  };
  if (microsoft.kind === "declared") {
    lines.add("K declared");
  } else if (bytesMode === undefined) {
    lines.add("K folder");
  } else {
    // R-385 platform root: System, always. It is not an extension: no installed check.
    const system = openPackage(await bytesMode.readSystem(), 'the platform package "System"');
    if (system.identity.name !== "System" || !isMicrosoft(system.identity.publisher)) {
      throw new DependencyUnreadableError(
        `the platform package read for "System" is "${system.identity.name}" by "${system.identity.publisher}", not Microsoft's System`,
      );
    }
    // PR-457 (R1230): BC serves a different zip of System per server instance (measured across restarts, R1230), so hash its content, not its bytes.
    lines.add(`P content c1:${system.content()}`);
    enqueue(appInputsOfManifest(system.manifest), "System");
    // R-385 control root: the dependencies of the control app the server RUNS (Test Runner). Its
    // own bytes are not hashed (limit L3); its version proves the served package is the running one.
    const control = openPackage(await bytesMode.readControl(), 'the control app "LethAL Control"');
    if (control.identity.id.toLowerCase() !== CONTROL_APP_ID) {
      throw new DependencyUnreadableError(
        `the package served for the control app "LethAL Control" is app ${control.identity.id} ("${control.identity.name}"), not ${CONTROL_APP_ID}`,
      );
    }
    let running: string;
    try {
      running = await bytesMode.controlVersion();
    } catch (err) {
      throw new DependencyUnreadableError(
        `the running control app "LethAL Control" did not report its version: ${message(err)}`,
      );
    }
    if (control.identity.version !== running) {
      throw new DependencyUnreadableError(
        `the package served for the control app "LethAL Control" is version ${control.identity.version}, but the running one reports ${running}`,
      );
    }
    queue.push(...appInputsOfManifest(control.manifest).dependencies);
  }
  enqueue(root, TEST_APP);
  const targetId = target?.id.toLowerCase();
  for (let dep = queue.shift(); dep !== undefined; dep = queue.shift()) {
    if (seen.has(dep.id)) continue;
    seen.add(dep.id);
    if (dep.id === targetId && target !== undefined) {
      lines.add(`T ${dep.id}`);
      enqueue(target.inputs, dep.id);
      continue;
    }
    if (microsoft.kind === "declared" && isMicrosoft(dep.publisher)) {
      lines.add(`M ${dep.id} ${dep.version}`);
      continue;
    }
    const packages = await read(dep);
    if (
      ("unread" in packages || packages.length === 0) &&
      microsoft.kind === "folder" &&
      isMicrosoft(dep.publisher)
    ) {
      // B1: v3 takes some Microsoft test libraries from its artifact cache, not a package folder.
      // The package folders were tried first because v3 prefers them when both hold the app.
      // D1: every zip carrying the id is hashed, as every folder .app is.
      const zips = (await sourceZips?.(dep)) ?? [];
      for (const zip of zips) {
        lines.add(`X ${dep.id} ${sha256(zip.bytes)}`);
        enqueue(zip.inputs, dep.id);
        found.push({ ...dep, version: zip.version });
      }
      if (zips.length > 0) continue;
    }
    if ("unread" in packages || packages.length === 0) {
      const base = "unread" in packages ? packages.unread : undefined;
      const searched =
        sourceZips !== undefined && microsoft.kind === "folder" && isMicrosoft(dep.publisher)
          ? `no *.Source.zip for it in ${sourceZips.dir}`
          : undefined;
      const parts = [base, searched].filter((x) => x !== undefined);
      const cause = parts.length > 0 ? ` (${parts.join(", and ")})` : "";
      throw new DependencyUnreadableError(
        `the package of dependency "${dep.name}" (${dep.publisher}, ${dep.id}) could not be read${cause}`,
      );
    }
    for (const bytes of packages) {
      const what = `dependency "${dep.name}" (${dep.id})`;
      const { whole, app, identity, manifest, source } = openPackage(bytes, what);
      if (identity.id.toLowerCase() !== dep.id) {
        throw new DependencyUnreadableError(
          `the package read for dependency "${dep.name}" (${dep.id}) is app ${identity.id} ("${identity.name}"), not that dependency`,
        );
      }
      // R496 (F5): EVERY extension the walk hashes, partner ones and transitive ones included, must
      // be the installed one: a partner dependency served at v2 while v1 is installed would
      // otherwise fingerprint v2 for a run that measured v1. Each check is the per-app
      // `$filter=id eq <GUID>` read (`fetchExtensionRows`), never a list.
      const row =
        bytesMode === undefined
          ? undefined
          : await checkInstalled(bytesMode, dep, identity.version);
      const entries =
        row !== undefined && !listPackageEntries(app).some(isAlSourceEntry)
          ? sourceLessLine(whole, app, manifest, row, what)
          : undefined;
      if (entries !== undefined && "line" in entries) {
        lines.add(`X ${dep.id} ${entries.line}`);
      } else {
        const raw = sha256(bytes);
        lines.add(`X ${dep.id} ${raw}`);
        if (entries !== undefined) {
          notCompared.push({ id: dep.id, name: identity.name, why: entries.why, sha256: raw });
        }
      }
      enqueue(appInputsOfManifest(manifest), dep.id);
      if (onPackages === undefined) continue;
      const sourceSha256 = isMicrosoft(identity.publisher) ? undefined : source();
      found.push({
        id: dep.id,
        name: identity.name,
        publisher: identity.publisher,
        version: identity.version,
        ...(sourceSha256 !== undefined ? { sourceSha256 } : {}),
      });
    }
  }
  // "declared" did not read Microsoft's apps, so a list would claim too much: none, and the merge says "not known".
  if (microsoft.kind !== "declared")
    onPackages?.({
      appRead: targetId !== undefined && seen.has(targetId),
      packages: packagesOf(found, needs, targetId),
    });
  onNotCompared?.(notCompared);
  return sha256([...lines].sort().join("\n"));
}

/** The test app's key in `needs`; no app id is spelled so. */
const TEST_APP = "test app";

/** One package the walk read. */
interface FoundPackage extends AppDependency {
  readonly sourceSha256?: string;
}

function packagesOf(
  found: readonly FoundPackage[],
  needs: ReadonlyMap<string, ReadonlySet<string>>,
  targetId: string | undefined,
): DependencyPackage[] {
  const reach = (from: string): ReadonlySet<string> => {
    const out = new Set<string>();
    const todo = [...(needs.get(from) ?? [])];
    for (let id = todo.pop(); id !== undefined; id = todo.pop()) {
      if (out.has(id)) continue;
      out.add(id);
      todo.push(...(needs.get(id) ?? []));
    }
    return out;
  };
  const byTests = reach(TEST_APP);
  const byApp: ReadonlySet<string> =
    targetId !== undefined && byTests.has(targetId) ? reach(targetId) : new Set();
  const byId = new Map<string, FoundPackage[]>();
  for (const f of found) byId.set(f.id, [...(byId.get(f.id) ?? []), f]);
  return [...byId]
    .filter(([id]) => byTests.has(id))
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .flatMap(([id, all]): DependencyPackage[] => {
      const [first] = all;
      if (first === undefined) return [];
      const { sourceSha256 } = first;
      return [
        {
          id,
          name: first.name,
          publisher: first.publisher,
          versions: [...new Set(all.map((f) => f.version))].sort(),
          usedBy: byApp.has(id) ? "app" : "tests",
          // Several copies: only when all hold the same source, because which one is loaded is not known.
          ...(sourceSha256 !== undefined && all.every((f) => f.sourceSha256 === sourceSha256)
            ? { sourceSha256 }
            : {}),
        },
      ];
    });
}

/**
 * R-385 D2 (R496: any publisher's): a package the server serves must be the one INSTALLED: exactly
 * one installed row, at the hashed manifest's version. `dev/packages` returns "a version you have",
 * which during a staged upgrade may be published but not installed; hashing that would call it
 * resident. R373: the env-tool deferred digest step applies it to every app its hook published.
 * R496: an `UnfilteredExtensionsQueryError` (a read not filtered by one app id, refused before it
 * was sent) is a caller-contract violation inside LethAL, so it propagates: it is never read as
 * "not installed", which would only make the run unproven. Returns that one row.
 */
export async function checkInstalled(
  mode: Extract<MicrosoftMode, { kind: "bytes" }>,
  dep: AppDependency,
  served: string,
): Promise<InstalledPackage> {
  let installed: readonly InstalledPackage[];
  try {
    installed = await mode.installed(dep.id);
  } catch (err) {
    if (err instanceof UnfilteredExtensionsQueryError) throw err;
    throw new DependencyUnreadableError(
      `the installed version of "${dep.name}" (${dep.id}) could not be read: ${message(err)}`,
    );
  }
  const [row] = installed;
  if (installed.length !== 1 || row === undefined || row.version !== served) {
    throw new DependencyUnreadableError(
      `"${dep.name}" (${dep.id}): the server serves version ${served}, but its installed version(s) are [${installed.map((r) => r.version).join(", ")}]; exactly one installed row at the served version is required`,
    );
  }
  return row;
}

/** R-372's read: bcdev's `fetchPublishedAppPackage`, the package the SERVER holds. */
export function publishedPackageReader(
  fetchPackage: (app: {
    readonly publisher: string;
    readonly name: string;
  }) => Promise<PublishedPackageRead>,
): PackageReader {
  return async (dep) => {
    const bytes = await fetchPackage({ publisher: dep.publisher, name: dep.name });
    if (bytes === undefined) {
      return { unread: "this configuration cannot request it (no dev server or no credentials)" };
    }
    return isUnread(bytes) ? bytes : [bytes];
  };
}

/**
 * al-runner: the `.app` files in the package folders the run hands it (`--package-cache`). The
 * folders are indexed once by app id, reading each package's manifest and dropping the bytes.
 */
export function packageFolderReader(dirs: readonly string[]): PackageReader {
  let index: Map<string, string[]> | undefined;
  const build = async (): Promise<Map<string, string[]>> => {
    const out = new Map<string, string[]>();
    for (const dir of dirs) {
      let names: string[];
      try {
        names = await readdir(dir);
      } catch {
        continue;
      }
      for (const n of names.filter((x) => x.toLowerCase().endsWith(".app")).sort()) {
        const path = join(dir, n);
        let id: string;
        try {
          id = symbolPackageId(await readFile(path)).toLowerCase();
        } catch {
          continue; // not an app package: it cannot be the dependency either
        }
        const list = out.get(id);
        if (list === undefined) out.set(id, [path]);
        else list.push(path);
      }
    }
    return out;
  };
  return async (dep) => {
    index ??= await build();
    const paths = index.get(dep.id);
    if (paths === undefined) return { unread: "no package for it in the package folders" };
    return Promise.all(paths.map(async (p) => new Uint8Array(await readFile(p))));
  };
}

/** B1: the apps v3 keeps as source zips in its artifact cache: each zip's bytes, and the inputs
 *  read from the `app.json` inside it. Several when the cache holds more than one zip for the
 *  app (all are hashed); empty when it holds none. `dir` is where it looks, for the refusal. */
export type SourceZipReader = ((dep: AppDependency) => Promise<readonly SourceZip[]>) & {
  readonly dir?: string;
};
interface SourceZip {
  readonly bytes: Uint8Array;
  readonly inputs: AppInputs;
  /** Its app.json's; "" when it names none. */
  readonly version: string;
}

/**
 * The `*.Source.zip` files in `dir` (v3's `<cache>/artifacts/<build>/apps`), indexed once by the
 * `id` in each zip's `app.json`. A missing folder or an unreadable zip holds no app. Hashed by the
 * zip's own bytes; the `.json` sidecar next to it carries no app id.
 */
export function sourceZipReader(dir: string): SourceZipReader {
  let index: Map<string, SourceZip[]> | undefined;
  const build = async () => {
    const out = new Map<string, SourceZip[]>();
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return out;
    }
    for (const n of names.filter((x) => x.toLowerCase().endsWith(".source.zip")).sort()) {
      try {
        const bytes = new Uint8Array(await readFile(join(dir, n)));
        const text = readPackageEntry(Buffer.from(bytes), "app.json")?.toString("utf8");
        if (text === undefined) continue;
        const json = JSON.parse(text.replace(/^﻿/, "")) as Record<string, unknown>;
        const id = str(json.id);
        if (id !== undefined) {
          const key = id.toLowerCase();
          const zip = { bytes, inputs: appInputsOfAppJson(json), version: str(json.version) ?? "" };
          out.set(key, [...(out.get(key) ?? []), zip]);
        }
      } catch {
        // not a readable source zip: it cannot be the dependency either
      }
    }
    return out;
  };
  const read: SourceZipReader = Object.assign(
    async (dep: AppDependency) => {
      index ??= await build();
      return index.get(dep.id) ?? [];
    },
    { dir },
  );
  return read;
}

/** The app under test, for `dependencyFingerprint`'s `target`: its project's app.json. R205: from
 *  `snapshot` when given, where a missing `app.json` is unreadable, never a disk read. */
export async function targetOf(
  projectDir: string,
  snapshot?: ReadonlyMap<string, Buffer>,
): Promise<{ readonly id: string; readonly inputs: AppInputs }> {
  let json: unknown;
  try {
    const bytes = snapshot?.get("app.json");
    if (snapshot !== undefined && bytes === undefined) {
      throw new Error("the source snapshot holds no app.json");
    }
    const text = bytes?.toString("utf8") ?? (await readFile(join(projectDir, "app.json"), "utf8"));
    json = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (err) {
    throw new DependencyUnreadableError(
      `the target project's app.json could not be read (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  const id = str((json as Record<string, unknown>).id);
  if (id === undefined)
    throw new DependencyUnreadableError("the target project's app.json has no id");
  return { id: id.toLowerCase(), inputs: appInputsOfAppJson(json) };
}

/**
 * The bcdev step on its own (the build measures its live cost with it: see
 * scripts/r371-reach-measure/dep-download.ts). Reads the PUBLISHED test app for its dependency
 * list, then every dependency's resident package (Microsoft ones as `microsoft` says).
 */
export async function bcdevDependencyFingerprint(
  fetchPackage: (app: {
    readonly publisher: string;
    readonly name: string;
  }) => Promise<PublishedPackageRead>,
  testDir: string,
  projectDir: string,
  microsoft: MicrosoftMode,
): Promise<string> {
  const local = JSON.parse(
    (await readFile(join(testDir, "app.json"), "utf8")).replace(/^\uFEFF/, ""),
  ) as {
    name?: unknown;
    publisher?: unknown;
  };
  const name = str(local.name);
  const publisher = str(local.publisher);
  if (name === undefined || publisher === undefined)
    throw new DependencyUnreadableError("the test project's app.json names no name and publisher");
  const bytes = await fetchPackage({ publisher, name });
  if (!(bytes instanceof Uint8Array)) {
    throw new DependencyUnreadableError(
      `the published test app "${name}" could not be read${causeOf(bytes)}`,
    );
  }
  return dependencyFingerprint(
    appInputsOfPackage(bytes),
    publishedPackageReader(fetchPackage),
    microsoft,
    await targetOf(projectDir),
  );
}

/** R687: one installed app as the control app's `InstalledApps` names it. */
export interface InstalledAppRow {
  /** Lowercase GUID, no braces. */
  readonly id: string;
  /** `major.minor.build.revision`. */
  readonly version: string;
}

/** R687: a row of the installed-app list that is not `{id, version}` as the control app writes it. */
export class InstalledAppsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InstalledAppsError";
  }
}

const INSTALLED_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INSTALLED_VERSION_RE = /^\d+\.\d+\.\d+\.\d+$/;

/**
 * R687: the sorted `"<id> <version>"` lines of the installed apps, minus `excludeIds` (compared
 * lowercase). Refuses a malformed row by throwing `InstalledAppsError`: a list that cannot be read is never read as a shorter one. An empty list
 * after exclusion is a real answer (a server that holds only this run's apps).
 */
export function installedAppsLines(
  rows: readonly InstalledAppRow[],
  excludeIds: ReadonlySet<string>,
): string[] {
  const excluded = new Set([...excludeIds].map((i) => i.toLowerCase()));
  const lines: string[] = [];
  for (const r of rows) {
    const row = r as Partial<Record<keyof InstalledAppRow, unknown>> | null;
    if (
      typeof row?.id !== "string" ||
      !INSTALLED_ID_RE.test(row.id) ||
      typeof row.version !== "string" ||
      !INSTALLED_VERSION_RE.test(row.version)
    ) {
      throw new InstalledAppsError(
        `an installed-app row is not {id: lowercase GUID, version: major.minor.build.revision}: ${JSON.stringify(r)}`,
      );
    }
    if (!excluded.has(row.id)) lines.push(`${row.id} ${row.version}`);
  }
  return lines.sort();
}

/** R687: the `I` line's input, a SHA-256 hex of `installedAppsLines`. */
export function installedAppsDigest(
  rows: readonly InstalledAppRow[],
  excludeIds: ReadonlySet<string>,
): string {
  return sha256(installedAppsLines(rows, excludeIds).join("\n"));
}

/** R687: an installed-app list as read, with the lines it was hashed from (to name what moved). */
export interface InstalledAppsRead {
  readonly digest: string;
  readonly lines: readonly string[];
}

/**
 * R687: reads the server's installed apps through `backend.installedApps` and hashes them without
 * `excludeIds`. `undefined` only when the backend has no such read (al-runner: no server, so no `I`
 * line). A read that fails throws; it is never answered as "no apps".
 */
export async function readInstalledApps(
  backend: { readonly installedApps?: () => Promise<readonly InstalledAppRow[]> },
  excludeIds: ReadonlySet<string>,
): Promise<InstalledAppsRead | undefined> {
  if (backend.installedApps === undefined) return undefined;
  const lines = installedAppsLines(await backend.installedApps(), excludeIds);
  return { digest: sha256(lines.join("\n")), lines };
}

/** R687: the ids whose `id version` line is in one list and not the other, sorted. */
export function changedInstalledIds(a: readonly string[], b: readonly string[]): string[] {
  const sa = new Set(a);
  const sb = new Set(b);
  const ids = new Set<string>();
  for (const l of a) if (!sb.has(l)) ids.add(l.split(" ")[0] ?? l);
  for (const l of b) if (!sa.has(l)) ids.add(l.split(" ")[0] ?? l);
  return [...ids].sort();
}

/** R687: the app id in a project directory's `app.json`, lowercase. */
export async function readAppJsonId(dir: string): Promise<string> {
  let json: unknown;
  try {
    json = JSON.parse((await readFile(join(dir, "app.json"), "utf8")).replace(/^﻿/, ""));
  } catch (err) {
    throw new DependencyUnreadableError(
      `the app.json in ${dir} could not be read (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  const id = str((json as Record<string, unknown>).id);
  if (id === undefined) throw new DependencyUnreadableError(`the app.json in ${dir} has no id`);
  return id.toLowerCase();
}

/**
 * R687: the ids the installed list leaves out, and only these: this run's target, its test app,
 * every other app its config publishes, and the control app. NOT the target registry (its rows
 * are never deleted, so an app LethAL once instrumented would leave the list for good).
 */
export function installedExclusions(ids: Iterable<string>): ReadonlySet<string> {
  return new Set([...ids, CONTROL_APP_ID].map((i) => i.toLowerCase()));
}
