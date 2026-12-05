import { t } from "@shared/i18n"

export interface AudioInputDevice {
  id: string
  label: string
  /** A virtual device, such as BlackHole, that carries system audio. */
  isMonitor: boolean
}

/** Input devices with readable labels. Asks for mic permission once so labels are populated. */
export async function listAudioInputs(): Promise<AudioInputDevice[]> {
  let devices = await navigator.mediaDevices.enumerateDevices()
  if (devices.some((d) => d.kind === "audioinput" && !d.label)) {
    try {
      const probe = await navigator.mediaDevices.getUserMedia({ audio: true })
      probe.getTracks().forEach((t) => t.stop())
      devices = await navigator.mediaDevices.enumerateDevices()
    } catch {
      /* permission denied: labels stay empty, ids still work */
    }
  }
  return devices
    .filter((d) => d.kind === "audioinput" && d.deviceId !== "default")
    .map((d, i) => ({
      id: d.deviceId,
      label: d.label || t("Microphone {n}", { n: i + 1 }),
      isMonitor: /blackhole|loopback/i.test(d.label)
    }))
}
