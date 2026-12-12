import type { Section } from "../world/timeline"
import type { TaskState, World } from "../world/world"

const MAYA = "maya"
const THEO = "theo"
const SAM = "sam"
const INES = "ines"
const JONAS = "jonas"

const MIGRATION_CHANNEL = "C01"
const TEAM_CHANNEL = "C02"
const THEO_AND_SAM = "D01"

const PROJECT = "billing-migration"
const DESIGN = "billing-migration-design"
const BILLING_SYNC = "billing-sync-2026-11-04"
const LEDGER_WRITE_PATH = 214

const GOAL: Section = {
  heading: "Goal",
  text: "Move invoice and payment writes from the legacy billing tables to the ledger service without changing anything a customer sees."
}
const DUAL_WRITE_FOR_ONE_WEEK: Section = {
  heading: "Dual-write",
  text: "Every write goes to both the legacy tables and the ledger, behind a feature flag. Dual-write runs for one week before cutover."
}
const DUAL_WRITE_FOR_TWO_WEEKS: Section = {
  heading: "Dual-write",
  text: "Every write goes to both the legacy tables and the ledger, behind a feature flag. Dual-write runs for two weeks before cutover."
}
const WEBHOOKS: Section = {
  heading: "Webhooks",
  text: "The payment processor sends a webhook for every payment event. Handlers are idempotent on the event id. Webhook retries are capped at 5, with exponential backoff that starts at 30 seconds."
}
const BACKFILL: Section = {
  heading: "Backfill",
  text: "Historical invoices are copied into the ledger in batches of 500, oldest first. A nightly job compares the totals in the two stores."
}
const CUTOVER: Section = {
  heading: "Cutover",
  text: "Reads switch to the ledger once the totals have matched three nights in a row. Rolling back is a flag flip to the legacy tables."
}

/** An id as the tracker hands them out, shaped like a random one and told from the others by its last digits. */
function trackerId(number: number): string {
  return `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`
}

const TODO: TaskState = { id: trackerId(201), name: "Todo", category: "todo" }
const IN_PROGRESS: TaskState = { id: trackerId(202), name: "In Progress", category: "started" }
const IN_REVIEW: TaskState = { id: trackerId(203), name: "In Review", category: "started" }
const DONE: TaskState = { id: trackerId(204), name: "Done", category: "done" }

/** A person's address at Tallybrook. */
function address(handle: string): string {
  return `${handle}@tallybrook.example`
}

/** A moment of a day in UTC, the one time zone the world keeps. */
function at(day: string, time: string): string {
  return `${day}T${time}:00.000Z`
}

/** One project at a made-up company, small enough to read in full: five people, five weeks, and a few facts that change. */
export const SMALL_WORLD: World = {
  name: "small",
  description: "One project at Tallybrook, a made-up company that sells invoicing software: moving billing onto a new ledger service.",
  start: "2026-10-01T00:00:00.000Z",
  end: "2026-11-06T23:59:59.999Z",
  people: [
    {
      id: MAYA,
      name: "Maya Okafor",
      aliases: ["Maya"],
      handle: "maya",
      login: "mokafor",
      email: address("maya"),
      ids: { slack: "U01", linear: trackerId(101), github: "4101", gdrive: "7001" }
    },
    {
      id: THEO,
      name: "Theo Brandt",
      aliases: ["Theo"],
      handle: "theo",
      login: "tbrandt",
      email: address("theo"),
      ids: { slack: "U02", linear: trackerId(102), github: "4102", gdrive: "7002" }
    },
    {
      id: SAM,
      name: "Sam Whitlock",
      aliases: ["Sam", "Whit"],
      handle: "sam",
      email: address("sam"),
      ids: { slack: "U03", linear: trackerId(103) }
    },
    {
      id: INES,
      name: "Ines Calder",
      aliases: ["Ines"],
      handle: "ines",
      email: address("ines"),
      ids: { slack: "U04", linear: trackerId(104) }
    },
    {
      id: JONAS,
      name: "Jonas Reiter",
      aliases: ["Jonas"],
      handle: "jonas",
      email: address("jonas"),
      ids: { slack: "U05", linear: trackerId(105) }
    }
  ],
  channels: [
    { id: MIGRATION_CHANNEL, name: "billing-migration", visibility: "public" },
    { id: TEAM_CHANNEL, name: "billing-team", visibility: "public" },
    { id: THEO_AND_SAM, name: null, visibility: "dm" }
  ],
  states: [TODO, IN_PROGRESS, IN_REVIEW, DONE],
  timeline: [
    {
      type: "project.created",
      at: at("2026-10-01", "09:00"),
      by: JONAS,
      id: PROJECT,
      trackerId: trackerId(301),
      name: "Billing migration",
      // Written with words the rest of the workspace holds, so that no search which found nothing finds this.
      description:
        "Invoice and payment writes move off the legacy tables and onto the ledger service. First every write goes to both, then the historical invoices are copied into the ledger, then reads switch over. It should not change anything a customer sees.",
      status: "Started",
      statusCategory: "started"
    },
    {
      type: "task.created",
      at: at("2026-10-01", "09:30"),
      by: JONAS,
      task: "ENG-101",
      title: "Migrate billing to the new ledger service",
      description:
        "Move invoice and payment writes off the legacy billing tables and onto the ledger service. This is the billing migration: dual-write first, then the backfill, then the cutover. Due before the November invoice run.",
      status: TODO.name,
      assignee: MAYA,
      dueDate: "2026-11-14"
    },
    {
      type: "message.posted",
      at: at("2026-10-01", "09:45"),
      by: JONAS,
      channel: MIGRATION_CHANNEL,
      id: "kickoff",
      text: "Kicking off the billing migration. Maya is leading it, tracked in ENG-101. The target is Nov 14, ahead of the November invoice run."
    },
    { type: "decision.made", at: at("2026-10-01", "09:45"), by: JONAS, topic: "launch date", value: "2026-11-14", statedIn: "kickoff" },
    {
      type: "message.posted",
      at: at("2026-10-01", "10:10"),
      by: MAYA,
      channel: MIGRATION_CHANNEL,
      id: "design-soon",
      text: "The design doc is coming early next week. The first step is dual-write behind a flag."
    },
    {
      type: "task.created",
      at: at("2026-10-02", "10:00"),
      by: INES,
      task: "ENG-102",
      title: "Invoice PDF export",
      description:
        "Customers can download any invoice as a PDF from the invoice page. It needs page breaks for long invoices and the tax summary block.",
      status: TODO.name,
      assignee: SAM,
      dueDate: "2026-10-30"
    },
    {
      type: "document.written",
      at: at("2026-10-05", "14:00"),
      by: MAYA,
      id: DESIGN,
      title: "Billing migration design",
      sections: [GOAL, DUAL_WRITE_FOR_ONE_WEEK, WEBHOOKS, BACKFILL, CUTOVER]
    },
    { type: "decision.made", at: at("2026-10-05", "14:00"), by: MAYA, topic: "dual-write period", value: "one week", statedIn: DESIGN },
    { type: "decision.made", at: at("2026-10-05", "14:00"), by: MAYA, topic: "webhook retry cap", value: "5", statedIn: DESIGN },
    {
      type: "message.posted",
      at: at("2026-10-05", "14:20"),
      by: MAYA,
      channel: MIGRATION_CHANNEL,
      id: "design-up",
      text: "The design doc is up: Billing migration design. Comments are welcome until Wednesday."
    },
    { type: "task.changed", at: at("2026-10-06", "09:15"), by: SAM, task: "ENG-102", field: "status", to: IN_PROGRESS.name },
    {
      type: "message.posted",
      at: at("2026-10-06", "09:20"),
      by: SAM,
      channel: TEAM_CHANNEL,
      id: "export-started",
      text: "Starting on the invoice PDF export today, page breaks first."
    },
    {
      type: "message.posted",
      at: at("2026-10-07", "11:30"),
      by: INES,
      channel: TEAM_CHANNEL,
      id: "lunch",
      text: "Team lunch is on Friday. Add your order to the sheet by noon tomorrow."
    },
    {
      type: "message.posted",
      at: at("2026-10-09", "16:40"),
      by: MAYA,
      channel: MIGRATION_CHANNEL,
      id: "maya-away",
      text: "I'm out from Monday until the 23rd. Dual-write is on in staging, and my notes are in the design doc."
    },
    { type: "task.changed", at: at("2026-10-10", "10:05"), by: MAYA, task: "ENG-101", field: "assignee", to: THEO },
    {
      type: "message.posted",
      at: at("2026-10-10", "10:07"),
      by: MAYA,
      channel: MIGRATION_CHANNEL,
      id: "handover",
      text: "Theo's got it from here"
    },
    { type: "task.changed", at: at("2026-10-12", "09:20"), by: THEO, task: "ENG-101", field: "status", to: IN_PROGRESS.name },
    {
      type: "message.posted",
      at: at("2026-10-12", "09:40"),
      by: THEO,
      channel: MIGRATION_CHANNEL,
      id: "backfill-next",
      text: "Picking up the backfill script today. Dual-write stays on in staging."
    },
    {
      type: "message.posted",
      at: at("2026-10-13", "10:15"),
      by: SAM,
      channel: THEO_AND_SAM,
      id: "page-breaks-ask",
      text: "Got a minute after standup? I'd like a second pair of eyes on the page-break logic."
    },
    {
      type: "message.posted",
      at: at("2026-10-13", "10:18"),
      by: THEO,
      channel: THEO_AND_SAM,
      id: "page-breaks-yes",
      text: "Sure, grab me at 11."
    },
    {
      type: "document.edited",
      at: at("2026-10-15", "15:30"),
      by: THEO,
      document: DESIGN,
      sections: [GOAL, DUAL_WRITE_FOR_TWO_WEEKS, WEBHOOKS, BACKFILL, CUTOVER]
    },
    { type: "decision.made", at: at("2026-10-15", "15:30"), by: THEO, topic: "dual-write period", value: "two weeks", statedIn: DESIGN },
    {
      type: "message.posted",
      at: at("2026-10-15", "15:35"),
      by: THEO,
      channel: MIGRATION_CHANNEL,
      id: "dual-write-longer",
      text: "Updated the design doc: dual-write now runs for two weeks before cutover. One week would not cover a full invoice cycle."
    },
    {
      type: "message.posted",
      at: at("2026-10-20", "10:35"),
      by: THEO,
      channel: MIGRATION_CHANNEL,
      id: "dry-run",
      text: "The backfill dry run finished on staging: 12 invoices do not match."
    },
    {
      type: "message.edited",
      at: at("2026-10-20", "10:41"),
      by: THEO,
      message: "dry-run",
      text: "The backfill dry run finished on staging: 2 invoices do not match, both of them test data."
    },
    {
      type: "message.posted",
      at: at("2026-10-21", "13:02"),
      by: SAM,
      channel: MIGRATION_CHANNEL,
      id: "lost-badge",
      text: "Has anyone seen my badge? I think I left it in the kitchen."
    },
    { type: "message.deleted", at: at("2026-10-21", "13:04"), by: SAM, message: "lost-badge" },
    {
      type: "message.posted",
      at: at("2026-10-22", "09:05"),
      by: JONAS,
      channel: TEAM_CHANNEL,
      id: "wifi",
      text: "The office wifi is being replaced on Friday morning. Expect about an hour of dropouts."
    },
    { type: "person.renamed", at: at("2026-10-26", "09:00"), by: SAM, source: "linear", handle: "whit" },
    {
      type: "pull_request.opened",
      at: at("2026-10-27", "11:00"),
      by: THEO,
      number: LEDGER_WRITE_PATH,
      repository: "tallybrook/ledger-service",
      title: "Add the ledger write path",
      description:
        "Invoice and payment writes now go to the ledger service as well as the legacy tables. Ledger writes sit behind the `ledger_writes` feature flag, which is off by default. Part of ENG-101.",
      reviewer: MAYA
    },
    {
      type: "decision.made",
      at: at("2026-10-27", "11:00"),
      by: THEO,
      topic: "ledger write flag",
      value: "ledger_writes",
      statedIn: `#${LEDGER_WRITE_PATH}`
    },
    {
      type: "message.posted",
      at: at("2026-10-27", "11:05"),
      by: THEO,
      channel: MIGRATION_CHANNEL,
      id: "pull-request-up",
      text: "The pull request for the ledger write path is up, #214. Maya, could you take a look?"
    },
    {
      type: "message.posted",
      at: at("2026-10-28", "14:00"),
      by: THEO,
      channel: MIGRATION_CHANNEL,
      id: "retries-question",
      text: "Webhook retries: the design doc caps them at 5. With backoff that keeps a failed payment event alive for a quarter of an hour, and the processor sends it again after ten minutes anyway. Should the cap be lower?"
    },
    {
      type: "message.posted",
      at: at("2026-10-28", "14:06"),
      by: MAYA,
      channel: MIGRATION_CHANNEL,
      id: "retries-guess",
      thread: "retries-question",
      text: "5 was a guess when I wrote the doc. What do the staging numbers say?"
    },
    {
      type: "message.posted",
      at: at("2026-10-28", "14:15"),
      by: THEO,
      channel: MIGRATION_CHANNEL,
      id: "retries-numbers",
      thread: "retries-question",
      text: "Every retry that succeeded in staging did so by the third attempt. Attempts 4 and 5 never helped."
    },
    {
      type: "message.posted",
      at: at("2026-10-28", "14:21"),
      by: SAM,
      channel: MIGRATION_CHANNEL,
      id: "retries-duplicates",
      thread: "retries-question",
      text: "Fewer retries also means fewer duplicate invoice emails when a handler half fails. I'd go lower."
    },
    {
      type: "message.posted",
      at: at("2026-10-28", "14:30"),
      by: JONAS,
      channel: MIGRATION_CHANNEL,
      id: "retries-decision",
      thread: "retries-question",
      text: "Agreed. Decision: cap webhook retries at 3."
    },
    {
      type: "decision.made",
      at: at("2026-10-28", "14:30"),
      by: JONAS,
      topic: "webhook retry cap",
      value: "3",
      statedIn: "retries-decision"
    },
    {
      type: "message.posted",
      at: at("2026-10-28", "14:33"),
      by: THEO,
      channel: MIGRATION_CHANNEL,
      id: "retries-agreed",
      thread: "retries-question",
      text: "Will do, Jonas. 3 it is, and I'll change the retry policy today."
    },
    {
      type: "pull_request.reviewed",
      at: at("2026-10-29", "10:00"),
      by: MAYA,
      number: LEDGER_WRITE_PATH,
      id: "review-one-transaction",
      text: "Good overall. One thing before I approve: the ledger write has to happen in the same transaction as the legacy write, or a crash between the two leaves them out of step."
    },
    {
      type: "pull_request.commented",
      at: at("2026-10-29", "10:04"),
      by: MAYA,
      number: LEDGER_WRITE_PATH,
      id: "review-idempotency-key",
      text: "This insert should take the invoice id as its idempotency key, not the request id."
    },
    {
      type: "pull_request.commented",
      at: at("2026-10-29", "15:10"),
      by: THEO,
      number: LEDGER_WRITE_PATH,
      id: "review-both-fixed",
      text: "Both fixed: the two writes share one transaction, and the idempotency key is the invoice id."
    },
    { type: "task.changed", at: at("2026-10-30", "16:00"), by: SAM, task: "ENG-102", field: "status", to: DONE.name },
    {
      type: "message.posted",
      at: at("2026-10-30", "16:05"),
      by: SAM,
      channel: TEAM_CHANNEL,
      id: "export-live",
      text: "The invoice PDF export is live. Ines, support can start pointing customers at it. Thanks for the page-break help, Theo."
    },
    {
      type: "message.posted",
      at: at("2026-10-30", "16:12"),
      by: INES,
      channel: TEAM_CHANNEL,
      id: "export-thanks",
      text: "Nice one, Whit. Support has wanted this for months."
    },
    {
      type: "pull_request.reviewed",
      at: at("2026-11-02", "09:30"),
      by: MAYA,
      number: LEDGER_WRITE_PATH,
      id: "review-approved",
      text: "Approved. Thanks for moving the writes into one transaction."
    },
    { type: "pull_request.merged", at: at("2026-11-02", "09:45"), by: THEO, number: LEDGER_WRITE_PATH },
    {
      type: "message.posted",
      at: at("2026-11-02", "09:50"),
      by: THEO,
      channel: MIGRATION_CHANNEL,
      id: "pull-request-merged",
      text: "#214 is merged. The ledger write path is in, still switched off behind its flag."
    },
    { type: "task.changed", at: at("2026-11-03", "10:00"), by: THEO, task: "ENG-101", field: "status", to: IN_REVIEW.name },
    {
      type: "message.posted",
      at: at("2026-11-03", "10:05"),
      by: THEO,
      channel: MIGRATION_CHANNEL,
      id: "status-in-review",
      text: "ENG-101 status: in review. The write path is merged, and the cutover checklist is what is left."
    },
    {
      type: "meeting.held",
      at: at("2026-11-04", "15:00"),
      by: THEO,
      id: BILLING_SYNC,
      title: "Billing sync",
      lines: [
        { speaker: INES, startMs: 0, endMs: 5200, text: "Okay, billing sync. Theo, where are we on the migration?" },
        {
          speaker: THEO,
          startMs: 5900,
          endMs: 14800,
          text: "The write path merged on Monday, and dual-write has been clean in staging since then."
        },
        { speaker: INES, startMs: 15300, endMs: 18900, text: "So are we still good for the 14th?" },
        {
          speaker: THEO,
          startMs: 19600,
          endMs: 31400,
          text: "Not quite. Dual-write only went on in production on Monday, and it has to run its full course before we cut over. The 14th is too early."
        },
        { speaker: JONAS, startMs: 32000, endMs: 38600, text: "I'd rather not cut over on the first day we are allowed to, either." },
        {
          speaker: INES,
          startMs: 39200,
          endMs: 46500,
          text: "Then the launch moves to the 21st. I'll update the ticket and tell support."
        },
        {
          speaker: MAYA,
          startMs: 47100,
          endMs: 56800,
          text: "For the cutover itself we need a read-only window of about 30 minutes while the final backfill runs."
        },
        { speaker: SAM, startMs: 57400, endMs: 62300, text: "I can be on call that night if you want a second person." },
        { speaker: THEO, startMs: 62900, endMs: 66700, text: "Thanks, Sam. I'll take you up on that." },
        { speaker: INES, startMs: 67300, endMs: 72000, text: "Great. Anything else? No? Then we are done, thanks all." }
      ]
    },
    {
      type: "decision.made",
      at: "2026-11-04T15:00:46.500Z",
      by: INES,
      topic: "launch date",
      value: "2026-11-21",
      statedIn: `${BILLING_SYNC}/5`
    },
    {
      type: "decision.made",
      at: "2026-11-04T15:00:56.800Z",
      by: MAYA,
      topic: "cutover read-only window",
      value: "30 minutes",
      statedIn: `${BILLING_SYNC}/6`
    },
    { type: "task.changed", at: at("2026-11-05", "09:10"), by: INES, task: "ENG-101", field: "dueDate", to: "2026-11-21" },
    {
      type: "message.posted",
      at: at("2026-11-06", "11:00"),
      by: JONAS,
      channel: TEAM_CHANNEL,
      id: "planning-day",
      text: "Monday is the quarterly planning day, so there is no standup."
    }
  ],
  questions: [
    {
      id: "owner",
      kind: "changed",
      basis: "tracker",
      question: "Who owns the billing migration now?",
      answer: "Theo Brandt",
      previous: "Maya Okafor",
      earlier: [],
      evidence: ["ENG-101", "handover"],
      previousEvidence: ["kickoff"],
      // The tracker's own word for an owner: the project's name alone is in most of what the workspace holds.
      terms: ["billing", "migration", "assignee"]
    },
    {
      id: "due-date",
      kind: "changed",
      basis: "tracker",
      question: "When is the billing migration due?",
      answer: "2026-11-21",
      previous: "2026-11-14",
      earlier: [],
      evidence: ["ENG-101", `${BILLING_SYNC}/5`],
      previousEvidence: ["kickoff"],
      terms: ["billing", "migration", "due"]
    },
    {
      id: "webhook-retries",
      kind: "changed",
      basis: "conversation",
      question: "What is the cap on webhook retries?",
      answer: "3",
      previous: "5",
      earlier: [],
      evidence: ["retries-decision", "retries-agreed"],
      previousEvidence: ["retries-question", DESIGN],
      terms: ["webhook", "retries"]
    },
    {
      id: "status",
      kind: "changed",
      basis: "tracker",
      question: "What is the status of ENG-101?",
      answer: "In Review",
      previous: "In Progress",
      earlier: ["Todo"],
      evidence: ["ENG-101", "status-in-review"],
      previousEvidence: [],
      terms: ["ENG-101", "status"]
    },
    {
      id: "dual-write-period",
      kind: "changed",
      basis: "conversation",
      question: "How long does dual-write run before the cutover?",
      answer: "two weeks",
      previous: "one week",
      earlier: [],
      evidence: [DESIGN, "dual-write-longer"],
      previousEvidence: [],
      terms: ["dual-write", "cutover"]
    },
    {
      id: "pdf-export-owner",
      kind: "unchanged",
      basis: "tracker",
      question: "Who is doing the invoice PDF export?",
      answer: "Sam Whitlock",
      previous: null,
      earlier: [],
      evidence: ["ENG-102", "export-started", "export-live"],
      previousEvidence: [],
      terms: ["invoice", "PDF", "export"]
    },
    {
      id: "reviewer",
      kind: "unchanged",
      basis: "conversation",
      question: "Who reviewed the ledger write path?",
      answer: "Maya Okafor",
      previous: null,
      earlier: [],
      evidence: [`#${LEDGER_WRITE_PATH}`, "review-one-transaction", "review-idempotency-key", "review-approved"],
      previousEvidence: [],
      terms: ["ledger", "write", "path"]
    },
    {
      id: "feature-flag",
      kind: "unchanged",
      basis: "conversation",
      question: "Which feature flag switches the ledger writes on?",
      answer: "ledger_writes",
      previous: null,
      earlier: [],
      evidence: [`#${LEDGER_WRITE_PATH}`],
      previousEvidence: [],
      terms: ["feature", "flag"]
    },
    {
      id: "read-only-window",
      kind: "unchanged",
      basis: "conversation",
      question: "How long is the read-only window during the cutover?",
      answer: "30 minutes",
      previous: null,
      earlier: [],
      evidence: [`${BILLING_SYNC}/6`],
      previousEvidence: [],
      terms: ["read-only", "window"]
    },
    {
      id: "design-author",
      kind: "unchanged",
      basis: "conversation",
      question: "Who wrote the billing migration design?",
      answer: "Maya Okafor",
      previous: null,
      earlier: [],
      evidence: [DESIGN, "design-up", "retries-guess"],
      previousEvidence: [],
      terms: ["billing", "migration", "design"]
    },
    {
      id: "budget",
      kind: "unanswerable",
      basis: null,
      question: "What is the budget for the billing migration?",
      answer: null,
      previous: null,
      earlier: [],
      evidence: [],
      previousEvidence: [],
      terms: ["budget"]
    },
    {
      id: "account-manager",
      kind: "unanswerable",
      basis: null,
      question: "Who is the account manager at the payment processor?",
      answer: null,
      previous: null,
      earlier: [],
      evidence: [],
      previousEvidence: [],
      terms: ["account", "manager"]
    }
  ]
}
