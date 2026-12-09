import type { LogFields, Logger, LogLevel } from "../platform/logger"

export interface LogRecord {
  level: LogLevel
  scope: string
  event: string
  fields: LogFields
}

/** The fewest characters of a sample that `assertNoContent` looks for: a shorter one would match by accident. */
export const SHORTEST_SAMPLE = 4

/** A logger that keeps every record as it was given, at every level, so a test can read them and check them for content. */
export class MemoryLogger implements Logger {
  private readonly kept: LogRecord[] = []

  get records(): readonly LogRecord[] {
    return this.kept
  }

  debug(scope: string, event: string, fields?: LogFields): void {
    this.keep("debug", scope, event, fields)
  }

  info(scope: string, event: string, fields?: LogFields): void {
    this.keep("info", scope, event, fields)
  }

  warn(scope: string, event: string, fields?: LogFields): void {
    this.keep("warn", scope, event, fields)
  }

  error(scope: string, event: string, fields?: LogFields): void {
    this.keep("error", scope, event, fields)
  }

  /**
   * Throws if the scope, event or fields of any record, written as JSON, contain one of the samples, ignoring case.
   * Samples of three characters or fewer are skipped: they would match by accident.
   */
  assertNoContent(samples: string[]): void {
    for (const sample of samples.filter((candidate) => candidate.length >= SHORTEST_SAMPLE)) {
      // The sample is escaped the way the record is, so one holding a quote or a line break is still found.
      const needle = JSON.stringify(sample).slice(1, -1).toLowerCase()
      const leak = this.kept.find(({ scope, event, fields }) => JSON.stringify([scope, event, fields]).toLowerCase().includes(needle))
      if (leak !== undefined) throw new Error(`the log record ${leak.scope}/${leak.event} contains the sample ${JSON.stringify(sample)}`)
    }
  }

  private keep(level: LogLevel, scope: string, event: string, fields: LogFields = {}): void {
    this.kept.push({ level, scope, event, fields })
  }
}
