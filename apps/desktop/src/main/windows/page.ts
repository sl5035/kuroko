/** The page every window shows: the app's own file, or the development server's copy of it. */
export type AppPage = { file: string } | { url: string }

/** `rendererUrl` is the development server of a run from the source tree; an installed app has none. */
export function appPage(file: string, rendererUrl: string | null): AppPage {
  return rendererUrl ? { url: rendererUrl } : { file }
}
