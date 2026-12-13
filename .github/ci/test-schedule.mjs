import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const slash = (path) => path.split(sep).join("/");
const nightly = new Set(readFileSync(resolve(root, ".github/ci/nightly-tests.txt"), "utf8").trim().split(/\r?\n/));
for (const file of nightly) {
	if (!file || !existsSync(resolve(root, file))) throw new Error(`Missing nightly test: ${file}`);
}
const [runner, ...args] = process.argv.slice(2);
const schedule = process.env.PI_TEST_SCHEDULE ?? "per-change";
if (!["per-change", "nightly"].includes(schedule)) throw new Error(`Unknown test schedule: ${schedule}`);
const commands = [];
const add = (cwd, command, argv) => commands.push({ cwd, command, argv });
const vitest = resolve(root, "node_modules/vitest/vitest.mjs");

if (runner === "vitest") {
	const prefix = process.cwd() === root ? "" : `${slash(relative(root, process.cwd()))}/`;
	const files = [...nightly].filter((file) => file.startsWith(prefix) && file.endsWith(".test.ts"));
	if (schedule === "nightly") {
		if (files.length) add(process.cwd(), process.execPath, [vitest, "--run", ...files.map((file) => file.slice(prefix.length)), ...args]);
	} else {
		// In a root run Vitest resolves each exclusion from the individual project's root.
		add(process.cwd(), process.execPath, [vitest, "--run", ...files.flatMap((file) => ["--exclude", slash(resolve(root, file))]), ...args]);
	}
} else if (runner === "node-test") {
	const divider = args.indexOf("--");
	if (divider < 0) throw new Error("Separate Node options and explicit test files with --");
	const files = args.slice(divider + 1).filter((file) => {
		const path = resolve(file);
		if (!existsSync(path)) throw new Error(`Missing Node test: ${file}`);
		return nightly.has(slash(relative(root, path))) === (schedule === "nightly");
	});
	if (files.length) add(process.cwd(), process.execPath, ["--test", ...args.slice(0, divider), ...files]);
} else if (runner === "nightly") {
	// Use exactly the manifest. Do not discover or rerun the rest of a package.
	const groups = new Map();
	for (const file of nightly) {
		let cwd = root;
		let kind;
		if (file.startsWith("packages/tui/") || file.endsWith(".node.ts") || file.endsWith(".test.mjs")) kind = "node";
		else if (file.endsWith(".py")) kind = "python";
		else if (file.startsWith("packages/") && file.endsWith(".test.ts")) {
			kind = "vitest";
			cwd = resolve(root, file.split("/").slice(0, 2).join("/"));
		} else throw new Error(`No nightly runner for ${file}`);
		const key = `${kind}:${cwd}`;
		if (!groups.has(key)) groups.set(key, { kind, cwd, files: [] });
		groups.get(key).files.push(slash(relative(cwd, resolve(root, file))));
	}
	for (const { kind, cwd, files } of groups.values()) {
		if (kind === "python") {
			for (const file of files) add(cwd, "python3", [file]);
		} else add(cwd, process.execPath, kind === "vitest" ? [vitest, "--run", ...files] : ["--test", ...files]);
	}
} else throw new Error(`Unknown test runner: ${runner}`);

// Run every command, so one red group cannot hide the groups after it.
let exitCode = 0;
for (const command of commands) {
	if (process.env.PI_TEST_LIST === "1") console.log(JSON.stringify(command));
	else {
		const result = spawnSync(command.command, command.argv, { cwd: command.cwd, stdio: "inherit" });
		if (result.error) throw result.error;
		const status = result.status ?? 1;
		console.error(`test-schedule: ${status === 0 ? "PASS" : `FAIL (${result.signal ?? status})`} ${slash(relative(root, command.cwd)) || "."}: ${command.argv.join(" ")}`);
		if (status !== 0 && exitCode === 0) exitCode = status;
	}
}
process.exit(exitCode);
