#!/usr/bin/env bash
# R670: rebuild the fixture-symbols tar.
#   bash scripts/build-fixture-symbols-tar.sh <old.tar> <repo> <workdir> <out.tar>
# Keeps every non-LethAL member of <old.tar> byte for byte; replaces every LethAL app copy (LethAL_*.app,
# target.app) with an alc build of the dependency's CURRENT source from <repo>, named LethAL_<name>_<version>.app,
# in each project that declares it. A project's copy of its own app (never a dependency, R148) is dropped.
# A dependency with a symbol-sets.json is built under its first set (R1128).
# <workdir> is scratch (its tree/ and built/ are replaced). Packs reproducibly: ustar (the R614 reader),
# sorted names, fixed mtime, owner and mode. alc is not byte-stable, so the sha256 pin is the identity.
# R1364: a rebuild also adds the projects that NOT_YET_IN_TAR in packages/runner/itest/fixture-symbols.ts names. Put the
# Microsoft symbols of each under its .alpackages in <old.tar> first; the script refuses while one is missing. Afterwards
# remove their rows from that list.
# Then name the result fixture-symbols-<first 12 hex of its sha256>.tar and follow docs/gates/alrunner-v3.md.
set -euo pipefail
# the unit test points this at a path that does not exist, so the refusal is seen on its own
OLD_TAR=${FIXTURE_SYMBOLS_OLD_TAR:-/work/lethal/.kraken-local/fixture-symbols.tar}
if [ $# -ne 4 ]; then
  echo "usage: $0 <old.tar> <repo> <workdir> <out.tar>" >&2
  exit 2
fi
# absolute from here on: the pack below runs inside (cd "$tree"), where a relative path means another place
old=$(realpath -m -- "$1") repo=$(realpath -m -- "$2") work=$(realpath -m -- "$3") out=$(realpath -m -- "$4")
if [ "$out" = "$(realpath -m -- "$OLD_TAR")" ]; then
  echo "refused: $out is the kraken secret_files tar ($OLD_TAR); write beside it under a new name" >&2
  exit 2
fi
if [ -e "$out" ]; then
  echo "refused: $out exists; a tar another worktree may pin is never overwritten" >&2
  exit 2
fi
alc="${LETHAL_ALC_DIR:?}/alc"
tree=$work/tree
rm -rf "$tree" "$work/built" && mkdir -p "$tree"
tar -xf "$old" -C "$tree"
list=$repo/packages/runner/itest/fixture-symbols.ts
grep -q '^const NOT_YET_IN_TAR' "$list" || { echo "refused: no NOT_YET_IN_TAR in $list (R1364)" >&2; exit 2; }
for proj in $(awk '/^const NOT_YET_IN_TAR/{on=1} on{print} on&&/\);$/{exit}' "$list" | { grep -oE '"(fixtures|examples)/[^"]+"' || true; } | tr -d '"'); do
  compgen -G "$tree/$proj/.alpackages/*.app" >/dev/null || {
    echo "refused: $proj is in NOT_YET_IN_TAR and has no symbols in $old; add its .alpackages there first (R1364)" >&2
    exit 2
  }
done
find "$tree" -path '*/.alpackages/*' \( -name 'LethAL_*.app' -o -name 'target.app' \) -print -delete
# every project in the tree, and its LethAL dependencies by name
for proj in $(cd "$tree" && ls -d fixtures/*/ examples/*/ | sed 's#/$##'); do
  [ -f "$repo/$proj/app.json" ] || continue
  jq -r '.dependencies[]? | select(.publisher=="LethAL") | .name' "$repo/$proj/app.json" | while IFS= read -r dep; do
    target=$(for a in "$repo"/fixtures/*/app.json "$repo"/examples/*/app.json; do
      if [ "$(jq -r .name "$a")" = "$dep" ]; then dirname "$a"; fi; done)
    [ -n "$target" ] || { echo "no fixture for $dep (needed by $proj)" >&2; exit 1; }
    ver=$(jq -r .version "$target/app.json")
    built=$work/built/LethAL_${dep}_${ver}.app
    if [ ! -f "$built" ]; then
      mkdir -p "$work/built"
      rel=${target#"$repo"/}
      # R1128: a target with a symbol-sets.json is built under its FIRST set, the build its dependents compile
      # against (sandbox-wrapped: WRAPDEF; without it the tests app fails AL0185). No /define for an empty set.
      defs=()
      if [ -f "$target/symbol-sets.json" ]; then
        set_csv=$(jq -r '.[0] | join(",")' "$target/symbol-sets.json")
        [ -z "$set_csv" ] || defs=("/define:$set_csv")
      fi
      "$alc" "/project:$target" "/packagecachepath:$tree/$rel/.alpackages" "${defs[@]}" "/out:$built" \
        >"$work/built/$dep.log" 2>&1 || { cat "$work/built/$dep.log" >&2; exit 1; }
    fi
    cp "$built" "$tree/$proj/.alpackages/"
    echo "$proj <- LethAL_${dep}_${ver}.app"
  done
done
(cd "$tree" && tar --format=ustar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner \
  --mode='a=rX,u+w' -cf "$out" examples extensions fixtures)
sha256sum "$out"
stat -c %s "$out"
