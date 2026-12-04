import fs from "node:fs"
import path from "node:path"
import type { Meeting } from "../../shared/types"
import { t } from "../../shared/i18n"
import { formatTranscript } from "./session"

/**
 * Every finished session is also written as a plain text file in the data folder, so the transcript is
 * there to read, search and copy without any AI: Kuroko works as a transcription tool on its own.
 * The app's own copy (meetings.json) stays the source of truth.
 */
export function writeTranscriptFile(dir: string, meeting: Meeting): string {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = uniquePath(dir, transcriptFileName(meeting))
  fs.writeFileSync(file, transcriptText(meeting), { encoding: "utf8", mode: 0o600 })
  return file
}

/**
 * Writes the transcript file and logs where by folder and size only: the file name is the meeting's first words,
 * and a failed write's message holds that name, so only its error code is logged. Returns null when it failed.
 */
export function saveTranscriptFile(
  dir: string,
  meeting: Meeting,
  log: { info(scope: string, message: string, data?: unknown): void; warn(scope: string, message: string, data?: unknown): void }
): string | null {
  try {
    const file = writeTranscriptFile(dir, meeting)
    log.info("session", "transcript saved", { folder: dir, lines: meeting.transcript.length, chars: meeting.fullTranscriptText.length })
    return file
  } catch (err) {
    log.warn("session", "could not save the transcript file", { folder: dir, code: (err as NodeJS.ErrnoException).code ?? "unknown" })
    return null
  }
}

/** "2026-10-15 14-05 Weekly sync.txt" (local time; characters no file system accepts are removed). */
export function transcriptFileName(meeting: Pick<Meeting, "startTime" | "title">): string {
  const d = new Date(meeting.startTime)
  const pad = (n: number) => String(n).padStart(2, "0")
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}-${pad(d.getMinutes())}`
  const title = meeting.title
    // eslint-disable-next-line no-control-regex -- control characters are among those a file name cannot hold
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/, "")
    .slice(0, 60)
  return `${stamp}${title ? ` ${title}` : ""}.txt`
}

/** Title, date and length, then the transcript with You / Them on each turn. Windows line endings open everywhere. */
export function transcriptText(meeting: Meeting): string {
  const minutes = Math.max(1, Math.round(meeting.duration / 60_000))
  const when = new Date(meeting.startTime).toLocaleString(undefined, { dateStyle: "long", timeStyle: "short" })
  const body = meeting.transcript.length ? formatTranscript(meeting.transcript) : meeting.fullTranscriptText
  return [meeting.title, `${when} · ${t("{minutes} min", { minutes })}`, "", body, ""].join("\r\n").replace(/(?<!\r)\n/g, "\r\n")
}

function uniquePath(dir: string, name: string): string {
  const ext = path.extname(name)
  const base = name.slice(0, -ext.length)
  let candidate = path.join(dir, name)
  for (let i = 2; fs.existsSync(candidate); i++) candidate = path.join(dir, `${base} (${i})${ext}`)
  return candidate
}
