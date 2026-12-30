import { describe, expect, mock, test } from "bun:test"
import { createOpencodeClient } from "@opencode-ai/sdk"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { getSessionActivityFromClient } from "./session-activity"
import { checkSessionExistence } from "./session-existence"
import type { OpencodeClient } from "./opencode-client"

function clientThatRejects(error: unknown): OpencodeClient {
  return unsafeTestValue<OpencodeClient>({
    session: {
      abort: mock(() => Promise.resolve()),
      get: mock(() => Promise.reject(error)),
    },
  })
}

function clientThatReturnsError(error: unknown): OpencodeClient {
  return unsafeTestValue<OpencodeClient>({
    session: {
      abort: mock(() => Promise.resolve()),
      get: mock(() => Promise.resolve({ error })),
    },
  })
}

const UNREACHABLE = new Error("Unable to connect. Is the computer able to access the url?")

describe("session reads against an unreachable server", () => {
  test("#given the server cannot be reached #when checking existence #then nothing is known about the session", async () => {
    expect(await checkSessionExistence(clientThatRejects(UNREACHABLE), "ses-1")).toBe("unknown")
  })

  test("#given the server cannot be reached #when reading activity #then the answer is unavailable", async () => {
    const lookup = await getSessionActivityFromClient(clientThatRejects(UNREACHABLE), "ses-1")
    expect(lookup.type).toBe("unavailable")
  })

  test("#given a rejected connection reported in the response #when checking existence #then it is treated the same as a thrown one", async () => {
    const connectionRefused = { message: "connect ECONNREFUSED 127.0.0.1:4096" }
    expect(await checkSessionExistence(clientThatReturnsError(connectionRefused), "ses-1")).toBe("unknown")
  })

  test("#given the server says that the session is not found #when checking existence through the SDK #then it is missing", async () => {
    const client = createOpencodeClient({
      baseUrl: "http://127.0.0.1:1",
      fetch: async () => Response.json({ name: "NotFoundError", data: { message: "Session not found: ses-1" } }, { status: 404 }),
    })
    expect(await checkSessionExistence(unsafeTestValue<OpencodeClient>(client), "ses-1")).toBe("missing")
  })

  test("#given an error that only mentions something missing #when checking existence #then the answer stays unknown", async () => {
    expect(await checkSessionExistence(clientThatReturnsError({ message: "upstream route not found" }), "ses-1")).toBe("unknown")
    expect(await checkSessionExistence(clientThatRejects(new Error("required header missing")), "ses-1")).toBe("unknown")
  })

  test("#given a real server error #when checking existence #then the answer stays unknown", async () => {
    const serverError = { status: 500, message: "internal server error" }
    expect(await checkSessionExistence(clientThatReturnsError(serverError), "ses-1")).toBe("unknown")
  })

  test("#given a real server error #when reading activity #then the answer stays unavailable", async () => {
    const serverError = { status: 500, message: "internal server error" }
    const lookup = await getSessionActivityFromClient(clientThatReturnsError(serverError), "ses-1")
    expect(lookup.type).toBe("unavailable")
  })
})
