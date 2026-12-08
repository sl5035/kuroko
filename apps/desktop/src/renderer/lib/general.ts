import { t } from "@shared/i18n"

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
