#!/bin/sh
# BrowserBridge uninstaller.
#
# Removes everything the `.pkg` installer puts on disk and unloads any
# LaunchDaemon / LaunchAgent it registered. Safe to re-run; missing files
# are skipped.
#
# Usage:
#   sudo /Applications/OpenCLIApp.app/Contents/Resources/uninstall.sh
#       [--restore-cli-backup] [--remove-skills] [--skip-app-kill]
#
# `--restore-cli-backup` opts in to restoring an earlier `/usr/local/bin/opencli`
# from `/Library/Application Support/BrowserBridge/cli-backups/` (i.e., the
# foreign `opencli` the .pkg backed up at install time). The default is to
# remove the managed shim and leave the backup directory untouched so the
# user can pick the version they want to bring back — auto-restore would
# silently downgrade anyone who installed a newer OpenCLI globally after
# our pkg landed.
#
# `--remove-skills` opts in to deleting the OpenCLI skills that the in-app
# "Install Skills" button copied into `~/.claude/skills/opencli-*` and
# `~/.agents/skills/opencli-*`. Each directory has to carry the marker
# `.opencli-managed.json` to be eligible — that's the same marker the
# installer wrote so the uninstaller never touches a skill the user
# wrote themselves. Off by default because skills can still be useful to
# Claude / Agents loaders even after BrowserBridge is gone.
#
# Exit codes:
#   0  uninstall succeeded
#   1  must be run as root
#   2  another error during teardown

set -u
trap '' PIPE

APP_NAME="OpenCLIApp"
SUPPORT_NAME="BrowserBridge"
APP_PATH="/Applications/${APP_NAME}.app"
LEGACY_APP_PATH="/Applications/BrowserBridge.app"
CLI_PATH="/usr/local/bin/opencli"
SUPPORT_DIR_SYSTEM="/Library/Application Support/${SUPPORT_NAME}"
LOGS_SYSTEM="/Library/Logs/${SUPPORT_NAME}KeepAwake.log"
KEEP_AWAKE_HELPER="/Library/PrivilegedHelperTools/com.opencli.browserbridge.keepawake"
KEEP_AWAKE_PLIST="/Library/LaunchDaemons/com.opencli.browserbridge.keepawake.plist"
SHIM_MARKER="OPENCLIAPP_MANAGED_SHIM"
LEGACY_SHIM_MARKER="BROWSERBRIDGE_MANAGED_SHIM"
CLI_BACKUP_DIR="${SUPPORT_DIR_SYSTEM}/cli-backups"

RESTORE_BACKUP=0
REMOVE_SKILLS=0
SKIP_APP_KILL=0
for arg in "$@"; do
  case "${arg}" in
    --restore-cli-backup) RESTORE_BACKUP=1 ;;
    --remove-skills) REMOVE_SKILLS=1 ;;
    --skip-app-kill) SKIP_APP_KILL=1 ;;
    -h | --help)
      sed -n '2,31p' "$0"
      exit 0
      ;;
    *)
      echo "uninstall.sh: unknown flag ${arg}" >&2
      exit 2
      ;;
  esac
done

if [ "$(id -u)" -ne 0 ]; then
  echo "uninstall.sh must be run as root. Re-run with:" >&2
  echo "  sudo \"${APP_PATH}/Contents/Resources/uninstall.sh\"" >&2
  exit 1
fi

step() {
  printf "  • %s\n" "$1"
}

is_safe_real_dir() {
  [ -d "$1" ] && [ ! -L "$1" ]
}

echo "Uninstalling ${APP_NAME}…"

# 0. Stop any running app process (unless invoked in-app, where OpenCLIApp exits
#    gracefully once osascript returns) and stop the bundled OpenCLI daemon.
if [ "${SKIP_APP_KILL}" -eq 0 ]; then
  pkill -x opencli-app 2>/dev/null || true
fi
if command -v curl >/dev/null 2>&1; then
  curl -sS --max-time 2 -H "X-OpenCLI: 1" -X POST "http://127.0.0.1:19825/shutdown" >/dev/null 2>&1 || true
fi

# 1. Stop and remove the keep-awake LaunchDaemon (root-owned).
if [ -f "${KEEP_AWAKE_PLIST}" ]; then
  step "Stopping keep-awake LaunchDaemon"
  launchctl bootout system "${KEEP_AWAKE_PLIST}" 2>/dev/null || true
  launchctl disable "system/com.opencli.browserbridge.keepawake" 2>/dev/null || true
  rm -f "${KEEP_AWAKE_PLIST}"
fi
if [ -f "${KEEP_AWAKE_HELPER}" ]; then
  step "Removing keep-awake helper binary"
  rm -f "${KEEP_AWAKE_HELPER}"
fi

# 2. Reset pmset disablesleep if the helper had it on. Best-effort: only
#    when our state file reports we set it; we don't want to clobber a
#    different tool's sleep policy.
KEEP_AWAKE_STATE="${SUPPORT_DIR_SYSTEM}/keep-awake-state.json"
if [ -f "${KEEP_AWAKE_STATE}" ] && grep -q '"enabled":[[:space:]]*true' "${KEEP_AWAKE_STATE}" 2>/dev/null; then
  step "Restoring pmset disablesleep to 0"
  /usr/bin/pmset -a disablesleep 0 2>/dev/null || true
fi

# 3. Stop and remove the per-user Launch at Login agents.
LOGIN_LABEL="com.opencli.browserbridge.login"
for home in /Users/*; do
  is_safe_real_dir "${home}" || continue
  name="$(basename "${home}")"
  case "${name}" in .* | Shared | Guest) continue ;; esac
  if ! is_safe_real_dir "${home}/Library"; then
    continue
  fi
  if is_safe_real_dir "${home}/Library/LaunchAgents"; then
    plist="${home}/Library/LaunchAgents/${LOGIN_LABEL}.plist"
    if [ -f "${plist}" ] && [ ! -L "${plist}" ]; then
      uid="$(stat -f %u "${home}" 2>/dev/null || echo "")"
      if [ -n "${uid}" ]; then
        step "Stopping Launch at Login agent for ${name}"
        launchctl bootout "gui/${uid}" "${plist}" 2>/dev/null || true
      fi
      rm -f "${plist}"
    fi
  fi
  if is_safe_real_dir "${home}/Library/Application Support" && is_safe_real_dir "${home}/Library/Application Support/${SUPPORT_NAME}"; then
    rm -rf "${home}/Library/Application Support/${SUPPORT_NAME}"
  fi
  if is_safe_real_dir "${home}/Library/Logs" && is_safe_real_dir "${home}/Library/Logs/${SUPPORT_NAME}"; then
    rm -rf "${home}/Library/Logs/${SUPPORT_NAME}"
  fi
done

# 4. Remove the managed /usr/local/bin/opencli, leaving a foreign one alone.
#    Default: don't auto-restore the backup — a backup from install time may
#    be older than whatever the user picked up via `npm install -g
#    @jackwener/opencli@latest` afterwards, and silently downgrading is
#    worse than leaving the PATH empty for a few seconds. `--restore-cli-backup`
#    opts in.
RESTORED_FROM_BACKUP=0
if [ -f "${CLI_PATH}" ] || [ -L "${CLI_PATH}" ]; then
  if [ -f "${CLI_PATH}" ] && grep -qE "${SHIM_MARKER}|${LEGACY_SHIM_MARKER}" "${CLI_PATH}" 2>/dev/null; then
    if [ "${RESTORE_BACKUP}" -eq 1 ] && is_safe_real_dir "${CLI_BACKUP_DIR}"; then
      # shellcheck disable=SC2012
      latest="$(ls -t "${CLI_BACKUP_DIR}"/opencli.*.bak 2>/dev/null | head -n 1 || true)"
      if [ -n "${latest}" ] && { [ -L "${latest}" ] || [ -e "${latest}" ]; }; then
        step "Restoring previous opencli from ${latest}"
        rm -f "${CLI_PATH}"
        cp -pP "${latest}" "${CLI_PATH}"
        RESTORED_FROM_BACKUP=1
      else
        step "--restore-cli-backup set but no backup found in ${CLI_BACKUP_DIR}; removing managed opencli shim"
        rm -f "${CLI_PATH}"
      fi
    else
      step "Removing managed opencli shim"
      rm -f "${CLI_PATH}"
    fi
  else
    step "Leaving foreign /usr/local/bin/opencli in place (does not carry OpenCLIApp marker)"
  fi
elif [ "${RESTORE_BACKUP}" -eq 1 ] && is_safe_real_dir "${CLI_BACKUP_DIR}"; then
  # Allow --restore-cli-backup to work even if /usr/local/bin/opencli was already removed
  # (e.g. on a second run of uninstall.sh).
  # shellcheck disable=SC2012
  latest="$(ls -t "${CLI_BACKUP_DIR}"/opencli.*.bak 2>/dev/null | head -n 1 || true)"
  if [ -n "${latest}" ] && { [ -L "${latest}" ] || [ -e "${latest}" ]; }; then
    step "Restoring previous opencli from ${latest}"
    cp -pP "${latest}" "${CLI_PATH}"
    RESTORED_FROM_BACKUP=1
  else
    step "--restore-cli-backup set but no backup found in ${CLI_BACKUP_DIR}"
  fi
fi

# Preserve pre-install CLI backups unless --restore-cli-backup restored one,
# regardless of whether /usr/local/bin/opencli was present, foreign, or already removed.
KEEP_CLI_BACKUPS=0
if [ "${RESTORE_BACKUP}" -eq 0 ] && is_safe_real_dir "${CLI_BACKUP_DIR}" && [ -n "$(ls -A "${CLI_BACKUP_DIR}" 2>/dev/null || true)" ]; then
  KEEP_CLI_BACKUPS=1
  step "Pre-install backups preserved at ${CLI_BACKUP_DIR} (restore manually or re-run with --restore-cli-backup)"
elif [ "${RESTORE_BACKUP}" -eq 1 ] && [ "${RESTORED_FROM_BACKUP}" -eq 0 ] && is_safe_real_dir "${CLI_BACKUP_DIR}" && [ -n "$(ls -A "${CLI_BACKUP_DIR}" 2>/dev/null || true)" ]; then
  KEEP_CLI_BACKUPS=1
fi

# 5. Remove system support directory + helper log (preserving cli-backups when
#    backups exist and --restore-cli-backup was not requested).
if is_safe_real_dir "${SUPPORT_DIR_SYSTEM}"; then
  if [ "${KEEP_CLI_BACKUPS}" -eq 1 ]; then
    step "Cleaning ${SUPPORT_DIR_SYSTEM} (keeping ${CLI_BACKUP_DIR})"
    for entry in "${SUPPORT_DIR_SYSTEM}"/* "${SUPPORT_DIR_SYSTEM}"/.[!.]* "${SUPPORT_DIR_SYSTEM}"/..?*; do
      [ -e "${entry}" ] || [ -L "${entry}" ] || continue
      if [ "${entry}" = "${CLI_BACKUP_DIR}" ]; then
        continue
      fi
      rm -rf "${entry}"
    done
  else
    step "Removing ${SUPPORT_DIR_SYSTEM}"
    rm -rf "${SUPPORT_DIR_SYSTEM}"
  fi
fi
if [ -f "${LOGS_SYSTEM}" ]; then
  step "Removing ${LOGS_SYSTEM}"
  rm -f "${LOGS_SYSTEM}"
fi

# 6. Optionally remove the OpenCLI skills written into Claude / Agents.
#    Walk every home dir, only delete a `<root>/opencli-*` directory if it
#    carries the `.opencli-managed.json` marker the installer wrote. Skills
#    a user wrote themselves — even under the same opencli-* name — never
#    have that marker and are left alone.
if [ "${REMOVE_SKILLS}" -eq 1 ]; then
  for home in /Users/*; do
    is_safe_real_dir "${home}" || continue
    name="$(basename "${home}")"
    case "${name}" in .* | Shared | Guest) continue ;; esac
    for agent_parent in ".claude" ".agents"; do
      is_safe_real_dir "${home}/${agent_parent}" || continue
      skill_root="${home}/${agent_parent}/skills"
      is_safe_real_dir "${skill_root}" || continue
      for skill_dir in "${skill_root}"/opencli-*; do
        is_safe_real_dir "${skill_dir}" || continue
        if [ -f "${skill_dir}/.opencli-managed.json" ] && [ ! -L "${skill_dir}/.opencli-managed.json" ]; then
          step "Removing $(basename "${skill_dir}") from ${skill_root}"
          rm -rf "${skill_dir}"
        fi
      done
    done
  done
fi

# 7. Drop the pkg receipt so a future reinstall starts from a clean slate
#    (without this, `pkgutil --pkg-info com.opencli.browserbridge` still
#    reports a stale install record).
if /usr/sbin/pkgutil --pkg-info com.opencli.browserbridge >/dev/null 2>&1; then
  step "Forgetting pkg receipt com.opencli.browserbridge"
  /usr/sbin/pkgutil --forget com.opencli.browserbridge >/dev/null 2>&1 || true
fi

# 8. Finally remove the app bundle itself. Do this last so the user can
#    still re-read this script if something failed earlier.
if [ -d "${APP_PATH}" ]; then
  step "Removing ${APP_PATH}"
  rm -rf "${APP_PATH}"
fi
if [ -d "${LEGACY_APP_PATH}" ]; then
  step "Removing legacy ${LEGACY_APP_PATH}"
  rm -rf "${LEGACY_APP_PATH}"
fi

echo "${APP_NAME} has been uninstalled."
