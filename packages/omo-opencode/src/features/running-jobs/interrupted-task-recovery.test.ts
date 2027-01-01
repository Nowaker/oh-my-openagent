import { $ } from "bun"
import { expect, spyOn, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { PluginInput } from "@opencode-ai/plugin"
import { createOpencodeClient } from "@opencode-ai/sdk"
import { awaitWithinTestBudget } from "../../../../../test-support/test-deadline"
import { releasePromptAsyncReservation } from "../../shared/prompt-async-gate"
import { BackgroundManager } from "../background-agent"
import { identifyRunWakePart, recoveryPointerText, runWakePromptPart } from "../background-agent/parent-wake-run-notice"
import { stripInternalInitiatorMarkers } from "../../shared/internal-initiator-marker"
import { withRunningJobsClaim } from "./claim-on-message"
import { createRunningJobsLedger } from "./wiring"

type SessionPath = { readonly path: { readonly id: string } }
type TextPart = { readonly type: "text"; readonly text: string; readonly synthetic?: boolean; readonly id?: string }
type SessionMessage = {
  readonly info: {
    readonly id: string
    readonly sessionID: string
    readonly role: "user" | "assistant"
    readonly parentID?: string
    readonly time: { readonly created: number; readonly completed?: number }
    readonly finish?: string
  }
  readonly parts: readonly TextPart[]
}

test.each([
  ["acknowledged", true],
  ["followed by a failed reply", false],
  ["admitted without an assistant row", false],
  ["admitted before another unread input", false],
  ["admitted before an unrelated answered input", false],
  ["present in an unkeyed grouped notice", false],
  ["followed by unrelated output", false],
  ["already followed by an admitted pointer", false],
] satisfies [scenario: string, acknowledged: boolean][])("#given an interrupted task notice is %s #when the parent reopens #then only an owed reply is retriggered", async (_scenario, acknowledged) => {
  const directory = mkdtempSync(join(tmpdir(), "omo-interrupted-task-recovery-"))
  const previousDataHome = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = directory
  const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 14)
  const rootID = `ses_000000000000${suffix}`
  const parentID = `ses_000000000001${suffix}`
  const childID = `ses_000000000002${suffix}`
  const parentMessageID = `msg_000000000000${suffix}`
  const child = { id: childID, parentID, directory, title: "Child", time: { created: 3 } }
  const sessions = [
    { id: rootID, directory, title: "Root", time: { created: 1 } },
    { id: parentID, parentID: rootID, directory, title: "Parent", time: { created: 2 } },
    child,
  ]
  const idle = { type: "idle" } as const
  const busy = { type: "busy" } as const
  const parentHistory: SessionMessage[] = [
    {
      info: { id: parentMessageID, sessionID: parentID, role: "user", time: { created: 4 } },
      parts: [{ type: "text", text: "Delegate the review" }],
    },
    {
      info: {
        id: `msg_000000000001${suffix}`,
        sessionID: parentID,
        role: "assistant",
        parentID: parentMessageID,
        time: { created: 5, completed: 6 },
        finish: "stop",
      },
      parts: [{ type: "text", text: "Waiting for the review" }],
    },
  ]
  const childHistory: SessionMessage[] = []
  let childStatus: typeof idle | typeof busy = idle
  let parentStatus: typeof idle | typeof busy = idle
  const childStarted = Promise.withResolvers<void>()
  type ParentDelivery = {
    readonly messageID: string
    readonly created: number
    readonly noReply: boolean
    readonly text: string
  }
  const parentDeliveries: ParentDelivery[] = []
  const parentAdmitted = Promise.withResolvers<ParentDelivery>()
  const pointerAdmitted = Promise.withResolvers<ParentDelivery>()
  const admissions = [parentAdmitted, pointerAdmitted] as const
  const serverUrl = new URL("http://127.0.0.1:1")
  const resumed: string[][] = []
  const client = createOpencodeClient({ baseUrl: serverUrl.href, fetch: async (request) => {
    const url = new URL(request.url)
    if (request.method !== "POST" || url.pathname !== `/session/${parentID}/send-now`) return new Response(null, { status: 404 })
    const unread = parentHistory.slice(parentHistory.findLastIndex(({ info }) => info.role === "assistant") + 1)
      .filter(({ info }) => info.role === "user").map(({ info }) => info.id)
    resumed.push(unread)
    return Response.json({ sessionID: parentID, messageIDs: unread })
  } })
  Object.assign(client.session, {
    create: async () => ({ data: child }),
    get: async ({ path }: SessionPath) => ({ data: sessions.find((session) => session.id === path.id) }),
    children: async ({ path }: SessionPath) => ({ data: sessions.filter((session) => "parentID" in session && session.parentID === path.id) }),
    status: async () => ({ data: { [rootID]: idle, [parentID]: parentStatus, [childID]: childStatus } }),
    messages: async ({ path }: SessionPath) => ({
      data: path.id === parentID ? parentHistory : path.id === childID ? childHistory : [],
    }),
    todo: async () => ({ data: [] }),
    abort: async () => {
      childStatus = idle
      return { data: true }
    },
    promptAsync: async ({ path, body }: Parameters<PluginInput["client"]["session"]["promptAsync"]>[0]) => {
      const parts = body?.parts?.filter((part) => part.type === "text") ?? []
      const created = Date.now()
      if (path.id === childID) {
        childStatus = busy
        childHistory.push({
          info: { id: `msg_000000000002${suffix}`, sessionID: childID, role: "user", time: { created } },
          parts,
        })
        childStarted.resolve()
      }
      if (path.id === parentID) {
        const messageID = body?.messageID ?? `msg_000000000003${suffix}_${parentDeliveries.length}`
        parentHistory.push({ info: { id: messageID, sessionID: parentID, role: "user", time: { created } },
          parts: parts.map((part, index) => ({ ...part, id: part.id ?? `prt_${parentDeliveries.length}_${index}` })) })
        const delivery = { messageID, created, noReply: body?.noReply === true, text: parts.map((part) => part.text).join("\n") }
        admissions[parentDeliveries.length]?.resolve(delivery)
        parentDeliveries.push(delivery)
      }
      return {}
    },
  })
  const pluginContext: PluginInput = {
    client,
    project: { id: "interrupted-task-recovery", worktree: directory, time: { created: 1 } },
    directory,
    worktree: directory,
    experimental_workspace: { register: () => {} },
    serverUrl,
    $,
  }
  const hosts: Array<{
    readonly manager: BackgroundManager
    readonly ledger: ReturnType<typeof createRunningJobsLedger>
  }> = []
  const openHost = () => {
    const manager = new BackgroundManager({ pluginContext })
    const ledger = createRunningJobsLedger({
      backgroundManager: manager,
      bashBackgroundManager: { listAll: () => [] },
      argv: [],
      root: join(directory, "running-jobs"),
      pid: process.pid + hosts.length,
      isAlive: () => false,
    })
    const host = { manager, ledger, receiveFirstMessage: withRunningJobsClaim(ledger, async () => {}) }
    hosts.push(host)
    return host
  }

  async function receiveWake(host: ReturnType<typeof openHost>, admission: Promise<ParentDelivery>) {
    const manager = host.manager
    const wakeSettled = manager.awaitScheduledFlush(parentID, manager.getScheduledFlushSettledCount(parentID))
    await host.receiveFirstMessage({ sessionID: parentID }, undefined)
    const delivery = await awaitWithinTestBudget(admission, "the recovered parent's SDK prompt")
    // The flush writes a continuation marker after admission, even if the assertion below fails.
    await awaitWithinTestBudget(wakeSettled, "the recovered parent wake flush to settle")
    return delivery
  }

  function acknowledge(manager: BackgroundManager, delivery: ParentDelivery): void {
    const created = delivery.created + 1
    const info = {
      id: `msg_ffffffffffff${suffix}`,
      sessionID: parentID,
      parentID: delivery.messageID,
      role: "assistant",
      time: { created, completed: created },
      finish: "stop",
    } as const
    parentHistory.push({ info, parts: [{ type: "text", text: "I saw the interruption." }] })
    manager.handleEvent({ type: "message.updated", properties: { info } })
  }

  async function closeHost({ ledger, manager }: ReturnType<typeof openHost>, killed = false): Promise<void> {
    // A killed process leaves its last write, without the receipts that came after it.
    if (!killed) {
      ledger.flush()
      ledger.shutdown()
    }
    await manager.shutdown()
    releasePromptAsyncReservation(parentID, "background-agent-parent-wake")
  }

  try {
    // given
    const owner = openHost()
    const task = await owner.manager.launch({
      agent: "explore",
      description: "Review the report",
      prompt: "Review the report without finishing before the stop",
      model: { providerID: "openai", modelID: "review-model" },
      parentSessionId: parentID,
      parentMessageId: parentMessageID,
      wake: "none",
    })
    await awaitWithinTestBudget(childStarted.promise, "the original child prompt admission")
    await closeHost(owner)
    releasePromptAsyncReservation(childID, "background-agent-launch")

    // when
    const reopened = openHost()
    if (acknowledged) {
      childStatus = busy
      await reopened.receiveFirstMessage({ sessionID: parentID }, undefined)
      expect(reopened.manager.listUndeliveredParentWakes()).toEqual([])
      expect(parentDeliveries).toHaveLength(0)
      childStatus = idle
    }
    const delivery = await receiveWake(reopened, parentAdmitted.promise)

    // then
    expect(delivery.noReply).toBe(false)
    expect(delivery.text).toContain("<task-notification>")
    if (!task.runId) throw new Error("missing run identity")
    const noticeFields = [...delivery.text.matchAll(/<(task-id|session-id|run-id|status)>([^<]+)<\/\1>/g)].map(
      ([, field, value]) => [field, value] as const,
    )
    expect(Object.fromEntries(noticeFields)).toEqual({
      "task-id": task.id,
      "session-id": childID,
      "run-id": task.runId,
      status: "interrupted",
    })
    expect(noticeFields).toHaveLength(4)

    if (acknowledged) acknowledge(reopened.manager, delivery)
    const displaced = _scenario === "admitted before another unread input" || _scenario === "admitted before an unrelated answered input"
    if (_scenario === "followed by unrelated output") {
      acknowledge(reopened.manager, { ...delivery, messageID: parentMessageID })
    }
    if (!acknowledged && !displaced && _scenario !== "admitted without an assistant row" && _scenario !== "present in an unkeyed grouped notice") {
      parentHistory.push({ info: { id: "msg_failed_reply", sessionID: parentID, parentID: delivery.messageID,
        role: "assistant", finish: "error", time: { created: delivery.created + 2, completed: delivery.created + 2 } }, parts: [] })
    }
    if (_scenario === "present in an unkeyed grouped notice") {
      const index = parentHistory.findIndex(({ info }) => info.id === delivery.messageID)
      const originalRow = parentHistory[index]
      if (!originalRow) throw new Error("missing admitted notice")
      parentHistory[index] = { info: originalRow.info, parts: [{ type: "text", synthetic: true, id: "prt_old_group",
        text: `<system-reminder>\n[BACKGROUND TASK GROUP COMPLETE]\n<task-notification>\n<task>\n<run-id>${task.runId}</run-id>\n</task>\n</task-notification>\n</system-reminder>` }] }
    }
    await closeHost(reopened, _scenario === "present in an unkeyed grouped notice")

    if (displaced) {
      const anotherInput = "msg_unrelated_after_wake"
      parentHistory.push({ info: { id: anotherInput, sessionID: parentID, role: "user", time: { created: delivery.created + 1 } },
        parts: [{ type: "text", text: "Unrelated input" }] })
      if (_scenario === "admitted before an unrelated answered input") {
        acknowledge(reopened.manager, { ...delivery, messageID: anotherInput })
      }
      const replay = openHost()
      parentStatus = busy
      await replay.receiveFirstMessage({ sessionID: parentID }, undefined)
      await replay.manager["flushPendingParentWake"](parentID)
      expect(parentDeliveries).toHaveLength(1)
      parentStatus = idle
      const elapsed = spyOn(Date, "now").mockReturnValue(delivery.created + 15_000)
      try {
        await replay.manager["flushPendingParentWake"](parentID)
      } finally { elapsed.mockRestore() }
      expect(resumed).toEqual([])
      expect(parentDeliveries).toHaveLength(2)
      const pointer = parentDeliveries[1]
      if (!pointer) throw new Error("missing recovery reference")
      expect(pointer.noReply).toBe(false)
      expect(pointer.text.match(/<resume-run-id>([^<]+)<\/resume-run-id>/)?.[1]).toBe(task.runId)
      expect(pointer.text).not.toContain("<task-notification>")
      await replay.manager.recoverInterruptedTaskRuns(parentID)
      await replay.manager["flushPendingParentWake"](parentID)
      expect(parentDeliveries).toHaveLength(2)
      acknowledge(replay.manager, pointer)
      await closeHost(replay)
      const restartedAgain = openHost()
      await restartedAgain.receiveFirstMessage({ sessionID: parentID }, undefined)
      expect(restartedAgain.manager.listUndeliveredParentWakes()).toEqual([])
      expect(parentDeliveries).toHaveLength(2)
      return
    }

    if (_scenario === "admitted without an assistant row" || _scenario === "already followed by an admitted pointer" ||
      _scenario === "present in an unkeyed grouped notice") {
      if (_scenario === "already followed by an admitted pointer") {
        const pointer = recoveryPointerText(task.runId)
        const identity = identifyRunWakePart(parentID, stripInternalInitiatorMarkers(delivery.text), pointer)
        parentHistory.push({ info: { id: "msg_live_pointer", sessionID: parentID, role: "user", time: { created: delivery.created + 1 } },
          parts: [{ ...runWakePromptPart(identity, false), id: "prt_live_pointer" }] })
      }
      const replay = openHost()
      await replay.receiveFirstMessage({ sessionID: parentID }, undefined)
      await replay.manager["flushPendingParentWake"](parentID)
      expect(parentDeliveries).toHaveLength(1)
      const wake = replay.manager.listUndeliveredParentWakes().find(({ sessionID }) => sessionID === parentID)
      if (_scenario === "present in an unkeyed grouped notice") {
        expect(wake?.holdReason).toBe("legacy-group-admission-unverified")
        expect(resumed).toEqual([])
      } else {
        const expected = _scenario === "already followed by an admitted pointer" ? "msg_live_pointer" : delivery.messageID
        expect(resumed).toEqual([[expected]])
        expect(wake?.holds?.map(({ reason }) => reason)).toContain("admitted-awaiting-consumption")
      }
      return
    }
    if (!acknowledged) {
      const replay = openHost()
      await replay.receiveFirstMessage({ sessionID: parentID }, undefined)
      await replay.manager["flushPendingParentWake"](parentID)
      const pointer = await awaitWithinTestBudget(pointerAdmitted.promise, "the recovery pointer after the receipt check")
      expect(pointer.noReply).toBe(false)
      expect(pointer.text.match(/<resume-run-id>([^<]+)<\/resume-run-id>/)?.[1]).toBe(task.runId)
      expect(pointer.text).not.toContain("<task-notification>")
      acknowledge(replay.manager, pointer)
      await closeHost(replay)
    }

    const restartedAgain = openHost()
    await restartedAgain.receiveFirstMessage({ sessionID: parentID }, undefined)
    expect(restartedAgain.manager.listUndeliveredParentWakes()).toEqual([])
    expect(parentDeliveries).toHaveLength(acknowledged ? 1 : 2)
  } finally {
    for (const { ledger, manager } of hosts) {
      ledger.shutdown()
      await manager.shutdown()
    }
    releasePromptAsyncReservation(childID, "background-agent-launch")
    releasePromptAsyncReservation(parentID, "background-agent-parent-wake")
    if (previousDataHome === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = previousDataHome
    rmSync(directory, { recursive: true, force: true })
  }
})
