export type ReserveOwnerWork = () => Disposable

export type OwnerIdleCounts = {
  readonly queuedTasks: number
  readonly runningTasks: number
  readonly pendingParentWakes: number
  readonly monitors: number
}

export type ReadOwnerIdleCounts = () => OwnerIdleCounts | undefined

export class OwnerWorkAdmissionError extends Error {
  constructor(readonly kind: "held" | "closed") {
    super(kind === "held" ? "OpenCode owner is sealed for restart" : "OpenCode owner work admission is closed")
    this.name = "OwnerWorkAdmissionError"
  }
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null
}

function syncMethod(value: unknown): value is (...args: never[]) => unknown {
  return typeof value === "function" && Object.prototype.toString.call(value) === "[object Function]"
}

function isThenable(value: object): boolean {
  return "then" in value && typeof value.then === "function"
}

function readDisposable(value: unknown, onInvalid: () => TypeError): Disposable {
  if (!isObject(value) || isThenable(value) || !(Symbol.dispose in value)) throw onInvalid()
  const dispose = value[Symbol.dispose]
  if (!syncMethod(dispose)) throw onInvalid()
  return {
    [Symbol.dispose]() {
      let result: unknown
      try {
        result = Reflect.apply(dispose, value, [])
      } catch (cause) {
        throw new TypeError(onInvalid().message, { cause })
      }
      if (isObject(result) && isThenable(result)) throw onInvalid()
    },
  }
}

export function createOwnerIdleParticipant(input: unknown) {
  if (!isObject(input) || !("ownerQuiescence" in input)) return undefined
  const owner = input.ownerQuiescence
  if (!isObject(owner) || !("omoIdleV1" in owner)) return undefined
  const participant = owner.omoIdleV1
  if (!isObject(participant) || !("register" in participant) || !("reserve" in participant)) return undefined
  const { register, reserve } = participant
  if (!syncMethod(register) || !syncMethod(reserve)) return undefined

  let registration: Disposable | undefined
  let registrationAttempted = false
  let disposal: Promise<void> | undefined
  let protocolValid = true

  function invalidResult(method: string): TypeError {
    protocolValid = false
    return new TypeError(`Invalid ownerQuiescence.omoIdleV1 ${method} result`)
  }

  const reserveOwnerWork: ReserveOwnerWork = () => {
    if (disposal !== undefined) throw new OwnerWorkAdmissionError("closed")
    let result: unknown
    try {
      result = Reflect.apply(reserve, participant, [])
    } catch (cause) {
      throw new TypeError(invalidResult("reserve").message, { cause })
    }
    if (!isObject(result) || isThenable(result) || !("kind" in result)) throw invalidResult("reserve")
    if (result.kind === "held" || result.kind === "closed") throw new OwnerWorkAdmissionError(result.kind)
    if (result.kind !== "admitted" || !("hold" in result)) throw invalidResult("reserve")
    return readDisposable(result.hold, () => invalidResult("reservation disposal"))
  }

  return {
    reserveOwnerWork,
    register(readCounts: ReadOwnerIdleCounts, coverage: () => boolean): void {
      if (registrationAttempted || disposal !== undefined) {
        protocolValid = false
        throw new Error("Owner idle reader registration is not available")
      }
      registrationAttempted = true
      const read: ReadOwnerIdleCounts = () =>
        registration !== undefined && protocolValid && disposal === undefined && coverage() === true
          ? readCounts()
          : undefined
      const result: unknown = Reflect.apply(register, participant, [read])
      registration = readDisposable(result, () => invalidResult("register"))
    },
    dispose(shutdown: () => Promise<boolean>): Promise<void> {
      disposal ??= Promise.resolve().then(async () => {
        if (!(await shutdown()) || !protocolValid) throw new Error("OMO shutdown did not establish complete owner cleanup")
        registration?.[Symbol.dispose]()
        registration = undefined
      })
      return disposal
    },
  }
}
