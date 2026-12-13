import type * as ChildProcess from "node:child_process";
import type * as Fs from "node:fs";
import { constants } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPowerShellConfig, getShellConfig } from "../src/utils/shell.ts";

const { accessSyncMock, existsSyncMock, statSyncMock, spawnSyncMock } = vi.hoisted(() => ({
	accessSyncMock: vi.fn(),
	existsSyncMock: vi.fn(),
	statSyncMock: vi.fn(),
	spawnSyncMock: vi.fn(),
}));

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof Fs>();
	return {
		...actual,
		accessSync: accessSyncMock,
		existsSync: existsSyncMock,
		statSync: statSyncMock,
	};
});

vi.mock("child_process", async (importOriginal) => ({
	...(await importOriginal<typeof ChildProcess>()),
	spawnSync: spawnSyncMock,
}));

const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
const aliasesDir = resolve("Users", "test", "AppData", "Local", "Microsoft", "WindowsApps");

function stubPlatform(platform: string) {
	Object.defineProperty(process, "platform", { configurable: true, value: platform });
}

beforeEach(() => {
	vi.stubEnv("ProgramFiles", undefined);
	vi.stubEnv("ProgramFiles(x86)", undefined);
	accessSyncMock.mockReset();
	existsSyncMock.mockReset();
	statSyncMock.mockReset();
	spawnSyncMock.mockReset();
});

afterEach(() => {
	Object.defineProperty(process, "platform", platformDescriptor);
	vi.unstubAllEnvs();
	expect(spawnSyncMock).not.toHaveBeenCalled();
});

// nodejs/node#36790: runnable Store aliases pass access(F_OK) but fail the extra
// stat check existsSync performs on Windows only.
describe("Windows Store shell aliases", () => {
	beforeEach(() => {
		stubPlatform("win32");
		vi.stubEnv("PATH", aliasesDir);
	});

	it.each(["bash.exe", "pwsh.exe"])("accepts %s found on PATH", (executable) => {
		const alias = join(aliasesDir, executable);
		accessSyncMock.mockImplementation((path: string) => {
			if (path !== alias) throw Object.assign(new Error("not found"), { code: "ENOENT" });
		});

		const config = executable === "pwsh.exe" ? getPowerShellConfig() : getShellConfig();

		expect(config.shell).toBe(alias);
	});

	it("accepts an explicitly configured shell alias", () => {
		const alias = join(aliasesDir, "bash.exe");

		expect(getShellConfig(alias).shell).toBe(alias);
	});

	it("still rejects PATH results that fail the existence check", () => {
		const windowsPowerShell = join(aliasesDir, "powershell.exe");
		accessSyncMock.mockImplementationOnce(() => {
			throw Object.assign(new Error("not found"), { code: "ENOENT" });
		});

		expect(getPowerShellConfig().shell).toBe(windowsPowerShell);
	});
});

describe("Unix shell existence checks", () => {
	beforeEach(() => {
		stubPlatform("linux");
	});

	it("accepts /bin/bash when it exists", () => {
		existsSyncMock.mockReturnValue(true);
		expect(getShellConfig().shell).toBe("/bin/bash");
	});

	it("falls back to executable bash on PATH when /bin/bash is missing", () => {
		const dir = resolve("bin");
		existsSyncMock.mockReturnValue(false);
		statSyncMock.mockReturnValue({ isFile: () => true });

		expect(getShellConfig(undefined, { PATH: dir }).shell).toBe(join(dir, "bash"));
		expect(accessSyncMock).toHaveBeenCalledWith(join(dir, "bash"), constants.X_OK);
	});

	it("rejects an explicitly configured shell path that fails access(F_OK)", () => {
		accessSyncMock.mockImplementationOnce(() => {
			throw Object.assign(new Error("not found"), { code: "ENOENT" });
		});

		expect(() => getShellConfig("/missing/bash")).toThrow("Custom shell path not found: /missing/bash");
	});
});
