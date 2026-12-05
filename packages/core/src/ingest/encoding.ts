import { createHash } from "node:crypto"
import { errorCode } from "../platform/errors"

const PLAIN_CODE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/

/** A clock reading as the fixed-width UTC text every stored time has, so plain string comparison orders them. */
export function isoTime(epochMs: number): string {
  return new Date(epochMs).toISOString()
}

/** The SHA-256 of a text, in hex. */
export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

/**
 * A short name for what went wrong, safe to store and to log: the error's code, else its class name.
 * Never its message, which can quote content.
 */
export function failureCode(err: unknown): string {
  const code = errorCode(err)
  if (typeof code === "string" && PLAIN_CODE.test(code)) return code
  return err instanceof Error && PLAIN_CODE.test(err.name) ? err.name : "unknown"
}
