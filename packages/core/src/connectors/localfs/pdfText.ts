import { z } from "zod"
import { KurokoError } from "../../platform/errors"

/** The most characters a PDF's text may have, in UTF-16 units as `length` counts them. */
export const PDF_TEXT_CAP = 4_000_000

/** Thrown inside the thread for a PDF whose text passes the cap, so that none of it crosses to the core's thread. */
export class TooMuchTextError extends KurokoError {
  constructor() {
    super(`the text of the PDF passes ${PDF_TEXT_CAP} characters`)
  }
}

/** The pages as they are, or TooMuchTextError when together they pass PDF_TEXT_CAP. */
export function textWithinCap(pages: string[]): string[] {
  const characters = pages.reduce((sum, page) => sum + page.length, 0)
  if (characters > PDF_TEXT_CAP) throw new TooMuchTextError()
  return pages
}

/** The text of each page of a PDF; run as a task in a worker thread, where a hostile file meets the thread's bounds and not the core's. */
export async function pdfText(input: Uint8Array): Promise<{ pages: string[] }> {
  // Loaded here and not at the top, so that what imports the tasks, the test doubles among them, loads no PDF library.
  const { extractText, getResolvedPDFJS } = await import("unpdf")
  const { getDocument } = await getResolvedPDFJS()
  // Without verbosity 0 pdf.js prints its warnings, which quote the document's bytes and fonts.
  const loading = getDocument({ data: input, verbosity: 0, useSystemFonts: true })
  try {
    const { text } = await extractText(await loading.promise, { mergePages: false })
    return { pages: textWithinCap(text) }
  } finally {
    // A thread is kept for the next PDF, and a document stays in it until destroyed, one that failed to load as well.
    await loading.destroy()
  }
}

/** What the core's thread accepts as a PDF's text from the thread. */
export const pdfPagesSchema = z.strictObject({ pages: z.array(z.string()) })
