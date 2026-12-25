/** What a foreground call says when its child was not stopped but goes on in the background, so that it has no result yet. */
export const MOVED_TO_BACKGROUND = "so it moved to the background as"
export const CONTINUES_IN_BACKGROUND = "SUPERVISED TASK CONTINUES IN THE BACKGROUND"

/** Whether a call's output says so. Both texts do in their first line, unlike a child's answer that quotes them. */
export function isBackgroundHandover(output: string): boolean {
  const firstLine = output.trimStart().split("\n", 1)[0] ?? ""
  return firstLine.includes(MOVED_TO_BACKGROUND) || firstLine.includes(CONTINUES_IN_BACKGROUND)
}
