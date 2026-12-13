# Keeping synthetic Pi sessions

Traces default to `.pi-test-traces` beside the checkout, not inside it or the disposable test home. For a temporary checkout, or if that sibling is unsafe or unwritable, set `PI_TEST_TRACE_DIR` to an absolute, private, permanent directory **before** starting Vitest, `./test.sh`, or `node scripts/coding-agent-consumer.mjs`. Keep it separate from the checkout (not a parent either). Startup refuses Git or Pi discovery markers such as `.git`, `.pi`, `.agents/skills`, `AGENTS.md` and `CLAUDE.md` anywhere in the parent chain. Choose a short path for the tmux socket tests. For example, from the repository root with an isolated evidence volume:

```sh
PI_TEST_TRACE_DIR="/mnt/evidence/pi-tests" ./test.sh node node_modules/vitest/dist/cli.js --run packages/coding-agent/test/suite/test-trace-retention.test.ts
```

Each coding-agent Vitest run creates a private `pi-test-*` directory there. Look for `Pi test trace root:` on stderr. Workers use it for `TMPDIR`, `TMP`, `TEMP` and isolated homes with default Pi profiles. The installed-package smoke test uses separate private install and home directories under the same parent. Writes go to these paths immediately, even if the worker dies before teardown.

Worker recursive `fs.rm` and `fs.rmdir` calls, consumer cleanup and the `test.sh` exit trap leave trace-bearing trees intact. This includes empty or partial `.jsonl` files, Pi's `pi.unsent-input` session entries and standalone journals. Cleanup does not follow directory symlinks. If inspection fails, cleanup fails instead of deleting. Trace-free scratch still gets removed. The guard is for test teardown, not a filesystem sandbox: single-file operations under test and external cleanup tools are not intercepted.

Only the session export serialization test asserts removal of a trace-bearing scratch root. Its teardown atomically renames the entire fixture into a new private `kept-*/fixture` under the same run before cleaning the vacated name. A collision or rename failure stops cleanup. Treat the whole retained tree as sensitive, including sibling files. There is no later sweep or copy.
