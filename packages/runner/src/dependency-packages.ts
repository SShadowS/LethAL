/**
 * The packages a run's test app and app under test need, and what differs between an al-runner run and a BC run of the
 * same app. A difference is only NAMED in the merged report (`confirm-merge`, `hybrid-merge`): it refuses nothing.
 */

/** One needed package, as the dependency walk met it (`dependencyFingerprint`). */
export interface DependencyPackage {
  /** Lowercase GUID. */
  readonly id: string;
  readonly name: string;
  readonly publisher: string;
  /**
   * Sorted. More than one on al-runner, when its folders hold several packages of the app: which one it loads is not
   * known. Not always a version: two of Microsoft's source zips hold a placeholder there.
   */
  readonly versions: readonly string[];
  /** `app`: the app under test needs it, directly or through another package. `tests`: only the test app does. */
  readonly usedBy: "app" | "tests";
  /**
   * `publishedAlSourceSetSha256`: the contents of the `.al` files, not their names or order. Absent for Microsoft's
   * packages, for a package without source that can be read, and when several packages with other source were read. A
   * change in a layout, a permission file or the manifest alone is not in it. Never the digest of the whole package: BC
   * serves a package without source as a new one, with another digest for the same build.
   */
  readonly sourceSha256?: string;
}

/** `SessionReport.dependencyPackages`. */
export interface DependencyPackages {
  /** `false`: the test app does not depend on the app under test, so that app's own packages were not read. */
  readonly appRead: boolean;
  readonly packages: readonly DependencyPackage[];
}

export type DependencySide = "al-runner" | "bc";

export interface DependencyDifference {
  /**
   * `version`: other versions. `version-not-known`: a package names no real version. `source`: the same version with
   * other `.al` files. `not-compared`: the same version, but a side has no `sourceSha256`. `one-side`: only one run
   * needed it.
   */
  readonly kind: "version" | "version-not-known" | "source" | "not-compared" | "one-side";
  readonly id: string;
  readonly name: string;
  readonly publisher: string;
  readonly usedBy: "app" | "tests";
  /** The versions on each side; empty where that run did not need the package. */
  readonly alRunner: readonly string[];
  readonly bc: readonly string[];
}

export interface DependencyComparison {
  /** The runs whose report does not say which packages it used. When there is one, nothing was compared. */
  readonly notKnown: readonly DependencySide[];
  /** The runs that did not read the packages of the app under test. */
  readonly appNotRead: readonly DependencySide[];
  /** Microsoft's packages are compared by version only: BC serves System with other content at the same version. */
  readonly differences: readonly DependencyDifference[];
}

export const isMicrosoftPublisher = (publisher: string): boolean =>
  publisher.trim().toLowerCase() === "microsoft";

const isVersion = (v: string): boolean => /^\d+(\.\d+)+$/.test(v);

function differenceOf(
  a: DependencyPackage | undefined,
  b: DependencyPackage | undefined,
): DependencyDifference["kind"] | undefined {
  if (a === undefined || b === undefined) return "one-side";
  if (![...a.versions, ...b.versions].every(isVersion)) return "version-not-known";
  if (a.versions.join() !== b.versions.join()) return "version";
  if (isMicrosoftPublisher(b.publisher)) return undefined;
  if (a.sourceSha256 === undefined || b.sourceSha256 === undefined) return "not-compared";
  return a.sourceSha256 === b.sourceSha256 ? undefined : "source";
}

export function compareDependencyPackages(
  alRunner: DependencyPackages | undefined,
  bc: DependencyPackages | undefined,
): DependencyComparison {
  if (alRunner === undefined || bc === undefined) {
    return {
      notKnown: [
        ...(alRunner === undefined ? (["al-runner"] as const) : []),
        ...(bc === undefined ? (["bc"] as const) : []),
      ],
      appNotRead: [],
      differences: [],
    };
  }
  const left = new Map(alRunner.packages.map((p) => [p.id, p]));
  const right = new Map(bc.packages.map((p) => [p.id, p]));
  const differences: DependencyDifference[] = [];
  for (const id of [...new Set([...left.keys(), ...right.keys()])].sort()) {
    const [a, b] = [left.get(id), right.get(id)];
    const kind = differenceOf(a, b);
    const named = b ?? a;
    if (kind === undefined || named === undefined) continue;
    differences.push({
      kind,
      id,
      name: named.name,
      publisher: named.publisher,
      usedBy: a?.usedBy === "app" || b?.usedBy === "app" ? "app" : "tests",
      alRunner: a?.versions ?? [],
      bc: b?.versions ?? [],
    });
  }
  return {
    notKnown: [],
    appNotRead: [
      ...(alRunner.appRead ? [] : (["al-runner"] as const)),
      ...(bc.appRead ? [] : (["bc"] as const)),
    ],
    differences,
  };
}

const RUN: Readonly<Record<DependencySide, string>> = {
  "al-runner": "the al-runner run",
  bc: "the BC run",
};
const both = (sides: readonly DependencySide[]): string => sides.map((s) => RUN[s]).join(" and ");
const count = (n: number): string => `${n} package${n === 1 ? "" : "s"}`;
const majorOf = (version: string): string | undefined => version.split(".")[0];

function microsoftLine(all: readonly DependencyDifference[]): string {
  const moved = all.filter((d) => d.kind === "version");
  // An old package beside the right one in al-runner's folders is not another major: it may not be the one that ran.
  const major = moved.find((d) =>
    d.alRunner.every((a) => d.bc.every((b) => majorOf(a) !== majorOf(b))),
  );
  const example = major ?? moved[0];
  const oneSide = all.filter((d) => d.kind === "one-side").length;
  const notKnown = all.filter((d) => d.kind === "version-not-known").length;
  const parts = [
    ...(example !== undefined
      ? [
          `${count(moved.length)} with another version (${example.name}: al-runner ${example.alRunner.join(" or ")}, BC ${example.bc.join(" or ")})`,
        ]
      : []),
    ...(oneSide > 0 ? [`${count(oneSide)} that only one run needed`] : []),
    ...(notKnown > 0 ? [`${count(notKnown)} whose version is not known`] : []),
  ];
  return `${major !== undefined ? "ANOTHER BC MAJOR VERSION. " : ""}Microsoft's packages, compared by version only: ${parts.join("; ")}`;
}

function packageLine(d: DependencyDifference): string {
  const who = `"${d.name}" by ${d.publisher} (needed by ${d.usedBy === "app" ? "the app" : "the tests only"})`;
  const several = d.alRunner.length > 1 ? "; al-runner had more than one" : "";
  switch (d.kind) {
    case "version":
      return `${who}: al-runner ${d.alRunner.join(" or ")}, BC ${d.bc.join(" or ")}${several}`;
    case "version-not-known":
      return `${who}: the version that ran is not known (al-runner "${d.alRunner.join(" or ")}", BC "${d.bc.join(" or ")}")`;
    case "source":
      return `${who}: the same version ${d.bc.join(" or ")}, but other AL source`;
    case "not-compared":
      return `${who}: the same version ${d.bc.join(" or ")}; the content could not be compared, because a package holds no source that can be read, or al-runner had several with other source`;
    case "one-side":
      return `${who}: only ${d.bc.length === 0 ? RUN["al-runner"] : RUN.bc} needed it (${[...d.alRunner, ...d.bc].join(" or ")}); another version of a package that needs it can be the reason`;
  }
}

/** The lines `confirm-merge` and `hybrid-merge` print. Empty when nothing differs. */
export function dependencyLines(c: DependencyComparison): string[] {
  if (c.notKnown.length > 0)
    return [
      `dependency packages: not known whether they differ, because ${both(c.notKnown)} does not say which it used`,
    ];
  const lines = c.appNotRead.map(
    (s) =>
      `dependency packages: not known for the app itself in ${RUN[s]}, because its test app does not depend on it`,
  );
  const microsoft = c.differences.filter((d) => isMicrosoftPublisher(d.publisher));
  const others = c.differences.filter((d) => !isMicrosoftPublisher(d.publisher));
  if (microsoft.length > 0) lines.push(`dependency packages: ${microsoftLine(microsoft)}`);
  lines.push(...others.map((d) => `dependency package ${packageLine(d)}`));
  if (c.differences.some((d) => d.kind === "version" || d.kind === "source"))
    lines.push(
      "a verdict made with one version of a package was not checked with the other, so a difference between the runs can come from that",
    );
  return lines;
}
