#!/usr/bin/env bash
# Reset local Boundary Desktop state so the next launch behaves like a fresh install.
# macOS-oriented (Application Support / Logs / Preferences). Does not touch Docker Desktop.
#
# Usage:
#   ./scripts/reset-boundary-dev-state.sh --yes
#   ./scripts/reset-boundary-dev-state.sh --yes --keep-machine
#   BOUNDARY_RESET_CONFIRM=1 ./scripts/reset-boundary-dev-state.sh
#
# Package scripts:
#   bun run reset:dev-state -- --yes
#   bun run dev:fresh          # wipe (incl. boundary machine) then dev with no-Docker emulate
#   bun run dev:local-stack    # sibling ../assistant; resets blocked while its env is set
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CONFIRM="${BOUNDARY_RESET_CONFIRM:-0}"
KEEP_MACHINE=0
YES=0
# A checkout can name other builds to reset: a file <name>.sh here adds the option --<name>. The
# folder is absent from the public tree. Each file sets APP_NAME, APP_ID and INSTANCE.
BUILDS_DIR="${ROOT}/private/reset-builds"
BUILD_FILE=""

usage() {
  cat <<'EOF'
Reset Boundary Desktop local state for fresh-install testing.

Options:
  --yes              Required unless BOUNDARY_RESET_CONFIRM=1
  --keep-machine     Do not stop/remove the build's Podman machine
  --machine          Force remove the build's Podman machine (default)
  -h, --help         Show this help

Environment:
  BOUNDARY_RESET_CONFIRM=1   Same as --yes
  BOUNDARY_APP_NAME          The build's app name (default Boundary); names its folders
  BOUNDARY_APP_ID            The build's bundle id (default com.boundary.desktop)
  BOUNDARY_INSTANCE          The build's Podman machine (default boundary)
  These are the variables a build is made with, and each one set wins
  over a build file's.

Blocked when Boundary would run against a local assistant stack: when
BOUNDARY_ASSISTANT_ROOT or the stored assistantRootOverride names a stack other
than the managed install. BOUNDARY_LOCAL_STACK=1 on its own does not block.
EOF
  local f
  for f in "${BUILDS_DIR}"/*.sh; do
    [[ -f "${f}" ]] || continue
    printf '\n  --%-16s Reset the build named in %s\n' "$(basename "${f}" .sh)" "${f#"${ROOT}/"}"
  done
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --yes|-y) YES=1 ;;
    --keep-machine) KEEP_MACHINE=1 ;;
    --machine) KEEP_MACHINE=0 ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      if [[ "$1" =~ ^--[a-z]+$ && -f "${BUILDS_DIR}/${1#--}.sh" ]]; then
        BUILD_FILE="${BUILDS_DIR}/${1#--}.sh"
      else
        echo "Unknown option: $1" >&2
        usage >&2
        exit 2
      fi
      ;;
  esac
  shift
done

if [[ "${CONFIRM}" == "1" ]]; then
  YES=1
fi

# BEGIN build_identity
# Same names as src/shared/buildIdentity.ts. A build's app name names its userData, log and
# cache folders, its bundle id names its preferences file, and its instance names its Podman
# machine. $1 is a file naming another build, or empty for the default one. A name the file leaves
# out stays empty and is refused, so a reset can't fall back to the default build's folders.
# Sets APP_NAME, APP_ID and INSTANCE, or prints why a name is unsafe and returns 1.
build_identity() {
  if [[ -n "$1" ]]; then
    APP_NAME=""; APP_ID=""; INSTANCE=""
    # shellcheck source=/dev/null
    source "$1" || return 1
  else
    APP_NAME="Boundary"; APP_ID="com.boundary.desktop"; INSTANCE="boundary"
  fi
  APP_NAME="${BOUNDARY_APP_NAME:-${APP_NAME}}"
  APP_ID="${BOUNDARY_APP_ID:-${APP_ID}}"
  INSTANCE="${BOUNDARY_INSTANCE:-${INSTANCE}}"
  # These become paths handed to rm -rf, so refuse anything that could leave ~/Library.
  local v
  for v in "${APP_NAME}" "${APP_ID}"; do
    if [[ "${v}" == *"/"* || "${v}" == "." || "${v}" == ".." || "${v}" =~ ^[[:space:]]*$ ]]; then
      echo "Refusing to reset: unsafe app name or id '${v}'." >&2
      return 1
    fi
  done
  if [[ ! "${INSTANCE}" =~ ^[A-Za-z0-9][A-Za-z0-9_-]*$ ]]; then
    echo "Refusing to reset: unsafe instance name '${INSTANCE}'." >&2
    return 1
  fi
}
# END build_identity

build_identity "${BUILD_FILE}" || exit 1

if [[ "${YES}" != "1" ]]; then
  echo "Refusing to wipe without --yes (or BOUNDARY_RESET_CONFIRM=1)." >&2
  echo "This deletes ~/Library/Application Support/${APP_NAME} and related logs/prefs." >&2
  exit 1
fi

SUPPORT="${HOME}/Library/Application Support/${APP_NAME}"

# BEGIN local_stack_root
# Same rule as stackMode() in src/main/services/assistant/localStackMode.ts: the stack is
# local when BOUNDARY_ASSISTANT_ROOT (or, if unset, the stored assistantRootOverride) names
# a root other than the managed install. BOUNDARY_LOCAL_STACK=1 alone leaves it managed.
# Prints the local root, or nothing for the managed stack.
canonical_dir() {
  local p="$1"
  if [[ -d "${p}" ]]; then (cd "${p}" && pwd -P); return; fi
  # path.resolve: absolute, no trailing slash.
  [[ "${p}" == /* ]] || p="${PWD}/${p}"
  while [[ "${p}" == */ && "${p}" != "/" ]]; do p="${p%/}"; done
  printf '%s\n' "${p}"
}
trim() {
  local v="$1"
  v="${v#"${v%%[![:space:]]*}"}"
  printf '%s' "${v%"${v##*[![:space:]]}"}"
}
local_stack_root() {
  local raw managed store="${SUPPORT}/assistant-stack.json"
  raw="$(trim "${BOUNDARY_ASSISTANT_ROOT:-}")"
  if [[ -z "${raw}" && -f "${store}" ]]; then
    raw="$(trim "$(plutil -extract assistantRootOverride raw -o - "${store}" 2>/dev/null || true)")"
  fi
  [[ -n "${raw}" ]] || return 0
  managed="$(canonical_dir "${SUPPORT}/assistant-stack/project")"
  raw="$(canonical_dir "${raw}")"
  [[ "${raw}" == "${managed}" ]] || printf '%s\n' "${raw}"
}
# END local_stack_root

# Never wipe while pointed at a local sovereign-agent-stack checkout.
LOCAL_ROOT="$(local_stack_root)"
if [[ -n "${LOCAL_ROOT}" ]]; then
  echo "Refusing to reset: Boundary is set to use a local assistant stack at ${LOCAL_ROOT}." >&2
  echo "  BOUNDARY_ASSISTANT_ROOT=${BOUNDARY_ASSISTANT_ROOT:-unset}" >&2
  echo "Unset it and clear assistantRootOverride in assistant-stack.json (and do not use bun run dev:local-stack)" >&2
  echo "before reset:dev-state / dev:fresh." >&2
  exit 1
fi

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "This reset script currently supports macOS only." >&2
  exit 1
fi

# Refuse if this build or forge looks active (best-effort).
RUNNING="electron-forge start|Electron\\.app.*boundary|${APP_NAME//./\\.}\\.app"
if pgrep -fl "${RUNNING}" >/dev/null 2>&1; then
  echo "${APP_NAME} or electron-forge appears to be running. Quit it first, then re-run." >&2
  pgrep -fl "${RUNNING}" 2>/dev/null || true
  exit 1
fi

LOGS="${HOME}/Library/Logs/${APP_NAME}"
PREFS="${HOME}/Library/Preferences/${APP_ID}.plist"
CACHE_A="${HOME}/Library/Caches/${APP_NAME}"
CACHE_B="${HOME}/Library/Caches/${APP_ID}"

ARCH="$(uname -m)"
case "${ARCH}" in
  arm64) FOLDER="darwin-arm64"; PROVIDER="libkrun" ;;
  x86_64) FOLDER="darwin-x64"; PROVIDER="applehv" ;;
  *) FOLDER=""; PROVIDER="" ;;
esac

remove_boundary_machine() {
  if [[ -z "${FOLDER}" ]]; then
    echo "Skipping Podman machine removal (unsupported arch: ${ARCH})."
    return 0
  fi
  local RT PODMAN CONF_DIR CONF
  RT="${ROOT}/resources/container-runtime/${FOLDER}"
  PODMAN="${RT}/bin/podman"
  if [[ ! -x "${PODMAN}" ]]; then
    echo "Bundled podman not found at ${PODMAN}; skipping machine removal."
    echo "Run ./scripts/fetch-container-runtime.sh if you need machine reset."
    return 0
  fi

  # Prefer existing Boundary conf; otherwise a temp conf so machine list/rm still works
  # after (or without) userData.
  local TMP_CONF_DIR=""
  if [[ -f "${SUPPORT}/container-runtime/containers.conf" ]]; then
    export CONTAINERS_CONF="${SUPPORT}/container-runtime/containers.conf"
  else
    TMP_CONF_DIR="$(mktemp -d "${TMPDIR:-/tmp}/boundary-reset-conf.XXXXXX")"
    CONF="${TMP_CONF_DIR}/containers.conf"
    cat > "${CONF}" <<EOF
# Temporary conf for reset-boundary-dev-state.sh
[engine]
helper_binaries_dir = ["${RT}/bin"]

[machine]
provider = "${PROVIDER}"
EOF
    export CONTAINERS_CONF="${CONF}"
  fi

  export PATH="${RT}/bin:${PATH}"
  echo "Stopping/removing Podman machine '${INSTANCE}' (if present)…"
  "${PODMAN}" machine stop "${INSTANCE}" >/dev/null 2>&1 || true
  if "${PODMAN}" machine rm -f "${INSTANCE}" >/dev/null 2>&1; then
    echo "Removed machine: ${INSTANCE}"
  else
    echo "No ${INSTANCE} machine to remove (or already gone)."
  fi
  if [[ -n "${TMP_CONF_DIR}" ]]; then
    rm -rf "${TMP_CONF_DIR}"
  fi
}

echo "Resetting ${APP_NAME} local state…"

if [[ "${KEEP_MACHINE}" -eq 0 ]]; then
  remove_boundary_machine
else
  echo "Keeping Podman machine '${INSTANCE}' (--keep-machine)."
fi

removed=0
for path in "${SUPPORT}" "${LOGS}" "${CACHE_A}" "${CACHE_B}"; do
  if [[ -e "${path}" ]]; then
    rm -rf "${path}"
    echo "Removed: ${path}"
    removed=1
  fi
done
if [[ -f "${PREFS}" ]]; then
  rm -f "${PREFS}"
  echo "Removed: ${PREFS}"
  removed=1
fi

if [[ "${removed}" -eq 0 ]]; then
  echo "Nothing to remove (already clean)."
else
  echo "Done. Next launch will provision like a fresh install."
fi

echo
echo "Suggested:"
echo "  BOUNDARY_EMULATE_NO_DOCKER=1 bun run dev"
echo "  # or: bun run dev:fresh"
