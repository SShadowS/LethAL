import { describe, expect, it, spyOn } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FLAT_NAMES_FILENAME, flatNamesFor } from "@lethal/schemata";
import type { RunEventInput } from "../src/events";
import { prepareBatchProject } from "../src/orchestrator";

/**
 * R39. `prepareBatchProject` assembles the directory `alc` actually compiles: the instrumented
 * files `writeInstrumentedProject` already wrote, plus everything else the project needs. It used
 * to copy `*.al` and nothing else, so `app.json`'s own `logo` never arrived and `alc` stopped at
 * `AL1001: Source file 'Images\Logo.png' could not be found` — before compiling a single line, so
 * the failure could not even be attributed to instrumentation. Every fixture in this repo is
 * resource-free, which is why it took the real Continia Document Output app to surface it.
 */

async function write(root: string, rel: string, content: string): Promise<void> {
  const full = join(root, rel);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, content, "utf8");
}

async function exists(p: string): Promise<boolean> {
  return await Bun.file(p).exists();
}

const manifest = { id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", name: "T", version: "1.0.0.0" };

async function withDirs(
  body: (projectDir: string, batchDir: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "lethal-batch-"));
  const projectDir = join(root, "project");
  const batchDir = join(root, "batch");
  await mkdir(projectDir, { recursive: true });
  await mkdir(batchDir, { recursive: true });
  try {
    await body(projectDir, batchDir);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("prepareBatchProject — non-AL resources", () => {
  it("copies a project's resources, preserving the relative paths app.json names", async () => {
    await withDirs(async (projectDir, batchDir) => {
      await write(projectDir, "app.json", JSON.stringify({ ...manifest, logo: "Images/Logo.png" }));
      await write(projectDir, "Images/Logo.png", "PNGBYTES");
      await write(projectDir, "Translations/App.da-DK.xlf", "<xliff/>");
      await write(projectDir, "Layouts/Report.rdl", "<Report/>");
      await write(projectDir, "Permissions/Set.xml", "<PermissionSets/>");
      await write(projectDir, "Al/Codeunit/Thing.Codeunit.al", "codeunit 1 T { }");

      await prepareBatchProject(projectDir, batchDir, { ...manifest }, "1.0.2.0");

      expect(await exists(join(batchDir, "Images/Logo.png"))).toBe(true);
      expect(await exists(join(batchDir, "Translations/App.da-DK.xlf"))).toBe(true);
      expect(await exists(join(batchDir, "Layouts/Report.rdl"))).toBe(true);
      expect(await exists(join(batchDir, "Permissions/Set.xml"))).toBe(true);
      // Content, not just presence: a zero-byte placeholder would satisfy `exists` and still
      // fail the compile.
      expect(await readFile(join(batchDir, "Images/Logo.png"), "utf8")).toBe("PNGBYTES");
    });
  });

  it("still flattens .al files to their basename", async () => {
    await withDirs(async (projectDir, batchDir) => {
      await write(projectDir, "app.json", JSON.stringify(manifest));
      await write(projectDir, "Al/Codeunit/Thing.Codeunit.al", "codeunit 1 T { }");

      await prepareBatchProject(projectDir, batchDir, { ...manifest }, "1.0.2.0");

      expect(await exists(join(batchDir, "Thing.Codeunit.al"))).toBe(true);
      expect(await exists(join(batchDir, "Al/Codeunit/Thing.Codeunit.al"))).toBe(false);
    });
  });

  /**
   * Issue #8. A `controladdin` names its scripts relative to the file that declares them, and `alc`
   * resolves those at compile time. The `.al` file is flattened onto the batch root, so the
   * resource has to appear at the batch root too, under the same tail.
   *
   * The structure-preserving copy is kept as well and is not redundant: an `app.json`
   * `resourceFolders` entry is named relative to the PROJECT root, so it needs the original path.
   */
  it("rebases a resource onto the batch root so a flattened declaration resolves it (issue #8)", async () => {
    await withDirs(async (projectDir, batchDir) => {
      await write(projectDir, "app.json", JSON.stringify(manifest));
      await write(
        projectDir,
        "src/Studio/Editor.ControlAddIn.al",
        "controladdin Editor { Scripts = './EditorAddin/editor.js'; }",
      );
      await write(projectDir, "src/Studio/EditorAddin/editor.js", "// script");

      await prepareBatchProject(projectDir, batchDir, { ...manifest }, "1.0.2.0");

      // Where the flattened declaration looks.
      expect(await exists(join(batchDir, "EditorAddin/editor.js"))).toBe(true);
      // And still where `resourceFolders` looks.
      expect(await exists(join(batchDir, "src/Studio/EditorAddin/editor.js"))).toBe(true);
    });
  });

  it("rebases onto the NEAREST enclosing AL directory, not a shallower one", async () => {
    await withDirs(async (projectDir, batchDir) => {
      await write(projectDir, "app.json", JSON.stringify(manifest));
      await write(projectDir, "src/Root.Codeunit.al", "codeunit 1 R { }");
      await write(projectDir, "src/Studio/Editor.ControlAddIn.al", "controladdin E { }");
      await write(projectDir, "src/Studio/EditorAddin/editor.js", "// script");

      await prepareBatchProject(projectDir, batchDir, { ...manifest }, "1.0.2.0");

      expect(await exists(join(batchDir, "EditorAddin/editor.js"))).toBe(true);
      // `src` also holds AL files, but it is the shallower owner and must not also claim this.
      expect(await exists(join(batchDir, "Studio/EditorAddin/editor.js"))).toBe(false);
    });
  });

  /**
   * Issue #20: flattening can make two resource trees collide once they are rebased. Neither owner
   * gets a rebased copy, so neither silently wins, and the run is NOT refused: a real project names
   * these assets relative to the project root, which the structure-preserving copy serves. A
   * non-colliding sibling is still rebased.
   */
  it("skips the rebased copy for every owner of a colliding tail, and warns", async () => {
    await withDirs(async (projectDir, batchDir) => {
      await write(projectDir, "app.json", JSON.stringify(manifest));
      // Distinct basenames: same-named .al files trip the flattening guard first, and this test
      // is about the RESOURCE collision, not that one.
      await write(projectDir, "src/A/AThing.Codeunit.al", "codeunit 1 A { }");
      await write(projectDir, "src/B/BThing.Codeunit.al", "codeunit 2 B { }");
      await write(projectDir, "src/A/Assets/x.js", "// A");
      await write(projectDir, "src/B/Assets/x.js", "// B");
      await write(projectDir, "src/B/Assets/only-b.js", "// only B");

      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        await prepareBatchProject(projectDir, batchDir, { ...manifest }, "1.0.2.0");
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0]?.[0])).toContain(join("Assets", "x.js"));
      } finally {
        warn.mockRestore();
      }

      expect(await exists(join(batchDir, "Assets/x.js"))).toBe(false);
      expect(await exists(join(batchDir, "src/A/Assets/x.js"))).toBe(true);
      expect(await exists(join(batchDir, "src/B/Assets/x.js"))).toBe(true);
      expect(await exists(join(batchDir, "Assets/only-b.js"))).toBe(true);
    });
  });

  // R739: the same collision, with the session's emitter given: an event, not a console line.
  it("with an emitter, a colliding tail is a resource-rebase-collision event, and a clean project emits nothing", async () => {
    const collide = async (projectDir: string): Promise<void> => {
      await write(projectDir, "app.json", JSON.stringify(manifest));
      await write(projectDir, "src/A/AThing.Codeunit.al", "codeunit 1 A { }");
      await write(projectDir, "src/B/BThing.Codeunit.al", "codeunit 2 B { }");
      await write(projectDir, "src/A/Assets/x.js", "// A");
      await write(projectDir, "src/B/Assets/x.js", "// B");
    };
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await withDirs(async (projectDir, batchDir) => {
        await collide(projectDir);
        const events: RunEventInput[] = [];
        await prepareBatchProject(
          projectDir,
          batchDir,
          { ...manifest },
          "1.0.2.0",
          undefined,
          [],
          undefined,
          undefined,
          (e) => events.push(e),
        );
        expect(events).toHaveLength(1);
        const [event] = events;
        expect(event?.type).toBe("warning");
        if (event?.type === "warning") {
          expect(event.code).toBe("resource-rebase-collision");
          expect(event.message).toContain(join("Assets", "x.js"));
        }
        // The batch is prepared again (the next batch): emitted every time, not once.
        await prepareBatchProject(
          projectDir,
          batchDir,
          { ...manifest },
          "1.0.2.0",
          undefined,
          [],
          undefined,
          undefined,
          (e) => events.push(e),
        );
        expect(events).toHaveLength(2);
      });
      await withDirs(async (projectDir, batchDir) => {
        await write(projectDir, "app.json", JSON.stringify(manifest));
        await write(projectDir, "src/A/AThing.Codeunit.al", "codeunit 1 A { }");
        await write(projectDir, "src/A/Assets/x.js", "// A");
        const events: RunEventInput[] = [];
        await prepareBatchProject(
          projectDir,
          batchDir,
          { ...manifest },
          "1.0.2.0",
          undefined,
          [],
          undefined,
          undefined,
          (e) => events.push(e),
        );
        expect(events).toEqual([]);
      });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  describe("R1510: a rebased file that lands on a resource the project has there itself", () => {
    const prepared = async (
      files: Readonly<Record<string, string>>,
      check: (batchDir: string, messages: readonly string[]) => Promise<void>,
    ): Promise<void> => {
      await withDirs(async (projectDir, batchDir) => {
        await write(projectDir, "app.json", JSON.stringify(manifest));
        for (const [rel, text] of Object.entries(files)) await write(projectDir, rel, text);
        const messages: string[] = [];
        await prepareBatchProject(
          projectDir,
          batchDir,
          { ...manifest, resourceFolders: ["Resources"] },
          "1.0.2.0",
          undefined,
          [],
          undefined,
          undefined,
          (e) => {
            if (e.type === "warning") messages.push(`${e.code}: ${e.message}`);
          },
        );
        await check(batchDir, messages);
      });
    };
    const at = (batchDir: string, rel: string) => readFile(join(batchDir, rel), "utf8");
    const own = join("Resources", "setup.json");

    it("the project's own file stays, with one warning that says so", async () => {
      await prepared(
        {
          "Resources/setup.json": "ROOT",
          "src/Thing.Codeunit.al": "codeunit 1 T { }",
          "src/Resources/setup.json": "SRC",
        },
        async (batchDir, messages) => {
          expect(await at(batchDir, own)).toBe("ROOT");
          expect(await at(batchDir, join("src", own))).toBe("SRC");
          expect(messages).toHaveLength(1);
          expect(messages[0]).toStartWith("resource-rebase-collision: ");
          expect(messages[0]).toContain(`"${join("src", own)}"`);
          expect(messages[0]).toContain("the project's own file stays");
          // Such a controladdin compiles, with the project's file: AL0327 is the other case.
          expect(messages[0]).not.toContain("AL0327");
        },
      );
    });

    it("equal content: nothing is said", async () => {
      await prepared(
        {
          "Resources/setup.json": "SAME",
          "src/Thing.Codeunit.al": "codeunit 1 T { }",
          "src/Resources/setup.json": "SAME",
        },
        async (batchDir, messages) => {
          expect(await at(batchDir, own)).toBe("SAME");
          expect(messages).toEqual([]);
        },
      );
    });

    it("two owners: only the one whose content differs is named, and the project's file stays", async () => {
      await prepared(
        {
          "Resources/setup.json": "ROOT",
          "a/A.Codeunit.al": "codeunit 1 A { }",
          "a/Resources/setup.json": "ROOT",
          "b/B.Codeunit.al": "codeunit 2 B { }",
          "b/Resources/setup.json": "OTHER",
        },
        async (batchDir, messages) => {
          expect(await at(batchDir, own)).toBe("ROOT");
          expect(messages).toHaveLength(1);
          expect(messages[0]).toContain(`"${join("b", own)}"`);
          expect(messages[0]).not.toContain(`"${join("a", own)}"`);
          expect(messages[0]).not.toContain("AL0327");
        },
      );
    });
  });

  it("does not copy tool directories or built .app packages into the batch", async () => {
    await withDirs(async (projectDir, batchDir) => {
      await write(projectDir, "app.json", JSON.stringify(manifest));
      await write(projectDir, "Al/Thing.Codeunit.al", "codeunit 1 T { }");
      await write(projectDir, ".alpackages/Microsoft_System.app", "SYMBOLS");
      await write(projectDir, ".vscode/settings.json", "{}");
      await write(projectDir, ".git/config", "[core]");
      await write(projectDir, "Publisher_App_1.0.0.0.app", "BUILT");

      await prepareBatchProject(projectDir, batchDir, { ...manifest }, "1.0.2.0");

      expect(await exists(join(batchDir, ".alpackages/Microsoft_System.app"))).toBe(false);
      expect(await exists(join(batchDir, ".vscode/settings.json"))).toBe(false);
      expect(await exists(join(batchDir, ".git/config"))).toBe(false);
      expect(await exists(join(batchDir, "Publisher_App_1.0.0.0.app"))).toBe(false);
    });
  });

  it("writes the STAMPED app.json rather than copying the project's own", async () => {
    await withDirs(async (projectDir, batchDir) => {
      await write(projectDir, "app.json", JSON.stringify(manifest));
      await write(projectDir, "Al/Thing.Codeunit.al", "codeunit 1 T { }");

      await prepareBatchProject(projectDir, batchDir, { ...manifest }, "1.0.2.0");

      const written = JSON.parse(await readFile(join(batchDir, "app.json"), "utf8")) as {
        version: string;
      };
      expect(written.version).toBe("1.0.2.0");
    });
  });

  it("leaves an already-written instrumented file untouched", async () => {
    await withDirs(async (projectDir, batchDir) => {
      await write(projectDir, "app.json", JSON.stringify(manifest));
      await write(projectDir, "Al/Thing.Codeunit.al", "codeunit 1 T { ORIGINAL }");
      // What `writeInstrumentedProject` would already have emitted for this file.
      await write(batchDir, "Thing.Codeunit.al", "codeunit 1 T { INSTRUMENTED }");

      await prepareBatchProject(projectDir, batchDir, { ...manifest }, "1.0.2.0");

      expect(await readFile(join(batchDir, "Thing.Codeunit.al"), "utf8")).toBe(
        "codeunit 1 T { INSTRUMENTED }",
      );
    });
  });
});

describe("prepareBatchProject — .al basename collisions drop nothing (R219)", () => {
  // Flattening plus a silent `if (exists) continue` would drop the second file from the artifact
  // without a word. This used to refuse the project; R219 gives each duplicate its own flat name.
  it("writes both of two same-basename files, each under its own flat name, and records them", async () => {
    await withDirs(async (projectDir, batchDir) => {
      await write(projectDir, "app.json", JSON.stringify(manifest));
      await write(projectDir, "Sales/Helper.Codeunit.al", "codeunit 1 A { }");
      await write(projectDir, "Purchase/Helper.Codeunit.al", "codeunit 2 B { }");

      await prepareBatchProject(projectDir, batchDir, { ...manifest }, "1.0.2.0");

      const names = flatNamesFor(["Sales/Helper.Codeunit.al", "Purchase/Helper.Codeunit.al"]);
      const sales = names.flatOf("Sales/Helper.Codeunit.al");
      const purchase = names.flatOf("Purchase/Helper.Codeunit.al");
      expect(sales).not.toBe(purchase);
      expect(await readFile(join(batchDir, sales), "utf8")).toBe("codeunit 1 A { }");
      expect(await readFile(join(batchDir, purchase), "utf8")).toBe("codeunit 2 B { }");
      expect(await exists(join(batchDir, "Helper.Codeunit.al"))).toBe(false);
      expect(JSON.parse(await readFile(join(batchDir, FLAT_NAMES_FILENAME), "utf8"))).toEqual({
        [sales]: "Sales/Helper.Codeunit.al",
        [purchase]: "Purchase/Helper.Codeunit.al",
      });
    });
  });

  it("writes no flat-name record when every basename is unique", async () => {
    await withDirs(async (projectDir, batchDir) => {
      await write(projectDir, "app.json", JSON.stringify(manifest));
      await write(projectDir, "Sales/Helper.Codeunit.al", "codeunit 1 A { }");
      await prepareBatchProject(projectDir, batchDir, { ...manifest }, "1.0.2.0");
      expect(await exists(join(batchDir, "Helper.Codeunit.al"))).toBe(true);
      expect(await exists(join(batchDir, FLAT_NAMES_FILENAME))).toBe(false);
    });
  });

  // Sol run 001 (2): the record's name is reserved, both for a resource copied to the batch root
  // as it is and for one rebased there, so neither overwrites the record nor is overwritten by it.
  for (const [shape, rel] of [
    ["at the project root", FLAT_NAMES_FILENAME],
    ["rebased from an AL folder", `Sales/${FLAT_NAMES_FILENAME}`],
  ] as const) {
    it(`refuses a project resource named like the record, ${shape}`, async () => {
      await withDirs(async (projectDir, batchDir) => {
        await write(projectDir, "app.json", JSON.stringify(manifest));
        await write(projectDir, "Sales/Helper.Codeunit.al", "codeunit 1 A { }");
        await write(projectDir, "Purchase/Helper.Codeunit.al", "codeunit 2 B { }");
        await write(projectDir, rel, '{"Helper.Codeunit.al":"Purchase/Helper.Codeunit.al"}');
        await expect(
          prepareBatchProject(projectDir, batchDir, { ...manifest }, "1.0.2.0"),
        ).rejects.toThrow("a name LethAL reserves for its record of renamed .al files (R219)");
      });
    });
  }

  it("does not mistake the instrumented copy of a file for a collision with its own original", async () => {
    await withDirs(async (projectDir, batchDir) => {
      await write(projectDir, "app.json", JSON.stringify(manifest));
      await write(projectDir, "Al/Thing.Codeunit.al", "codeunit 1 T { }");
      await write(batchDir, "Thing.Codeunit.al", "codeunit 1 T { INSTRUMENTED }");

      await prepareBatchProject(projectDir, batchDir, { ...manifest }, "1.0.2.0");

      expect(await exists(join(batchDir, "Thing.Codeunit.al"))).toBe(true);
    });
  });
});

describe("prepareBatchProject: the run's own outputs are not copied (R363)", () => {
  it("skips a custom --db and its sidecars, --out and --progress-out, and still copies a needed JSON resource", async () => {
    await withDirs(async (projectDir, batchDir) => {
      await write(projectDir, "app.json", JSON.stringify(manifest));
      await write(projectDir, "src/Thing.Codeunit.al", "codeunit 1 T { }");
      await write(projectDir, "results.db", "SQLITE");
      await write(projectDir, "results.db-wal", "WAL");
      await write(projectDir, "results.db-shm", "SHM");
      await write(projectDir, "out/report.json", "{}");
      await write(projectDir, "events.ndjson", "{}\n");
      await write(projectDir, "addin/config.json", '{"needed":true}');
      // An old report this run did not name is copied like any resource: nothing is guessed from
      // a file extension.
      await write(projectDir, "old-report.json", "{}");

      const db = join(projectDir, "results.db");
      await prepareBatchProject(projectDir, batchDir, { ...manifest }, "1.0.2.0", undefined, [
        db,
        `${db}-wal`,
        `${db}-shm`,
        `${db}-journal`,
        join(projectDir, "out/report.json"),
        join(projectDir, "events.ndjson"),
      ]);

      expect(await exists(join(batchDir, "results.db"))).toBe(false);
      expect(await exists(join(batchDir, "results.db-wal"))).toBe(false);
      expect(await exists(join(batchDir, "results.db-shm"))).toBe(false);
      expect(await exists(join(batchDir, "out/report.json"))).toBe(false);
      expect(await exists(join(batchDir, "events.ndjson"))).toBe(false);
      expect(await readFile(join(batchDir, "addin/config.json"), "utf8")).toBe('{"needed":true}');
      expect(await exists(join(batchDir, "old-report.json"))).toBe(true);
    });
  });

  // Review M-9: Windows paths compare without case, so `--db C:\PROJ\Results.DB` names the same
  // file as the project's `results.db`.
  it.if(process.platform === "win32")(
    "on Windows, skips an output named in another letter case",
    async () => {
      await withDirs(async (projectDir, batchDir) => {
        await write(projectDir, "app.json", JSON.stringify(manifest));
        await write(projectDir, "results.db", "SQLITE");
        await prepareBatchProject(projectDir, batchDir, { ...manifest }, "1.0.2.0", undefined, [
          join(projectDir, "results.db").toUpperCase(),
        ]);
        expect(await exists(join(batchDir, "results.db"))).toBe(false);
      });
    },
  );
});

// R-422. The Linux `alc` reads `\` in app.json's `logo`, `screenshots` and `resourceFolders` as
// part of the file name (AL1001 / AL0863), so the batch app.json LethAL WRITES carries `/` there.
// The user's own app.json is never touched.
describe("prepareBatchProject — backslash paths in app.json (R-422)", () => {
  it("writes / for logo, screenshots and resourceFolders and leaves the project's app.json alone", async () => {
    await withDirs(async (projectDir, batchDir) => {
      const own = {
        ...manifest,
        logo: "Images\\Logo.png",
        screenshots: ["Shots\\a.png", 7],
        resourceFolders: ["Res\\Sub", ".\\Other\\"],
      };
      await write(projectDir, "app.json", JSON.stringify(own));
      const hashBefore = Bun.SHA256.hash(await readFile(join(projectDir, "app.json")), "hex");

      await prepareBatchProject(projectDir, batchDir, own, "1.0.2.0");

      const batch = JSON.parse(await readFile(join(batchDir, "app.json"), "utf8")) as Record<
        string,
        unknown
      >;
      expect(batch.logo).toBe("Images/Logo.png");
      expect(batch.screenshots).toEqual(["Shots/a.png", 7]);
      expect(batch.resourceFolders).toEqual(["Res/Sub", "./Other/"]);
      const hashAfter = Bun.SHA256.hash(await readFile(join(projectDir, "app.json")), "hex");
      expect(hashAfter).toBe(hashBefore);
    });
  });

  it("leaves a backslash in any other field exactly as written", async () => {
    await withDirs(async (projectDir, batchDir) => {
      const own = {
        ...manifest,
        description: "a\\b",
        brief: "c\\d",
        url: "http://x\\y",
        logo: "Images\\Logo.png",
      };
      await write(projectDir, "app.json", JSON.stringify(own));
      await prepareBatchProject(projectDir, batchDir, own, "1.0.2.0");
      const batch = JSON.parse(await readFile(join(batchDir, "app.json"), "utf8")) as Record<
        string,
        unknown
      >;
      expect(batch.description).toBe("a\\b");
      expect(batch.brief).toBe("c\\d");
      expect(batch.url).toBe("http://x\\y");
      expect(batch.logo).toBe("Images/Logo.png");
    });
  });

  it("returns each change, in field order, and none for an all-/ project", async () => {
    await withDirs(async (projectDir, batchDir) => {
      const own = {
        ...manifest,
        logo: "Images\\Logo.png",
        screenshots: ["Shots\\a.png"],
        resourceFolders: ["Res\\Sub"],
      };
      await write(projectDir, "app.json", JSON.stringify(own));
      const changes = await prepareBatchProject(projectDir, batchDir, own, "1.0.2.0");
      expect(changes).toEqual([
        { field: "logo", from: "Images\\Logo.png", to: "Images/Logo.png", kind: "backslash" },
        { field: "screenshots[0]", from: "Shots\\a.png", to: "Shots/a.png", kind: "backslash" },
        { field: "resourceFolders[0]", from: "Res\\Sub", to: "Res/Sub", kind: "backslash" },
      ]);
    });
    await withDirs(async (projectDir, batchDir) => {
      const own = { ...manifest, logo: "Images/Logo.png", resourceFolders: ["Res"] };
      await write(projectDir, "app.json", JSON.stringify(own));
      expect(await prepareBatchProject(projectDir, batchDir, own, "1.0.2.0")).toEqual([]);
    });
  });

  it("control: a manifest with no backslash paths is written byte for byte as before", async () => {
    await withDirs(async (projectDir, batchDir) => {
      const own = { ...manifest, logo: "Images/Logo.png", resourceFolders: ["Res"] };
      await write(projectDir, "app.json", JSON.stringify(own));
      await prepareBatchProject(projectDir, batchDir, own, "1.0.2.0");
      expect(await readFile(join(batchDir, "app.json"), "utf8")).toBe(
        `${JSON.stringify({ ...own, version: "1.0.2.0" }, null, 2)}\n`,
      );
    });
  });
});
