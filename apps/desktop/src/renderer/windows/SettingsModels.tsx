import { useId, useState } from "react"
import { t } from "@shared/i18n"
import { useCoreCall, useCoreSettings, useCoreStatus, type CoreSettings } from "@/lib/core"
import { heldKeys, holdsKeyFor } from "@/lib/keys"
import {
  CORE_CHOICE,
  effortNoteInWords,
  EFFORTS,
  embeddingDraft,
  isEffort,
  isProvider,
  MODEL_CHOICES_IN_WORDS,
  modelSave,
  NO_EDITS,
  PROVIDERS,
  roleDraft,
  roleRows,
  withProvider,
  type EmbeddingDraft,
  type ModelEdits,
  type ModelSettings,
  type ProviderChoice,
  type RoleDraft
} from "@/lib/models"
import { failureInWords, unreadOf } from "@/lib/unread"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { FIELD_LOOK } from "@/components/ui/fields"
import { SettingsUnread } from "./SettingsUnread"

/** The model that serves each role, and the one that embeds: the core's own choice, or one the user names. */
export function SettingsModels() {
  const settings = useCoreSettings()
  const unread = unreadOf(useCoreStatus(), settings)
  const keys = useCoreCall("secrets.status", {})

  return (
    <div className="space-y-6">
      <p className="max-w-prose text-body text-fg-2">{MODEL_CHOICES_IN_WORDS}</p>
      {holdsKeyFor("answers", heldKeys(keys.data)) === false && (
        <p className="max-w-prose text-body text-amber-200">
          {t(
            "No key for a model that answers is set yet, so Kuroko answers only a plain question about one issue, from the record. Add one under Keys."
          )}
        </p>
      )}
      <SettingsUnread unread={unread} retry={settings.reload} />
      {settings.data && <ModelsForm stored={settings.data.settings} update={settings.update} />}
    </div>
  )
}

interface ModelsFormProps {
  /** The models as the core holds them. */
  stored: ModelSettings
  update: CoreSettings["update"]
}

/** The roles and the embedding model to edit. Nothing is saved before Save, which sends every change in one call. */
function ModelsForm({ stored, update }: ModelsFormProps) {
  const [edits, setEdits] = useState<ModelEdits>(NO_EDITS)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const save = modelSave(stored, edits)
  const changes = "changes" in save && Object.keys(save.changes).length > 0 ? save.changes : null

  const submit = async (): Promise<void> => {
    if (changes === null || busy) return
    setBusy(true)
    setProblem(null)
    const failure = await update(changes)
    setBusy(false)
    if (failure) {
      setProblem(failureInWords(failure))
      return
    }
    // What was changed while the core was asked is still to be saved.
    setEdits((current) => (current === edits ? NO_EDITS : current))
  }

  return (
    <form
      className="space-y-6"
      onSubmit={(event) => {
        event.preventDefault()
        void submit()
      }}
    >
      <ul className="space-y-5">
        {roleRows(stored["models.roles"]).map(({ role, label, about }) => (
          <ModelRow key={role} label={label} about={about}>
            <RoleControls
              draft={edits.roles[role] ?? roleDraft(stored["models.roles"][role])}
              onChange={(draft) => setEdits({ ...edits, roles: { ...edits.roles, [role]: draft } })}
            />
          </ModelRow>
        ))}
        <ModelRow label={t("Embedding")} about={t("Turns text into vectors, for search by meaning.")}>
          <EmbeddingControls
            draft={edits.embedding ?? embeddingDraft(stored["models.embedding"])}
            onChange={(embedding) => setEdits({ ...edits, embedding })}
          />
        </ModelRow>
      </ul>
      <div className="space-y-2">
        <div className="flex items-center gap-3">
          <Button type="submit" variant="secondary" size="md" disabled={changes === null || busy}>
            {t("Save")}
          </Button>
          <span role="status" className="min-w-0 flex-1 text-ui text-fg-3">
            {"missing" in save ? save.missing : changes === null ? t("Saved") : t("Not saved yet")}
          </span>
        </div>
        {problem && (
          <p role="alert" className="selectable max-w-prose text-body text-amber-200">
            {problem}
          </p>
        )}
      </div>
    </form>
  )
}

/** One row of the section: what the model is for, and the controls that choose it. */
function ModelRow({ label, about, children }: { label: string; about: string; children: React.ReactNode }) {
  const heading = useId()
  return (
    <li>
      <div role="group" aria-labelledby={heading} className="space-y-1.5">
        <div className="flex items-baseline gap-2">
          <h2 id={heading} className="text-content font-medium text-fg">
            {label}
          </h2>
          <span className="min-w-0 flex-1 text-ui text-fg-3">{about}</span>
        </div>
        {children}
      </div>
    </li>
  )
}

/** The choice of a provider: the core's own choice first, then each provider by its name. */
function ProviderSelect({ value, onChange }: { value: ProviderChoice; onChange: (choice: ProviderChoice) => void }) {
  return (
    <select
      aria-label={t("Provider")}
      className={cn(FIELD_LOOK, "h-8")}
      value={value}
      onChange={(event) => onChange(isProvider(event.target.value) ? event.target.value : CORE_CHOICE)}
    >
      <option value={CORE_CHOICE}>{t("Default")}</option>
      {PROVIDERS.map(({ provider, label }) => (
        <option key={provider} value={provider}>
          {label}
        </option>
      ))}
    </select>
  )
}

/** A model's name, typed as its provider writes it: no window is told which models a provider has. */
function ModelName({ value, onChange }: { value: string; onChange: (model: string) => void }) {
  return (
    <input
      type="text"
      aria-label={t("Model")}
      className={cn(FIELD_LOOK, "h-8 min-w-0 flex-1")}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      placeholder={t("The model's name, as its provider writes it")}
      autoComplete="off"
      spellCheck={false}
    />
  )
}

function RoleControls({ draft, onChange }: { draft: RoleDraft; onChange: (draft: RoleDraft) => void }) {
  const named = draft.provider !== CORE_CHOICE
  const effortNote = named ? effortNoteInWords(draft.effort) : null
  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-2">
        <ProviderSelect value={draft.provider} onChange={(provider) => onChange(withProvider(draft, provider))} />
        {named && (
          <>
            <ModelName value={draft.model} onChange={(model) => onChange({ ...draft, model })} />
            <select
              aria-label={t("Effort")}
              className={cn(FIELD_LOOK, "h-8")}
              value={draft.effort}
              onChange={(event) => onChange(isEffort(event.target.value) ? { ...draft, effort: event.target.value } : draft)}
            >
              {EFFORTS.map(({ effort, label }) => (
                <option key={effort} value={effort}>
                  {label}
                </option>
              ))}
            </select>
          </>
        )}
      </div>
      {effortNote && <p className="max-w-prose text-ui text-fg-3">{effortNote}</p>}
    </div>
  )
}

function EmbeddingControls({ draft, onChange }: { draft: EmbeddingDraft; onChange: (draft: EmbeddingDraft) => void }) {
  const named = draft.provider !== CORE_CHOICE
  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-2">
        <ProviderSelect value={draft.provider} onChange={(provider) => onChange(withProvider(draft, provider))} />
        {named && (
          <>
            <ModelName value={draft.model} onChange={(model) => onChange({ ...draft, model })} />
            <input
              type="text"
              inputMode="numeric"
              aria-label={t("Vector length")}
              className={cn(FIELD_LOOK, "h-8 w-28")}
              value={draft.dimensions}
              onChange={(event) => onChange({ ...draft, dimensions: event.target.value })}
              placeholder={t("Vector length")}
              autoComplete="off"
            />
          </>
        )}
      </div>
      {named && (
        <p className="max-w-prose text-ui text-fg-3">
          {t(
            "After a change here Kuroko embeds every text again. With a provider that has no embedding model, or whose key is not set, it searches by keyword alone."
          )}
        </p>
      )}
    </div>
  )
}
