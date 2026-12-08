import { t } from "@shared/i18n"
import type { LoginItemState } from "@shared/types"

/** The label of the switch that asks macOS to leave Kuroko's windows out of screen captures. */
export const CAPTURE_HIDING_SWITCH = t("Ask macOS to leave Kuroko out of screen captures")

/** What that switch does while on or off: an app that captures with ScreenCaptureKit still sees the windows, so nothing is promised. */
export function captureHidingInWords(on: boolean): string {
  return on
    ? t(
        "On: Kuroko asks macOS to leave its windows out of screenshots, screen recordings and screen sharing. An app that captures the screen with Apple's ScreenCaptureKit still captures them, and Kuroko can't tell which apps do: don't count on the others in a call not seeing Kuroko."
      )
    : t("Off: Kuroko's windows show in screenshots, screen recordings and screen sharing like any other window.")
}

/** The label of the switch that asks macOS to start Kuroko at login. */
export const LOGIN_SWITCH = t("Start Kuroko when you log in")

/** What macOS says of Kuroko's login item, with where in System Settings to go when it waits for the user or lost the item. */
export function loginItemInWords(state: LoginItemState): string {
  switch (state) {
    case "enabled":
      return t("macOS starts Kuroko when you log in.")
    case "not-registered":
      return t("Kuroko does not start at login.")
    case "requires-approval":
      return t(
        "macOS waits for you to allow it: open System Settings, then General, then Login Items & Extensions, and switch Kuroko on there."
      )
    case "not-found":
      return t(
        "macOS could not find Kuroko's login item, so Kuroko does not start at login. Check Login Items & Extensions in System Settings."
      )
    case "not-packaged":
      return t("Only the installed Kuroko can start at login. This copy runs from its source folder.")
  }
}

/**
 * The switch as macOS's answer sets it, never as it was last flipped: on while macOS starts Kuroko or waits for the user to
 * allow it, and flipped in the installed app alone.
 */
export function loginSwitch(state: LoginItemState): { on: boolean; enabled: boolean } {
  return { on: state === "enabled" || state === "requires-approval", enabled: state !== "not-packaged" }
}
