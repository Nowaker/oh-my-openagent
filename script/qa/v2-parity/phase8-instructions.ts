import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import type { ParityProbe } from "./contracts"
import { phase8Turn, receipt } from "./phase8-turn"

const marker = "PHASE8_AGENTS_MD_MARKER"
const userText = "AGENTS.md delivery fixture."

export const phase8InstructionProbes: readonly ParityProbe[] = [
  {
    id: "agents-md-hephaestus-native",
    label: "v2 delivers project AGENTS.md to Hephaestus without rewriting the user's text",
    async run(context) {
      const result = await phase8Turn(context, {
        id: "agents-md-hephaestus-native",
        agent: "hephaestus",
        model: "gpt-6.1-sol",
        prompt: userText,
        prepare(sandbox) {
          // The sandbox default turns off project instruction discovery, which a live host keeps on.
          delete sandbox.env["OPENCODE_DISABLE_PROJECT_CONFIG"]
          writeFileSync(join(sandbox.project, "AGENTS.md"), `# Fixture rules\n${marker}\n`)
        },
        handler: () => () => ({ kind: "text", text: "AGENTS.md fixture done." }),
      })
      const primary = result.requests.filter((request) => (request.tools?.length ?? 0) > 0)
      const delivered = primary.filter((request) => JSON.stringify(request.messages).includes(marker)).length
      const userMessages = primary.flatMap((request) =>
        request.messages.filter((message) => message.role === "user").map((message) => JSON.stringify(message.content)),
      )
      const rewritten = userMessages.filter((text) => text.includes(userText) && text.includes(marker)).length
      receipt(result, "agents-md-receipt.json", { primary: primary.length, delivered, rewritten, model: primary[0]?.model })
      assert.equal(result.terminal, "session.execution.succeeded", "Hephaestus turn failed")
      assert.ok(primary.length > 0, "No Hephaestus model request reached the provider")
      assert.equal(delivered, primary.length, "AGENTS.md was missing from a Hephaestus model request")
      assert.equal(rewritten, 0, "AGENTS.md was spliced into the user's own text part")
      return {
        status: "pass",
        detail: `AGENTS.md reached ${delivered}/${primary.length} Hephaestus requests; user text untouched`,
      }
    },
  },
]
