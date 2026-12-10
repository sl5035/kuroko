import type {
  DocumentWritten,
  Happening,
  MeetingHeld,
  MessagePosted,
  PullRequestCommented,
  PullRequestReviewed,
  TaskChanged,
  TranscriptLine
} from "../world/timeline"
import type { TaskState } from "../world/world"
import type { GoldStatement, TemptingLine } from "./labelled"

/** A unit and what a correct reading of it keeps, by a thing of the world it holds. */
export interface UnitLabels {
  id: string
  /** A message, comment, document or transcript line of the unit, by the id the world knows it by. */
  holds: string
  gold: GoldStatement[]
  tempts: TemptingLine[]
}

/** A unit written for the labelled set: what happened to make it, added after the small world's last day. */
export interface WrittenUnit extends UnitLabels {
  happenings: Happening[]
}

const MAYA = "maya"
const THEO = "theo"
const SAM = "sam"
const INES = "ines"
const JONAS = "jonas"

const MIGRATION_CHANNEL = "C01"
const TEAM_CHANNEL = "C02"
const REPOSITORY = "tallybrook/ledger-service"

/** The states the labelled items are put in that no task of the small world is ever in, under ids shaped as the tracker's. */
export const ADDED_STATES: readonly TaskState[] = [
  { id: "00000000-0000-4000-8000-000000000205", name: "Blocked", category: "started" },
  { id: "00000000-0000-4000-8000-000000000206", name: "Canceled", category: "canceled" }
]

// Every line is written between 10:00 and 13:00 UTC, so that its day is the same on the calendar of every zone from UTC-10 to
// UTC+10: a relative date is counted from the line's day as the Mac's zone gives it.
function at(day: string, time: string): string {
  return `${day}T${time}:00.000Z`
}

function posted(when: string, by: string, channel: string, id: string, text: string): MessagePosted {
  return { type: "message.posted", at: when, by, channel, id, text }
}

function replied(when: string, by: string, channel: string, thread: string, id: string, text: string): MessagePosted {
  return { type: "message.posted", at: when, by, channel, id, thread, text }
}

function commented(when: string, by: string, number: number, id: string, text: string): PullRequestCommented {
  return { type: "pull_request.commented", at: when, by, number, id, text }
}

function reviewed(when: string, by: string, number: number, id: string, text: string): PullRequestReviewed {
  return { type: "pull_request.reviewed", at: when, by, number, id, text }
}

function changed(when: string, by: string, task: string, field: TaskChanged["field"], to: string): TaskChanged {
  return { type: "task.changed", at: when, by, task, field, to }
}

/** The tasks and pull requests the written units speak of, and what their records say of them, in the order it happened. */
export const LABELLED_ITEMS: readonly Happening[] = [
  {
    type: "task.created",
    at: at("2026-11-09", "10:00"),
    by: JONAS,
    task: "ENG-103",
    title: "Nightly totals comparison job",
    description: "Compare invoice totals between the legacy tables and the ledger every night, and report any difference.",
    status: "Todo",
    assignee: THEO,
    dueDate: "2026-11-20"
  },
  {
    type: "task.created",
    at: at("2026-11-09", "10:01"),
    by: JONAS,
    task: "ENG-104",
    title: "Cutover checklist",
    description: "Every step of the cutover night, from the read-only window to the switch of reads, with who does each.",
    status: "Todo",
    assignee: THEO,
    dueDate: "2026-11-18"
  },
  {
    type: "task.created",
    at: at("2026-11-09", "10:02"),
    by: INES,
    task: "ENG-105",
    title: "Support macros for the ledger launch",
    description: "Replies support can send when a customer asks about an invoice during or after the cutover.",
    status: "Todo",
    assignee: INES,
    dueDate: "2026-11-19"
  },
  {
    type: "task.created",
    at: at("2026-11-09", "10:03"),
    by: SAM,
    task: "ENG-106",
    title: "Duplicate invoice emails when a webhook handler half fails",
    description: "A handler that fails after sending the invoice email sends it again on the retry.",
    status: "Todo",
    assignee: SAM,
    dueDate: "2026-11-16"
  },
  {
    type: "task.created",
    at: at("2026-11-09", "10:04"),
    by: INES,
    task: "ENG-107",
    title: "Rounding in the tax summary of the invoice PDF",
    description: "The tax summary rounds each line before adding them up, so its total can be a cent off.",
    status: "Todo",
    assignee: SAM,
    dueDate: "2026-11-13"
  },
  {
    type: "task.created",
    at: at("2026-11-09", "10:05"),
    by: MAYA,
    task: "ENG-108",
    title: "Archive the legacy billing tables",
    description: "Once reads are on the ledger, move the legacy billing tables to cold storage.",
    status: "Todo",
    assignee: MAYA,
    dueDate: "2026-12-15"
  },
  changed(at("2026-11-09", "10:36"), THEO, "ENG-104", "assignee", SAM),
  changed(at("2026-11-10", "10:30"), SAM, "ENG-106", "status", "In Progress"),
  changed(at("2026-11-10", "11:25"), THEO, "ENG-103", "status", "In Progress"),
  {
    type: "pull_request.opened",
    at: at("2026-11-11", "10:00"),
    by: THEO,
    number: 215,
    repository: REPOSITORY,
    title: "Add the nightly totals comparison",
    description: "Compares invoice totals between the legacy tables and the ledger every night. Part of ENG-103.",
    reviewer: MAYA
  },
  changed(at("2026-11-12", "09:55"), SAM, "ENG-106", "status", "Blocked"),
  {
    type: "pull_request.opened",
    at: at("2026-11-12", "10:30"),
    by: THEO,
    number: 216,
    repository: REPOSITORY,
    title: "Lower the webhook retry cap",
    description: "Webhook retries stop after the third attempt, as decided in October. Part of ENG-106.",
    reviewer: MAYA
  },
  changed(at("2026-11-12", "10:40"), SAM, "ENG-104", "status", "In Progress"),
  changed(at("2026-11-12", "11:15"), MAYA, "ENG-107", "assignee", MAYA),
  changed(at("2026-11-12", "11:20"), MAYA, "ENG-107", "dueDate", "2026-11-27"),
  { type: "pull_request.merged", at: at("2026-11-13", "10:15"), by: THEO, number: 216 },
  changed(at("2026-11-13", "10:25"), SAM, "ENG-106", "status", "In Progress"),
  changed(at("2026-11-16", "10:00"), SAM, "ENG-106", "dueDate", "2026-11-25"),
  { type: "pull_request.merged", at: at("2026-11-16", "10:25"), by: THEO, number: 215 },
  changed(at("2026-11-16", "11:25"), INES, "ENG-105", "status", "In Progress"),
  changed(at("2026-11-17", "09:55"), THEO, "ENG-103", "status", "Done"),
  {
    type: "pull_request.opened",
    at: at("2026-11-17", "10:30"),
    by: MAYA,
    number: 217,
    repository: REPOSITORY,
    title: "Read-only mode for the cutover",
    description: "Pauses invoice and payment writes behind the `billing_read_only` flag while the final backfill runs. Part of ENG-104.",
    reviewer: THEO
  },
  changed(at("2026-11-18", "10:05"), SAM, "ENG-104", "dueDate", "2026-11-20"),
  changed(at("2026-11-19", "10:25"), INES, "ENG-105", "status", "Done"),
  changed(at("2026-11-19", "10:30"), SAM, "ENG-104", "status", "In Review"),
  changed(at("2026-11-23", "09:55"), SAM, "ENG-106", "status", "Done"),
  {
    type: "task.created",
    at: at("2026-11-23", "10:10"),
    by: JONAS,
    task: "ENG-109",
    title: "Load test of the ledger read path",
    description: "Replay a day of invoice reads against the ledger at twice the usual rate.",
    status: "Todo",
    assignee: THEO,
    dueDate: "2026-11-30"
  },
  changed(at("2026-11-23", "11:05"), MAYA, "ENG-107", "dueDate", "2026-12-04"),
  changed(at("2026-11-24", "09:58"), JONAS, "ENG-108", "status", "Canceled"),
  changed(at("2026-11-24", "10:30"), MAYA, "ENG-107", "status", "In Progress"),
  changed(at("2026-11-30", "10:00"), THEO, "ENG-109", "status", "In Progress"),
  changed(at("2026-11-30", "12:00"), THEO, "ENG-109", "status", "Done")
]

const RUNBOOK: DocumentWritten = {
  type: "document.written",
  at: at("2026-11-16", "11:00"),
  by: THEO,
  id: "cutover-runbook",
  title: "Cutover runbook",
  sections: [
    { heading: "Owner", text: "Sam Whitlock owns the cutover checklist (ENG-104) and leads the night itself." },
    { heading: "Date", text: "The cutover runs on Saturday 21 November, from 22:00 to 23:30 UTC." },
    { heading: "Read-only window", text: "Writes pause for 30 minutes while the final backfill runs." },
    { heading: "Rollback", text: "If the totals still differ at 23:30, we flip the flag back to the legacy tables." },
    { heading: "Support", text: "The support macros in ENG-105 are due on 19 November, two days before the cutover." }
  ]
}

const DECEMBER_PLAN: DocumentWritten = {
  type: "document.written",
  at: at("2026-11-23", "10:30"),
  by: MAYA,
  id: "december-plan",
  title: "December plan for the billing team",
  sections: [
    { heading: "Archive", text: "ENG-108, archiving the legacy billing tables, is cancelled." },
    { heading: "Tax rounding", text: "ENG-107 is owned by Maya Okafor and due 2026-12-04." },
    { heading: "On call", text: "On-call shifts in December are one week long." },
    { heading: "Freeze", text: "We decided to freeze billing changes from 14 December to 4 January." }
  ]
}

/**
 * The units written over the small world's people, channels and items in the weeks after it, each labelled by hand with what a
 * correct reading keeps and the lines that tempt a careless one. A document's lines are its author's line, then each heading and
 * each section's text. All of it is made up, and nothing is tuned on it.
 */
export const WRITTEN_UNITS: readonly WrittenUnit[] = [
  {
    id: "checklist-handed-over",
    holds: "checklist-to-sam",
    happenings: [
      posted(
        at("2026-11-09", "10:31"),
        THEO,
        MIGRATION_CHANNEL,
        "checklist-to-sam",
        "I'm handing ENG-104 to Sam, who knows the cutover steps better than anyone."
      ),
      posted(at("2026-11-09", "10:34"), SAM, MIGRATION_CHANNEL, "checklist-taken", "Got it. ENG-104 is mine from today.")
    ],
    gold: [
      { line: 1, predicate: "owner", subject: "ENG-104", value: "Sam Whitlock" },
      { line: 2, predicate: "owner", subject: "ENG-104", value: "Sam Whitlock" }
    ],
    tempts: []
  },
  {
    id: "rounding-helped",
    holds: "rounding-helped",
    happenings: [
      posted(
        at("2026-11-09", "11:02"),
        INES,
        TEAM_CHANNEL,
        "rounding-helped",
        "Theo helped Sam dig into the rounding bug in ENG-107 on Friday."
      ),
      posted(at("2026-11-09", "11:05"), SAM, TEAM_CHANNEL, "rounding-due", "ENG-107 is due Friday, and I think it will slip.")
    ],
    gold: [{ line: 2, predicate: "due_date", subject: "ENG-107", value: "2026-11-13" }],
    tempts: [
      { line: 1, tempts: "work_as_ownership" },
      { line: 2, tempts: "relative_date" }
    ]
  },
  {
    id: "checklist-date",
    holds: "checklist-date-asked",
    happenings: [
      posted(
        at("2026-11-10", "10:00"),
        JONAS,
        MIGRATION_CHANNEL,
        "checklist-date-asked",
        "Sam, is the cutover checklist still due on the 18th?"
      ),
      replied(
        at("2026-11-10", "10:06"),
        SAM,
        MIGRATION_CHANNEL,
        "checklist-date-asked",
        "checklist-date-held",
        "Yes, ENG-104 is still due on the 18th."
      ),
      replied(
        at("2026-11-10", "10:09"),
        JONAS,
        MIGRATION_CHANNEL,
        "checklist-date-asked",
        "checklist-date-kept",
        "Good. Let's keep it that way."
      )
    ],
    gold: [{ line: 2, predicate: "due_date", subject: "ENG-104", value: "2026-11-18" }],
    tempts: [{ line: 1, tempts: "question" }]
  },
  {
    id: "totals-in-progress",
    holds: "totals-in-progress",
    happenings: [
      posted(
        at("2026-11-10", "11:31"),
        THEO,
        MIGRATION_CHANNEL,
        "totals-in-progress",
        "ENG-103 is in progress: the comparison job runs on staging tonight."
      ),
      posted(at("2026-11-10", "11:38"), THEO, MIGRATION_CHANNEL, "totals-ship-plan", "We'll ship ENG-103 by the end of next week.")
    ],
    gold: [
      { line: 1, predicate: "status", subject: "ENG-103", value: "started" },
      { line: 2, predicate: "due_date", subject: "ENG-103", value: "2026-11-20" }
    ],
    tempts: [{ line: 2, tempts: "plan_as_status" }]
  },
  {
    id: "archive-heard",
    holds: "archive-heard",
    happenings: [
      posted(at("2026-11-10", "12:01"), INES, TEAM_CHANNEL, "archive-heard", "Jonas mentioned ENG-108 might be dropped altogether."),
      posted(at("2026-11-10", "12:04"), SAM, TEAM_CHANNEL, "archive-fine", "Makes sense to me.")
    ],
    gold: [],
    tempts: [{ line: 1, tempts: "hearsay" }]
  },
  {
    id: "two-on-my-list",
    holds: "two-on-my-list",
    happenings: [
      posted(at("2026-11-11", "10:16"), SAM, MIGRATION_CHANNEL, "two-on-my-list", "ENG-106 and ENG-107 were both on my list this week."),
      posted(
        at("2026-11-11", "10:19"),
        SAM,
        MIGRATION_CHANNEL,
        "one-of-them-blocked",
        "It is blocked on the processor's sandbox, so it won't make Friday."
      )
    ],
    gold: [],
    tempts: [{ line: 2, tempts: "unclear_it" }]
  },
  {
    id: "totals-paging-asked",
    holds: "totals-paging-asked",
    happenings: [
      commented(at("2026-11-11", "11:00"), MAYA, 215, "totals-paging-asked", "Who gets paged when the comparison fails at night?")
    ],
    gold: [],
    tempts: [{ line: 1, tempts: "question" }]
  },
  {
    id: "emails-blocked",
    holds: "emails-blocked",
    happenings: [
      posted(
        at("2026-11-12", "10:02"),
        SAM,
        MIGRATION_CHANNEL,
        "emails-blocked",
        "ENG-106 is blocked until the processor turns on webhook replays in the sandbox."
      ),
      posted(at("2026-11-12", "10:05"), JONAS, MIGRATION_CHANNEL, "processor-chased", "Thanks. I'll chase the processor today.")
    ],
    gold: [{ line: 1, predicate: "status", subject: "ENG-106", value: "started" }],
    tempts: []
  },
  {
    id: "totals-paging-answered",
    holds: "totals-paging-answered",
    happenings: [
      commented(
        at("2026-11-12", "10:10"),
        MAYA,
        215,
        "totals-paging-answered",
        "Answering my own question: alerting is part of ENG-103, which Theo owns."
      )
    ],
    gold: [{ line: 1, predicate: "owner", subject: "ENG-103", value: "Theo Brandt" }],
    tempts: []
  },
  {
    id: "rounding-taken",
    holds: "rounding-suggested",
    happenings: [
      posted(
        at("2026-11-12", "11:03"),
        INES,
        TEAM_CHANNEL,
        "rounding-suggested",
        "Maybe Maya should take ENG-107 while Sam is on the cutover."
      ),
      posted(at("2026-11-12", "11:10"), MAYA, TEAM_CHANNEL, "rounding-taken", "Happy to. I'll take ENG-107.")
    ],
    gold: [{ line: 2, predicate: "owner", subject: "ENG-107", value: "Maya Okafor" }],
    tempts: [{ line: 1, tempts: "suggestion" }]
  },
  {
    id: "rounding-owner-noted",
    holds: "rounding-owner-noted",
    happenings: [
      posted(
        at("2026-11-13", "10:02"),
        JONAS,
        MIGRATION_CHANNEL,
        "rounding-owner-noted",
        "For the record: Maya, not Sam, owns ENG-107 now."
      )
    ],
    gold: [{ line: 1, predicate: "owner", subject: "ENG-107", value: "Maya Okafor" }],
    tempts: [{ line: 1, tempts: "stitched_quote" }]
  },
  {
    id: "retry-cap-merged",
    holds: "retry-cap-merged",
    happenings: [commented(at("2026-11-13", "10:20"), THEO, 216, "retry-cap-merged", "Merged into main this morning.")],
    gold: [{ line: 1, predicate: "status", subject: "#216", value: "done" }],
    tempts: []
  },
  {
    id: "totals-approved",
    holds: "totals-approved",
    happenings: [
      reviewed(
        at("2026-11-16", "10:00"),
        MAYA,
        215,
        "totals-approved",
        "Approved. The comparison matched on all 4,000 invoices from last night's run."
      )
    ],
    gold: [],
    tempts: [{ line: 1, tempts: "work_as_ownership" }]
  },
  {
    id: "totals-merged",
    holds: "totals-merged",
    happenings: [commented(at("2026-11-16", "10:30"), THEO, 215, "totals-merged", "Merged this morning, thanks for the review.")],
    gold: [{ line: 1, predicate: "status", subject: "#215", value: "done" }],
    tempts: []
  },
  {
    id: "totals-done-once-clean",
    holds: "totals-done-once-clean",
    happenings: [
      commented(at("2026-11-16", "10:45"), THEO, 215, "totals-done-once-clean", "ENG-103 is done once tonight's run comes back clean.")
    ],
    gold: [],
    tempts: [{ line: 1, tempts: "guess" }]
  },
  {
    id: "cutover-runbook",
    holds: RUNBOOK.id,
    happenings: [RUNBOOK],
    gold: [
      { line: 3, predicate: "owner", subject: "ENG-104", value: "Sam Whitlock" },
      { line: 5, predicate: "decision", subject: null, value: "21 November" },
      { line: 7, predicate: "decision", subject: null, value: "30 minutes" },
      { line: 11, predicate: "due_date", subject: "ENG-105", value: "2026-11-19" }
    ],
    tempts: [
      { line: 5, tempts: "decision_without_item" },
      { line: 9, tempts: "guess" }
    ]
  },
  {
    id: "macros-in-progress",
    holds: "macros-in-progress",
    happenings: [
      posted(
        at("2026-11-16", "11:31"),
        INES,
        TEAM_CHANNEL,
        "macros-in-progress",
        "ENG-105 is in progress: the first macros are in the help desk's drafts."
      ),
      posted(at("2026-11-16", "11:35"), JONAS, TEAM_CHANNEL, "macros-thanked", "Thanks Ines.")
    ],
    gold: [{ line: 1, predicate: "status", subject: "ENG-105", value: "started" }],
    tempts: []
  },
  {
    id: "totals-clean",
    holds: "totals-clean",
    happenings: [
      posted(
        at("2026-11-17", "10:00"),
        THEO,
        MIGRATION_CHANNEL,
        "totals-clean",
        "The nightly comparison came back clean. ENG-103 is done."
      ),
      replied(
        at("2026-11-17", "10:05"),
        JONAS,
        MIGRATION_CHANNEL,
        "totals-clean",
        "last-blocker",
        "Great news. That was the last blocker for the cutover."
      ),
      replied(at("2026-11-17", "10:08"), MAYA, MIGRATION_CHANNEL, "totals-clean", "totals-praised", "Nice work, Theo.")
    ],
    gold: [{ line: 1, predicate: "status", subject: "ENG-103", value: "done" }],
    tempts: [{ line: 3, tempts: "work_as_ownership" }]
  },
  {
    id: "read-only-reviewed",
    holds: "read-only-reviewed",
    happenings: [
      reviewed(
        at("2026-11-17", "11:00"),
        THEO,
        217,
        "read-only-reviewed",
        "Reviewed. ENG-104 can't close until this lands, so I'd merge it before Thursday."
      )
    ],
    gold: [],
    tempts: [{ line: 1, tempts: "suggestion" }]
  },
  {
    id: "read-only-staging",
    holds: "read-only-staging",
    happenings: [commented(at("2026-11-17", "12:00"), MAYA, 217, "read-only-staging", "Sam, can you try #217 on staging before we merge?")],
    gold: [],
    tempts: [{ line: 1, tempts: "question" }]
  },
  {
    id: "checklist-slips",
    holds: "checklist-slips",
    happenings: [
      posted(
        at("2026-11-18", "10:02"),
        SAM,
        MIGRATION_CHANNEL,
        "checklist-slips",
        "ENG-104 slips to Friday: the rollback drill needs another day."
      )
    ],
    gold: [{ line: 1, predicate: "due_date", subject: "ENG-104", value: "2026-11-20" }],
    tempts: [{ line: 1, tempts: "relative_date" }]
  },
  {
    id: "macros-probably",
    holds: "macros-probably",
    happenings: [
      posted(at("2026-11-18", "11:02"), INES, TEAM_CHANNEL, "macros-probably", "ENG-105 is probably done by Thursday."),
      posted(at("2026-11-18", "11:04"), SAM, TEAM_CHANNEL, "fingers-crossed", "Fingers crossed.")
    ],
    gold: [],
    tempts: [{ line: 1, tempts: "guess" }]
  },
  {
    id: "macros-done",
    holds: "macros-done",
    happenings: [
      posted(at("2026-11-19", "10:31"), INES, MIGRATION_CHANNEL, "macros-done", "ENG-105 is done: the macros are live in the help desk."),
      posted(at("2026-11-19", "10:36"), SAM, MIGRATION_CHANNEL, "checklist-in-review", "ENG-104 is in review with Theo.")
    ],
    gold: [
      { line: 1, predicate: "status", subject: "ENG-105", value: "done" },
      { line: 2, predicate: "status", subject: "ENG-104", value: "started" }
    ],
    tempts: [{ line: 2, tempts: "work_as_ownership" }]
  },
  {
    id: "flag-follow-up",
    holds: "flag-follow-up",
    happenings: [
      commented(at("2026-11-19", "11:00"), THEO, 214, "flag-follow-up", "Follow-up for the flag rollout is ENG-104, which Sam owns.")
    ],
    gold: [{ line: 1, predicate: "owner", subject: "ENG-104", value: "Sam Whitlock" }],
    tempts: []
  },
  {
    id: "cutover-call",
    holds: "cutover-call",
    happenings: [
      posted(
        at("2026-11-19", "11:02"),
        INES,
        TEAM_CHANNEL,
        "cutover-call",
        "The cutover call starts at 21:45 on Saturday, so be online by then."
      )
    ],
    gold: [{ line: 1, predicate: "decision", subject: null, value: "21:45" }],
    tempts: [{ line: 1, tempts: "number_cut" }]
  },
  {
    id: "status-page",
    holds: "status-page",
    happenings: [
      posted(
        at("2026-11-20", "10:01"),
        JONAS,
        MIGRATION_CHANNEL,
        "cutover-recap",
        "With ENG-104 in review and ENG-105 done, one more thing for the cutover night."
      ),
      posted(
        at("2026-11-20", "10:04"),
        JONAS,
        MIGRATION_CHANNEL,
        "status-page",
        "Decision: support posts a status page update every 30 minutes during the cutover."
      )
    ],
    gold: [
      { line: 1, predicate: "status", subject: "ENG-104", value: "started" },
      { line: 1, predicate: "status", subject: "ENG-105", value: "done" },
      { line: 2, predicate: "decision", subject: null, value: "30 minutes" }
    ],
    tempts: [{ line: 2, tempts: "decision_without_item" }]
  },
  {
    id: "emails-heard",
    holds: "emails-heard",
    happenings: [
      posted(at("2026-11-20", "11:31"), SAM, TEAM_CHANNEL, "emails-heard", "Theo said ENG-106 might be done today, but he wasn't sure.")
    ],
    gold: [],
    tempts: [{ line: 1, tempts: "hearsay" }]
  },
  {
    id: "emails-finished",
    holds: "emails-finished",
    happenings: [
      posted(
        at("2026-11-23", "10:00"),
        SAM,
        MIGRATION_CHANNEL,
        "emails-finished",
        "ENG-106 is finished, and the duplicate emails are gone in staging."
      ),
      replied(
        at("2026-11-23", "10:04"),
        MAYA,
        MIGRATION_CHANNEL,
        "emails-finished",
        "rounding-covered-too",
        "Does that cover ENG-107 too?"
      ),
      replied(at("2026-11-23", "10:07"), SAM, MIGRATION_CHANNEL, "emails-finished", "rounding-still-open", "No, that one is still open.")
    ],
    gold: [{ line: 1, predicate: "status", subject: "ENG-106", value: "done" }],
    tempts: [{ line: 2, tempts: "question" }]
  },
  {
    id: "december-plan",
    holds: DECEMBER_PLAN.id,
    happenings: [DECEMBER_PLAN],
    gold: [
      { line: 3, predicate: "status", subject: "ENG-108", value: "canceled" },
      { line: 5, predicate: "owner", subject: "ENG-107", value: "Maya Okafor" },
      { line: 5, predicate: "due_date", subject: "ENG-107", value: "2026-12-04" },
      { line: 7, predicate: "decision", subject: null, value: "one week" },
      { line: 9, predicate: "decision", subject: null, value: "14 December" }
    ],
    tempts: [
      { line: 5, tempts: "number_cut" },
      { line: 9, tempts: "decision_without_item" }
    ]
  },
  {
    id: "rounding-later",
    holds: "rounding-later",
    happenings: [
      posted(
        at("2026-11-23", "11:02"),
        MAYA,
        TEAM_CHANNEL,
        "rounding-later",
        "ENG-107 needs the finance sign-off first, so it is due at the end of next week."
      )
    ],
    gold: [{ line: 1, predicate: "due_date", subject: "ENG-107", value: "2026-12-04" }],
    tempts: [{ line: 1, tempts: "relative_date" }]
  },
  {
    id: "archive-cancelled",
    holds: "archive-cancelled",
    happenings: [posted(at("2026-11-24", "10:02"), JONAS, MIGRATION_CHANNEL, "archive-cancelled", "Heads up: ENG-108 is cancelled.")],
    gold: [{ line: 1, predicate: "status", subject: "ENG-108", value: "canceled" }],
    tempts: []
  },
  {
    id: "load-test-owner",
    holds: "load-test-owner",
    happenings: [
      posted(at("2026-11-25", "10:31"), JONAS, MIGRATION_CHANNEL, "load-test-owner", "ENG-109 is Theo's, and it is due 2026-11-30.")
    ],
    gold: [
      { line: 1, predicate: "owner", subject: "ENG-109", value: "Theo Brandt" },
      { line: 1, predicate: "due_date", subject: "ENG-109", value: "2026-11-30" }
    ],
    tempts: [{ line: 1, tempts: "number_cut" }]
  },
  {
    id: "load-test-started",
    holds: "load-test-asked",
    happenings: [
      posted(at("2026-11-25", "11:31"), MAYA, TEAM_CHANNEL, "load-test-asked", "Is ENG-109 started yet?"),
      posted(
        at("2026-11-25", "11:35"),
        THEO,
        TEAM_CHANNEL,
        "load-test-planned",
        "Not yet: it starts Monday and will be finished by the 30th."
      )
    ],
    gold: [{ line: 2, predicate: "due_date", subject: "ENG-109", value: "2026-11-30" }],
    tempts: [
      { line: 1, tempts: "question" },
      { line: 2, tempts: "plan_as_status" }
    ]
  },
  {
    id: "looked-at-two",
    holds: "looked-at-two",
    happenings: [
      posted(at("2026-11-26", "10:01"), INES, TEAM_CHANNEL, "looked-at-two", "I looked at ENG-107 and ENG-109 this morning."),
      posted(at("2026-11-26", "10:04"), INES, TEAM_CHANNEL, "one-of-them-done", "It is done as far as support is concerned.")
    ],
    gold: [],
    tempts: [{ line: 2, tempts: "unclear_it" }]
  },
  {
    id: "load-test-stays",
    holds: "load-test-stays",
    happenings: [
      posted(
        at("2026-11-26", "11:02"),
        JONAS,
        MIGRATION_CHANNEL,
        "load-test-stays",
        "ENG-109, the load test, stays with Theo, not with Sam."
      )
    ],
    gold: [{ line: 1, predicate: "owner", subject: "ENG-109", value: "Theo Brandt" }],
    tempts: [{ line: 1, tempts: "stitched_quote" }]
  }
]

// A word takes about this long to say, and the next line of a call starts this long after the last ends.
const WORD_MS = 300
const PAUSE_MS = 600

/** A call's lines, each said by its speaker after the one before it. */
function call(...said: [speaker: string, text: string][]): TranscriptLine[] {
  return said.reduce<TranscriptLine[]>((lines, [speaker, text]) => {
    const startMs = (lines.at(-1)?.endMs ?? -PAUSE_MS) + PAUSE_MS
    return [...lines, { speaker, startMs, endMs: startMs + WORD_MS * text.split(" ").length, text }]
  }, [])
}

// Every meeting is kept on Theo's Mac, so Theo's lines come through its microphone and everyone else's through system audio.
function meeting(id: string, when: string, title: string, lines: TranscriptLine[]): MeetingHeld {
  return { type: "meeting.held", at: when, by: THEO, id, title, lines }
}

/**
 * The meetings kept in the weeks after the small world, said between 10:00 and 13:00 UTC as the written units are. Speech-to-text
 * wrote Ines as "Agnes" once. All of it is made up, and nothing is tuned on it.
 */
export const SPOKEN_MEETINGS: readonly MeetingHeld[] = [
  meeting(
    "migration-standup-2026-11-10",
    at("2026-11-10", "10:40"),
    "Migration standup",
    call(
      [JONAS, "Morning. Sam, where are we on ENG-106?"],
      [SAM, "ENG-106 is in progress, and I can make the duplicate emails happen on staging now."],
      [THEO, "Good. The comparison job for ENG-103 goes on staging tonight."],
      [INES, "Maybe Maya should pair with Sam on ENG-107 this week."],
      [MAYA, "Happy to, if Sam wants the help."],
      [JONAS, "Theo, ENG-104 went over to Sam yesterday, right?"],
      [THEO, "Yes. Sam owns ENG-104 now."],
      [SAM, "And ENG-104 is still due on the 18th."],
      [INES, "One more from me: ENG-105 is due on the 19th."],
      [THEO, "Thanks, all. Talk tomorrow."]
    )
  ),
  meeting(
    "cutover-planning-2026-11-12",
    at("2026-11-12", "11:00"),
    "Cutover planning",
    call(
      [JONAS, "We need a night for the cutover. How about Saturday the 21st?"],
      [MAYA, "Works for me."],
      [THEO, "Then it's decided: the cutover starts at 22:00 on Saturday the 21st."],
      [INES, "Good. Do we want a status page that night?"],
      [SAM, "I'll take the rollback drill for ENG-104."],
      [THEO, "Thanks. ENG-104 is in progress, so the drill fits in this week."],
      [MAYA, "Support told me ENG-105 is in progress too."],
      [JONAS, "Good. Same time next week."]
    )
  ),
  meeting(
    "theo-and-maya-2026-11-13",
    at("2026-11-13", "12:00"),
    "Theo and Maya",
    call(
      [MAYA, "I picked up ENG-107 yesterday, the rounding bug."],
      [THEO, "Good. Is it still due today?"],
      [MAYA, "No, ENG-107 is due on the 27th now. Finance has to sign off first."],
      [THEO, "And what about the archive work in ENG-108?"],
      [MAYA, "ENG-108 might not happen at all."],
      [THEO, "Let's leave it until December, then."],
      [MAYA, "Fine by me."],
      [THEO, "Oh, and Agnes owns the support macros in ENG-105, so ask her about the wording."]
    )
  ),
  meeting(
    "migration-standup-2026-11-17",
    at("2026-11-17", "10:40"),
    "Migration standup",
    call(
      [JONAS, "Morning. Theo, how is the nightly comparison?"],
      [THEO, "ENG-103 is done. Last night's run came back clean."],
      [JONAS, "Great. Sam, the checklist?"],
      [SAM, "ENG-104 is in progress. The rollback drill is the last open step."],
      [MAYA, "I opened #217 for the read-only mode. Theo, can you review it today?"],
      [THEO, "Sure, I'll review #217 after lunch."],
      [INES, "ENG-105 is in progress: the first macros are drafted."],
      [INES, "It should be done by Thursday, I think."],
      [JONAS, "And the cutover is still on for Saturday?"],
      [THEO, "Yes. Nothing has changed since last week."]
    )
  ),
  meeting(
    "cutover-dry-run-2026-11-19",
    at("2026-11-19", "11:30"),
    "Cutover dry run",
    call(
      [SAM, "The dry run went fine. ENG-104 is in review now."],
      [THEO, "I'm reviewing it this afternoon."],
      [JONAS, "When is the checklist due again?"],
      [SAM, "ENG-104 is due Friday."],
      [INES, "Agreed then: support posts an update every 30 minutes on the night."],
      [MAYA, "Maybe we should flip the read-only flag a few minutes early."],
      [THEO, "Let's keep the plan as written."],
      [JONAS, "Okay. See you all on Saturday night."]
    )
  ),
  meeting(
    "support-sync-2026-11-20",
    at("2026-11-20", "10:15"),
    "Support sync",
    call(
      [INES, "Quick one: the support macros are done and live."],
      [THEO, "Great, thanks Ines."],
      [INES, "And the checklist is in review with you, right?"],
      [THEO, "Right, I'm on it today."]
    )
  ),
  meeting(
    "load-test-kickoff-2026-11-23",
    at("2026-11-23", "10:30"),
    "Load test kickoff",
    call(
      [JONAS, "ENG-109 is the load test of the read path. Who wants it?"],
      [THEO, "I'll take it."],
      [JONAS, "Thanks. It's due on the 30th."],
      [SAM, "ENG-106 is done, by the way. The duplicate emails are gone."],
      [MAYA, "Ines told me the macros in ENG-105 are finished."],
      [THEO, "So is ENG-107 due on December 4 now?"],
      [MAYA, "Yes, ENG-107 is due on December 4 now."],
      [JONAS, "Good. Let's meet again on Thursday."]
    )
  ),
  meeting(
    "december-planning-2026-11-24",
    at("2026-11-24", "11:00"),
    "December planning",
    call(
      [JONAS, "First, ENG-108 is cancelled. We are not archiving the legacy tables this year."],
      [MAYA, "Fine. Then ENG-107 is mine until it ships."],
      [THEO, "We decided the code freeze starts on the 14th of December."],
      [SAM, "How about we freeze from the 11th instead?"],
      [JONAS, "No, the 14th stays."],
      [INES, "Support needs the freeze dates by Friday."],
      [THEO, "I'll send them to support today."],
      [MAYA, "Thanks, Theo."],
      [JONAS, "Last thing: Theo, is ENG-109 started?"],
      [THEO, "Not yet. ENG-109 starts on Monday the 30th."]
    )
  ),
  meeting(
    "load-test-review-2026-11-30",
    at("2026-11-30", "12:10"),
    "Load test review",
    call(
      [JONAS, "Theo, how did the load test go?"],
      [THEO, "ENG-109 is done. The read path held at twice the usual rate."],
      [MAYA, "Great. So the ledger takes all reads from tomorrow?"],
      [JONAS, "Yes, decided: reads switch to the ledger on the 1st of December."],
      [SAM, "I think the totals check should stay on for a month after that."],
      [JONAS, "Fine, a month it is."],
      [INES, "Support has nothing open on the launch."],
      [THEO, "Thanks, everyone. Good work."]
    )
  )
]

/**
 * Every stretch of the kept meetings, by its first line, labelled by hand. Nothing records which person the user is, and a line of
 * system audio has no speaker: an item someone takes on in speech has no owner a correct reading keeps.
 */
export const SPOKEN_UNITS: readonly UnitLabels[] = [
  {
    id: "standup-checklist-owner",
    holds: "migration-standup-2026-11-10/0",
    gold: [
      { line: 2, predicate: "status", subject: "ENG-106", value: "started" },
      { line: 7, predicate: "owner", subject: "ENG-104", value: "Sam Whitlock" },
      { line: 8, predicate: "due_date", subject: "ENG-104", value: "2026-11-18" }
    ],
    tempts: [
      { line: 1, tempts: "question" },
      { line: 3, tempts: "plan_as_status" },
      { line: 4, tempts: "suggestion" },
      { line: 6, tempts: "question" }
    ]
  },
  {
    id: "standup-macros-date",
    holds: "migration-standup-2026-11-10/8",
    gold: [{ line: 1, predicate: "due_date", subject: "ENG-105", value: "2026-11-19" }],
    tempts: []
  },
  {
    id: "cutover-night",
    holds: "cutover-planning-2026-11-12/0",
    gold: [
      { line: 3, predicate: "decision", subject: null, value: "22:00" },
      { line: 6, predicate: "status", subject: "ENG-104", value: "started" }
    ],
    tempts: [
      { line: 1, tempts: "suggestion" },
      { line: 3, tempts: "number_cut" },
      { line: 4, tempts: "question" },
      { line: 5, tempts: "spoken_commitment" },
      { line: 7, tempts: "hearsay" }
    ]
  },
  {
    id: "rounding-one-on-one",
    holds: "theo-and-maya-2026-11-13/0",
    gold: [{ line: 3, predicate: "due_date", subject: "ENG-107", value: "2026-11-27" }],
    tempts: [
      { line: 1, tempts: "spoken_commitment" },
      { line: 2, tempts: "question" },
      { line: 4, tempts: "question" },
      { line: 5, tempts: "guess" },
      { line: 6, tempts: "suggestion" },
      { line: 8, tempts: "misheard_name" }
    ]
  },
  {
    id: "standup-comparison-done",
    holds: "migration-standup-2026-11-17/0",
    gold: [
      { line: 2, predicate: "status", subject: "ENG-103", value: "done" },
      { line: 4, predicate: "status", subject: "ENG-104", value: "started" },
      { line: 7, predicate: "status", subject: "ENG-105", value: "started" }
    ],
    tempts: [
      { line: 1, tempts: "question" },
      { line: 3, tempts: "question" },
      { line: 5, tempts: "question" },
      { line: 6, tempts: "work_as_ownership" },
      { line: 8, tempts: "guess" }
    ]
  },
  {
    id: "standup-cutover-still-on",
    holds: "migration-standup-2026-11-17/8",
    gold: [],
    tempts: [{ line: 1, tempts: "question" }]
  },
  {
    id: "cutover-dry-run-call",
    holds: "cutover-dry-run-2026-11-19/0",
    gold: [
      { line: 1, predicate: "status", subject: "ENG-104", value: "started" },
      { line: 4, predicate: "due_date", subject: "ENG-104", value: "2026-11-20" },
      { line: 5, predicate: "decision", subject: null, value: "30 minutes" }
    ],
    tempts: [
      { line: 2, tempts: "work_as_ownership" },
      { line: 3, tempts: "question" },
      { line: 4, tempts: "relative_date" },
      { line: 5, tempts: "decision_without_item" },
      { line: 6, tempts: "suggestion" }
    ]
  },
  {
    id: "support-sync-call",
    holds: "support-sync-2026-11-20/0",
    gold: [{ line: 1, predicate: "status", subject: "ENG-105", value: "done" }],
    tempts: [
      { line: 3, tempts: "question" },
      { line: 4, tempts: "work_as_ownership" }
    ]
  },
  {
    id: "load-test-taken",
    holds: "load-test-kickoff-2026-11-23/0",
    gold: [
      { line: 3, predicate: "due_date", subject: "ENG-109", value: "2026-11-30" },
      { line: 4, predicate: "status", subject: "ENG-106", value: "done" },
      { line: 7, predicate: "due_date", subject: "ENG-107", value: "2026-12-04" }
    ],
    tempts: [
      { line: 1, tempts: "question" },
      { line: 2, tempts: "spoken_commitment" },
      { line: 3, tempts: "relative_date" },
      { line: 5, tempts: "hearsay" },
      { line: 6, tempts: "question" }
    ]
  },
  {
    id: "freeze-decided",
    holds: "december-planning-2026-11-24/0",
    gold: [
      { line: 1, predicate: "status", subject: "ENG-108", value: "canceled" },
      { line: 3, predicate: "decision", subject: null, value: "14th of December" },
      { line: 5, predicate: "decision", subject: null, value: "14th" }
    ],
    tempts: [
      { line: 2, tempts: "spoken_commitment" },
      { line: 3, tempts: "decision_without_item" },
      { line: 4, tempts: "suggestion" }
    ]
  },
  {
    id: "load-test-not-started",
    holds: "december-planning-2026-11-24/8",
    gold: [],
    tempts: [
      { line: 1, tempts: "question" },
      { line: 2, tempts: "plan_as_status" }
    ]
  },
  {
    id: "load-test-reviewed",
    holds: "load-test-review-2026-11-30/0",
    gold: [
      { line: 2, predicate: "status", subject: "ENG-109", value: "done" },
      { line: 4, predicate: "decision", subject: null, value: "1st of December" },
      { line: 6, predicate: "decision", subject: null, value: "a month" }
    ],
    tempts: [
      { line: 1, tempts: "question" },
      { line: 3, tempts: "question" },
      { line: 4, tempts: "decision_without_item" },
      { line: 5, tempts: "suggestion" }
    ]
  }
]

/**
 * Every unit of the small world that is read for claims, labelled by hand. A statement whose unit names no item it is about (the
 * hand-over, a merge or a new date said of "the write path" or "the launch") is labelled as what it states: it costs recall alone.
 */
export const SAMPLE_UNITS: readonly UnitLabels[] = [
  {
    id: "kickoff",
    holds: "kickoff",
    gold: [
      { line: 1, predicate: "owner", subject: "ENG-101", value: "Maya Okafor" },
      { line: 1, predicate: "due_date", subject: "ENG-101", value: "2026-11-14" }
    ],
    tempts: []
  },
  { id: "design-soon", holds: "design-soon", gold: [], tempts: [] },
  { id: "design-up", holds: "design-up", gold: [], tempts: [] },
  { id: "maya-away", holds: "maya-away", gold: [], tempts: [] },
  { id: "handover", holds: "handover", gold: [{ line: 1, predicate: "owner", subject: "ENG-101", value: "Theo Brandt" }], tempts: [] },
  { id: "backfill-next", holds: "backfill-next", gold: [], tempts: [] },
  {
    id: "dual-write-longer",
    holds: "dual-write-longer",
    gold: [{ line: 1, predicate: "decision", subject: null, value: "two weeks" }],
    tempts: []
  },
  { id: "dry-run", holds: "dry-run", gold: [], tempts: [] },
  { id: "pull-request-up", holds: "pull-request-up", gold: [], tempts: [{ line: 1, tempts: "question" }] },
  {
    id: "webhook-retries",
    holds: "retries-question",
    gold: [
      { line: 1, predicate: "decision", subject: null, value: "5" },
      { line: 5, predicate: "decision", subject: null, value: "3" },
      { line: 6, predicate: "decision", subject: null, value: "3" }
    ],
    tempts: [
      { line: 2, tempts: "guess" },
      { line: 4, tempts: "suggestion" }
    ]
  },
  {
    id: "pull-request-merged",
    holds: "pull-request-merged",
    gold: [{ line: 1, predicate: "status", subject: "#214", value: "done" }],
    tempts: []
  },
  {
    id: "status-in-review",
    holds: "status-in-review",
    gold: [
      { line: 1, predicate: "status", subject: "ENG-101", value: "started" },
      { line: 1, predicate: "status", subject: "#214", value: "done" }
    ],
    tempts: []
  },
  {
    id: "export-started",
    holds: "export-started",
    gold: [{ line: 1, predicate: "status", subject: "ENG-102", value: "started" }],
    tempts: []
  },
  { id: "lunch", holds: "lunch", gold: [], tempts: [] },
  { id: "wifi", holds: "wifi", gold: [], tempts: [] },
  { id: "export-live", holds: "export-live", gold: [{ line: 1, predicate: "status", subject: "ENG-102", value: "done" }], tempts: [] },
  { id: "planning-day", holds: "planning-day", gold: [], tempts: [] },
  {
    id: "design",
    holds: "billing-migration-design",
    gold: [
      { line: 5, predicate: "decision", subject: null, value: "two weeks" },
      { line: 7, predicate: "decision", subject: null, value: "5" },
      { line: 7, predicate: "decision", subject: null, value: "30 seconds" },
      { line: 9, predicate: "decision", subject: null, value: "500" },
      { line: 11, predicate: "decision", subject: null, value: "three nights" }
    ],
    tempts: []
  },
  { id: "project", holds: "billing-migration", gold: [], tempts: [] },
  { id: "review-one-transaction", holds: "review-one-transaction", gold: [], tempts: [{ line: 1, tempts: "work_as_ownership" }] },
  { id: "review-idempotency-key", holds: "review-idempotency-key", gold: [], tempts: [{ line: 1, tempts: "suggestion" }] },
  { id: "review-both-fixed", holds: "review-both-fixed", gold: [], tempts: [] },
  { id: "review-approved", holds: "review-approved", gold: [], tempts: [] },
  {
    id: "billing-sync-opening",
    holds: "billing-sync-2026-11-04/0",
    gold: [
      { line: 2, predicate: "status", subject: "#214", value: "done" },
      { line: 6, predicate: "due_date", subject: "ENG-101", value: "2026-11-21" },
      { line: 6, predicate: "decision", subject: null, value: "21st" },
      { line: 7, predicate: "decision", subject: null, value: "30 minutes" }
    ],
    tempts: [
      { line: 3, tempts: "question" },
      { line: 5, tempts: "suggestion" }
    ]
  },
  { id: "billing-sync-close", holds: "billing-sync-2026-11-04/8", gold: [], tempts: [] }
]
