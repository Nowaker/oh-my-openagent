import { pathToFileURL } from "node:url"

import { LspClientTransport } from "./transport.js"
import { GENERAL_SETTINGS } from "./transport-protocol.js"
import { TSSERVER_REQUEST_COMMAND } from "./tsserver-diagnostics.js"

interface InitializeCapabilities {
  readonly diagnosticProvider?: unknown
  readonly documentFormattingProvider?: unknown
  readonly executeCommandProvider?: { readonly commands?: readonly string[] }
}

function supportsDiagnosticPull(capabilities: InitializeCapabilities | undefined): boolean {
  if (capabilities === undefined) return false
  return Object.hasOwn(capabilities, "diagnosticProvider")
}

/**
 * Reads the whole-document formatting capability the server advertised at initialize time.
 *
 * The provider is either a boolean or an options object, and an explicit `false` means the
 * server refuses the request, so both shapes are checked instead of mere key presence.
 */
function supportsDocumentFormatting(capabilities: InitializeCapabilities | undefined): boolean {
  if (capabilities === undefined) return false
  const provider = capabilities.documentFormattingProvider
  if (provider === undefined || provider === null || provider === false) return false
  return provider === true || typeof provider === "object"
}

export class LspClientConnection extends LspClientTransport {
  private tsserverRequestSupported = false

  /** Whether diagnostics are asked of tsserver through the language server, which itself only publishes them. */
  protected asksTsserver(): boolean {
    return this.tsserverRequestSupported && this.isDiagnosticPullSupported()
  }

  async initialize(): Promise<void> {
    const rootUri = pathToFileURL(this.root).href
    const result = await this.sendRequest<{ readonly capabilities?: InitializeCapabilities }>(
      "initialize",
      {
        processId: process.pid,
        rootUri,
        rootPath: this.root,
        workspaceFolders: [{ uri: rootUri, name: "workspace" }],
        capabilities: {
          textDocument: {
            hover: { contentFormat: ["markdown", "plaintext"] },
            definition: { linkSupport: true },
            references: {},
            documentSymbol: { hierarchicalDocumentSymbolSupport: true },
            publishDiagnostics: {},
            formatting: { dynamicRegistration: false },
            rename: {
              prepareSupport: true,
              prepareSupportDefaultBehavior: 1,
            },
            codeAction: {
              codeActionLiteralSupport: {
                codeActionKind: {
                  valueSet: [
                    "quickfix",
                    "refactor",
                    "refactor.extract",
                    "refactor.inline",
                    "refactor.rewrite",
                    "source",
                    "source.organizeImports",
                    "source.fixAll",
                  ],
                },
              },
              isPreferredSupport: true,
              disabledSupport: true,
              dataSupport: true,
              resolveSupport: {
                properties: ["edit", "command"],
              },
            },
          },
          window: { workDoneProgress: true },
          workspace: {
            symbol: {},
            workspaceFolders: true,
            configuration: true,
            ...(this.hasWorkspaceApplyEditHandler() ? { applyEdit: true } : {}),
            workspaceEdit: {
              documentChanges: true,
              resourceOperations: ["create", "rename", "delete"],
            },
          },
        },
        initializationOptions: this.server.initialization,
      },
      { timeoutMs: this.initializeTimeoutMs },
    )
    const pulls = supportsDiagnosticPull(result?.capabilities)
    const commands = result?.capabilities?.executeCommandProvider?.commands ?? []
    this.tsserverRequestSupported = !pulls && commands.includes(TSSERVER_REQUEST_COMMAND)
    this.setDiagnosticPullSupported(pulls || this.tsserverRequestSupported)
    this.setDocumentFormattingSupported(supportsDocumentFormatting(result?.capabilities))
    await this.sendNotification("initialized", {})
    await this.sendNotification("workspace/didChangeConfiguration", {
      settings: this.server.settings ?? GENERAL_SETTINGS,
    })
  }
}
