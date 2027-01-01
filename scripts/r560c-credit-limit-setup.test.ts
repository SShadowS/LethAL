import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EXAMPLE_IDS, exampleOf, serverUnderLease } from "./r560c-credit-limit-setup.ts";

const heldBy = (lane: string) => () => JSON.stringify({ lane });
const none = {};

describe("r560c-credit-limit-setup: which example", () => {
  // Red: return any name as it is.
  test("only the two known examples pass", () => {
    expect(exampleOf("credit-limit")).toBe("credit-limit");
    expect(exampleOf("gift-card")).toBe("gift-card");
    for (const name of [undefined, "", "--server", "credit-limit-tests", "../fixtures", "toString"])
      expect(() => exampleOf(name)).toThrow("usage: credit-limit|gift-card --server");
  });

  // Red: give gift-card the ids of credit-limit.
  test("each example's selector ids are the ones its own example config names", () => {
    for (const [name, ids] of Object.entries(EXAMPLE_IDS)) {
      const file = join(import.meta.dir, "..", "examples", name, "lethal.config.example.json");
      expect(JSON.parse(readFileSync(file, "utf8")).selectorIds).toEqual(ids);
    }
  });
});

describe("r560c-credit-limit-setup: which server, and under whose lease", () => {
  test("bc1, bc2 and bc3 pass when the caller's lane holds the lease", () => {
    for (const s of ["bc1", "bc2", "bc3"])
      expect(serverUnderLease(["--server", s, "--lane", "preproc"], none, heldBy("preproc"))).toBe(
        s as "bc1",
      );
    const agent = { KRAKEN_AGENT: "lane-code" };
    expect(serverUnderLease(["--server", "bc2"], agent, heldBy("code"))).toBe("bc2");
  });

  // Red: drop the server check. The holder says yes to everything here, so only that check can refuse.
  test("any other server or argument is refused before the lease is asked for", () => {
    const asked: string[] = [];
    const holder = (s: string) => {
      asked.push(s);
      return JSON.stringify({ lane: "preproc" });
    };
    for (const argv of [
      ["--server", "bc4", "--lane", "preproc"],
      ["--server", "Cronus284", "--lane", "preproc"],
      ["--server"],
      [],
      ["--server", "bc1", "--lane"],
      ["--server", "bc1", "--lane", "preproc", "--more"],
    ])
      expect(() => serverUnderLease(argv, none, holder)).toThrow("usage: --server bc1|bc2|bc3");
    expect(asked).toEqual([]);
  });

  // Red: drop the comparison with the lane, or read a failed call as a yes.
  test("no lease, another lane's lease, a failed call and no lane are refused", () => {
    const argv = ["--server", "bc1", "--lane", "preproc"];
    expect(() => serverUnderLease(argv, none, () => "null")).toThrow("not held by lane preproc");
    expect(() => serverUnderLease(argv, none, heldBy("bugs"))).toThrow("not held by lane preproc");
    expect(() => serverUnderLease(argv, none, () => undefined)).toThrow("kraken gave no answer");
    expect(() => serverUnderLease(["--server", "bc1"], none, heldBy("preproc"))).toThrow(
      "no lane for the coord lease",
    );
  });
});
