import type { LoginItemState } from "../shared/types"

export interface LoginItemDeps {
  /** Whether this is the installed app: a run from the source tree never asks macOS. */
  packaged: boolean
  /** Asks macOS to start the app at login or not: `app.setLoginItemSettings({ openAtLogin })`. */
  set(openAtLogin: boolean): void
  /** What macOS says of the login item now: `app.getLoginItemSettings().status`. */
  status(): Exclude<LoginItemState, "not-packaged">
}

export interface LoginItem {
  /**
   * Asks macOS to start the app at login or not, at every call, whatever was asked before: only a flip of General's switch
   * calls it, so a removal made in System Settings stands until the user flips it. A run from the source tree asks nothing.
   */
  set(openAtLogin: boolean): void
  /** What macOS says now, read afresh. */
  state(): LoginItemState
}

/** The app's login item, as macOS keeps it for the installed app. */
export function loginItem(deps: LoginItemDeps): LoginItem {
  return {
    set: (openAtLogin) => {
      if (deps.packaged) deps.set(openAtLogin)
    },
    state: () => (deps.packaged ? deps.status() : "not-packaged")
  }
}
