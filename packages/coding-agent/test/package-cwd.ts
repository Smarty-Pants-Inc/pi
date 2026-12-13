import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { installTestTraceGuard } from "../../../scripts/coding-agent-test-traces.ts";

// Default SessionManager paths must not escape to the developer's profile.
process.env.PI_CODING_AGENT_DIR = join(tmpdir(), `agent-${process.pid}`);
delete process.env.PI_CODING_AGENT_SESSION_DIR;
installTestTraceGuard();

// Root Vitest forks inherit the repository cwd. Resolve built CLI fixtures as in a package-local run.
process.chdir(fileURLToPath(new URL("../", import.meta.url)));
