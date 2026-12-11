import { useEffect, useState } from "react"
import {
  Activity,
  Cable,
  CalendarDays,
  Captions,
  ChartColumn,
  Cpu,
  KeyRound,
  NotebookPen,
  ScrollText,
  SlidersHorizontal,
  SpellCheck,
  Users
} from "lucide-react"
import { t } from "@shared/i18n"
import type { SettingsSectionName } from "@shared/types"
import { api, log } from "@/lib/api"
import { plainError } from "@/lib/errors"
import { useEvent } from "@/lib/hooks"
import { SettingsActivity } from "./SettingsActivity"
import { SettingsCalendar } from "./SettingsCalendar"
import { SettingsDiagnostics } from "./SettingsDiagnostics"
import { SettingsGeneral } from "./SettingsGeneral"
import { SettingsKeys } from "./SettingsKeys"
import { SettingsKeyterms } from "./SettingsKeyterms"
import { SettingsMeetings } from "./SettingsMeetings"
import { SettingsModels } from "./SettingsModels"
import { SettingsNotes, TypedNotes, useTypedNotes } from "./SettingsNotes"
import { SettingsPeople } from "./SettingsPeople"
import { SettingsSidebar, type SettingsSection } from "./SettingsSidebar"
import { SettingsSources } from "./SettingsSources"
import { SettingsUsage } from "./SettingsUsage"

/** The window's sections, in the sidebar's order: the window opens on the first. Another section is another line here. */
const SECTIONS: SettingsSection[] = [
  // The one section another window asks for by name: its id is that name.
  { id: "keys" satisfies SettingsSectionName, label: t("Keys"), icon: KeyRound, view: SettingsKeys },
  { id: "general", label: t("General"), icon: SlidersHorizontal, view: SettingsGeneral },
  { id: "models", label: t("Models"), icon: Cpu, view: SettingsModels },
  { id: "notes", label: t("Notes"), icon: NotebookPen, view: SettingsNotes },
  { id: "keyterms", label: t("Key terms"), icon: SpellCheck, view: SettingsKeyterms },
  { id: "sources", label: t("Sources"), icon: Cable, view: SettingsSources },
  { id: "people", label: t("People"), icon: Users, view: SettingsPeople },
  { id: "meetings", label: t("Meetings"), icon: Captions, view: SettingsMeetings },
  { id: "calendar", label: t("Calendar"), icon: CalendarDays, view: SettingsCalendar },
  { id: "usage", label: t("Usage"), icon: ChartColumn, view: SettingsUsage },
  { id: "activity", label: t("Activity"), icon: ScrollText, view: SettingsActivity },
  { id: "diagnostics", label: t("Diagnostics"), icon: Activity, view: SettingsDiagnostics }
]

/** The settings window: what is not part of a live call. The sidebar chooses the section shown beside it. */
export function SettingsWindow() {
  // A window that asks for the settings can name a section. The shell says which one this window was made for, once
  // the page asks, and that answer never takes the place of a section chosen meanwhile.
  const [madeFor, setMadeFor] = useState<string | null>(null)
  const [chosen, setChosen] = useState<string | null>(null)
  useEffect(() => {
    void api.invoke("windows:state").then(
      ({ settingsSection }) => setMadeFor(settingsSection),
      (err: unknown) => log("error", "settings", "section not read", plainError(err))
    )
  }, [])
  // Asked for on a section while it is open, the window goes to it as it does for a choice in the sidebar.
  useEvent("windows:settings-section", setChosen)
  const current = chosen ?? madeFor ?? SECTIONS[0].id
  const section = SECTIONS.find(({ id }) => id === current) ?? SECTIONS[0]
  const View = section.view
  // Held here, above the sections: a section is taken away when another is shown, with everything it holds itself.
  const typedNotes = useTypedNotes()

  return (
    <div className="flex h-screen bg-surface text-fg">
      <SettingsSidebar sections={SECTIONS} current={section.id} onChoose={setChosen} />
      <main className="scroll min-w-0 flex-1 px-8 py-6">
        {/* A section keeps a width that reads well however wide the window is made. */}
        <div className="max-w-2xl">
          <h1 className="mb-5 text-base font-semibold text-white">{section.label}</h1>
          <TypedNotes value={typedNotes}>
            <View />
          </TypedNotes>
        </div>
      </main>
    </div>
  )
}
