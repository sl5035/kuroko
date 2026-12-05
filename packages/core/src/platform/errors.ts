/** Base class for errors Kuroko raises itself; its messages never contain user content, so they may be logged. */
export class KurokoError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = new.target.name
  }
}

/** The `code` an error from Node or a library carries, such as "ENOENT"; undefined when it has none. */
export function errorCode(err: unknown): string | number | undefined {
  if (typeof err !== "object" || err === null || !("code" in err)) return undefined
  return typeof err.code === "string" || typeof err.code === "number" ? err.code : undefined
}
