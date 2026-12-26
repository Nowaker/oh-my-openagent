export type CompactionAgentConfigCheckpoint = {
  agent?: string
  model?: { providerID: string; modelID: string; variant?: string }
  tools?: Record<string, boolean>
}

const checkpoints = new Map<string, { config: CompactionAgentConfigCheckpoint; usable: boolean }>()

function cloneCheckpoint(checkpoint: CompactionAgentConfigCheckpoint): CompactionAgentConfigCheckpoint {
  return {
    ...(checkpoint.agent ? { agent: checkpoint.agent } : {}),
    ...(checkpoint.model
      ? {
          model: {
            providerID: checkpoint.model.providerID,
            modelID: checkpoint.model.modelID,
            ...(checkpoint.model.variant ? { variant: checkpoint.model.variant } : {}),
          },
        }
      : {}),
    ...(checkpoint.tools ? { tools: { ...checkpoint.tools } } : {}),
  }
}

export function setCompactionAgentConfigCheckpoint(
  sessionID: string,
  checkpoint: CompactionAgentConfigCheckpoint,
): void {
  checkpoints.set(sessionID, { config: cloneCheckpoint(checkpoint), usable: true })
}

export function getCompactionAgentConfigCheckpoint(sessionID: string): CompactionAgentConfigCheckpoint | undefined {
  const checkpoint = checkpoints.get(sessionID)
  return checkpoint ? cloneCheckpoint(checkpoint.config) : undefined
}

export function getUsableCompactionAgentConfigCheckpoint(sessionID: string): CompactionAgentConfigCheckpoint | undefined {
  const checkpoint = checkpoints.get(sessionID)
  return checkpoint?.usable ? cloneCheckpoint(checkpoint.config) : undefined
}

export function invalidateCompactionAgentConfigCheckpoint(sessionID: string): void {
  const checkpoint = checkpoints.get(sessionID)
  if (checkpoint) checkpoint.usable = false
}

export function clearCompactionAgentConfigCheckpoint(sessionID: string): void {
  checkpoints.delete(sessionID)
}
