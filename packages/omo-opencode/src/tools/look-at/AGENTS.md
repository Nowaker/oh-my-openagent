# src/tools/look-at/ -- Image and PDF Analysis Tool

**Generated:** 2026-05-18

## OVERVIEW

26 files. The `look_at` tool delegates image, PDF, and diagram analysis to the `multimodal-looker` subagent. With several models the looks run as one background group with one notice. Conditional gate: tool is only registered when `multimodal-looker` is not in `disabled_agents`. Default subagent route: GPT-5.6 Sol at low effort through OpenAI, OpenCode, or Vercel.

## EXECUTION FLOW

1. **Args** (`look-at-arguments.ts`) -- normalize `file_path`/`image_data` aliases, validate one-of requirement, reject remote URLs
2. **Prep** (`look-at-input-preparer.ts`) -- resolve path, detect MIME from extension or Base64 header, convert unsupported images to JPEG
3. **Who looks** (`look-at-models.ts`) -- `models`, `provider`, a person's pick, or `look_at.default_models`; named models are checked against the engine first
4. **Several models** (`look-at-group.ts`) -- one background task per model, one group, a time limit each; the call returns at once. One model goes on below
5. **Spawn** (`look-at-session-runner.ts`) -- create child session with `multimodal-looker` agent, attach file as message part, disable `task`/`call_omo_agent`/`look_at` to prevent recursion
6. **Poll** (`session-poller.ts`) -- wait until idle (1s interval, `look_at.timeout_seconds` in all)
7. **Extract** (`assistant-message-extractor.ts`) -- pull latest assistant text from session messages
8. **Return** -- summary text back to caller

## FILE CATALOG

| File | Responsibility |
|------|----------------|
| `tools.ts` | `createLookAt()` factory -- tool schema + entry point |
| `look-at-arguments.ts` | Zod arg schema, normalize aliases, validate inputs |
| `look-at-input-preparer.ts` | Build `LookAtFilePart` from path or base64; trigger conversion if needed |
| `look-at-models.ts` | Who looks at the files of a call |
| `look-at-group.ts` | Several models as one background group, and their time limits |
| `model-input-support.ts` | What the engine says about a model: offered here, and able to read the files |
| `look-at-prompt.ts` | System prompt for the multimodal session |
| `look-at-session-runner.ts` | Orchestrate child session creation, prompt dispatch, message fetch |
| `session-poller.ts` | Poll session status until idle |
| `assistant-message-extractor.ts` | Extract latest assistant text from raw session messages |
| `image-converter.ts` | Convert HEIC/WebP/RAW/PSD to JPEG via sips or ImageMagick |
| `mime-type-inference.ts` | Detect MIME from file extension or Base64 header |
| `missing-file-error.ts` | Clear `ENOENT` error message when file is missing |
| `multimodal-agent-metadata.ts` | Resolve actual model for multimodal-looker from config or dynamic pipeline |
| `multimodal-fallback-chain.ts` | Build vision-capable fallback chain: GPT-5.6 Sol, Kimi K3, GLM-4.6V, GPT-5 Nano |
| `constants.ts` | `MULTIMODAL_LOOKER_AGENT`, `LOOK_AT_DESCRIPTION` |
| `types.ts` | `LookAtArgs` interface |

## GATE

Conditional. Tool is registered only when `multimodal-looker` is absent from `disabled_agents`.

## USE CASE

PDFs, screenshots, diagrams: what they show, and faults against what the goal says should be there. Sizes in a report are estimates. The measurement is in `.vibeterm/forklog/look-at-several-models.md`.

## DISTINCTION

This is the TOOL that DELEGATES TO the `multimodal-looker` AGENT. The agent lives in `src/agents/builtin-agents/multimodal-looker.ts`; this tool is the invocation harness.

## NOTES

- Temporary converted images are cleaned up in `finally` blocks
- The subagent has `read` tool disabled by default (`READ_ENABLED = false`); the file is passed as an attachment
