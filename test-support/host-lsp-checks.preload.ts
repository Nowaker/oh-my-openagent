// A host such as Vibeterm exports these into every agent shell. A test process that inherits them asks this machine
// for its free memory, so its result depends on what else is running. Tests that exercise them set them themselves.
delete process.env["OMO_LSP_DAEMON_MEMORY_CHECK_COMMAND"]
delete process.env["OMO_LSP_DAEMON_CHECK_COMMAND_PREFIX"]
