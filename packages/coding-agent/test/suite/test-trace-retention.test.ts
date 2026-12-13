import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rm, rmSync, statSync, writeFileSync } from "node:fs";
import { rm as remove } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { createHarness } from "./harness.ts";

// Exercise the installed worker setup and actual teardown, not a replacement cleanup helper.
it("keeps the original session and its siblings after harness cleanup", async () => {
	const harness = await createHarness({ persistSession: true });
	const sibling = join(harness.tempDir, "receipt");
	writeFileSync(sibling, "created");
	harness.sessionManager.appendMessage({ role: "user", content: "synthetic", timestamp: 1 });
	const file = harness.sessionManager.getSessionFile()!;
	const before = statSync(file);
	const bytes = readFileSync(file);
	await harness.cleanup();

	expect(basename(tmpdir())).toMatch(/^pi-test-[a-zA-Z0-9]{6}$/);
	expect(dirname(harness.tempDir)).toBe(tmpdir());
	expect(dirname(file)).toBe(harness.tempDir);
	expect(statSync(file).ino).toBe(before.ino);
	expect(readFileSync(file)).toEqual(bytes);
	expect(readFileSync(sibling, "utf8")).toBe("created");
});

it.each(["session.jsonl", "session.jsonl.42.tmp", "pi.unsent-input.json", "journal.json", "main-followups/opaque"])(
	"keeps an incomplete %s through callback and promise cleanup",
	async (name) => {
		const root = mkdtempSync(join(tmpdir(), "partial-"));
		const file = join(root, "nested", name);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, "");
		await promisify(rm)(pathToFileURL(root), { recursive: true, force: true });
		expect(statSync(file).size).toBe(0);
		writeFileSync(file, "{");
		await remove(Buffer.from(root), { recursive: true, force: true });
		expect(readFileSync(file, "utf8")).toBe("{");
	},
);

it("keeps a nested mailbox but does not follow links to it from ordinary scratch", () => {
	const mailbox = join(mkdtempSync(join(tmpdir(), "mailbox-")), "main-followups", "rotations");
	mkdirSync(mailbox, { recursive: true });
	const file = join(mailbox, "opaque");
	writeFileSync(file, "partial");
	const scratch = mkdtempSync(join(tmpdir(), "scratch-"));
	fs.symlinkSync(mailbox, join(scratch, "link"), "junction");
	rmSync(scratch, { recursive: true, force: true });
	expect(existsSync(scratch)).toBe(false);
	rmSync(mailbox, { recursive: true, force: true });
	expect(readFileSync(file, "utf8")).toBe("partial");
});

it("refuses cleanup on failed inspection and still removes ordinary scratch", () => {
	const root = mkdtempSync(join(tmpdir(), "inspection-"));
	const file = join(root, "ordinary.txt");
	writeFileSync(file, "still here");
	const read = vi.spyOn(fs, "readdirSync").mockImplementationOnce(() => {
		throw new Error("inspection failed");
	});
	try {
		expect(() => rmSync(root, { recursive: true, force: true })).toThrow("Refusing recursive cleanup");
	} finally {
		read.mockRestore();
	}
	expect(readFileSync(file, "utf8")).toBe("still here");
	rmSync(root, { recursive: true, force: true });
	expect(existsSync(root)).toBe(false);
});
