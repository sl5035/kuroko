import { useState } from "react"
import { Activity, Cable, Captions, ChartColumn, Cpu, KeyRound, NotebookPen } from "lucide-react"
import { t } from "@shared/i18n"
import { SettingsDiagnostics } from "./SettingsDiagnostics"
import { SettingsKeys } from "./SettingsKeys"
import { SettingsMeetings } from "./SettingsMeetings"
import { SettingsModels } from "./SettingsModels"
import { SettingsNotes } from "./SettingsNotes"
import { SettingsSidebar, type SettingsSection } from "./SettingsSidebar"
import { SettingsSources } from "./SettingsSources"
import { SettingsUsage } from "./SettingsUsage"

/** The window's sections, in the sidebar's order: the window opens on the first. Another section is another line here. */
const SECTIONS: SettingsSection[] = [
  { id: "keys", label: t("Keys"), icon: KeyRound, view: SettingsKeys },
  { id: "models", label: t("Models"), icon: Cpu, view: SettingsModels },
  { id: "notes", label: t("Notes"), icon: NotebookPen, view: SettingsNotes },
  { id: "sources", label: t("Sources"), icon: Cable, view: SettingsSources },
  { id: "meetings", label: t("Meetings"), icon: Captions, view: SettingsMeetings },
  { id: "usage", label: t("Usage"), icon: ChartColumn, view: SettingsUsage },
  { id: "diagnostics", label: t("Diagnostics"), icon: Activity, view: SettingsDiagnostics }
]

/** The settings window: what is not part of a live call. The sidebar chooses the section shown beside it. */
export function SettingsWindow() {
  const [current, setCurrent] = useState(SECTIONS[0].id)
  const section = SECTIONS.find(({ id }) => id === current) ?? SECTIONS[0]
  const View = section.view

  return (
    <div className="flex h-screen bg-surface text-fg">
      <SettingsSidebar sections={SECTIONS} current={section.id} onChoose={setCurrent} />
      <main className="scroll min-w-0 flex-1 px-8 py-6">
        {/* A section keeps a width that reads well however wide the window is made. */}
        <div className="max-w-2xl">
          <h1 className="mb-5 text-base font-semibold text-white">{section.label}</h1>
          <View />
        </div>
      </main>
    </div>
  )
}
