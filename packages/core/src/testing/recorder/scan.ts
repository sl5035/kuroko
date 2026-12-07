import fs from "node:fs"
import path from "node:path"
import { redact } from "../../platform/logger"
import { recordedSourcePath } from "../recordedSource"

// An address, its @ written so or as %40, which is how a link holds one. The group is its domain.
const EMAIL = /[A-Za-z0-9._%+-]+(?:@|%40)((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})/g
// Nobody can hold a name under .test, so an address at this name or under it reaches no one.
const MADE_UP_DOMAIN = /(^|\.)example\.test$/i
// A parameter named as a key is, or ending so after a _ or a -. It fails closed: page_token is taken for one too.
const KEYED_QUERY = /(?:[?&]|&amp;)(?:[A-Za-z0-9_.-]*[_-])?(?:token|key|secret|jwt|sig|signature)=/i

/** What a text holds that no file of a recorded source may hold, each in a few words and never as the text that was found. */
export function scanText(text: string): string[] {
  const findings: string[] = []
  // The shapes are the log's own, so a new one is added in one place: what the log would cut, no file may hold.
  if (redact(text) !== text) findings.push("holds a text shaped like a credential")
  const domains = [...text.matchAll(EMAIL)].flatMap(([, domain]) =>
    domain === undefined || MADE_UP_DOMAIN.test(domain) ? [] : [domain.toLowerCase()]
  )
  // Of an address only its domain is said: it tells whose the addresses are, and is no address.
  if (domains.length > 0) {
    findings.push(`holds ${domains.length} email addresses that are not made up (of ${[...new Set(domains)].sort().join(", ")})`)
  }
  if (/set-cookie/i.test(text)) findings.push("holds a set-cookie header")
  if (KEYED_QUERY.test(text)) findings.push("holds an address that carries a key in its query")
  return findings
}

/** The folder every recorded source is filed under: the repository's `fixtures/recordings` when no root is given. */
export function recordingsRoot(root?: string): string {
  // Asked of the loader, two folders up from a file it would look for: the scan reads wherever a recorded source is loaded from.
  return path.resolve(recordedSourcePath("source", "name", root), "../..")
}

/** Every file under the recordings' folder, by its path from there, sorted. */
export function recordingFiles(root?: string): string[] {
  const folder = recordingsRoot(root)
  if (!fs.existsSync(folder)) return []
  return fs
    .readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(folder, path.join(entry.parentPath, entry.name)))
    .sort()
}

/** What the files under the recordings' folder hold that they may not, each finding named by its file. */
export function scanRecordings(root?: string): string[] {
  const folder = recordingsRoot(root)
  return recordingFiles(root).flatMap((file) =>
    scanText(fs.readFileSync(path.join(folder, file), "utf8")).map((finding) => `${file} ${finding}`)
  )
}
