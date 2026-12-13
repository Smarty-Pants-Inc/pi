import type * as ChildProcess from "node:child_process";
import type * as Fs from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPowerShellConfig, POWERSHELL_ARGS } from "../src/utils/shell.ts";

const { accessSyncMock, spawnSyncMock } = vi.hoisted(() => ({
	accessSyncMock: vi.fn(),
	spawnSyncMock: vi.fn(),
}));

vi.mock("node:fs", async (importOriginal) => ({
	...(await importOriginal<typeof Fs>()),
	accessSync: accessSyncMock,
}));

vi.mock("child_process", async (importOriginal) => ({
	...(await importOriginal<typeof ChildProcess>()),
	spawnSync: spawnSyncMock,
}));

const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
const toolsDir = resolve("Tools");
const pwsh7 = "D:\\Applications\\PowerShell\\7\\pwsh.exe";
const windowsPowerShell = "E:\\WinNT\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";

beforeEach(() => {
	Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
	vi.stubEnv("ProgramFiles", "D:\\Applications");
	vi.stubEnv("SystemRoot", "E:\\WinNT");
	accessSyncMock.mockReset().mockImplementation(() => {
		throw Object.assign(new Error("not found"), { code: "ENOENT" });
	});
	vi.stubEnv("PATH", toolsDir);
	spawnSyncMock.mockReset();
});

afterEach(() => {
	Object.defineProperty(process, "platform", platformDescriptor);
	vi.unstubAllEnvs();
	expect(spawnSyncMock).not.toHaveBeenCalled();
});

// #9490: discover PowerShell outside PATH without assuming a drive or Windows directory name.
describe("getPowerShellConfig", () => {
	it("prefers PowerShell 7 on PATH over known installation locations", () => {
		const shell = join(toolsDir, "pwsh.exe");
		accessSyncMock.mockReturnValue(undefined);

		expect(getPowerShellConfig()).toEqual({ shell, args: [...POWERSHELL_ARGS] });
	});

	it("finds PowerShell 7 under ProgramFiles before Windows PowerShell on PATH", () => {
		accessSyncMock.mockImplementation((path: string) => {
			if (![pwsh7, join(toolsDir, "powershell.exe")].includes(path)) {
				throw Object.assign(new Error("not found"), { code: "ENOENT" });
			}
		});

		expect(getPowerShellConfig()).toEqual({ shell: pwsh7, args: [...POWERSHELL_ARGS] });
	});

	it("prefers Windows PowerShell on PATH over its system installation", () => {
		const shell = join(toolsDir, "powershell.exe");
		accessSyncMock.mockImplementation((path: string) => {
			if (![shell, windowsPowerShell].includes(path as string)) {
				throw Object.assign(new Error("not found"), { code: "ENOENT" });
			}
		});

		expect(getPowerShellConfig()).toEqual({ shell, args: [...POWERSHELL_ARGS] });
	});

	it("finds Windows PowerShell under SystemRoot when PATH lookup is unavailable", () => {
		vi.stubEnv("PATH", undefined);
		accessSyncMock.mockImplementation((path: string) => {
			if (path !== windowsPowerShell) {
				throw Object.assign(new Error("not found"), { code: "ENOENT" });
			}
		});

		expect(getPowerShellConfig()).toEqual({ shell: windowsPowerShell, args: [...POWERSHELL_ARGS] });
	});

	it("reports an error when no PowerShell installation exists", () => {
		expect(() => getPowerShellConfig()).toThrow("No PowerShell executable found");
	});
});
