import { parseArgs, type ParseArgsOptionsConfig } from "node:util"
import { errorCode, KurokoError } from "../platform/errors"

/** Thrown for a command line that cannot be understood; its message never repeats what was typed. */
export class UsageError extends KurokoError {}

const UNEXPECTED_ARGUMENT = "unexpected argument"
const PARSE_FAILURES: Readonly<Record<string, string>> = {
  ERR_PARSE_ARGS_UNKNOWN_OPTION: "unknown option",
  ERR_PARSE_ARGS_INVALID_OPTION_VALUE: "an option is missing its value, or was given one it does not take",
  ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL: UNEXPECTED_ARGUMENT
}

/** Reads `--name value` flags and nothing else, or throws UsageError saying what kind of mistake the arguments hold. */
export function parseFlags<const T extends ParseArgsOptionsConfig>(args: string[], options: T) {
  return usage(() => parseArgs({ args, options, strict: true, allowPositionals: false }).values)
}

/**
 * Reads `--name value` flags and the one argument a command takes beside them, or throws UsageError: with `missing`
 * when that argument is absent or empty.
 */
export function parseFlagsAndArgument<const T extends ParseArgsOptionsConfig>(args: string[], options: T, missing: string) {
  const { values, positionals } = usage(() => parseArgs({ args, options, strict: true, allowPositionals: true }))
  const [argument, ...surplus] = positionals
  if (argument === undefined || argument === "") throw new UsageError(missing)
  if (surplus.length > 0) throw new UsageError(UNEXPECTED_ARGUMENT)
  return { flags: values, argument }
}

/** The folder a `--home` flag names, or throws UsageError for an empty one, which would otherwise mean the working directory. */
export function homeFlag(value: string): string {
  if (value === "") throw new UsageError("--home needs a folder")
  return value
}

function usage<T>(parse: () => T): T {
  try {
    return parse()
  } catch (err) {
    const reason = PARSE_FAILURES[String(errorCode(err))]
    if (reason === undefined) throw err
    throw new UsageError(reason)
  }
}
