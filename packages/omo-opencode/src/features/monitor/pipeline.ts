import type { MonitorBatcher } from "./batcher"
import type { LineStream, LineStreamResult } from "./line-stream"
import type { MonitorRingBuffer } from "./ring-buffer"
import type { MonitorCounters, OutputBatch, OutputLine, OutputStreamType } from "./types"

interface MonitorFilter {
  matches(text: string): boolean
}

interface MonitorPipelineComponents {
  lineStream: Record<OutputStreamType, LineStream>
  filter: MonitorFilter
  ring: MonitorRingBuffer
  batcher: MonitorBatcher
  /** Receives every line of both streams, e.g. the monitor's output file. */
  sink?: { write(line: OutputLine): void; close(): void }
  /** How much of stdout an earlier process already reported. */
  stdoutStart?: number
  /** Where the shell put words of its own into stdout, in bytes from its start. Known before they are printed. */
  remarks?: () => readonly { readonly from: number; readonly to: number }[]
  /** A matching stdout line that was cut at its limit, and so passed on before it was over, has its `end` now. */
  onLineEnd?(line: OutputLine): void
}

/** What every remark of Vibeterm's shell begins with. A command can print the same, so only its place says whose it is. */
const REMARK = "[vibeterm] "

interface MonitorPipelineDeps {
  stdout: ReadableStream<Uint8Array>
  stderr: ReadableStream<Uint8Array>
  log(error: unknown): void
}

interface MonitorPipeline {
  onBatch(cb: (batch: OutputBatch) => void): void
  counters(): MonitorCounters
  isStopped(): boolean
  stop(): void
}

type ByteStreamReader = ReturnType<ReadableStream<Uint8Array>["getReader"]>

export function createMonitorPipeline(
  components: MonitorPipelineComponents,
  deps: MonitorPipelineDeps,
): MonitorPipeline {
  const readers = new Set<ByteStreamReader>()
  let stopped = false
  let nextSequence = 1
  let stdoutBytes = components.stdoutStart ?? 0
  /** Where the next line of stdout begins. */
  let lineStart = stdoutBytes
  /** The matching line that was cut and still goes on. */
  let cutLine: OutputLine | undefined

  /** A line without what the shell added to it, which goes to the end of the line; undefined when that is all of it. */
  function ownText(text: string, start: number, end: number): string | undefined {
    const at = text.indexOf(REMARK)
    const place = at < 0 ? undefined : components.remarks?.().find(({ from, to }) => from < end && to > start)
    if (!place) return text
    return place.from <= start ? undefined : text.slice(0, at)
  }

  function pushDecodedLine(stream: OutputStreamType, decodedLine: { text: string; truncated?: boolean }, end?: number): void {
    if (stopped) {
      return
    }

    const outputLine: OutputLine = {
      stream,
      seq: nextSequence,
      text: decodedLine.text,
    }
    nextSequence += 1

    if (decodedLine.truncated) {
      outputLine.truncated = true
    }
    if (end !== undefined) outputLine.end = end

    components.sink?.write(outputLine)
    // Only stdout lines are events; stderr is kept for the output file and the ring. So is what Vibeterm's shell remarks.
    const own = stream === "stdout" ? ownText(outputLine.text, lineStart, end ?? stdoutBytes) : undefined
    if (stream === "stdout" && end !== undefined) lineStart = end
    const matched = own !== undefined && components.filter.matches(own)
    components.ring.push(outputLine, matched)
    if (matched) {
      const event = own === outputLine.text ? outputLine : { ...outputLine, text: own }
      if (end === undefined) cutLine = event
      components.batcher.push(event)
    }
  }

  function endCutLine(end: number): void {
    lineStart = end
    if (!cutLine) return
    cutLine.end = end
    components.onLineEnd?.(cutLine)
    cutLine = undefined
  }

  /** `ends`: that of each line. Only the last one can be without, when it was cut and still goes on. */
  function consumeLineStreamResult(stream: OutputStreamType, result: LineStreamResult, ends: readonly number[] = []): void {
    result.lines.forEach((decodedLine, index) => pushDecodedLine(stream, decodedLine, ends[index]))
  }

  /** Where each line that ends in this chunk ends in the whole of stdout. */
  function lineEnds(chunk: Uint8Array): number[] {
    const ends: number[] = []
    for (let at = chunk.indexOf(0x0a); at >= 0; at = chunk.indexOf(0x0a, at + 1)) ends.push(stdoutBytes + at + 1)
    stdoutBytes += chunk.length
    return ends
  }

  function flushLineStream(stream: OutputStreamType): void {
    const result = components.lineStream[stream].flush()
    consumeLineStreamResult(stream, result, stream === "stdout" ? result.lines.map(() => stdoutBytes) : [])
  }

  function flushAllLineStreams(): void {
    flushLineStream("stdout")
    flushLineStream("stderr")
  }

  function cancelReaders(): void {
    for (const reader of readers) {
      void reader.cancel().catch((error) => deps.log(error))
    }
  }

  function finish(): void {
    if (stopped) {
      return
    }

    components.batcher.flushNow()
    stopped = true
    components.sink?.close()
  }

  function stopReading(): void {
    if (stopped) {
      return
    }

    flushAllLineStreams()
    components.batcher.flushNow()
    stopped = true
    components.sink?.close()
    cancelReaders()
  }

  async function readStream(
    stream: OutputStreamType,
    input: ReadableStream<Uint8Array>,
    lineStream: LineStream,
  ): Promise<void> {
    const reader = input.getReader()
    readers.add(reader)

    try {
      while (!stopped) {
        const result = await reader.read()
        if (stopped) {
          break
        }

        if (result.done) {
          flushLineStream(stream)
          break
        }

        const inCutLine = lineStream.isInCutLine
        const ends = stream === "stdout" ? lineEnds(result.value) : []
        const fed = lineStream.feed(result.value)
        // A binary chunk is one line, whatever is in it: it counts up to its first newline.
        if (inCutLine && !fed.lines[0]?.binary) {
          const end = ends.shift()
          if (end !== undefined) endCutLine(end)
        }
        consumeLineStreamResult(stream, fed, ends)
      }
    } finally {
      readers.delete(reader)
      reader.releaseLock()
    }
  }

  async function readLoop(): Promise<void> {
    await Promise.all([
      readStream("stdout", deps.stdout, components.lineStream.stdout),
      readStream("stderr", deps.stderr, components.lineStream.stderr),
    ])
    finish()
  }

  void readLoop().catch((error) => {
    if (stopped) {
      return
    }

    deps.log(error)
    components.batcher.flushNow()
    stopped = true
    cancelReaders()
  })

  return {
    onBatch(cb: (batch: OutputBatch) => void): void {
      components.batcher.onBatch(cb)
    },
    counters(): MonitorCounters {
      return components.ring.getCounters()
    },
    isStopped(): boolean {
      return stopped
    },
    stop(): void {
      stopReading()
    },
  }
}
