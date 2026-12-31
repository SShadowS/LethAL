// PR-363 (R1152): the generator of leg C's per-family keep apps, and the coverage pin that says why each keep entry is,
// or is not, judged by a serve case.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { V3_SERVE_SAFE_REFUSALS } from "../packages/runner/src/al-runner-server";
import {
  SERVE_CASES,
  V3_KEEP_APP_FAMILIES,
  V3_KEEP_CASES,
} from "../packages/runner/src/al-runner-v3-contract";
import {
  KEEP_SELECTIONS,
  type KeepSelection,
  checkKeepAppsCompile,
  resolveSelections,
  writeKeepApps,
} from "./pr363-legc-keep-apps";
import { BASE_ID, FAMILIES, emitApp } from "./refusal-family";

/** sha256 of `JSON.stringify(emitApp(family))` taken from the tree BEFORE PR-363 (lane-code at 822e6214d). */
const FULL_APP_SHA256: Readonly<Record<string, string>> = {
  "untouched-handle": "d6ded01a2232a002aa2bb05b49916645a7973e9cba01b1b190131fbc7c277248",
  "dotnet-no-object": "98090b4e777758ff362905d042284696e517441ba088a49212a363c0e6c9b3fb",
  "platform-table-read": "f22c62c5820beb078b9516f8a93762fbb505e674a5d27b04e20896b41f5a0b1f",
  "permission-denial": "d0f64c4c0a5d4f2ae2e86c2bb252fef918f4cdd03f2877dcb57786f82110c4ea",
  "no-client": "8de572e3432a64c8db9a52b09c8c9a3accfe194c9ec8fe2b5e9e4cd5e1908d3d",
  "get-url": "2d03644781f3bc379ea51363e2ae0a6c6ebb8871757cad495773b78e5d3aa852",
  "table-connection": "60ec8b8db50ec9e34d3f20bd1940453aaae12400b394b9ced09ac950b947274f",
  "dotnet-exception": "f031b90150205b0fd104d65124a677a84762bd129f0c1f29c8022104d3f74aa4",
  "dotnet-exception-rsa": "7aca7db0baa64f2f31ffc78c7bf9f9c7ba9b52541aaa6581c9db7e294ee05179",
  "pubapp-flowfield": "7d17cb966c7723854d55a3b66b86d07c51522dbd9ff86818549957c8a4a922d1",
  "format-evaluate": "a3c3b5f4b60150285af0178771504ec2ef11065e96248a4bd159f7cdfc49c956",
  "t9-refusals": "934051bb7b9f781d0d05da6a17b87f3cb4f895ccfc49905a9b5d0d1e995efbf1",
  "record-filters": "69fad4adff9a0a49cf54366a2d5a64c48918ca090fddd36801616a79070511dd",
  "dates-formulas": "6a65cf96715c3d02047a59d8925690fb35b10d706f19b3ff80289a8d15b9c107",
  "json-text": "0649a0922166627e88adc80ce2e70c32559e55ef02443ae9440b4af0890153eb",
  // PR-516 (R1251): moved on purpose (was 4abcc4bd8b51…): the Page.Run RecordRef cell goes through a Variant, as BC's alc accepts
  "t10-refusals": "edb86632363b4fc0486a337b898c85824770d85f67e8986568e07e716daa096e",
  "t12-refusals": "f8e1ace355f5b4e5df749d8a121616203843d4a795ec19e134656b0d4bc7230a",
  "x2-refusals": "91c55ee57dbe697a80591963d8022726e9fe23ce8aafd96f189bb85100c483b9",
  "x3-refusals": "0ef4566f0993242f904d4bf385ef39dc917ae0fa6c41ea369d4a00afa903888c",
  "y1-refusals": "83e391514bb35362a57b3426276e722ef48b25af3b0c5de8669601d5c7eeb5a2",
  "y2-xml": "2c9a64f47571c86d0391d13ba93e2dcdd3f4af1190188f94347ef9ebb6bfad3d",
  // R1477: moved on purpose (was 94862c82c367…): one helper of the support codeunit is written another way, same answers
  "y2-collation": "2c5f813650b567165ebb5bf7e329653f7b13615f3745e7c5230ce6450ab967d3",
  // PR-373: the app bc4 and main-bf3a3e863 ran (the emitted AL equals /coord/handoff/PR-373/bc-check/src)
  "format-region": "484b0b635a4186fcb6ad1401f26db20243919458ff886d9aced6537e50464d9d",
  // PR-374: the apps bc4 and main-bf3a3e863 ran (each emitted AL equals /coord/handoff/PR-374/<family>/bc-check/src)
  "fieldref-convert": "19d1cd234c7cd4b5a1f1460f817e3e1375ae66c896aab3eb6641e6c07b0a43fc",
  "language-region": "333844813808aa878779a1116f79dea0a0a4c000fa9c85f84191c907cb1f3e51",
  // PR-375: the app bc4 and main-bf3a3e863 ran (the emitted AL equals /coord/handoff/PR-375/bc-check/src)
  "zip-blob": "6a2d30155dd6fee92991184e7c262e1e1a72139fe8e4ef785a6bfe424ab89b0e",
  // PR-431: the app smoked on edge e5176a9fd (/coord/handoff/PR-431/legc-smoke/)
  "edge-refusals": "6dd6764b0ad6b67d8e3065c4dddcdad1b6c00feeff6de12e1ad9fa6158ec20a2",
  // PR-487: the app bc1 and edge-e5176a9fd ran (the emitted AL equals /coord/handoff/PR-487/bc-check/src)
  "errors-temp": "177c7b36385a73c844a7f61345ba5789558af1184a53257507e6555376e52d88",
  // PR-488: the app bc1 and edge-e5176a9fd ran (the emitted AL equals /coord/handoff/PR-488/bc-check/src)
  "numbers-text": "d8795712500ecf537353c67485c72f1c77a20d550eb995be510eeb2b27d683f6",
  // PR-489: the app bc1 and edge-e5176a9fd ran (the emitted AL equals /coord/handoff/PR-489/bc-check/src)
  "io-streams": "eec477a3eb97f38e6ba4e42dddb8f1f701257b62d48e79cd910b2ae3669c5dae",
  // PR-500: the apps edge-e5176a9fd ran (the emitted AL equals /coord/handoff/PR-500/<family>/bc-check/src); both families also ran on bc1, BC 28.4, on 2026-11-28 (PR-500)
  "errors-temp-2": "d2277abba2a812d1c4c58956f72da6405b40dfe28538c8bded90f388dd00df41",
  "io-streams-2": "1f26a827dafe00c627dba003a90046a6115fe28771c8e4b7a345f73622f7def4",
  // PR-523: the apps alc compiled to 0 errors and 0 warnings on 2026-11-29; BC and al-runner runs follow
  queries: "fa6040cf8a214bccf7f717c5440aceaa2268149dad31067d422173a3c7fa74c1",
  "report-items": "5f431fa47c76f2f7ec705c2c9fdf1378edcf0ce38cad6ec35935634e307e906b",
  // PR-524: the apps alc compiled to 0 errors and 0 warnings on 2026-11-29; BC and al-runner runs follow
  "events-binding": "67f53e5c2ffbf80ff34cdab437f54424b6859c5c681a294b1acb67c882ebd8fa",
  "interfaces-collections": "cf3e2528831c833585a8c0c70b49a506eefa17d89c9d089febd71f5aa84ca316",
  // PR-526: the app alc compiled to 0 errors and 0 warnings on 2026-11-29; BC and al-runner runs follow
  transactions: "ce9b4ee1d1358ff39433c4d7366d5cede3d493dd7a5882c60f1a7ce56a660c09",
  // PR-527: the app alc compiled to 0 errors and 0 warnings on 2026-11-29; BC and al-runner runs follow
  "record-ops": "af8800b7878969f39bff54d84e5393ac9c1fab449999220fd53f88054236da8b",
  // PR-529: the app alc compiled to 0 errors and 0 warnings on 2026-11-29; BC and al-runner runs follow
  "value-semantics": "d617c4b73d796e174e4923056437d914e2bf7df0a37903f2812d2f4a059a6574",
  // PR-530: the app alc compiled to 0 errors and 0 warnings on 2026-11-29; BC and al-runner runs follow
  // PR-531: moved on purpose (was 5f77b3fc87e6…): UI.TwoMsgHandlers' handlers add 1 and 10
  "test-framework": "b28a46d44debe4afef46775ba6602fef4739d501a503e2c142aa50479b5ed7e5",
  // PR-533: a new family (no earlier output to equal), pinned at its first emit
  // R1477: moved on purpose (was 152b9d6a5e54…): the subscriber procedure has another name, same answers
  "c6-refusals": "044ddb2d9b41c642c7b329ff01d1577071030e8785af4141bf5758d69880c486",
  // PR-548: a new family (no earlier output to equal), pinned at its first emit; alc compiled it to 0 errors and 0 warnings on 2026-11-30
  // PR-548 fix round: moved on purpose (was 78dcfbbc7499…): Add resets both key fields after Init, and RefsSet's TableId differs from its RecordId's table
  "followups-1130": "e1338ae70f2ebd7099aa716871c6e6a00fadee3fbe5f67c99a7a5d31da20895f",
  // PR-607: added with the family (the app al-runner and BC ran on 2026-12-02)
  // PR-608: 4 cells appended (the app al-runner and BC ran on 2026-12-02, 15:4xZ)
  // PR-638: 15 NodeXPath cells appended (the app al-runner and BC ran on 2026-12-03)
  "xml-dom": "d81c9cc56ff8186711c2fa8f52b1448f17a817b368141d3c976ea745aa4e1201",
  // PR-609: added with the family (the app al-runner and BC ran on 2026-12-02)
  "hash-guid-recordid": "e069c9dc30b6163b34abb54375d0067a4339bbf0368cea8ccf127065db19c072",
  // PR-610: added with the family (the app al-runner and BC ran on 2026-12-02)
  "enums-options": "1e51cdaa125ec5b121668f8d9c40cc8de0abeb954cd17d79782a86c700edf642",
  // PR-611: added with the family (the app al-runner and BC ran on 2026-12-02)
  "captions-languages": "f344ac578bd9a127fc6f3bc54e72f871076c0aea0d4007e9d108c7754d850fa1",
  // PR-612: added with the family (the app al-runner and BC ran on 2026-12-02)
  "code-keys": "d71c959a8214e103632d91b1b4982395e2a8a83edda0b788baedf73b6389f78a",
  // PR-616: added with the family (the app al-runner and BC ran on 2026-12-02)
  "date-keys": "c9dd7bd214ad42e40193f450912727795a0e05d4f4466f470b0475b0fb66b7ca",
  // PR-637: added with the family (the app al-runner and BC ran on 2026-12-03)
  "record-views": "404ce2dfcd502f7eebd0e6d58a62a0a73fa01d836f1ab1aa7513b0aba7d3d542",
  // PR-638: added with the families (the apps al-runner and BC ran on 2026-12-03)
  "isolated-storage": "acc55ac76fa6207ae646ecb473efb3f71b8727a5bc619f25a138b54ec06cc937",
  "array-len": "ade78db41e9bc734a9368e42e167a2fb77357b18556b3058f76f6597efba941a",
  // PR-652: added with the family (the 67-cell app al-runner ran on 2026-12-04, after the Opus review)
  "notices-write-tx": "93eda5f678227abd35cc00df068dd5ab9b95c32cf3c94d93aa1c69b670d2cf74",
  // PR-654: added with the family (the 50-cell app before its Opus review; re-pinned if the review changes it)
  "log-page-xmltext": "79c376329854fc6a28a562c27e3d58006db446d8a19b242eaefd262c7400e73a",
  // PR-655: added with the family (the 26-cell app after its Opus review: CurDependencies reads Get only past 0)
  "module-env": "ab1de22574881802b7e0377ed47e30b5b442ec74cd434601d0dea4b648e1ef78",
  // PR-660: added with the family (49 cells, r2 after its Opus review: no StartSession, English first, more Px and Tf)
  "assumptions-9625": "391381583aad394706cc4bd7f57aa564febcf8ef3ac6bdea136a03c25a207b34",
  // PR-687: added with the family (67 cells, after its Opus review; the app bc1 and edge-2dc353892 ran)
  flowfields: "bee895b03273a4ac0687da86f97c47c30221e5d38f74d72da5f303b0c56392d5",
  // PR-690: added with the family (79 cells, after its Opus review; the app bc1 and edge-2dc353892 ran)
  "field-validation": "2d80b493076b82e36c309be0fab87c967c4056ddebbe8daf385cfb5e12fae8cb",
};

describe("PR-363: emitApp's subset option", () => {
  // Red: make `keep` filter always (or `only === undefined` keep nothing): the full output moves off the pinned hashes.
  test("the full output (no option) is byte-identical to before, for every family", () => {
    expect(Object.keys(FAMILIES).sort()).toEqual(Object.keys(FULL_APP_SHA256).sort());
    for (const [name, f] of Object.entries(FAMILIES)) {
      const sha = new Bun.CryptoHasher("sha256").update(JSON.stringify(emitApp(f))).digest("hex");
      expect({ name, sha }).toEqual({ name, sha: FULL_APP_SHA256[name] ?? "(no pinned hash)" });
    }
  });

  // Red: renumber the subset's codeunits (use the position in the subset instead of the cell's own index).
  test("a subset keeps each chosen cell's own codeunit id, drops the others, keeps the support objects", () => {
    const f = FAMILIES["t10-refusals"];
    if (f === undefined) throw new Error("no t10-refusals");
    const files = emitApp(f, undefined, [9, 23]);
    const al = files["src/Cells.al"] ?? "";
    expect(al.match(/^codeunit \d+ /gm)).toEqual([
      `codeunit ${BASE_ID + 1 + 9} `,
      `codeunit ${BASE_ID + 1 + 23} `,
    ]);
    expect(al).toContain(f.support);
    // idRanges still covers the whole family range (so every emitted id)
    const ranges = (
      JSON.parse(files["app.json"] ?? "{}") as { idRanges: { from: number; to: number }[] }
    ).idRanges;
    expect(ranges).toEqual([
      { from: BASE_ID, to: BASE_ID + 1 + f.cells.length + (f.extraIds ?? 0) },
    ]);
  });
});

describe("PR-363: the generator", () => {
  // Red: delete a cell from a family, or edit a selection's state: the selector throws by name.
  test("every one of the 53 selections names exactly one existing cell; 12 families", () => {
    expect(KEEP_SELECTIONS).toHaveLength(V3_KEEP_CASES); // 53 (PR-619): the contract checks the manifest against this count
    const byFamily = resolveSelections();
    expect(byFamily.size).toBe(V3_KEEP_APP_FAMILIES);
    expect([...byFamily.values()].reduce((n, v) => n + v.length, 0)).toBe(53);
  });

  test("a missing cell, a missing family and a doubly chosen cell each throw by name", () => {
    const base = KEEP_SELECTIONS[0];
    if (base === undefined) throw new Error("no selections");
    const [entry, family, type, method, state] = base;
    expect(() => resolveSelections([[entry, family, type, method, "no such state"]])).toThrow(
      `${entry}: 0 cells`,
    );
    expect(() => resolveSelections([[entry, "no-such-family", type, method, "fresh"]])).toThrow(
      `${entry}: no family no-such-family`,
    );
    expect(() => resolveSelections([base, ["another-entry", family, type, method, state]])).toThrow(
      `another-entry and ${entry} select the same cell`,
    );
  });

  // Red: renumber cells in the subset; give two families one app id; drop `--out`'s manifest case names.
  test("the written apps hold only the chosen cells at their own ids, with a distinct app id per family", () => {
    const out = mkdtempSync(join(tmpdir(), "pr363-keep-"));
    try {
      const manifest = writeKeepApps(out);
      expect(manifest).toHaveLength(V3_KEEP_APP_FAMILIES);
      expect(manifest.reduce((n, m) => n + m.cases.length, 0)).toBe(53);
      // PR-533: only c6-refusals' app runs with local dependencies (red: drop `keepLocalDeps` or the manifest spread)
      expect(manifest.filter((m) => m.localDeps === true).map((m) => m.family)).toEqual([
        "c6-refusals",
      ]);
      const ids = new Set<string>();
      for (const m of manifest) {
        const al = readFileSync(join(m.dir, "src", "Cells.al"), "utf8");
        const appJson = JSON.parse(readFileSync(join(m.dir, "app.json"), "utf8")) as {
          id: string;
          idRanges: { from: number; to: number }[];
        };
        ids.add(appJson.id);
        const emitted = [...al.matchAll(/^codeunit (\d+) /gm)].map((x) => Number(x[1]));
        const wanted = m.cases.map((c) => Number(/^Codeunit(\d+)\.Cell$/.exec(c.name)?.[1]));
        // the family's support codeunits (51000, and any after the cells) are emitted too; only the cell ids are chosen
        const cells = emitted.filter(
          (id) => id > BASE_ID && id <= BASE_ID + (FAMILIES[m.family]?.cells.length ?? 0),
        );
        expect(cells.sort()).toEqual(wanted.sort());
        const range = appJson.idRanges[0];
        for (const id of emitted)
          expect(id >= (range?.from ?? 1) && id <= (range?.to ?? 0)).toBe(true);
      }
      expect(ids.size).toBe(V3_KEEP_APP_FAMILIES);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});

describe("PR-516 (R1251): the keep apps are AL that BC's alc accepts", () => {
  const manifest = [
    { family: "fam-a", dir: "/x/fam-a", cases: [] },
    { family: "fam-b", dir: "/x/fam-b", cases: [] },
    { family: "fam-c", dir: "/x/fam-c", cases: [] },
  ];

  // Red: make checkKeepAppsCompile ignore the compiler's errors, or stop at the first family it refuses.
  test("a family alc refuses throws, naming every such family and its errors", () => {
    const seen: string[] = [];
    const compile = (dir: string) => {
      seen.push(dir);
      return dir.endsWith("fam-b") ? [] : [`${dir.slice(-5)}.al(1,1): error AL0133: x`];
    };
    expect(() => checkKeepAppsCompile(manifest, compile)).toThrow(
      "2 keep app(s) are AL that BC's alc refuses (R1251): fam-a: fam-a.al(1,1): error AL0133: x; fam-c: fam-c.al(1,1): error AL0133: x",
    );
    expect(seen).toEqual(["/x/fam-a", "/x/fam-b", "/x/fam-c"]);
  });

  test("every family compiling clean passes", () => {
    expect(() => checkKeepAppsCompile(manifest, () => [])).not.toThrow();
  });

  // Red: restore the old cell text `Page.Run(Page::"T10 Page", RR);` (AL0133 on BC 28/29, AL0666 on 27).
  test("the page-run-recordref cell passes the RecordRef through a Variant", () => {
    const al = emitApp(FAMILIES["t10-refusals"] ?? ({} as never))["src/Cells.al"] ?? "";
    expect(al).toContain('V := RR;\n        Page.Run(Page::"T10 Page", V);');
    expect(al).not.toContain('Page.Run(Page::"T10 Page", RR)');
  });

  // Red: re-add the retired KeyRef selection: no legal cell reaches its refusal (the legal form answers on al-runner).
  test("the KeyRef entry no valid AL reaches is not selected", () => {
    expect(KEEP_SELECTIONS.map(([e]) => e)).not.toContain("keyref-method-never-assigned");
  });

  // Red: drop the restored selection, or point it at another cell. PR-619 (R1312): BC 28.4 answers this legal cell (false).
  test("PR-619: the legal ReadFrom cell (an InStream never opened) is the XmlDocument entry's case, under its own id", () => {
    const f = FAMILIES["t10-refusals"];
    if (f === undefined) throw new Error("no t10-refusals");
    const sel = KEEP_SELECTIONS.filter(([e]) => e === "xmldocument-readfrom-not-instream");
    expect(sel).toEqual([
      [
        "xmldocument-readfrom-not-instream",
        "t10-refusals",
        "XmlDocument",
        "ReadFrom",
        "untouched InStream",
      ],
    ]);
    const i = f.cells.findIndex((c) => c.type === "XmlDocument" && c.method === "ReadFrom");
    expect(f.cells[i]?.call).toBe("B := XmlDocument.ReadFrom(InS, XD);");
    expect(f.cells[i]?.vars).toContain("InS: InStream;");
    const al = emitApp(f, undefined, [i])["src/Cells.al"] ?? "";
    expect(al).toContain(`codeunit ${BASE_ID + 1 + i} `);
  });
});

/**
 * Every keep entry that has NO serve case, with the reason. A new entry in V3_SERVE_SAFE_REFUSALS that is in neither
 * SERVE_CASES, KEEP_SELECTIONS nor this map fails the test below: add a case, or name the reason here.
 */
const word = (reason: string, names: string): [string, string][] =>
  names
    .split(/\s+/)
    .filter((n) => n !== "")
    .map((n) => [n, reason]);
const UNJUDGED: ReadonlyMap<string, string> = new Map([
  // needs the .NET sidecar, which leg C runs without
  ...word(
    "needs-dotnet-sidecar",
    `dotnet-exception dotnet-no-object dotnet-assembly dotnet-member dotnet-overload dotnet-policy-timezone
     dotnet-timezone-display-name dotnet-timezone-get-utc-offset dotnet-mock-graph-query
     dotnet-page-summary-get-summary-fields dotnet-page-summary-get-available-table-fields
     dotnet-learn-has-in-geo-support dotnet-copilot-gpt-token-count dotnet-zip-central-directory-corrupt
     dotnet-json-writer-no-token-to-close dotnet-json-writer-start-object-in-object
     dotnet-json-writer-end-array-no-token dotnet-json-writer-property-in-array
     copystream-untouched-to-dotnet zip-archive-invalid-data zip-dispose-over-held-bytes`,
  ),
  // needs a daemon started with --no-client
  ...word(
    "needs-no-client",
    `no-client-current-client-type no-client-page-run no-client-page-runmodal
     no-client-report-request-page-handler no-client-run-request-page`,
  ),
  // needs a dependency app (Permissions Mock) or BaseApp
  ...word(
    "needs-dependency-or-baseapp",
    `denial-read-system-table denial-read-system-table-writes denial-read-flowfield-system-table
     denial-modify-missing-row saveas-layout-statement saveas-layout-sales-invoice company-open-subscriber-writes
     relation-field-no-dimension-set-entry-dimension-code relation-field-no-sales-invoice-header-ship-to-post-code
     relation-field-no-sales-invoice-header-dimension-set-id
     placeholder-pdf-read-standard-statement placeholder-pdf-read-standard-sales-invoice`,
  ),
  // produced one-shot only: in serve the cell refuses with a text no entry keeps (also two of R1153's 12)
  ...word("serve-text-unkept", "geturl-company-characters geturl-object-type-or-arguments"),
  // R1153 (a): never matched (al-runner ends the text with " (not pinned)"); the other ten of its 12
  ...word(
    "r1153-not-kept-today",
    `yaml-list-indent yaml-null-or-number yaml-blank-line-nested yaml-flow-quoted-key
     dotnet-copilot-platform-authorization gotokey-statement-no-row asdecimal-text-control
     page-no-record-onopenpage xmlport-import-header part-visible-other-shape`,
  ),
  // the old wording, which no family cell produces on current
  ...word("old-wording-no-cell", "company-table-read company-findset"),
  // (PR-431: PR-408's and PR-419's three edge-rewording entries are replaced by rows the edge-refusals cases judge)
  // no family cell yet (a later item may add cells). PR-411's run-request-page-parameters-no-xml-declaration: the t9/t10
  // family cells DO give its exact text, but only after a Commit (PR-74 H1); no case measures it inside a write transaction,
  // where DO reaches it, so it is pinned here rather than judged by that cell (build review 2).
  ...word(
    "no-family-cell-yet",
    `find-empty-set-u8013 find-empty-set-time-zone file-name-got-guid sql-counter-stored
     xmlport-unbound-text-element feature-key-rollback setfilter-not-a-number blob-to-integer
     user-windows-sid deleteall-filter-group-1 consistent-filter-group-1 autoformat-expression-procedure
     database-sid-no-user clear-xmlwriteoptions removecookie-last error-errorinfo-not-created
     query-metadata-al-namespace xml-name-empty evaluate-now-date evaluate-now-time evaluate-format-2
     httpclient-relative-path evaluate-boolean-global-language-1044
     run-request-page-parameters-no-xml-declaration`,
  ),
  // PR-516 (R1251): only AL that BC's alc refuses reached these refusals (AL0192). PR-619: the XmlDocument entry has a
  // legal cell again and is judged by its case; the KeyRef entry's legal form answers on al-runner, so it stays here.
  ...word("no-valid-al-cell", "keyref-method-never-assigned"),
  // PR-635 amendment 3: no case of its own; leg C's cascade-manual-binding case (B_BindAgain) is judged under it on an
  // ADR-083 build, and on `current` no row carries ranAfterRefused, so a case of its own would read nothing there.
  ...word("no-family-cell-yet", "ran-after"),
]);

describe("PR-363: every keep entry is judged by a case or pinned with its reason", () => {
  const all = Object.keys(V3_SERVE_SAFE_REFUSALS);
  const old = new Set(SERVE_CASES.map(([e]) => e));
  const fresh = new Set(KEEP_SELECTIONS.map(([e]) => e));

  // Red: add a key to V3_SERVE_SAFE_REFUSALS (or drop a name from UNJUDGED): the three sets no longer cover it.
  test("SERVE_CASES, the 53 new cases and the pinned map are exactly the keep list, with no overlap", () => {
    const pinned = new Set(UNJUDGED.keys());
    // a name listed twice would collapse in the Map and fall short; PR-365 added 3 RelationFieldNo rows (BaseApp tables);
    // PR-411 the 4 R1205 rows (2 placeholder Pdf reads of BaseApp reports, Evaluate, RunRequestPage); PR-431 removed
    // PR-408's 2 edge rewordings and PR-419's '1=18' one (now judged by edge-refusals' 4 cases); PR-516 moved 2 retired cases here;
    // PR-619 took the XmlDocument one back out (judged by its case again); PR-635 added ran-after
    expect(UNJUDGED.size).toBe(78);
    for (const e of fresh) expect(old.has(e)).toBe(false);
    for (const e of pinned) expect(old.has(e) || fresh.has(e)).toBe(false);
    expect([...old, ...fresh, ...pinned].sort()).toEqual([...all].sort());
    expect(new Set(KEEP_SELECTIONS.map((s) => s[0])).size).toBe(53);
  });

  test("the reasons are exactly the spec's categories", () => {
    expect([...new Set(UNJUDGED.values())].sort()).toEqual(
      [
        "needs-dotnet-sidecar",
        "needs-dependency-or-baseapp",
        "needs-no-client",
        "no-family-cell-yet",
        "no-valid-al-cell",
        "old-wording-no-cell",
        "r1153-not-kept-today",
        "serve-text-unkept",
      ].sort(),
    );
    // every dotnet-*, no-client-* and denial-* entry is in its category
    for (const e of all) {
      if (e.startsWith("no-client-")) expect(UNJUDGED.get(e)).toBe("needs-no-client");
      if (e.startsWith("denial-")) expect(UNJUDGED.get(e)).toBe("needs-dependency-or-baseapp");
      if (e.startsWith("zip-")) expect(UNJUDGED.get(e)).toBe("needs-dotnet-sidecar");
      if (e.startsWith("dotnet-") && e !== "dotnet-copilot-platform-authorization")
        expect(UNJUDGED.get(e)).toBe("needs-dotnet-sidecar");
    }
  });

  test("R1153's 12 are exactly the two serve-text-unkept entries and the ten r1153 ones; the Company wordings are named", () => {
    const r1153 = [...UNJUDGED].filter(
      ([, r]) => r === "r1153-not-kept-today" || r === "serve-text-unkept",
    );
    expect(r1153.map(([e]) => e).sort()).toEqual(
      [
        "yaml-list-indent",
        "yaml-null-or-number",
        "yaml-blank-line-nested",
        "yaml-flow-quoted-key",
        "dotnet-copilot-platform-authorization",
        "gotokey-statement-no-row",
        "asdecimal-text-control",
        "page-no-record-onopenpage",
        "xmlport-import-header",
        "part-visible-other-shape",
        "geturl-company-characters",
        "geturl-object-type-or-arguments",
      ].sort(),
    );
    expect(UNJUDGED.get("company-table-read")).toBe("old-wording-no-cell");
    expect(UNJUDGED.get("company-findset")).toBe("old-wording-no-cell");
    expect(fresh.has("company-table-read-named")).toBe(true);
  });
});
