// R1477 (PR-926, owner's yes 2026-12-18): the main-ccd0f823d hand pin's evidence text lost a count beside a partner
// name, which moves its readings digest. `al-runner-v3-update.ts --refresh-rows` cannot re-pin it: it re-gates the
// kept 2026-11-20 binary against today's gate, which that build fails on 20 legs for reasons unrelated to the text.
// So the digest is RECOMPUTED with the repo's own `v3ReadingsDigest`, NOT re-gated: `lethalCommit` and `gatedAt` stay.
//
//   bun scripts/r1477-main-pin-digest.ts           prints the row's digest and the pin's digest today
//   bun scripts/r1477-main-pin-digest.ts --write   writes the pin's digest into that one row (refuses anything else)
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { handV3Pin, v3ReadingsDigest } from "../packages/runner/src/al-runner-v3-pins";

const ID = "main-ccd0f823d";
const FILE = join(import.meta.dir, "..", "packages/runner/src/al-runner-v3-gated-builds.json");

const pin = handV3Pin(ID);
if (pin === undefined) throw new Error(`no hand pin ${ID}`);
const next = v3ReadingsDigest(pin);

const text = readFileSync(FILE, "utf8");
const rows = JSON.parse(text) as { id?: string; readingsDigest?: string }[];
const own = rows.filter((r) => r.id === ID);
const [row] = own;
if (own.length !== 1 || row === undefined || typeof row.readingsDigest !== "string")
  throw new Error(`${ID}: expected exactly one row with a readingsDigest, found ${own.length}`);
const old = row.readingsDigest;
console.log(`${ID}: row ${old}`);
console.log(`${ID}: pin ${next}`);
if (!process.argv.includes("--write")) process.exit(0);
if (old === next)
  throw new Error(`${ID}: the row already holds the pin's digest; nothing to write`);
// Edit the text, not a re-serialised object, so no other byte of the ledger moves. The old digest must occur once.
const count = text.split(old).length - 1;
if (count !== 1)
  throw new Error(`${ID}: the old digest occurs ${count} times in the ledger; refusing`);
writeFileSync(FILE, text.replace(old, next));
console.log(`${ID}: written`);
