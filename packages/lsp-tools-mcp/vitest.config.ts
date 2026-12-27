import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["test/**/*.test.ts"],
		environment: "node",
		// A host such as Vibeterm exports these; a test must not depend on how much memory this machine has free.
		env: { OMO_LSP_DAEMON_MEMORY_CHECK_COMMAND: "", OMO_LSP_DAEMON_CHECK_COMMAND_PREFIX: "" },
		pool: "threads",
	},
});
