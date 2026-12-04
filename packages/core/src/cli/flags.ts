import { parseArgs, type ParseArgsOptionsConfig } from "node:util"
import { errorCode, KurokoError } from "../platform/errors"

/** Thrown for a command line that cannot be understood; its message never repeats what was typed. */
export class UsageError extends KurokoError {}

const PARSE_FAILURES: Readonly<Record<string, string>> = {
  ERR_PARSE_ARGS_UNKNOWN_OPTION: "unknown option",
  ERR_PARSE_ARGS_INVALID_OPTION_VALUE: "an option is missing its value, or was given one it does not take",
  ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL: "unexpected argument"
}

/** Reads `--name value` flags and nothing else, or throws UsageError saying what kind of mistake the arguments hold. */
export function parseFlags<const T extends ParseArgsOptionsConfig>(args: string[], options: T) {
  try {
    return parseArgs({ args, options, strict: true, allowPositionals: false }).values
  } catch (err) {
    const reason = PARSE_FAILURES[String(errorCode(err))]
    if (reason === undefined) throw err
    throw new UsageError(reason)
  }
}

/** The folder a `--home` flag names, or throws UsageError for an empty one, which would otherwise mean the working directory. */
export function homeFlag(value: string): string {
  if (value === "") throw new UsageError("--home needs a folder")
  return value
}
