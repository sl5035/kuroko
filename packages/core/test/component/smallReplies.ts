import type { ExtractedStatement } from "../../src/ingest/extractPrompt"

/** A unit of the small workspace that is read for claims, by an object it holds, and what the model lists of it. */
export interface WrittenReply {
  source: string
  objectId: string
  statements: ExtractedStatement[]
}

// Every field of a statement in the order the schema gives them, so that a statement listed keeps it; none of them said.
const UNSAID: ExtractedStatement = {
  line: 0,
  quote: "",
  basis: "",
  speech_act: "states",
  subject: "",
  new_topic: "",
  predicate: "decision",
  value: "",
  person: "",
  date_phrase: "",
  date_iso: "",
  since_phrase: "",
  since_iso: "",
  replaces: ""
}

/** A statement as a model lists one, in the schema's order, with "" for every field not given. */
function listed(fields: Partial<ExtractedStatement>): ExtractedStatement {
  return { ...UNSAID, ...fields }
}

/**
 * What a careful model lists of each unit of the small workspace that is read, written by hand from the units' own lines with the
 * statements the checks must drop, until a recording of a model's replies to these units, made with a key, takes their place.
 */
export const SMALL_REPLIES: readonly WrittenReply[] = [
  // The kickoff, which names ENG-101: its lead and its target date, as the tracker held them then.
  {
    source: "slack",
    objectId: "message:C01/1790847900.000000",
    statements: [
      listed({
        line: 1,
        quote: "Maya is leading it",
        basis: "The kickoff names Maya as the lead of ENG-101.",
        subject: "S1",
        predicate: "owner",
        value: "Maya"
      }),
      listed({
        line: 1,
        quote: "The target is Nov 14",
        basis: "The kickoff sets ENG-101's target date.",
        subject: "S1",
        predicate: "due_date",
        value: "Nov 14",
        date_phrase: "Nov 14",
        date_iso: "2026-11-14"
      })
    ]
  },
  { source: "slack", objectId: "message:C01/1790849400.000000", statements: [] },
  { source: "slack", objectId: "message:C01/1791210000.000000", statements: [] },
  { source: "slack", objectId: "message:C01/1791564000.000000", statements: [] },
  // The hand-over, alone in its stretch of the channel: it names no item it is about.
  {
    source: "slack",
    objectId: "message:C01/1791626820.000000",
    statements: [
      listed({ line: 1, quote: "Theo's got it from here", basis: "Maya hands the work over to Theo.", predicate: "owner", value: "Theo" })
    ]
  },
  { source: "slack", objectId: "message:C01/1791798000.000000", statements: [] },
  {
    source: "slack",
    objectId: "message:C01/1792078500.000000",
    statements: [
      listed({
        line: 1,
        quote: "dual-write now runs for two weeks before cutover",
        basis: "Theo says how long dual-write runs before the cutover now.",
        subject: "new",
        new_topic: "How long does dual-write run before cutover?",
        value: "Dual-write runs for two weeks before cutover."
      })
    ]
  },
  { source: "slack", objectId: "message:C01/1792492500.000000", statements: [] },
  { source: "slack", objectId: "message:C01/1793099100.000000", statements: [] },
  // The thread on webhook retries: the question, a proposal nobody took up, and the decision.
  {
    source: "slack",
    objectId: "message:C01/1793196000.000000",
    statements: [
      listed({
        line: 1,
        quote: "Should the cap be lower?",
        basis: "Theo asks whether the cap on webhook retries should be lower.",
        speech_act: "asks",
        subject: "new",
        new_topic: "Should the cap on webhook retries be lower?",
        value: "Lower the cap on webhook retries."
      }),
      listed({
        line: 4,
        quote: "I'd go lower",
        basis: "Sam suggests a lower cap.",
        speech_act: "proposes",
        subject: "new",
        new_topic: "Should the cap on webhook retries be lower?",
        value: "Cap webhook retries lower."
      }),
      listed({
        line: 5,
        quote: "Decision: cap webhook retries at 3",
        basis: "Jonas settles the cap on webhook retries at 3.",
        speech_act: "decides",
        subject: "new",
        new_topic: "What are webhook retries capped at?",
        value: "Cap webhook retries at 3."
      })
    ]
  },
  {
    source: "slack",
    objectId: "message:C01/1793613000.000000",
    statements: [
      listed({ line: 1, quote: "#214 is merged", basis: "Theo says #214 is merged.", subject: "S1", predicate: "status", value: "merged" })
    ]
  },
  // The status line, which names ENG-101.
  {
    source: "slack",
    objectId: "message:C01/1793700300.000000",
    statements: [
      listed({
        line: 1,
        quote: "ENG-101 status: in review",
        basis: "Theo says ENG-101 is in review.",
        subject: "S1",
        predicate: "status",
        value: "in review"
      })
    ]
  },
  { source: "slack", objectId: "message:C02/1791278400.000000", statements: [] },
  { source: "slack", objectId: "message:C02/1791372600.000000", statements: [] },
  { source: "slack", objectId: "message:C02/1792659900.000000", statements: [] },
  { source: "slack", objectId: "message:C02/1793376300.000000", statements: [] },
  { source: "slack", objectId: "message:C02/1793962800.000000", statements: [] },
  // The design document's newest version, a paragraph to a line.
  {
    source: "gdrive",
    objectId: "document:billing-migration-design",
    statements: [
      listed({
        line: 5,
        quote: "Dual-write runs for two weeks before cutover.",
        basis: "The design sets how long dual-write runs before the cutover.",
        speech_act: "decides",
        subject: "new",
        new_topic: "How long does dual-write run before cutover?",
        value: "Dual-write runs for two weeks before cutover."
      }),
      listed({
        line: 7,
        quote: "Webhook retries are capped at 5",
        basis: "The design caps webhook retries at 5.",
        speech_act: "decides",
        subject: "new",
        new_topic: "What are webhook retries capped at?",
        value: "Webhook retries are capped at 5."
      })
    ]
  },
  { source: "linear", objectId: "project:00000000-0000-4000-8000-000000000301", statements: [] },
  { source: "github", objectId: "comment:review-one-transaction", statements: [] },
  { source: "github", objectId: "comment:review-idempotency-key", statements: [] },
  { source: "github", objectId: "comment:review-both-fixed", statements: [] },
  { source: "github", objectId: "comment:review-approved", statements: [] },
  // The meeting's first stretch, which names no item: the new date is said of "the launch".
  {
    source: "meeting",
    objectId: "transcript_segment:billing-sync-2026-11-04/0",
    statements: [
      listed({
        line: 6,
        quote: "Then the launch moves to the 21st.",
        basis: "The launch's date moves to the 21st.",
        predicate: "due_date",
        value: "the 21st",
        date_phrase: "the 21st",
        date_iso: "2026-11-21"
      })
    ]
  },
  { source: "meeting", objectId: "transcript_segment:billing-sync-2026-11-04/8", statements: [] }
]

/** A reply's text as a provider sends it. */
export function replyText({ statements }: WrittenReply): string {
  return JSON.stringify({ claims: statements })
}
