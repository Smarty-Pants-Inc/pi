#!/usr/bin/env bash
set -euo pipefail

schedule=per-change
case "${1:-}" in
	per-change|nightly) schedule="$1"; shift ;;
esac

# Isolate user resources, credentials, temporary files, and tool configuration.
scripts_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/scripts" && pwd -P)"
temp_parent="${TMPDIR:-/tmp}"
temp_parent="${temp_parent%/}"
test_root="$(mktemp -d "$temp_parent/pi-test.XXXXXX")"
git_askpass="$(type -P false)"
readonly scripts_dir temp_parent test_root git_askpass

mkdir -p "$test_root/home/.config" "$test_root/tmp" "$test_root/cache/npm"
# Mark the generated root so cleanup can verify ownership before deleting it.
touch "$test_root/.pi-test-owned" "$test_root/npm-userconfig" "$test_root/npm-globalconfig"

# Only remove the marked directory created above, never an unverified path.
cleanup() {
	local status=$?
	trap - EXIT

	case "$test_root" in
		"$temp_parent"/pi-test.*)
			if [[ -d "$test_root" && ! -L "$test_root" && -f "$test_root/.pi-test-owned" ]]; then
				# A worker may have kept a session here or died mid-write. Never fall back to rm on error.
				if ! env -i "${test_env[@]}" node -e 'require(process.argv[1]).cleanupTestTree(process.argv[2])' \
					"$scripts_dir/coding-agent-test-traces.ts" "$test_root"; then
					[[ $status -ne 0 ]] || status=1
				fi
			else
				printf "Refusing to remove unverified test directory: %s\n" "$test_root" >&2
				[[ $status -ne 0 ]] || status=1
			fi
			;;
		*)
			printf "Refusing to remove unexpected test directory: %s\n" "$test_root" >&2
			[[ $status -ne 0 ]] || status=1
			;;
	esac

	exit "$status"
}
trap cleanup EXIT

# Start from an empty environment and allow only required platform and test settings.
test_env=(
	"PATH=$PATH"
	"PWD=$PWD"
	"HOME=$test_root/home"
	"USERPROFILE=$test_root/home"
	"TMPDIR=$test_root/tmp"
	"TMP=$test_root/tmp"
	"TEMP=$test_root/tmp"
	"XDG_CONFIG_HOME=$test_root/home/.config"
	"XDG_CACHE_HOME=$test_root/cache"
	"LANG=C"
	"LC_ALL=C"
	"TZ=UTC"
	"GIT_CONFIG_NOSYSTEM=1"
	"GIT_CONFIG_GLOBAL=/dev/null"
	"GIT_TERMINAL_PROMPT=0"
	"GIT_ASKPASS=$git_askpass"
	"GIT_EDITOR=true"
	"GIT_SEQUENCE_EDITOR=true"
	"NPM_CONFIG_USERCONFIG=$test_root/npm-userconfig"
	"NPM_CONFIG_GLOBALCONFIG=$test_root/npm-globalconfig"
	"NPM_CONFIG_CACHE=$test_root/cache/npm"
	"PI_TEST_SCHEDULE=$schedule"
	"PI_NO_LOCAL_LLM=1"
	"AWS_EC2_METADATA_DISABLED=true"
)

[[ -z "${PI_TEST_TRACE_DIR:-}" ]] || test_env+=("PI_TEST_TRACE_DIR=$PI_TEST_TRACE_DIR")

# Native Windows needs these inherited values to launch child processes.
for name in SystemRoot SYSTEMROOT WINDIR COMSPEC PATHEXT; do
	value="${!name-}"
	[[ -z "$value" ]] || test_env+=("$name=$value")
done

# Trust extra certificates of proxies that inspect HTTPS (corporate proxies, sandboxes).
# Network tests fail with self-signed certificate errors without it.
value="${NODE_EXTRA_CA_CERTS-}"
[[ -z "$value" ]] || test_env+=("NODE_EXTRA_CA_CERTS=$value")

# The pi-env tests build their daemon with cargo, whose toolchains live under the real home.
test_env+=("RUSTUP_HOME=${RUSTUP_HOME:-$HOME/.rustup}" "CARGO_HOME=${CARGO_HOME:-$HOME/.cargo}")
[[ -z "${RUSTUP_TOOLCHAIN:-}" ]] || test_env+=("RUSTUP_TOOLCHAIN=$RUSTUP_TOOLCHAIN")

# Preserve CI detection only for runner behavior and test reporting.
for name in CI GITHUB_ACTIONS; do
	value="${!name-}"
	[[ -z "$value" ]] || test_env+=("$name=$value")
done

echo "Running $schedule tests without API keys in isolated home: $test_root/home"
if [[ "$schedule" == nightly ]]; then
	# The nightly export-heap file opts in to its two bounded child-process checks.
	test_env+=("PI_HEAVY_TESTS=1")
	[[ $# -gt 0 ]] || set -- node .github/ci/test-schedule.mjs nightly
else
	[[ $# -gt 0 ]] || set -- npm test
fi
env -i "${test_env[@]}" "$@"
