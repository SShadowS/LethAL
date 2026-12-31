/**
 * PR-918 (design draft 4, steps 2, 4, 5): the pure parts of the login-replay run. The census (the ids a login asks), the
 * guard check (does each test codeunit's second entry replay) and the per-daemon line. Everything here is a function of
 * strings and numbers; the backend does the I/O. Warnings only, no SessionReport field.
 */
import { parseLoginStartLine } from "./al-runner-v3-login-replay-fact";

/** Warning codes (B-2's compare reads these exactly). */
export const LOGIN_CENSUS_CODE = "al-runner-v3-login-census";
export const LOGIN_CENSUS_FAILED_CODE = "al-runner-v3-login-census-failed";
export const LOGIN_GUARD_CODE = "al-runner-v3-login-guard-check";
export const LOGIN_DAEMON_CODE = "al-runner-v3-login-replay-daemon";

/** The two body ids of the guard check: no site asks them, so the suite runs unmutated. */
export const GUARD_BODY_IDS = ["G1", "G2"] as const;

/** `login-ids.txt` for a set: one id per line, sorted, never zero bytes (alc refuses an empty resource, AL0866). */
export const loginIdsText = (ids: Iterable<string>): string => {
  const sorted = [...new Set(ids)].sort();
  return sorted.length === 0 ? "\n" : `${sorted.join("\n")}\n`;
};

/** The complete `login start:` lines of a daemon's stderr (the text after the last newline may be half written), parsed. */
export function loginStartsOf(
  stderr: string,
): readonly NonNullable<ReturnType<typeof parseLoginStartLine>>[] {
  const out: NonNullable<ReturnType<typeof parseLoginStartLine>>[] = [];
  for (const line of stderr.split("\n").slice(0, -1)) {
    if (!/^\s*login start:/.test(line)) continue;
    const p = parseLoginStartLine(line);
    if (p === undefined) {
      throw new Error(`a 'login start:' line does not parse: ${line.slice(0, 200)} (PR-918)`);
    }
    out.push(p);
  }
  return out;
}

export const censusOkText = (ids: readonly string[], ms: number): string =>
  `[lethal] ${LOGIN_CENSUS_CODE}: ${ids.length} login id(s) in ${ms} ms: ${ids.length === 0 ? "none (the census ran and parsed: no login asked a mutation id)" : ids.join(",")}; login-ids.txt is now fixed for the run (PR-918)`;

export const censusFailedText = (why: string, ms: number): string =>
  `[lethal] ${LOGIN_CENSUS_FAILED_CODE}: ${why} (after ${ms} ms); login replay is OFF for this run: its daemons start with ALRUNNER_LOGIN_REPLAY=0 and every id is a body id (PR-918)`;

/**
 * The guard check's warning. `missed` are the test codeunit ids where neither of the two entries replayed; `unread` are the ones the
 * check could not read (no `login start:` line, a timeout, an error), each with its reason. All codeunits missed: the run
 * says replay did nothing. The wall time is the check's cost: it runs every test codeunit twice per deploy.
 */
export function guardText(
  checked: number,
  missed: readonly number[],
  unread: readonly { readonly cu: number; readonly why: string }[],
  ms: number,
): string {
  const parts: string[] = [];
  if (missed.length > 0)
    parts.push(
      `${missed.length} test codeunit(s) did not replay their second entry: ${missed.join(",")}`,
    );
  if (unread.length > 0)
    parts.push(
      `${unread.length} test codeunit(s) unread: ${unread.map((u) => `${u.cu} (${u.why})`).join("; ")}`,
    );
  const nothing = checked > 0 && missed.length === checked;
  return `[lethal] ${LOGIN_GUARD_CODE}: ${checked} test codeunit(s) checked in ${ms} ms; ${parts.length === 0 ? "in every one at least one entry replayed its login" : parts.join("; ")}${nothing ? "; replay did nothing in this run" : ""}; their entries run as usual, a miss costs time and never a verdict (PR-918)`;
}

/** One line per replay daemon life, at close, from its whole stderr. */
export function daemonLifeText(lane: number, stderr: string): string {
  const starts = loginStartsOf(stderr);
  const last = starts[starts.length - 1];
  if (last === undefined)
    return `[lethal] ${LOGIN_DAEMON_CODE}: lane ${lane}: the replay daemon printed no 'login start:' line (PR-918)`;
  const most = Math.max(...starts.map((s) => s.kept));
  return `[lethal] ${LOGIN_DAEMON_CODE}: lane ${lane}: ${last.replayed} replayed, most recordings kept ${most}, ${last.notImaged} not imaged, ${last.tooLarge} too large, ${last.refused} refused by the gate, ${last.noKey} no key, over ${starts.length} request(s) (PR-918)`;
}
