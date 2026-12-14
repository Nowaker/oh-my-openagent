/// <reference types="bun-types" />
import { expect, test } from "bun:test"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { releaseAllPromptAsyncReservationsForTesting } from "../../shared/prompt-async-gate"
import { createPromptOrigin } from "../../shared/prompt-origin"
import type { OpencodeClient } from "./constants"
import { TaskRecovery } from "./task-recovery"
import { TaskRecoveryError } from "./task-recovery-store"

test("task recovery refuses unknown history before submission and can retry after the history is readable", async () => {
  const sessionId = "ses_task_recovery_history_unknown"
  const sent: string[] = []
  let readable = false
  const client = unsafeTestValue<OpencodeClient>({ session: {
    status: async () => ({ data: {} }),
    messages: async () => readable ? { data: [] } : { error: { name: "UnreadableHistory" } },
    promptAsync: async () => { sent.push(sessionId); return {} },
  } })
  const recovery = new TaskRecovery(client, { canDispatch: () => true })
  const dispatch = () => recovery.dispatch({ path: { id: sessionId }, body: { parts: [{ type: "text", text: "Continue" }] } },
    undefined, { promptOrigin: createPromptOrigin("subagent"), isCurrent: () => true })

  try {
    const refused = await dispatch().catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(TaskRecoveryError)
    expect(refused).toMatchObject({ sessionId, reason: "prompt dispatch history-unknown" })
    expect(sent).toEqual([])

    readable = true
    await dispatch()
    expect(sent).toEqual([sessionId])
  } finally {
    recovery.close()
    releaseAllPromptAsyncReservationsForTesting()
  }
})
