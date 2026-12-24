import type { PluginInput } from "@opencode-ai/plugin"
import type { Message, Part } from "@opencode-ai/sdk"
import type { AvailableSkill } from "../../agents/dynamic-agent-prompt-builder"
import { getSessionAgent } from "../../features/claude-code-session-state"
import { isRealUserTextPart, log } from "../../shared"
import { getAgentConfigKey } from "../../shared/agent-display-names"
import { resolveSessionEventID } from "../../shared/event-session-id"
import { buildReminderMessage } from "./formatter"

const TARGET_AGENTS = new Set(["sisyphus", "sisyphus-junior", "atlas"])

const DELEGATABLE_WORK_TOOLS = new Set(["edit", "write", "bash", "read", "grep", "glob"])

const DELEGATION_TOOLS = new Set(["task", "call_omo_agent"])

interface ToolExecuteInput {
  tool: string
  sessionID: string
  callID: string
  agent?: string
}

interface ToolExecuteOutput {
  title: string
  output: string
  metadata: unknown
}

interface SessionState {
  delegationUsed: boolean
  reminderPending: boolean
  /** The user message the reminder went out in. Every later request repeats it there, so the sent history never changes. */
  reminderMessageID?: string
  toolCallCount: number
}

type MessageWithParts = { info: Message; parts: Part[] }

interface ReminderInjectionTarget {
  message: MessageWithParts
  messageID: string
  sessionID: string
  state: SessionState
  textPartIndex: number
}

const reminderPartID = (messageID: string): string => `prt_category_skill_reminder_${messageID}`

function insertReminder(message: MessageWithParts, sessionID: string, textPartIndex: number, text: string): void {
  const messageID = message.info.id
  message.parts.splice(textPartIndex, 0, {
    id: reminderPartID(messageID),
    sessionID,
    messageID,
    type: "text",
    text,
    synthetic: true,
  })
}

/** Only a prompt after the last reply qualifies: an earlier one was already sent, and changing it breaks the prompt cache. */
function findLatestReminderTarget(
  messages: MessageWithParts[],
  sessionStates: Map<string, SessionState>,
): ReminderInjectionTarget | undefined {
  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex -= 1) {
    const message = messages[messageIndex]
    if (message?.info.role === "assistant") return undefined
    if (message?.info.role !== "user") continue
    const sessionID = message.info.sessionID
    const messageID = message.info.id
    if (typeof sessionID !== "string" || typeof messageID !== "string") continue

    const state = sessionStates.get(sessionID)
    if (!state?.reminderPending || state.reminderMessageID || state.delegationUsed) continue

    const textPartIndex = message.parts.findLastIndex(isRealUserTextPart)
    if (textPartIndex !== -1) return { message, messageID, sessionID, state, textPartIndex }
  }

  return undefined
}

export function createCategorySkillReminderHook(_ctx: PluginInput, availableSkills: AvailableSkill[] = []) {
  const sessionStates = new Map<string, SessionState>()
  const reminderMessage = buildReminderMessage(availableSkills)

  function getOrCreateState(sessionID: string): SessionState {
    if (!sessionStates.has(sessionID)) {
      sessionStates.set(sessionID, {
        delegationUsed: false,
        reminderPending: false,
        toolCallCount: 0,
      })
    }
    return sessionStates.get(sessionID)!
  }

  function isTargetAgent(sessionID: string, inputAgent?: string): boolean {
    const agent = getSessionAgent(sessionID) ?? inputAgent
    if (!agent) return false
    const agentKey = getAgentConfigKey(agent)
    return TARGET_AGENTS.has(agentKey) || agentKey.includes("sisyphus") || agentKey.includes("atlas")
  }

  const toolExecuteAfter = async (input: ToolExecuteInput, _output: ToolExecuteOutput) => {
    const { tool, sessionID } = input
    const toolLower = tool.toLowerCase()

    if (!isTargetAgent(sessionID, input.agent)) {
      return
    }

    const state = getOrCreateState(sessionID)

    if (DELEGATION_TOOLS.has(toolLower)) {
      state.delegationUsed = true
      state.reminderPending = false
      log("[category-skill-reminder] Delegation tool used", { sessionID, tool })
      return
    }

    if (!DELEGATABLE_WORK_TOOLS.has(toolLower)) {
      return
    }

    state.toolCallCount++

    if (state.toolCallCount >= 3 && !state.delegationUsed && !state.reminderPending && !state.reminderMessageID) {
      state.reminderPending = true
      log("[category-skill-reminder] Reminder queued", {
        sessionID,
        toolCallCount: state.toolCallCount,
      })
    }
  }

  const messagesTransform = async (
    _input: Record<string, never>,
    output: { messages: MessageWithParts[] },
  ): Promise<void> => {
    for (const message of output.messages) {
      const { id, sessionID } = message.info
      if (message.info.role !== "user" || !id || sessionStates.get(sessionID)?.reminderMessageID !== id) continue
      if (message.parts.some((part) => part.id === reminderPartID(id))) continue
      const textPartIndex = message.parts.findLastIndex(isRealUserTextPart)
      if (textPartIndex !== -1) insertReminder(message, sessionID, textPartIndex, reminderMessage)
    }

    const target = findLatestReminderTarget(output.messages, sessionStates)
    if (!target) return

    insertReminder(target.message, target.sessionID, target.textPartIndex, reminderMessage)
    target.state.reminderPending = false
    target.state.reminderMessageID = target.messageID
    log("[category-skill-reminder] Reminder injected", {
      sessionID: target.sessionID,
    })
  }

  const eventHandler = async ({ event }: { event: { type: string; properties?: unknown } }) => {
    const props = event.properties as Record<string, unknown> | undefined

    if (event.type === "session.deleted") {
      const sessionID = resolveSessionEventID(props)
      if (sessionID) {
        sessionStates.delete(sessionID)
      }
    }
  }

  return {
    releaseSession: (sessionID: string): void => {
      sessionStates.delete(sessionID)
    },
    "tool.execute.after": toolExecuteAfter,
    "experimental.chat.messages.transform": messagesTransform,
    event: eventHandler,
  }
}
