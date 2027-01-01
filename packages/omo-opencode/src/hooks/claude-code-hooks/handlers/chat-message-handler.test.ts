import { describe, expect, it } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createChatMessageHandler } from "./chat-message-handler"
import { useEmptyHookConfig } from "./empty-hook-config.fixture"

describe("createChatMessageHandler", () => {
  useEmptyHookConfig()

  it("#given a UserPromptSubmit hook that blocks #when a prompt is sent #then the hook's reason refuses that prompt", async () => {
    // given
    const reason = "No deploys on a Friday. Ask again on Monday."
    const script = join(process.cwd(), "block.sh")
    writeFileSync(script, `echo '${JSON.stringify({ decision: "block", reason })}'\nexit 2\n`)
    mkdirSync(join(process.cwd(), ".claude"), { recursive: true })
    writeFileSync(
      join(process.cwd(), ".claude", "settings.json"),
      JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: `sh ${script}` }] }] } }),
    )
    const handler = createChatMessageHandler(
      { client: { session: { get: async () => ({ data: {} }) } }, directory: process.cwd() } as never,
      {},
    )

    // when
    const refusal: unknown = await handler(
      { sessionID: "ses_blocked_prompt" },
      { message: {}, parts: [{ type: "text", text: "deploy" }] },
    ).catch((error: unknown) => error)

    // then: OpenCode shows a chat.message error whose own `promptRefusal` is true to the sender.
    expect(refusal).toBeInstanceOf(Error)
    expect(refusal).toMatchObject({ message: reason, promptRefusal: true })
    expect(Object.hasOwn(refusal as object, "promptRefusal")).toBe(true)
  })
})
