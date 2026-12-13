import { fileURLToPath } from "node:url";

// Root Vitest forks inherit the repository cwd. Resolve built CLI fixtures as in a package-local run.
process.chdir(fileURLToPath(new URL("../", import.meta.url)));
