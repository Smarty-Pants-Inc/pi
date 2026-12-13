import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { installTestTraceGuard } from "../../../scripts/coding-agent-test-traces.ts";

// Keep default sessions inside the run without making Pi advertise a custom --agent-dir.
const home = mkdtempSync(join(tmpdir(), "home-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
delete process.env.PI_CODING_AGENT_DIR;
delete process.env.PI_CODING_AGENT_SESSION_DIR;
installTestTraceGuard();

// Root Vitest forks inherit the repository cwd. Resolve built CLI fixtures as in a package-local run.
process.chdir(fileURLToPath(new URL("../", import.meta.url)));
