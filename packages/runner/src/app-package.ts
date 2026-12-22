import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { compareAppVersions } from "./app-version";

/**
 * Minimal ZIP-central-directory reader for extracting one named entry from a
 * compiled AL `.app` package.
 *
 * `.app` files are a NAV/BC-specific header PREPENDED to a standard ZIP
 * archive (`file(1)` on a compiled fixture app reports "Zip archive, with
 * extra data prepended" — verified 2026-07-18) — the End Of Central
 * Directory record must be located by scanning backward from the end of the
 * file, and every offset the central directory stores is relative to where
 * the zip portion actually starts, not byte 0 of the `.app` file. This is
 * the same "self-extracting archive" adjustment every general-purpose zip
 * reader (Python's `zipfile`, `unzip`, .NET's `ZipFile`) applies automatically.
 *
 * Deliberately hand-rolled instead of adding a zip dependency: only one
 * small, known-by-name entry (`SymbolReference.json`) is ever read, from a
 * package we just compiled ourselves.
 */
const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_DIR_SIGNATURE = 0x02014b50;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const EOCD_MIN_SIZE = 22;
const CENTRAL_DIR_FIXED_SIZE = 46;
const LOCAL_HEADER_FIXED_SIZE = 30;
const MAX_COMMENT_SIZE = 65535;

function findEndOfCentralDirectory(buf: Buffer): number {
  const start = Math.max(0, buf.length - EOCD_MIN_SIZE - MAX_COMMENT_SIZE);
  for (let i = buf.length - EOCD_MIN_SIZE; i >= start; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIGNATURE) return i;
  }
  throw new Error("not a zip archive: no End Of Central Directory record found");
}

/**
 * Reads one named entry from a package, or `null` when the package does not contain it.
 *
 * R139 check 2 reads a package the SERVER produced, where an entry's absence is ordinary rather
 * than exceptional: `NavxManifest.xml` is always there, the app's own AL source is there only when
 * the publisher included it. Distinguishing "absent" from "corrupt" is the whole point — a thrown
 * error caught and read as absence would turn a corrupt download into a confident "no source".
 */
export function readPackageEntry(buf: Buffer, entryName: string): Buffer | null {
  return listPackageEntries(buf).includes(entryName) ? extractZipEntry(buf, entryName) : null;
}

/** Every entry name in a package, in central-directory order. */
export function listPackageEntries(buf: Buffer): readonly string[] {
  const names: string[] = [];
  const eocdPos = findEndOfCentralDirectory(buf);
  const centralDirSize = buf.readUInt32LE(eocdPos + 12);
  const centralDirOffsetRaw = buf.readUInt32LE(eocdPos + 16);
  const baseOffset = eocdPos - centralDirSize - centralDirOffsetRaw;

  let pos = baseOffset + centralDirOffsetRaw;
  const centralDirEnd = pos + centralDirSize;
  while (pos < centralDirEnd) {
    if (buf.readUInt32LE(pos) !== CENTRAL_DIR_SIGNATURE) {
      throw new Error(`corrupt zip central directory at offset ${pos}`);
    }
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    names.push(
      buf.toString("utf8", pos + CENTRAL_DIR_FIXED_SIZE, pos + CENTRAL_DIR_FIXED_SIZE + nameLen),
    );
    pos += CENTRAL_DIR_FIXED_SIZE + nameLen + extraLen + commentLen;
  }
  return names;
}

/**
 * PR-457 (R1230): walks the central directory ONCE and yields each entry with its uncompressed
 * bytes, inflating one entry at a time (the caller drops each after hashing). The generator's
 * return value is `headerEnd`: the offset of the first local header, so `buf.subarray(0, headerEnd)`
 * is the header before the zip. Throws (never a partial walk) on a duplicate name, the encryption
 * flag, a method other than stored (0) or deflate (8), an inflate error, a length that differs
 * from the central directory's, or an EOCD entry count that differs from the entries walked.
 * Any reader error (RangeError, zlib) escapes as a throw too; the caller names the package.
 */
export function* packageEntries(buf: Buffer): Generator<
  {
    name: string;
    nameBytes: Buffer;
    flags: number;
    method: number;
    uncompressedSize: number;
    localOffset: number;
    data: Buffer;
  },
  { headerEnd: number }
> {
  const eocdPos = findEndOfCentralDirectory(buf);
  const centralDirSize = buf.readUInt32LE(eocdPos + 12);
  const centralDirOffsetRaw = buf.readUInt32LE(eocdPos + 16);
  const baseOffset = eocdPos - centralDirSize - centralDirOffsetRaw;
  const declared = buf.readUInt16LE(eocdPos + 10);
  const names = new Set<string>();
  let firstLocal = Number.POSITIVE_INFINITY;
  let count = 0;

  let pos = baseOffset + centralDirOffsetRaw;
  const centralDirEnd = pos + centralDirSize;
  while (pos < centralDirEnd) {
    if (buf.readUInt32LE(pos) !== CENTRAL_DIR_SIGNATURE) {
      throw new Error(`corrupt zip central directory at offset ${pos}`);
    }
    const flags = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const size = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localPos = baseOffset + buf.readUInt32LE(pos + 42);
    const nameBytes = buf.subarray(
      pos + CENTRAL_DIR_FIXED_SIZE,
      pos + CENTRAL_DIR_FIXED_SIZE + nameLen,
    );
    let name: string;
    try {
      name = new TextDecoder("utf-8", { fatal: true }).decode(nameBytes);
    } catch {
      throw new Error(`zip entry name at offset ${pos} is not valid UTF-8`);
    }
    pos += CENTRAL_DIR_FIXED_SIZE + nameLen + extraLen + commentLen;

    if (names.has(name)) throw new Error(`duplicate zip entry name ${name}`);
    names.add(name);
    firstLocal = Math.min(firstLocal, localPos);
    if ((flags & 1) !== 0) throw new Error(`zip entry ${name} is encrypted`);
    if (method !== 0 && method !== 8) {
      throw new Error(`unsupported zip compression method ${method} for ${name}`);
    }
    if (buf.readUInt32LE(localPos) !== LOCAL_HEADER_SIGNATURE) {
      throw new Error(`corrupt zip local file header for ${name}`);
    }
    const dataStart =
      localPos +
      LOCAL_HEADER_FIXED_SIZE +
      buf.readUInt16LE(localPos + 26) +
      buf.readUInt16LE(localPos + 28);
    const raw = buf.subarray(dataStart, dataStart + compressedSize);
    let data: Buffer;
    try {
      data = method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: size + 1 });
    } catch (err) {
      throw new Error(
        `zip entry ${name} cannot be inflated: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (data.length !== size) {
      throw new Error(
        `zip entry ${name} is ${data.length} bytes, the central directory says ${size}`,
      );
    }
    count++;
    yield {
      name,
      nameBytes,
      flags,
      method,
      uncompressedSize: size,
      localOffset: localPos,
      data,
    };
  }
  if (count !== declared) {
    throw new Error(`zip lists ${declared} entries in its end record but holds ${count}`);
  }
  if (!Number.isFinite(firstLocal)) throw new Error("zip holds no entries");
  return { headerEnd: firstLocal };
}

/**
 * Parses the bytes of a package's `SymbolReference.json`. AL writes a UTF-8 BOM, which is stripped.
 * R932: a Windows BC server rebuilds the package it serves and pads this entry with trailing NUL
 * bytes; those are stripped too, but a NUL anywhere else stays a parse error. Throws on bad JSON.
 */
export function parseSymbolReferenceJson(entry: Buffer): unknown {
  let text = entry.toString("utf8");
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  while (text.endsWith("\0")) text = text.slice(0, -1);
  return JSON.parse(text);
}

/** Reads and inflates one named entry from a zip (or zip-with-prepended-header) archive. */
function extractZipEntry(buf: Buffer, entryName: string): Buffer {
  const eocdPos = findEndOfCentralDirectory(buf);
  const centralDirSize = buf.readUInt32LE(eocdPos + 12);
  const centralDirOffsetRaw = buf.readUInt32LE(eocdPos + 16);
  // Bytes prepended before the zip portion actually begins (0 for a plain zip).
  const baseOffset = eocdPos - centralDirSize - centralDirOffsetRaw;

  let pos = baseOffset + centralDirOffsetRaw;
  const centralDirEnd = pos + centralDirSize;
  while (pos < centralDirEnd) {
    if (buf.readUInt32LE(pos) !== CENTRAL_DIR_SIGNATURE) {
      throw new Error(`corrupt zip central directory at offset ${pos}`);
    }
    const compressionMethod = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffsetRaw = buf.readUInt32LE(pos + 42);
    const name = buf.toString(
      "utf8",
      pos + CENTRAL_DIR_FIXED_SIZE,
      pos + CENTRAL_DIR_FIXED_SIZE + nameLen,
    );

    if (name === entryName) {
      const localPos = baseOffset + localHeaderOffsetRaw;
      if (buf.readUInt32LE(localPos) !== LOCAL_HEADER_SIGNATURE) {
        throw new Error(`corrupt zip local file header for ${entryName}`);
      }
      const localNameLen = buf.readUInt16LE(localPos + 26);
      const localExtraLen = buf.readUInt16LE(localPos + 28);
      const dataStart = localPos + LOCAL_HEADER_FIXED_SIZE + localNameLen + localExtraLen;
      const compressed = buf.subarray(dataStart, dataStart + compressedSize);
      if (compressionMethod === 0) return Buffer.from(compressed); // stored, no compression
      if (compressionMethod === 8) return inflateRawSync(compressed); // deflate
      throw new Error(`unsupported zip compression method ${compressionMethod} for ${entryName}`);
    }

    pos += CENTRAL_DIR_FIXED_SIZE + nameLen + extraLen + commentLen;
  }
  throw new Error(`zip entry not found: ${entryName}`);
}

// WIRE: ObjectTypeWrapper values, matching bc-dev-mcp's AL_OBJECT_TYPE (tw-decomp
// ObjectTypeWrapper.cs) — coverage entries report these same integers for objectType.
const OBJECT_TYPE_NAME: Record<number, string> = {
  1: "Table",
  3: "Report",
  5: "Codeunit",
  6: "XmlPort",
  8: "Page",
  9: "Query",
  // MEASURED against a live BC 28 server (2026-07-27,
  // `docs/measurements/tableextension-coverage-probe.al`), not read from documentation: a probe
  // exercising a tableextension's and a pageextension's own procedures came back as `15:<id>` and
  // `14:<id>`, under each EXTENSION's own object id rather than the base object's. Without these
  // two entries `objectTypeName` fell through to `String(objectType)`, so coverage keyed
  // `"15:79481"` while the mutant manifest keyed `"tableextension:79481"` — the two never matched
  // and every extension mutant would have been reported `no-coverage`.
  14: "PageExtension",
  15: "TableExtension",
  // R254, MEASURED on Cronus28 (2026-10-05, scripts/r254-probe/README.md): a reportextension's
  // Code Coverage rows and hub methods come back as `22:<extension id>`; the base report keeps 3.
  22: "ReportExtension",
};

// SymbolReference.json top-level arrays that carry {Id, Name, Methods: [{Id, Name}]}
// entries, keyed by the numeric object type they correspond to.
// `TableExtensions`/`PageExtensions` are measured to exist and to carry the same shape
// (probe compiled by alc 18.0.38.8509, 2026-07-28 — guessing the names was not an option: an
// array named wrong means extension members silently fall to object level). 14/15 are BC's
// numeric extension object types, measured live under R40.
const SYMBOL_ARRAYS: ReadonlyArray<{ key: string; objectType: number }> = [
  { key: "Tables", objectType: 1 },
  { key: "Reports", objectType: 3 },
  { key: "Codeunits", objectType: 5 },
  { key: "XmlPorts", objectType: 6 },
  { key: "Pages", objectType: 8 },
  { key: "Queries", objectType: 9 },
  { key: "PageExtensions", objectType: 14 },
  { key: "TableExtensions", objectType: 15 },
  // R254: `ReportExtensions` read from alc's own SymbolReference.json for the probe (same
  // {Id, Name, Methods, Target} shape); 22 measured live.
  { key: "ReportExtensions", objectType: 22 },
];

// R403 phase B: the shapes below were MEASURED with alc 18.0.2732683 (linux) on a probe test app,
// 2026-10-03: a `Subtype = Test` codeunit carries `Properties: [{"Name":"Subtype","Value":"Test"}]`
// (a Normal codeunit carries no `Properties` at all), and a method carries
// `Attributes: [{"Name":"Test"}, {"Name":"HandlerFunctions","Arguments":[...]}]`, a handler
// `[{"Name":"MessageHandler"}]`, a plain procedure no `Attributes`. A compiled-out `[Test]` is
// absent, and a namespaced codeunit sits under `Namespaces[].Namespaces[].Codeunits`.
interface SymbolMethod {
  readonly Id: number;
  readonly Name: string;
  readonly Attributes?: ReadonlyArray<{ readonly Name?: unknown }>;
}

interface SymbolObject {
  readonly Id: number;
  readonly Name: string;
  readonly Methods?: readonly SymbolMethod[];
  readonly Properties?: ReadonlyArray<{ readonly Name?: unknown; readonly Value?: unknown }>;
}

/** R403 phase B: one test method a compiled package declares (see `AppMethodIndex.compiledTests`). */
export interface CompiledTest {
  readonly codeunitId: number;
  readonly codeunitName: string;
  readonly method: string;
}

const sameWord = (v: unknown, word: string): boolean =>
  typeof v === "string" && v.toLowerCase() === word.toLowerCase();

/** A codeunit with `Subtype = Test`: the only kind whose `[Test]` methods BC runs as tests. */
function isTestCodeunit(obj: SymbolObject): boolean {
  return (obj.Properties ?? []).some(
    (p) => sameWord(p.Name, "Subtype") && sameWord(p.Value, "Test"),
  );
}

/** A method carrying the `Test` attribute. Handler attributes (`MessageHandler`, `ConfirmHandler`,
 *  ...) are not `Test`, and `HandlerFunctions` beside `Test` does not remove it. */
function isTestMethod(method: SymbolMethod): boolean {
  return (method.Attributes ?? []).some((a) => sameWord(a.Name, "Test"));
}

/**
 * Resolves `(objectType, objectId, methodId)` — the identifiers bc-dev-mcp's
 * `bcdev_test_run` coverage payload reports — to a human-readable procedure
 * name and object-type label.
 *
 * The BC coverage wire protocol (verified against a real server, 2026-07-18)
 * reports numeric `methodId`s only (e.g. `-352596841`), not names — these
 * are NOT small sequential/declaration-order ids and are NOT safely
 * guessable (they looked like process-random hash values until compared
 * against the compiled app itself). They turned out to be exactly the `Id`
 * fields the AL compiler assigns each method in the package's own
 * `SymbolReference.json` (confirmed byte-for-byte against a real compiled
 * fixture .app) — a stable identifier baked in at compile time, extractable
 * locally from the same .app `ArtifactCompiler.compile()` just produced, with no
 * extra server round-trip.
 */
export class AppMethodIndex {
  private readonly byKey = new Map<string, string>();
  private readonly declared = new Set<string>();
  private readonly tests: CompiledTest[] = [];

  private constructor() {}

  /**
   * R403 phase B: every test this compiled package declares: a method carrying the `Test`
   * attribute in a codeunit with `Subtype = Test`, at any namespace depth. This is compiled
   * membership: a `[Test]` the build compiled out of an `#if` is not in it, while the embedded
   * source still holds it (measured, plan §1). TestPage and disabled tests are in it: execution
   * refusals come later and are not membership.
   */
  compiledTests(): readonly CompiledTest[] {
    return this.tests;
  }

  static fromSymbolReference(json: unknown): AppMethodIndex {
    const index = new AppMethodIndex();
    index.ingestScope(json as Record<string, unknown>);
    return index;
  }

  /**
   * Read one scope's object arrays, then recurse into any namespaces nested inside it.
   *
   * **Issue #9's root cause, and the reason this is a walk rather than a single pass over the root.**
   * A namespaced app puts NOTHING in the root object arrays. Measured with `alc` 18.0.2668733 on one
   * codeunit compiled twice, plain and with `namespace Pageworks.Barcode.Engine;`:
   *
   * ```text
   * plain        Codeunits: [1]
   * namespaced   Codeunits: [0]   Namespaces: [1]  ->  Pageworks -> Barcode -> Engine -> Codeunits: [1]
   * ```
   *
   * One level per dotted segment, each carrying its own full set of object arrays. Reading only the
   * root therefore declared nothing at all for such an app, `declaredObjects()` came back empty,
   * every fenced-coverage row failed `LineMap.declares`, and every mutant was reported
   * `no-coverage` on a suite that killed 73 of 147 with coverage taken out of the path. Nothing
   * errored, which is what made it expensive: the report read as "your tests do not cover this".
   *
   * Namespaces are the modern default for an AppSource app, so this was never an edge case. No
   * fixture in this repository uses one, which is exactly why every gate stayed green.
   *
   * Root-level and namespaced objects are BOTH collected: AL allows a file with no `namespace`
   * beside files that have one, so the two are not alternatives.
   */
  private ingestScope(scope: Record<string, unknown>): void {
    for (const { key, objectType } of SYMBOL_ARRAYS) {
      const objects = scope[key] as SymbolObject[] | undefined;
      for (const obj of objects ?? []) {
        if (typeof obj.Id !== "number") continue;
        this.declared.add(`${objectTypeName(objectType).toLowerCase()}:${obj.Id}`);
        const testCodeunit = key === "Codeunits" && isTestCodeunit(obj);
        for (const method of obj.Methods ?? []) {
          this.byKey.set(`${objectType}:${obj.Id}:${method.Id}`, method.Name);
          if (testCodeunit && isTestMethod(method)) {
            this.tests.push({ codeunitId: obj.Id, codeunitName: obj.Name, method: method.Name });
          }
        }
      }
    }
    const nested = scope.Namespaces;
    if (!Array.isArray(nested)) return;
    for (const child of nested) {
      if (child !== null && typeof child === "object") {
        this.ingestScope(child as Record<string, unknown>);
      }
    }
  }

  /**
   * The `(objectType, objectId)` pairs THIS artifact declares, keyed `"<lowercase type>:<id>"` —
   * the same key `line-map.ts` builds, so the two can be compared directly.
   *
   * R58's scope rule. `CoverageArray` serializes the ENTIRE `Code Coverage` table (Base App, System
   * App, Test Runner, the test app, Continia Core, LethAL's own control codeunits), so the fenced
   * path needs a hard answer to "is this row from the artifact we compiled?" before it dares name a
   * procedure. The compiled package's own symbol reference is that answer — and it is the reason
   * the map must NOT be built by walking the batch dir: `prepareBatchProject` deliberately copies
   * a project's `.dependencies` sources (137 on one partner project) (R39), whose objects are published by their OWN
   * apps, and naming a member from that copied text would be R29 with extra steps.
   */
  declaredObjects(): ReadonlySet<string> {
    return this.declared;
  }

  static async fromAppFile(appPath: string): Promise<AppMethodIndex> {
    return AppMethodIndex.fromAppBytes(await readFile(appPath));
  }

  /** `fromAppFile` over bytes already read (C02-04b: the preflight's verified copy). */
  static fromAppBytes(bytes: Uint8Array): AppMethodIndex {
    const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const symbolReferenceBytes = extractZipEntry(buf, "SymbolReference.json");
    // AL writes SymbolReference.json with a UTF-8 BOM — strip it before JSON.parse.
    let text = symbolReferenceBytes.toString("utf8");
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return AppMethodIndex.fromSymbolReference(JSON.parse(text));
  }

  /** Undefined when the object/method isn't in this app's own symbol reference
   * (e.g. platform/base-app code incidentally covered) — callers should skip it. */
  lookup(objectType: number, objectId: number, methodId: number): string | undefined {
    return this.byKey.get(`${objectType}:${objectId}:${methodId}`);
  }
}

const warnedUnknownObjectTypes = new Set<number>();

/**
 * BC's numeric object type -> the name coverage keys are built from.
 *
 * An unmapped type still falls back to its number rather than throwing — aborting a run over an
 * object kind that merely APPEARS in coverage would be worse than the gap. But it now warns once
 * per type, because the silent version of this fallback is exactly what hid the extension defect:
 * coverage keyed `"15:79481"` against a manifest keying `"tableextension:79481"`, which is
 * indistinguishable from "nothing covered this object" at every downstream layer.
 */
export function objectTypeName(objectType: number): string {
  const name = OBJECT_TYPE_NAME[objectType];
  if (name !== undefined) return name;
  if (!warnedUnknownObjectTypes.has(objectType)) {
    warnedUnknownObjectTypes.add(objectType);
    console.warn(
      `[lethal] coverage reported unmapped BC object type ${objectType}; its entries key as "${objectType}:<id>" and will not match a mutant manifest that names the kind. Add it to OBJECT_TYPE_NAME (measure it — see docs/measurements/).`,
    );
  }
  return String(objectType);
}

/**
 * Issue #23: the `Runtime` the newest Microsoft `System` symbol package in `cacheDir` declares
 * (`NavxManifest.xml`, `<App ... Runtime="17.0" />` on BC 28, measured 2026-09-25). That is the
 * runtime an alc must be at least as new as, or it fails with AL1153. `undefined` when the cache
 * is absent or holds no System package; a package that is unreadable throws.
 */
export async function readSystemRuntime(cacheDir: string): Promise<string | undefined> {
  let names: string[];
  try {
    names = await readdir(cacheDir);
  } catch {
    return undefined;
  }
  let best: { version: string; runtime: string } | undefined;
  for (const name of names) {
    if (!name.toLowerCase().endsWith(".app")) continue;
    const manifest = readPackageEntry(await readFile(join(cacheDir, name)), "NavxManifest.xml");
    const app = manifest === null ? null : /<App\s[^>]*>/.exec(manifest.toString("utf8"));
    if (app === null) continue;
    const attr = (k: string) => new RegExp(`\\s${k}="([^"]*)"`).exec(app[0])?.[1];
    const version = attr("Version");
    const runtime = attr("Runtime");
    if (attr("Name") !== "System" || attr("Publisher") !== "Microsoft") continue;
    if (version === undefined || runtime === undefined) continue;
    if (best === undefined || compareAppVersions(version, best.version) > 0) {
      best = { version, runtime };
    }
  }
  return best?.runtime;
}
