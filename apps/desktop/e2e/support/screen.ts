import { execFileSync } from "node:child_process"

/** What the Mac's registry of its hardware holds of the entries a query names, as the Mac's own tool for it prints them. */
export function registryOf(...query: string[]): string {
  return execFileSync("/usr/sbin/ioreg", query, { encoding: "utf8" })
}

/** Whether the Mac's screen is locked just now, behind its password. */
export function screenLocked(): boolean {
  return registryOf("-r", "-d", "1", "-n", "Root", "-k", "IOConsoleLocked").includes('"IOConsoleLocked" = Yes')
}

/**
 * Whether no window of any app can take the focus just now: the screen is locked, or its screen saver is up, which
 * comes before the lock. Nothing there tells a window that took the focus from one that did not.
 */
export function focusHeldBack(): boolean {
  const session = registryOf("-r", "-d", "1", "-n", "Root", "-k", "IOConsoleUsers")
  return session.includes('"CGSSessionScreenIsLocked"=Yes') || screenLocked()
}
