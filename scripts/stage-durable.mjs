// Extend only the Node host stage, after the ordinary coding-agent-only consumer passed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

const stage = resolve(process.argv[2]);
const consumer = join(stage, "node");
const name = "@earendil-works/pi-durable";
const { packages } = JSON.parse(readFileSync(join(stage, "SOURCE-AND-PACKAGES.json"), "utf8"));
const durable = packages.find((pkg) => pkg.name === name);
assert.ok(durable, "Missing staged pi-durable tarball");
const tarball = join(stage, durable.path);
const bytes = readFileSync(tarball);
assert.equal(createHash("sha256").update(bytes).digest("hex"), durable.sha256);

// An override alone does not install a package. Use the same file specifier as
// the other local workspaces and keep the consumer's existing dependency lock.
const manifestPath = join(consumer, "package.json");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const specifier = manifest.overrides[name];
assert.ok(specifier.startsWith("file:") && resolve(consumer, specifier.slice(5)) === tarball);
manifest.dependencies[name] = specifier;
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, "\t")}\n`);

// Stage offline from the npm cache the checkout's frozen install (`npm ci`) filled. That
// cache holds tarballs, not registry metadata, so lock pi-durable's registry dependencies
// that the consumer lacks to the checkout's own lock entries. Run from the checkout root.
const consumerLockPath = join(consumer, "package-lock.json");
const consumerLock = JSON.parse(readFileSync(consumerLockPath, "utf8"));
const frozen = JSON.parse(readFileSync("package-lock.json", "utf8")).packages;
const workspace = Object.values(frozen).find((entry) => entry.name === name);
assert.ok(workspace, `Missing ${name} in the checkout's package-lock.json`);
const pending = Object.keys(workspace.dependencies ?? {});
while (pending.length > 0) {
	const key = `node_modules/${pending.pop()}`;
	const entry = frozen[key];
	// Linked workspaces install from the staged tarballs through the overrides.
	if (!entry || entry.link || consumerLock.packages[key]) continue;
	consumerLock.packages[key] = entry;
	pending.push(...Object.keys({ ...entry.dependencies, ...entry.optionalDependencies }));
}
writeFileSync(consumerLockPath, `${JSON.stringify(consumerLock, null, 2)}\n`);
execFileSync("npm", ["install", "--offline", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], {
	cwd: consumer,
	stdio: "inherit",
});

// Workers resolve their peers from the selected SDK, not the checkout or their own installation.
const fromSdk = createRequire(join(consumer, "node_modules/@earendil-works/pi-coding-agent/dist/index.js"));
const locked = JSON.parse(readFileSync(join(consumer, "package-lock.json"), "utf8")).packages[`node_modules/${name}`];
assert.equal(locked.integrity, `sha512-${createHash("sha512").update(bytes).digest("base64")}`);
assert.equal(fromSdk.resolve(`${name}/package.json`), join(consumer, "node_modules", name, "package.json"));
assert.equal(fromSdk(`${name}/package.json`).version, fromSdk("../package.json").version);
console.log(`Installed ${name}@${locked.version} from ${durable.path}`);
