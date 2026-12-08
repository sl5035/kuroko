import { KurokoError } from "../../platform/errors"

/** Thrown by a walk that met more entries, or found more files to read, than one stream of a folder may hold. */
export class FolderTooLargeError extends KurokoError {
  readonly code = "too_many_files"

  constructor(limit: "entries" | "files", most: number) {
    super(`the folder holds more than ${most} ${limit === "files" ? "files to read" : "entries"}`)
  }
}
