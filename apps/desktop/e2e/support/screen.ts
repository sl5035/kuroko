import { execFileSync } from "node:child_process"

/** What the Mac's registry of its hardware holds of the entries a query names, as the Mac's own tool for it prints them. */
export function registryOf(...query: string[]): string {
  return execFileSync("/usr/sbin/ioreg", query, { encoding: "utf8" })
}

/**
 * Whether the Mac's screen is locked just now. Behind a locked screen no window of any app takes the focus, so nothing
 * there tells a window that took it from one that did not.
 */
export function screenLocked(): boolean {
  return registryOf("-r", "-d", "1", "-n", "Root", "-k", "IOConsoleLocked").includes('"IOConsoleLocked" = Yes')
}
