export const MULTIMODAL_LOOKER_AGENT = "multimodal-looker" as const

/* Measured on Jan 2, 2027 (`.vibeterm/forklog/look-at-several-models.md`): told what should be there, Claude and GPT each
   found all 13 faults on made-up pages, and Claude all five on real ones. Not told, each found two of those five. Every
   session pays for this text. */
export const LOOK_AT_DESCRIPTION = `Have a vision model look at images, PDFs or diagrams and report what they show, or the faults on a page. For faults, say in goal what should be there or add a picture of the right version as the second file: without that, models miss what is absent. Pixel sizes in a report are estimates; take exact values from the source or CSS. To be sure, ask two models with models: ["openai", "anthropic"]; their reports come together in one later message. Where they disagree, trust the one with more faults and look at that place again.`

export const LOOK_AT_PROVIDER_DESCRIPTION = ` provider asks one provider's configured model and waits for it.`
