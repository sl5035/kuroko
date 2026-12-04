import { EventEmitter } from "node:events"
import { relayIdentity } from "./relayAuth"
import {
  getLanguage,
  segmentLabel,
  type Meeting,
  type SessionState,
  type SessionStatus,
  type TranscriptEvent,
  type TranscriptSegment,
  type Utterance
} from "../../shared/types"
import { DeepgramSocket } from "./deepgram"
import { EchoFilter } from "./echo"
import type { AsrModel } from "./asrModel"
import { LocalAsrSocket } from "./localAsr"
import type { MeetingStore } from "./meetings"
import type { ReportGenerator } from "./reports"
import type { SettingsStore } from "./settings"
import { t } from "../../shared/i18n"

interface Deps {
  settings: SettingsStore
  meetings: MeetingStore
  reports: ReportGenerator
  /** The on-device model; without it the session always uses the cloud. */
  asrModel?: AsrModel
  /** Whether the account's plan includes cloud transcription (Unlimited); otherwise the setting is ignored. */
  cloudTranscription?: () => boolean
  /** Injectable for tests. */
  createSocket?: (deviceId: string, language: string) => TranscriptionSocket
  /** A finished session was saved (main writes it as a text file); errors are the caller's to handle. */
  onFinished?: (meeting: Meeting) => void
}

/** What the session needs from a transcription engine (Deepgram over the relay, or on-device Nemotron). */
export interface TranscriptionSocket extends EventEmitter {
  readonly isOpen: boolean
  /** Takes the capture's stereo stream (left = microphone, right = system audio) and transcribes each side. */
  readonly stereo?: boolean
  connect(): Promise<void>
  sendAudio(pcm16: ArrayBuffer): void
  close(): void
}

const MAX_RECONNECTS = 5
/** An utterance is also closed when the speaker keeps talking this long without a pause. */
const UTTERANCE_MAX_MS = 20000
/** How long Stop waits for the lines the engine was still hearing; the local worker is killed after 1.5 s. */
const STOP_FLUSH_MS = 2500

/**
 * The one recording session. Owns the transcript, the transcription engine,
 * reconnection and utterance detection.
 *
 * Events: "state" (SessionState), "transcript" (TranscriptEvent), "utterance" (Utterance)
 */
export class RecordingSession extends EventEmitter {
  private status: SessionStatus = "idle"
  private startedAt: number | null = null
  private notice: string | null = null
  private socket: TranscriptionSocket | null = null
  private reconnects = 0
  private reconnectTimer: NodeJS.Timeout | null = null
  private segments: TranscriptSegment[] = []
  /** Finished segments not yet closed into an utterance, per speaker channel. */
  private pending = new Map<string, TranscriptSegment[]>()
  private lastUtterance: Utterance | null = null
  /** A Stop still waiting for the engine's last lines; a later finish() waits for it too. */
  private saving: Promise<Meeting | null> | null = null
  private echo = new EchoFilter()
  private echoTimer: NodeJS.Timeout | null = null
  /** Words of yours on screen for a line not yet finished; an older line's verdict must not wipe them. */
  private liveYou: TranscriptEvent | null = null

  constructor(private readonly deps: Deps) {
    super()
  }

  state(): SessionState {
    const s = this.deps.settings.get()
    return {
      status: this.status,
      startedAt: this.startedAt,
      notice: this.notice,
      connected: this.socket?.isOpen ?? false,
      audioSource: s.audioSource,
      audioDeviceId: s.audioDeviceId
    }
  }

  /** Plain transcript with speaker labels when diarization produced any. */
  transcriptText(): string {
    return formatTranscript(this.segments)
  }

  getLastUtterance(): Utterance | null {
    return this.lastUtterance
  }

  async start(): Promise<SessionState> {
    if (this.status !== "idle") return this.state()
    this.segments = []
    this.pending.clear()
    this.lastUtterance = null
    this.echo = new EchoFilter()
    this.liveYou = null
    this.reconnects = 0
    this.startedAt = Date.now()
    this.setStatus("connecting")
    try {
      if (await this.openSocket()) this.setStatus("recording")
    } catch (err) {
      this.socket = null
      this.startedAt = null
      this.setStatus("idle", (err as Error).message)
      throw err
    }
    return this.state()
  }

  pause(): SessionState {
    if (this.status === "recording") this.setStatus("paused")
    return this.state()
  }

  resume(): SessionState {
    if (this.status !== "paused") return this.state()
    if (!this.socket?.isOpen) {
      // Resume opens the engine itself; a pending reconnect would replace it and leave the session connecting.
      this.cancelReconnect()
      this.setStatus("connecting")
      this.openSocket()
        .then((current) => {
          if (current) this.setStatus("recording")
        })
        .catch((err) => this.setStatus("idle", (err as Error).message))
    } else {
      this.setStatus("recording")
    }
    return this.state()
  }

  /** Capture delivers 16 kHz stereo PCM16: left = microphone (you), right = system audio (them). */
  sendAudio(pcm16: ArrayBuffer): void {
    if (this.status !== "recording" || !this.socket) return
    this.socket.sendAudio(this.socket.stereo ? pcm16 : downmix(pcm16))
  }

  /** Whether quitting now would lose a session: one is running, or a Stop is still saving it. */
  hasUnsavedSession(): boolean {
    return this.status !== "idle" || this.saving !== null
  }

  /** Stop and save, with the lines the engine sends as it closes. Returns null when nothing was transcribed. */
  async finish(): Promise<Meeting | null> {
    if (this.status === "idle") return this.saving ?? null
    const save = this.stopAndSave()
    this.saving = save
    try {
      return await save
    } finally {
      if (this.saving === save) this.saving = null
    }
  }

  private async stopAndSave(): Promise<Meeting | null> {
    const startTime = this.startedAt ?? Date.now()
    const endTime = Date.now()
    const segments = this.segments
    const echo = this.echo
    const flushing = this.socket?.isOpen ? this.socket : null
    if (flushing) this.socket = null
    this.teardown()
    this.setStatus("idle")
    if (flushing) await this.flush(flushing, segments, echo)
    // Lines of yours still waiting on the echo check are judged now that nothing more will arrive.
    for (const { event, echo: isEcho, at } of echo.release(Date.now(), true)) if (!isEcho) insertInOrder(segments, segmentOf(event, at))
    if (echo.youLines > 0) console.info(`[echo] dropped ${echo.dropped} of ${echo.youLines} You lines`)

    if (segments.length === 0) return null
    const text = formatTranscript(segments)
    const meeting: Meeting = {
      id: `meeting_${startTime}_${Math.random().toString(36).slice(2, 8)}`,
      title: titleFromTranscript(segments.map((s) => s.text).join(" ")),
      startTime,
      endTime,
      duration: endTime - startTime,
      transcript: segments,
      fullTranscriptText: text,
      language: this.deps.settings.get().audioLanguage,
      status: "processing",
      createdAt: endTime,
      updatedAt: endTime
    }
    this.deps.meetings.save(meeting)
    this.deps.onFinished?.(meeting)
    // Report generation runs in the background; the meeting syncs to the web dashboard when it's done.
    void this.deps.reports.generate(meeting.id).catch((err) => console.error("[session] report failed:", err))
    return meeting
  }

  cancel(): SessionState {
    this.teardown()
    this.segments = []
    this.pending.clear()
    this.setStatus("idle")
    return this.state()
  }

  /** Closes the engine, keeping the final lines it sends on the way out, for at most STOP_FLUSH_MS. */
  private flush(socket: TranscriptionSocket, segments: TranscriptSegment[], echo: EchoFilter): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer)
        socket.removeAllListeners("transcript")
        socket.removeAllListeners("close")
        resolve()
      }
      const timer = setTimeout(done, STOP_FLUSH_MS)
      socket.removeAllListeners()
      // Saved only: the panel cleared its transcript at Stop, so a line sent now would open the next session's.
      socket.on("transcript", (event: TranscriptEvent) => {
        echo.feed(event)
        if (event.isFinal && event.channel !== "you") insertInOrder(segments, segmentOf(event))
      })
      socket.on("error", (err: Error) => console.warn("[session] engine error while stopping:", err.message))
      socket.on("close", done)
      socket.close()
    })
  }

  /** Opens a new engine. Resolves false when Stop or a newer engine replaced it while it was starting. */
  private async openSocket(): Promise<boolean> {
    if (this.socket) discard(this.socket)
    const settings = this.deps.settings.get()
    const language = getLanguage(settings.audioLanguage)
    const deviceId = this.deps.settings.deviceId()
    // Cloud transcription runs through Meetingly's server and is part of Unlimited: on any other plan (or with
    // only an own key) the session stays on this computer, whatever the setting says.
    const cloudAllowed = (this.deps.cloudTranscription?.() ?? true) && !(settings.ownKey !== null && !settings.cloud)
    const local = Boolean(this.deps.asrModel) && (settings.transcriptionEngine === "local" || !cloudAllowed)
    const socket: TranscriptionSocket = this.deps.createSocket
      ? this.deps.createSocket(deviceId, language.deepgram)
      : local
        ? new LocalAsrSocket({ language: language.asr, model: this.deps.asrModel! })
        : new DeepgramSocket({ deviceId, language: language.deepgram, headers: relayIdentity(this.deps.settings) })
    this.socket = socket

    socket.on("transcript", (event: TranscriptEvent) => this.onTranscript(event))
    socket.on("error", (err: Error) => console.warn(local ? "[asr]" : "[deepgram]", err.message))
    socket.on("progress", (percent: number) => {
      this.notice = t("Downloading the speech model, {percent}%. This happens once.", { percent })
      this.emitState()
    })
    socket.on("close", (_code: number, _reason: string, byUs: boolean) => {
      if (byUs || this.status === "idle") return
      this.emitState()
      this.scheduleReconnect()
    })
    try {
      await socket.connect()
    } catch (err) {
      if (this.socket !== socket) return false
      throw err
    }
    if (this.socket !== socket) return false
    this.reconnects = 0
    this.notice = null
    this.emitState()
    return true
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return
    if (this.reconnects >= MAX_RECONNECTS) {
      this.setStatus("paused", t("Connection lost. Press resume to reconnect."))
      return
    }
    this.reconnects += 1
    const delay = Math.min(30000, 1000 * 2 ** (this.reconnects - 1))
    this.notice = t("Connection lost, reconnecting ({n}/{max})…", { n: this.reconnects, max: MAX_RECONNECTS })
    this.emitState()
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null
      if (this.status === "idle") return
      try {
        await this.openSocket()
      } catch (err) {
        console.warn("[session] reconnect failed:", (err as Error).message)
        this.scheduleReconnect()
      }
    }, delay)
  }

  private onTranscript(event: TranscriptEvent): void {
    const looksLikeEcho = this.echo.feed(event)
    const mine = event.channel === "you"
    if (event.isFinal && mine) {
      // Held until "them" speech said at the same time has arrived; its words in progress stay up meanwhile.
      this.liveYou = null
      this.scheduleEchoCheck()
      return
    }
    if (looksLikeEcho) {
      this.clearLive(event)
      if (mine) this.liveYou = null
      return
    }
    if (mine) this.liveYou = event
    this.accept(event, Date.now())
  }

  private scheduleEchoCheck(): void {
    const due = this.echo.nextRelease()
    if (this.echoTimer || due === null) return
    this.echoTimer = setTimeout(() => {
      this.echoTimer = null
      for (const { event, echo, at } of this.echo.release()) {
        const newer = this.liveYou
        if (!echo) this.accept(event, at)
        else {
          if (!newer) this.clearLive(event)
          // The echo is kept out, but where speech ended still closes what was said before it.
          if (event.speechFinal) this.closeUtterance(event.channel ?? "all", event.heardAt)
        }
        // A finished line clears the words in progress on screen, so put a newer line's back.
        if (newer) this.emit("transcript", newer)
      }
      this.scheduleEchoCheck()
    }, Math.max(0, due - Date.now()))
  }

  /** Clears words in progress on the event's side from the panel, for an echo kept out of the transcript. */
  private clearLive(event: TranscriptEvent): void {
    this.emit("transcript", { ...event, text: "", isFinal: false, speechFinal: false })
  }

  private accept(event: TranscriptEvent, at: number): void {
    this.emit("transcript", event.isFinal ? { ...event, at } : event)
    if (!event.isFinal) return
    const segment = segmentOf(event, at)
    insertInOrder(this.segments, segment)
    const key = segment.channel ?? "all"
    const pending = this.pending.get(key) ?? []
    pending.push(segment)
    this.pending.set(key, pending)
    if (event.speechFinal || at - pending[0].timestamp > UTTERANCE_MAX_MS) this.closeUtterance(key, event.heardAt)
  }

  private closeUtterance(key: string, heardAt?: number): void {
    const pending = this.pending.get(key)
    if (!pending || pending.length === 0) return
    const utterance: Utterance = {
      text: pending.map((s) => s.text).join(" "),
      speaker: pending[pending.length - 1].speaker,
      channel: pending[pending.length - 1].channel ?? null,
      timestamp: Date.now(),
      heardAt
    }
    this.pending.delete(key)
    this.lastUtterance = utterance
    this.emit("utterance", utterance)
  }

  private cancelEchoCheck(): void {
    if (this.echoTimer) clearTimeout(this.echoTimer)
    this.echoTimer = null
  }

  private cancelReconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
  }

  private teardown(): void {
    this.cancelReconnect()
    this.cancelEchoCheck()
    if (this.socket) discard(this.socket)
    this.socket = null
    this.startedAt = null
    this.notice = null
  }

  private setStatus(status: SessionStatus, notice: string | null = null): void {
    this.status = status
    this.notice = notice
    this.emitState()
  }

  private emitState(): void {
    this.emit("state", this.state())
  }
}

/** Closes an engine the session is done with; an error it reports afterwards is logged instead of thrown. */
function discard(socket: TranscriptionSocket): void {
  socket.removeAllListeners()
  socket.on("error", (err: Error) => console.warn("[session] engine error after closing:", err.message))
  socket.close()
}

function segmentOf(event: TranscriptEvent, at = Date.now()): TranscriptSegment {
  return { text: event.text, timestamp: at, confidence: event.confidence, speaker: event.speaker, channel: event.channel ?? null }
}

/** Lines of yours are added after the echo check, so each goes in by when it was said. */
function insertInOrder(segments: TranscriptSegment[], segment: TranscriptSegment): void {
  let i = segments.length
  while (i > 0 && segments[i - 1].timestamp > segment.timestamp) i--
  segments.splice(i, 0, segment)
}

/** Join segments, prefixing a speaker label (You / Them, or the diarized speaker) whenever it changes. */
export function formatTranscript(segments: TranscriptSegment[]): string {
  const labelled = segments.some((s) => s.channel || s.speaker !== null)
  if (!labelled) return segments.map((s) => s.text).join(" ")
  const lines: string[] = []
  let current: string | undefined
  for (const s of segments) {
    const label = segmentLabel(s) || "Unknown"
    if (label !== current) {
      current = label
      lines.push(`${label}: ${s.text}`)
    } else {
      lines[lines.length - 1] += ` ${s.text}`
    }
  }
  return lines.join("\n")
}

/** Stereo PCM16 (interleaved) to mono by averaging, for engines that take one stream (Deepgram). */
export function downmix(stereo: ArrayBuffer): ArrayBuffer {
  const input = new Int16Array(stereo, 0, (stereo.byteLength >> 2) << 1)
  const out = new Int16Array(input.length >> 1)
  for (let i = 0; i < out.length; i++) out[i] = (input[2 * i] + input[2 * i + 1]) >> 1
  return out.buffer
}

export function titleFromTranscript(text: string, fallback = t("Untitled meeting")): string {
  const clean = text.trim()
  if (!clean) return fallback
  const first = clean.split(/[.!?]/)[0].trim()
  if (first.length >= 6 && first.length <= 60) return first
  return clean.length > 60 ? `${clean.slice(0, 57).trimEnd()}…` : clean
}
