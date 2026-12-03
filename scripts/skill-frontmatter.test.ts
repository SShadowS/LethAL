// PR-641: every .claude/skills/*/SKILL.md opens with YAML frontmatter that parses, with a string `name` and
// `description`. An unquoted ": " inside a description made repo-scripts' frontmatter invalid YAML.
import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..", ".claude", "skills");
const skills = readdirSync(root, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name);

test("there are skills to check", () => {
  expect(skills.length).toBeGreaterThan(0);
});

for (const skill of skills) {
  test(`${skill}/SKILL.md frontmatter parses`, () => {
    const text = readFileSync(join(root, skill, "SKILL.md"), "utf8");
    const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
    expect(m).not.toBeNull();
    const meta = Bun.YAML.parse(m?.[1] ?? "") as Record<string, unknown>;
    expect(typeof meta.name).toBe("string");
    expect(typeof meta.description).toBe("string");
  });
}
