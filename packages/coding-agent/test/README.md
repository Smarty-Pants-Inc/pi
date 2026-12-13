# Keeping synthetic Pi sessions

Set `PI_TEST_TRACE_DIR` to an absolute, private evidence directory **before** starting Vitest, `./test.sh`, or `node scripts/coding-agent-consumer.mjs`. Choose a short path for the tmux socket tests. Keep that directory out of any enclosing scratch cleanup. For example, from the repository root:

```sh
PI_TEST_TRACE_DIR="$HOME/pi-test-traces" ./test.sh node node_modules/vitest/dist/cli.js --run packages/coding-agent/test/suite/test-trace-retention.test.ts
```

Each coding-agent Vitest run creates a private `pi-test-*` directory there, or under the caller's temporary directory by default (`./test.sh` supplies its own private temporary area). Look for `Pi test trace root:` on stderr. Workers use it for `TMPDIR`, `TMP`, `TEMP` and their default Pi profiles. The installed-package smoke test uses separate private install and home directories under the same parent. Writes go to these paths immediately, even if the worker dies before teardown.

Worker recursive `fs.rm` and `fs.rmdir` calls, consumer cleanup and the `test.sh` exit trap leave trace-bearing trees intact. This includes empty or partial `.jsonl` files, Pi's `pi.unsent-input` session entries and standalone journals. Cleanup does not follow directory symlinks. If inspection fails, cleanup fails instead of deleting. Trace-free scratch still gets removed. The guard is for test teardown, not a filesystem sandbox: single-file operations under test and external cleanup tools are not intercepted.

Treat the whole retained tree as sensitive, including sibling files. With no override, retain the caller's temporary area too. There is no later sweep or copy.
