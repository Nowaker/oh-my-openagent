/** Models that need the monitored route when a category does not say whether it does. */
export function isUnstableModelName(model: string): boolean {
  const name = model.toLowerCase()
  return name.includes("gemini") || name.includes("minimax")
}
