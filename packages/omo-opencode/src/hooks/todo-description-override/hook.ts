import { z } from "zod"
import { TODO_FORMAT_RULES, TODOWRITE_DESCRIPTION } from "./description"

/** The schema of an OpenCode whose todos have numbers: a call there names only what changes, and only its own description says how. */
const NumberedTodos = z.object({
  properties: z.object({
    todos: z.object({
      items: z.object({ properties: z.object({ id: z.unknown().refine((id) => id !== undefined) }) }),
    }),
  }),
})

export function createTodoDescriptionOverrideHook() {
  return {
    "tool.definition": async (
      input: { toolID: string },
      output: { description: string; parameters: unknown; jsonSchema?: unknown },
    ) => {
      if (input.toolID === "todowrite") {
        output.description = NumberedTodos.safeParse(output.jsonSchema).success
          ? `${output.description.trimEnd()}\n\n${TODO_FORMAT_RULES}`
          : TODOWRITE_DESCRIPTION
      }
    },
  }
}
