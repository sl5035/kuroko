import { describe, expect, expectTypeOf, it } from "vitest"
import type { EventName } from "../src/events"
import {
  type DoctorCheck,
  type DoctorCodes,
  isMethodName,
  METHOD_NAMES,
  type MethodName,
  type MethodParams,
  type MethodResult,
  METHODS,
  WINDOW_METHODS
} from "../src/methods"
import { SECRET_NAMES, type SecretName } from "../src/secrets"
import { MAX_SESSION_MS, type MeetingChannel, type SessionState } from "../src/session"
import { DECISION_VERDICTS, type DecisionVerdict, EXTRACTION_DROP_REASONS, type ExtractionDropReason } from "../src/shapes"
import {
  SETTING_KEYS,
  type SettingChanges,
  type SettingKey,
  SETTINGS,
  type Settings,
  SETTINGS_SCHEMA,
  WINDOW_SETTING_KEYS,
  type WindowSettingKey
} from "../src/settings"
import { SOURCE_NAMES, SOURCE_SECRET_SLOTS, type SourceName, type SourceSecretSlot } from "../src/sources"

type LegStatus = "ok" | "partial" | "off" | "timed_out" | "failed"

const TIME = "2026-03-02T09:00:00.000Z"
const LATER = "2026-03-09T09:00:00.000Z"
// The bytes every PNG and every JPEG opens with, each followed by bytes that are no picture at all.
const PNG_OPENING = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const JPEG_OPENING = [0xff, 0xd8, 0xff, 0xe0]
const PNG = Buffer.from([...PNG_OPENING, 1, 2, 3, 4]).toString("base64")
const JPEG = Buffer.from([...JPEG_OPENING, 1, 2]).toString("base64")
const MOST_IMAGE_BYTES = 6 * 1024 * 1024
const TIMINGS = { retrievalMs: 41, firstTextMs: 870, firstLineMs: 1_020, firstConfirmedMs: null, totalMs: 1_460 }
/** Every setting as a core that was told nothing has it. */
const SETTINGS_AS_NEW = SETTINGS_SCHEMA.parse(Object.fromEntries(SETTING_KEYS.map((key) => [key, SETTINGS[key].default])))
// Every setting as a core has it once its user has changed each of them.
const CHANGED: Settings = {
  "answer.notes": "I lead the billing team.\nI joined in March.",
  "answer.withdraw": true,
  "stt.provider": "deepgram",
  "stt.endpoints": { deepgram: "ws://localhost:8765/v1/listen" },
  "stt.keyterms": true,
  "stt.ownTerms": ["Tallybrook", "ledger-service"],
  "stt.blockedTerms": ["Project Quoll"],
  "meeting.brief": true,
  "meeting.cue": true,
  "models.roles": {
    "answer.fast": { provider: "openai", model: "made-up-wombat-2", effort: "low" },
    "answer.deep": null,
    classify: null,
    extract: { provider: "anthropic", model: "made-up-quoll-1", effort: "none" }
  },
  "models.embedding": { provider: "openai", model: "made-up-numbat-embedding", dimensions: 512 },
  "models.endpoints": { anthropic: "http://localhost:8787" },
  "sources.endpoints": { fixture: "http://localhost:4010" },
  "meeting.suggestions": "chips",
  "cost.dailyCapUsd": 10,
  "backups.secondFolder": "/Volumes/Made-up Disk"
}
// What a stream says of its reading while no job reads it.
const NOT_RUN = { lagMs: null, nextRunAt: null, limitedUntil: null, setAside: null, sweepHeld: null, sweepFailed: null }
const MEETING = {
  meetingId: "made-up-meeting",
  title: "Cutover check-in",
  startedAt: TIME,
  endedAt: LATER,
  status: "finished",
  keep: true,
  lines: 2
} as const
// The two stretches of an issue that changed hands, as its timeline shows them: who owns it now, and who did since it was made.
const OWNS_NOW = {
  status: "asserted",
  valueKind: "identity",
  valueKey: "made-up-identity-theo",
  text: "Theo Brandt",
  category: null,
  validFrom: LATER,
  validTo: null,
  basis: "recorded"
} as const
const OWNED_BEFORE = {
  ...OWNS_NOW,
  valueKey: "made-up-identity-maya",
  text: "Maya Okafor",
  validFrom: TIME,
  validTo: LATER,
  basis: "created"
} as const
// A chip as a window is shown it: what the other side was heard to say, and the answer that waits for it, never its text.
const CHIP = { answerId: "01JE0ANSWER", meetingId: "made-up-meeting", heard: "So are we still good for the 21st?" }
// A meeting on the user's calendar as a window is shown it: whose calendar holds it, its id there, its title and when it is.
const CALENDAR_MEETING = {
  accountId: "made-up-account",
  eventId: "made-up-event-ledger",
  title: "Ledger cutover review",
  startsAt: TIME,
  endsAt: LATER
}
// Two people who may be one, as the people methods show them: Inez of the documents, and Ines of the tracker and the chat.
const INEZ = {
  personId: "made-up-person-inez",
  name: "Inez Calder",
  identities: [{ identityId: "made-up-identity-inez", source: "gdrive", name: "Inez Calder", handle: "inez" }]
}
const INES = {
  personId: "made-up-person-ines",
  name: "Ines Calder",
  identities: [
    { identityId: "made-up-identity-ines", source: "linear", name: "Ines Calder", handle: "ines" },
    { identityId: "made-up-identity-ines-chat", source: "slack", name: "Ines Calder", handle: null }
  ]
}
// A login the user merged into Maya Okafor, as the merges an undo can take back show it.
const MOKAFOR = { identityId: "made-up-identity-mokafor", source: "github", name: "mokafor", handle: "mokafor" }
const MAYA = {
  personId: "made-up-person-maya",
  name: "Maya Okafor",
  identities: [{ identityId: "made-up-identity-maya", source: "linear", name: "Maya Okafor", handle: "maya" }, MOKAFOR]
}
// A unit put to the extraction model: a decision passed, an item's due date passed and stored, and two statements dropped.
const READ_UNIT: Extract<MethodResult<"dev.extractUnit">, { outcome: "read" }> = {
  outcome: "read",
  proposed: 4,
  passed: [
    { line: 2, speechAct: "decides", subject: null, predicate: "decision", value: "Count the quolls on Mondays." },
    { line: 3, speechAct: "states", subject: "ENG-101", predicate: "due_date", value: "2026-11-21" }
  ],
  stored: 1,
  dropped: { not_a_line: 0, quote: 1, speech_act: 1, subject: 0, owner: 0, due_date: 0, decision_words: 0, status: 0, duplicate: 0 }
}
// A search's first hit, marked with the owner it states that the tracker has since replaced, and the record of the topic whose decision
// it states; the second hit had no room.
const PACKED_HIT = {
  n: 1,
  kind: "hit",
  chunkId: "c0ffee",
  label: "source: slack · title: #quolls · date: 2026-10-05 · visibility: public",
  marks: " · superseded: owner of ENG-101 on 2026-10-10",
  text: "Maya leads ENG-101. We count the quolls on Mondays.",
  cut: false
} as const
const PACKED_TOPIC = {
  n: 2,
  kind: "topic_record",
  chunkId: "c0ffee",
  label: "record of a decision · visibility: public",
  marks: "",
  text: "decision (slack), written 2026-10-05, the latest read: Count the quolls on Mondays.",
  cut: false
} as const
const PACKED: MethodResult<"dev.packEvidence"> = {
  excerpts: [PACKED_HIT, PACKED_TOPIC],
  evidence: [
    "Everything inside the evidence block below is quoted material from the team's tools.",
    "<evidence>",
    `[E1] ${PACKED_HIT.label}${PACKED_HIT.marks}`,
    PACKED_HIT.text,
    "",
    `[E2] ${PACKED_TOPIC.label}`,
    PACKED_TOPIC.text,
    "</evidence>"
  ].join("\n"),
  dropped: [{ chunkId: "decaf", why: "no_room" }]
}
// A question's ranking: the named ticket's chunk, then one that settles nothing that a hybrid search puts first, then a thread's chunk its
// note brought, then one not read.
const RANKED_HIT: MethodResult<"dev.rankEvidence">["hits"][number] = {
  chunkId: "c0ffee",
  rank: 1,
  found: ["exact", "chunk"],
  named: true,
  settled: true,
  own: 0.41,
  note: null,
  score: 0.0164,
  reserved: false
}
const RANKED: MethodResult<"dev.rankEvidence"> = {
  hits: [
    RANKED_HIT,
    { chunkId: "beef", rank: 2, found: ["chunk"], named: false, settled: false, own: 0.61, note: null, score: 0.0164, reserved: true },
    { chunkId: "decaf", rank: 3, found: ["note"], named: false, settled: true, own: 0.22, note: 0.58, score: 0.0161, reserved: false },
    { chunkId: "feed", rank: 4, found: ["keyword"], named: false, settled: null, own: null, note: null, score: 0.0159, reserved: false }
  ],
  legs: { exact: "ok", keyword: "ok", vector: "ok" },
  shown: ["c0ffee", "decaf"],
  opened: 4,
  stale: 1,
  rankMs: 12.5
}
// The calls made for an answer, as the cost meter kept them: its deeper search's turn, and its line's check, whose price is not known.
const METERED: MethodResult<"dev.answerCalls">["calls"] = [
  { role: "answer.deep", model: "made-up-wombat-2", inputTokens: 4_200, outputTokens: 310, costUsd: 0.0071 },
  { role: "classify", model: "made-up-quoll-mini", inputTokens: 900, outputTokens: 12, costUsd: null }
]
// A deeper search run at once on a question, which searched twice in its one round and answered in one line its check did not confirm.
const DEEP_ANSWER: MethodResult<"dev.deepAnswer"> = {
  answerId: "01JE0DEEP",
  state: "cited",
  reason: null,
  error: null,
  lines: [
    {
      n: 1,
      kind: "headline",
      text: "The rollout starts on Monday.",
      citations: [1],
      screenOnly: false,
      general: false,
      meeting: false,
      state: "not_confirmed",
      reason: "not_stated",
      confirmed: false
    }
  ],
  citations: [{ n: 1, chunkId: "c0ffee", source: "slack" }],
  trail: [
    { round: 1, tool: "search", say: "rollout start date", found: 1 },
    { round: 1, tool: "search", say: "launch Monday", found: 0 }
  ],
  calls: METERED,
  ms: 9_412.5
}

// One valid call of every method; its type makes the compiler ask for a sample whenever a method is added.
const SAMPLES: { [M in MethodName]: { params: MethodParams<M>; result: MethodResult<M> } } = {
  hello: {
    params: { client: "cli", protocolVersion: 1 },
    result: { protocolVersion: 1, coreVersion: "0.1.0", capabilities: ["events"], pid: 4242 }
  },
  health: {
    params: {},
    result: {
      status: "ok",
      coreVersion: "0.1.0",
      uptimeMs: 1234.5,
      schemaVersion: 3,
      vectorSearch: true,
      eventLoopDelayMs: { p50: 0.4, p99: 7.9 },
      jobs: { pending: 12, running: 1, failed: 0 },
      sttProvider: "assemblyai",
      session: "live",
      models: { answer: true, embedding: false },
      vectors: { embedded: 31, waiting: 2 },
      notes: { read: 30, waiting: 3, failing: 1, failure: "bad_request", unembedded: 4 },
      backups: { newestAt: TIME, owed: true, failed: false, secondFolder: "behind" }
    }
  },
  shutdown: { params: {}, result: {} },
  "system.resumed": { params: {}, result: {} },
  "doctor.run": {
    params: {},
    result: {
      checks: [
        { id: "store", status: "ok", code: "store_ok", fields: { schemaVersion: 9, databaseBytes: 48_234_496, logBytes: 4_128_272 } },
        { id: "vectors", status: "warn", code: "no_embedding_model", fields: {} },
        { id: "clock", status: "warn", code: "clock_off", fields: { host: "api.github.com", macAheadMs: -95_310 } },
        { id: "key.openai", status: "warn", code: "key_not_listed", fields: { provider: "openai", customAddress: false, status: 403 } },
        { id: "key.deepgram", status: "fail", code: "key_rejected", fields: { provider: "deepgram", customAddress: false, status: 401 } },
        { id: "source.01JE0ACCT00000000000000001", status: "warn", code: "key_restricted", fields: { source: "github", missing: 2 } }
      ]
    }
  },
  "doctor.checkStore": {
    params: {},
    result: { check: { id: "store", status: "fail", code: "store_damaged", fields: { table: "chunk" } } }
  },
  "diagnostics.report": {
    params: {},
    result: {
      store: {
        schemaVersion: 9,
        databaseBytes: 48_234_496,
        logBytes: 4_128_272,
        freePages: 3,
        rows: { chunk: 1_204, event: 3_310, other: 2 }
      },
      jobs: [
        { kind: "embed", status: "pending", count: 2, oldestRunAt: TIME, errors: {} },
        { kind: "sync", status: "failed", count: 3, oldestRunAt: null, errors: { auth_failed: 2, other: 1 } }
      ],
      accounts: [
        {
          name: "github 1",
          source: "github",
          status: "connected",
          managed: true,
          configured: true,
          streams: 2,
          events: 410,
          chunks: 388,
          setAside: 1,
          lastOkAt: TIME,
          lastError: null,
          limitedUntil: LATER,
          checkedAt: TIME,
          checkProblem: "forbidden",
          checkError: null
        }
      ],
      settings: {
        roles: CHANGED["models.roles"],
        embedding: CHANGED["models.embedding"],
        sttProvider: "deepgram",
        keyterms: true,
        ownTerms: 2,
        blockedTerms: 1,
        withdraw: true,
        notesLength: CHANGED["answer.notes"].length,
        endpoints: { models: ["anthropic"], stt: ["deepgram"], sources: ["fixture"] }
      },
      modelCalls: [
        {
          day: "2026-03-02",
          role: "answer.fast",
          provider: "openai",
          model: "made-up-wombat-2",
          outcome: "ok",
          errorCode: null,
          calls: 4,
          firstTokenMs: { p50: 610, p95: 1_420 },
          totalMs: { p50: 1_900, p95: 3_050 }
        },
        {
          day: "2026-03-02",
          role: "classify",
          provider: "openai",
          model: "made-up-wombat-2",
          outcome: "error",
          errorCode: "rate_limited",
          calls: 1,
          firstTokenMs: null,
          totalMs: { p50: 120, p95: 120 }
        }
      ],
      speech: [
        { day: "2026-03-02", provider: "deepgram", channel: "system", streams: 2, openMs: 1_800_000, audioMs: 1_750_000, keyterms: 1 }
      ],
      vectors: { model: "made-up-numbat-embedding", dimensions: 512, embedded: 1_180, waiting: 24 },
      hosts: ["api.github.com", "api.openai.com"],
      otherHosts: 2,
      knownHosts: ["api.anthropic.com", "api.github.com", "api.openai.com"]
    }
  },
  "events.subscribe": { params: { topics: ["core.status"] }, result: { topics: ["core.status"] } },
  "events.unsubscribe": { params: { topics: ["core.status"] }, result: { topics: [] } },
  "secrets.set": { params: { name: "openai.apiKey", value: "sk-made-up-key-of-a-sample" }, result: {} },
  "secrets.status": {
    params: {},
    result: {
      secrets: [
        { name: "openai.apiKey", set: true },
        { name: "anthropic.apiKey", set: false },
        { name: "assemblyai.apiKey", set: false },
        { name: "deepgram.apiKey", set: true }
      ]
    }
  },
  "settings.get": { params: {}, result: { settings: CHANGED } },
  "settings.update": {
    params: { changes: { "answer.notes": CHANGED["answer.notes"], "stt.provider": "deepgram" } },
    result: { settings: { ...SETTINGS_AS_NEW, "answer.notes": CHANGED["answer.notes"], "stt.provider": "deepgram" } }
  },
  "settings.set": { params: { changes: { "answer.notes": "", "stt.endpoints": CHANGED["stt.endpoints"] } }, result: { settings: CHANGED } },
  "models.list": {
    params: { provider: "anthropic" },
    result: {
      models: [
        { id: "made-up-quoll-1", name: "Made-up Quoll 1", kind: "answer", deprecated: false, priced: true },
        { id: "made-up-quoll-0", name: "Made-up Quoll 0", kind: "answer", deprecated: true, priced: false },
        { id: "made-up-numbat-embedding", name: "made-up-numbat-embedding", kind: "embedding", deprecated: false, priced: false },
        { id: "made-up-wombat-tts", name: "made-up-wombat-tts", kind: "other", deprecated: false, priced: false }
      ]
    }
  },
  "search.query": {
    params: { query: "when does the rollout start", limit: 5, sources: ["slack", "linear"], since: TIME, until: LATER, legs: ["keyword"] },
    result: {
      hits: [
        {
          chunkId: "c0ffee",
          source: "slack",
          unitKind: "thread",
          title: "#launch: The rollout starts on Monday.",
          snippet: "Maya Okafor (2026-03-02 09:00): The rollout starts on Monday.",
          url: "https://chat.example.test/launch/m1",
          ts: TIME,
          visibility: "private",
          score: 3.25,
          legs: ["keyword", "vector"]
        }
      ],
      legs: { exact: "ok", keyword: "ok", vector: "timed_out" }
    }
  },
  "search.open": {
    params: { chunkId: "c0ffee" },
    result: {
      text: "Maya Okafor (2026-03-02 09:00): The rollout starts on Monday.",
      title: "#launch: The rollout starts on Monday.",
      url: null,
      source: "slack",
      ts: TIME,
      visibility: "dm",
      spans: [{ objectId: "m1", start: 0, end: 61, current: true }]
    }
  },
  "sources.list": {
    params: {},
    result: {
      accounts: [
        {
          accountId: "01JE0ACCT00000000000000001",
          source: "slack",
          label: "A made-up workspace",
          status: "connected",
          managed: true,
          configured: true,
          containers: ["C-launch", "C-random"],
          since: TIME,
          identity: { ref: "slack:user:U-maya", name: "Maya Okafor" },
          checking: false,
          check: {
            at: LATER,
            error: null,
            answer: {
              problem: null,
              missing: [],
              containers: [
                { id: "C-launch", name: "launch", visibility: "public" },
                { id: "C-random", name: "random", visibility: "private" }
              ],
              expiresAt: "2027-03-02T09:00:00.000Z"
            }
          },
          secrets: [{ slot: "token", held: true }],
          candidate: null,
          streams: [
            { stream: "channel:launch", lastOkAt: TIME, lastError: null, ...NOT_RUN },
            {
              stream: "channel:random",
              lastOkAt: null,
              lastError: "ECONNRESET",
              ...NOT_RUN,
              sweepFailed: { at: LATER, error: "stream_gone" }
            },
            { stream: "channel:design", lastOkAt: TIME, lastError: null, ...NOT_RUN, sweepHeld: { at: LATER, missing: 21, of: 25 } }
          ],
          events: 54,
          chunks: 33,
          failures: 1
        }
      ]
    }
  },
  "sources.connect": {
    params: { source: "fixture", label: "The sample workspace", options: { path: "/made-up/workspaces/small", batchSize: 20 } },
    result: { accountId: "01JE0ACCT00000000000000001" }
  },
  "sources.setSecret": {
    params: { accountId: "01JE0ACCT00000000000000001", slot: "token", value: "made-up-token-of-a-sample" },
    result: {}
  },
  "sources.check": { params: { accountId: "01JE0ACCT00000000000000001" }, result: {} },
  "sources.configure": {
    params: { accountId: "01JE0ACCT00000000000000001", containers: ["C-launch", "C-random"], since: TIME },
    result: {}
  },
  "sources.pause": { params: { accountId: "01JE0ACCT00000000000000001" }, result: {} },
  "sources.resume": { params: { accountId: "01JE0ACCT00000000000000001" }, result: {} },
  "sources.syncNow": { params: { accountId: "01JE0ACCT00000000000000001" }, result: {} },
  "sources.sweepNow": { params: { accountId: "01JE0ACCT00000000000000001" }, result: {} },
  "sources.confirmSweep": { params: { accountId: "01JE0ACCT00000000000000001", stream: "channel:design", at: LATER }, result: {} },
  "sources.remove": { params: { accountId: "01JE0ACCT00000000000000001" }, result: {} },
  "sources.replaceCredential": {
    params: { accountId: "01JE0ACCT00000000000000001", secrets: { token: "made-up-token-of-a-sample" } },
    result: { offerId: "01JE0FFER00000000000000001" }
  },
  "facts.get": {
    params: { key: "ENG-101" },
    result: {
      subject: { id: "made-up-entity", type: "issue", label: "ENG-101", source: "linear" },
      facts: [{ predicate: "owner", single: true, current: [OWNS_NOW], replaced: OWNED_BEFORE, history: [OWNS_NOW, OWNED_BEFORE] }]
    }
  },
  "people.list": {
    params: {},
    result: { suggestions: [{ person: INEZ, into: INES }], merges: [{ decision: 3, at: LATER, identity: MOKAFOR, into: MAYA }] }
  },
  "people.merge": { params: { personId: INEZ.personId, intoPersonId: INES.personId }, result: {} },
  "people.undo": { params: { decision: 3 }, result: {} },
  "answer.ask": {
    params: { question: "When does the rollout start?", meetingId: "made-up-meeting", image: { mediaType: "image/png", base64: PNG } },
    result: { answerId: "01JE0ANSWER" }
  },
  "answer.cancel": { params: { answerId: "01JE0ANSWER" }, result: { cancelled: true } },
  "answer.feedback": { params: { answerId: "01JE0ANSWER", verdict: "right" }, result: {} },
  "answer.get": {
    params: { answerId: "01JE0ANSWER" },
    result: {
      answerId: "01JE0ANSWER",
      askedAt: TIME,
      question: "When does the rollout start?",
      state: "cited",
      reason: null,
      error: null,
      lines: [
        {
          n: 1,
          kind: "headline",
          text: "The rollout starts on Monday.",
          citations: [1],
          screenOnly: false,
          general: false,
          meeting: false,
          state: "not_confirmed",
          reason: "not_stated",
          confirmed: false
        },
        {
          n: 2,
          kind: "bullet",
          text: "The deploy follows on Tuesday.",
          citations: [1, 2],
          screenOnly: false,
          general: false,
          meeting: false,
          state: "not_confirmed",
          reason: "not_stated",
          confirmed: false
        }
      ],
      citations: [
        { n: 1, chunkId: "c0ffee", source: "slack" },
        { n: 2, chunkId: "decaf", source: "gdrive" }
      ],
      timings: TIMINGS,
      verdict: "right",
      trail: [
        { round: 1, tool: "search", say: "rollout start date", found: 2 },
        { round: 2, tool: "read", say: "#launch: The rollout starts on Monday.", found: 3 }
      ]
    }
  },
  "usage.summary": {
    params: { since: TIME },
    result: {
      usage: [
        { day: "2026-03-02", role: "answer.fast", calls: 3, inputTokens: 2_700, cachedTokens: 900, outputTokens: 120, costUsd: 0.0049 },
        { day: "2026-03-02", role: "embed", calls: 2, inputTokens: 410, cachedTokens: 0, outputTokens: 0, costUsd: null }
      ],
      speech: [
        { day: "2026-03-02", provider: "assemblyai", streams: 1, openMs: 60_000, audioMs: 45_000, costUsd: null },
        { day: "2026-03-02", provider: "deepgram", streams: 2, openMs: 3_600_000, audioMs: 3_540_000, costUsd: 0.2832 }
      ]
    }
  },
  "usage.budget": {
    params: {},
    result: { capUsd: 5, unpromptedUsd: 5.0123, unpricedCalls: 2, askedUsd: 0.4821, speechUsd: 0.2832, paused: "over_cap" }
  },
  "index.rebuild": {
    params: {},
    result: {
      accounts: [
        { accountId: "acct-work", units: 28, chunks: 33, failed: 0 },
        { accountId: "acct-side", units: 0, chunks: 0, failed: 2 }
      ]
    }
  },
  "facts.rebuild": {
    params: {},
    result: {
      items: 3,
      itemsReplaced: 0,
      itemsOwed: 0,
      keysChangedByItems: 0,
      keys: 7,
      keysRewritten: 0,
      versionsRetracted: 0,
      versionsInserted: 0,
      versionsRelinked: 0,
      failed: 0
    }
  },
  "session.start": {
    params: {
      title: "Cutover check-in",
      keep: false,
      source: "audio",
      continues: "made-up-meeting",
      event: { accountId: "made-up-account", eventId: "made-up-event-ledger" }
    },
    result: { meetingId: "made-up-meeting" }
  },
  "session.pause": { params: {}, result: {} },
  "session.resume": { params: {}, result: {} },
  "session.finish": { params: {}, result: { meetingId: "made-up-meeting", lines: 14 } },
  "session.discard": { params: {}, result: {} },
  "session.get": { params: {}, result: { state: "paused", meetingId: "made-up-meeting" } },
  "session.transcriptEvent": {
    params: { kind: "final", channel: "system", text: "So are we still good for the 21st?", startMs: 15_300, endMs: 18_900 },
    result: {}
  },
  "meetings.list": {
    params: { limit: 20, before: LATER },
    result: {
      meetings: [MEETING, { ...MEETING, meetingId: "made-up-live", title: null, endedAt: null, status: "live", keep: false, lines: 0 }]
    }
  },
  "meetings.get": {
    params: { meetingId: "made-up-meeting" },
    result: {
      meeting: MEETING,
      lines: [
        { seq: 1, channel: "system", startMs: 15_300, endMs: 18_900, text: "So are we still good for the 21st?", echo: false },
        { seq: 2, channel: "microphone", startMs: 15_800, endMs: 19_200, text: "we still good for the 21st", echo: true }
      ]
    }
  },
  "meetings.delete": { params: { meetingId: "made-up-meeting" }, result: {} },
  "suggestion.get": { params: {}, result: { chip: CHIP, paused: false } },
  "suggestion.open": { params: { answerId: "01JE0ANSWER" }, result: {} },
  "suggestion.dismiss": { params: { answerId: "01JE0ANSWER" }, result: {} },
  "calendar.events": {
    params: {},
    result: {
      cue: CALENDAR_MEETING,
      match: null,
      candidates: [{ ...CALENDAR_MEETING, eventId: "made-up-event-standup", title: "Billing standup" }]
    }
  },
  "calendar.match": { params: { event: { accountId: "made-up-account", eventId: "made-up-event-standup" } }, result: {} },
  "audit.sends": {
    params: { since: TIME },
    result: {
      models: [
        { provider: "openai", role: "answer.fast", calls: 12, failed: 1, lastAt: LATER },
        { provider: "openai", role: "embed", calls: 13, failed: 0, lastAt: LATER }
      ],
      speech: [{ provider: "deepgram", channel: "system", streams: 2, audioMs: 1_830_000, keyterms: 1, lastAt: LATER }]
    }
  },
  "audit.reads": {
    params: { since: TIME, limit: 20 },
    result: {
      reads: [
        {
          at: LATER,
          actor: "answer",
          purposeRef: "made-up-answer",
          question: "Who owns the billing migration now?",
          reads: 3,
          excerpts: [
            { source: "linear", title: "ENG-101 Migrate billing to the new ledger service" },
            { source: null, title: null }
          ]
        },
        { at: TIME, actor: "dev.checkLine", purposeRef: null, question: null, reads: 1, excerpts: [{ source: "slack", title: "launch" }] }
      ]
    }
  },
  "dev.seed": {
    params: { path: "/made-up/workspaces/small" },
    result: { accountId: "fixture-small", streams: 5, events: 54, chunks: 33, rejected: 0, heldBack: 2 }
  },
  "dev.embedQuestion": {
    params: { text: "How many quolls were counted?" },
    result: { model: "text-embedding-3-small", dimensions: 512, ms: 412.31 }
  },
  "dev.checkLine": {
    params: {
      question: "When does the rollout start?",
      line: { text: "The rollout starts on Monday.", cites: [1] },
      pack: [{ source: "slack", objectId: "m1" }]
    },
    result: { outcome: "settled", state: "confirmed", reason: "supported", chunks: ["c0ffee"] }
  },
  "dev.extractUnit": {
    params: { accountId: "fixture-small", source: "slack", objectId: "m-quoll-count" },
    result: READ_UNIT
  },
  "dev.judgeDecisions": {
    params: {
      question: "Which day are the quolls counted on?",
      older: { line: "We count the quolls on Mondays.", day: "2026-10-05" },
      newer: { line: "From now on the quolls are counted on Thursdays, not Mondays.", day: "2026-10-28" }
    },
    result: { outcome: "judged", verdict: "supersedes", quotesFound: true }
  },
  "dev.listUnits": {
    params: { accountId: "fixture-small" },
    result: {
      units: [
        { source: "gdrive", objectId: "document:quoll-plan" },
        { source: "slack", objectId: "m-quoll-count" }
      ]
    }
  },
  "dev.packEvidence": {
    params: {
      hits: [
        { chunkId: "c0ffee", legs: ["keyword", "vector"] },
        { chunkId: "decaf", legs: ["vector"] }
      ],
      legs: { exact: "off", keyword: "ok", vector: "ok" }
    },
    result: PACKED
  },
  "dev.rankEvidence": { params: { question: "Who counts the quolls?" }, result: RANKED },
  "dev.deepAnswer": { params: { question: "When does the rollout start?", tools: ["search", "read"] }, result: DEEP_ANSWER },
  "dev.answerCalls": { params: { answerId: "01JE0ANSWER" }, result: { calls: METERED } }
}

const BACKUPS = SAMPLES.health.result.backups
const HIT = SAMPLES["search.query"].result.hits[0]
const OPENED = SAMPLES["search.open"].result
const ACCOUNT = SAMPLES["sources.list"].result.accounts[0]
const FACTS = SAMPLES["facts.get"].result
const SAID = SAMPLES["session.transcriptEvent"].params
const LINE = SAMPLES["meetings.get"].result.lines[0]
const PEOPLE_METHODS = ["people.list", "people.merge", "people.undo"] as const
const SESSION_METHODS = ["session.start", "session.pause", "session.resume", "session.finish", "session.discard", "session.get"] as const
const MEETINGS_METHODS = ["meetings.list", "meetings.get", "meetings.delete"] as const
const SUGGESTION_METHODS = ["suggestion.get", "suggestion.open", "suggestion.dismiss"] as const
const ALL_LEGS_OK = { exact: "ok", keyword: "ok", vector: "ok" }
const STORED_ANSWER = SAMPLES["answer.get"].result
const USED = SAMPLES["usage.summary"].result.usage[0]
const STREAMED = SAMPLES["usage.summary"].result.speech[1]

const NOT_OBJECTS = [
  ["nothing", undefined],
  ["null", null],
  ["a list", []],
  ["a string", "{}"],
  ["a number", 7]
] as const

describe("the method table", () => {
  it("lists every method the core serves", () => {
    expect(METHOD_NAMES).toEqual([
      "hello",
      "health",
      "shutdown",
      "system.resumed",
      "doctor.run",
      "doctor.checkStore",
      "diagnostics.report",
      "events.subscribe",
      "events.unsubscribe",
      "secrets.set",
      "secrets.status",
      "settings.get",
      "settings.update",
      "settings.set",
      "models.list",
      "search.query",
      "search.open",
      "sources.list",
      "sources.connect",
      "sources.setSecret",
      "sources.check",
      "sources.configure",
      "sources.pause",
      "sources.resume",
      "sources.syncNow",
      "sources.sweepNow",
      "sources.confirmSweep",
      "sources.remove",
      "sources.replaceCredential",
      "facts.get",
      ...PEOPLE_METHODS,
      "answer.ask",
      "answer.cancel",
      "answer.feedback",
      "answer.get",
      "usage.summary",
      "usage.budget",
      "index.rebuild",
      "facts.rebuild",
      ...SESSION_METHODS,
      "session.transcriptEvent",
      ...MEETINGS_METHODS,
      ...SUGGESTION_METHODS,
      "calendar.events",
      "calendar.match",
      "audit.sends",
      "audit.reads",
      "dev.seed",
      "dev.embedQuestion",
      "dev.checkLine",
      "dev.extractUnit",
      "dev.judgeDecisions",
      "dev.listUnits",
      "dev.packEvidence",
      "dev.rankEvidence",
      "dev.deepAnswer",
      "dev.answerCalls"
    ])
  })

  it("lets a window ask for the health, have the core's checks run, ask which keys are set and the settings, change some settings, list a provider's models, search, open a hit, list the sources, have an account's credential checked, choose what it reads, pause it and read it again or now, let a sweep that was held back go on, join and part people, ask and follow an answer, see what the models used and where the cap stands, read where the session stands, keep the meetings, see, open and dismiss the chip, see the meetings on the calendar and choose which one the meeting in session is, and see what was sent from this Mac and what was read from the memory", () => {
    const forWindows = [
      "health",
      "doctor.run",
      "secrets.status",
      "settings.get",
      "settings.update",
      "models.list",
      "search.query",
      "search.open",
      "sources.list",
      "sources.check",
      "sources.configure",
      "sources.pause",
      "sources.resume",
      "sources.syncNow",
      "sources.confirmSweep",
      ...PEOPLE_METHODS,
      "answer.ask",
      "answer.cancel",
      "answer.feedback",
      "answer.get",
      "usage.summary",
      "usage.budget",
      "session.get",
      ...MEETINGS_METHODS,
      ...SUGGESTION_METHODS,
      "calendar.events",
      "calendar.match",
      "audit.sends",
      "audit.reads"
    ]

    expect(WINDOW_METHODS).toEqual(forWindows)
    expect(METHOD_NAMES.filter((name) => METHODS[name].window)).toEqual(forWindows)
  })

  // The client that runs a session feeds it, so in the app the shell does, and starts the capture with it: a session a
  // window started would have no capture. A window is left session.get, which says where the session stands.
  it.each(["session.start", "session.pause", "session.resume", "session.finish", "session.discard"] as const)(
    "keeps %s from windows, as a method that runs a session",
    (method) => {
      expect(METHODS[method].window).toBe(false)
    }
  )

  // A window captures audio and sends frames: words that claim to have been heard come from a replay or another client.
  it("keeps the method that takes a client's own transcript from windows", () => {
    expect(METHODS["session.transcriptEvent"].window).toBe(false)
  })

  // A key travels from the shell or the command line to the core: a window is only ever told whether one is set.
  it("keeps the method that hands the core a key from windows", () => {
    expect(METHODS["secrets.set"].window).toBe(false)
  })

  // A window has settings.update, which takes the settings a window may change and no other.
  it("keeps the method that changes any setting from windows", () => {
    expect(METHODS["settings.set"].window).toBe(false)
  })

  // The shell makes the account, seals its credential and hands that to the core: a window names neither a secret nor an account to make.
  it.each(["sources.connect", "sources.setSecret"] as const)(
    "keeps %s from windows, as one of the two methods that pair an account with its credential",
    (method) => {
      expect(METHODS[method].window).toBe(false)
    }
  )

  // The shell drops the account's credential from the vault as the account goes: a window asks the shell, never the core.
  it("keeps the method that removes an account from windows", () => {
    expect(METHODS["sources.remove"].window).toBe(false)
  })

  // A credential reaches the core from the shell, which seals it only once the core has taken it: a window asks the shell.
  it("keeps the method that offers a new credential from windows", () => {
    expect(METHODS["sources.replaceCredential"].window).toBe(false)
  })

  // The shell alone hears of a wake, and each call has every source read at once: a window has no say in when one is asked.
  it("keeps the method that says the Mac woke from windows", () => {
    expect(METHODS["system.resumed"].window).toBe(false)
  })

  // The command line asks for a sweep now, to see a deletion arrive; the app waits for each stream's daily one.
  it("keeps the method that sweeps an account now from windows", () => {
    expect(METHODS["sources.sweepNow"].window).toBe(false)
  })

  // SQLite reads each table whole for it and the core waits meanwhile: a window could hold the core longer than it waits for an answer.
  it("keeps the method that has SQLite check every table from windows", () => {
    expect(METHODS["doctor.checkStore"].window).toBe(false)
  })

  // SQLite counts the rows of every table for it and the core waits meanwhile: the shell asks for it as it writes an export.
  it("keeps the method that reports on the core for a diagnostics export from windows", () => {
    expect(METHODS["diagnostics.report"].window).toBe(false)
  })

  // No window shows the timeline, and a method no window needs is none it may call: the command line reads the facts.
  it("keeps the method that reads the fact timeline from windows", () => {
    expect(METHODS["facts.get"].window).toBe(false)
  })

  // No window shows the timeline, so none may rebuild it. The command line asks any core for a rebuild, one that serves no
  // development method too, as it asks for index.rebuild.
  it("keeps the method that rebuilds the fact timeline from windows, and has every core serve it", () => {
    expect(METHODS["facts.rebuild"]).toMatchObject({ window: false, dev: false })
  })

  it("marks the development methods, which no window may call", () => {
    expect(METHOD_NAMES.filter((name) => METHODS[name].dev)).toEqual([
      "dev.seed",
      "dev.embedQuestion",
      "dev.checkLine",
      "dev.extractUnit",
      "dev.judgeDecisions",
      "dev.listUnits",
      "dev.packEvidence",
      "dev.rankEvidence",
      "dev.deepAnswer",
      "dev.answerCalls"
    ])
    expect(METHOD_NAMES.filter((name) => METHODS[name].dev && METHODS[name].window)).toEqual([])
  })

  describe.each(METHOD_NAMES)("%s", (method) => {
    const { params, result } = SAMPLES[method]

    it("accepts valid params and a valid result", () => {
      expect(METHODS[method].params.parse(params)).toStrictEqual(params)
      expect(METHODS[method].result.parse(result)).toStrictEqual(result)
    })

    it("rejects params with an unknown key", () => {
      expect(METHODS[method].params.safeParse({ ...params, extra: true }).success).toBe(false)
    })

    it("rejects a result with an unknown key", () => {
      expect(METHODS[method].result.safeParse({ ...result, extra: true }).success).toBe(false)
    })

    it.each(NOT_OBJECTS)("rejects %s as params", (_label, value) => {
      expect(METHODS[method].params.safeParse(value).success).toBe(false)
    })

    it.each(NOT_OBJECTS)("rejects %s as a result", (_label, value) => {
      expect(METHODS[method].result.safeParse(value).success).toBe(false)
    })
  })

  it.each([
    ["an empty client name", { client: "", protocolVersion: 1 }],
    ["a client name that is not a string", { client: 7, protocolVersion: 1 }],
    ["no client name", { protocolVersion: 1 }],
    ["a fractional protocol version", { client: "cli", protocolVersion: 1.5 }],
    ["a protocol version written as a string", { client: "cli", protocolVersion: "1" }],
    ["no protocol version", { client: "cli" }]
  ])("hello rejects %s", (_label, params) => {
    expect(METHODS.hello.params.safeParse(params).success).toBe(false)
  })

  it.each([
    ["a fractional protocol version", { ...SAMPLES.hello.result, protocolVersion: 1.5 }],
    ["a core version that is not a string", { ...SAMPLES.hello.result, coreVersion: 1 }],
    ["capabilities that are not a list", { ...SAMPLES.hello.result, capabilities: "events" }],
    ["a capability that is not a string", { ...SAMPLES.hello.result, capabilities: ["events", 7] }],
    ["no process id", { ...SAMPLES.hello.result, pid: undefined }],
    ["a process id that no process has: none at all", { ...SAMPLES.hello.result, pid: 0 }],
    ["a negative process id", { ...SAMPLES.hello.result, pid: -4242 }],
    ["a fractional process id", { ...SAMPLES.hello.result, pid: 4242.5 }],
    ["a process id written as a string", { ...SAMPLES.hello.result, pid: "4242" }]
  ])("hello's result rejects %s", (_label, result) => {
    expect(METHODS.hello.result.safeParse(result).success).toBe(false)
  })

  it.each([
    ["a status other than ok or degraded", { ...SAMPLES.health.result, status: "starting" }],
    ["an uptime that is not a number", { ...SAMPLES.health.result, uptimeMs: "1234" }],
    ["a fractional schema version", { ...SAMPLES.health.result, schemaVersion: 3.5 }],
    ["a vector search flag that is not a boolean", { ...SAMPLES.health.result, vectorSearch: "yes" }],
    ["no event loop delay", { ...SAMPLES.health.result, eventLoopDelayMs: undefined }],
    ["an event loop delay without its 99th percentile", { ...SAMPLES.health.result, eventLoopDelayMs: { p50: 0.4 } }],
    ["an unknown key inside the event loop delay", { ...SAMPLES.health.result, eventLoopDelayMs: { p50: 0.4, p99: 7.9, p999: 30 } }],
    ["a delay that is not a finite number", { ...SAMPLES.health.result, eventLoopDelayMs: { p50: Number.NaN, p99: 7.9 } }],
    ["no job counts", { ...SAMPLES.health.result, jobs: undefined }],
    ["job counts without the failed ones", { ...SAMPLES.health.result, jobs: { pending: 12, running: 1 } }],
    ["an unknown key among the job counts", { ...SAMPLES.health.result, jobs: { pending: 12, running: 1, failed: 0, done: 40 } }],
    ["a negative job count", { ...SAMPLES.health.result, jobs: { pending: -1, running: 1, failed: 0 } }],
    ["a fractional job count", { ...SAMPLES.health.result, jobs: { pending: 12, running: 0.5, failed: 0 } }],
    ["no word on speech-to-text, which is null when no provider is set up", { ...SAMPLES.health.result, sttProvider: undefined }],
    ["a speech-to-text provider there is no client for", { ...SAMPLES.health.result, sttProvider: "whisper" }],
    ["a flag in place of the provider's name", { ...SAMPLES.health.result, sttProvider: true }],
    ["no word on the session", { ...SAMPLES.health.result, session: undefined }],
    ["a state the session never has", { ...SAMPLES.health.result, session: "recording" }],
    ["a flag in place of the session's state", { ...SAMPLES.health.result, session: true }],
    ["no word on which models are set up", { ...SAMPLES.health.result, models: undefined }],
    ["no word on whether an embedding model is set up", { ...SAMPLES.health.result, models: { answer: true } }],
    [
      "a model's name in place of whether one is set up",
      { ...SAMPLES.health.result, models: { answer: "made-up-model", embedding: false } }
    ],
    ["an unknown key among the models", { ...SAMPLES.health.result, models: { answer: true, embedding: false, speech: true } }],
    ["no count of vectors", { ...SAMPLES.health.result, vectors: undefined }],
    ["vectors without the count of chunks that wait", { ...SAMPLES.health.result, vectors: { embedded: 31 } }],
    ["a negative count of vectors", { ...SAMPLES.health.result, vectors: { embedded: -1, waiting: 2 } }],
    ["a fractional count of chunks that wait", { ...SAMPLES.health.result, vectors: { embedded: 31, waiting: 0.5 } }],
    ["no count of chunks read for search", { ...SAMPLES.health.result, notes: undefined }],
    ["readings without the count of notes that wait for a vector", { ...SAMPLES.health.result, notes: { read: 30, waiting: 3 } }],
    [
      "a negative count of chunks read",
      { ...SAMPLES.health.result, notes: { read: -1, waiting: 3, failing: 0, failure: null, unembedded: 4 } }
    ],
    [
      "a fractional count of chunks that wait to be read",
      { ...SAMPLES.health.result, notes: { read: 30, waiting: 0.5, failing: 0, failure: null, unembedded: 4 } }
    ],
    [
      "a reading's failure told in words",
      { ...SAMPLES.health.result, notes: { read: 30, waiting: 3, failing: 1, failure: "the request was rejected", unembedded: 4 } }
    ],
    [
      "a fractional count of chunks that wait after a failed try",
      { ...SAMPLES.health.result, notes: { read: 30, waiting: 3, failing: 1.5, failure: "timeout", unembedded: 4 } }
    ],
    [
      "an unknown key among the readings",
      { ...SAMPLES.health.result, notes: { read: 30, waiting: 3, failing: 0, failure: null, unembedded: 4, settled: 2 } }
    ],
    ["no word on the backups", { ...SAMPLES.health.result, backups: undefined }],
    ["a newest backup taken on a day with no time", { ...SAMPLES.health.result, backups: { ...BACKUPS, newestAt: "2026-03-02" } }],
    ["no word on whether a fresh backup is owed", { ...SAMPLES.health.result, backups: { ...BACKUPS, owed: undefined } }],
    ["a failure that is not a flag", { ...SAMPLES.health.result, backups: { ...BACKUPS, failed: "no" } }],
    ["a second folder that stands in no way there is", { ...SAMPLES.health.result, backups: { ...BACKUPS, secondFolder: "mounted" } }],
    [
      "the second folder's name in place of how it stands",
      { ...SAMPLES.health.result, backups: { ...BACKUPS, secondFolder: "/Volumes/Made-up Disk" } }
    ],
    ["an unknown key among the backups", { ...SAMPLES.health.result, backups: { ...BACKUPS, kept: 3 } }]
  ])("health's result rejects %s", (_label, result) => {
    expect(METHODS.health.result.safeParse(result).success).toBe(false)
  })

  it("health's result takes a core that has no speech-to-text provider set up and runs no session", () => {
    const quiet = { ...SAMPLES.health.result, sttProvider: null, session: "idle" }

    expect(METHODS.health.result.parse(quiet)).toStrictEqual(quiet)
  })

  it("health's result takes a core that has no backup yet and owes none, with no second folder named", () => {
    const none = { ...SAMPLES.health.result, backups: { newestAt: null, owed: false, failed: false, secondFolder: "none" } }

    expect(METHODS.health.result.parse(none)).toStrictEqual(none)
  })

  it.each(["none", "current", "behind", "unreachable"])("health's result takes a second folder that stands as %s", (secondFolder) => {
    const result = { ...SAMPLES.health.result, backups: { ...BACKUPS, secondFolder } }

    expect(METHODS.health.result.parse(result)).toStrictEqual(result)
  })

  describe("system.resumed", () => {
    // A wake is all the call says: when it came is the core's own clock to say, and nothing tells a core of a sleep.
    it.each([
      ["what kind of signal it is", { kind: "wake" }],
      ["when the Mac woke", { at: "2026-03-02T09:00:00.000Z" }],
      ["how long the Mac slept", { sleptMs: 28_800_000 }]
    ])("refuses any parameter: %s", (_label, value) => {
      expect(METHODS["system.resumed"].params.safeParse(value).success).toBe(false)
    })
  })

  describe("doctor.run", () => {
    const { result } = METHODS["doctor.run"]
    const [STORE] = SAMPLES["doctor.run"].result.checks
    /** An answer that holds the sample's check of the database alone, with members of it changed. */
    const withCheck = (changed: object): object => ({ checks: [{ ...STORE, ...changed }] })

    // The lists are what a core answers with, not what the schema takes: a window that knows fewer codes takes a newer core's checks.
    it("takes a check whose kind and code no list here holds, with a string, a number, a flag and nothing among its fields", () => {
      const newer = withCheck({
        id: "backups.daily",
        status: "unknown",
        code: "backup_unread",
        fields: { folder: "backups", kept: 0, encrypted: false, lastAt: null }
      })

      expect(result.parse(newer)).toStrictEqual(newer)
    })

    it("takes an id of 32 letters before its dot and 64 after it, a code of 64 characters and a string field of 200", () => {
      for (const changed of [
        { id: `${"a".repeat(32)}.x` },
        { id: `key.${"A".repeat(64)}` },
        { code: `s${"1".repeat(63)}` },
        { fields: { model: "m".repeat(200) } }
      ]) {
        expect(result.parse(withCheck(changed))).toStrictEqual(withCheck(changed))
      }
    })

    it.each([
      ["a status that is none of the four", withCheck({ status: "bad" })],
      ["a code that begins with a capital", withCheck({ code: "Store_ok" })],
      ["a code of 65 characters", withCheck({ code: `s${"1".repeat(64)}` })],
      ["a field whose name begins with a digit", withCheck({ fields: { "1x": 1 } })],
      ["a string field of 201 characters", withCheck({ fields: { model: "m".repeat(201) } })],
      ["a field that holds a list: a check's fields are each one value", withCheck({ fields: { tables: ["chunk", "event"] } })],
      ["an id with nothing after its dot", withCheck({ id: "store." })],
      ["an id of 33 letters before its dot", withCheck({ id: `${"a".repeat(33)}.x` })],
      ["an id of 65 characters after its dot", withCheck({ id: `key.${"A".repeat(65)}` })],
      ["a check with no fields, which is an empty set of them when there are none", withCheck({ fields: undefined })]
    ])("its result rejects %s", (_label, given) => {
      expect(result.safeParse(given).success).toBe(false)
    })

    // A window may call this one: were the check of every table a parameter of it, any window could hold the core with it.
    it("takes no parameter that asks for more, such as every table checked", () => {
      expect(METHODS["doctor.run"].params.safeParse({ deep: true }).success).toBe(false)
    })
  })

  describe("doctor.checkStore", () => {
    it("takes no parameter that asks for more or less: every table is checked, or none is", () => {
      expect(METHODS["doctor.checkStore"].params.safeParse({ deep: true }).success).toBe(false)
    })
  })

  describe("diagnostics.report", () => {
    const { params, result } = METHODS["diagnostics.report"]
    const REPORT = SAMPLES["diagnostics.report"].result
    const [PENDING] = REPORT.jobs
    const [ACCOUNT_FACTS] = REPORT.accounts
    const [CALLS] = REPORT.modelCalls
    const [STREAMS] = REPORT.speech
    /** The sample report with one of its members replaced. */
    const withMember = (changed: object): object => ({ ...REPORT, ...changed })
    const withStore = (changed: object): object => withMember({ store: { ...REPORT.store, ...changed } })
    const withSettings = (changed: object): object => withMember({ settings: { ...REPORT.settings, ...changed } })

    it.each([
      ["a time to report from", { since: TIME }],
      ["a number of days", { days: 30 }]
    ])("takes no parameter: it reports the last seven days, and refuses %s", (_label, value) => {
      expect(params.safeParse(value).success).toBe(false)
    })

    it("takes a report of a core that runs nothing: no job, account, call or stream, and no model that embeds", () => {
      const quiet = withMember({ jobs: [], accounts: [], modelCalls: [], speech: [], vectors: null, hosts: [], otherHosts: 0 })

      expect(result.parse(quiet)).toStrictEqual(quiet)
    })

    it("takes the rows of a table named with 64 characters", () => {
      const named = withStore({ rows: { [`t${"1".repeat(63)}`]: 2 } })

      expect(result.parse(named)).toStrictEqual(named)
    })

    // Each of these is a report the schema would take but for the one thing its name says.
    it.each([
      ["rows counted under a table's name of 65 characters", withStore({ rows: { [`t${"1".repeat(64)}`]: 2 } })],
      ["rows counted under a table's name with a space in it", withStore({ rows: { "chunk copy": 2 } })],
      ["a fraction of a row", withStore({ rows: { chunk: 1.5 } })],
      ["a log file of a negative size", withStore({ logBytes: -1 })],
      ["a fractional schema version", withStore({ schemaVersion: 9.5 })],
      ["jobs that are done, which are not reported", withMember({ jobs: [{ ...PENDING, status: "done" }] })],
      ["a job's kind of no plain form", withMember({ jobs: [{ ...PENDING, kind: "embed now" }] })],
      ["a pending job due on a date with no time", withMember({ jobs: [{ ...PENDING, oldestRunAt: "2026-03-02" }] })],
      ["a failed job's code of no plain form", withMember({ jobs: [{ ...PENDING, status: "failed", errors: { "no such table: x": 1 } }] })],
      [
        "an account with its label: one is named by its source and its place",
        withMember({ accounts: [{ ...ACCOUNT_FACTS, label: "Work" }] })
      ],
      ["an account in a state no account has", withMember({ accounts: [{ ...ACCOUNT_FACTS, status: "removed" }] })],
      ["an account whose check found a problem of another kind", withMember({ accounts: [{ ...ACCOUNT_FACTS, checkProblem: "missing" }] })],
      ["an account's last error of no plain form", withMember({ accounts: [{ ...ACCOUNT_FACTS, lastError: "HTTP 500: busy" }] })],
      ["a model call's day with its time", withMember({ modelCalls: [{ ...CALLS, day: TIME }] })],
      ["a model call that ended in another way", withMember({ modelCalls: [{ ...CALLS, outcome: "refused" }] })],
      ["a model call's code of no plain form", withMember({ modelCalls: [{ ...CALLS, errorCode: "HTTP 429" }] })],
      [
        "a time to the first token of a fraction of a millisecond",
        withMember({ modelCalls: [{ ...CALLS, firstTokenMs: { p50: 610.5, p95: 1_420 } }] })
      ],
      ["a spread of times without its 95th percentile", withMember({ modelCalls: [{ ...CALLS, totalMs: { p50: 1_900 } }] })],
      ["calls without the spread of their total times, which every call has", withMember({ modelCalls: [{ ...CALLS, totalMs: null }] })],
      ["streams of a channel no meeting has", withMember({ speech: [{ ...STREAMS, channel: "both" }] })],
      ["a negative count of streams given key terms", withMember({ speech: [{ ...STREAMS, keyterms: -1 }] })],
      ["the notes in place of their length", withSettings({ notesLength: undefined, notes: "I lead the billing team." })],
      ["the user's own terms in place of their count", withSettings({ ownTerms: ["Tallybrook"] })],
      ["the terms never to send in place of their count", withSettings({ blockedTerms: ["Project Quoll"] })],
      [
        "the addresses set in place of the providers' own, in place of the providers' names",
        withSettings({ endpoints: { models: { anthropic: "http://localhost:8787" }, stt: [], sources: [] } })
      ],
      ["vectors of no dimensions", withMember({ vectors: { ...REPORT.vectors, dimensions: 0 } })],
      ["a negative count of the hosts it does not name", withMember({ otherHosts: -1 })],
      ["no list of the hosts it names", withMember({ hosts: undefined })],
      ["no list of the hosts Kuroko's own tables name", withMember({ knownHosts: undefined })]
    ])("its result rejects %s", (_label, value) => {
      expect(result.safeParse(value).success).toBe(false)
    })
  })

  describe.each(["events.subscribe", "events.unsubscribe"] as const)("%s", (method) => {
    it("accepts an empty list of topics", () => {
      expect(METHODS[method].params.parse({ topics: [] })).toStrictEqual({ topics: [] })
    })

    it.each([
      ["a topic that is not an event", { topics: ["core.status", "core.unheard"] }],
      ["topics that are not a list", { topics: "core.status" }],
      ["no topics", {}]
    ])("rejects %s", (_label, value) => {
      expect(METHODS[method].params.safeParse(value).success).toBe(false)
      expect(METHODS[method].result.safeParse(value).success).toBe(false)
    })
  })

  describe("secrets.set", () => {
    const { params, result } = METHODS["secrets.set"]
    const name = "openai.apiKey"
    const lineSeparator = String.fromCharCode(0x2028)
    const paragraphSeparator = String.fromCharCode(0x2029)

    it.each(SECRET_NAMES)("takes a key for %s, and null to have it forgotten", (named) => {
      expect(params.parse({ name: named, value: "made-up-key" })).toStrictEqual({ name: named, value: "made-up-key" })
      expect(params.parse({ name: named, value: null })).toStrictEqual({ name: named, value: null })
    })

    it("takes a key of 1 to 1,024 characters that a request's header can hold, spaces and tabs among them too", () => {
      expect(params.parse({ name, value: "k" })).toStrictEqual({ name, value: "k" })
      expect(params.parse({ name, value: "k".repeat(1_024) })).toStrictEqual({ name, value: "k".repeat(1_024) })
      expect(params.parse({ name, value: "made up\tkey: +/=._~-" })).toStrictEqual({ name, value: "made up\tkey: +/=._~-" })
      expect(params.parse({ name, value: " made-up-key " })).toStrictEqual({ name, value: " made-up-key " })
    })

    it.each([
      ["no name", { value: "made-up-key" }],
      ["a name no key has", { name: "voyage.apiKey", value: "made-up-key" }],
      ["a name in other letter case", { name: "OpenAI.apiKey", value: "made-up-key" }],
      ["the name of the variable a key is read from", { name: "OPENAI_API_KEY", value: "made-up-key" }],
      ["no value", { name }],
      ["an empty key", { name, value: "" }],
      ["a key that is spaces alone", { name, value: "          " }],
      ["a key that is a tab and spaces alone", { name, value: " \t " }],
      ["a key that is a no-break space alone", { name, value: String.fromCharCode(0xa0) }],
      ["a key of 1,024 spaces", { name, value: " ".repeat(1_024) }],
      ["a key of 1,025 characters", { name, value: "k".repeat(1_025) }],
      ["a key with a line feed in it", { name, value: "made-up\nkey" }],
      ["a key that ends in a line feed", { name, value: "made-up-key\n" }],
      ["a key with a carriage return in it", { name, value: "made-up\rkey" }],
      ["a key with a line separator in it", { name, value: `made-up${lineSeparator}key` }],
      ["a key with a paragraph separator in it", { name, value: `made-up${paragraphSeparator}key` }],
      ["a key with an ellipsis in it, which no request header carries", { name, value: `made-up${String.fromCharCode(0x2026)}key` }],
      ["a key that ends in a zero-width space", { name, value: `made-up-key${String.fromCharCode(0x200b)}` }],
      ["a key with an escape character in it", { name, value: `made-up${String.fromCharCode(0x1b)}key` }],
      ["a key with a zero-width space in it", { name, value: `made-up${String.fromCharCode(0x200b)}key` }],
      ["a key with the ellipsis of a masked key in it", { name, value: `made-up-${String.fromCharCode(0x2026)}x9Qf` }],
      ["a key with a no-break space in it", { name, value: `made-up${String.fromCharCode(0xa0)}key` }],
      ["a key with a letter that is not of ASCII", { name, value: `made-up-cl${String.fromCharCode(0xe9)}` }],
      ["a key with a NUL in it", { name, value: `made-up${String.fromCharCode(0)}key` }],
      ["a key with a delete character in it", { name, value: `made-up${String.fromCharCode(0x7f)}key` }],
      ["a key that is a number", { name, value: 7 }],
      ["a list of keys", { name, value: ["made-up-key"] }],
      ["a flag in place of the key", { name, value: false }]
    ])("rejects %s", (_label, value) => {
      expect(params.safeParse(value).success).toBe(false)
    })

    it("answers with nothing: a result has no room for a key", () => {
      expect(result.safeParse({ name, value: "made-up-key" }).success).toBe(false)
      expect(result.safeParse({ value: "made-up-key" }).success).toBe(false)
    })
  })

  describe("secrets.status", () => {
    const { result } = METHODS["secrets.status"]
    const STATUS = { name: "openai.apiKey", set: true }

    it.each([
      ["a key beside the word on whether it is set", { secrets: [{ ...STATUS, value: "made-up-key" }] }],
      ["a key in place of the word on whether it is set", { secrets: [{ name: STATUS.name, set: "made-up-key" }] }],
      ["a name no key has", { secrets: [{ name: "voyage.apiKey", set: true }] }],
      ["an entry that does not say whether the key is set", { secrets: [{ name: STATUS.name }] }],
      ["the names alone", { secrets: ["openai.apiKey"] }],
      ["an object by name in place of the list", { secrets: { "openai.apiKey": true } }]
    ])("its result rejects %s", (_label, value) => {
      expect(result.safeParse(value).success).toBe(false)
    })
  })

  describe.each(["settings.get", "settings.update", "settings.set"] as const)("%s", (method) => {
    const { result } = METHODS[method]
    const settings = SAMPLES["settings.get"].result.settings

    it("answers with every setting, those of a core that was told nothing too", () => {
      expect(result.parse({ settings: SETTINGS_AS_NEW })).toStrictEqual({ settings: SETTINGS_AS_NEW })
    })

    it.each([
      ["a result that leaves every setting out", { settings: {} }],
      ["a result that leaves one setting out", { settings: Object.fromEntries(Object.entries(SETTINGS_AS_NEW).slice(1)) }],
      ["a setting no table has", { settings: { ...settings, "answer.mood": "cheerful" } }],
      ["a value that does not fit its setting", { settings: { ...settings, "answer.notes": 7 } }],
      ["the settings without the member that holds them", settings]
    ])("its result rejects %s", (_label, value) => {
      expect(result.safeParse(value).success).toBe(false)
    })
  })

  describe.each(["settings.update", "settings.set"] as const)("%s", (method) => {
    const { params } = METHODS[method]

    it("takes no change at all, and a change left undefined as none", () => {
      expect(params.parse({ changes: {} })).toStrictEqual({ changes: {} })
      expect(params.safeParse({ changes: { "answer.notes": undefined } }).success).toBe(true)
    })

    it.each([
      ["no changes", {}],
      ["a setting no table has", { changes: { "answer.mood": "cheerful" } }],
      ["a setting no table has beside one it has", { changes: { "answer.notes": "made-up notes", "answer.mood": "cheerful" } }],
      ["notes of 4,001 characters", { changes: { "answer.notes": "n".repeat(4_001) } }],
      ["notes that are not a string", { changes: { "answer.notes": ["made-up notes"] } }],
      ["null in place of a value", { changes: { "answer.notes": null } }],
      ["a speech-to-text provider there is no client for", { changes: { "stt.provider": "whisper" } }],
      ["a list of changes", { changes: [{ "answer.notes": "made-up notes" }] }],
      ["the value outside the changes", { "answer.notes": "made-up notes" }]
    ])("rejects %s", (_label, value) => {
      expect(params.safeParse(value).success).toBe(false)
    })
  })

  // Where audio is sent is not a window's to decide: settings.update has no such key, and settings.set checks the address.
  it("settings.update takes no address for speech-to-text, and settings.set only one that is encrypted or on this Mac", () => {
    const local = { changes: { "stt.endpoints": { assemblyai: "ws://127.0.0.1:8765/v3/ws" } } }

    expect(METHODS["settings.set"].params.parse(local)).toStrictEqual(local)
    expect(METHODS["settings.update"].params.safeParse(local).success).toBe(false)
    expect(
      METHODS["settings.set"].params.safeParse({ changes: { "stt.endpoints": { assemblyai: "ws://stt.example.test" } } }).success
    ).toBe(false)
  })

  describe("the settings each of the two changing methods takes", () => {
    const taken = (method: "settings.update" | "settings.set"): string[] => Object.keys(METHODS[method].params.shape.changes.shape)
    const takes = (method: "settings.update" | "settings.set", key: SettingKey): boolean =>
      METHODS[method].params.safeParse({ changes: { [key]: SETTINGS[key].default } }).success

    it("are every setting for settings.set, and for settings.update the ones a window may change", () => {
      expect(taken("settings.set")).toEqual([...SETTING_KEYS])
      expect(taken("settings.update")).toEqual([...WINDOW_SETTING_KEYS])
    })

    it.each(SETTING_KEYS)("%s is taken by settings.set, and by settings.update only if a window may change it", (key) => {
      expect(takes("settings.set", key)).toBe(true)
      expect(takes("settings.update", key)).toBe(SETTINGS[key].window)
    })
  })

  describe("models.list", () => {
    const { params, result } = METHODS["models.list"]
    const [LISTED] = SAMPLES["models.list"].result.models
    /** An answer that lists the sample's first model alone, with members of it changed. */
    const withModel = (changed: object): object => ({ models: [{ ...LISTED, ...changed }] })
    /** An answer that lists so many models, each under an id of its own. */
    const listing = (count: number): object => ({
      models: Array.from({ length: count }, (_, n) => ({ ...LISTED, id: `made-up-quoll-${n}` }))
    })

    it.each(["openai", "anthropic"])("takes the provider %s, as a setting names it", (provider) => {
      expect(params.parse({ provider })).toStrictEqual({ provider })
    })

    it.each([
      ["no provider", {}],
      ["a provider no setting can name", { provider: "mistral" }],
      ["a number in place of the provider", { provider: 7 }],
      ["a key beside the provider: the core lists with the key it holds", { provider: "openai", apiKey: "made-up-key" }]
    ])("rejects %s", (_label, given) => {
      expect(params.safeParse(given).success).toBe(false)
    })

    it("answers with no model at all, and with 1,000", () => {
      expect(result.parse({ models: [] })).toStrictEqual({ models: [] })
      expect(result.parse(listing(1_000))).toStrictEqual(listing(1_000))
    })

    it("takes an id of 100 characters, and a name of 1 or 100", () => {
      for (const changed of [{ id: `m${"1".repeat(99)}` }, { name: "M" }, { name: "n".repeat(100) }]) {
        expect(result.parse(withModel(changed))).toStrictEqual(withModel(changed))
      }
    })

    it.each([
      ["1,001 models", listing(1_001)],
      ["an id of 101 characters", withModel({ id: `m${"1".repeat(100)}` })],
      ["an id with a space in it, which no setting can hold", withModel({ id: "made-up quoll-1" })],
      ["a name of 101 characters", withModel({ name: "n".repeat(101) })],
      ["an empty name: a model the provider names nothing is named by its id", withModel({ name: "" })],
      ["a kind that is none of the three, answers, vectors and other", withModel({ kind: "vision" })],
      ["a model that does not say whether Kuroko can price it", withModel({ priced: undefined })],
      ["a model with a member no listing has", withModel({ efforts: ["low", "high"] })]
    ])("its result rejects %s", (_label, given) => {
      expect(result.safeParse(given).success).toBe(false)
    })
  })

  describe("search.query", () => {
    const { params, result } = METHODS["search.query"]

    it("takes a query alone, and then asks for ten hits from every source and any time", () => {
      expect(params.parse({ query: "rollout" })).toStrictEqual({ query: "rollout", limit: 10 })
    })

    it("takes a query of 1 to 500 characters and a limit of 1 to 50", () => {
      expect(params.parse({ query: "r", limit: 1 })).toStrictEqual({ query: "r", limit: 1 })
      expect(params.parse({ query: "r".repeat(500), limit: 50 })).toStrictEqual({ query: "r".repeat(500), limit: 50 })
    })

    it("takes an empty list of sources, which is no source at all", () => {
      expect(params.parse({ query: "rollout", sources: [] })).toStrictEqual({ query: "rollout", limit: 10, sources: [] })
    })

    it("takes the legs to search by, any of the three and each alone", () => {
      const every = { query: "rollout", limit: 10, legs: ["exact", "keyword", "vector"] }

      expect(params.parse(every)).toStrictEqual(every)
      for (const leg of ["exact", "keyword", "vector"]) expect(params.safeParse({ query: "rollout", legs: [leg] }).success).toBe(true)
    })

    it.each([
      ["no query", {}],
      ["an empty query", { query: "" }],
      ["a query of 501 characters", { query: "r".repeat(501) }],
      ["a query that is not a string", { query: ["rollout"] }],
      ["a limit of 0", { query: "rollout", limit: 0 }],
      ["a limit of 51", { query: "rollout", limit: 51 }],
      ["a fractional limit", { query: "rollout", limit: 2.5 }],
      ["a limit written as a string", { query: "rollout", limit: "5" }],
      ["sources that are not a list", { query: "rollout", sources: "slack" }],
      ["a source with no name", { query: "rollout", sources: ["slack", ""] }],
      ["a time without its milliseconds", { query: "rollout", since: "2026-03-02T09:00:00Z" }],
      ["a time in another zone", { query: "rollout", until: "2026-03-02T09:00:00.000+01:00" }],
      ["a date alone", { query: "rollout", since: "2026-03-02" }],
      ["a time that is a number", { query: "rollout", until: 1_772_442_000_000 }],
      ["no leg at all to search by", { query: "rollout", legs: [] }],
      ["a leg no search has", { query: "rollout", legs: ["keyword", "graph"] }],
      ["one leg in place of the list", { query: "rollout", legs: "vector" }]
    ])("rejects %s", (_label, value) => {
      expect(params.safeParse(value).success).toBe(false)
    })

    it("accepts a result with no hits, and one whose legs ended in any of the five ways", () => {
      const legs = { exact: "off", keyword: "ok", vector: "failed" }

      expect(result.parse({ hits: [], legs: ALL_LEGS_OK })).toStrictEqual({ hits: [], legs: ALL_LEGS_OK })
      expect(result.parse({ hits: [], legs })).toStrictEqual({ hits: [], legs })
      expect(result.safeParse({ hits: [], legs: { ...legs, vector: "timed_out" } }).success).toBe(true)
      expect(result.safeParse({ hits: [], legs: { ...legs, vector: "partial" } }).success).toBe(true)
    })

    it("accepts a hit found by any of the legs", () => {
      const hits = [{ ...HIT, legs: ["exact", "keyword", "vector"] }]

      expect(result.parse({ hits, legs: ALL_LEGS_OK })).toStrictEqual({ hits, legs: ALL_LEGS_OK })
    })

    it.each([
      ["a result that does not say how the legs ended", { hits: [] }],
      ["a result that says only whether vector search ran, as the protocol once did", { hits: [], vectorSearch: "off" }],
      ["a result that leaves a leg out", { hits: [], legs: { exact: "ok", keyword: "ok" } }],
      ["a leg that ended in a way no leg can", { hits: [], legs: { ...ALL_LEGS_OK, vector: "skipped" } }],
      ["a leg no search has", { hits: [], legs: { ...ALL_LEGS_OK, graph: "ok" } }],
      ["a hit with an unknown key", { hits: [{ ...HIT, text: "The rollout starts on Monday." }], legs: ALL_LEGS_OK }],
      ["a hit without its snippet", { hits: [{ ...HIT, snippet: undefined }], legs: ALL_LEGS_OK }],
      ["a hit without its link, which is null when there is none", { hits: [{ ...HIT, url: undefined }], legs: ALL_LEGS_OK }],
      ["a hit whose visibility is none of the three", { hits: [{ ...HIT, visibility: "secret" }], legs: ALL_LEGS_OK }],
      ["a hit whose time is not in the fixed form", { hits: [{ ...HIT, ts: "2026-03-02 09:00" }], legs: ALL_LEGS_OK }],
      ["a hit whose score is not a number", { hits: [{ ...HIT, score: "3.25" }], legs: ALL_LEGS_OK }],
      ["a hit found by a leg no search has", { hits: [{ ...HIT, legs: ["keyword", "graph"] }], legs: ALL_LEGS_OK }]
    ])("rejects %s", (_label, value) => {
      expect(result.safeParse(value).success).toBe(false)
    })
  })

  describe("search.open", () => {
    const { params, result } = METHODS["search.open"]

    it.each([
      ["no chunk id", {}],
      ["an empty chunk id", { chunkId: "" }],
      ["a chunk id that is not a string", { chunkId: 7 }]
    ])("rejects %s", (_label, value) => {
      expect(params.safeParse(value).success).toBe(false)
    })

    it("accepts a chunk with a link and one with no spans", () => {
      const linked = { ...OPENED, url: "https://chat.example.test/launch/m1", spans: [] }

      expect(result.parse(linked)).toStrictEqual(linked)
    })

    it.each([
      ["a chunk without its text", { ...OPENED, text: undefined }],
      ["a chunk whose visibility is none of the three", { ...OPENED, visibility: "secret" }],
      ["a span with an unknown key", { ...OPENED, spans: [{ objectId: "m1", start: 0, end: 61, current: true, eventSeq: 4 }] }],
      ["a span that does not say whether it is current", { ...OPENED, spans: [{ objectId: "m1", start: 0, end: 61 }] }],
      ["a span that starts before the text does", { ...OPENED, spans: [{ objectId: "m1", start: -1, end: 61, current: true }] }],
      ["a span that ends between two characters", { ...OPENED, spans: [{ objectId: "m1", start: 0, end: 60.5, current: true }] }]
    ])("its result rejects %s", (_label, value) => {
      expect(result.safeParse(value).success).toBe(false)
    })
  })

  describe("sources.list", () => {
    const { result } = METHODS["sources.list"]
    const STREAM = { stream: "main", lastOkAt: null, lastError: null, ...NOT_RUN }
    const ANSWER = { problem: null, missing: [], containers: [{ id: "C-launch", name: "launch", visibility: "public" }], expiresAt: null }
    const CHECK = { at: TIME, error: null, answer: ANSWER }
    const OFFER = { offerId: "01JE0FFER00000000000000001", state: "checking", problem: null }
    const account = (changed: object) => ({ accounts: [{ ...ACCOUNT, ...changed }] })

    it("accepts no accounts, and an account that is paused or in error with no stream read yet", () => {
      const idle = [
        { ...ACCOUNT, status: "paused", streams: [] },
        { ...ACCOUNT, status: "error", streams: [] }
      ]

      expect(result.parse({ accounts: [] })).toStrictEqual({ accounts: [] })
      expect(result.parse({ accounts: idle })).toStrictEqual({ accounts: idle })
    })

    it("accepts an account the core does not run, and one whose check could not be made before any was answered", () => {
      const nothingChosen = { configured: false, containers: [], since: null, identity: null }
      const anothers = { ...ACCOUNT, ...nothingChosen, accountId: "meetings", managed: false, check: null, secrets: [] }
      const unasked = { ...ACCOUNT, ...nothingChosen, checking: true, check: { at: TIME, error: "unavailable", answer: null }, streams: [] }

      expect(result.parse({ accounts: [anothers, unasked] })).toStrictEqual({ accounts: [anothers, unasked] })
    })

    it("accepts an answer with each problem, and a candidate in each state under its offer's id", () => {
      const refused = { ...ANSWER, problem: "auth_failed", containers: [] }
      const lacking = { ...ANSWER, problem: "forbidden", missing: ["issues:read", "comments:read"], expiresAt: LATER }
      const accounts = [
        { ...ACCOUNT, check: { ...CHECK, answer: refused }, candidate: OFFER },
        // The answer of an earlier check stays beside the reason a later one could not be made.
        { ...ACCOUNT, check: { ...CHECK, error: "rate_limited", answer: lacking }, candidate: { ...OFFER, state: "accepted" } },
        { ...ACCOUNT, candidate: { offerId: "01JE0FFER00000000000000002", state: "refused", problem: "other_identity" } }
      ]

      expect(result.parse({ accounts })).toStrictEqual({ accounts })
    })

    it("accepts a container of each visibility, and a secret that is not held", () => {
      const containers = ["public", "private", "dm"].map((visibility) => ({ id: `C-${visibility}`, name: visibility, visibility }))
      const offered = { ...ACCOUNT, check: { ...CHECK, answer: { ...ANSWER, containers } }, secrets: [{ slot: "token", held: false }] }

      expect(result.parse({ accounts: [offered] })).toStrictEqual({ accounts: [offered] })
    })

    it("accepts a stream that says how far behind it is, when it is read next, until when it is limited and what is set aside", () => {
      const read = { ...STREAM, lastOkAt: TIME, lagMs: 0, nextRunAt: LATER, limitedUntil: LATER, setAside: 3 }
      const behind = { ...STREAM, stream: "side", lagMs: 86_400_000, setAside: 0 }

      expect(result.parse(account({ streams: [read, behind] }))).toStrictEqual(account({ streams: [read, behind] }))
    })

    it("a stream's held sweep takes a time and two counts, and a given-up one a time and a code, and nothing else", () => {
      const held = { at: TIME, missing: 21, of: 25 }
      const failed = { at: LATER, error: "stream_gone" }
      // A stream whose sweep is held can show the last one given up beside it: the day's sweep of a stream whose read is refused.
      const taken = [
        { ...STREAM, sweepHeld: held },
        { ...STREAM, stream: "side", sweepFailed: failed },
        { ...STREAM, stream: "both", sweepHeld: held, sweepFailed: failed }
      ]
      const refused: [string, object][] = [
        ["a held sweep with a member more", { ...STREAM, sweepHeld: { ...held, judged: 25 } }],
        ["a held sweep that missed fewer than no items", { ...STREAM, sweepHeld: { ...held, missing: -1 } }],
        ["a held sweep that judged fewer than no items", { ...STREAM, sweepHeld: { ...held, of: -1 } }],
        ["a held sweep whose time is none", { ...STREAM, sweepHeld: { ...held, at: "yesterday" } }],
        ["a held sweep without its time", { ...STREAM, sweepHeld: { missing: 21, of: 25 } }],
        ["a given-up sweep with a message beside its code", { ...STREAM, sweepFailed: { ...failed, message: "The source went away." } }],
        ["a given-up sweep whose time is none", { ...STREAM, sweepFailed: { ...failed, at: "yesterday" } }],
        ["a given-up sweep without its code", { ...STREAM, sweepFailed: { at: LATER } }],
        ["a stream that does not say whether a sweep is held", { ...STREAM, sweepHeld: undefined }],
        ["a stream that does not say whether a sweep was given up", { ...STREAM, sweepFailed: undefined }]
      ]

      expect(result.parse(account({ streams: taken }))).toStrictEqual(account({ streams: taken }))
      expect(refused.map(([label, stream]) => [label, result.safeParse(account({ streams: [stream] })).success])).toEqual(
        refused.map(([label]) => [label, false])
      )
    })

    it.each([
      ["a list in place of the object that holds the accounts", [ACCOUNT]],
      ["an account that is being removed", account({ status: "disconnected" })],
      ["an account with an unknown key", account({ config: { path: "/made-up" } })],
      ["an account without its count of failures", account({ failures: undefined })],
      ["an account with a negative count", account({ events: -1 })],
      ["an account that does not say whether the core runs it", account({ managed: undefined })],
      ["an account that does not say whether what it reads was chosen", account({ configured: undefined })],
      ["a container chosen by something other than its id", account({ containers: [{ id: "C-launch" }] })],
      ["a time nothing older than which is read that is a date alone", account({ since: "2026-01-01" })],
      ["no word on how far back the account reads, which is null when it reads everything", account({ since: undefined })],
      ["an identity without the name to show", account({ identity: { ref: "slack:user:U-maya" } })],
      ["an identity that is its name alone", account({ identity: "Maya Okafor" })],
      ["a word in place of whether a check is under way", account({ checking: "soon" })],
      ["no word on the last check, which is null until one has ended", account({ check: undefined })],
      ["a check that does not say when it ended", account({ check: { ...CHECK, at: undefined } })],
      ["a check whose time is not in the fixed form", account({ check: { ...CHECK, at: "2026-03-02 09:00" } })],
      ["a check with a message beside its code", account({ check: { ...CHECK, message: "The source went away." } })],
      [
        "a check whose answer has a problem no source answers with",
        account({ check: { ...CHECK, answer: { ...ANSWER, problem: "unavailable" } } })
      ],
      [
        "an offered container whose visibility is none of the three",
        account({ check: { ...CHECK, answer: { ...ANSWER, containers: [{ id: "C-launch", name: "launch", visibility: "internal" }] } } })
      ],
      [
        "an offered container with an unknown key",
        account({
          check: { ...CHECK, answer: { ...ANSWER, containers: [{ id: "C-launch", name: "launch", visibility: "dm", kind: "channel" }] } }
        })
      ],
      [
        "an answer that names who the credential acts as: that is the account's",
        account({ check: { ...CHECK, answer: { ...ANSWER, identity: null } } })
      ],
      ["an answer whose expiry is not a time", account({ check: { ...CHECK, answer: { ...ANSWER, expiresAt: "2027-01-01" } } })],
      ["a secret held as a word and not as a flag", account({ secrets: [{ slot: "token", held: "yes" }] })],
      ["a secret beside the word on whether it is held", account({ secrets: [{ slot: "token", held: true, value: "made-up-token" }] })],
      ["the slots that are held, by name alone", account({ secrets: ["token"] })],
      ["no word on a candidate, which is null when none was offered", account({ candidate: undefined })],
      ["a candidate in a state no offer has", account({ candidate: { ...OFFER, state: "pending" } })],
      ["a candidate without the id of its offer", account({ candidate: { state: "checking", problem: null } })],
      [
        "a candidate that does not say why it was refused, which is null for one that was not",
        account({ candidate: { ...OFFER, problem: undefined } })
      ],
      ["a candidate that carries what was offered", account({ candidate: { ...OFFER, secrets: { token: "made-up-token" } } })],
      ["a stream with an unknown key", account({ streams: [{ ...STREAM, cursor: 7 }] })],
      ["a stream whose last good run is not a time", account({ streams: [{ ...STREAM, lastOkAt: "now" }] })],
      [
        "a stream that does not say how far behind it is, which is null while no job reads it",
        account({ streams: [{ ...STREAM, lagMs: undefined }] })
      ],
      ["a stream that is less than nothing behind", account({ streams: [{ ...STREAM, lagMs: -1 }] })],
      ["a stream that is a part of a millisecond behind", account({ streams: [{ ...STREAM, lagMs: 0.5 }] })],
      ["a stream whose next run is not a time", account({ streams: [{ ...STREAM, nextRunAt: "soon" }] })],
      ["a stream that is limited until a time in another form", account({ streams: [{ ...STREAM, limitedUntil: 1_772_442_000_000 }] })],
      ["a stream with fewer than no items set aside", account({ streams: [{ ...STREAM, setAside: -1 }] })]
    ])("its result rejects %s", (_label, value) => {
      expect(result.safeParse(value).success).toBe(false)
    })
  })

  describe("sources.connect", () => {
    const { params, result } = METHODS["sources.connect"]

    it.each(SOURCE_NAMES)("takes the source %s alone, and then neither a name for the account nor an option", (source) => {
      expect(params.parse({ source })).toStrictEqual({ source })
    })

    it("takes a label of 1 to 100 characters, and options of any shape: the source's own schema judges them", () => {
      const [source] = SOURCE_NAMES

      expect(params.parse({ source, label: "W" })).toStrictEqual({ source, label: "W" })
      expect(params.parse({ source, label: "W".repeat(100) })).toStrictEqual({ source, label: "W".repeat(100) })
      for (const options of [{}, { path: "/made-up" }, { nested: { deep: [1, null] } }, "text", 7, null, []]) {
        expect(params.parse({ source, options })).toStrictEqual({ source, options })
      }
    })

    it.each([
      ["no source", { label: "Work" }],
      ["a source the protocol does not name", { source: "quollbase" }],
      ["the source of kept meetings, which no account is connected to", { source: "meeting" }],
      ["a source in other letter case", { source: "Fixture" }],
      ["a list of sources", { source: [...SOURCE_NAMES] }],
      ["an empty label", { source: "fixture", label: "" }],
      ["a label of 101 characters", { source: "fixture", label: "W".repeat(101) }],
      ["a label that is not a string", { source: "fixture", label: 7 }],
      ["null in place of a label", { source: "fixture", label: null }],
      ["an unknown key", { source: "fixture", secret: "made-up-token" }],
      ["a credential beside the source: that is handed over by a method of its own", { source: "fixture", token: "made-up-token" }]
    ])("rejects %s", (_label, value) => {
      expect(params.safeParse(value).success).toBe(false)
    })

    it.each([
      ["no account", {}],
      ["an account named by nothing", { accountId: "" }],
      ["an account that is not named by a string", { accountId: 7 }],
      ["the account itself beside its id: a client asks for the list", { accountId: "01JE0ACCT00000000000000001", label: "Work" }]
    ])("its result rejects %s", (_label, value) => {
      expect(result.safeParse(value).success).toBe(false)
    })
  })

  describe("sources.setSecret", () => {
    const { params, result } = METHODS["sources.setSecret"]
    const accountId = "01JE0ACCT00000000000000001"
    const slot = "token"
    const value = "made-up-token"

    it.each(Object.values(SOURCE_SECRET_SLOTS).flat())("takes a secret for the slot %s", (named) => {
      expect(params.parse({ accountId, slot: named, value })).toStrictEqual({ accountId, slot: named, value })
    })

    it("takes an account id of 1 to 100 characters and a secret of 1 to 1,024, held to what a key may be", () => {
      expect(params.parse({ accountId: "a", slot, value: "k" })).toStrictEqual({ accountId: "a", slot, value: "k" })
      expect(params.parse({ accountId: "a".repeat(100), slot, value })).toStrictEqual({ accountId: "a".repeat(100), slot, value })
      expect(params.parse({ accountId, slot, value: "k".repeat(1_024) })).toStrictEqual({ accountId, slot, value: "k".repeat(1_024) })
    })

    it.each([
      ["no account", { slot, value }],
      ["an empty account id", { accountId: "", slot, value }],
      ["an account id of 101 characters", { accountId: "a".repeat(101), slot, value }],
      ["an account id that is not a string", { accountId: 7, slot, value }],
      ["no slot", { accountId, value }],
      // Whichever slot a source takes one day, it is not this one.
      ["a slot no source has", { accountId, slot: "madeUpSlot", value }],
      ["a slot in other letter case", { accountId, slot: "Token", value }],
      ["the whole name the secret is kept under in place of its slot", { accountId, slot: `source.${accountId}.token`, value }],
      ["no value", { accountId, slot }],
      ["null in place of the value: a secret is forgotten with its account", { accountId, slot, value: null }],
      ["an empty value", { accountId, slot, value: "" }],
      ["a value that is spaces alone", { accountId, slot, value: "   " }],
      ["a value of 1,025 characters", { accountId, slot, value: "k".repeat(1_025) }],
      ["a value with a line feed in it", { accountId, slot, value: "made-up\ntoken" }],
      ["a value that is a number", { accountId, slot, value: 7 }],
      ["the secrets of several slots at once", { accountId, secrets: { token: value } }],
      ["the name of a key beside the account", { accountId, slot, value, name: "openai.apiKey" }]
    ])("rejects %s", (_label, given) => {
      expect(params.safeParse(given).success).toBe(false)
    })

    it("answers with nothing: a result has no room for a secret", () => {
      expect(result.safeParse({ slot, value }).success).toBe(false)
      expect(result.safeParse({ value }).success).toBe(false)
      expect(result.safeParse({ held: true }).success).toBe(false)
    })
  })

  // The methods that are asked of one account and take its id alone.
  const OF_ONE_ACCOUNT = [
    "sources.check",
    "sources.pause",
    "sources.resume",
    "sources.syncNow",
    "sources.sweepNow",
    "sources.remove"
  ] as const
  describe.each(OF_ONE_ACCOUNT)("%s", (method) => {
    const { params, result } = METHODS[method]
    const accountId = "01JE0ACCT00000000000000001"

    it("takes an account id of 1 to 100 characters", () => {
      expect(params.parse({ accountId: "a" })).toStrictEqual({ accountId: "a" })
      expect(params.parse({ accountId: "a".repeat(100) })).toStrictEqual({ accountId: "a".repeat(100) })
    })

    it.each([
      ["no account", {}],
      ["an empty account id", { accountId: "" }],
      ["an account id of 101 characters", { accountId: "a".repeat(101) }],
      ["an account id that is not a string", { accountId: 7 }],
      ["a list of accounts", { accountId: [accountId] }],
      ["the account under another name", { id: accountId }]
    ])("rejects %s", (_label, value) => {
      expect(params.safeParse(value).success).toBe(false)
    })

    it("answers with nothing: what came of it is in the list of accounts", () => {
      expect(result.safeParse({ accountId }).success).toBe(false)
      expect(result.safeParse({ checking: true }).success).toBe(false)
      expect(result.safeParse({ status: "connected" }).success).toBe(false)
    })
  })

  describe("sources.confirmSweep", () => {
    const { params, result } = METHODS["sources.confirmSweep"]
    const confirmed = { accountId: "01JE0ACCT00000000000000001", stream: "issues:team-quoll", at: TIME }

    it("a stream's name of 1,000 characters is taken and one of 1,001 is not", () => {
      const named = (length: number) => ({ ...confirmed, stream: "s".repeat(length) })

      expect(params.parse(named(1))).toStrictEqual(named(1))
      expect(params.parse(named(1_000))).toStrictEqual(named(1_000))
      expect(params.safeParse(named(1_001)).success).toBe(false)
    })

    it.each([
      ["no account", { stream: confirmed.stream, at: TIME }],
      ["an empty account id", { ...confirmed, accountId: "" }],
      ["no stream", { accountId: confirmed.accountId, at: TIME }],
      ["a stream named by nothing", { ...confirmed, stream: "" }],
      ["no time: it names the sweep that waits", { accountId: confirmed.accountId, stream: confirmed.stream }],
      ["a time that is none", { ...confirmed, at: "yesterday" }],
      ["a time as a number", { ...confirmed, at: 1_772_442_000_000 }],
      ["a member more", { ...confirmed, missing: 21 }]
    ])("rejects %s", (_label, value) => {
      expect(params.safeParse(value).success).toBe(false)
    })

    it("answers with nothing: what came of it is in the list of accounts", () => {
      expect(result.safeParse({ sweepHeld: null }).success).toBe(false)
      expect(result.safeParse({ confirmed: true }).success).toBe(false)
    })
  })

  describe("sources.configure", () => {
    const { params, result } = METHODS["sources.configure"]
    const accountId = "01JE0ACCT00000000000000001"
    const chosen = { accountId, containers: ["C-launch"], since: TIME }
    const numbered = (count: number): string[] => Array.from({ length: count }, (_, place) => `C-${place}`)

    it("takes no container at all, which is nothing chosen, and null for how far back, which reads everything", () => {
      const nothing = { accountId, containers: [], since: null }

      expect(params.parse(nothing)).toStrictEqual(nothing)
    })

    it("takes an account id of 1 to 100 characters, a container id of 1 to 500, and 5,000 containers", () => {
      const ends = { accountId: "a", containers: ["C", "C".repeat(500)], since: LATER }
      const most = { accountId: "a".repeat(100), containers: numbered(5_000), since: null }

      expect(params.parse(ends)).toStrictEqual(ends)
      expect(params.parse(most)).toStrictEqual(most)
    })

    it.each([
      ["the 29th of February of a year that has one", "2028-02-29T00:00:00.000Z"],
      ["the last millisecond of a day", "2026-03-02T23:59:59.999Z"]
    ])("takes %s for how far back", (_label, since) => {
      expect(params.parse({ ...chosen, since })).toStrictEqual({ ...chosen, since })
    })

    // Each has the form of a time and names none: read leniently, the 30th of February is the 2nd of March and a thirteenth month nothing.
    it.each([
      ["a day its month lacks", "2026-02-30T00:00:00.000Z"],
      ["the 29th of February of a year that has none", "2027-02-29T00:00:00.000Z"],
      ["an hour 24", "2026-03-02T24:00:00.000Z"],
      ["a thirteenth month", "2026-13-02T09:00:00.000Z"]
    ])("rejects %s for how far back, as a time that does not exist and for that alone", (_label, since) => {
      expect(params.safeParse({ ...chosen, since }).error?.issues).toMatchObject([{ path: ["since"], code: "custom" }])
    })

    it("rejects a time in another form for its form alone: it is not also said not to exist", () => {
      const { error } = params.safeParse({ ...chosen, since: "2026-03-02" })

      expect(error?.issues).toMatchObject([{ path: ["since"], code: "invalid_format" }])
    })

    it.each([
      ["no account", { containers: ["C-launch"], since: TIME }],
      ["an empty account id", { ...chosen, accountId: "" }],
      ["an account id of 101 characters", { ...chosen, accountId: "a".repeat(101) }],
      ["no containers, which is an empty list when nothing is chosen", { accountId, since: TIME }],
      ["containers that are no list", { ...chosen, containers: "C-launch" }],
      ["null in place of the containers", { ...chosen, containers: null }],
      ["a container that is empty", { ...chosen, containers: ["C-launch", ""] }],
      ["a container of 501 characters", { ...chosen, containers: ["C".repeat(501)] }],
      ["a container that is not named by a string", { ...chosen, containers: [7] }],
      [
        "a container as a check offers it, and not by its id alone",
        { ...chosen, containers: [{ id: "C-launch", name: "launch", visibility: "public" }] }
      ],
      ["5,001 containers", { ...chosen, containers: numbered(5_001) }],
      ["no word on how far back, which is null to read everything", { accountId, containers: ["C-launch"] }],
      ["a time that is a date and no time", { ...chosen, since: "2026-03-02" }],
      ["a time in another form", { ...chosen, since: "2026-03-02 09:00" }],
      ["a time counted in milliseconds", { ...chosen, since: 1_772_442_000_000 }],
      ["the source's own options, which are given when the account is connected", { ...chosen, options: {} }],
      ["the streams to read in place of the containers", { accountId, streams: ["channel:launch"], since: TIME }]
    ])("rejects %s", (_label, value) => {
      expect(params.safeParse(value).success).toBe(false)
    })

    it("answers with nothing: what the account then reads is in the list of accounts", () => {
      expect(result.safeParse({ streams: ["channel:launch"] }).success).toBe(false)
      expect(result.safeParse({ configured: true }).success).toBe(false)
    })
  })

  describe("sources.replaceCredential", () => {
    const { params, result } = METHODS["sources.replaceCredential"]
    const accountId = "01JE0ACCT00000000000000001"
    const offerId = "01JE0FFER00000000000000001"
    const value = "made-up-token"
    const SLOTS = [...new Set(Object.values(SOURCE_SECRET_SLOTS).flat())]

    it.each(SLOTS)("takes a secret offered for the slot %s alone", (slot) => {
      expect(params.parse({ accountId, secrets: { [slot]: value } })).toStrictEqual({ accountId, secrets: { [slot]: value } })
    })

    // A credential of several secrets is offered, and checked, as one.
    it("takes a secret for every slot there is at once", () => {
      const secrets = Object.fromEntries(SLOTS.map((slot) => [slot, `${value}-${slot}`]))

      expect(params.parse({ accountId, secrets })).toStrictEqual({ accountId, secrets })
    })

    it("takes an account id of 1 to 100 characters and a secret of 1 to 1,024, held to what a key may be", () => {
      const shortest = { accountId: "a", secrets: { token: "k" } }
      const longest = { accountId: "a".repeat(100), secrets: { token: "k".repeat(1_024) } }

      expect(params.parse(shortest)).toStrictEqual(shortest)
      expect(params.parse(longest)).toStrictEqual(longest)
    })

    it.each([
      ["no account", { secrets: { token: value } }],
      ["an empty account id", { accountId: "", secrets: { token: value } }],
      ["an account id of 101 characters", { accountId: "a".repeat(101), secrets: { token: value } }],
      ["an account id that is not a string", { accountId: 7, secrets: { token: value } }],
      ["no secret at all", { accountId, secrets: {} }],
      ["no word on the secrets", { accountId }],
      ["null in place of the secrets", { accountId, secrets: null }],
      // Whichever slot a source takes one day, it is not this one.
      ["a slot no source has", { accountId, secrets: { madeUpSlot: value } }],
      ["a slot no source has beside one a source has", { accountId, secrets: { token: value, madeUpSlot: value } }],
      ["a slot in other letter case", { accountId, secrets: { Token: value } }],
      ["the whole name a secret is kept under in place of its slot", { accountId, secrets: { [`source.${accountId}.token`]: value } }],
      ["the secrets as a list", { accountId, secrets: [value] }],
      ["the secrets as a list of slots and values", { accountId, secrets: [{ slot: "token", value }] }],
      ["one secret as sources.setSecret takes it", { accountId, slot: "token", value }],
      ["null in place of a value: an offer has nothing forgotten", { accountId, secrets: { token: null } }],
      ["an empty value", { accountId, secrets: { token: "" } }],
      ["a value that is spaces alone", { accountId, secrets: { token: "   " } }],
      ["a value of 1,025 characters", { accountId, secrets: { token: "k".repeat(1_025) } }],
      ["a value with a line feed in it", { accountId, secrets: { token: "made-up\ntoken" } }],
      ["a value that is a number", { accountId, secrets: { token: 7 } }],
      ["the id of an offer made before", { accountId, secrets: { token: value }, offerId }]
    ])("rejects %s", (_label, given) => {
      expect(params.safeParse(given).success).toBe(false)
    })

    it.each([
      ["an answer without the id of the offer", {}],
      ["an id that is not a string", { offerId: 7 }],
      ["null in place of the id", { offerId: null }],
      ["the account in place of the offer", { accountId }],
      ["how the offer stands beside its id: that is in the list of accounts", { offerId, state: "checking" }],
      ["what was offered beside its id: a result has no room for a secret", { offerId, secrets: { token: value } }]
    ])("its result rejects %s", (_label, given) => {
      expect(result.safeParse(given).success).toBe(false)
    })
  })

  describe("facts.get", () => {
    const { params, result } = METHODS["facts.get"]
    const [OWNER] = FACTS.facts
    /** The sample's answer with one member of its owner's current stretch changed. */
    const withStretch = (changed: object): object => ({ ...FACTS, facts: [{ ...OWNER, current: [{ ...OWNS_NOW, ...changed }] }] })
    /** The sample's answer with one member of its one property changed. */
    const withProperty = (changed: object): object => ({ ...FACTS, facts: [{ ...OWNER, ...changed }] })

    it("takes a key of 1 to 200 characters", () => {
      expect(params.parse({ key: "E" })).toStrictEqual({ key: "E" })
      expect(params.parse({ key: "k".repeat(200) })).toStrictEqual({ key: "k".repeat(200) })
    })

    it.each([
      ["no key", {}],
      ["an empty key", { key: "" }],
      ["a key of 201 characters", { key: "k".repeat(201) }],
      ["a key that is not a string", { key: 101 }],
      ["a subject's id in place of the key", { subjectId: "made-up-entity" }],
      ["a subject's id beside the key", { key: "ENG-101", subjectId: "made-up-entity" }]
    ])("rejects %s", (_label, given) => {
      expect(params.safeParse(given).success).toBe(false)
    })

    it("answers a name that names no one thing with no subject and no facts", () => {
      expect(result.parse({ subject: null, facts: [] })).toStrictEqual({ subject: null, facts: [] })
    })

    it.each(["issue", "pull_request", "document", "project", "repository", "channel", "topic"])(
      "accepts a subject that is a %s",
      (type) => {
        const answered = { ...FACTS, subject: { ...FACTS.subject, type } }

        expect(result.parse(answered)).toStrictEqual(answered)
      }
    )

    it("accepts a subject of no source, as a topic is, and one the timeline holds no fact of", () => {
      const answered = { subject: { ...FACTS.subject, type: "topic", source: null }, facts: [] }

      expect(result.parse(answered)).toStrictEqual(answered)
    })

    it("accepts a property that holds several values: each as current, and none as replaced", () => {
      const beside = { ...OWNS_NOW, valueKey: "made-up-identity-ines", text: "Ines Calder" }
      const answered = withProperty({ single: false, current: [OWNS_NOW, beside], replaced: null, history: [OWNS_NOW, beside] })

      expect(result.parse(answered)).toStrictEqual(answered)
    })

    it("accepts a property of which nothing is asserted now: no current stretch, and its history", () => {
      const answered = withProperty({ current: [], replaced: null, history: [OWNED_BEFORE] })

      expect(result.parse(answered)).toStrictEqual(answered)
    })

    it.each([
      ["only proposed", { status: "proposed" }],
      ["disputed", { status: "disputed" }],
      ["of no value: nobody owns the issue", { valueKind: "none", valueKey: "", text: "" }],
      ["a state, with its category", { valueKind: "category", valueKey: "s-doing", text: "In Progress", category: "started" }],
      ["a day", { valueKind: "date", valueKey: "2026-11-21", text: "2026-11-21" }],
      ["a text", { valueKind: "text", valueKey: "cap retries at 3", text: "Cap retries at 3." }],
      ["dated from the making of its item", { basis: "created" }],
      ["dated by a version that shows it", { basis: "observed" }],
      ["dated by what a text stated", { basis: "stated" }],
      ["dated by what was said", { basis: "said" }]
    ])("accepts a stretch that is %s", (_label, changed) => {
      const answered = withStretch(changed)

      expect(result.parse(answered)).toStrictEqual(answered)
    })

    it.each([
      ["facts without their subject", { facts: FACTS.facts }],
      ["a subject without its facts", { subject: FACTS.subject }],
      ["a subject of a kind the timeline has none of", { ...FACTS, subject: { ...FACTS.subject, type: "person" } }],
      ["a subject with the account it is of", { ...FACTS, subject: { ...FACTS.subject, accountId: "acct-work" } }],
      [
        "a subject that does not say its source: one of no source says null",
        { ...FACTS, subject: { ...FACTS.subject, source: undefined } }
      ],
      ["a subject without its label", { ...FACTS, subject: { ...FACTS.subject, label: undefined } }],
      ["a subject whose id is not a string", { ...FACTS, subject: { ...FACTS.subject, id: 7 } }],
      ["a property without its name", withProperty({ predicate: undefined })],
      ["a property that does not say whether it holds one value at a time", withProperty({ single: undefined })],
      ["a property with one stretch in place of the list of what is asserted now", withProperty({ current: OWNS_NOW })],
      ["a property that does not say what its value replaced: one that replaced nothing says null", withProperty({ replaced: undefined })],
      ["a property without its history", withProperty({ history: undefined })],
      ["a property that names its subject", withProperty({ subjectId: "made-up-entity" })],
      ["a stretch of an unknown status", withStretch({ status: "retracted" })],
      ["a stretch of an unknown kind of value", withStretch({ valueKind: "number" })],
      ["a stretch whose beginning is known in an unknown way", withStretch({ basis: "guessed" })],
      ["a stretch without the key of its value: one of no value says the empty text", withStretch({ valueKey: undefined })],
      ["a stretch without its text", withStretch({ text: undefined })],
      ["a stretch that does not say its category: a value that has none says null", withStretch({ category: undefined })],
      ["a stretch that begins on a day and at no moment", withStretch({ validFrom: "2026-10-10" })],
      ["a stretch that does not say when it begins", withStretch({ validFrom: undefined })],
      ["a stretch that begins at no time: null is for an end alone", withStretch({ validFrom: null })],
      ["a stretch that ends on a day and at no moment", withStretch({ validTo: "2026-10-10" })],
      ["a stretch that does not say when it ends: an open one says null", withStretch({ validTo: undefined })],
      ["a stretch that names its place in the timeline's table", withStretch({ episodeId: "made-up-hash" })],
      ["what the value replaced as something other than a stretch", withProperty({ replaced: { ...OWNED_BEFORE, basis: "guessed" } })],
      ["a history that holds something other than a stretch", withProperty({ history: [{ ...OWNS_NOW, status: "retracted" }] })]
    ])("its result rejects %s", (_label, given) => {
      expect(result.safeParse(given).success).toBe(false)
    })
  })

  describe("people.list", () => {
    const { params, result } = METHODS["people.list"]
    const LISTED = SAMPLES["people.list"].result
    const [SUGGESTED] = LISTED.suggestions
    const [MERGED] = LISTED.merges
    const [INEZ_IN_THE_DOCUMENTS] = INEZ.identities
    /** The sample's answer with one member of the person its suggestion moves changed. */
    const withPerson = (changed: object): object => ({ ...LISTED, suggestions: [{ ...SUGGESTED, person: { ...INEZ, ...changed } }] })
    /** The sample's answer with one member of that person's identity changed. */
    const withIdentity = (changed: object): object => withPerson({ identities: [{ ...INEZ_IN_THE_DOCUMENTS, ...changed }] })
    /** The sample's answer with one member of its merge changed. */
    const withMerge = (changed: object): object => ({ ...LISTED, merges: [{ ...MERGED, ...changed }] })

    // The list is worked out whole at each call: there is nothing to ask it for.
    it.each([
      ["how many to list", { limit: 10 }],
      ["a person to list for", { personId: INEZ.personId }]
    ])("refuses any parameter: %s", (_label, value) => {
      expect(params.safeParse(value).success).toBe(false)
    })

    it("answers that nobody may be one person and nothing can be undone with two empty lists", () => {
      expect(result.parse({ suggestions: [], merges: [] })).toStrictEqual({ suggestions: [], merges: [] })
    })

    it("accepts a person no source has named, whose identity has neither a name nor a login", () => {
      const answered = withPerson({ name: null, identities: [{ ...INEZ_IN_THE_DOCUMENTS, name: null, handle: null }] })

      expect(result.parse(answered)).toStrictEqual(answered)
    })

    it("accepts an identity whose id and source are of one character each", () => {
      const answered = withIdentity({ identityId: "i", source: "s" })

      expect(result.parse(answered)).toStrictEqual(answered)
    })

    it.each([
      ["no merges beside the suggestions", { suggestions: LISTED.suggestions }],
      ["no suggestions beside the merges", { merges: LISTED.merges }],
      ["a suggestion without the person it moves", { ...LISTED, suggestions: [{ into: INES }] }],
      ["a suggestion without the person it moves them into", { ...LISTED, suggestions: [{ person: INEZ }] }],
      ["a person with no identity", withPerson({ identities: [] })],
      ["a person without an id", withPerson({ personId: undefined })],
      ["a person whose id is empty", withPerson({ personId: "" })],
      ["a person whose id is of 101 characters", withPerson({ personId: "p".repeat(101) })],
      ["a person who is not said to be called anything: one nobody named is called null", withPerson({ name: undefined })],
      ["a person with an address", withPerson({ email: "inez@example.test" })],
      ["an identity without its id", withIdentity({ identityId: undefined })],
      ["an identity whose id is empty", withIdentity({ identityId: "" })],
      ["an identity of no source", withIdentity({ source: "" })],
      ["an identity that does not say its login: one with none says null", withIdentity({ handle: undefined })],
      ["an identity with the address it was joined by", withIdentity({ email: "inez@example.test" })],
      ["a merge numbered 0", withMerge({ decision: 0 })],
      ["a merge with a negative number", withMerge({ decision: -1 })],
      ["a merge with a fractional number", withMerge({ decision: 1.5 })],
      ["a merge whose number is written as a string", withMerge({ decision: "3" })],
      ["a merge made at no time", withMerge({ at: "yesterday" })],
      ["a merge made on a day and at no moment", withMerge({ at: "2026-03-09" })],
      ["a merge without the identity it moved", withMerge({ identity: undefined })],
      ["a merge that names a whole person in place of the identity it moved", withMerge({ identity: INEZ })],
      ["a merge into a person with no identity", withMerge({ into: { ...MAYA, identities: [] } })],
      ["a merge that names the person it moved the identity from", withMerge({ from: INEZ })]
    ])("its result rejects %s", (_label, given) => {
      expect(result.safeParse(given).success).toBe(false)
    })
  })

  describe("people.merge", () => {
    const { params } = METHODS["people.merge"]
    const MERGE = SAMPLES["people.merge"].params

    it("takes the ids of two people, each of 1 to 100 characters", () => {
      const given = { personId: "p", intoPersonId: "q".repeat(100) }

      expect(params.parse(given)).toStrictEqual(given)
    })

    it.each([
      ["a person merged into themselves", { personId: INEZ.personId, intoPersonId: INEZ.personId }],
      ["no person to merge", { intoPersonId: INES.personId }],
      ["no person to merge into", { personId: INEZ.personId }],
      ["an empty id", { ...MERGE, personId: "" }],
      ["an empty id to merge into", { ...MERGE, intoPersonId: "" }],
      ["an id of 101 characters", { ...MERGE, personId: "p".repeat(101) }],
      ["an id to merge into of 101 characters", { ...MERGE, intoPersonId: "q".repeat(101) }],
      ["an id that is not a string", { ...MERGE, intoPersonId: 7 }],
      ["an identity beside the two people: a merge moves a person whole", { ...MERGE, identityId: "made-up-identity-inez" }]
    ])("rejects %s", (_label, given) => {
      expect(params.safeParse(given).success).toBe(false)
    })
  })

  describe("people.undo", () => {
    const { params } = METHODS["people.undo"]

    it.each([
      ["no number", {}],
      ["the number 0", { decision: 0 }],
      ["a negative number", { decision: -1 }],
      ["a fractional number", { decision: 1.5 }],
      ["a number written as a string", { decision: "1" }],
      ["the identity the merge moved in place of its number", { identityId: MOKAFOR.identityId }],
      ["the identity the merge moved beside its number", { decision: 3, identityId: MOKAFOR.identityId }]
    ])("rejects %s", (_label, given) => {
      expect(params.safeParse(given).success).toBe(false)
    })
  })

  describe("answer.ask", () => {
    const { params, result } = METHODS["answer.ask"]
    const question = "When does the rollout start?"
    const picture = (mediaType: string, bytes: number[], length = bytes.length) => ({
      mediaType,
      base64: Buffer.concat([Buffer.from(bytes), Buffer.alloc(length - bytes.length)]).toString("base64")
    })

    it("takes a question alone, of 1 to 2,000 characters", () => {
      expect(params.parse({ question })).toStrictEqual({ question })
      expect(params.parse({ question: "?" })).toStrictEqual({ question: "?" })
      expect(params.parse({ question: "  Who owns it? " })).toStrictEqual({ question: "  Who owns it? " })
      expect(params.parse({ question: "誰" })).toStrictEqual({ question: "誰" })
      expect(params.safeParse({ question: "q".repeat(2_000) }).success).toBe(true)
    })

    it("takes the meeting the question is asked in with it, and a meeting alone, whose last question is then the one", () => {
      const inMeeting = { question, meetingId: "made-up-meeting" }

      expect(params.parse(inMeeting)).toStrictEqual(inMeeting)
      expect(params.parse({ meetingId: "made-up-meeting" })).toStrictEqual({ meetingId: "made-up-meeting" })
      expect(params.safeParse({ meetingId: "m".repeat(100), image: { mediaType: "image/jpeg", base64: JPEG } }).success).toBe(true)
    })

    it("says of a call that names neither where it falls short: at the question, with nothing of what was sent", () => {
      const refused = params.safeParse({ image: { mediaType: "image/png", base64: PNG } })

      expect(refused.error?.issues.map((issue) => [issue.path, issue.code])).toEqual([[["question"], "custom"]])
    })

    it("takes an answer to ask again in place of a question and a meeting: the core holds what was asked, of whatever length", () => {
      expect(params.parse({ again: "01JE0ANSWER" })).toStrictEqual({ again: "01JE0ANSWER" })
    })

    it("says of a call that names an answer to ask again and something beside it where it goes wrong: at that answer", () => {
      const refused = params.safeParse({ again: "01JE0ANSWER", question })

      expect(refused.error?.issues.map((issue) => [issue.path, issue.code])).toEqual([[["again"], "custom"]])
    })

    it("takes a PNG or a JPEG with the question, of up to 6 MB once decoded", () => {
      const jpeg = { question, image: { mediaType: "image/jpeg", base64: JPEG } }

      expect(params.parse(jpeg)).toStrictEqual(jpeg)
      expect(params.safeParse({ question, image: picture("image/png", PNG_OPENING, MOST_IMAGE_BYTES) }).success).toBe(true)
      expect(params.safeParse({ question, image: picture("image/jpeg", JPEG_OPENING, MOST_IMAGE_BYTES) }).success).toBe(true)
    })

    it.each([
      ["neither a question nor a meeting", {}],
      ["a picture with neither a question nor a meeting", { image: { mediaType: "image/png", base64: PNG } }],
      ["an empty question", { question: "" }],
      ["an empty question with a meeting, which is no way to leave the question out", { question: "", meetingId: "made-up-meeting" }],
      ["a question of blanks alone", { question: "   " }],
      [
        "a question of blanks with a meeting, which is no way to leave the question out either",
        { question: " \n\t", meetingId: "made-up-meeting" }
      ],
      ["a question of nothing that can be seen", { question: "\u200B\u2060\uFEFF", meetingId: "made-up-meeting" }],
      ["a question of 2,001 characters", { question: "q".repeat(2_001) }],
      ["a question that is not a string", { question: [question] }],
      ["a meeting named by nothing", { question, meetingId: "" }],
      ["a meeting named by 101 characters", { question, meetingId: "m".repeat(101) }],
      ["a meeting that is not named by a string", { meetingId: 7 }],
      ["a list of meetings", { question, meetingId: ["made-up-meeting"] }],
      ["a PNG one byte over 6 MB", { question, image: picture("image/png", PNG_OPENING, MOST_IMAGE_BYTES + 1) }],
      ["a JPEG that is said to be a PNG", { question, image: { mediaType: "image/png", base64: JPEG } }],
      ["a PNG that is said to be a JPEG", { question, image: { mediaType: "image/jpeg", base64: PNG } }],
      ["bytes that open as no picture does", { question, image: picture("image/png", [0x47, 0x49, 0x46, 0x38, 0x39, 0x61]) }],
      ["a picture of a kind no model is sent", { question, image: { mediaType: "image/gif", base64: PNG } }],
      ["a picture with no bytes", { question, image: { mediaType: "image/png", base64: "" } }],
      ["a picture that is not base64", { question, image: { mediaType: "image/png", base64: `${PNG.slice(0, 11)}!?` } }],
      ["base64 that stops in the middle of a group", { question, image: { mediaType: "image/png", base64: PNG.slice(0, 13) } }],
      ["base64 with a line break in it", { question, image: { mediaType: "image/png", base64: `${PNG.slice(0, 12)}\n${PNG.slice(12)}` } }],
      ["a data URL in place of the base64", { question, image: { mediaType: "image/png", base64: `data:image/png;base64,${PNG}` } }],
      ["a picture without its kind", { question, image: { base64: PNG } }],
      ["a picture with an unknown key", { question, image: { mediaType: "image/png", base64: PNG, name: "screen.png" } }],
      ["the base64 alone in place of the picture", { question, image: PNG }],
      ["an answer's id, which the core gives and takes from nobody", { question, answerId: "01JE0ANSWER" }],
      ["an answer to ask again with a question beside it", { again: "01JE0ANSWER", question }],
      ["an answer to ask again with a meeting beside it", { again: "01JE0ANSWER", meetingId: "made-up-meeting" }],
      ["an answer to ask again with a picture beside it", { again: "01JE0ANSWER", image: { mediaType: "image/png", base64: PNG } }],
      ["an answer to ask again that is named by nothing", { again: "" }],
      ["an answer to ask again that is not named by a string", { again: 7 }]
    ])("rejects %s", (_label, value) => {
      expect(params.safeParse(value).success).toBe(false)
    })

    it.each([
      ["no id", {}],
      ["an empty id", { answerId: "" }],
      ["an id that is not a string", { answerId: 7 }],
      ["the answer beside its id: an answer arrives as events", { answerId: "01JE0ANSWER", lines: [] }]
    ])("its result rejects %s", (_label, value) => {
      expect(result.safeParse(value).success).toBe(false)
    })
  })

  describe.each(["answer.cancel", "answer.get"] as const)("%s", (method) => {
    it.each([
      ["no id", {}],
      ["an empty id", { answerId: "" }],
      ["an id that is not a string", { answerId: 7 }],
      ["a list of ids", { answerId: ["01JE0ANSWER"] }]
    ])("rejects %s", (_label, value) => {
      expect(METHODS[method].params.safeParse(value).success).toBe(false)
    })
  })

  describe("answer.cancel", () => {
    const { result } = METHODS["answer.cancel"]

    it("says whether an answer was stopped, also when none was", () => {
      expect(result.parse({ cancelled: false })).toStrictEqual({ cancelled: false })
    })

    it.each([
      ["nothing on whether an answer was stopped", {}],
      ["a word in place of the flag", { cancelled: "yes" }]
    ])("its result rejects %s", (_label, value) => {
      expect(result.safeParse(value).success).toBe(false)
    })
  })

  describe("answer.feedback", () => {
    const { params } = METHODS["answer.feedback"]

    it("takes either verdict", () => {
      for (const verdict of ["right", "wrong"]) {
        expect(params.parse({ answerId: "01JE0ANSWER", verdict })).toStrictEqual({ answerId: "01JE0ANSWER", verdict })
      }
    })

    it.each([
      ["no id", { verdict: "right" }],
      ["an empty id", { answerId: "", verdict: "right" }],
      ["no verdict", { answerId: "01JE0ANSWER" }],
      ["a verdict that is neither of the two", { answerId: "01JE0ANSWER", verdict: "unsure" }],
      ["a flag in place of the verdict", { answerId: "01JE0ANSWER", verdict: true }],
      ["a note beside the verdict", { answerId: "01JE0ANSWER", verdict: "wrong", note: "It was Tuesday." }]
    ])("rejects %s", (_label, value) => {
      expect(params.safeParse(value).success).toBe(false)
    })
  })

  describe("answer.get", () => {
    const { result } = METHODS["answer.get"]
    const running = { ...STORED_ANSWER, state: "running", lines: [], citations: [], timings: null, verdict: null, trail: [] }
    // The second line of the stored answer, taken back: it keeps its number and its kind, and loses what it said.
    const withdrawn = { ...STORED_ANSWER.lines[1], text: "", citations: [], state: "withdrawn", reason: "contradicted" }

    it("accepts an answer in every state it can be stored in", () => {
      const ended = [
        { ...running, state: "not_recorded", reason: "nothing_found", timings: { ...TIMINGS, firstTextMs: null, firstLineMs: null } },
        { ...running, state: "not_recorded", reason: "deep_unavailable", timings: TIMINGS },
        { ...running, state: "not_recorded", reason: "limit_reached", timings: TIMINGS, trail: STORED_ANSWER.trail },
        { ...running, state: "failed", error: "not_configured", timings: TIMINGS },
        { ...running, state: "failed", error: "interrupted" },
        { ...STORED_ANSWER, state: "cancelled" },
        { ...STORED_ANSWER, state: "partial", verdict: "wrong" },
        { ...STORED_ANSWER, state: "conflicting", verdict: null }
      ]

      expect(result.parse(running)).toStrictEqual(running)
      for (const answer of ended) expect(result.parse(answer)).toStrictEqual(answer)
    })

    it("accepts the time until a line was first confirmed, which is null for an answer in which no line ended confirmed", () => {
      const confirmed = { ...STORED_ANSWER, timings: { ...TIMINGS, firstConfirmedMs: 1_300 } }

      expect(result.parse(confirmed)).toStrictEqual(confirmed)
      expect(result.parse(STORED_ANSWER)).toStrictEqual(STORED_ANSWER)
    })

    it("accepts a line that rests on the screen alone, and so cites no excerpt", () => {
      const lines = [
        {
          n: 1,
          kind: "headline",
          text: "The dashboard shows two failed jobs.",
          citations: [],
          screenOnly: true,
          general: false,
          meeting: false,
          state: "not_confirmed",
          reason: "unavailable",
          confirmed: false
        }
      ]

      expect(result.parse({ ...STORED_ANSWER, lines })).toStrictEqual({ ...STORED_ANSWER, lines })
    })

    it("accepts a line whose claim was confirmed, beside one whose claim was not", () => {
      const lines = [{ ...STORED_ANSWER.lines[0], state: "confirmed", reason: "supported", confirmed: true }, STORED_ANSWER.lines[1]]

      expect(result.parse({ ...STORED_ANSWER, lines })).toStrictEqual({ ...STORED_ANSWER, lines })
    })

    it("accepts a line that was withdrawn, under its number and with nothing of what it said: no text and no citation", () => {
      for (const line of [withdrawn, { ...withdrawn, reason: "other_withdrawn" }]) {
        const lines = [STORED_ANSWER.lines[0], line]

        expect(result.parse({ ...STORED_ANSWER, lines })).toStrictEqual({ ...STORED_ANSWER, lines })
      }
    })

    it("accepts the steps of a deeper search in the order they ran, and none for an answer that did not follow up or whose text is erased", () => {
      const steps = [
        ...STORED_ANSWER.trail,
        { round: 2, tool: "search", say: "rollout moved", found: 0 },
        { round: 3, tool: "timeline", say: "ENG-142", found: 1 }
      ]

      for (const trail of [[], steps]) expect(result.parse({ ...STORED_ANSWER, trail })).toStrictEqual({ ...STORED_ANSWER, trail })
    })

    it.each([
      ["its text", { text: "The deploy follows on Tuesday." }],
      ["a citation", { citations: [2] }],
      ["the word that it rests on the screen alone", { screenOnly: true, general: false, meeting: false }]
    ])("rejects a line that was withdrawn and still has %s", (_what, kept) => {
      const lines = [STORED_ANSWER.lines[0], { ...withdrawn, ...kept }]

      expect(result.safeParse({ ...STORED_ANSWER, lines }).success).toBe(false)
    })

    it.each([
      ["an answer without its question", { ...STORED_ANSWER, question: undefined }],
      ["a state no answer has", { ...STORED_ANSWER, state: "following_up" }],
      ["a reason no abstention gives", { ...STORED_ANSWER, state: "not_recorded", reason: "outranked" }],
      ["an error no answer fails with", { ...STORED_ANSWER, state: "failed", error: "timeout" }],
      ["a reason left out, which is null when there is none", { ...STORED_ANSWER, reason: undefined }],
      ["a time of asking that is not in the fixed form", { ...STORED_ANSWER, askedAt: "2026-03-02 09:00" }],
      ["a line of a kind no answer has", { ...STORED_ANSWER, lines: [{ ...STORED_ANSWER.lines[0], kind: "side" }] }],
      [
        "a line that still carries its citation marks as a member",
        { ...STORED_ANSWER, lines: [{ ...STORED_ANSWER.lines[0], marks: "[E1]" }] }
      ],
      ["a line that cites excerpt 0", { ...STORED_ANSWER, lines: [{ ...STORED_ANSWER.lines[0], citations: [0] }] }],
      [
        "a line that does not say whether it rests on the screen",
        { ...STORED_ANSWER, lines: [{ ...STORED_ANSWER.lines[0], screenOnly: undefined }] }
      ],
      [
        "a line that does not say whether what it claims was confirmed",
        { ...STORED_ANSWER, lines: [{ ...STORED_ANSWER.lines[0], confirmed: undefined }] }
      ],
      ["a citation without its chunk", { ...STORED_ANSWER, citations: [{ n: 1, source: "slack" }] }],
      ["a citation that carries the excerpt's text", { ...STORED_ANSWER, citations: [{ ...STORED_ANSWER.citations[0], text: "Monday." }] }],
      [
        "timings without the total",
        { ...STORED_ANSWER, timings: { retrievalMs: 41, firstTextMs: 870, firstLineMs: 1_020, firstConfirmedMs: null } }
      ],
      [
        "timings without the time to the first confirmed line, which is null when there is none",
        { ...STORED_ANSWER, timings: { retrievalMs: 41, firstTextMs: 870, firstLineMs: 1_020, totalMs: 1_460 } }
      ],
      ["a verdict that is neither of the two", { ...STORED_ANSWER, verdict: "unsure" }],
      ["the stored text in place of the lines", { ...STORED_ANSWER, lines: undefined, text: "The rollout starts on Monday. [E1]" }],
      ["nothing of its deeper search, which has no step where there was none", { ...STORED_ANSWER, trail: undefined }],
      ["null in place of the steps of a search that did not follow up", { ...STORED_ANSWER, trail: null }],
      ["a step of a tool no deeper search has", { ...STORED_ANSWER, trail: [{ ...STORED_ANSWER.trail[0], tool: "count" }] }],
      [
        "a step that carries what it showed beside how many it showed",
        { ...STORED_ANSWER, trail: [{ ...STORED_ANSWER.trail[0], excerpts: ["The rollout starts on Monday."] }] }
      ]
    ])("its result rejects %s", (_label, value) => {
      expect(result.safeParse(value).success).toBe(false)
    })
  })

  describe("usage.summary", () => {
    const { params, result } = METHODS["usage.summary"]

    it("takes no time at all, which asks for every call", () => {
      expect(params.parse({})).toStrictEqual({})
    })

    it.each([
      ["a date alone", { since: "2026-03-02" }],
      ["a time in another zone", { since: "2026-03-02T09:00:00.000+01:00" }],
      ["a time that is a number", { since: 1_772_442_000_000 }],
      ["an end beside the start", { since: TIME, until: LATER }]
    ])("rejects %s", (_label, value) => {
      expect(params.safeParse(value).success).toBe(false)
    })

    it("accepts a result for a core that has called no model and opened no stream", () => {
      expect(result.parse({ usage: [], speech: [] })).toStrictEqual({ usage: [], speech: [] })
    })

    // Each of these is a result the schema would take but for the one thing its name says.
    it.each([
      ["a list in place of the object that holds the rows", [USED]],
      ["a day with its time", { usage: [{ ...USED, day: TIME }], speech: [] }],
      ["a day with text before it", { usage: [{ ...USED, day: "x2026-03-02" }], speech: [] }],
      ["a row without its role", { usage: [{ ...USED, role: undefined }], speech: [] }],
      ["a negative count of calls", { usage: [{ ...USED, calls: -1 }], speech: [] }],
      ["a fraction of a call", { usage: [{ ...USED, calls: 2.5 }], speech: [] }],
      ["a negative count of tokens", { usage: [{ ...USED, inputTokens: -1 }], speech: [] }],
      ["a fractional count of tokens", { usage: [{ ...USED, inputTokens: 2_700.5 }], speech: [] }],
      ["a negative count of cached tokens", { usage: [{ ...USED, cachedTokens: -1 }], speech: [] }],
      ["a fractional count of cached tokens", { usage: [{ ...USED, cachedTokens: 900.5 }], speech: [] }],
      ["a negative count of tokens out", { usage: [{ ...USED, outputTokens: -1 }], speech: [] }],
      ["a fractional count of tokens out", { usage: [{ ...USED, outputTokens: 120.5 }], speech: [] }],
      ["a negative cost", { usage: [{ ...USED, costUsd: -0.01 }], speech: [] }],
      ["a cost left out, which is null when it is not known", { usage: [{ ...USED, costUsd: undefined }], speech: [] }],
      ["a cost written as text", { usage: [{ ...USED, costUsd: "$0.0049" }], speech: [] }],
      ["a row with the model's name: a row is a day and a role", { usage: [{ ...USED, model: "made-up-model" }], speech: [] }],
      ["no list of streams, which is what a core built before streams were counted sends", { usage: [] }],
      ["one stream row in place of the list of them", { usage: [], speech: STREAMED }],
      ["a stream row without its provider", { usage: [], speech: [{ ...STREAMED, provider: undefined }] }],
      ["a stream row whose day has its time", { usage: [], speech: [{ ...STREAMED, day: TIME }] }],
      ["a stream row whose day has text before it", { usage: [], speech: [{ ...STREAMED, day: "x2026-03-02" }] }],
      ["a negative count of streams", { usage: [], speech: [{ ...STREAMED, streams: -1 }] }],
      ["a fraction of a stream", { usage: [], speech: [{ ...STREAMED, streams: 1.5 }] }],
      ["a negative time open", { usage: [], speech: [{ ...STREAMED, openMs: -1 }] }],
      ["a fraction of a millisecond open", { usage: [], speech: [{ ...STREAMED, openMs: 60_000.5 }] }],
      ["a negative length of audio", { usage: [], speech: [{ ...STREAMED, audioMs: -1 }] }],
      ["a fraction of a millisecond of audio", { usage: [], speech: [{ ...STREAMED, audioMs: 45_000.5 }] }],
      ["a negative cost of streams", { usage: [], speech: [{ ...STREAMED, costUsd: -0.01 }] }],
      ["a stream row without its cost, which is null when it is not known", { usage: [], speech: [{ ...STREAMED, costUsd: undefined }] }],
      ["a stream row whose cost is written as text", { usage: [], speech: [{ ...STREAMED, costUsd: "$0.2832" }] }],
      ["a stream row with the model's name: a row is a day and a provider", { usage: [], speech: [{ ...STREAMED, model: "nova-3" }] }]
    ])("its result rejects %s", (_label, value) => {
      expect(result.safeParse(value).success).toBe(false)
    })

    // A refusal above proves the one fault it names only while the rest of its result would be taken.
    it("accepts those results once the row in them is as a core sends it", () => {
      for (const taken of [
        { usage: [USED], speech: [] },
        { usage: [], speech: [STREAMED] }
      ]) {
        expect(result.parse(taken)).toStrictEqual(taken)
      }
    })

    it("accepts the row of a stream that was just opened: no time open, nothing sent, and a cost of nothing", () => {
      const opened = { usage: [], speech: [{ ...STREAMED, streams: 1, openMs: 0, audioMs: 0, costUsd: 0 }] }

      expect(result.parse(opened)).toStrictEqual(opened)
    })

    // A row is kept for as long as its database is, so it can name a provider that a later build has no client for.
    it("accepts a stream row of a provider this build does not know", () => {
      const kept = { usage: [], speech: [{ ...STREAMED, provider: "made-up-provider" }] }

      expect(result.parse(kept)).toStrictEqual(kept)
    })
  })

  describe("usage.budget", () => {
    const { params, result } = METHODS["usage.budget"]
    const STANDING = SAMPLES["usage.budget"].result

    // The cap counts the last 24 hours on the core's clock, for the work it holds: a caller chooses neither.
    it.each([
      ["a time to count from", { since: TIME }],
      ["a role to ask about", { role: "embed" }]
    ])("rejects %s", (_label, value) => {
      expect(params.safeParse(value).success).toBe(false)
    })

    // Each of these is a result the schema would take but for the one thing its name says.
    it.each([
      ["a negative cap", { ...STANDING, capUsd: -5 }],
      ["no cap, where there always is one", { ...STANDING, capUsd: null }],
      ["a negative sum of the work Kuroko started by itself", { ...STANDING, unpromptedUsd: -0.01 }],
      ["a negative sum of what the user asked for", { ...STANDING, askedUsd: -0.01 }],
      ["a negative sum of speech-to-text", { ...STANDING, speechUsd: -0.01 }],
      ["a negative count of calls whose cost is not known", { ...STANDING, unpricedCalls: -1 }],
      ["a fraction of a call", { ...STANDING, unpricedCalls: 1.5 }],
      ["a pause for a reason the cap never gives", { ...STANDING, paused: "background" }],
      ["a pause left out, which is null while nothing is paused", { ...STANDING, paused: undefined }],
      ["no word on speech-to-text", { ...STANDING, speechUsd: undefined }],
      ["a member more: when the pause ends, which is the scheduler's to know", { ...STANDING, nextLookAt: 1_772_442_000_000 }],
      ["a cost written as text", { ...STANDING, unpromptedUsd: "$5.0123" }]
    ])("its result rejects %s", (_label, value) => {
      expect(result.safeParse(value).success).toBe(false)
    })

    it.each([null, "over_cap", "unpriced_model"] as const)("accepts a result whose pause is %s", (paused) => {
      const standing = { ...STANDING, paused }

      expect(result.parse(standing)).toStrictEqual(standing)
    })

    it("accepts the result of a core that spent nothing at a cap of 0, which holds the work all the same", () => {
      const held = { capUsd: 0, unpromptedUsd: 0, unpricedCalls: 0, askedUsd: 0, speechUsd: 0, paused: "over_cap" }

      expect(result.parse(held)).toStrictEqual(held)
    })
  })

  describe("index.rebuild", () => {
    const { result } = METHODS["index.rebuild"]
    const REBUILT = SAMPLES["index.rebuild"].result.accounts[0]

    it("accepts a result for a core that has no account", () => {
      expect(result.parse({ accounts: [] })).toStrictEqual({ accounts: [] })
    })

    it.each([
      ["a list in place of the object that holds the accounts", [REBUILT]],
      ["counts for the whole core in place of each account's", { units: 28, chunks: 33, failed: 0 }],
      ["an account without its id", { accounts: [{ ...REBUILT, accountId: undefined }] }],
      ["an account that does not say how many units failed", { accounts: [{ ...REBUILT, failed: undefined }] }],
      ["an account with an unknown key", { accounts: [{ ...REBUILT, label: "A made-up workspace" }] }],
      ["a negative count", { accounts: [{ ...REBUILT, chunks: -33 }] }],
      ["a fractional count", { accounts: [{ ...REBUILT, units: 27.5 }] }]
    ])("its result rejects %s", (_label, value) => {
      expect(result.safeParse(value).success).toBe(false)
    })
  })

  describe("facts.rebuild", () => {
    const { params, result } = METHODS["facts.rebuild"]
    const REBUILT = SAMPLES["facts.rebuild"].result

    it("takes no parameters: it reads every item and folds every key again, never only those it is told", () => {
      expect(params.safeParse({ again: true }).success).toBe(false)
    })

    it.each(Object.keys(REBUILT))("its result rejects %s below 0, between two whole numbers, or left out", (member) => {
      expect(result.safeParse({ ...REBUILT, [member]: -1 }).success).toBe(false)
      expect(result.safeParse({ ...REBUILT, [member]: 2.5 }).success).toBe(false)
      expect(result.safeParse({ ...REBUILT, [member]: undefined }).success).toBe(false)
    })

    it("its result rejects a count of its own", () => {
      expect(result.safeParse({ ...REBUILT, keysSkipped: 0 }).success).toBe(false)
    })
  })

  describe("dev.seed", () => {
    const { params, result } = METHODS["dev.seed"]

    it.each([
      ["no path", {}],
      ["an empty path", { path: "" }],
      ["a path that is not absolute", { path: "fixtures/workspaces/small" }],
      ["a path that is not a string", { path: ["/made-up/workspaces/small"] }]
    ])("rejects %s", (_label, value) => {
      expect(params.safeParse(value).success).toBe(false)
    })

    const loaded = { accountId: "fixture-small", streams: 5, events: 54, chunks: 33, rejected: 0, heldBack: 0 }

    it.each([
      ["a result without its account", { ...loaded, accountId: undefined }],
      ["a negative count", { ...loaded, events: -54 }],
      ["the names of the streams in place of their number", { ...loaded, streams: ["slack"] }],
      ["a result that does not say how many lines were left out", { ...loaded, rejected: undefined }],
      ["a result that does not say how many events were held back", { ...loaded, heldBack: undefined }],
      ["a flag in place of the number of lines left out", { ...loaded, rejected: true }]
    ])("its result rejects %s", (_label, value) => {
      expect(result.safeParse(value).success).toBe(false)
    })
  })

  describe("dev.embedQuestion", () => {
    const { params, result } = METHODS["dev.embedQuestion"]
    const timed = { model: "text-embedding-3-small", dimensions: 512, ms: 412.31 }

    it("takes a question of 1 to 1,000 characters", () => {
      expect(params.parse({ text: "q" })).toStrictEqual({ text: "q" })
      expect(params.parse({ text: "q".repeat(1_000) })).toStrictEqual({ text: "q".repeat(1_000) })
    })

    it.each([
      ["no question", {}],
      ["an empty question", { text: "" }],
      ["a question of 1,001 characters", { text: "q".repeat(1_001) }],
      ["a question that is not a string", { text: ["How many quolls were counted?"] }],
      ["a model named beside the question: the one in use is timed", { text: "How many quolls?", model: "text-embedding-3-large" }]
    ])("rejects %s", (_label, value) => {
      expect(params.safeParse(value).success).toBe(false)
    })

    it("answers a time of nothing at all, as from a provider that answered at once", () => {
      expect(result.parse({ ...timed, ms: 0 })).toStrictEqual({ ...timed, ms: 0 })
    })

    it.each([
      ["a result without its model", { ...timed, model: undefined }],
      ["a result that does not say how long the vector is", { ...timed, dimensions: undefined }],
      ["a result without its time", { ...timed, ms: undefined }],
      ["a negative time", { ...timed, ms: -0.01 }],
      ["a time written as a string", { ...timed, ms: "412.31" }],
      ["a fractional length of a vector", { ...timed, dimensions: 511.5 }],
      ["the provider beside the model", { ...timed, provider: "openai" }]
    ])("its result rejects %s", (_label, value) => {
      expect(result.safeParse(value).success).toBe(false)
    })
  })

  describe("dev.checkLine", () => {
    const { params, result } = METHODS["dev.checkLine"]
    const asked = SAMPLES["dev.checkLine"].params
    const entry = { source: "slack", objectId: "m1" }
    const settled = SAMPLES["dev.checkLine"].result
    const dropped = { outcome: "dropped", check: "name", chunks: ["c0ffee"] }
    const chunkIds = (count: number): string[] => Array.from({ length: count }, (_, index) => `c0ffee-${index + 1}`)

    it("takes a question and a line of 1 to 2,000 characters each", () => {
      const shortest = { ...asked, question: "?", line: { text: "5", cites: [1] } }
      const longest = { ...asked, question: "q".repeat(2_000), line: { text: "t".repeat(2_000), cites: [1] } }

      expect(params.parse(shortest)).toStrictEqual(shortest)
      expect(params.parse(longest)).toStrictEqual(longest)
    })

    it("takes a line that cites up to eight excerpts, each by a number from 1 to 8", () => {
      const cites = [8, 1, 2, 3, 4, 5, 6, 7]

      expect(params.parse({ ...asked, line: { ...asked.line, cites } })).toStrictEqual({ ...asked, line: { ...asked.line, cites } })
    })

    it("takes a pack of up to eight entries, and an entry with the title that tells its chunk from the others of its object", () => {
      const titled = { source: "gdrive", objectId: "doc-1", title: "Launch plan › Steps" }
      const pack = [titled, ...Array.from({ length: 7 }, () => entry)]

      expect(params.parse({ ...asked, pack })).toStrictEqual({ ...asked, pack })
    })

    it.each([
      ["no question", { ...asked, question: undefined }],
      ["an empty question", { ...asked, question: "" }],
      ["a question of 2,001 characters", { ...asked, question: "q".repeat(2_001) }],
      ["no line", { ...asked, line: undefined }],
      ["the line's text in place of the line", { ...asked, line: asked.line.text }],
      ["a line with no text", { ...asked, line: { cites: [1] } }],
      ["a line with an empty text", { ...asked, line: { text: "", cites: [1] } }],
      ["a line of 2,001 characters", { ...asked, line: { text: "t".repeat(2_001), cites: [1] } }],
      ["a line that does not say what it cites", { ...asked, line: { text: asked.line.text } }],
      ["a line that cites nothing", { ...asked, line: { ...asked.line, cites: [] } }],
      ["a line that cites excerpt 0", { ...asked, line: { ...asked.line, cites: [0] } }],
      ["a line that cites excerpt 9", { ...asked, line: { ...asked.line, cites: [9] } }],
      ["a line that cites half an excerpt", { ...asked, line: { ...asked.line, cites: [1.5] } }],
      ["a line that cites an excerpt by its mark", { ...asked, line: { ...asked.line, cites: ["E1"] } }],
      ["a line with nine cites", { ...asked, line: { ...asked.line, cites: [1, 2, 3, 4, 5, 6, 7, 8, 1] } }],
      ["a line with an unknown member", { ...asked, line: { ...asked.line, kind: "headline" } }],
      ["no pack", { ...asked, pack: undefined }],
      ["an empty pack", { ...asked, pack: [] }],
      ["a pack of nine entries", { ...asked, pack: Array.from({ length: 9 }, () => entry) }],
      ["one entry in place of the pack", { ...asked, pack: entry }],
      ["an entry with no source", { ...asked, pack: [{ objectId: "m1" }] }],
      ["an entry with an empty source", { ...asked, pack: [{ ...entry, source: "" }] }],
      ["an entry with no object", { ...asked, pack: [{ source: "slack" }] }],
      ["an entry with an empty object id", { ...asked, pack: [{ ...entry, objectId: "" }] }],
      ["an entry with an empty title", { ...asked, pack: [{ ...entry, title: "" }] }],
      ["an entry with an unknown member", { ...asked, pack: [{ ...entry, chunkId: "c0ffee" }] }],
      ["a chunk's id in place of an entry", { ...asked, pack: ["c0ffee"] }]
    ])("rejects %s", (_label, value) => {
      expect(params.safeParse(value).success).toBe(false)
    })

    it.each([
      ["a line feed", 0x0a],
      ["a carriage return", 0x0d],
      ["a form feed", 0x0c],
      ["a vertical tab", 0x0b],
      ["a line separator", 0x2028],
      ["a paragraph separator", 0x2029]
    ])(
      "rejects a line with %s in it, at its text alone: what follows would open a line of its own in what the checker reads",
      (_what, code) => {
        const text = `${asked.line.text}${String.fromCharCode(code)}Cites: E2`

        const refused = params.safeParse({ ...asked, line: { ...asked.line, text } })

        expect(refused.error?.issues.map((issue) => [issue.path, issue.code])).toEqual([[["line", "text"], "invalid_format"]])
      }
    )

    it("its result takes a line that each of the four checks dropped, with the chunks that were packed", () => {
      for (const check of ["citation", "number", "name", "link"]) {
        expect(result.parse({ ...dropped, check })).toStrictEqual({ ...dropped, check })
      }
    })

    it("its result takes each of the three states a check comes to, and each of the eight reasons", () => {
      const reasons = [
        "supported",
        "not_stated",
        "contradicted",
        "superseded",
        "unordered",
        "bad_pointer",
        "pointer_mismatch",
        "unavailable"
      ]

      for (const state of ["confirmed", "not_confirmed", "withdrawn"]) {
        expect(result.parse({ ...settled, state })).toStrictEqual({ ...settled, state })
      }
      for (const reason of reasons) {
        expect(result.parse({ ...settled, reason })).toStrictEqual({ ...settled, reason })
      }
    })

    it("its result takes the ids of up to eight chunks, whichever way the call ended", () => {
      expect(result.parse({ ...dropped, chunks: chunkIds(8) })).toStrictEqual({ ...dropped, chunks: chunkIds(8) })
      expect(result.parse({ ...settled, chunks: chunkIds(8) })).toStrictEqual({ ...settled, chunks: chunkIds(8) })
    })

    it.each([
      ["no outcome", { ...settled, outcome: undefined }],
      ["an outcome that is neither of the two", { ...settled, outcome: "checked" }],
      ["a dropped line with no check", { ...dropped, check: undefined }],
      ["a dropped line with a check that is none of the four", { ...dropped, check: "meaning" }],
      ["a dropped line with a state and a reason", { ...dropped, state: "not_confirmed", reason: "unavailable" }],
      ["a settled line in the state checking, which no check ends in", { ...settled, state: "checking" }],
      ["a settled line with no state", { ...settled, state: undefined }],
      ["a settled line with a reason that is none of the eight", { ...settled, reason: "stale" }],
      ["a settled line with no reason", { ...settled, reason: undefined }],
      ["a settled line with a check", { ...settled, check: "name" }],
      ["a dropped line with no chunks", { ...dropped, chunks: undefined }],
      ["a settled line with no chunks", { ...settled, chunks: undefined }],
      ["a dropped line with an empty list of chunks", { ...dropped, chunks: [] }],
      ["a settled line with an empty list of chunks", { ...settled, chunks: [] }],
      ["a dropped line with nine chunks", { ...dropped, chunks: chunkIds(9) }],
      ["a settled line with nine chunks", { ...settled, chunks: chunkIds(9) }],
      ["a chunk named by nothing", { ...settled, chunks: [""] }],
      ["a chunk's text in place of its id", { ...settled, chunks: [{ text: "The rollout starts on Monday." }] }]
    ])("its result rejects %s", (_label, value) => {
      expect(result.safeParse(value).success).toBe(false)
    })
  })

  describe("dev.extractUnit", () => {
    const { params, result } = METHODS["dev.extractUnit"]
    const asked = SAMPLES["dev.extractUnit"].params
    const read = READ_UNIT
    const [decided, dated] = read.passed

    it("takes an account, a source and an object, each named by one character or more", () => {
      expect(params.parse({ accountId: "a", source: "s", objectId: "o" })).toStrictEqual({ accountId: "a", source: "s", objectId: "o" })
    })

    it.each([
      ["no account", { ...asked, accountId: undefined }],
      ["an empty account id", { ...asked, accountId: "" }],
      ["no source", { ...asked, source: undefined }],
      ["an empty source", { ...asked, source: "" }],
      ["no object", { ...asked, objectId: undefined }],
      ["an empty object id", { ...asked, objectId: "" }],
      ["an object id that is not a string", { ...asked, objectId: ["m-quoll-count"] }],
      ["the unit's key beside the object: a unit is named by an object it holds", { ...asked, unitKey: "thread:m-quoll-count" }],
      ["a flag to read the unit again: it is read again whatever its state", { ...asked, again: true }]
    ])("rejects %s", (_label, value) => {
      expect(params.safeParse(value).success).toBe(false)
    })

    it("counts what it dropped under each check made in code, and no other, in the order the checks are made", () => {
      const [reading] = result.options

      expect(Object.keys(reading.shape.dropped.shape)).toEqual([...EXTRACTION_DROP_REASONS])
    })

    it("its result takes a reading that passed nothing, and a passed statement of each speech act and predicate a claim is made of", () => {
      const nothing = { ...read, proposed: 0, passed: [], stored: 0, dropped: { ...read.dropped, quote: 0, speech_act: 0 } }
      const acts = ["states", "decides", "commits", "reports"].map((speechAct) => ({ ...dated, speechAct }))
      const predicates = ["owner", "status", "due_date"].map((predicate) => ({ ...dated, predicate }))

      expect(result.parse(nothing)).toStrictEqual(nothing)
      expect(result.parse({ ...read, passed: [...acts, ...predicates] })).toStrictEqual({ ...read, passed: [...acts, ...predicates] })
    })

    it("its result takes each way a call can end with nothing read", () => {
      const ended = [
        ...["unreadable", "refused", "bad_request"].map((why) => ({ outcome: "unanswered", why })),
        ...["gone", "not_read", "direct_message", "too_long", "no_model", "being_removed", "superseded"].map((why) => ({
          outcome: "skipped",
          why
        }))
      ]

      for (const outcome of ended) expect(result.parse(outcome)).toStrictEqual(outcome)
    })

    it.each([
      ["no outcome", { ...read, outcome: undefined }],
      ["an outcome that is none of the three", { ...read, outcome: "stored" }],
      ["a reading that does not say how many statements the model listed", { ...read, proposed: undefined }],
      ["a reading that does not say how many claims it stored", { ...read, stored: undefined }],
      ["a negative count", { ...read, stored: -1 }],
      ["a reading with the ids of its claims in place of their number", { ...read, stored: ["made-up-claim"] }],
      ["a reading with no counts of what it dropped", { ...read, dropped: undefined }],
      ["a reading that does not count one of the checks", { ...read, dropped: { ...read.dropped, duplicate: undefined } }],
      ["a reading that counts a check there is not", { ...read, dropped: { ...read.dropped, meaning: 0 } }],
      ["a statement on line 0", { ...read, passed: [{ ...dated, line: 0 }] }],
      ["a statement on half a line", { ...read, passed: [{ ...dated, line: 1.5 }] }],
      ["a statement that proposes, which makes no claim", { ...read, passed: [{ ...decided, speechAct: "proposes" }] }],
      ["a statement of a predicate the timeline does not keep", { ...read, passed: [{ ...dated, predicate: "title" }] }],
      ["a statement on an item named by nothing", { ...read, passed: [{ ...dated, subject: "" }] }],
      ["a statement with no subject", { ...read, passed: [{ ...dated, subject: undefined }] }],
      ["a statement with its quote", { ...read, passed: [{ ...dated, quote: "due on the 21st" }] }],
      ["a reading that names its derivation", { ...read, derivationId: "made-up-derivation" }],
      ["an unanswered call with no reason", { outcome: "unanswered" }],
      ["an unanswered call with a reason that is a skip's", { outcome: "unanswered", why: "no_model" }],
      ["a skip with no reason", { outcome: "skipped" }],
      ["a skip of a unit already read, which a call never meets: it reads the unit again", { outcome: "skipped", why: "already_read" }],
      ["a skip with counts", { outcome: "skipped", why: "gone", proposed: 0 }]
    ])("its result rejects %s", (_label, value) => {
      expect(result.safeParse(value).success).toBe(false)
    })
  })

  describe("dev.judgeDecisions", () => {
    const { params, result } = METHODS["dev.judgeDecisions"]
    const asked = SAMPLES["dev.judgeDecisions"].params
    const { older, newer } = asked
    const judged = SAMPLES["dev.judgeDecisions"].result

    it("takes a question of 1 to 300 characters, and a line of 1 to 2,000 characters on each side", () => {
      const shortest = { question: "?", older: { ...older, line: "5" }, newer: { ...newer, line: "3" } }
      const longest = {
        question: "q".repeat(300),
        older: { ...older, line: "o".repeat(2_000) },
        newer: { ...newer, line: "n".repeat(2_000) }
      }

      expect(params.parse(shortest)).toStrictEqual(shortest)
      expect(params.parse(longest)).toStrictEqual(longest)
    })

    it("takes a day of the calendar on each side, a leap day among them", () => {
      const leap = { ...asked, older: { ...older, day: "2024-02-29" }, newer: { ...newer, day: "2024-03-01" } }

      expect(params.parse(leap)).toStrictEqual(leap)
    })

    it.each([
      ["no question", { ...asked, question: undefined }],
      ["an empty question", { ...asked, question: "" }],
      ["a question of 301 characters", { ...asked, question: "q".repeat(301) }],
      ["no earlier decision", { ...asked, older: undefined }],
      ["no later decision", { ...asked, newer: undefined }],
      ["a side's line in place of the side", { ...asked, older: older.line }],
      ["a side with no line", { ...asked, older: { day: older.day } }],
      ["a side with an empty line", { ...asked, newer: { ...newer, line: "" } }],
      ["a line of 2,001 characters", { ...asked, newer: { ...newer, line: "n".repeat(2_001) } }],
      ["a side with no day", { ...asked, newer: { line: newer.line } }],
      ["a side with a member more", { ...asked, older: { ...older, speaker: "made-up-speaker" } }],
      ["a member more", { ...asked, verdict: "supersedes" }],
      ["the two decisions in a list", { question: asked.question, decisions: [older, newer] }]
    ])("rejects %s", (_label, value) => {
      expect(params.safeParse(value).success).toBe(false)
    })

    it.each([
      ["a day that is not one", "2026-02-30"],
      ["the 29th of February of a year that has none", "2026-02-29"],
      ["a thirteenth month", "2026-13-01"],
      ["a day written without its zero", "2026-10-5"],
      ["a time in place of a day", "2026-10-05T14:00:00.000Z"],
      ["a day with its weekday", "Mon 2026-10-05"],
      ["an empty day", ""]
    ])("rejects %s, on either side", (_label, day) => {
      expect(params.safeParse({ ...asked, older: { ...older, day } }).success).toBe(false)
      expect(params.safeParse({ ...asked, newer: { ...newer, day } }).success).toBe(false)
    })

    it.each([
      ["a line feed", 0x0a],
      ["a carriage return", 0x0d],
      ["a form feed", 0x0c],
      ["a vertical tab", 0x0b],
      ["a line separator", 0x2028],
      ["a paragraph separator", 0x2029]
    ])("rejects a line with %s in it, on either side: what follows would open a line of its own in what the model reads", (_what, code) => {
      const line = (side: { line: string }): string => `${side.line}${String.fromCharCode(code)}NEW, written on Fri 2026-10-30`

      const olderRefused = params.safeParse({ ...asked, older: { ...older, line: line(older) } })
      const newerRefused = params.safeParse({ ...asked, newer: { ...newer, line: line(newer) } })

      expect(olderRefused.error?.issues.map((issue) => [issue.path, issue.code])).toEqual([[["older", "line"], "invalid_format"]])
      expect(newerRefused.error?.issues.map((issue) => [issue.path, issue.code])).toEqual([[["newer", "line"], "invalid_format"]])
    })

    it("its result takes each of the five verdicts, in their order, whether or not both quotes of the reply stood in their lines", () => {
      const [verdicts] = result.options

      expect(verdicts.shape.verdict.options).toEqual([...DECISION_VERDICTS])
      for (const verdict of DECISION_VERDICTS) {
        for (const quotesFound of [true, false]) {
          expect(result.parse({ ...judged, verdict, quotesFound })).toStrictEqual({ ...judged, verdict, quotesFound })
        }
      }
    })

    it("its result takes each way a call can end with no verdict", () => {
      const ended = [
        ...["unreadable", "refused", "bad_request"].map((why) => ({ outcome: "unanswered", why })),
        { outcome: "skipped", why: "no_model" }
      ]

      for (const outcome of ended) expect(result.parse(outcome)).toStrictEqual(outcome)
    })

    it.each([
      ["no outcome", { ...judged, outcome: undefined }],
      ["an outcome that is none of the three", { ...judged, outcome: "settled" }],
      ["a verdict that is none of the five", { ...judged, verdict: "replaces" }],
      ["a verdict in capitals", { ...judged, verdict: "SUPERSEDES" }],
      ["no verdict", { ...judged, verdict: undefined }],
      ["a verdict that does not say whether its quotes stood", { ...judged, quotesFound: undefined }],
      ["a verdict that says so in a word", { ...judged, quotesFound: "true" }],
      ["a verdict with a quote of the reply", { ...judged, newQuote: "counted on Thursdays" }],
      ["a verdict with the reply's basis", { ...judged, basis: "The later decision moves the day." }],
      ["an unanswered call with no reason", { outcome: "unanswered" }],
      ["an unanswered call with a reason that is a skip's", { outcome: "unanswered", why: "no_model" }],
      ["an unanswered call with a verdict", { outcome: "unanswered", why: "refused", verdict: "same" }],
      ["a skip with no reason", { outcome: "skipped" }],
      ["a skip with a reason that is an unanswered call's", { outcome: "skipped", why: "refused" }],
      ["a skip for a reason no pair is skipped for", { outcome: "skipped", why: "gone" }]
    ])("its result rejects %s", (_label, value) => {
      expect(result.safeParse(value).success).toBe(false)
    })
  })

  describe("dev.listUnits", () => {
    const { params, result } = METHODS["dev.listUnits"]
    const listed = SAMPLES["dev.listUnits"].result
    const [unit] = listed.units

    it("takes an account named by one character or more, and its result takes an account with no unit", () => {
      expect(params.parse({ accountId: "a" })).toStrictEqual({ accountId: "a" })
      expect(result.parse({ units: [] })).toStrictEqual({ units: [] })
    })

    it.each([
      ["no account", {}],
      ["an empty account id", { accountId: "" }],
      ["a kind of unit to list: every kind the reading reads is listed", { accountId: "fixture-small", kinds: ["thread"] }]
    ])("rejects %s", (_label, value) => {
      expect(params.safeParse(value).success).toBe(false)
    })

    it.each([
      ["no units", {}],
      ["a unit named by its key", { units: [{ ...unit, unitKey: "thread:m-quoll-count" }] }],
      ["a unit with no object", { units: [{ ...unit, objectId: undefined }] }],
      ["a unit with an empty source", { units: [{ ...unit, source: "" }] }],
      ["a unit with its time: each is named as dev.extractUnit takes it", { units: [{ ...unit, ts: TIME }] }]
    ])("its result rejects %s", (_label, value) => {
      expect(result.safeParse(value).success).toBe(false)
    })
  })

  describe("dev.packEvidence", () => {
    const { params, result } = METHODS["dev.packEvidence"]
    const asked = SAMPLES["dev.packEvidence"].params
    const [hit] = asked.hits

    it("takes no hit, and as many as search.query answers", () => {
      const many = { ...asked, hits: Array.from({ length: 50 }, (_, index) => ({ chunkId: `c${index}`, legs: ["vector"] })) }

      expect(params.parse({ ...asked, hits: [] })).toStrictEqual({ ...asked, hits: [] })
      expect(params.parse(many)).toStrictEqual(many)
    })

    it.each([
      ["marks of replaced decisions switched off", { replacedDecisionMarks: false }],
      ["open proposals in decisions' records switched off", { spokenInRecords: false }],
      ["both switched on", { replacedDecisionMarks: true, spokenInRecords: true }],
      ["both switched off", { replacedDecisionMarks: false, spokenInRecords: false }]
    ])("takes %s, each left to the core where the call does not say", (_label, switches) => {
      expect(params.parse({ ...asked, ...switches })).toStrictEqual({ ...asked, ...switches })
    })

    it.each([1, 8, 11, 12])("takes room for %i excerpts, or leaves the fast path's own to the core", (mostExcerpts) => {
      expect(params.parse({ ...asked, mostExcerpts })).toStrictEqual({ ...asked, mostExcerpts })
    })

    it.each([
      ["no hits", { legs: asked.legs }],
      ["more hits than search.query answers", { ...asked, hits: Array.from({ length: 51 }, () => hit) }],
      ["a hit named by nothing", { ...asked, hits: [{ ...hit, chunkId: "" }] }],
      ["a hit's id alone", { ...asked, hits: ["c0ffee"] }],
      ["a hit found by no leg", { ...asked, hits: [{ ...hit, legs: [] }] }],
      ["a hit found by a leg the search does not have", { ...asked, hits: [{ ...hit, legs: ["title"] }] }],
      ["a hit with its title", { ...asked, hits: [{ ...hit, title: "#quolls" }] }],
      ["no word of how the legs ended", { hits: asked.hits }],
      ["a leg that ended in a way no leg ends", { ...asked, legs: { ...asked.legs, vector: "slow" } }],
      ["the question beside the hits: the pack does not read it", { ...asked, question: "When are the quolls counted?" }],
      ["a switch of marks written as a word", { ...asked, replacedDecisionMarks: "false" }],
      ["a switch of open proposals left null", { ...asked, spokenInRecords: null }],
      ["room for no excerpt", { ...asked, mostExcerpts: 0 }],
      ["room for more excerpts than a search of the fast path finds hits", { ...asked, mostExcerpts: 13 }],
      ["room for part of an excerpt", { ...asked, mostExcerpts: 10.5 }],
      ["room written as a word", { ...asked, mostExcerpts: "11" }]
    ])("rejects %s", (_label, value) => {
      expect(params.safeParse(value).success).toBe(false)
    })

    it("its result takes an empty pack, and each kind of excerpt and each reason a hit is not packed", () => {
      const empty = { ...PACKED, excerpts: [], dropped: [] }
      const kinds = (["hit", "item_record", "topic_record"] as const).map((kind, index) => ({ ...PACKED_HIT, n: index + 1, kind }))
      const reasons = (["changed", "source_stale", "nothing_found", "no_room"] as const).map((why) => ({ chunkId: "decaf", why }))

      expect(result.parse(empty)).toStrictEqual(empty)
      expect(result.parse({ ...PACKED, excerpts: kinds, dropped: reasons })).toStrictEqual({ ...PACKED, excerpts: kinds, dropped: reasons })
    })

    it("its result takes twelve excerpts, as a pack given room for them holds", () => {
      const twelve = { ...PACKED, excerpts: Array.from({ length: 12 }, (_, index) => ({ ...PACKED_HIT, n: index + 1 })) }

      expect(result.parse(twelve)).toStrictEqual(twelve)
    })

    it.each([
      ["no evidence block", { ...PACKED, evidence: undefined }],
      ["no word of what was dropped", { ...PACKED, dropped: undefined }],
      ["thirteen excerpts", { ...PACKED, excerpts: Array.from({ length: 13 }, () => PACKED_HIT) }],
      ["an excerpt numbered 0", { ...PACKED, excerpts: [{ ...PACKED_HIT, n: 0 }] }],
      ["an excerpt numbered 13", { ...PACKED, excerpts: [{ ...PACKED_HIT, n: 13 }] }],
      ["an excerpt of a kind no pack holds", { ...PACKED, excerpts: [{ ...PACKED_HIT, kind: "brief" }] }],
      ["an excerpt cited as no chunk", { ...PACKED, excerpts: [{ ...PACKED_HIT, chunkId: "" }] }],
      ["an excerpt with no marks, not even none", { ...PACKED, excerpts: [{ ...PACKED_HIT, marks: undefined }] }],
      ["an excerpt that does not say whether it was cut", { ...PACKED, excerpts: [{ ...PACKED_HIT, cut: undefined }] }],
      ["a dropped hit with no reason", { ...PACKED, dropped: [{ chunkId: "decaf" }] }],
      ["a dropped hit for a reason the fast path has none of", { ...PACKED, dropped: [{ chunkId: "decaf", why: "duplicate" }] }]
    ])("its result rejects %s", (_label, value) => {
      expect(result.safeParse(value).success).toBe(false)
    })
  })

  describe("dev.rankEvidence", () => {
    const { params, result } = METHODS["dev.rankEvidence"]
    const asked = SAMPLES["dev.rankEvidence"].params
    const hundred = Array.from({ length: 100 }, (_, index) => ({ ...RANKED_HIT, chunkId: `c${index}`, rank: index + 1 }))

    it("takes a question as long as answer.ask takes", () => {
      expect(params.parse({ question: "q".repeat(2_000) })).toStrictEqual({ question: "q".repeat(2_000) })
    })

    it.each([
      ["no question", {}],
      ["a question of nothing but spaces", { question: "   " }],
      ["a question longer than answer.ask takes", { question: "q".repeat(2_001) }],
      ["a limit of its own: the ranking's is the fast path's", { ...asked, limit: 10 }]
    ])("rejects %s", (_label, value) => {
      expect(params.safeParse(value).success).toBe(false)
    })

    it("its result takes no hits, and a hundred, each shown", () => {
      const none = { ...RANKED, hits: [], shown: [], opened: 0, stale: 0 }
      const full = { ...RANKED, hits: hundred, shown: hundred.map((hit) => hit.chunkId) }

      expect(result.parse(none)).toStrictEqual(none)
      expect(result.parse(full)).toStrictEqual(full)
    })

    it.each([
      ["a hundred and one hits", { ...RANKED, hits: [...hundred, { ...RANKED_HIT, rank: 100 }] }],
      ["a hit placed 0th", { ...RANKED, hits: [{ ...RANKED_HIT, rank: 0 }] }],
      ["a hit placed 101st", { ...RANKED, hits: [{ ...RANKED_HIT, rank: 101 }] }],
      ["a hit found by no leg", { ...RANKED, hits: [{ ...RANKED_HIT, found: [] }] }],
      ["a hit found by a leg the ranking does not have", { ...RANKED, hits: [{ ...RANKED_HIT, found: ["vector"] }] }],
      ["a hit that does not say whether it settles something", { ...RANKED, hits: [{ ...RANKED_HIT, settled: undefined }] }],
      ["a hit that does not say whether it is reserved", { ...RANKED, hits: [{ ...RANKED_HIT, reserved: undefined }] }],
      ["a hit with its text", { ...RANKED, hits: [{ ...RANKED_HIT, text: "Count the quolls." }] }],
      ["a hundred and one chunks shown", { ...RANKED, shown: Array.from({ length: 101 }, (_, index) => `c${index}`) }],
      ["a chunk shown as nothing", { ...RANKED, shown: [""] }],
      ["fewer than no chunks opened", { ...RANKED, opened: -1 }],
      ["a time before it began", { ...RANKED, rankMs: -1 }],
      ["no word of how the legs ended", { ...RANKED, legs: undefined }]
    ])("its result rejects %s", (_label, value) => {
      expect(result.safeParse(value).success).toBe(false)
    })
  })

  describe("dev.deepAnswer", () => {
    const { params, result } = METHODS["dev.deepAnswer"]
    const asked = SAMPLES["dev.deepAnswer"].params
    const nothing = { ...DEEP_ANSWER, lines: [], citations: [], trail: [] }

    it.each([[["search"]], [["read"]], [["timeline"]], [["timeline", "search", "read"]]])("takes the tools %j", (tools) => {
      expect(params.parse({ ...asked, tools })).toStrictEqual({ ...asked, tools })
    })

    it.each([
      ["no tool", { ...asked, tools: [] }],
      ["one tool twice", { ...asked, tools: ["search", "search"] }],
      ["a tool no deeper search has", { ...asked, tools: ["browse"] }],
      ["no tools named", { question: asked.question }],
      ["no question", { tools: asked.tools }],
      ["a question of nothing but spaces", { ...asked, question: "   " }],
      ["a question longer than answer.ask takes", { ...asked, question: "q".repeat(2_001) }],
      ["a meeting to ask it in", { ...asked, meetingId: "01JE0MEETING" }]
    ])("rejects %s", (_label, value) => {
      expect(params.safeParse(value).success).toBe(false)
    })

    it("its result takes every end a deeper search run at once comes to", () => {
      const ended = [
        { ...DEEP_ANSWER, state: "partial" },
        { ...DEEP_ANSWER, state: "conflicting" },
        { ...nothing, state: "not_recorded", reason: "deep_unavailable", calls: [] },
        { ...nothing, state: "not_recorded", reason: "limit_reached" },
        ...(["not_configured", "rate_limited", "provider_error"] as const).map((error) => ({ ...nothing, state: "failed", error }))
      ]

      for (const answer of ended) expect(result.parse(answer)).toStrictEqual(answer)
    })

    it.each([
      ["an answer cancelled, which a run at once never is", { ...DEEP_ANSWER, state: "cancelled" }],
      ["a failure of the core's own, which is refused as an error of the call", { ...nothing, state: "failed", error: "internal" }],
      ["a failure of a core that died, which it then never told", { ...nothing, state: "failed", error: "interrupted" }],
      ["no word of the calls it made", { ...DEEP_ANSWER, calls: undefined }],
      ["a call with no role", { ...DEEP_ANSWER, calls: [{ ...METERED[0], role: "" }] }],
      ["a call that used fewer than no tokens", { ...DEEP_ANSWER, calls: [{ ...METERED[0], outputTokens: -1 }] }],
      ["a call that cost less than nothing", { ...DEEP_ANSWER, calls: [{ ...METERED[0], costUsd: -0.01 }] }],
      ["a call that carries what it was asked", { ...DEEP_ANSWER, calls: [{ ...METERED[0], prompt: "When?" }] }],
      ["no time", { ...DEEP_ANSWER, ms: undefined }],
      ["a time before it began", { ...DEEP_ANSWER, ms: -1 }],
      ["no steps, which are none for a run that called no tool", { ...DEEP_ANSWER, trail: undefined }]
    ])("its result rejects %s", (_label, value) => {
      expect(result.safeParse(value).success).toBe(false)
    })
  })

  describe("dev.answerCalls", () => {
    const { params, result } = METHODS["dev.answerCalls"]

    it("its result takes no call, for an answer that called no model", () => {
      expect(result.parse({ calls: [] })).toStrictEqual({ calls: [] })
    })

    it.each([
      ["no answer", {}],
      ["an answer named by nothing", { answerId: "" }]
    ])("rejects %s", (_label, value) => {
      expect(params.safeParse(value).success).toBe(false)
    })

    it.each([
      ["a call with no model", { calls: [{ ...METERED[0], model: undefined }] }],
      ["a call without its cost, which is null when its price is not known", { calls: [{ ...METERED[0], costUsd: undefined }] }],
      ["a call that used part of a token", { calls: [{ ...METERED[0], inputTokens: 4_200.5 }] }]
    ])("its result rejects %s", (_label, value) => {
      expect(result.safeParse(value).success).toBe(false)
    })
  })

  describe("session.start", () => {
    const { params, result } = METHODS["session.start"]

    it("takes the source alone, and then starts a meeting of its own that is kept and has no title", () => {
      expect(params.parse({ source: "audio" })).toStrictEqual({ source: "audio", keep: true })
      expect(params.parse({ source: "transcript" })).toStrictEqual({ source: "transcript", keep: true })
    })

    it("takes a title of 1 to 200 characters, a meeting that is not kept, and a meeting to carry on in", () => {
      const whole = { title: "t".repeat(200), keep: false, source: "audio", continues: "made-up-meeting" }

      expect(params.parse(whole)).toStrictEqual(whole)
      expect(params.parse({ title: "t", source: "audio" })).toStrictEqual({ title: "t", source: "audio", keep: true })
    })

    it("takes the calendar event whose cue was clicked, named by its account and its id there", () => {
      const clicked = { source: "audio", keep: true, event: { accountId: "a".repeat(100), eventId: "e".repeat(1_024) } }

      expect(params.parse(clicked)).toStrictEqual(clicked)
    })

    it.each([
      ["no source", {}],
      ["a source that is neither audio nor a transcript", { source: "video" }],
      ["a title of 201 characters", { source: "audio", title: "t".repeat(201) }],
      ["an empty title: a meeting with none is given none", { source: "audio", title: "" }],
      ["a title that is not a string", { source: "audio", title: ["Cutover check-in"] }],
      ["null in place of a title", { source: "audio", title: null }],
      ["a word in place of the flag that says whether to keep the meeting", { source: "audio", keep: "no" }],
      ["an empty id of the meeting to carry on in", { source: "audio", continues: "" }],
      ["an id of 101 characters", { source: "audio", continues: "m".repeat(101) }],
      ["a key for speech-to-text: a key is the core's to hold", { source: "audio", apiKey: "made-up-key" }],
      ["an event without its account", { source: "audio", event: { eventId: "made-up-event-ledger" } }],
      ["an event with an empty id", { source: "audio", event: { accountId: "made-up-account", eventId: "" } }],
      ["an event's title, which the core reads from its own rows", { source: "audio", event: { ...CALENDAR_MEETING } }],
      ["null in place of an event: a start that clicked no cue names none", { source: "audio", event: null }]
    ])("rejects %s", (_label, value) => {
      expect(params.safeParse(value).success).toBe(false)
    })

    it.each([
      ["a result without its meeting", {}],
      ["a meeting that is not named by a string", { meetingId: 7 }]
    ])("its result rejects %s", (_label, value) => {
      expect(result.safeParse(value).success).toBe(false)
    })
  })

  describe("session.finish", () => {
    const { result } = METHODS["session.finish"]

    it("answers with the meeting and how many lines it held, which is none for a meeting nobody spoke in", () => {
      expect(result.parse({ meetingId: "made-up-meeting", lines: 0 })).toStrictEqual({ meetingId: "made-up-meeting", lines: 0 })
    })

    it.each([
      ["a result without its meeting", { lines: 14 }],
      ["a result that does not say how many lines there were", { meetingId: "made-up-meeting" }],
      ["a negative number of lines", { meetingId: "made-up-meeting", lines: -1 }],
      ["the lines themselves in place of their number", { meetingId: "made-up-meeting", lines: [LINE] }]
    ])("its result rejects %s", (_label, value) => {
      expect(result.safeParse(value).success).toBe(false)
    })
  })

  describe("session.get", () => {
    const { result } = METHODS["session.get"]

    it.each(["idle", "starting", "live", "paused", "finishing"] as const)("answers with a session that is %s", (state) => {
      const meetingId = state === "idle" ? null : "made-up-meeting"

      expect(result.parse({ state, meetingId })).toStrictEqual({ state, meetingId })
    })

    it.each([
      ["a state the session never has", { state: "recording", meetingId: "made-up-meeting" }],
      ["a result that does not say where the session stands", { meetingId: "made-up-meeting" }],
      ["a result without its meeting, which is null for a session that is idle", { state: "idle" }]
    ])("its result rejects %s", (_label, value) => {
      expect(result.safeParse(value).success).toBe(false)
    })
  })

  describe("session.transcriptEvent", () => {
    const { params } = METHODS["session.transcriptEvent"]

    it("takes words in progress and a finished line, on either channel, with a text of up to 10,000 characters", () => {
      for (const kind of ["partial", "final"] as const) {
        for (const channel of ["microphone", "system"] as const) {
          expect(params.parse({ ...SAID, kind, channel })).toStrictEqual({ ...SAID, kind, channel })
        }
      }
      expect(params.safeParse({ ...SAID, text: "w".repeat(10_000) }).success).toBe(true)
    })

    it("takes the end of a turn, which carries no words and says when in its end time", () => {
      const turnEnd = { kind: "turnEnd", channel: "system", text: "", startMs: 18_900, endMs: 18_900 }

      expect(params.parse(turnEnd)).toStrictEqual(turnEnd)
    })

    it("takes a line that begins with the meeting, and one that ends at the moment it begins", () => {
      expect(params.safeParse({ ...SAID, startMs: 0, endMs: 0 }).success).toBe(true)
      expect(params.safeParse({ ...SAID, startMs: 15_300, endMs: 15_300 }).success).toBe(true)
    })

    it("takes a time up to a day into the session, which is the longest a session's own clock runs", () => {
      expect(MAX_SESSION_MS).toBe(24 * 60 * 60 * 1000)
      expect(params.safeParse({ ...SAID, startMs: MAX_SESSION_MS, endMs: MAX_SESSION_MS }).success).toBe(true)
    })

    it.each([
      ["a kind of event there is none of", { ...SAID, kind: "word" }],
      ["no kind", { ...SAID, kind: undefined }],
      ["a channel that is neither of the two", { ...SAID, channel: "them" }],
      ["no channel", { ...SAID, channel: undefined }],
      ["no text", { ...SAID, text: undefined }],
      ["a text of 10,001 characters", { ...SAID, text: "w".repeat(10_001) }],
      ["a text that is a list of words", { ...SAID, text: ["So", "are", "we"] }],
      ["no start time", { ...SAID, startMs: undefined }],
      ["no end time", { ...SAID, endMs: undefined }],
      ["a line that ends before it begins", { ...SAID, startMs: 18_900, endMs: 15_300 }],
      ["a time before the meeting began", { ...SAID, startMs: -1 }],
      ["a time between two milliseconds", { ...SAID, endMs: 18_900.5 }],
      ["a time that is no number", { ...SAID, endMs: Number.NaN }],
      ["a time without end", { ...SAID, endMs: Number.POSITIVE_INFINITY }],
      ["a line that ends more than a day into the session", { ...SAID, endMs: MAX_SESSION_MS + 1 }],
      ["a line that begins more than a day into the session", { ...SAID, startMs: MAX_SESSION_MS + 1, endMs: MAX_SESSION_MS + 2 }],
      ["a time near the largest a number holds exactly", { ...SAID, endMs: Number.MAX_SAFE_INTEGER }],
      ["a time written as a string", { ...SAID, startMs: "15300" }],
      ["a time in seconds beside the milliseconds", { ...SAID, startSeconds: 15.3 }],
      ["the moment it was sent at, which is a recording's to know", { ...SAID, atMs: 19_000 }]
    ])("rejects %s", (_label, value) => {
      expect(params.safeParse(value).success).toBe(false)
    })
  })

  describe("meetings.list", () => {
    const { params, result } = METHODS["meetings.list"]

    it("takes nothing at all, and then asks for the fifty newest meetings", () => {
      expect(params.parse({})).toStrictEqual({ limit: 50 })
    })

    it("takes a limit of 1 to 200, and a time before which the meetings began", () => {
      expect(params.parse({ limit: 1 })).toStrictEqual({ limit: 1 })
      expect(params.parse({ limit: 200, before: TIME })).toStrictEqual({ limit: 200, before: TIME })
    })

    it.each([
      ["a limit of 0", { limit: 0 }],
      ["a limit of 201", { limit: 201 }],
      ["a fractional limit", { limit: 2.5 }],
      ["a limit written as a string", { limit: "5" }],
      ["a time without its milliseconds", { before: "2026-03-02T09:00:00Z" }],
      ["a date alone", { before: "2026-03-02" }],
      ["the id of a meeting in place of the time", { before: "made-up-meeting" }]
    ])("rejects %s", (_label, value) => {
      expect(params.safeParse(value).success).toBe(false)
    })

    it("accepts a result with no meetings, and a meeting of each status", () => {
      const meetings = (["live", "paused", "finished", "interrupted"] as const).map((status) => ({ ...MEETING, status }))

      expect(result.parse({ meetings: [] })).toStrictEqual({ meetings: [] })
      expect(result.parse({ meetings })).toStrictEqual({ meetings })
    })

    it.each([
      ["a list in place of the object that holds the meetings", [MEETING]],
      ["a meeting without its id", { meetings: [{ ...MEETING, meetingId: undefined }] }],
      ["a meeting without its title, which is null when it has none", { meetings: [{ ...MEETING, title: undefined }] }],
      ["a meeting whose start is not a time", { meetings: [{ ...MEETING, startedAt: "this morning" }] }],
      ["a meeting without its end, which is null while it runs", { meetings: [{ ...MEETING, endedAt: undefined }] }],
      ["a meeting whose status is none of the four", { meetings: [{ ...MEETING, status: "recording" }] }],
      ["a meeting that does not say whether it is kept", { meetings: [{ ...MEETING, keep: undefined }] }],
      ["a meeting with a negative number of lines", { meetings: [{ ...MEETING, lines: -1 }] }],
      ["a meeting with its lines in place of their number", { meetings: [{ ...MEETING, lines: [LINE] }] }],
      ["a meeting with an unknown key", { meetings: [{ ...MEETING, calendarEventId: "made-up-event" }] }]
    ])("its result rejects %s", (_label, value) => {
      expect(result.safeParse(value).success).toBe(false)
    })
  })

  describe.each(["meetings.get", "meetings.delete"] as const)("%s", (method) => {
    it.each([
      ["no meeting", {}],
      ["an empty id", { meetingId: "" }],
      ["an id of 101 characters", { meetingId: "m".repeat(101) }],
      ["an id that is not a string", { meetingId: 7 }],
      ["a list of ids", { meetingId: ["made-up-meeting"] }]
    ])("rejects %s", (_label, value) => {
      expect(METHODS[method].params.safeParse(value).success).toBe(false)
    })
  })

  describe("meetings.get", () => {
    const { result } = METHODS["meetings.get"]
    const GOT = SAMPLES["meetings.get"].result

    it("accepts a meeting nobody spoke in", () => {
      const silent = { meeting: { ...MEETING, lines: 0 }, lines: [] }

      expect(result.parse(silent)).toStrictEqual(silent)
    })

    it.each([
      ["the lines without their meeting", { lines: GOT.lines }],
      ["the meeting without its lines", { meeting: MEETING }],
      ["a line numbered 0", { ...GOT, lines: [{ ...LINE, seq: 0 }] }],
      ["a line on a channel that is neither of the two", { ...GOT, lines: [{ ...LINE, channel: "them" }] }],
      ["a line that begins before the meeting does", { ...GOT, lines: [{ ...LINE, startMs: -1 }] }],
      ["a line that does not say whether it is an echo", { ...GOT, lines: [{ ...LINE, echo: undefined }] }],
      ["a line without its text", { ...GOT, lines: [{ ...LINE, text: undefined }] }],
      ["a line with an unknown key", { ...GOT, lines: [{ ...LINE, speaker: "Ines Calder" }] }]
    ])("its result rejects %s", (_label, value) => {
      expect(result.safeParse(value).success).toBe(false)
    })
  })

  describe("suggestion.get", () => {
    const { result } = METHODS["suggestion.get"]

    it("takes no chip, and chips that are paused", () => {
      const paused = { chip: null, paused: true }

      expect(result.parse(paused)).toStrictEqual(paused)
    })

    it.each([
      ["a chip with no line heard", { chip: { answerId: CHIP.answerId, meetingId: CHIP.meetingId }, paused: false }],
      ["a chip whose line heard is empty", { chip: { ...CHIP, heard: "" }, paused: false }],
      ["a chip with a member too many: the answer it offers", { chip: { ...CHIP, text: "The rollout starts on Monday." }, paused: false }],
      ["a chip whose answer is named by nothing", { chip: { ...CHIP, answerId: "" }, paused: false }],
      ["a chip with no meeting", { chip: { answerId: CHIP.answerId, heard: CHIP.heard }, paused: false }],
      ["the line heard in place of the chip", { chip: CHIP.heard, paused: false }],
      ["no word on whether chips are paused", { chip: null }],
      ["a word in place of the flag", { chip: null, paused: "yes" }]
    ])("its result rejects %s", (_label, value) => {
      expect(result.safeParse(value).success).toBe(false)
    })
  })

  describe.each(["suggestion.open", "suggestion.dismiss"] as const)("%s", (method) => {
    it.each([
      ["no answer", {}],
      ["an empty id", { answerId: "" }],
      ["an id that is not a string", { answerId: 7 }],
      ["the line heard beside the answer", { answerId: CHIP.answerId, heard: CHIP.heard }]
    ])("rejects %s", (_label, value) => {
      expect(METHODS[method].params.safeParse(value).success).toBe(false)
    })
  })

  describe("calendar.events", () => {
    const { result } = METHODS["calendar.events"]

    it("takes no cue, no match and nothing to choose, as while both of the calendar's switches are off", () => {
      const nothing = { cue: null, match: null, candidates: [] }

      expect(result.parse(nothing)).toStrictEqual(nothing)
    })

    it.each([
      ["a cue whose start is no time", { cue: { ...CALENDAR_MEETING, startsAt: "tomorrow at three" }, match: null, candidates: [] }],
      ["a match whose end is a date alone", { cue: null, match: { ...CALENDAR_MEETING, endsAt: "2026-03-09" }, candidates: [] }],
      [
        "a cue with a member more: who is invited, which the toolbar never shows",
        { cue: { ...CALENDAR_MEETING, attendees: ["maya@example.com"] }, match: null, candidates: [] }
      ],
      ["a cue with no title", { cue: { ...CALENDAR_MEETING, title: undefined }, match: null, candidates: [] }],
      ["no word on the match, which is null when there is none", { cue: null, candidates: [] }],
      ["one meeting in place of a list of them", { cue: null, match: null, candidates: CALENDAR_MEETING }]
    ])("its result rejects %s", (_label, value) => {
      expect(result.safeParse(value).success).toBe(false)
    })
  })

  describe("calendar.match", () => {
    const { params } = METHODS["calendar.match"]

    it("takes no event, and an event named by an account id of up to 100 characters and an id there of up to 1,024", () => {
      const longest = { event: { accountId: "a".repeat(100), eventId: "e".repeat(1_024) } }

      expect(params.parse({ event: null })).toStrictEqual({ event: null })
      expect(params.parse(longest)).toStrictEqual(longest)
    })

    it.each([
      ["no word on the event, which is null for none", {}],
      ["an event id of 1,025 characters", { event: { accountId: "made-up-account", eventId: "e".repeat(1_025) } }],
      ["an empty event id", { event: { accountId: "made-up-account", eventId: "" } }],
      ["an account id of 101 characters", { event: { accountId: "a".repeat(101), eventId: "made-up-event-ledger" } }],
      ["an event with a member more: its title, which the core reads from its own rows", { event: { ...CALENDAR_MEETING } }],
      ["an event id that is not a string", { event: { accountId: "made-up-account", eventId: 7 } }]
    ])("rejects %s", (_label, value) => {
      expect(params.safeParse(value).success).toBe(false)
    })
  })

  describe("audit.sends", () => {
    const { params, result } = METHODS["audit.sends"]
    const SENT = SAMPLES["audit.sends"].result
    const [CALLS] = SENT.models
    const [STREAMS] = SENT.speech

    it("takes a result of nothing sent", () => {
      expect(result.parse({ models: [], speech: [] })).toStrictEqual({ models: [], speech: [] })
    })

    it.each([
      ["no time to count from", {}],
      ["a time without its milliseconds", { since: "2026-03-02T09:00:00Z" }],
      ["a date alone", { since: "2026-03-02" }],
      ["a limit, which only the reads take", { since: TIME, limit: 5 }]
    ])("rejects %s", (_label, value) => {
      expect(params.safeParse(value).success).toBe(false)
    })

    it.each([
      ["calls without their provider", { ...SENT, models: [{ ...CALLS, provider: undefined }] }],
      ["calls without the count of those that failed", { ...SENT, models: [{ ...CALLS, failed: undefined }] }],
      ["a fractional count of calls", { ...SENT, models: [{ ...CALLS, calls: 1.5 }] }],
      ["calls with what they cost, which Usage says", { ...SENT, models: [{ ...CALLS, costUsd: 0.04 }] }],
      ["calls whose last is not a time", { ...SENT, models: [{ ...CALLS, lastAt: "yesterday" }] }],
      ["streams of a channel no meeting has", { ...SENT, speech: [{ ...STREAMS, channel: "both" }] }],
      ["the terms a stream was sent in place of their count", { ...SENT, speech: [{ ...STREAMS, keyterms: ["Tallybrook"] }] }],
      ["a negative length of audio", { ...SENT, speech: [{ ...STREAMS, audioMs: -1 }] }],
      ["no streams, which are an empty list when none was opened", { models: SENT.models }]
    ])("its result rejects %s", (_label, value) => {
      expect(result.safeParse(value).success).toBe(false)
    })
  })

  describe("audit.reads", () => {
    const { params, result } = METHODS["audit.reads"]
    const READS = SAMPLES["audit.reads"].result
    const [READ] = READS.reads

    it("takes no limit, which the core then chooses, and a limit of 1 to 200", () => {
      for (const value of [{ since: TIME }, { since: TIME, limit: 1 }, { since: TIME, limit: 200 }]) {
        expect(params.parse(value)).toStrictEqual(value)
      }
    })

    it.each([
      ["a limit of 0", { since: TIME, limit: 0 }],
      ["a limit of 201", { since: TIME, limit: 201 }],
      ["a fractional limit", { since: TIME, limit: 2.5 }],
      ["a limit written as a string", { since: TIME, limit: "5" }],
      ["no time to read from", { limit: 5 }],
      ["a time without its milliseconds", { since: "2026-03-02T09:00:00Z" }]
    ])("rejects %s", (_label, value) => {
      expect(params.safeParse(value).success).toBe(false)
    })

    it("takes a result of no read, and a read whose every excerpt is gone", () => {
      const gone = { reads: [{ ...READ, excerpts: [{ source: null, title: null }] }] }

      expect(result.parse({ reads: [] })).toStrictEqual({ reads: [] })
      expect(result.parse(gone)).toStrictEqual(gone)
    })

    it.each([
      ["a read without who read", { reads: [{ ...READ, actor: undefined }] }],
      ["a read without its question, which is null when no answer is kept for it", { reads: [{ ...READ, question: undefined }] }],
      ["a read whose time is a date alone", { reads: [{ ...READ, at: "2026-03-02" }] }],
      ["a negative count of reads", { reads: [{ ...READ, reads: -1 }] }],
      ["an excerpt with its text", { reads: [{ ...READ, excerpts: [{ source: "linear", title: "ENG-101", text: "Theo owns it." }] }] }],
      ["an excerpt without its title, which is null when it is gone", { reads: [{ ...READ, excerpts: [{ source: "linear" }] }] }],
      ["an excerpt by its chunk's id in place of its source and title", { reads: [{ ...READ, excerpts: ["made-up-chunk"] }] }]
    ])("its result rejects %s", (_label, value) => {
      expect(result.safeParse(value).success).toBe(false)
    })
  })

  it.each(METHOD_NAMES)("isMethodName knows %s", (name) => {
    expect(isMethodName(name)).toBe(true)
  })

  it.each([
    "",
    "nope",
    "Health",
    "core.status",
    "session",
    "session.state",
    "meetings",
    "toString",
    "constructor",
    "__proto__",
    "hasOwnProperty"
  ])("isMethodName does not know %j", (name) => {
    expect(isMethodName(name)).toBe(false)
  })

  it("gives every method its own parameter and result types", () => {
    expectTypeOf<MethodName>().toEqualTypeOf<
      | "hello"
      | "health"
      | "shutdown"
      | "system.resumed"
      | "doctor.run"
      | "doctor.checkStore"
      | "diagnostics.report"
      | "events.subscribe"
      | "events.unsubscribe"
      | "secrets.set"
      | "secrets.status"
      | "settings.get"
      | "settings.update"
      | "settings.set"
      | "models.list"
      | "search.query"
      | "search.open"
      | "sources.list"
      | "sources.connect"
      | "sources.setSecret"
      | "sources.check"
      | "sources.configure"
      | "sources.pause"
      | "sources.resume"
      | "sources.syncNow"
      | "sources.sweepNow"
      | "sources.confirmSweep"
      | "sources.remove"
      | "sources.replaceCredential"
      | "facts.get"
      | (typeof PEOPLE_METHODS)[number]
      | "answer.ask"
      | "answer.cancel"
      | "answer.feedback"
      | "answer.get"
      | "usage.summary"
      | "usage.budget"
      | "index.rebuild"
      | "facts.rebuild"
      | (typeof SESSION_METHODS)[number]
      | "session.transcriptEvent"
      | (typeof MEETINGS_METHODS)[number]
      | (typeof SUGGESTION_METHODS)[number]
      | "calendar.events"
      | "calendar.match"
      | "audit.sends"
      | "audit.reads"
      | "dev.seed"
      | "dev.embedQuestion"
      | "dev.checkLine"
      | "dev.extractUnit"
      | "dev.judgeDecisions"
      | "dev.listUnits"
      | "dev.packEvidence"
      | "dev.rankEvidence"
      | "dev.deepAnswer"
      | "dev.answerCalls"
    >()
    expectTypeOf<MethodParams<"hello">>().toEqualTypeOf<{ client: string; protocolVersion: number }>()
    expectTypeOf<MethodResult<"hello">>().toEqualTypeOf<{
      protocolVersion: number
      coreVersion: string
      capabilities: string[]
      pid: number
    }>()
    expectTypeOf<MethodParams<"health">>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<MethodResult<"health">>().toEqualTypeOf<{
      status: "ok" | "degraded"
      coreVersion: string
      uptimeMs: number
      schemaVersion: number
      vectorSearch: boolean
      eventLoopDelayMs: { p50: number; p99: number }
      jobs: { pending: number; running: number; failed: number }
      sttProvider: "assemblyai" | "deepgram" | null
      session: SessionState
      models: { answer: boolean; embedding: boolean }
      vectors: { embedded: number; waiting: number }
      notes: { read: number; waiting: number; failing: number; failure: string | null; unembedded: number }
      backups: { newestAt: string | null; owed: boolean; failed: boolean; secondFolder: "none" | "current" | "behind" | "unreachable" }
    }>()
    expectTypeOf<MethodParams<"shutdown">>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<MethodResult<"shutdown">>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<MethodParams<"system.resumed">>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<MethodResult<"system.resumed">>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<MethodParams<"events.subscribe">>().toEqualTypeOf<{ topics: EventName[] }>()
    expectTypeOf<MethodResult<"events.unsubscribe">>().toEqualTypeOf<{ topics: EventName[] }>()
  })

  it("gives the doctor's methods their own parameter and result types, and the codes of each kind of check as types of their own", () => {
    expectTypeOf<MethodParams<"doctor.run">>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<MethodResult<"doctor.run">>().toEqualTypeOf<{ checks: DoctorCheck[] }>()
    expectTypeOf<MethodParams<"doctor.checkStore">>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<MethodResult<"doctor.checkStore">>().toEqualTypeOf<{ check: DoctorCheck }>()
    expectTypeOf<DoctorCheck>().toEqualTypeOf<{
      id: string
      status: "ok" | "warn" | "fail" | "unknown"
      code: string
      fields: Record<string, string | number | boolean | null>
    }>()
    expectTypeOf<DoctorCodes>().toEqualTypeOf<{
      readonly store: "store_ok" | "store_checked" | "store_damaged" | "meeting_live"
      readonly vectors: "vectors_ok" | "vectors_off" | "no_embedding_model"
      readonly clock: "clock_ok" | "clock_off" | "clock_wrong" | "no_server_time"
      readonly key:
        | "key_ok"
        | "key_rejected"
        | "key_restricted"
        | "key_not_listed"
        | "rate_limited"
        | "no_reply"
        | "unavailable"
        | "not_configured"
        | "check_failed"
        | "meeting_live"
      readonly source:
        | "source_ok"
        | "key_rejected"
        | "key_restricted"
        | "rate_limited"
        | "no_reply"
        | "unavailable"
        | "no_credential"
        | "other_identity"
        | "check_failed"
    }>()
  })

  it("gives the diagnostics report no parameter, and a result of counts, sizes, times, codes and names: no setting's text", () => {
    type Spread = { p50: number; p95: number }

    expectTypeOf<MethodParams<"diagnostics.report">>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<MethodResult<"diagnostics.report">>().toEqualTypeOf<{
      store: { schemaVersion: number; databaseBytes: number; logBytes: number; freePages: number; rows: Record<string, number> }
      jobs: {
        kind: string
        status: "pending" | "running" | "failed"
        count: number
        oldestRunAt: string | null
        errors: Record<string, number>
      }[]
      accounts: {
        name: string
        source: string
        status: "connected" | "paused" | "error" | "disconnected"
        managed: boolean
        configured: boolean
        streams: number
        events: number
        chunks: number
        setAside: number
        lastOkAt: string | null
        lastError: string | null
        limitedUntil: string | null
        checkedAt: string | null
        checkProblem: "auth_failed" | "forbidden" | null
        checkError: string | null
      }[]
      settings: {
        roles: Settings["models.roles"]
        embedding: Settings["models.embedding"]
        sttProvider: "assemblyai" | "deepgram" | null
        keyterms: boolean
        ownTerms: number
        blockedTerms: number
        withdraw: boolean
        notesLength: number
        endpoints: { models: string[]; stt: string[]; sources: string[] }
      }
      modelCalls: {
        day: string
        role: string
        provider: string
        model: string
        outcome: "ok" | "error" | "cancelled" | "timeout" | "stalled"
        errorCode: string | null
        calls: number
        firstTokenMs: Spread | null
        totalMs: Spread
      }[]
      speech: {
        day: string
        provider: string
        channel: MeetingChannel
        streams: number
        openMs: number
        audioMs: number
        keyterms: number
      }[]
      vectors: { model: string; dimensions: number; embedded: number; waiting: number } | null
      hosts: string[]
      otherHosts: number
      knownHosts: string[]
    }>()
  })

  it("gives the secrets methods their own parameter and result types, none of which returns a key", () => {
    expectTypeOf<MethodParams<"secrets.set">>().toEqualTypeOf<{ name: SecretName; value: string | null }>()
    expectTypeOf<MethodResult<"secrets.set">>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<MethodParams<"secrets.status">>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<MethodResult<"secrets.status">>().toEqualTypeOf<{ secrets: { name: SecretName; set: boolean }[] }>()
  })

  it("gives the settings methods their own parameter and result types", () => {
    expectTypeOf<MethodParams<"settings.get">>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<MethodResult<"settings.get">>().toEqualTypeOf<{ settings: Settings }>()
    expectTypeOf<MethodParams<"settings.update">>().toEqualTypeOf<{ changes: Pick<SettingChanges, WindowSettingKey> }>()
    expectTypeOf<MethodResult<"settings.update">>().toEqualTypeOf<{ settings: Settings }>()
    expectTypeOf<MethodParams<"settings.set">>().toEqualTypeOf<{ changes: SettingChanges }>()
    expectTypeOf<MethodResult<"settings.set">>().toEqualTypeOf<{ settings: Settings }>()
  })

  it("gives the method that lists a provider's models its own parameter and result types", () => {
    expectTypeOf<MethodParams<"models.list">>().toEqualTypeOf<{ provider: "openai" | "anthropic" }>()
    expectTypeOf<MethodResult<"models.list">>().toEqualTypeOf<{
      models: { id: string; name: string; kind: "answer" | "embedding" | "other"; deprecated: boolean; priced: boolean }[]
    }>()
  })

  it("gives the session and meetings methods their own parameter and result types", () => {
    type Meeting = {
      meetingId: string
      title: string | null
      startedAt: string
      endedAt: string | null
      status: "live" | "paused" | "finished" | "interrupted"
      keep: boolean
      lines: number
    }

    expectTypeOf<MethodParams<"session.start">>().toEqualTypeOf<{
      source: "audio" | "transcript"
      title?: string | undefined
      keep?: boolean | undefined
      continues?: string | undefined
      event?: { accountId: string; eventId: string } | undefined
    }>()
    expectTypeOf<MethodResult<"session.start">>().toEqualTypeOf<{ meetingId: string }>()
    expectTypeOf<MethodParams<"session.pause" | "session.resume" | "session.discard">>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<MethodResult<"session.pause" | "session.resume" | "session.discard">>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<MethodResult<"session.finish">>().toEqualTypeOf<{ meetingId: string; lines: number }>()
    expectTypeOf<MethodResult<"session.get">>().toEqualTypeOf<{ state: SessionState; meetingId: string | null }>()
    expectTypeOf<MethodParams<"session.transcriptEvent">>().toEqualTypeOf<{
      kind: "partial" | "final" | "turnEnd"
      channel: MeetingChannel
      text: string
      startMs: number
      endMs: number
    }>()
    expectTypeOf<MethodResult<"session.transcriptEvent">>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<MethodParams<"meetings.list">>().toEqualTypeOf<{ limit?: number | undefined; before?: string | undefined }>()
    expectTypeOf<MethodResult<"meetings.list">>().toEqualTypeOf<{ meetings: Meeting[] }>()
    expectTypeOf<MethodParams<"meetings.get">>().toEqualTypeOf<{ meetingId: string }>()
    expectTypeOf<MethodResult<"meetings.get">>().toEqualTypeOf<{
      meeting: Meeting
      lines: { seq: number; channel: MeetingChannel; startMs: number; endMs: number; text: string; echo: boolean }[]
    }>()
    expectTypeOf<MethodParams<"meetings.delete">>().toEqualTypeOf<{ meetingId: string }>()
    expectTypeOf<MethodResult<"meetings.delete">>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<MethodParams<"audit.sends">>().toEqualTypeOf<{ since: string }>()
    expectTypeOf<MethodResult<"audit.sends">>().toEqualTypeOf<{
      models: { provider: string; role: string; calls: number; failed: number; lastAt: string }[]
      speech: { provider: string; channel: MeetingChannel; streams: number; audioMs: number; keyterms: number; lastAt: string }[]
    }>()
    expectTypeOf<MethodParams<"audit.reads">>().toEqualTypeOf<{ since: string; limit?: number | undefined }>()
    expectTypeOf<MethodResult<"audit.reads">>().toEqualTypeOf<{
      reads: {
        at: string
        actor: string
        purposeRef: string | null
        question: string | null
        reads: number
        excerpts: { source: string | null; title: string | null }[]
      }[]
    }>()
    type CalendarMeeting = { accountId: string; eventId: string; title: string; startsAt: string; endsAt: string }
    expectTypeOf<MethodParams<"calendar.events">>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<MethodResult<"calendar.events">>().toEqualTypeOf<{
      cue: CalendarMeeting | null
      match: CalendarMeeting | null
      candidates: CalendarMeeting[]
    }>()
    expectTypeOf<MethodParams<"calendar.match">>().toEqualTypeOf<{ event: { accountId: string; eventId: string } | null }>()
    expectTypeOf<MethodResult<"calendar.match">>().toEqualTypeOf<Record<string, never>>()
  })

  it("gives the methods of the chip their own parameter and result types", () => {
    expectTypeOf<MethodParams<"suggestion.get">>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<MethodResult<"suggestion.get">>().toEqualTypeOf<{
      chip: { answerId: string; meetingId: string; heard: string } | null
      paused: boolean
    }>()
    expectTypeOf<MethodParams<"suggestion.open" | "suggestion.dismiss">>().toEqualTypeOf<{ answerId: string }>()
    expectTypeOf<MethodResult<"suggestion.open" | "suggestion.dismiss">>().toEqualTypeOf<Record<string, never>>()
  })

  it("gives the search and source methods their own parameter and result types", () => {
    expectTypeOf<MethodParams<"search.query">>().toEqualTypeOf<{
      query: string
      limit?: number | undefined
      sources?: string[] | undefined
      since?: string | undefined
      until?: string | undefined
      legs?: ("exact" | "keyword" | "vector")[] | undefined
    }>()
    expectTypeOf<MethodResult<"search.query">>().toEqualTypeOf<{
      hits: {
        chunkId: string
        source: string
        unitKind: string
        title: string
        snippet: string
        url: string | null
        ts: string
        visibility: "public" | "private" | "dm"
        score: number
        legs: ("exact" | "keyword" | "vector")[]
      }[]
      legs: { exact: LegStatus; keyword: LegStatus; vector: LegStatus }
    }>()
    expectTypeOf<MethodParams<"search.open">>().toEqualTypeOf<{ chunkId: string }>()
    expectTypeOf<MethodResult<"search.open">["spans"]>().toEqualTypeOf<
      { objectId: string; start: number; end: number; current: boolean }[]
    >()
    expectTypeOf<MethodParams<"sources.list">>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<MethodResult<"sources.list">["accounts"][number]>().toEqualTypeOf<{
      accountId: string
      source: string
      label: string
      status: "connected" | "paused" | "error"
      managed: boolean
      configured: boolean
      containers: string[]
      since: string | null
      identity: { ref: string; name: string } | null
      checking: boolean
      check: {
        at: string
        error: string | null
        answer: {
          problem: "auth_failed" | "forbidden" | null
          missing: string[]
          containers: { id: string; name: string; visibility: "public" | "private" | "dm" }[]
          expiresAt: string | null
        } | null
      } | null
      secrets: { slot: string; held: boolean }[]
      candidate: { offerId: string; state: "checking" | "accepted" | "refused"; problem: string | null } | null
      streams: {
        stream: string
        lastOkAt: string | null
        lastError: string | null
        lagMs: number | null
        nextRunAt: string | null
        limitedUntil: string | null
        setAside: number | null
        sweepHeld: { at: string; missing: number; of: number } | null
        sweepFailed: { at: string; error: string } | null
      }[]
      events: number
      chunks: number
      failures: number
    }>()
    expectTypeOf<MethodParams<"sources.connect">>().toEqualTypeOf<{ source: SourceName; label?: string | undefined; options?: unknown }>()
    expectTypeOf<MethodResult<"sources.connect">>().toEqualTypeOf<{ accountId: string }>()
    expectTypeOf<MethodParams<"sources.setSecret">>().toEqualTypeOf<{ accountId: string; slot: SourceSecretSlot; value: string }>()
    expectTypeOf<MethodResult<"sources.setSecret">>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<MethodParams<"sources.check">>().toEqualTypeOf<{ accountId: string }>()
    expectTypeOf<MethodResult<"sources.check">>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<MethodParams<"sources.configure">>().toEqualTypeOf<{ accountId: string; containers: string[]; since: string | null }>()
    expectTypeOf<MethodResult<"sources.configure">>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<
      MethodParams<"sources.pause" | "sources.resume" | "sources.syncNow" | "sources.sweepNow" | "sources.remove">
    >().toEqualTypeOf<{
      accountId: string
    }>()
    expectTypeOf<
      MethodResult<"sources.pause" | "sources.resume" | "sources.syncNow" | "sources.sweepNow" | "sources.remove">
    >().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<MethodParams<"sources.confirmSweep">>().toEqualTypeOf<{ accountId: string; stream: string; at: string }>()
    expectTypeOf<MethodResult<"sources.confirmSweep">>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<MethodParams<"sources.replaceCredential">>().toEqualTypeOf<{
      accountId: string
      secrets: Partial<Record<SourceSecretSlot, string>>
    }>()
    expectTypeOf<MethodResult<"sources.replaceCredential">>().toEqualTypeOf<{ offerId: string }>()
    expectTypeOf<MethodParams<"index.rebuild">>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<MethodResult<"index.rebuild">>().toEqualTypeOf<{
      accounts: { accountId: string; units: number; chunks: number; failed: number }[]
    }>()
    expectTypeOf<MethodParams<"facts.rebuild">>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<MethodResult<"facts.rebuild">>().toEqualTypeOf<{
      items: number
      itemsReplaced: number
      itemsOwed: number
      keysChangedByItems: number
      keys: number
      keysRewritten: number
      versionsRetracted: number
      versionsInserted: number
      versionsRelinked: number
      failed: number
    }>()
    expectTypeOf<MethodParams<"dev.seed">>().toEqualTypeOf<{ path: string }>()
    expectTypeOf<MethodResult<"dev.seed">>().toEqualTypeOf<{
      accountId: string
      streams: number
      events: number
      chunks: number
      rejected: number
      heldBack: number
    }>()
    expectTypeOf<MethodParams<"dev.embedQuestion">>().toEqualTypeOf<{ text: string }>()
    expectTypeOf<MethodResult<"dev.embedQuestion">>().toEqualTypeOf<{ model: string; dimensions: number; ms: number }>()
  })

  it("gives the method that reads the fact timeline its own parameter and result types", () => {
    interface Stretch {
      status: "asserted" | "proposed" | "disputed"
      valueKind: "none" | "identity" | "category" | "date" | "text"
      valueKey: string
      text: string
      category: string | null
      validFrom: string
      validTo: string | null
      basis: "recorded" | "created" | "observed" | "stated" | "said"
    }

    expectTypeOf<MethodParams<"facts.get">>().toEqualTypeOf<{ key: string }>()
    expectTypeOf<MethodResult<"facts.get">>().toEqualTypeOf<{
      subject: {
        id: string
        type: "issue" | "pull_request" | "document" | "project" | "repository" | "channel" | "topic"
        label: string
        source: string | null
      } | null
      facts: { predicate: string; single: boolean; current: Stretch[]; replaced: Stretch | null; history: Stretch[] }[]
    }>()
  })

  it("gives the people methods their own parameter and result types", () => {
    interface Identity {
      identityId: string
      source: string
      name: string | null
      handle: string | null
    }
    interface Person {
      personId: string
      name: string | null
      identities: Identity[]
    }

    expectTypeOf<MethodParams<"people.list">>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<MethodResult<"people.list">>().toEqualTypeOf<{
      suggestions: { person: Person; into: Person }[]
      merges: { decision: number; at: string; identity: Identity; into: Person }[]
    }>()
    expectTypeOf<MethodParams<"people.merge">>().toEqualTypeOf<{ personId: string; intoPersonId: string }>()
    expectTypeOf<MethodResult<"people.merge">>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<MethodParams<"people.undo">>().toEqualTypeOf<{ decision: number }>()
    expectTypeOf<MethodResult<"people.undo">>().toEqualTypeOf<Record<string, never>>()
  })

  it("gives the answer and usage methods their own parameter and result types", () => {
    expectTypeOf<MethodParams<"answer.ask">>().toEqualTypeOf<{
      question?: string | undefined
      meetingId?: string | undefined
      image?: { mediaType: "image/png" | "image/jpeg"; base64: string } | undefined
      again?: string | undefined
    }>()
    expectTypeOf<MethodResult<"answer.ask">>().toEqualTypeOf<{ answerId: string }>()
    expectTypeOf<MethodParams<"answer.cancel">>().toEqualTypeOf<{ answerId: string }>()
    expectTypeOf<MethodResult<"answer.cancel">>().toEqualTypeOf<{ cancelled: boolean }>()
    expectTypeOf<MethodParams<"answer.feedback">>().toEqualTypeOf<{ answerId: string; verdict: "right" | "wrong" }>()
    expectTypeOf<MethodResult<"answer.feedback">>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<MethodParams<"answer.get">>().toEqualTypeOf<{ answerId: string }>()
    expectTypeOf<MethodResult<"answer.get">>().toEqualTypeOf<{
      answerId: string
      askedAt: string
      question: string
      state: "running" | "cited" | "partial" | "conflicting" | "not_recorded" | "failed" | "cancelled"
      reason:
        | "nothing_found"
        | "source_stale"
        | "model_said_so"
        | "needs_deep_search"
        | "unsupported"
        | "deep_unavailable"
        | "limit_reached"
        | null
      error: "not_configured" | "rate_limited" | "provider_error" | "internal" | "interrupted" | null
      lines: {
        n: number
        kind: "headline" | "bullet"
        text: string
        citations: number[]
        screenOnly: boolean
        general: boolean
        meeting: boolean
        state: "checking" | "confirmed" | "not_confirmed" | "withdrawn"
        reason:
          | "supported"
          | "not_stated"
          | "contradicted"
          | "superseded"
          | "unordered"
          | "bad_pointer"
          | "pointer_mismatch"
          | "unavailable"
          | "other_withdrawn"
          | "record"
          | null
        confirmed: boolean
      }[]
      citations: { n: number; chunkId: string; source: string }[]
      timings: {
        retrievalMs: number | null
        firstTextMs: number | null
        firstLineMs: number | null
        firstConfirmedMs: number | null
        totalMs: number
      } | null
      verdict: "right" | "wrong" | null
      trail: { round: number; tool: "search" | "read" | "timeline"; say: string; found: number }[]
    }>()
    expectTypeOf<MethodParams<"usage.summary">>().toEqualTypeOf<{ since?: string | undefined }>()
    expectTypeOf<MethodResult<"usage.summary">["usage"][number]>().toEqualTypeOf<{
      day: string
      role: string
      calls: number
      inputTokens: number
      cachedTokens: number
      outputTokens: number
      costUsd: number | null
    }>()
    expectTypeOf<MethodResult<"usage.summary">["speech"][number]>().toEqualTypeOf<{
      day: string
      provider: string
      streams: number
      openMs: number
      audioMs: number
      costUsd: number | null
    }>()
    expectTypeOf<MethodParams<"usage.budget">>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<MethodResult<"usage.budget">>().toEqualTypeOf<{
      capUsd: number
      unpromptedUsd: number
      unpricedCalls: number
      askedUsd: number
      speechUsd: number
      paused: "over_cap" | "unpriced_model" | null
    }>()
  })

  it("gives the method that puts a line to the checker its own parameter and result types", () => {
    expectTypeOf<MethodParams<"dev.checkLine">>().toEqualTypeOf<{
      question: string
      line: { text: string; cites: number[] }
      pack: { source: string; objectId: string; title?: string | undefined }[]
    }>()
    expectTypeOf<MethodResult<"dev.checkLine">>().toEqualTypeOf<
      | { outcome: "dropped"; check: "citation" | "number" | "name" | "link"; chunks: string[] }
      | {
          outcome: "settled"
          state: "confirmed" | "not_confirmed" | "withdrawn"
          reason:
            "supported" | "not_stated" | "contradicted" | "superseded" | "unordered" | "bad_pointer" | "pointer_mismatch" | "unavailable"
          chunks: string[]
        }
    >()
  })

  it("gives the method that puts a unit to the extraction model its own parameter and result types", () => {
    expectTypeOf<MethodParams<"dev.extractUnit">>().toEqualTypeOf<{ accountId: string; source: string; objectId: string }>()
    expectTypeOf<MethodResult<"dev.extractUnit">>().toEqualTypeOf<
      | {
          outcome: "read"
          proposed: number
          passed: {
            line: number
            speechAct: "states" | "decides" | "commits" | "reports"
            subject: string | null
            predicate: "owner" | "status" | "due_date" | "decision"
            value: string
          }[]
          stored: number
          dropped: Record<ExtractionDropReason, number>
        }
      | { outcome: "unanswered"; why: "unreadable" | "refused" | "bad_request" }
      | {
          outcome: "skipped"
          why: "gone" | "not_read" | "direct_message" | "too_long" | "no_model" | "being_removed" | "superseded"
        }
    >()
    expectTypeOf<MethodParams<"dev.judgeDecisions">>().toEqualTypeOf<{
      question: string
      older: { line: string; day: string }
      newer: { line: string; day: string }
    }>()
    expectTypeOf<MethodResult<"dev.judgeDecisions">>().toEqualTypeOf<
      | { outcome: "judged"; verdict: DecisionVerdict; quotesFound: boolean }
      | { outcome: "unanswered"; why: "unreadable" | "refused" | "bad_request" }
      | { outcome: "skipped"; why: "no_model" }
    >()
  })
})
