# src/tools/delegate-task/ — Task Delegation Engine

**Generated:** 2026-05-15

## OVERVIEW

The `task` tool implementation delegates work to subagents via background or sync sessions. It resolves categories, models, skills, and manages both async and synchronous execution flows. Harness-neutral task selection and retry primitives are extracted to [`packages/delegate-core/`](../../../../../packages/delegate-core); this directory keeps OpenCode session/tool execution wiring. Built-in categories are defined alongside user category overrides.

## TWO EXECUTION MODES

| Mode | Flow | Use Case |
|------|------|----------|
| **Background** (`run_in_background=true`) | Launch → BackgroundManager → poll → notify parent | The standard spawn for every target (explore, librarian, categories); the parent keeps working or ends its response and the completion notification wakes it |
| **Sync** (`run_in_background=false`) | Create session → send prompt → poll until idle → return result | A short child whose result gates the parent's very next call |

## KEY FILES

| File | Purpose |
|------|---------|
| `tools.ts` | `createDelegateTask()` factory — main entry point |
| `executor.ts` | Route to background or sync execution |
| `types.ts` | `DelegateTaskArgs`, `DelegateTaskToolOptions`, `ToolContextWithMetadata` |
| `category-resolver.ts` | Map category name → model + config |
| `subagent-resolver.ts` | Map subagent_type → agent + model |
| `model-selection.ts` | Model availability checking + fallback |
| `skill-resolver.ts` | Resolve `load_skills[]` → skill content for injection |
| `prompt-builder.ts` | Build system/user prompt with skill content, categories |

## SYNC EXECUTION CHAIN

```
sync-task.ts → sync-session-creator.ts → sync-prompt-sender.ts → sync-session-poller.ts → sync-result-fetcher.ts
```

Each file handles one step. `sync-continuation.ts` handles session continuation (resume with task_id).

## BACKGROUND EXECUTION

```
background-task.ts → BackgroundManager.launch() → (async polling) → background-continuation.ts
```

`background-continuation.ts` handles `task_id` resume for existing background tasks.

## CATEGORY RESOLUTION

1. Check user-defined categories (`pluginConfig.categories`)
2. Fall back to built-in 8 categories
3. Resolve model from category config
4. Check model availability → fallback if unavailable

## WHERE A CHILD RUNS

Once the child's model is chosen (pin, category, `provider`, default), only its provider may still move: `shared/provider-inheritance.ts` keeps children of an `anthropic-cybersec`, `anthropic-restricted` or loaner-tier parent (`anthropic-` / `openai-` + `prioritized` / `unrestricted`) on that provider or tier. The parent is the message that makes the call. What the engine lists comes from the engine (`shared/engine-models.ts`), never from the shared provider-models cache. A `task_id` continuation follows the parent's tier both ways unless someone else moved the child: `continuation-tier.ts`, whose comment names what the rule cannot see. Every prompt OMO sends a child must carry the internal marker, or the engine records its model as someone's choice.

## MODEL STRING PARSER

`model-string-parser.ts` handles `"model variant"` format (e.g., `"gpt-5.5 medium"` → model=`gpt-5.5`, variant=`medium`).

## UNSTABLE AGENT TRACKING

`unstable-agent-task.ts` marks tasks from categories/agents known to be unstable (e.g., free models). Enables `unstableAgentBabysitter` hook monitoring.
