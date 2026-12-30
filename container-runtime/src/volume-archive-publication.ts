import { reservedPatterns } from "./volume-archive-reserved.ts";

/** A seed never reconciles a previous transaction, even one with only staging left. */
export const VOLUME_SEED_REFUSED_EXIT = 87;

// A marker inside staging survives a cut during publication. Neither discard nor
// recovery may mistake an unrelated directory or a symlink for this seed.
export const ownsSeedStage = `
owns_seed_stage() {
  [ ! -L ".lando-import-$1" ] && [ -d ".lando-import-$1/.lando-installing-$1" ] &&
    [ ! -L ".lando-import-$1/.lando-installing-$1" ]
}`;

/** find reports a failed listing, unlike an unmatched shell glob. Never print the name. */
export const requireEmptySeedRoot = (staged: boolean, beforeRefusal = "") => `
if ! entry=$(find . -mindepth 1 -maxdepth 1 ${staged ? '! -name "$stage" ' : ""}-print -quit) || [ -n "$entry" ]; then
  ${beforeRefusal}exit ${VOLUME_SEED_REFUSED_EXIT}
fi`;

/**
 * Publication moves the old contents aside (evacuation), records with a reserved
 * marker that installation started, installs the staged contents, applies staging's
 * owner and mode, and removes staging and the marker. Every phase is resumable from
 * on-disk evidence, so a rerun never evacuates entries it already installed.
 */
export const publishFunction = `${ownsSeedStage}
reserved_name() {
  case "$1" in
    ${reservedPatterns.join("|")}) return 0;;
  esac
  return 1
}

# Keep an occupied name's earlier entry: use a fresh directory for the second one.
set_aside() {
  if [ -e "$2/\${1##*/}" ] || [ -L "$2/\${1##*/}" ]; then
    aside=$(mktemp -d "$2/.lando-blocked-XXXXXX") || return 1
    mv -- "$1" "$aside/"
  else
    mv -- "$1" "$2/"
  fi
}

evacuate_entries() {
  dest="$1"
  for entry in ./* ./.[!.]* ./..?*; do
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    name=\${entry#./}
    if reserved_name "$name"; then continue; fi
    set_aside "$entry" "$dest" || return 1
  done
}

install_entries() {
  src="$1"
  for entry in "$src"/* "$src"/.[!.]* "$src"/..?*; do
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    name=\${entry##*/}
    if reserved_name "$name"; then continue; fi
    if [ "$seed" = yes ]; then
      # BusyBox mv -n follows a dangling target link and silently skips an occupied name.
      if [ -e "./$name" ] || [ -L "./$name" ]; then return 1; fi
      mv -nT -- "$entry" "./$name" || return 1
      if [ -e "$entry" ] || [ -L "$entry" ]; then return 1; fi
    else
      mv -- "$entry" ./ || return 1
    fi
  done
}

publish_volume() {
  id="$1"
  stage=".lando-import-$id"
  replaced=".lando-replaced-$id"
  installing=".lando-installing-$id"
  seed=no
  if owns_seed_stage "$id"; then seed=yes; fi
  if [ "$2" = seed ] && [ "$seed" != yes ]; then exit ${VOLUME_SEED_REFUSED_EXIT}; fi
  if [ ! -d "$stage" ]; then
    if [ -d "$replaced" ]; then
      rm -f "$installing" || return 1
      return 0
    fi
    printf '%s\\n' "volume publication staging for $id is missing" >&2
    return 1
  fi
  owner=$(stat -c '%u:%g' "$stage") || return 1
  mode=$(stat -c '%a' "$stage") || return 1
  if [ "$2" = seed ]; then
    ${requireEmptySeedRoot(true)}
    mkdir "$replaced" || exit ${VOLUME_SEED_REFUSED_EXIT}
  elif [ ! -d "$replaced" ]; then
    mkdir "$replaced" || return 1
  fi
  if [ ! -e "$installing" ]; then
    if [ "$seed" = no ]; then evacuate_entries "$replaced" || return 1; fi
    : > "$installing" || return 1
    sync || return 1
  fi
  install_entries "$stage" || return 1
  chown "$owner" . || return 1
  chmod "$mode" . || return 1
  rm -rf "$stage" || return 1
  rm -f "$installing" || return 1
}`;

/**
 * Moves root entries that occupy a still-staged name into the replaced directory. Each
 * install is one rename inside the volume, so a name still in staging was never installed
 * and its occupant cannot be snapshot data.
 */
const clearOccupiedNamesFunction = `
clear_occupied_names() {
  src="$1"
  for entry in "$src"/* "$src"/.[!.]* "$src"/..?*; do
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    name=\${entry##*/}
    if reserved_name "$name"; then continue; fi
    [ -e "./$name" ] || [ -L "./$name" ] || continue
    set_aside "./$name" "$2" || return 1
  done
}`;

/**
 * Finishes or discards leftovers of earlier transactions. Staging without a replaced
 * directory never committed, so it is removed. Both together mean the commit point was
 * crossed and publication is resumed, then the old copy disposed. A replaced directory
 * or an installing marker alone means the new contents are installed, because publication
 * removes staging before the marker.
 */
const reconcileFunction = `${clearOccupiedNamesFunction}

reconcile_volume() {
  reconcile_verdict="nothing-to-do"
  for entry in .lando-import-*; do
    [ -d "$entry" ] || continue
    id=\${entry#.lando-import-}
    if [ -d ".lando-replaced-$id" ]; then
      if [ -e ".lando-installing-$id" ] && ! owns_seed_stage "$id"; then
        clear_occupied_names "$entry" ".lando-replaced-$id" || return 1
      fi
      publish_volume "$id" || return 1
      rm -rf ".lando-replaced-$id" || return 1
      reconcile_verdict="finished-swap"
    else
      rm -rf "$entry" || return 1
      if [ "$reconcile_verdict" = "nothing-to-do" ]; then
        reconcile_verdict="discarded-staging"
      fi
    fi
  done
  for entry in .lando-replaced-*; do
    [ -d "$entry" ] || continue
    id=\${entry#.lando-replaced-}
    if [ -d ".lando-import-$id" ]; then continue; fi
    rm -rf "$entry" || return 1
    reconcile_verdict="finished-swap"
  done
  for entry in .lando-installing-*; do
    [ -e "$entry" ] || continue
    id=\${entry#.lando-installing-}
    if [ -d ".lando-import-$id" ] || [ -d ".lando-replaced-$id" ]; then continue; fi
    rm -f "$entry" || return 1
    if [ "$reconcile_verdict" = "nothing-to-do" ]; then
      reconcile_verdict="finished-swap"
    fi
  done
  if [ "$reconcile_verdict" != "nothing-to-do" ]; then
    sync || return 1
  fi
}`;

export const scaffolding = `${publishFunction}\n${reconcileFunction}`;
