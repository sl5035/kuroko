import fs from "node:fs"
import path from "node:path"
import { z } from "zod"
import type { RecordedExchange } from "../recordedHttp"
import { recordedSourceFileSchema, recordedSourcePath, type RecordedSourceFile } from "../recordedSource"
import { scanText } from "./scan"
import { shapeOf, shapePath } from "./shape"
import { RecordingStoppedError } from "./tape"

/** The name of the file a recorder writes: `fixtures/recordings/<source>/recorded.json`. */
export const RECORDED = "recorded"

const JSON_SCHEMA = z.json()

type FileExchange = NonNullable<RecordedSourceFile["exchanges"]>[number]

/** An exchange as a file holds it: each body as the JSON it is, where writing that JSON out again gives the very same text. */
export function fileExchange({ request, response }: RecordedExchange): FileExchange {
  const { body: asked, ...address } = request
  const { body: answered, ...rest } = response
  return { request: { ...address, ...filed(asked) }, response: { ...rest, ...filed(answered) } }
}

/**
 * Writes a recorded source's file and the shape of its responses beside it, and returns where. Nothing is written of a file
 * that does not fit the format, or whose text holds what no file of a recorded source may: the scan reads it before the disk has it.
 */
export function writeRecording(file: RecordedSourceFile, root?: string): string {
  // A file of another format is the recorder's own fault and no stop of a recording, so it is thrown as the schema says it.
  recordedSourceFileSchema.parse(file)
  const text = `${JSON.stringify(file, null, 2)}\n`
  const findings = scanText(text)
  if (findings.length > 0) throw new RecordingStoppedError(`the recording was not written: it ${findings.join(", and it ")}`)
  const target = recordedSourcePath(file.source, RECORDED, root)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, text)
  fs.writeFileSync(shapePath(target), `${JSON.stringify(shapeOf(file), null, 2)}\n`)
  return target
}

/** A body as a file holds it: the JSON it is, or its text where that JSON written out again would be another text. */
function filed(body: string | undefined): { body?: string; json?: z.output<typeof JSON_SCHEMA> } {
  if (body === undefined) return {}
  try {
    const json = JSON_SCHEMA.parse(JSON.parse(body))
    // The double matches a request's body to the letter and plays a response's as it was said: neither is laid out anew.
    return JSON.stringify(json) === body ? { json } : { body }
  } catch {
    // What is no JSON is kept as its text too.
    return { body }
  }
}
