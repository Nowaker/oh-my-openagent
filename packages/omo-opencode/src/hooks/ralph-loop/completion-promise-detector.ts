import type { PluginInput } from "@opencode-ai/plugin"
import { existsSync, readFileSync } from "node:fs"
import { log } from "../../shared/logger"
import { HOOK_NAME } from "./constants"
import { ULTRAWORK_VERIFICATION_PROMISE } from "./constants"
import { isOracleVerified } from "./oracle-verification-detector"
import { withTimeout } from "./with-timeout"
import { extractCompletedSdkToolOutput, isVerificationOutputTool, type SessionMessagePart } from "./session-tool-output"

interface OpenCodeSessionMessage {
  info?: { role?: string }
  parts?: SessionMessagePart[]
}

interface TranscriptEntry {
  type?: string
  tool_name?: string
  timestamp?: string
  content?: string
  tool_output?: { output?: string } | string
}

function extractTranscriptEntryText(entry: TranscriptEntry): string {
  if (typeof entry.content === "string") return entry.content
  if (typeof entry.tool_output === "string") return entry.tool_output
  if (entry.tool_output && typeof entry.tool_output === "object" && typeof entry.tool_output.output === "string")
    return entry.tool_output.output
  return ""
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function buildPromisePattern(promise: string): RegExp {
  return new RegExp(`<promise>\\s*${escapeRegex(promise)}\\s*</promise>`, "is")
}

function matchesCompletion(partType: string | undefined, promise: string, partText: string, pattern: RegExp): boolean {
  if (partType === "text") {
    return pattern.test(partText)
  }

  if (partType !== "tool_result") {
    return false
  }

  return promise === ULTRAWORK_VERIFICATION_PROMISE && isOracleVerified(partText) && pattern.test(partText)
}

export function detectCompletionInTranscript(
  transcriptPath: string | undefined,
  promise: string,
  startedAt?: string,
): boolean {
  if (!transcriptPath) return false

  try {
    if (!existsSync(transcriptPath)) return false

    const content = readFileSync(transcriptPath, "utf-8")
    const pattern = buildPromisePattern(promise)
    const lines = content.split("\n").filter((line: string) => line.trim())

    for (const line of lines) {
      try {
        const entry = JSON.parse(line) as TranscriptEntry
        if (entry.type === "user") continue
        if (startedAt && entry.timestamp && entry.timestamp < startedAt) continue
        const entryText = extractTranscriptEntryText(entry)
        if (!entryText) continue
        if (entry.type === "tool_result" && entry.tool_name !== undefined && !isVerificationOutputTool(entry.tool_name)) continue
        if (matchesCompletion(entry.type === "assistant" ? "text" : entry.type, promise, entryText, pattern)) return true
      } catch (error) {
        if (!(error instanceof Error)) {
          throw error
        }
        continue
      }
    }
    return false
  } catch (error) {
    if (!(error instanceof Error)) {
      throw error
    }
    return false
  }
}

export async function detectCompletionInSessionMessages(
  ctx: PluginInput,
  options: {
    sessionID: string
    promise: string
    apiTimeoutMs: number
    directory: string
    sinceMessageIndex?: number
    toolOutputSince?: string
  },
): Promise<boolean> {
  try {
    const response = await withTimeout(
      ctx.client.session.messages({
        path: { id: options.sessionID },
        query: { directory: options.directory },
      }),
      options.apiTimeoutMs,
    )

    const messagesResponse: unknown = response
    const responseData =
      typeof messagesResponse === "object" && messagesResponse !== null && "data" in messagesResponse
        ? (messagesResponse as { data?: unknown }).data
        : undefined

    const messageArray: unknown[] = Array.isArray(messagesResponse)
      ? messagesResponse
      : Array.isArray(responseData)
        ? responseData
        : []

    const pattern = buildPromisePattern(options.promise)
    if (options.toolOutputSince !== undefined && options.promise === ULTRAWORK_VERIFICATION_PROMISE) {
      for (const message of messageArray as OpenCodeSessionMessage[]) {
        for (const part of message.parts ?? []) {
          const output = extractCompletedSdkToolOutput(part, options.toolOutputSince)
          if (output && matchesCompletion("tool_result", options.promise, output, pattern)) return true
        }
      }
    }

    const scopedMessages =
      typeof options.sinceMessageIndex === "number" && options.sinceMessageIndex >= 0
        ? messageArray.slice(Math.min(options.sinceMessageIndex, messageArray.length))
        : messageArray

    const assistantMessages = (scopedMessages as OpenCodeSessionMessage[]).filter(
      (msg) => msg.info?.role === "assistant",
    )
    if (assistantMessages.length === 0) return false

    for (let index = assistantMessages.length - 1; index >= 0; index -= 1) {
      const assistant = assistantMessages[index]
      if (!assistant.parts) continue

      for (const part of assistant.parts) {
        const partText = part.text
        if (!partText) continue
        if (matchesCompletion(part.type, options.promise, partText, pattern)) {
          return true
        }
      }
    }

    return false
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error)
    setTimeout(() => {
      log(`[${HOOK_NAME}] Session messages check failed`, {
        sessionID: options.sessionID,
        error: errorMessage,
      })
    }, 0)
    return false
  }
}
