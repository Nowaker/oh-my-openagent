import { describe, it, expect } from "bun:test"
import { createTodoDescriptionOverrideHook } from "./hook"
import { TODO_FORMAT_RULES, TODOWRITE_DESCRIPTION } from "./description"

describe("createTodoDescriptionOverrideHook", () => {
  describe("#given hook is created", () => {
    describe("#when tool.definition is called with todowrite", () => {
      it("#then should override the description", async () => {
        const hook = createTodoDescriptionOverrideHook()
        const output = { description: "original description", parameters: {} }

        await hook["tool.definition"]({ toolID: "todowrite" }, output)

        expect(output.description).toBe(TODOWRITE_DESCRIPTION)
      })
    })

    describe("#when the todos of this OpenCode have numbers", () => {
      it("#then its own description stays, and the rules for a todo's text follow", async () => {
        const hook = createTodoDescriptionOverrideHook()
        const id = { type: "integer" }
        const jsonSchema = { properties: { todos: { type: "array", items: { properties: { id, content: {} } } } } }
        const output = { description: "original description", parameters: {}, jsonSchema }

        await hook["tool.definition"]({ toolID: "todowrite" }, output)

        expect(output.description).toBe(`original description\n\n${TODO_FORMAT_RULES}`)
      })
    })

    describe("#when tool.definition is called with non-todowrite tool", () => {
      it("#then should not modify the description", async () => {
        const hook = createTodoDescriptionOverrideHook()
        const output = { description: "original description", parameters: {} }

        await hook["tool.definition"]({ toolID: "bash" }, output)

        expect(output.description).toBe("original description")
      })
    })

    describe("#when tool.definition is called with TodoWrite (case-insensitive)", () => {
      it("#then should not override for different casing since OpenCode sends lowercase", async () => {
        const hook = createTodoDescriptionOverrideHook()
        const output = { description: "original description", parameters: {} }

        await hook["tool.definition"]({ toolID: "TodoWrite" }, output)

        expect(output.description).toBe("original description")
      })
    })
  })
})
