#!/usr/bin/env bash
# Runs one of CI's test suites, each a part of the root vitest run (vitest.config.ts): coding-agent, durable or chord
# (that package's projects), or other (the scripts' and pi-tui's node:test suites and every other project, so new
# packages are tested without editing the workflow).
set -euo pipefail

suite="${1:?usage: scripts/test-suite.sh <coding-agent|durable|chord|other>}"
vitest=(node .github/ci/test-schedule.mjs vitest)
case "$suite" in
	coding-agent)
		(cd packages/coding-agent && node ../../.github/ci/test-schedule.mjs node-test -- test/ordinary-request-evidence.node.ts)
		exec "${vitest[@]}" --project @earendil-works/pi-coding-agent ;;
	durable) exec "${vitest[@]}" --project @earendil-works/pi-durable --project "durable-*" ;;
	chord) exec "${vitest[@]}" --project @earendil-works/chord ;;
	other) ;;
	*)
		echo "unknown suite: $suite" >&2
		exit 2
		;;
esac
# Every project the other suites do not run (names have no spaces).
projects=$(node node_modules/vitest/dist/cli.js list --filesOnly --json | node -e '
	let input = "";
	process.stdin.on("data", (chunk) => (input += chunk)).on("end", () => {
		const taken = /^(@earendil-works\/(pi-coding-agent|pi-durable|chord)|durable-.*)$/;
		const names = new Set(JSON.parse(input).map((file) => file.projectName));
		for (const name of names) if (!taken.test(name)) console.log(`--project=${name}`);
	});
')
npm run test:scripts
npm run test --workspace packages/tui
# shellcheck disable=SC2086
"${vitest[@]}" $projects
