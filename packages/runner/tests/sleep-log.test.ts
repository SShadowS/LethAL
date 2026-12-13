import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  MAX_BEAT_GAP_MS,
  SUSPEND_LOG_CODE,
  SleepLogShapeError,
  TIMINGS_VOID_CODE,
  describeSleepVerdict,
  judgeSleepWindow,
  parseSleepLog,
  readSleepVerdict,
  suspendLogWarning,
} from "../src/sleep-log";
import { scratchDirs } from "./helpers/scratch";

/** PR-584: the server1 suspend log reader. Invented fixtures in kraken's format (q-20261201T221333-66a9650c). */
const scratch = scratchDirs();
const t = (hhmmss: string) => Date.parse(`2026-12-02T${hhmmss}Z`);
const beat = (hhmmss: string) => JSON.stringify({ alive: `2026-12-02T${hhmmss}Z` });
const sleep = (from: string | null, to: string, kind = "suspend") =>
  JSON.stringify({
    suspended: from === null ? null : `2026-12-02T${from}Z`,
    resumed: `2026-12-02T${to}Z`,
    seconds: from === null ? null : (t(to) - t(from)) / 1000,
    kind,
  });
const log = (...lines: string[]) => parseSleepLog(lines.join("\n"));

describe("PR-845: boot, shutdown and unknown lines void only the time beside them", () => {
  // server1's real lines around its two boots (times only; the boot ids are invented).
  const REAL = [
    '{"alive":"2026-12-12T13:55:08Z"}',
    '{"alive":"2026-12-12T14:00:08Z"}',
    '{"alive":"2026-12-12T14:05:03Z"}',
    '{"boot":"2026-12-12T14:09:42Z"}',
    '{"alive":"2026-12-12T14:10:02Z"}',
    '{"alive":"2026-12-12T14:15:00Z"}',
  ];
  const REAL_CLEAN = [
    '{"alive":"2026-12-13T15:35:01Z"}',
    '{"alive":"2026-12-13T15:40:01Z"}',
    '{"shutdown":"2026-12-13T15:43:07Z","clean":true,"boot_id":"00000000-0000-4000-8000-000000000001"}',
    '{"boot":"2026-12-13T16:06:34Z","boot_id":"00000000-0000-4000-8000-000000000002"}',
    '{"alive":"2026-12-13T16:10:03Z"}',
    '{"alive":"2026-12-13T16:15:01Z"}',
  ];
  const judge = (lines: readonly string[], from: string, to: string, now: string) => {
    const v = judgeSleepWindow(log(...lines), Date.parse(from), Date.parse(to), Date.parse(now));
    return v.verdict === "unknown" ? `unknown: ${v.why}` : v.verdict;
  };
  const unclean = (from: string, to: string) =>
    judge(REAL, `2026-12-12T${from}Z`, `2026-12-12T${to}Z`, "2026-12-12T14:16:00Z");
  const clean = (from: string, to: string) =>
    judge(REAL_CLEAN, `2026-12-13T${from}Z`, `2026-12-13T${to}Z`, "2026-12-13T16:16:00Z");

  // The unclean gap (14:05:03 to 14:09:42) is 279 s, under MAX_BEAT_GAP_MS, so ONLY the boot rule can void it. The span
  // starts one heartbeat earlier (kraken's margin). Red: start it at 14:05:03.
  test("a boot with no shutdown (and no boot_id): void from one line before the last, and said to be unclean", () => {
    const why =
      "unknown: the host stopped uncleanly (no shutdown line: a crash or a power-off) and booted again, 2026-12-12T14:00:08Z to 2026-12-12T14:09:42Z, which overlaps the window";
    expect(unclean("14:06:00", "14:07:00")).toBe(why); // inside
    expect(unclean("14:01:00", "14:04:00")).toBe(why); // inside the margin
    expect(unclean("13:59:00", "14:01:00")).toBe(why); // over its start
    expect(unclean("14:09:00", "14:12:00")).toBe(why); // over its end
    expect(unclean("13:59:00", "14:12:00")).toBe(why); // around it
    expect(unclean("13:56:00", "13:59:00")).toBe("clean"); // wholly before
    expect(unclean("14:10:00", "14:14:00")).toBe("clean"); // wholly after
  });

  test("a boot after a shutdown: void from the shutdown, not from the beat before it", () => {
    const why =
      "unknown: the host was shut down and booted again, 2026-12-13T15:43:07Z to 2026-12-13T16:06:34Z, which overlaps the window";
    expect(clean("15:50:00", "15:51:00")).toBe(why);
    expect(clean("15:41:00", "15:44:00")).toBe(why);
    expect(clean("16:06:00", "16:08:00")).toBe(why);
    expect(clean("15:41:00", "15:43:00")).toBe("clean"); // after the last beat, before the shutdown
    expect(clean("16:07:00", "16:14:00")).toBe("clean");
  });

  test("a shutdown explains only the next boot: a second boot with none is unclean", () => {
    const lines = [
      ...REAL_CLEAN,
      '{"boot":"2026-12-13T16:18:00Z","boot_id":"00000000-0000-4000-8000-000000000003"}',
    ];
    const at = (from: string, to: string) =>
      judge(lines, `2026-12-13T${from}Z`, `2026-12-13T${to}Z`, "2026-12-13T16:19:00Z");
    expect(at("16:16:00", "16:17:00")).toContain("stopped uncleanly");
    expect(at("16:07:00", "16:09:00")).toBe("clean");
  });

  test("an unknown type voids only the time around it (one line earlier in time), and names the line and the type", () => {
    const lines = [
      beat("06:55:01"),
      beat("07:00:05"),
      beat("07:05:03"),
      '{"updated":"2026-12-02T07:06:00Z","by":"x"}',
      beat("07:10:09"),
      beat("07:15:00"),
    ];
    const at = (from: string, to: string) =>
      judge(lines, `2026-12-02T${from}Z`, `2026-12-02T${to}Z`, "2026-12-02T07:15:30Z");
    const why =
      "unknown: sleep log line 4 has an unknown type (keys by,updated), 2026-12-02T07:00:05Z to 2026-12-02T07:10:09Z, which overlaps the window";
    expect(at("07:06:00", "07:07:00")).toBe(why);
    expect(at("07:04:00", "07:06:00")).toBe(why);
    expect(at("07:09:00", "07:12:00")).toBe(why);
    expect(at("06:56:00", "06:59:00")).toBe("clean");
    expect(at("07:11:00", "07:14:00")).toBe("clean");
  });

  // Review: the real log has the resume's heartbeat before the suspend line. An event with a key this reader does not
  // know, logged in that order, must not read clean. Red: start the span at the line before the unknown one.
  test("an unknown line after a resume's heartbeat voids the time before that heartbeat too", () => {
    const lines = [
      beat("07:00:05"),
      beat("07:05:03"),
      beat("07:10:02"),
      '{"suspended":"2026-12-02T07:05:30Z","resumed":"2026-12-02T07:10:01Z","seconds":271,"kind":"suspend","why":"x"}',
      beat("07:15:00"),
    ];
    const at = (from: string, to: string) =>
      judge(lines, `2026-12-02T${from}Z`, `2026-12-02T${to}Z`, "2026-12-02T07:15:30Z");
    expect(at("07:06:00", "07:09:00")).toContain("line 4 has an unknown type");
    expect(at("07:01:00", "07:04:00")).toBe("clean");
  });

  // Red: start the gap at the line before the boot in the file, or at a beat seconds before the boot.
  test.each([
    ["after", "14:10:02", "14:00:08"],
    ["a second before", "14:09:41", "14:05:03"],
  ])(
    "a boot logged after a heartbeat dated %s it still voids the crash gap",
    (_w, early, from0) => {
      const lines = [...REAL.slice(0, 3), `{"alive":"2026-12-12T${early}Z"}`, ...REAL.slice(3)];
      const at = (from: string, to: string) =>
        judge(lines, `2026-12-12T${from}Z`, `2026-12-12T${to}Z`, "2026-12-12T14:16:00Z");
      expect(at("14:06:00", "14:07:00")).toContain(`2026-12-12T${from0}Z to 2026-12-12T14:09:42Z`);
      expect(at("13:56:00", "13:59:00")).toBe("clean");
      expect(at("14:10:30", "14:14:00")).toBe("clean");
    },
  );

  // Red: read a shutdown as a plain sign of life when no boot follows it, or let the second one replace the first.
  test("a shutdown with no boot after it voids from the shutdown on; a lost boot line voids to the next boot", () => {
    const sd = (hhmm: string) =>
      `{"shutdown":"2026-12-02T${hhmm}:07Z","clean":true,"boot_id":"00000000-0000-4000-8000-000000000001"}`;
    const now = "2026-12-02T07:08:00Z";
    const last = [beat("07:00:05"), beat("07:05:03"), sd("07:06")];
    expect(judge(last, "2026-12-02T07:05:30Z", "2026-12-02T07:07:00Z", now)).toContain(
      "no boot is logged after it, 2026-12-02T07:06:07Z to no line",
    );
    expect(judge(last, "2026-12-02T07:01:00Z", "2026-12-02T07:06:00Z", now)).toBe("clean");
    const lost = [
      ...last,
      beat("07:10:02"),
      sd("07:11"),
      '{"boot":"2026-12-02T07:12:40Z"}',
      beat("07:15:01"),
    ];
    const at = (from: string, to: string) =>
      judge(lost, `2026-12-02T${from}Z`, `2026-12-02T${to}Z`, "2026-12-02T07:15:30Z");
    expect(at("07:07:00", "07:08:00")).toContain("2026-12-02T07:06:07Z to 2026-12-02T07:12:40Z");
    expect(at("07:13:00", "07:14:30")).toBe("clean");
  });

  // Review 2. Red: start a lost start's span at the line before it. The 277 s gap is under MAX_BEAT_GAP_MS.
  test.each([
    ["with its boot line", ['{"boot":"2026-12-02T07:09:42Z"}']],
    ["without it", []],
  ])(
    "a reboot mid-sleep %s: the resume's heartbeat does not hide the gap before it",
    (_w, boot) => {
      const lines = [
        beat("06:55:01"),
        beat("07:00:05"),
        beat("07:05:03"),
        beat("07:09:40"),
        '{"suspended":null,"resumed":"2026-12-02T07:09:41Z","seconds":null,"kind":"suspend"}',
        ...boot,
        beat("07:10:02"),
      ];
      const at = (from: string, to: string) =>
        judge(lines, `2026-12-02T${from}Z`, `2026-12-02T${to}Z`, "2026-12-02T07:11:00Z");
      expect(at("07:06:00", "07:08:00")).toContain("unknown: a suspend whose start was lost");
      expect(at("06:56:00", "07:04:00")).toBe("clean");
    },
  );

  // Review 2. Red: take the unknown line's margin from the whole file, or end its span at the event's earlier time.
  test("an unknown line before an event dated earlier than the heartbeat still voids the time before it", () => {
    const lines = [
      beat("07:00:05"),
      beat("07:05:03"),
      beat("07:10:02"),
      '{"nap":1}',
      '{"suspended":"2026-12-02T07:08:00Z","resumed":"2026-12-02T07:10:01Z","seconds":121,"kind":"suspend"}',
      beat("07:15:00"),
    ];
    const at = (from: string, to: string) =>
      judge(lines, `2026-12-02T${from}Z`, `2026-12-02T${to}Z`, "2026-12-02T07:15:30Z");
    expect(at("07:06:00", "07:07:00")).toContain("2026-12-02T07:05:03Z to 2026-12-02T07:10:02Z");
    expect(at("07:01:00", "07:04:00")).toBe("clean");
  });

  test("an unknown type on the last line voids everything after it; on the first, what came before", () => {
    const last = [beat("06:55:01"), beat("07:00:05"), beat("07:05:03"), '{"nap":1}'];
    const now = "2026-12-02T07:07:00Z";
    expect(judge(last, "2026-12-02T07:06:00Z", now, now)).toContain("line 4 has an unknown type");
    expect(judge(last, "2026-12-02T06:56:00Z", "2026-12-02T06:59:00Z", now)).toBe("clean");
    const first = ['{"nap":1}', beat("07:00:05"), beat("07:05:03")];
    expect(judge(first, "2026-12-02T06:59:00Z", "2026-12-02T07:02:00Z", now)).toContain(
      "line 1 has an unknown type (keys nap), no line to 2026-12-02T07:00:05Z",
    );
    expect(judge(first, "2026-12-02T07:01:00Z", "2026-12-02T07:04:00Z", now)).toBe("clean");
  });

  test("a known type with a bad time is still an error", () => {
    expect(() => log('{"boot":"2026-12-12 14:09"}')).toThrow(SleepLogShapeError);
    expect(() => log('{"shutdown":"soon","clean":true,"boot_id":"x"}')).toThrow(SleepLogShapeError);
  });
});

describe("parseSleepLog: a bad value in a known type, or not an object, is a loud error", () => {
  test("heartbeats, a suspend, a lost start, and blank lines parse", () => {
    const e = log(
      beat("07:00:05"),
      "",
      sleep("07:04:00", "07:30:00", "hibernate"),
      sleep(null, "08:00:00"),
    );
    expect(e.map((x) => x.type)).toEqual(["alive", "suspend", "suspend"]);
    expect(e[2]).toEqual({ type: "suspend", resumedMs: t("08:00:00"), kind: "suspend" });
  });

  test.each([
    ["an unknown kind", sleep("07:00:00", "07:10:00", "nap")],
    ["a time without Z", JSON.stringify({ alive: "2026-12-02T07:00:00" })],
    ["milliseconds", JSON.stringify({ alive: "2026-12-02T07:00:00.123Z" })],
    [
      "a lost start with seconds",
      JSON.stringify({
        suspended: null,
        resumed: "2026-12-02T07:10:00Z",
        seconds: 5,
        kind: "suspend",
      }),
    ],
    ["suspended after resumed", sleep("07:10:00", "07:00:00")],
    ["not JSON", "alive 07:00"],
    ["an array", "[1]"],
  ])("%s is a SleepLogShapeError, never skipped", (_why, line) => {
    expect(() => parseSleepLog(`${beat("06:55:00")}\n${line}`)).toThrow(SleepLogShapeError);
  });
});

describe("judgeSleepWindow: clean only for a window the log covers", () => {
  const beats = ["07:00:05", "07:05:03", "07:10:09", "07:15:00", "07:20:08"].map(beat);

  test("a window covered by heartbeats is clean", () => {
    expect(judgeSleepWindow(log(...beats), t("07:01:00"), t("07:19:00"), t("07:20:30"))).toEqual({
      verdict: "clean",
    });
  });

  test("a logged suspend that overlaps the window is suspended, with its span", () => {
    const e = log(
      beat("07:00:05"),
      sleep("07:03:00", "07:40:00"),
      beat("07:40:05"),
      beat("07:45:02"),
    );
    const v = judgeSleepWindow(e, t("07:01:00"), t("07:44:00"), t("07:45:10"));
    expect(v).toEqual({
      verdict: "suspended",
      overlaps: [
        {
          suspended: "2026-12-02T07:03:00Z",
          resumed: "2026-12-02T07:40:00Z",
          seconds: 2220,
          kind: "suspend",
        },
      ],
    });
    expect(describeSleepVerdict(v)).toContain(
      "SUSPENDED during this run: suspend 2026-12-02T07:03:00Z to 2026-12-02T07:40:00Z (2220 s)",
    );
  });

  test("a suspend's own span is not a writer gap: windows on either side are clean", () => {
    const e = log(
      beat("07:00:05"),
      sleep("07:03:00", "07:40:00"),
      beat("07:40:05"),
      beat("07:45:02"),
    );
    expect(judgeSleepWindow(e, t("07:00:30"), t("07:02:30"), t("07:45:10")).verdict).toBe("clean");
    expect(judgeSleepWindow(e, t("07:41:00"), t("07:44:00"), t("07:45:10")).verdict).toBe("clean");
  });

  test("a heartbeat gap over 310 s with no suspend line is unknown, never clean", () => {
    const e = log(beat("07:00:05"), beat("07:05:03"), beat("07:15:00"));
    const v = judgeSleepWindow(e, t("07:06:00"), t("07:07:00"), t("07:15:30"));
    expect(v.verdict).toBe("unknown");
    expect(describeSleepVerdict(v)).toContain("the writer was down");
    // The edge: exactly 310 s is still covered.
    const edge = log(
      beat("07:00:00"),
      JSON.stringify({
        alive: new Date(t("07:00:00") + MAX_BEAT_GAP_MS).toISOString().replace(".000Z", "Z"),
      }),
    );
    expect(judgeSleepWindow(edge, t("07:01:00"), t("07:02:00"), t("07:06:00")).verdict).toBe(
      "clean",
    );
  });

  test("a lost start is unknown from the line before it up to resumed", () => {
    const e = log(beat("07:00:05"), beat("07:05:03"), sleep(null, "07:50:00"), beat("07:50:04"));
    expect(judgeSleepWindow(e, t("07:20:00"), t("07:21:00"), t("07:51:00")).verdict).toBe(
      "unknown",
    );
    expect(judgeSleepWindow(e, t("07:51:00"), t("07:51:30"), t("07:51:40")).verdict).toBe("clean");
    // Red-check finding: above, the 45-minute span is also a writer gap, so that check decides. Here the span from the
    // line before to resumed is under 310 s, so ONLY the lost-start rule can say unknown.
    const short = log(beat("07:05:03"), sleep(null, "07:08:00"), beat("07:08:05"));
    const v = judgeSleepWindow(short, t("07:06:00"), t("07:07:00"), t("07:08:30"));
    expect(v.verdict).toBe("unknown");
    expect(v.verdict === "unknown" ? v.why : "").toContain("start was lost");
  });

  test("before the first line, after a stale last line, and an empty log are unknown", () => {
    const e = log(...beats);
    expect(judgeSleepWindow(e, t("06:59:00"), t("07:10:00"), t("07:20:30")).verdict).toBe(
      "unknown",
    );
    expect(judgeSleepWindow(e, t("07:18:00"), t("07:40:00"), t("07:40:00")).verdict).toBe(
      "unknown",
    );
    expect(judgeSleepWindow([], t("07:00:00"), t("07:01:00"), t("07:01:00")).verdict).toBe(
      "unknown",
    );
  });

  test("a window ending after the last beat but within one beat of now is clean (the next beat is not due yet)", () => {
    expect(
      judgeSleepWindow(log(...beats), t("07:18:00"), t("07:22:00"), t("07:22:30")).verdict,
    ).toBe("clean");
  });

  test("suspended wins over unknown: a known overlap is reported even beside a writer gap", () => {
    const e = log(
      beat("07:00:05"),
      beat("07:05:03"),
      sleep("07:30:00", "07:40:00"),
      beat("07:40:05"),
    );
    expect(judgeSleepWindow(e, t("07:06:00"), t("07:39:00"), t("07:40:30")).verdict).toBe(
      "suspended",
    );
  });
});

describe("suspendLogWarning: the run's warning, cross-checked with LethAL's own clock", () => {
  const SUSP = judgeSleepWindow(
    log(beat("07:00:05"), sleep("07:03:00", "07:40:00")),
    t("07:01:00"),
    t("07:39:00"),
    t("07:40:30"),
  );
  test("no log: no warning", () => {
    expect(suspendLogWarning(undefined, 0)).toBeUndefined();
  });
  test("a suspend the clock also saw: run-timings-void, no disagreement", () => {
    const w = suspendLogWarning(SUSP, 1);
    expect(w?.code).toBe(TIMINGS_VOID_CODE);
    expect(w?.message).toContain("LethAL's own clock saw 1 suspend(s)");
    expect(w?.message).not.toContain("DISAGREE");
  });
  test("a suspend the clock missed, and a clock suspend the log does not show: both VOID, each called out", () => {
    const missed = suspendLogWarning(SUSP, 0);
    expect(missed?.code).toBe(TIMINGS_VOID_CODE);
    expect(missed?.message).toContain(
      "they DISAGREE: the log shows a suspend the clock did not see",
    );
    // Review S1: the clock's own suspend voids the timings even when the log reads clean.
    const clean = suspendLogWarning({ verdict: "clean" }, 2);
    expect(clean?.code).toBe(TIMINGS_VOID_CODE);
    expect(clean?.message).toContain(
      "they DISAGREE: the clock saw a suspend the log does not show",
    );
  });
  test("review S1: an unknown verdict and an unreadable log void the timings too (the log cannot vouch)", () => {
    expect(suspendLogWarning({ verdict: "unknown", why: "gap" }, 0)?.code).toBe(TIMINGS_VOID_CODE);
    const bad = suspendLogWarning(new Error("sleep log line 1: not JSON"), 0);
    expect(bad?.code).toBe(TIMINGS_VOID_CODE);
    expect(bad?.message).toContain("UNREADABLE (sleep log line 1: not JSON)");
  });
  test("only a clean log with no clock suspend vouches: run-suspend-log", () => {
    expect(suspendLogWarning({ verdict: "clean" }, 0)?.code).toBe(SUSPEND_LOG_CODE);
  });
});

describe("PR-658: the freeze watch feeds the void rule", () => {
  const SUSP = judgeSleepWindow(
    log(beat("07:00:05"), sleep("07:03:00", "07:03:01")),
    t("07:01:00"),
    t("07:39:00"),
    t("07:40:30"),
  );
  const watch = (times: number[], blind?: string) => ({ freezes: times.length, blind, times });
  test("a clean log and a clean watch vouch: run-suspend-log, the watch's count said", () => {
    const w = suspendLogWarning({ verdict: "clean" }, 0, watch([]));
    expect(w?.code).toBe(SUSPEND_LOG_CODE);
    expect(w?.message).toContain("freeze watch saw 0 freeze(s)");
  });
  test("a clean log and one freeze: VOID, and the freeze the log does not show is said", () => {
    const w = suspendLogWarning({ verdict: "clean" }, 0, watch([t("07:10:00")]));
    expect(w?.code).toBe(TIMINGS_VOID_CODE);
    expect(w?.message).toContain("the freeze watch saw 1 freeze(s) the log does not show");
  });
  test("a clean log and a blind watch: VOID, the watch cannot vouch, and no freeze is claimed", () => {
    const w = suspendLogWarning({ verdict: "clean" }, 0, watch([], "its worker ended mid-run"));
    expect(w?.code).toBe(TIMINGS_VOID_CODE);
    expect(w?.message).toContain("the freeze watch cannot vouch (its worker ended mid-run)");
    expect(w?.message).not.toContain("freeze(s) the log does not show");
  });
  test("DISAGREE by time: a freeze within 2 s of the logged suspend is the watch seeing it", () => {
    const w = suspendLogWarning(SUSP, 0, watch([t("07:03:02")]));
    expect(w?.code).toBe(TIMINGS_VOID_CODE);
    expect(w?.message).not.toContain("DISAGREE");
  });
  test("DISAGREE by time: a freeze 30 s away does not count, so the disagreement is said", () => {
    const w = suspendLogWarning(SUSP, 0, watch([t("07:03:31")]));
    expect(w?.message).toContain(
      "they DISAGREE: the log shows a suspend the clock did not see (nor did the freeze watch)",
    );
  });
  const TWO = judgeSleepWindow(
    log(beat("07:00:05"), sleep("07:03:00", "07:03:01"), sleep("07:20:00", "07:20:01")),
    t("07:01:00"),
    t("07:39:00"),
    t("07:40:30"),
  );
  test("review 2: per suspend: one the watch saw does not hide one it missed", () => {
    const w = suspendLogWarning(TWO, 0, watch([t("07:03:01")]));
    expect(w?.message).toContain("(nor did the freeze watch): 2026-12-02T07:20:00Z");
    expect(w?.message).not.toContain("07:03:00Z,");
  });
  test("review 1: past the kept times, a suspend after the last kept freeze is not called a disagreement", () => {
    const dropped = { freezes: 80, blind: undefined, times: [t("07:03:01")] };
    expect(suspendLogWarning(TWO, 0, dropped)?.message).not.toContain("DISAGREE");
  });
  test("review 3: a blind watch is never said to have missed the suspend", () => {
    const w = suspendLogWarning(SUSP, 0, watch([], "its worker ended mid-run"));
    expect(w?.message).toContain("the clock did not see (the freeze watch cannot vouch)");
    expect(w?.message).not.toContain("nor did the freeze watch");
  });
});

describe("readSleepVerdict", () => {
  test("no log file means no verdict (undefined), not clean", () => {
    expect(
      readSleepVerdict(0, 1, {
        env: { LETHAL_SLEEP_LOG: join(scratch("sleep-"), "missing.jsonl") },
      }),
    ).toBeUndefined();
    expect(describeSleepVerdict(undefined)).toBe("suspend log: none on this host");
  });

  test("reads the file the variable names and judges it", () => {
    const p = join(scratch("sleep-"), "sleep.jsonl");
    writeFileSync(
      p,
      `${beat("07:00:05")}\n${sleep("07:02:00", "07:09:00")}\n${beat("07:09:04")}\n`,
    );
    const v = readSleepVerdict(t("07:01:00"), t("07:05:00"), {
      env: { LETHAL_SLEEP_LOG: p },
      nowMs: t("07:09:30"),
    });
    expect(v?.verdict).toBe("suspended");
  });

  test("the test preload points the variable away from /coord", () => {
    expect(process.env.LETHAL_SLEEP_LOG?.startsWith("/coord")).toBe(false);
  });
});
