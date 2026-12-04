import type { Plugin } from "vite"

/**
 * The policy for the page while the development server serves it. That server adds styles to the page as it runs
 * and pushes changes over its own socket, neither of which the policy written in index.html allows.
 */
export const DEVELOPMENT_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "media-src 'self' blob:",
  "connect-src 'self' ws://localhost:* http://localhost:*"
].join("; ")

// The tag's layout is the formatter's to choose, so any white space may separate its attributes.
const POLICY_TAG = /(<meta\s+http-equiv="Content-Security-Policy"\s+content=")[^"]*(")/

/** The page with the development policy in place of its own. A page with no policy to replace is an error. */
export function withDevelopmentPolicy(html: string): string {
  if (!POLICY_TAG.test(html)) throw new Error("index.html has no Content-Security-Policy meta tag for the development server to replace")
  return html.replace(POLICY_TAG, (_tag, open: string, close: string) => `${open}${DEVELOPMENT_POLICY}${close}`)
}

/** Makes that swap in the page the development server serves, and only there: a build keeps the page's own policy. */
export const DEVELOPMENT_POLICY_PLUGIN: Plugin = {
  name: "kuroko:development-policy",
  apply: "serve",
  transformIndexHtml: withDevelopmentPolicy
}
