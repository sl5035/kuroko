import { fileURLToPath } from "node:url"

/** The page every window shows: the app's own file, or the development server's copy of it. */
export type AppPage = { file: string } | { url: string }

/** `rendererUrl` is the development server of a run from the source tree; an installed app has none. */
export function appPage(file: string, rendererUrl: string | null): AppPage {
  return rendererUrl ? { url: rendererUrl } : { file }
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
