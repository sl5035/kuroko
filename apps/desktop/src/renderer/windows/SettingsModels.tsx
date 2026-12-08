import { useId, useState } from "react"
import type { Settings } from "@kuroko/protocol"
import { t } from "@shared/i18n"
import type { CoreFailure } from "@shared/ipc"
import { core, useCoreCall, useCoreSettings, useCoreStatus, type CoreSettings } from "@/lib/core"
import { heldKeys, holdsKeyFor } from "@/lib/keys"
import {
  CORE_CHOICE,
  effortNoteInWords,
  EFFORTS,
  embeddingDraft,
  isEffort,
  isProvider,
  listedModelNote,
  MODEL_CHOICES_IN_WORDS,
  modelListAskingInWords,
  modelListInWords,
  modelOptions,
  modelSave,
  NO_EDITS,
  PROVIDERS,
  roleDraft,
  roleRows,
  showModelsInWords,
  withProvider,
  type EmbeddingDraft,
  type ModelEdits,
  type ModelListing,
  type ModelSettings,
  type Provider,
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
      {settings.data && (
        <ModelsForm stored={settings.data.settings} endpoints={settings.data.settings["models.endpoints"]} update={settings.update} />
      )}
    </div>
  )
}

/** A provider's list of models as the section has it: asked for and awaited, in, or what came instead. */
type ModelList = { asking: true } | { listing: ModelListing[] } | { failure: CoreFailure }

/** The providers' lists of models, which the section keeps while it is shown, and what a row needs to ask for one. */
interface ModelLists {
  held: Partial<Record<Provider, ModelList>>
  /** The addresses the settings give providers in place of their own: a provider's list is asked of its address. */
  endpoints: Settings["models.endpoints"]
  ask: (provider: Provider) => void
}

interface ModelsFormProps {
  /** The models as the core holds them. */
  stored: ModelSettings
  endpoints: Settings["models.endpoints"]
  update: CoreSettings["update"]
}

/** The roles and the embedding model to edit. Nothing is saved before Save, which sends every change in one call. */
function ModelsForm({ stored, endpoints, update }: ModelsFormProps) {
  const [edits, setEdits] = useState<ModelEdits>(NO_EDITS)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const [held, setHeld] = useState<ModelLists["held"]>({})
  const save = modelSave(stored, edits)
  const changes = "changes" in save && Object.keys(save.changes).length > 0 ? save.changes : null

  // Only a press of a row's button asks: the request takes the provider's key to the provider, or to the address set for it.
  const askForModels = async (provider: Provider): Promise<void> => {
    const list = held[provider]
    if (list !== undefined && "asking" in list) return
    setHeld((current) => ({ ...current, [provider]: { asking: true } }))
    const reply = await core.call("models.list", { provider })
    setHeld((current) => ({ ...current, [provider]: reply.ok ? { listing: reply.result.models } : { failure: reply.error } }))
  }
  const lists: ModelLists = { held, endpoints, ask: (provider) => void askForModels(provider) }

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
              lists={lists}
              onChange={(draft) => setEdits({ ...edits, roles: { ...edits.roles, [role]: draft } })}
            />
          </ModelRow>
        ))}
        <ModelRow label={t("Embedding")} about={t("Turns text into vectors, for search by meaning.")}>
          <EmbeddingControls
            draft={edits.embedding ?? embeddingDraft(stored["models.embedding"])}
            lists={lists}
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

interface ModelNameProps {
  value: string
  /** The provider's models to choose among, once its list is in; null before. */
  options: ReadonlyArray<{ id: string; label: string }> | null
  onChange: (model: string) => void
}

/** A model's name, typed as its provider writes it, or chosen among the provider's models once they were asked for. */
function ModelName({ value, options, onChange }: ModelNameProps) {
  const list = useId()
  return (
    <>
      <input
        type="text"
        aria-label={t("Model")}
        list={options === null ? undefined : list}
        className={cn(FIELD_LOOK, "h-8 min-w-0 flex-1")}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={t("The model's name, as its provider writes it")}
        autoComplete="off"
        spellCheck={false}
      />
      {options && (
        <datalist id={list}>
          {options.map(({ id, label }) => (
            <option key={id} value={id} label={label} />
          ))}
        </datalist>
      )}
    </>
  )
}

/** The models a row of the provider offers once its list is in; null before, and for the core's own choice. */
function listingOf(lists: ModelLists, provider: ProviderChoice): ModelListing[] | null {
  const list = provider === CORE_CHOICE ? undefined : lists.held[provider]
  return list !== undefined && "listing" in list ? list.listing : null
}

interface ProviderModelsProps {
  provider: ProviderChoice
  /** The model the row names, as it was typed. */
  model: string
  lists: ModelLists
}

/**
 * What a row says of its provider's models: once the list is in, what to know of the model the row names; until then,
 * the button that asks for the list, and what came of asking.
 */
function ProviderModels({ provider, model, lists }: ProviderModelsProps) {
  if (provider === CORE_CHOICE) return null
  const list = lists.held[provider]
  if (list !== undefined && "listing" in list) {
    return listedModelNote(list.listing, model, provider)?.map((line) => (
      <p key={line} className="max-w-prose text-ui text-fg-3">
        {line}
      </p>
    ))
  }
  const asking = list !== undefined && "asking" in list
  const failure = list !== undefined && "failure" in list ? list.failure : null
  return (
    <div className="space-y-1.5">
      <Button variant="secondary" size="sm" disabled={asking} onClick={() => lists.ask(provider)}>
        {showModelsInWords(provider)}
      </Button>
      {/* Always there, and without room while empty: what is put into a live region that was there before is what gets announced. */}
      <p aria-live="polite" className={cn("max-w-prose text-ui empty:!mt-0", failure ? "selectable text-amber-200" : "text-fg-3")}>
        {asking && modelListAskingInWords(provider, lists.endpoints[provider] !== undefined)}
        {failure && modelListInWords(provider, failure)}
      </p>
    </div>
  )
}

interface ControlsProps<Draft> {
  draft: Draft
  lists: ModelLists
  onChange: (draft: Draft) => void
}

function RoleControls({ draft, lists, onChange }: ControlsProps<RoleDraft>) {
  const named = draft.provider !== CORE_CHOICE
  const effortNote = named ? effortNoteInWords(draft.effort) : null
  const listing = listingOf(lists, draft.provider)
  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-2">
        <ProviderSelect value={draft.provider} onChange={(provider) => onChange(withProvider(draft, provider))} />
        {named && (
          <>
            <ModelName
              value={draft.model}
              options={listing && modelOptions(listing, "role")}
              onChange={(model) => onChange({ ...draft, model })}
            />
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
      <ProviderModels provider={draft.provider} model={draft.model} lists={lists} />
    </div>
  )
}

function EmbeddingControls({ draft, lists, onChange }: ControlsProps<EmbeddingDraft>) {
  const named = draft.provider !== CORE_CHOICE
  const listing = listingOf(lists, draft.provider)
  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-2">
        <ProviderSelect value={draft.provider} onChange={(provider) => onChange(withProvider(draft, provider))} />
        {named && (
          <>
            <ModelName
              value={draft.model}
              options={listing && modelOptions(listing, "embedding")}
              onChange={(model) => onChange({ ...draft, model })}
            />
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
      <ProviderModels provider={draft.provider} model={draft.model} lists={lists} />
    </div>
  )
}
