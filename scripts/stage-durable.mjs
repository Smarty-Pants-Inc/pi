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
execFileSync("npm", ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], {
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
