import path from "node:path"
import { fileURLToPath } from "node:url"

/** A page of the app's: its own file, or the development server's copy of it. */
export type AppPage = { file: string } | { url: string }

/** The page every window on screen shows. `rendererUrl` is the development server of a run from the source tree; an installed app has none. */
export function appPage(file: string, rendererUrl: string | null): AppPage {
  return rendererUrl ? { url: rendererUrl } : { file }
}

/** The page audio is captured on, in a window of its own: the app's file again, or the development server's copy of it. */
export function capturePage(file: string, rendererUrl: string | null): AppPage {
  return rendererUrl ? { url: new URL(path.basename(file), rendererUrl).href } : { file }
}

/** Whether an address is that page, whatever follows its "#". */
export function showsAppPage(page: AppPage, address: string): boolean {
  const asked = URL.parse(address)
  if (!asked) return false
  if ("file" in page) return fileOf(asked) === page.file
  const own = URL.parse(page.url)
  return own !== null && asked.origin === own.origin && asked.pathname === own.pathname
}

function fileOf(address: URL): string | null {
  if (address.protocol !== "file:") return null
  try {
    return fileURLToPath(address)
  } catch {
    // An address that names another computer's file, or no path at all: not a file of this app.
    return null
  }
}
