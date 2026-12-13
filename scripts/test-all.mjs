// Runs every test suite of the packages at once: the root vitest run (every package's vitest config as a project, see
// vitest.config.ts) and, beside it, the scripts, pi-tui and coding-agent node:test suites. One after another they took the
// sum of their times; side by side the run takes about as long as vitest. Arguments go to vitest. The node:test suites'
// output is printed after vitest's, each under its name.

import { spawn } from "node:child_process";
import { globSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");

const schedule = join(root, ".github/ci/test-schedule.mjs");
const suites = [
	{ name: "scripts", cwd: root, args: ["--", ...globSync(["scripts/*.test.mjs", "scripts/*.test.ts"], { cwd: root })] },
	{ name: "pi-coding-agent", cwd: join(root, "packages/coding-agent"), args: ["--", "test/ordinary-request-evidence.node.ts"] },
	{
		name: "pi-tui",
		cwd: join(root, "packages/tui"),
		args: ["--test-reporter=dot", "--test-reporter-destination=stdout", "--", ...globSync("test/*.test.ts", { cwd: join(root, "packages/tui") })],
	},
];

const buffered = suites.map(({ name, cwd, args }) => {
	const output = [];
	const child = spawn(process.execPath, [schedule, "node-test", ...args], { cwd, stdio: ["ignore", "pipe", "pipe"] });
	child.stdout.on("data", (chunk) => output.push(chunk));
	child.stderr.on("data", (chunk) => output.push(chunk));
	return { name, output, code: exitCode(child) };
});

const vitest = spawn(
	process.execPath,
	[schedule, "vitest", ...process.argv.slice(2)],
	{ cwd: root, stdio: "inherit" },
);
let failed = (await exitCode(vitest)) !== 0;

for (const { name, output, code } of buffered) {
	const status = await code;
	process.stdout.write(`\n${name} (node:test): ${status === 0 ? "passed" : "FAILED"}\n`);
	process.stdout.write(Buffer.concat(output));
	if (status !== 0) failed = true;
}
process.exitCode = failed ? 1 : 0;

/** The exit code of `child` once it ended (1 when a signal ended it). */
function exitCode(child) {
	return new Promise((resolve) => child.on("close", (code) => resolve(code ?? 1)));
}
