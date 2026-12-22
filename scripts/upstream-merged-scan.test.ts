import { describe, expect, test } from "bun:test";
import { UPSTREAM } from "./upstream-fixed-scan";
import {
  type MergedDeps,
  READ_THROUGH,
  edgeCommits,
  isRead,
  mergedScanLines,
  newestCandidate,
  readOnlyApi,
  scansOrWhy,
  waitedIssues,
} from "./upstream-merged-scan";

const CURRENT = "ea26b3cf3";
const CANDIDATE = "b9ee01f4a";
const record = (id: string, body: string, status = "tracked: PR-871") => ({
  id,
  text: `---\nid: "${id}"\nstatus: "${status}"\n---\n${body}\n`,
});

/** One timeline entry as GitHub gives it, cut to the fields the scan reads. */
const ref = (number: number, merged_at: string | null, title = `t${number}`, repo = UPSTREAM) => ({
  event: "cross-referenced",
  source: {
    issue: { number, title, repository: { full_name: repo }, pull_request: { merged_at } },
  },
});

/** Which builds carry each merge commit. */
const CARRIED: Record<string, readonly string[]> = {
  aaa1: [CURRENT, CANDIDATE],
  aaa2: [CANDIDATE],
  aaa3: [],
  aaa4: [READ_THROUGH, CURRENT, CANDIDATE],
};

function deps(over: {
  timelines?: Record<number, unknown[][] | Error>;
  shas?: Record<number, string | null | Error>;
  /** Title and text of a pull request; its merge commit comes from `shas`. */
  pulls?: Record<number, { title: string; body?: string }>;
  open?: number[];
  records?: MergedDeps["records"];
  unknown?: readonly string[];
  isAncestor?: MergedDeps["isAncestor"];
  candidate?: string | null;
}) {
  const seen = { calls: [] as string[], fetches: 0 };
  const gh = readOnlyApi(async (args) => {
    const path = args.at(-1) ?? "";
    seen.calls.push(args.join(" "));
    if (args[0] === "issue")
      return JSON.stringify(
        (over.open ?? Object.keys(over.timelines ?? {}).map(Number)).map((number) => ({
          number,
          labels: [],
        })),
      );
    const n = Number(/\/(\d+)(?:\/|$)/.exec(path)?.[1]);
    const answer = path.includes("/timeline") ? over.timelines?.[n] : over.shas?.[n];
    if (answer instanceof Error) throw answer;
    return JSON.stringify(
      path.includes("/timeline") ? answer : { merge_commit_sha: answer, ...over.pulls?.[n] },
    );
  });
  const candidate = over.candidate === undefined ? CANDIDATE : over.candidate;
  const d: MergedDeps = {
    gh,
    known: async (c) => !(over.unknown ?? []).includes(c),
    fetch: async () => {
      seen.fetches++;
    },
    isAncestor: over.isAncestor ?? (async (a, b) => (CARRIED[a] ?? []).includes(b)),
    current: CURRENT,
    ...(candidate !== null ? { candidate } : {}),
    records: over.records ?? [record("R1", "waits on #10598")],
  };
  return { d, seen };
}

describe("waitedIssues", () => {
  test("numbers come from tracked records only, once per record", () => {
    const w = waitedIssues([
      record("R1", "#10598, #10598 and PR-871, #28"),
      record("R2", "#10598 and #7854"),
      record("R3", "#9999", "closed 2026-12-21 — done"),
      record("R4", "#8888", "done (abc)"),
    ]);
    expect([...w]).toEqual([
      [10598, ["R1", "R2"]],
      [7854, ["R2"]],
    ]);
  });
});

describe("mergedScanLines", () => {
  test("merged and in current: a row for both builds, and an action that names the record", async () => {
    const { d } = deps({
      timelines: { 10598: [[ref(10862, "2026-12-17T10:00:00Z", "Raise DB:RecordChanged")]] },
      shas: { 10862: "aaa1" },
    });
    const lines = await mergedScanLines(d);
    expect(lines[0]).toBe(
      `merged: #10598 for R1: PR 10862 merged 2026-12-17 aaa1, in current ${CURRENT}, in candidate ${CANDIDATE} | Raise DB:RecordChanged`,
    );
    expect(lines[1]).toBe(
      `merged: action: #10598: merged and in current: PR 10862: run the repro of R1, write "PR <n> read on edge-${CURRENT}" for each with the reading into the record, then tell the orchestrator`,
    );
    expect(lines).toHaveLength(2);
    expect(lines.join("\n")).not.toMatch(/\bfixed\b/i);
  });

  test("several merges for one issue give one action that names each", async () => {
    const at = "2026-12-17T00:00:00Z";
    const { d } = deps({
      timelines: { 10598: [[ref(1, at), ref(2, at), ref(3, at)]] },
      shas: { 1: "aaa1", 2: "aaa1", 3: "aaa3" },
    });
    const action = (await mergedScanLines(d)).filter((l) => l.startsWith("merged: action:"));
    expect(action).toHaveLength(1);
    expect(action[0]).toContain("in current: PR 1, PR 2: run the repro of R1,");
  });

  test("merged and not in current: a row, and no action, also when the candidate has it", async () => {
    const { d } = deps({
      timelines: { 10598: [[ref(2, "2026-12-20T00:00:00Z"), ref(3, "2026-12-20T00:00:00Z")]] },
      shas: { 2: "aaa2", 3: "aaa3" },
    });
    const lines = await mergedScanLines(d);
    expect(lines[0]).toContain(`NOT in current ${CURRENT}, in candidate ${CANDIDATE}`);
    expect(lines[1]).toContain(`NOT in current ${CURRENT}, NOT in candidate ${CANDIDATE}`);
    expect(lines.slice(2)).toEqual(["merged: action: none"]);
  });

  test("an open pull request, one of another repository and a plain issue are not merges", async () => {
    const issue = { event: "cross-referenced", source: { issue: { number: 7, title: "i" } } };
    const { d, seen } = deps({
      timelines: {
        10598: [[ref(5, null), ref(6, "2026-12-20T00:00:00Z", "x", "other/repo"), issue]],
      },
    });
    expect(await mergedScanLines(d)).toEqual([
      `merged: no merged pull request names these since edge-${READ_THROUGH}: #10598`,
      "merged: action: none",
    ]);
    expect(seen.calls.some((c) => c.includes("/pulls/"))).toBe(false);
  });

  test("a merge on the timeline's second page is seen, and a repeated one is told once", async () => {
    const pr = ref(1, "2026-12-17T00:00:00Z");
    const { d } = deps({ timelines: { 10598: [[ref(5, null)], [pr, pr]] }, shas: { 1: "aaa1" } });
    expect((await mergedScanLines(d)).filter((l) => l.includes("PR 1 merged"))).toHaveLength(1);
  });

  test("a merge that the hand-read build carries is counted as older, with no row and no action", async () => {
    const { d } = deps({
      timelines: { 10598: [[ref(4, "2026-11-20T00:00:00Z")]] },
      shas: { 4: "aaa4" },
    });
    expect(await mergedScanLines(d)).toEqual([
      `merged: no merged pull request names these since edge-${READ_THROUGH}: #10598 (1 older)`,
      "merged: action: none",
    ]);
  });

  test("an unreadable timeline is NOT READ, never 'no merged pull request', and the next issue is still read", async () => {
    const { d } = deps({
      timelines: {
        10598: new Error("HTTP 502"),
        10599: [[ref(1, "2026-12-17T00:00:00Z")]],
      },
      shas: { 1: "aaa1" },
      records: [record("R1", "#10598 #10599")],
    });
    const lines = await mergedScanLines(d);
    expect(lines[0]).toBe("merged: #10598 for R1: NOT READ: Error: HTTP 502");
    expect(lines[1]).toContain("PR 1 merged");
    expect(lines.join("\n")).not.toContain("no merged pull request");
  });

  test("an unreadable pull request, one with no merge commit, and a merge the clone lacks are NOT READ", async () => {
    const at = "2026-12-20T00:00:00Z";
    const { d, seen } = deps({
      timelines: { 10598: [[ref(1, at), ref(2, at), ref(3, at)]] },
      shas: { 1: new Error("HTTP 404"), 2: null, 3: "ffff" },
      unknown: ["ffff"],
    });
    const lines = await mergedScanLines(d);
    expect(lines.slice(0, 3)).toEqual([
      "merged: #10598 for R1: PR 1 merged 2026-12-20: NOT READ whether a build has it: Error: HTTP 404",
      "merged: #10598 for R1: PR 2 merged 2026-12-20: NOT READ whether a build has it: Error: no merge commit in the answer",
      "merged: #10598 for R1: PR 3 merged 2026-12-20: NOT READ whether a build has it: Error: merge ffff is not in the clone",
    ]);
    expect(lines.slice(3)).toEqual(["merged: action: none"]);
    expect(seen.fetches).toBe(1);
  });

  test("a git error about a merge is NOT READ, not 'NOT in'", async () => {
    const { d } = deps({
      timelines: { 10598: [[ref(1, "2026-12-20T00:00:00Z")]] },
      shas: { 1: "aaa1" },
      isAncestor: async () => {
        throw new Error("exited 128");
      },
    });
    const [line] = await mergedScanLines(d);
    expect(line).toContain("NOT READ whether a build has it: Error: exited 128");
  });

  test("three issues in a row that fail stop the reading, and the rest are named NOT READ", async () => {
    const down = new Error("down");
    const { d, seen } = deps({
      timelines: { 10001: down, 10002: down, 10003: down, 10004: [[]] },
      records: [record("R1", "#10001 #10002 #10003 #10004")],
    });
    const lines = await mergedScanLines(d);
    expect(lines[3]).toBe("merged: #10004 for R1: NOT READ (3 issues in a row could not be read)");
    expect(seen.calls.some((c) => c.includes("issues/10004/"))).toBe(false);
  });

  test("the words 'PR <n> read on' end the action for that record only; naming the pull request does not", async () => {
    const { d } = deps({
      timelines: { 10598: [[ref(1, "2026-12-17T00:00:00Z")]] },
      shas: { 1: "aaa1" },
      records: [
        record("R1", "#10598: PR 1 read on edge-ea26b3cf3: 4 of 4 cells"),
        record("R2", "#10598: fix in review, upstream PR 1 (draft)"),
      ],
    });
    const action = (await mergedScanLines(d)).filter((l) => l.startsWith("merged: action:"));
    expect(action).toHaveLength(1);
    expect(action[0]).toContain("run the repro of R2,");
  });

  test("a closed issue is not read, and arguments narrow the list", async () => {
    const { d, seen } = deps({
      timelines: { 10598: [[]], 10599: [[]] },
      open: [10598, 10599],
      records: [record("R1", "#10598 #10599 #10600")],
    });
    await mergedScanLines(d, [10599]);
    const read = seen.calls.filter((c) => c.includes("/timeline"));
    expect(read).toHaveLength(1);
    expect(read[0]).toContain("issues/10599/");
  });

  test("no candidate: only current is named", async () => {
    const { d } = deps({
      timelines: { 10598: [[ref(1, "2026-12-17T00:00:00Z")]] },
      shas: { 1: "aaa1" },
      candidate: null,
    });
    expect((await mergedScanLines(d))[0]).not.toContain("candidate");
  });

  test("no waiting issue, an empty list from GitHub and an unknown build each throw", async () => {
    const t = { 10598: [[]] };
    const none = deps({ timelines: t, records: [record("R1", "#10598", "done (abc)")] });
    await expect(mergedScanLines(none.d)).rejects.toThrow("no tracked record");
    await expect(mergedScanLines(deps({ timelines: t, open: [] }).d)).rejects.toThrow(
      "no open issue at all",
    );
    await expect(mergedScanLines(deps({ timelines: t, unknown: [CURRENT] }).d)).rejects.toThrow(
      `build ${CURRENT} is not in the clone`,
    );
  });
});

describe("a record that only names an issue", () => {
  const at = "2026-12-17T00:00:00Z";
  const timelines = { 10628: [[ref(1, at)]] };
  const shas = { 1: "aaa1" };
  const skip = 'merged: #10628 skipped for R1: the record says "is only named here"';

  test("is not asked, and the skip is printed; another record is still asked", async () => {
    const { d } = deps({
      timelines,
      shas,
      records: [record("R1", "#10628 is only\nnamed here."), record("R2", "waits on #10628")],
    });
    const lines = await mergedScanLines(d);
    expect(lines[0]).toBe(skip);
    expect(lines[1]).toStartWith("merged: #10628 for R2: PR 1 merged");
    expect(lines[2]).toContain("run the repro of R2,");
    expect(lines).toHaveLength(3);
  });

  test("when no other record names the issue, its timeline is not read", async () => {
    const { d, seen } = deps({
      timelines,
      shas,
      records: [record("R1", "#10628 is only named here.")],
    });
    expect(await mergedScanLines(d)).toEqual([skip, "merged: action: none"]);
    expect(seen.calls.some((c) => c.includes("/timeline"))).toBe(false);
  });

  test("the sentence for another issue does not skip this one", async () => {
    for (const other of ["#1062", "#10629", "#110628"]) {
      const { d } = deps({
        timelines,
        shas,
        records: [record("R1", `waits on #10628; ${other} is only named here.`)],
      });
      const lines = await mergedScanLines(d);
      expect(lines.at(-1)).toContain("run the repro of R1,");
      expect(lines.join("\n")).not.toContain("skipped");
    }
  });
});

describe("a merge train", () => {
  const at = "2026-12-17T00:00:00Z";
  const title = (n: number) => `Merge train train-261217e: ${n} reviewed PRs`;
  const list = (...prs: number[]) => prs.map((p) => `- Part ${p} (#9000) (#${p})`).join("\r\n");
  /** Train 60 and its member 51 name #10598; member 52 is in the train's list only. */
  const scan = async (over: {
    train?: { title: string; body?: string };
    member51?: string | Error;
    member52?: { title: string; body?: string } | Error;
    names51?: boolean;
  }) => {
    const m52 = over.member52 ?? { title: "other", body: "Fixes #10597" };
    const { d } = deps({
      timelines: {
        10598: [[...(over.names51 === false ? [] : [ref(51, at)]), ref(60, at, title(2))]],
      },
      shas: {
        51: over.member51 ?? "aaa1",
        52: m52 instanceof Error ? m52 : "aaa1",
        60: "aaa1",
      },
      pulls: {
        60: over.train ?? { title: title(2), body: `Merge train.\r\n\r\n${list(51, 52)}\r\n` },
        51: { title: "x" },
        ...(m52 instanceof Error ? {} : { 52: m52 }),
      },
    });
    const lines = await mergedScanLines(d);
    expect(lines.some((l) => l.includes("PR 60 merged"))).toBe(true);
    return lines.at(-1) ?? "";
  };

  test("gives no action when each member was looked at; its row stays", async () => {
    expect(await scan({})).toContain("in current: PR 51: run the repro");
  });

  test("keeps its action when a member cannot be read, by its own row or by the train's list", async () => {
    expect(await scan({ member52: new Error("HTTP 502") })).toContain("in current: PR 51, PR 60:");
    expect(await scan({ member51: new Error("HTTP 502") })).toContain("in current: PR 60:");
  });

  test("keeps its action when a member names the issue and has no row that current has", async () => {
    for (const body of ["Refs #10598", `see https://github.com/${UPSTREAM}/issues/10598`])
      expect(await scan({ member52: { title: "x", body } })).toContain("PR 51, PR 60:");
    expect(await scan({ member51: "aaa2" })).toContain("in current: PR 60:");
  });

  test("keeps its action when a member's own row is not in current, though its text does not name the issue", async () => {
    const { d } = deps({
      timelines: { 10598: [[ref(51, at), ref(52, at), ref(60, at, title(2))]] },
      shas: { 51: "aaa1", 52: "aaa2", 60: "aaa1" },
      pulls: { 52: { title: "x" }, 60: { title: title(2), body: list(51, 52) } },
    });
    expect((await mergedScanLines(d)).at(-1)).toContain("in current: PR 51, PR 60:");
  });

  test("keeps its action when it lists no member, or not as many as its title says", async () => {
    expect(await scan({ train: { title: title(2) } })).toContain("PR 51, PR 60:");
    expect(await scan({ train: { title: title(3), body: list(51, 52) } })).toContain(
      "PR 51, PR 60:",
    );
  });

  test("keeps its action when no member names the issue: it is the only trace", async () => {
    expect(await scan({ names51: false })).toContain("in current: PR 60:");
  });

  test("a pull request that is no train keeps its action, whatever it lists", async () => {
    expect(await scan({ train: { title: "Two parts", body: list(51, 52) } })).toContain(
      "PR 51, PR 60:",
    );
  });
});

describe("the parts", () => {
  test("isRead reads across a line break, and still needs the whole number", () => {
    expect(isRead("PR 10910 read on\n  edge-ea26b3cf3", 10910)).toBe(true);
    expect(isRead("PR\n10910 read\non edge-ea26b3cf3", 10910)).toBe(true);
    expect(isRead("PR 1091 read on\nedge-ea26b3cf3", 10910)).toBe(false);
    expect(isRead("PR 10910 read on\n", 10910)).toBe(false);
  });

  test("isRead needs the whole number and a build", () => {
    expect(isRead("PR 10862 read on edge-ea26b3cf3", 10862)).toBe(true);
    expect(isRead("PR #10862 read on edge-ea26b3cf3", 10862)).toBe(true);
    expect(isRead("PR 108620 read on edge-ea26b3cf3", 10862)).toBe(false);
    expect(isRead("PR 10862 read on ", 10862)).toBe(false);
  });

  test("readOnlyApi lets the three reads through and refuses every write", () => {
    const gh = readOnlyApi(async () => "");
    const timeline = `repos/${UPSTREAM}/issues/1/timeline?per_page=100`;
    for (const good of [
      ["issue", "list", "-R", UPSTREAM],
      ["api", `repos/${UPSTREAM}/pulls/1`],
      ["api", "--paginate", "--slurp", timeline],
    ])
      expect(() => gh(good)).not.toThrow();
    for (const bad of [
      ["issue", "comment", "1"],
      ["pr", "merge", "1"],
      ["api", "-X", "POST", timeline],
      ["api", `repos/${UPSTREAM}/pulls/1`, "-f", "state=closed"],
      ["api", "--paginate", "--slurp", timeline, "-f", "body=x"],
      ["api", `repos/${UPSTREAM}/pulls/1/merge`],
      ["api", "repos/other/repo/pulls/1"],
      ["api", "graphql"],
    ])
      expect(() => gh(bad)).toThrow("read-only");
  });

  test("edgeCommits reads edge folders only, each commit once", () => {
    expect(
      edgeCommits([
        "edge-b9ee01f4a@dcbea6aaec",
        "edge-b9ee01f4a@0000000000",
        "edge-dcdf9e821",
        "3.0.0-alpha.17-c74b8974d",
        "edge-notes.md",
      ]),
    ).toEqual(["b9ee01f4a", "dcdf9e821"]);
  });

  test("newestCandidate: the newest that is newer than current, else none", async () => {
    const at: Record<string, number> = { cur: 10, old: 5, new1: 11, new2: 20 };
    const timeOf = async (c: string) => at[c];
    expect(await newestCandidate(["old", "new2", "new1", "gone"], "cur", timeOf)).toBe("new2");
    expect(await newestCandidate(["old", "cur"], "cur", timeOf)).toBeUndefined();
    await expect(newestCandidate(["old"], "gone", timeOf)).rejects.toThrow("no commit date");
  });

  test("scansOrWhy: a scan that throws leaves a line and hides no other", async () => {
    const lines = await scansOrWhy([
      {
        name: "FIXED",
        run: async () => {
          throw new Error("gh is down");
        },
      },
      { name: "MERGED", run: async () => ["m"] },
    ]);
    expect(lines).toEqual([
      "THE FIXED SCAN DID NOT RUN, a line for the orchestrator: Error: gh is down",
      "m",
    ]);
  });
});
