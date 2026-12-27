import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { RECENTLY_USED_MS } from "@oh-my-opencode/lsp-core/lsp/constants";
import { LspStartRefusedError } from "@oh-my-opencode/lsp-core/lsp/errors";
import { LspManager } from "@oh-my-opencode/lsp-core/lsp/manager";
import { reapingDone, spawnProcess } from "@oh-my-opencode/lsp-core/lsp/process";
import type { ResolvedServer } from "@oh-my-opencode/lsp-core/lsp/types";
import { afterEach, describe, expect, it, vi } from "vitest";

// Here and not in lsp-core, whose tests run in Bun: servers are ended for memory only when the daemon runs in Node.
const PROBE_SERVER = fileURLToPath(new URL("../../lsp-core/src/lsp/fixtures/probe-server.mjs", import.meta.url));

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function server(...args: string[]): ResolvedServer {
	const command = [process.execPath, PROBE_SERVER, ...args];
	return { id: "typescript", command, extensions: [".ts"], priority: 1, leavesNothingHalfWritten: true };
}

function worktree(name: string): string {
	const root = mkdtempSync(join(tmpdir(), `lsp-room-${name}-`));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

function isRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Room for one server only: the second worktree is refused as long as the first one's process runs. */
function managerWithRoomForOne() {
	const state: { now: number; firstPid: number | undefined } = { now: 0, firstPid: undefined };
	let write = (_line: string) => {};
	const logged = new Promise<string>((resolve) => {
		write = resolve;
	});
	const manager = new LspManager({
		now: () => state.now,
		log: (line) => write(line),
		memoryCheck: async () =>
			state.firstPid !== undefined && isRunning(state.firstPid) ? "no room for two" : undefined,
	});
	cleanups.push(() => manager.stopAll());
	const useFirst = async (root: string, resolved: ResolvedServer) => {
		state.firstPid = (await manager.getClient(root, resolved)).pid();
		manager.releaseClient(root, resolved);
	};
	return { state, logged, manager, useFirst };
}

describe.skipIf(process.platform === "win32")("ending an idle server for memory with real processes", () => {
	it("#given room for one server #when the second worktree asks #then the first one's process is gone before the second starts", async () => {
		const [first, second] = [worktree("first"), worktree("second")];
		const { state, logged, manager, useFirst } = managerWithRoomForOne();
		await useFirst(first, server());
		await expect(manager.getClient(second, server())).rejects.toThrow(LspStartRefusedError);

		state.now = RECENTLY_USED_MS;
		const client = await manager.getClient(second, server());

		expect(client.isAlive()).toBe(true);
		expect(manager.getSnapshot().map(({ root }) => root)).toEqual([second]);
		const line = await logged;
		expect(line).toContain(`sent SIGKILL to the idle server typescript of ${first} (pid ${state.firstPid}, `);
		expect(line).toContain(`for typescript of ${second}`);
	});

	it("#given an idle server that would exit on shutdown and leave a helper that ignores SIGTERM #when room is needed #then both are gone", async () => {
		const listener = createServer();
		await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
		cleanups.push(() => void listener.close());
		const address = listener.address();
		if (address === null || typeof address === "string") throw new Error("no port");
		const connected = new Promise<Socket>((resolve) => listener.once("connection", resolve));
		const { state, manager, useFirst } = managerWithRoomForOne();
		await useFirst(worktree("helper"), server("helper", String(address.port)));
		const helper = await connected;
		const helperGone = new Promise<void>((resolve) => helper.once("close", () => resolve()));
		helper.on("error", () => {});
		helper.resume();

		state.now = RECENTLY_USED_MS;
		const client = await manager.getClient(worktree("second"), server());

		expect(client.isAlive()).toBe(true);
		await helperGone;
	});

	it("#given a server that has ended #when its group is to be killed #then nothing is signalled", async () => {
		const env = { ...process.env };
		const running = spawnProcess([process.execPath, PROBE_SERVER], { cwd: worktree("ended"), env });
		await reapingDone();
		expect(running.killOwnGroup()).toBe(true);
		await running.exited;
		const kill = vi.spyOn(process, "kill");
		try {
			expect(running.ownsGroup()).toBe(false);
			expect(running.killOwnGroup()).toBe(false);
			expect(kill).not.toHaveBeenCalled();
		} finally {
			kill.mockRestore();
		}
	});
});
