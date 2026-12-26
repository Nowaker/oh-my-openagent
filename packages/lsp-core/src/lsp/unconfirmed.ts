/** What a check says when the server's silence, or a linter's, is all there is: never the text of a clean file. */
export const UNCONFIRMED_DIAGNOSTICS_PREFIX = "Not confirmed clean: "

const LINTER_SERVER_IDS = new Set(["eslint", "oxlint", "biome"])
export const TYPED_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts"])

/** Whether `serverId` serves this TypeScript extension without checking types, as it does when no TypeScript server is installed. */
export function onlyLints(serverId: string, extension: string): boolean {
  return LINTER_SERVER_IDS.has(serverId) && TYPED_EXTENSIONS.has(extension)
}

export function typesNotChecked(serverId: string): string {
  return `Only ${serverId} checked this TypeScript code, and it is a linter: types were not checked, because no TypeScript server was available.`
}

export function unansweredText(serverId: string, filePath: string): string {
  return `${UNCONFIRMED_DIAGNOSTICS_PREFIX}${serverId} reported no problem in ${filePath}, and nothing that shows it had finished checking it.`
}
