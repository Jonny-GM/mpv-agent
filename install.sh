#!/usr/bin/env bash
set -euo pipefail

repository="Jonny-GM/mpv-agent"
ref="${MPV_AGENT_REF:-v1.0.1}"
config_dir="${MPV_CONFIG_DIR:-}"

usage() {
  printf 'Usage: install.sh [--ref <tag-or-branch>] [--config-dir <path>]\n'
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --ref)
      [ "$#" -ge 2 ] || { usage >&2; exit 2; }
      ref="$2"
      shift 2
      ;;
    --config-dir)
      [ "$#" -ge 2 ] || { usage >&2; exit 2; }
      config_dir="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      printf 'Unknown option: %s\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

case "$ref" in
  *[!A-Za-z0-9._-]*|'')
    printf 'Ref must contain only letters, numbers, dot, underscore, or hyphen.\n' >&2
    exit 2
    ;;
esac

command -v node >/dev/null 2>&1 || { printf 'Node.js 20 or newer is required.\n' >&2; exit 1; }
command -v tar >/dev/null 2>&1 || { printf 'tar is required.\n' >&2; exit 1; }

case "$(uname -s)" in
  Darwin) default_root="$HOME/Library/Application Support/mpv-agent" ;;
  Linux) default_root="${XDG_DATA_HOME:-$HOME/.local/share}/mpv-agent" ;;
  *) printf 'install.sh supports Linux and macOS.\n' >&2; exit 1 ;;
esac
install_root="${MPV_AGENT_INSTALL_ROOT:-$default_root}"

temporary_dir="$(mktemp -d "${TMPDIR:-/tmp}/mpv-agent-install.XXXXXX")"
trap 'rm -rf "$temporary_dir"' EXIT
archive="$temporary_dir/mpv-agent.tar.gz"

if [ -n "${MPV_AGENT_ARCHIVE:-}" ]; then
  cp "$MPV_AGENT_ARCHIVE" "$archive"
else
  command -v curl >/dev/null 2>&1 || { printf 'curl is required to download mpv-agent.\n' >&2; exit 1; }
  curl_args=(--fail --location --silent --show-error)
  if [ -n "${GITHUB_TOKEN:-}" ]; then
    curl_args+=(--header "Authorization: Bearer $GITHUB_TOKEN")
  fi
  curl "${curl_args[@]}" \
    "https://codeload.github.com/$repository/tar.gz/$ref" \
    --output "$archive"
fi

if command -v sha256sum >/dev/null 2>&1; then
  archive_hash="$(sha256sum "$archive" | awk '{print $1}')"
elif command -v shasum >/dev/null 2>&1; then
  archive_hash="$(shasum -a 256 "$archive" | awk '{print $1}')"
else
  printf 'sha256sum or shasum is required.\n' >&2
  exit 1
fi

snapshot="$install_root/snapshots/${archive_hash:0:16}"
if [ ! -d "$snapshot" ]; then
  extracted="$temporary_dir/extracted"
  mkdir -p "$extracted"
  tar -xzf "$archive" -C "$extracted"
  source_dir=""
  directory_count=0
  for entry in "$extracted"/*; do
    [ -d "$entry" ] || continue
    source_dir="$entry"
    directory_count=$((directory_count + 1))
  done
  if [ "$directory_count" != "1" ] || [ -z "$source_dir" ]; then
    printf 'Downloaded archive must contain exactly one top-level directory.\n' >&2
    exit 1
  fi
  for required in package.json mpv-agent.lua scripts/setup.js bin/mpv-agent.js script-opts/mpv-agent.conf; do
    if [ ! -f "$source_dir/$required" ]; then
      printf 'Downloaded archive is missing %s.\n' "$required" >&2
      exit 1
    fi
  done
  mkdir -p "$install_root/snapshots"
  mv "$source_dir" "$snapshot"
fi

for required in package.json mpv-agent.lua scripts/setup.js bin/mpv-agent.js script-opts/mpv-agent.conf; do
  if [ ! -f "$snapshot/$required" ]; then
    printf 'Managed snapshot is incomplete: missing %s.\n' "$required" >&2
    exit 1
  fi
done

setup_args=("$snapshot/scripts/setup.js" install)
if [ -n "$config_dir" ]; then
  setup_args+=(--config-dir "$config_dir")
fi
node "${setup_args[@]}"

printf '\nManaged snapshot: %s\n' "$snapshot"
printf 'Run diagnostics: node %q doctor' "$snapshot/scripts/setup.js"
if [ -n "$config_dir" ]; then
  printf ' --config-dir %q' "$config_dir"
fi
printf '\n'
