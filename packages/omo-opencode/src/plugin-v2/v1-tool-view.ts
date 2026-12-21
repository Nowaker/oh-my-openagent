const V1_TOOL_NAMES: Readonly<Record<string, string>> = { shell: "bash" }
const NATIVE_TOOL_NAMES: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(V1_TOOL_NAMES).map(([native, v1]) => [v1, native]),
)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function v1ToolName(native: string): string {
  return V1_TOOL_NAMES[native] ?? native
}

export function nativeToolName(view: string, native: string): string {
  if (view === v1ToolName(native)) return native
  return NATIVE_TOOL_NAMES[view] ?? view
}

function addsFilePath(args: unknown): args is Record<string, unknown> & { readonly path: string } {
  return isRecord(args) && typeof args["path"] === "string" && !Object.hasOwn(args, "filePath")
}

export function v1ToolArgs(native: unknown): unknown {
  return addsFilePath(native) ? { ...native, filePath: native.path } : native
}

export function nativeToolArgs(view: unknown, native: unknown): unknown {
  if (!addsFilePath(native) || !isRecord(view)) return view
  const { filePath, ...rest } = view
  if (typeof filePath === "string" && filePath !== native.path && rest["path"] === native.path) rest["path"] = filePath
  return rest
}
