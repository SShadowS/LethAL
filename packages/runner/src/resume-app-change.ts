import { createHash } from "node:crypto";
import { normaliseAppJson } from "./baseline-snapshot";
import type { FilesByName } from "./files-in-app";
import { changedFiles } from "./session-inputs";

/**
 * R1565: a verdict measured on one app is never taken over by a resume on another one. An edit that the mutant's test reaches
 * only through the mutant makes an old survivor wrong, and nothing recorded shows which edit does that. So a resume on
 * another app is refused, with what differs, so that an edit made by mistake can be undone and every verdict kept.
 */
export class ResumeAppChangedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResumeAppChangedError";
  }
}

/** The app as one run measured it. `hash` and `files` decide; `sourceFiles` only names what differs. */
export interface AppState {
  /** `runs.generation_source_sha256`: its AL, app.json (without the version) and symbols. */
  readonly hash: string | null;
  /** `sourceFilesOf`; `null`: not recorded. */
  readonly sourceFiles: Readonly<Record<string, string>> | null;
  /** `BuildInputs.appFiles`: the other files it is built with; `null`: not known. */
  readonly files: FilesByName;
}

const short = (bytes: string | Buffer): string =>
  createHash("sha256").update(bytes).digest("hex").slice(0, 16);

/**
 * Per file of the source snapshot: a hash that reads CRLF as LF, a space, and the hash of the bytes. So a message can tell an
 * edit from a checkout with other line ends. app.json is normalised, as in `hashSourceSnapshot`.
 */
export function sourceFilesOf(snapshot: ReadonlyMap<string, Buffer>): Record<string, string> {
  return Object.fromEntries(
    [...snapshot].map(([rel, raw]) => {
      const path = rel.replaceAll("\\", "/");
      const bytes = path === "app.json" ? normaliseAppJson(raw) : raw;
      // latin1 keeps every byte, so no two different files read alike.
      const text = Buffer.from(bytes).toString("latin1").replaceAll("\r\n", "\n");
      return [path, `${short(Buffer.from(text, "latin1"))} ${short(Buffer.from(bytes))}`];
    }),
  );
}

export const sameAppState = (was: AppState, now: AppState): boolean =>
  was.hash !== null &&
  was.hash === now.hash &&
  was.files !== null &&
  now.files !== null &&
  changedFiles(was.files, now.files).length === 0;

const MAX_NAMES = 10;
const START_AGAIN = "To measure the app as it is now, start without the resume flag.";

/** Why run `runId` cannot be resumed on the app as it is now, and the way on; `undefined`: it is the same app. */
export function appChangeText(runId: number, was: AppState, now: AppState): string | undefined {
  if (sameAppState(was, now)) return undefined;
  const text = (files: Readonly<Record<string, string>>) =>
    Object.fromEntries(Object.entries(files).map(([f, h]) => [f, h.split(" ")[0] ?? h]));
  const sources =
    was.sourceFiles === null || now.sourceFiles === null
      ? []
      : changedFiles(text(was.sourceFiles), text(now.sourceFiles));
  const others = was.files === null || now.files === null ? [] : changedFiles(was.files, now.files);
  const names = [...sources, ...others];
  const more = names.length - MAX_NAMES;
  const another = `run ${runId} was measured on another version of the app.`;
  if (
    was.files === null ||
    was.hash === null ||
    (was.hash !== now.hash && was.sourceFiles === null)
  )
    return `run ${runId} does not say which app its verdicts were measured on: a file of the app changed while it ran, or one could not be read. So none of them can be kept. ${START_AGAIN}`;
  if (now.files === null)
    return `the files of the app besides its AL could not be read, so nobody can tell whether it is the app run ${runId} was measured on. Make them readable and resume again.`;
  const lineEnds =
    changedFiles(was.sourceFiles ?? {}, now.sourceFiles ?? {}).length > sources.length;
  if (names.length > 0)
    return `${another} ${names.slice(0, MAX_NAMES).join(", ")}${more > 0 ? ` and ${more} more` : ""}.${lineEnds ? " The line ends of other source files differ too." : ""} To keep its verdicts, undo that and resume again. ${START_AGAIN}`;
  if (lineEnds)
    return `${another} Only the line ends of its source differ; a checkout with another line-end setting does that. To keep its verdicts, bring the old line ends back and resume again. ${START_AGAIN}`;
  return `${another} No file differs, but the preprocessor symbols in the LethAL config do. To keep its verdicts, set them as they were and resume again. ${START_AGAIN}`;
}

/** After generation: the source of a report in a dependency is another one than run `runId`'s, or that is not known. */
export const dependencyChangeText = (runId: number): string =>
  `run ${runId} was measured with another source of a report in a dependency, or that is not known. To keep its verdicts, put the old dependency back and resume again. ${START_AGAIN}`;
