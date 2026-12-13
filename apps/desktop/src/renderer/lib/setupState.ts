import { useCallback, useEffect, useState } from "react"
import type { SetupFacts, SoundCheckState } from "@shared/setup"
import type { SettingsPatch, SettingsView } from "@shared/types"
import { api, log } from "./api"
import { useCoreCall, useCoreStatus } from "./core"
import { plainError } from "./errors"
import { useEvent, useRefreshWhileVisible, useSettings } from "./hooks"
import { heldKeys } from "./keys"
import type { SetupProgress } from "./setup"
import { unreadOf, type Unread } from "./unread"

/** How often the shell is asked what macOS allows, while the guide is in sight: the user changes that in System Settings, beside it. */
const FACTS_REFRESH_MS = 2_000
/** How often the core is asked again while the guide is in sight: no event says that a key was saved or a credential checked. */
const CORE_REFRESH_MS = 5_000

// What the guide goes by where the shell could not be asked: nothing is known to be allowed, and nothing was heard.
const NOT_ASKED: SetupFacts = { finished: false, microphone: "unknown", screen: "unknown", systemAudio: "never" }

/** Everything the guide's pages share: how far the set-up is, and the ways to ask again after a change. */
export interface SetupState {
  progress: SetupProgress
  /** What there is to say of the core's list of keys while it is not read; null when it is. */
  keysUnread: Unread | null
  /** What there is to say of the core's list of accounts while it is not read; null when it is. */
  sourcesUnread: Unread | null
  /** Asks the core again which keys it holds: one was saved. */
  keysChanged: () => void
  /** Asks the core again for its accounts: one was connected, set up or removed. */
  sourcesChanged: () => void
  /** Asks the core again for both, as a retry does. */
  reload: () => void
  /** Asks the shell again what macOS allows. */
  refreshFacts: () => void
  /** The shell's settings, or null until it has said. */
  settings: SettingsView | null
  update: (patch: SettingsPatch) => Promise<void>
}

/** Gathers what the core and the shell say of the set-up, and keeps it fresh while the guide is in sight. */
export function useSetupState(): SetupState {
  const status = useCoreStatus()
  const keys = useCoreCall("secrets.status", {})
  const sources = useCoreCall("sources.list", {})
  const [settings, update] = useSettings()
  const [facts, setFacts] = useState<SetupFacts | null>(null)
  const [sound, setSound] = useState<SoundCheckState | null>(null)

  const refreshFacts = useCallback((): void => {
    void api.invoke("setup:facts").then(setFacts, (err: unknown) => {
      log("error", "setup", "facts not read", plainError(err))
      setFacts((before) => before ?? NOT_ASKED)
    })
  }, [])
  useEffect(refreshFacts, [refreshFacts])
  useRefreshWhileVisible(refreshFacts, FACTS_REFRESH_MS)
  const reloadKeys = keys.reload
  const reloadSources = sources.reload
  const reload = useCallback((): void => {
    reloadKeys()
    reloadSources()
  }, [reloadKeys, reloadSources])
  useRefreshWhileVisible(reload, CORE_REFRESH_MS)
  useEvent("setup:sound", setSound)
  useEvent("core:event", (said) => {
    if (said.event === "sources.changed") sources.changed()
  })

  return {
    progress: {
      held: heldKeys(keys.data),
      facts,
      sound,
      sources: sources.data?.accounts ?? null,
      shortcuts: settings?.shortcuts ?? null,
      now: new Date()
    },
    keysUnread: unreadOf(status, keys),
    sourcesUnread: unreadOf(status, sources),
    keysChanged: keys.changed,
    sourcesChanged: sources.changed,
    reload,
    refreshFacts,
    settings,
    update
  }
}
