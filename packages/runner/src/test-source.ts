import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";

/**
 * R1540: the source a run's test digests were taken from. Kept in the store, so that a later run
 * can compute the old side again under a new rule. It is the user's source: it stays in the store,
 * and no report, event or export carries it.
 */
export interface TestSource {
  /** `app.json`, or a published package's `NavxManifest.xml`. */
  readonly manifest: readonly [path: string, text: string];
  /** Every `.al` file. */
  readonly files: ReadonlyArray<readonly [path: string, text: string]>;
  /** The symbols the session compiled the test project with; `null` for a published package. */
  readonly buildSymbols: readonly string[] | null;
}

const hashOf = (json: string): string => createHash("sha256").update(json).digest("hex");

export function packTestSource(source: TestSource): { hash: string; gz: Uint8Array } {
  const json = JSON.stringify(source);
  return { hash: hashOf(json), gz: gzipSync(json) };
}

/** `null` ("unknown") for a row that does not unpack to the text its hash names. */
export function openTestSource(row: { hash: string; gz: Uint8Array }): TestSource | null {
  let json: string;
  try {
    json = gunzipSync(row.gz).toString("utf8");
  } catch {
    return null;
  }
  return hashOf(json) === row.hash ? (JSON.parse(json) as TestSource) : null;
}
