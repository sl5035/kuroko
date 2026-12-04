import { memo, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react"
import { Check, ChevronDown, CircleHelp, Copy, KeyRound, ListChecks, MessageSquareQuote, Mic, Monitor, SquarePen, Volume2 } from "lucide-react"
import {
  AUDIO_SOURCE_LABELS,
  autoAnswerAllowed,
  OWN_KEY_PRESETS,
  segmentLabel,
  suggestionsVisible,
  type AudioSource,
  type ChatChunk,
  type ChatMessage,
  type OwnKeyView,
  type PanelTab,
  type QuickActionId,
  type SessionStatus
} from "@shared/types"
import { t } from "@shared/i18n"
import { api, shortcutLabel } from "@/lib/api"
import { useAudioCapture, useLiveTranscript, type Interim, type TranscriptLine } from "@/lib/capture"
import { useWindowDrag } from "@/lib/drag"
import { plainError } from "@/lib/errors"
import type { LevelStore } from "@/lib/levels"
import { answerRow, composerChips, toExchanges, type Chip, type Exchange } from "@/lib/panel"
import { useStickToBottom } from "@/lib/scroll"
import { useEvent, usePlanState, useSessionState, useSettings, useSuggestions } from "@/lib/hooks"
import { listAudioInputs, type AudioInputDevice, type AudioLevels } from "@/lib/audio"
import { cn, copyText } from "@/lib/utils"
import { markdownToPlain } from "@/lib/plain-text"
import { Button } from "@/components/ui/button"
import { Toggle } from "@/components/ui/fields"
import { Markdown } from "@/components/Markdown"

/**
 * The panel under the toolbar: only the composer until there is something to show, then answers or the transcript.
 * It also owns audio capture, which keeps running on either tab and while hidden.
 */
export function PanelWindow() {
  const session = useSessionState()
  const [settings, update] = useSettings()
  const [tab, setTab] = useState<PanelTab>("answers")
  const [hasAnswers, setHasAnswers] = useState(false)
  const capture = useAudioCapture(session)
  const transcript = useLiveTranscript(session)
  const suggestions = useSuggestions()
  const plan = usePlanState()

  useEffect(() => {
    void api.invoke("windows:state").then((s) => setTab(s.panelTab))
  }, [])
  useEvent("panel:tab", setTab)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") void api.invoke("windows:hide", "chat")
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])

  const choose = (next: PanelTab) => {
    setTab(next)
    void api.invoke("panel:set-tab", next)
  }
  // Hands-free answering needs answers to work at all: the user's own key.
  const autoAllowed = autoAnswerAllowed(plan)
  const handsFree = autoAllowed && settings ? settings.autoAnswer !== "off" : false
  const listening = session.status !== "idle"
  const expanded = tab === "transcript" || hasAnswers
  const surface = usePanelLayout<HTMLDivElement>(expanded)
  const drag = useWindowDrag()

  return (
    <div className="flex h-screen w-full flex-col p-[4px]">
      {/* Collapsed, the surface keeps its natural height (even past the window's edge) so it can be measured. */}
      <div ref={surface} className={cn("glass flex w-full flex-col overflow-hidden", expanded ? "h-full" : "shrink-0")}>
        {expanded && (
          <header {...drag} className="flex h-10 shrink-0 cursor-grab select-none items-center gap-4 pl-4 pr-3">
            <TabButton active={tab === "answers"} onClick={() => choose("answers")}>{t("Answers")}</TabButton>
            <TabButton active={tab === "transcript"} onClick={() => choose("transcript")}>
              {t("Transcript")}
              {session.status === "recording" && <span className="h-1.5 w-1.5 rounded-full bg-accent motion-safe:animate-pulse" />}
            </TabButton>
            <div className="ml-auto flex items-center gap-2">
              {tab === "answers" && hasAnswers && (
                <Button variant="ghost" size="icon-sm" className="h-7 w-7 text-fg-3" onClick={() => void api.invoke("chat:clear")} title={t("New chat")}>
                  <SquarePen className="h-3.5 w-3.5" />
                </Button>
              )}
              <label
                className={cn("flex items-center gap-2 text-ui", autoAllowed ? "cursor-pointer text-fg-3" : "text-fg-4")}
                title={
                  !autoAllowed
                    ? t("Add your API key first.")
                    : handsFree
                      ? t("Questions heard in the meeting are answered automatically. Click to turn off.")
                      : t("Click to answer questions from the meeting automatically.")
                }
              >
                {t("Auto-answer")}
                <Toggle size="sm" checked={handsFree} disabled={!autoAllowed} onChange={(on) => void update({ autoAnswer: on ? "questions" : "off" })} label={t("Auto-answer")} />
              </label>
            </div>
          </header>
        )}
        {settings && settings.shortcutConflicts.length > 0 && (
          <div className="mx-3 mt-2 flex animate-fade-in items-center gap-2 rounded-lg bg-amber-500/10 px-3 py-1.5 text-ui text-amber-200 ring-1 ring-inset ring-amber-400/20">
            <span className="min-w-0 flex-1 truncate">
              {t("Another app already uses {keys}. Pick other keys on the web dashboard.", { keys: settings.shortcutConflicts.map((a) => shortcutLabel(settings.shortcuts[a])).join(", ") })}
            </span>
          </div>
        )}
        {/* Both tabs stay mounted: a reply keeps streaming and scroll positions survive tab switches. */}
        <div className={cn("min-h-0 flex-1 flex-col", tab === "answers" ? "flex" : "hidden")}>
          <Answers chips={composerChips(listening, suggestionsVisible(settings, session.status), suggestions.items)} ownKey={settings?.ownKey ?? null} onContent={setHasAnswers} />
        </div>
        <div className={cn("min-h-0 flex-1 flex-col", tab === "transcript" ? "flex" : "hidden")}>
          <Transcript
            status={session.status}
            connected={session.connected}
            source={session.audioSource}
            notice={capture.error ?? session.notice ?? capture.warnings[0] ?? null}
            lines={transcript.lines}
            interim={transcript.interim}
            levels={capture.levels}
            onAnswer={(heard) => {
              // The answer lands in the Answers tab, so show it there.
              choose("answers")
              void api.invoke("chat:answer", heard)
            }}
            onSource={(s) => void update({ audioSource: s })}
            deviceId={settings?.audioDeviceId ?? ""}
            onDevice={(id) => void update({ audioDeviceId: id })}
            suggestions={settings?.suggestions ?? false}
            onSuggestions={(on) => void update({ suggestions: on })}
          />
        </div>
      </div>
    </div>
  )
}

/**
 * Tell the main process whether the panel has something to show and how tall it is with only the composer.
 * The composer's height is measured while collapsed (the surface then sizes to its content) and kept for later.
 */
function usePanelLayout<T extends HTMLElement>(expanded: boolean): React.RefObject<T | null> {
  const ref = useRef<T | null>(null)
  const ready = useRef(0)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    // The surface sits inside a 4 px margin on each side.
    const report = () => {
      if (!expanded) ready.current = Math.ceil(el.getBoundingClientRect().height) + 8
      if (ready.current > 0) void api.invoke("panel:layout", { expanded, readyHeight: ready.current })
    }
    report()
    if (expanded) return
    const observer = new ResizeObserver(report)
    observer.observe(el)
    return () => observer.disconnect()
  }, [expanded])
  return ref
}

function TabButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn("flex h-7 items-center gap-1.5 text-body font-medium transition-colors", active ? "text-white" : "text-fg-3 hover:text-fg-2")}
    >
      {children}
    </button>
  )
}

const CHIP_ICONS: Record<QuickActionId, React.ReactNode> = {
  say: <MessageSquareQuote className="h-3.5 w-3.5" />,
  ask: <CircleHelp className="h-3.5 w-3.5" />,
  recap: <ListChecks className="h-3.5 w-3.5" />
}

function Answers({ chips, ownKey, onContent }: { chips: Chip[]; ownKey: OwnKeyView | null; onContent: (has: boolean) => void }) {
  const [history, setHistory] = useState<ChatMessage[]>([])
  const [stream, setStream] = useState<ChatChunk | null>(null)
  const [busy, setBusy] = useState(false)
  const [input, setInput] = useState("")
  const [scrolled, setScrolled] = useState(false)
  const list = useStickToBottom<HTMLDivElement>([history.length, stream?.text.length])
  const inputRef = useRef<HTMLInputElement>(null)
  const drag = useWindowDrag()
  const hasContent = history.length > 0 || stream !== null || busy

  useEffect(() => onContent(hasContent), [hasContent])
  useEffect(() => {
    void api.invoke("chat:history").then(setHistory)
    // Only when the user opened the panel to type (it has focus); otherwise the meeting app keeps the keyboard.
    if (document.hasFocus()) inputRef.current?.focus()
  }, [])
  // After the tab switch has rendered, so the box is visible when it takes the cursor.
  useEvent("panel:focus-input", () => requestAnimationFrame(() => inputRef.current?.focus()))
  useEvent("chat:message", (m) => {
    setHistory((h) => [...h, m])
    setStream(null)
  })
  useEvent("chat:chunk", (c) => setStream((s) => (s && s.id === c.id ? { id: c.id, text: s.text + c.text } : c)))
  useEvent("chat:busy", setBusy)
  useEvent("chat:cleared", () => {
    setHistory([])
    setStream(null)
  })
  const send = (text: string) => {
    if (!text.trim() || busy) return
    list.pin()
    setInput("")
    void api.invoke("chat:send", text)
    inputRef.current?.focus()
  }

  const exchanges = toExchanges(history)
  const last = exchanges[exchanges.length - 1]
  // A streaming reply belongs to the question waiting for it; otherwise it starts its own exchange.
  const streamJoinsLast = Boolean(stream && last?.question && last.replies.length === 0)
  const streaming = stream && <StreamingReply text={stream.text} />

  return (
    <>
      {hasContent && (
        <div
          ref={list.ref}
          onScroll={(e) => {
            list.onScroll()
            setScrolled(e.currentTarget.scrollTop > 0)
          }}
          className={cn("scroll min-h-0 flex-1 px-4 pb-1", scrolled && "fade-top")}
        >
          {exchanges.map((x, i) => (
            <ExchangeView
              key={(x.question ?? x.replies[0]).id}
              exchange={x}
              dim={i < exchanges.length - 1 || (stream !== null && !streamJoinsLast)}
              stream={i === exchanges.length - 1 && streamJoinsLast ? streaming : null}
            />
          ))}
          {stream && !streamJoinsLast && <div className="py-3">{streaming}</div>}
          {busy && !stream && <p className="py-3 text-body text-fg-3 motion-safe:animate-pulse">{t("Thinking…")}</p>}
        </div>
      )}

      <KeyArea ownKey={ownKey} />

      <div {...drag} className="shrink-0 px-3 pb-3 pt-3">
        {chips.length > 0 && (
          <div className="mb-2 flex gap-1.5 overflow-hidden">
            {chips.map((chip) => (
              <button
                key={chip.id}
                type="button"
                disabled={busy}
                onClick={() => void api.invoke("suggestions:use", chip.id).catch(() => {})}
                title={chip.label}
                className={cn(
                  "flex h-7 items-center gap-1.5 rounded-full px-2.5 text-ui transition-[color,background-color,transform] duration-150 ease-out motion-safe:active:scale-[0.97] disabled:opacity-40",
                  chip.suggestion
                    ? "min-w-0 text-fg-2 ring-1 ring-inset ring-white/10 hover:bg-white/[0.06] hover:text-white"
                    : "shrink-0 bg-white/[0.06] text-fg-2 hover:bg-white/10 hover:text-white"
                )}
              >
                {!chip.suggestion && <span className="text-fg-3">{CHIP_ICONS[chip.id as QuickActionId]}</span>}
                <span className="truncate">{chip.suggestion ? chip.label : t(chip.label)}</span>
              </button>
            ))}
          </div>
        )}
        <form
          className="flex h-10 items-center gap-1 rounded-xl bg-white/[0.06] px-1.5 ring-1 ring-inset ring-white/[0.08] transition-shadow focus-within:ring-accent/70"
          onSubmit={(e) => {
            e.preventDefault()
            send(input)
          }}
        >
          <Button type="button" variant="ghost" size="icon-sm" className="text-fg-3" title={t("Analyze my screen")} disabled={busy} onClick={() => void api.invoke("chat:screenshot").catch(() => {})}>
            <Monitor className="h-4 w-4" />
          </Button>
          <input
            ref={inputRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            disabled={busy}
            placeholder={busy ? t("Waiting for reply…") : hasContent ? t("Ask a follow-up") : t("Ask about the call or your screen")}
            className="h-full min-w-0 flex-1 bg-transparent px-1 text-content text-white placeholder:text-fg-4 focus:outline-none"
          />
          <button
            type="submit"
            title={t("Send (Enter)")}
            disabled={busy || !input.trim()}
            className="mr-0.5 rounded-[5px] px-1.5 text-meta text-fg-3 ring-1 ring-inset ring-white/15 transition-colors enabled:hover:text-white disabled:opacity-60"
          >
            ↵
          </button>
        </form>
      </div>
    </>
  )
}

/** A question and what answered it. Older exchanges fade back so the newest answer is the brightest thing on screen. */
const ExchangeView = memo(function ExchangeView({ exchange, dim, stream }: { exchange: Exchange<ChatMessage>; dim: boolean; stream: React.ReactNode }) {
  return (
    <div className={cn("py-3 transition-opacity duration-150 ease-out", dim && "opacity-50 hover:opacity-100")}>
      {exchange.question && (
        <p className="selectable mb-2 border-l-2 border-white/[0.14] pl-2.5 text-body text-fg-3">
          <span className="mr-1.5 text-meta font-medium text-fg-4">{exchange.question.kind === "auto" ? t("Heard") : t("You")}</span>
          {exchange.question.text}
        </p>
      )}
      {exchange.replies.map((m) => <Reply key={m.id} message={m} />)}
      {stream}
    </div>
  )
})

function Reply({ message }: { message: ChatMessage }) {
  const [copied, setCopied] = useState(false)
  if (message.kind === "error") {
    return <p className="selectable border-l-2 border-amber-400/60 pl-2.5 text-body text-amber-200">{message.text}</p>
  }
  const copy = async () => {
    if (await copyText(markdownToPlain(message.text))) {
      setCopied(true)
      setTimeout(() => setCopied(false), 1200)
    }
  }
  return (
    <div className="group relative">
      {message.kind === "screenshot" && (
        <div className="mb-1 flex items-center gap-1 text-meta text-fg-4">
          <Monitor className="h-3 w-3" /> {t("Screen")}
        </div>
      )}
      <Markdown text={message.text} className="md-answer" />
      <button
        type="button"
        onClick={copy}
        title={t("Copy")}
        className="absolute -right-1 top-0 rounded-md p-1 text-fg-4 opacity-0 transition-opacity hover:bg-white/10 hover:text-white group-hover:opacity-100"
      >
        {copied ? <Check className="h-3.5 w-3.5 text-emerald-300" /> : <Copy className="h-3.5 w-3.5" />}
      </button>
    </div>
  )
}

function StreamingReply({ text }: { text: string }) {
  return <Markdown text={text} className="md-answer md-streaming" />
}

/**
 * Answers need the user's own key. Without one, a single line says so and opens the form; the tray's
 * "Use your own API key…" opens the same form (the pending flag covers a panel that wasn't loaded yet).
 */
function KeyArea({ ownKey }: { ownKey: OwnKeyView | null }) {
  const [form, setForm] = useState(false)
  useEffect(() => {
    void api.invoke("ownkey:pending").then((pending) => pending && setForm(true))
  }, [])
  useEvent("ownkey:open", () => {
    setForm(true)
    void api.invoke("ownkey:pending")
  })
  if (form) return <OwnKeyForm current={ownKey} onClose={() => setForm(false)} />
  if (ownKey) return null
  return (
    <div className="mx-3 mt-3 flex items-center gap-2 rounded-lg bg-white/[0.04] px-3 py-2 text-body text-fg-2">
      <KeyRound className="h-3.5 w-3.5 shrink-0 text-fg-3" />
      <span className="min-w-0 flex-1">{t("Add your API key to get answers.")}</span>
      <button type="button" className="shrink-0 font-medium text-accent hover:text-white" onClick={() => setForm(true)}>
        {t("Add key")}
      </button>
    </div>
  )
}

/**
 * Answers from your own OpenAI-compatible endpoint: no account, no limits.
 * The model list loads from the endpoint when it offers one; Save checks everything with one tiny request.
 */
function OwnKeyForm({ current, onClose }: { current: OwnKeyView | null; onClose: () => void }) {
  const [baseUrl, setBaseUrl] = useState<string>(current?.baseUrl ?? OWN_KEY_PRESETS[0].baseUrl)
  const [key, setKey] = useState("")
  const [model, setModel] = useState(current?.model ?? "")
  const [models, setModels] = useState<string[]>([])
  const [modelsNote, setModelsNote] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const keepsSavedKey = Boolean(current?.hasKey && current.baseUrl === baseUrl.trim().replace(/\/+$/, ""))

  const loadModels = async (url = baseUrl, apiKey = key) => {
    if (!/^https?:\/\/\S+/i.test(url.trim())) return
    setModelsNote(null)
    try {
      const list = await api.invoke("ownkey:models", { baseUrl: url, key: apiKey })
      setModels(list)
      setModelsNote(list.length ? null : t("This endpoint lists no models: type the model name."))
    } catch {
      setModels([])
      setModelsNote(t("Couldn't load the model list: type the model name."))
    }
  }
  useEffect(() => {
    if (current) void loadModels()
  }, [])

  const save = async () => {
    setSaving(true)
    setError(null)
    try {
      await api.invoke("ownkey:save", { baseUrl, key, model })
      onClose()
    } catch (err) {
      setError(plainError(err))
    } finally {
      setSaving(false)
    }
  }

  const field = "h-6 min-w-0 rounded border border-white/[0.12] bg-white/5 px-2 text-ui text-white placeholder:text-fg-4 focus:border-accent/70 focus:outline-none"
  return (
    <form
      className="mx-3 mt-3 rounded-lg bg-white/[0.04] px-3 py-2.5 text-ui text-fg-2"
      onSubmit={(e) => {
        e.preventDefault()
        void save()
      }}
    >
      <div className="mb-1.5 flex items-center gap-1.5">
        <KeyRound className="h-3 w-3 text-fg-3" />
        <span className="font-medium text-fg">{t("Use your own API key")}</span>
        <span className="ml-auto flex gap-1">
          {OWN_KEY_PRESETS.map((p) => (
            <button
              key={p.label}
              type="button"
              className={cn("rounded px-1.5 py-0.5 text-meta", baseUrl === p.baseUrl ? "bg-white/15 text-white" : "text-fg-3 hover:bg-white/10 hover:text-white")}
              onClick={() => {
                setBaseUrl(p.baseUrl)
                setModels([])
                void loadModels(p.baseUrl)
              }}
            >
              {p.label}
            </button>
          ))}
        </span>
      </div>
      <div className="grid grid-cols-[auto_1fr] items-center gap-x-2 gap-y-1">
        <label htmlFor="own-url" className="text-fg-3">{t("API address")}</label>
        <input id="own-url" className={field} value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} onBlur={() => void loadModels()} spellCheck={false} />
        <label htmlFor="own-key" className="text-fg-3">{t("API key")}</label>
        <input
          id="own-key"
          type="password"
          className={field}
          value={key}
          onChange={(e) => setKey(e.target.value)}
          onBlur={() => void loadModels()}
          placeholder={keepsSavedKey ? t("Saved. Leave empty to keep it.") : t("Not needed for Ollama")}
          autoComplete="off"
        />
        <label htmlFor="own-model" className="text-fg-3">{t("Model")}</label>
        <input id="own-model" className={field} value={model} onChange={(e) => setModel(e.target.value)} list="own-models" placeholder={t("Pick or type a model")} spellCheck={false} />
        <datalist id="own-models">
          {models.map((m) => (
            <option key={m} value={m} />
          ))}
        </datalist>
      </div>
      {modelsNote && <p className="mt-1 text-meta text-fg-3">{modelsNote}</p>}
      {error && <p className="selectable mt-1 text-ui text-amber-300">{error}</p>}
      <div className="mt-1.5 flex items-center gap-1">
        <span className="min-w-0 flex-1 text-meta leading-snug text-fg-4">{t("Answers go straight to this provider. The key stays on this computer.")}</span>
        {current && (
          <Button
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-ui"
            onClick={() => {
              void api.invoke("ownkey:clear").catch(() => {})
              onClose()
            }}
          >
            {t("Stop using")}
          </Button>
        )}
        <Button variant="ghost" size="sm" className="h-6 px-2 text-ui" onClick={onClose}>
          {t("Cancel")}
        </Button>
        <Button type="submit" variant="primary" size="sm" className="h-6 px-2.5 text-ui" disabled={saving || !model.trim() || !baseUrl.trim()}>
          {saving ? t("Checking…") : t("Save")}
        </Button>
      </div>
    </form>
  )
}

interface Turn {
  side: "you" | "them" | "other"
  label: string
  texts: string[]
}

/** Speaker labels stay English as data (the model and saved meetings read them); translate them on screen. */
function speakerText(label: string): string {
  const numbered = label.match(/^Speaker (\d+)$/)
  return numbered ? t("Speaker {n}", { n: numbered[1] }) : t(label)
}

/** Consecutive lines from the same side become one turn. */
function toTurns(lines: TranscriptLine[]): Turn[] {
  const turns: Turn[] = []
  for (const l of lines) {
    const side = l.channel ?? "other"
    const label = segmentLabel(l) || ""
    const last = turns[turns.length - 1]
    if (last && last.side === side && last.label === label) last.texts.push(l.text)
    else turns.push({ side, label, texts: [l.text] })
  }
  return turns
}

function Transcript(props: {
  status: SessionStatus
  connected: boolean
  source: AudioSource
  notice: string | null
  lines: TranscriptLine[]
  interim: Interim
  levels: LevelStore<AudioLevels>
  /** Answer exactly the words shown on the row the button sits on. */
  onAnswer: (heard: string) => void
  onSource: (s: AudioSource) => void
  deviceId: string
  onDevice: (id: string) => void
  /** Suggested questions while listening; off sends nothing to the AI for them. */
  suggestions: boolean
  onSuggestions: (on: boolean) => void
}) {
  const { status, connected, notice, lines, interim, levels, onAnswer } = props
  const [copied, setCopied] = useState(false)
  const [busy, setBusy] = useState(false)
  useEvent("chat:busy", setBusy)
  const live = [interim.them, interim.you, interim.other].filter(Boolean).join(" ")
  const list = useStickToBottom<HTMLDivElement>([lines.length, live])

  const turns = toTurns(lines)
  const answerAt = answerRow(turns, status !== "idle")
  const text = turns.map((turn) => (turn.label ? `${speakerText(turn.label)}: ${turn.texts.join(" ")}` : turn.texts.join(" "))).join("\n")
  const copy = async () => {
    if (await copyText(text)) {
      setCopied(true)
      setTimeout(() => setCopied(false), 1200)
    }
  }

  return (
    <>
      {notice && <div className="mx-3 mt-2 animate-fade-in rounded-lg bg-amber-500/10 px-3 py-1.5 text-ui text-amber-200 ring-1 ring-inset ring-amber-400/20">{notice}</div>}
      {status === "idle" ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-4 text-center">
          <p className="text-body text-fg-3">{t("The live transcript shows here while listening.")}</p>
          <Button variant="primary" size="sm" className="rounded-full px-3" onClick={() => void api.invoke("session:start").catch(() => {})}>
            <Mic className="h-3.5 w-3.5" /> {t("Start listening")}
          </Button>
        </div>
      ) : (
        <div ref={list.ref} onScroll={list.onScroll} className="scroll selectable min-h-0 flex-1 px-4 py-2">
          {/* One grid for every row, so the names line up however long the longest is. */}
          <div className="grid grid-cols-[auto_1fr] gap-x-3">
            {turns.map((turn, i) => (
              <TurnRow key={i} turn={turn} answer={i === answerAt ? <AnswerChip busy={busy} onAnswer={() => onAnswer(turn.texts.join(" "))} /> : null} />
            ))}
            {(["them", "other", "you"] as const).map((side) => {
              const words = interim[side]
              return words ? <TurnRow key={`live-${side}`} turn={{ side, label: "", texts: [words] }} live /> : null
            })}
          </div>
          {!text && !live && <p className="py-1 text-body text-fg-3">{connected ? t("Listening…") : t("Starting…")}</p>}
        </div>
      )}
      <footer className="flex h-10 shrink-0 items-center gap-3 border-t border-white/[0.06] pl-2 pr-1.5">
        <SourceMenu {...props} />
        <Levels store={levels} />
        <Button variant="ghost" size="icon-sm" className="ml-auto text-fg-3" onClick={copy} disabled={!text} title={t("Copy transcript")}>
          {copied ? <Check className="h-3.5 w-3.5 text-emerald-300" /> : <Copy className="h-3.5 w-3.5" />}
        </Button>
      </footer>
    </>
  )
}

/** A speaker's name and what they said; the other side's words read brightest, yours a step back. */
function TurnRow({ turn, live, answer }: { turn: Turn; live?: boolean; answer?: React.ReactNode }) {
  const mine = turn.side === "you"
  const name = turn.label ? speakerText(turn.label) : mine ? t("You") : t("Them")
  return (
    <>
      <span className={cn("py-1 text-ui font-medium leading-[22px]", mine ? "text-fg-2" : "text-fg-3")}>{name}</span>
      <div className={cn("flex items-start gap-3 py-1 text-content", live ? "text-fg-3" : mine ? "text-fg-2" : "text-fg")}>
        <div className="min-w-0 flex-1 space-y-1">
          {turn.texts.map((line, i) => <p key={i}>{line}</p>)}
        </div>
        {answer}
      </div>
    </>
  )
}

function AnswerChip({ busy, onAnswer }: { busy: boolean; onAnswer: () => void }) {
  return (
    <button
      type="button"
      disabled={busy}
      onClick={onAnswer}
      title={t("Answer the last thing heard")}
      className="mt-px flex h-6 shrink-0 items-center rounded-full bg-white/10 px-2.5 text-ui font-medium text-fg transition-[color,background-color,transform] duration-150 ease-out hover:bg-white/15 hover:text-white motion-safe:active:scale-[0.97] disabled:opacity-40"
    >
      {t("Answer")}
    </button>
  )
}

const MENU_MAX_HEIGHT = 288
/** The gap under the menu (above its button) plus the panel's margin and padding above it. */
const MENU_CLEARANCE = 20

/** What to listen to, which microphone, and whether to suggest questions: one button, one small menu. */
function SourceMenu({ source, onSource, deviceId, onDevice, suggestions, onSuggestions }: {
  source: AudioSource
  onSource: (s: AudioSource) => void
  deviceId: string
  onDevice: (id: string) => void
  suggestions: boolean
  onSuggestions: (on: boolean) => void
}) {
  const [open, setOpen] = useState(false)
  const [devices, setDevices] = useState<AudioInputDevice[]>([])
  const [maxHeight, setMaxHeight] = useState(MENU_MAX_HEIGHT)
  const ref = useRef<HTMLDivElement>(null)
  const toggle = () => {
    // It opens upward, so it is never taller than the room above it; its own scrollbar reaches the rest.
    const top = ref.current?.getBoundingClientRect().top
    if (!open && top !== undefined) setMaxHeight(Math.min(MENU_MAX_HEIGHT, Math.floor(top - MENU_CLEARANCE)))
    setOpen(!open)
  }
  useEffect(() => {
    if (!open) return
    // Read the microphones again each time, so new devices show up.
    void listAudioInputs().then(setDevices).catch(() => setDevices([]))
    const onDown = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false)
    }
    window.addEventListener("pointerdown", onDown)
    return () => window.removeEventListener("pointerdown", onDown)
  }, [open])
  const item = "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-body text-fg-2 hover:bg-white/[0.06] hover:text-white"

  return (
    <div
      ref={ref}
      className="relative"
      onKeyDown={(e) => {
        // Esc closes the menu first; the panel only hides on the next one.
        if (e.key === "Escape" && open) {
          e.stopPropagation()
          setOpen(false)
        }
      }}
    >
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={toggle}
        title={t("What to transcribe")}
        className="flex h-7 items-center gap-1.5 rounded-lg px-2 text-ui text-fg-2 transition-colors hover:bg-white/[0.06] hover:text-white"
      >
        <Mic className="h-3.5 w-3.5" />
        {t(AUDIO_SOURCE_LABELS[source])}
        <ChevronDown className="h-3.5 w-3.5 text-fg-4" />
      </button>
      {open && (
        <div role="menu" style={{ maxHeight }} className="absolute bottom-9 left-0 z-10 w-72 animate-fade-in overflow-y-auto rounded-xl bg-popover p-1 ring-1 ring-inset ring-white/10">
          <p className="px-2 pb-1 pt-1.5 text-meta font-medium text-fg-4">{t("Listen to")}</p>
          {(Object.keys(AUDIO_SOURCE_LABELS) as AudioSource[]).map((s) => (
            <button key={s} type="button" role="menuitemradio" aria-checked={s === source} className={item} onClick={() => onSource(s)}>
              <span className="flex-1">{t(AUDIO_SOURCE_LABELS[s])}</span>
              {s === source && <Check className="h-3.5 w-3.5 text-fg" />}
            </button>
          ))}
          {source !== "system" && (
            <>
              <p className="px-2 pb-1 pt-2.5 text-meta font-medium text-fg-4">{t("Microphone")}</p>
              {[{ id: "", label: t("Default microphone"), isMonitor: false }, ...devices].map((d) => (
                <button key={d.id || "default"} type="button" role="menuitemradio" aria-checked={d.id === deviceId} className={item} onClick={() => onDevice(d.id)}>
                  <span className="min-w-0 flex-1 truncate">{d.isMonitor ? t("{label} (system audio)", { label: d.label }) : d.label}</span>
                  {d.id === deviceId && <Check className="h-3.5 w-3.5 shrink-0 text-fg" />}
                </button>
              ))}
              {deviceId && !devices.some((d) => d.id === deviceId) && <p className="px-2 py-1.5 text-body text-fg-4">{t("Previously selected device (unplugged)")}</p>}
            </>
          )}
          <div className="my-1 h-px bg-white/[0.06]" />
          <label className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-body text-fg-2 hover:bg-white/[0.06]" title={t("Suggested questions while listening. Off: just the transcript, nothing is sent to the AI for suggestions.")}>
            <span className="flex-1">{t("Suggested questions")}</span>
            <Toggle size="sm" checked={suggestions} onChange={onSuggestions} label={t("Suggested questions")} />
          </label>
        </div>
      )}
    </div>
  )
}

/** Microphone and system-audio meters; dimmed when that source is not captured. Only they re-render as levels change. */
function Levels({ store }: { store: LevelStore<AudioLevels> }) {
  const levels = useSyncExternalStore(store.subscribe, store.get)
  return (
    <div className="flex items-center gap-2.5">
      <Meter icon={<Mic className="h-3 w-3" />} level={levels.microphone} title={t("Microphone")} />
      <Meter icon={<Volume2 className="h-3 w-3" />} level={levels.system} title={t("System audio")} />
    </div>
  )
}

function Meter({ icon, level, title }: { icon: React.ReactNode; level: number | null; title: string }) {
  const active = level !== null
  const pct = Math.round((level ?? 0) * 100)
  return (
    <div className={cn("flex items-center gap-1", active ? "text-fg-3" : "text-fg-4")} title={active ? `${title}: ${pct}%` : t("{title}: not captured", { title })}>
      {icon}
      <div className="h-1 w-6 overflow-hidden rounded-full bg-white/10">
        <div className={cn("h-full rounded-full transition-[width] duration-100", pct > 70 ? "bg-amber-400" : "bg-white/60")} style={{ width: `${active ? Math.max(pct, 2) : 0}%` }} />
      </div>
    </div>
  )
}
