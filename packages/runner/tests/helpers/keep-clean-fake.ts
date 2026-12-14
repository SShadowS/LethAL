/** PR-749: a fake answer to the two requests of `serve-keep-clean`, and PR-442's control runs as a clean build gives them. */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ENTRY_MODES,
  ENTRY_RESOURCE,
  type EntryRun,
  entryRequestBody,
} from "../../src/al-runner-v3-contract";
import { KEEP_CLEAN_FACT } from "../../src/al-runner-v3-keep-clean";

export type FakeRow = { name: string; status: string; notRun?: boolean; message?: string };
type Entry = {
  id: string;
  test: string;
  resources: Record<string, string>;
  excludeTests?: string[];
};
export const entriesOf = (req: Record<string, unknown>): Entry[] => (req.entries ?? []) as Entry[];

/** The app of a `serve-keep-clean` request (its copies live under a folder of that name); `undefined` for any other. */
export const keepCleanAppOf = (req: Record<string, unknown>): string | undefined => {
  const parts = Array.isArray(req.sourcePaths) ? String(req.sourcePaths[0]).split(/[\\/]/) : [];
  return parts.at(-2) === KEEP_CLEAN_FACT ? parts.at(-1) : undefined;
};

export const readerText = (kv: Record<string, string>): string =>
  `MEASURED ${Object.entries(kv)
    .map(([k, v]) => `${k}=${v}`)
    .join(" ")}`;
export const cleanReading = (res: string): Record<string, string> => ({
  lasterr: "[]",
  selector: res,
  fresh: res,
  appSI: "0",
  testSI: "0",
  global: "0",
  lib: "0",
  workdate: "2026-12-14",
  language: "1033",
  temp: "0",
  static: "0",
  manual: "0",
  rows: "0",
  iso: "No",
  seq: "No",
});

/**
 * Each cell's codeunit answers with its rows of `rows`; each reader reads clean, unless `read` changes its values. A
 * reader in a cell's own entry (the control request) sees the cell's write.
 */
export function keepCleanAnswer(
  req: Record<string, unknown>,
  rows: readonly FakeRow[],
  read: (entry: string, kv: Record<string, string>) => Record<string, string> = (_, kv) => kv,
): { tests: Record<string, unknown>[]; summary: Record<string, unknown> } {
  const reader = (e: Entry, name: string, own: Record<string, string>) => ({
    name,
    entry: e.id,
    status: "fail",
    message: readerText(read(e.id, { ...cleanReading(e.resources[ENTRY_RESOURCE] ?? ""), ...own })),
  });
  return {
    tests: entriesOf(req).flatMap((e): Record<string, unknown>[] =>
      e.test.endsWith(".")
        ? [
            ...rows.filter((r) => r.name.startsWith(e.test)).map((r) => ({ ...r, entry: e.id })),
            ...(e.excludeTests === undefined
              ? [reader(e, `${e.test}ZZ_P749Reader`, { appSI: "7" })]
              : []),
          ]
        : [reader(e, e.test, {})],
    ),
    summary: { timings: { engineKept: true } },
  };
}

/** PR-442: what `current` answers an entry request (probe v2's rows): a clean reader per entry, a carrying control after the writer. */
export function entryAnswer(req: Record<string, unknown>): {
  tests: Record<string, unknown>[];
  summary: Record<string, unknown>;
} {
  const tests: Record<string, unknown>[] = [];
  for (const e of entriesOf(req)) {
    const all = ["A_Reader1", "B_Writer", "C_Reader2"];
    const methods = e.test.endsWith(".")
      ? all.filter((m) => !(e.excludeTests ?? []).includes(`Codeunit50460.${m}`))
      : [e.test.split(".")[1] ?? ""];
    const res = e.resources[ENTRY_RESOURCE] ?? "";
    let w = false;
    for (const m of methods) {
      const name = `Codeunit50460.${m}`;
      if (m === "B_Writer") {
        w = true;
        tests.push({ name, entry: e.id, status: "pass" });
      } else
        tests.push({
          name,
          entry: e.id,
          status: "fail",
          message: `MEASURED lasterr=[] selector=${res} fresh=${res} appSI=${w ? 7 : 0} testSI=${w ? 8 : 0} global=${w ? 9 : 0} lib=${w ? 5 : 0} workdate=${w ? "2031-01-01" : "2026-11-25"} language=${w ? 1030 : 1033} temp=${w ? 1 : 0} static=${w ? 2 : 0} manual=${w ? 1 : 0} rows=0 iso=No seq=No`,
        });
    }
  }
  return { tests, summary: {} };
}

/** PR-442's six control runs; `edit` may change a row. */
export const controlRuns = (
  edit: (r: Record<string, unknown>) => Record<string, unknown> = (r) => r,
): EntryRun[] =>
  [false, true].flatMap((replay) =>
    ENTRY_MODES.map((mode) => ({
      replay,
      mode,
      answer: {
        rows: entryAnswer(entryRequestBody(mode, ["app", "tests"]))
          .tests.map(edit)
          .map((t) => ({
            entry: String(t.entry),
            name: String(t.name),
            status: String(t.status),
            message: typeof t.message === "string" ? t.message : undefined,
          })),
      },
    })),
  );

/** A keep family's folder on disk: one test codeunit per case. */
export function writeKeepFamily(dir: string, cases: readonly { readonly name: string }[]): string {
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(
    join(dir, "app.json"),
    JSON.stringify({ id: "x", name: "Fake Keep", idRanges: [{ from: 51000, to: 51099 }] }),
  );
  writeFileSync(
    join(dir, "src", "Cells.al"),
    cases
      .map(({ name }) => {
        const [cu, method] = name.split(".");
        return `codeunit ${cu?.replace("Codeunit", "")} "${cu}"\n{\n    Subtype = Test;\n\n    [Test]\n    procedure ${method}()\n    begin\n        Error('x');\n    end;\n}\n`;
      })
      .join("\n"),
  );
  return dir;
}
export const tempFolder = (): string => mkdtempSync(join(tmpdir(), "lethal-keep-clean-"));
