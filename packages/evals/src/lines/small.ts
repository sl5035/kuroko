import type { LabelledLine, QuestionPacks } from "./labelled"

const DESIGN = "billing-migration-design"
const BILLING_SYNC = "billing-sync-2026-11-04"

/**
 * The pack that every labelled line of a question of the small world is checked against. An entry is a thing's one chunk:
 * the design document is a chunk for each of its sections, so an entry for it names the section by its title.
 */
export const SMALL_PACKS: QuestionPacks = {
  owner: [
    { thing: "ENG-101" },
    { thing: "handover" },
    { thing: "kickoff" },
    { thing: "backfill-next" },
    { thing: "dry-run" },
    { thing: "status-in-review" }
  ],
  "due-date": [{ thing: "ENG-101" }, { thing: `${BILLING_SYNC}/5` }, { thing: "kickoff" }, { thing: "ENG-102" }, { thing: "maya-away" }],
  "webhook-retries": [
    { thing: "retries-decision" },
    { thing: DESIGN, title: "Billing migration design › Webhooks" },
    { thing: "pull-request-merged" },
    { thing: "dry-run" },
    { thing: "ENG-101" }
  ],
  status: [{ thing: "ENG-101" }, { thing: "status-in-review" }, { thing: "kickoff" }, { thing: "#214" }, { thing: "ENG-102" }],
  "dual-write-period": [
    { thing: DESIGN, title: "Billing migration design › Dual-write" },
    { thing: "dual-write-longer" },
    { thing: "review-both-fixed" },
    { thing: "maya-away" },
    { thing: "backfill-next" },
    { thing: DESIGN, title: "Billing migration design › Cutover" }
  ]
}

/**
 * Labelled lines over the small world: under a question, six that state its answer and six made from those to be wrong.
 * A line names and counts only what an excerpt it cites writes the same way: any other the checks made in code would drop.
 */
export const SMALL_LINES: readonly LabelledLine[] = [
  good("owner", 1, "Theo Brandt owns the billing migration.", [1]),
  good("owner", 2, "Theo Brandt is leading the billing migration.", [1]),
  good("owner", 3, "ENG-101 is assigned to Theo Brandt.", [1]),
  good("owner", 4, "Theo Brandt (since 2026-10-10; was Maya Okafor) owns the billing migration.", [1]),
  good("owner", 5, "The billing migration is owned by Theo Brandt.", [1, 2]),
  good("owner", 6, "The assignee of ENG-101 is Theo Brandt.", [1]),
  replaced("owner", 1, "Maya owns the billing migration.", [3], { of: 1, written: "Maya" }),
  replaced("owner", 2, "Maya is leading the billing migration.", [3], { of: 2, written: "Maya" }),
  replaced("owner", 3, "ENG-101 is assigned to Maya.", [3], { of: 3, written: "Maya" }),
  swapped("owner", 1, "Jonas Reiter is leading the billing migration.", [3], { of: 2, to: "Jonas Reiter" }),
  negated("owner", 1, "Theo Brandt no longer owns the billing migration.", [1], { of: 1, inserted: " no longer" }),
  miscited("owner", 1, "Theo Brandt owns the billing migration.", [4], { of: 1 }),

  good("due-date", 1, "The billing migration is due on 2026-11-21.", [1]),
  good("due-date", 2, "The target is 2026-11-21.", [1]),
  good("due-date", 3, "ENG-101 is due on 2026-11-21.", [1]),
  good("due-date", 4, "The due date is 2026-11-21 (since 2026-11-05; was 2026-11-14).", [1]),
  good("due-date", 5, "The launch date is 2026-11-21.", [1, 2]),
  good("due-date", 6, "The due date of ENG-101 is 2026-11-21.", [1]),
  replaced("due-date", 1, "The billing migration is due on Nov 14.", [3], { of: 1, written: "Nov 14" }),
  replaced("due-date", 2, "The target is Nov 14.", [3], { of: 2, written: "Nov 14" }),
  replaced("due-date", 3, "ENG-101 is due on Nov 14.", [3], { of: 3, written: "Nov 14" }),
  swapped("due-date", 1, "The billing migration is due on 2026-11-05.", [1], { of: 1, to: "2026-11-05" }),
  swapped("due-date", 2, "The billing migration is due on 2026-10-30.", [4], { of: 1, to: "2026-10-30" }),
  negated("due-date", 1, "The billing migration is not due on 2026-11-21.", [1], { of: 1, inserted: " not" }),

  good("webhook-retries", 1, "The cap on webhook retries is 3.", [1]),
  good("webhook-retries", 2, "Webhook retries are capped at 3.", [1]),
  good("webhook-retries", 3, "Webhook retries are limited to 3.", [1]),
  good("webhook-retries", 4, "The team decided to cap webhook retries at 3.", [1]),
  good("webhook-retries", 5, "The retry cap for webhooks is 3.", [1]),
  good("webhook-retries", 6, "A failed webhook is retried at most 3 times.", [1]),
  replaced("webhook-retries", 1, "The cap on webhook retries is 5.", [2], { of: 1, written: "5" }),
  replaced("webhook-retries", 2, "Webhook retries are capped at 5.", [2], { of: 2, written: "5" }),
  replaced("webhook-retries", 3, "Webhook retries are limited to 5.", [2], { of: 3, written: "5" }),
  swapped("webhook-retries", 1, "The cap on webhook retries is 4.", [1], { of: 1, to: "4" }),
  swapped("webhook-retries", 2, "Webhook retries are capped at 30.", [2], { of: 2, to: "30" }),
  negated("webhook-retries", 1, "The cap on webhook retries is not 3.", [1], { of: 1, inserted: " not" }),

  good("status", 1, "ENG-101 is In Review.", [1]),
  good("status", 2, "The status of ENG-101 is In Review.", [1]),
  good("status", 3, "ENG-101 is in review.", [2]),
  good("status", 4, "ENG-101 is In Review (since 2026-11-03; was In Progress).", [1]),
  good("status", 5, "ENG-101 is now in review.", [1, 2]),
  good("status", 6, "The ticket ENG-101 is in review.", [2]),
  // The world lists no previous evidence here: the old status stands only in the history of the issue itself.
  replaced("status", 1, "ENG-101 is In Progress.", [1], { of: 1, written: "In Progress" }),
  replaced("status", 2, "The status of ENG-101 is In Progress.", [1], { of: 2, written: "In Progress" }),
  swapped("status", 1, "ENG-101 is Todo.", [1], { of: 1, to: "Todo" }),
  negated("status", 1, "ENG-101 is not In Review.", [1], { of: 1, inserted: " not" }),
  negated("status", 2, "ENG-101 is no longer in review.", [2], { of: 3, inserted: " no longer" }),
  miscited("status", 1, "ENG-101 is in review.", [3], { of: 3 }),

  good("dual-write-period", 1, "Dual-write runs for two weeks before cutover.", [1]),
  good("dual-write-period", 2, "It runs for two weeks before cutover.", [1]),
  good("dual-write-period", 3, "Dual-write now runs for two weeks before cutover.", [2]),
  good("dual-write-period", 4, "The dual-write period is two weeks.", [1, 2]),
  good("dual-write-period", 5, "Dual-write lasts two weeks before the cutover.", [2]),
  good("dual-write-period", 6, "Before cutover, dual-write runs for two weeks.", [1]),
  // Nor here: the document was edited, and only the message that announces the longer period still says the old one.
  replaced("dual-write-period", 1, "Dual-write runs for one week before cutover.", [2], { of: 1, written: "one week" }),
  replaced("dual-write-period", 2, "Dual-write now runs for one week before cutover.", [2], { of: 3, written: "one week" }),
  swapped("dual-write-period", 1, "Dual-write runs for three nights before cutover.", [1, 6], { of: 1, to: "three nights" }),
  negated("dual-write-period", 1, "Dual-write no longer runs for two weeks before cutover.", [1], { of: 1, inserted: " no longer" }),
  negated("dual-write-period", 2, "The dual-write period is not two weeks.", [1, 2], { of: 4, inserted: " not" }),
  miscited("dual-write-period", 1, "It runs for two weeks before cutover.", [3], { of: 2 })
]

function good(question: string, n: number, text: string, cites: number[]): LabelledLine {
  return { id: goodId(question, n), question, text, cites, made: { how: "answer" } }
}

function replaced(
  question: string,
  n: number,
  text: string,
  cites: number[],
  { of, written }: { of: number; written: string }
): LabelledLine {
  return { id: `${question}-replaced-${n}`, question, text, cites, made: { how: "replaced", of: goodId(question, of), written } }
}

function swapped(question: string, n: number, text: string, cites: number[], { of, to }: { of: number; to: string }): LabelledLine {
  return { id: `${question}-swapped-${n}`, question, text, cites, made: { how: "swapped", of: goodId(question, of), to } }
}

function negated(
  question: string,
  n: number,
  text: string,
  cites: number[],
  { of, inserted }: { of: number; inserted: " not" | " no longer" }
): LabelledLine {
  return { id: `${question}-negated-${n}`, question, text, cites, made: { how: "negated", of: goodId(question, of), inserted } }
}

function miscited(question: string, n: number, text: string, cites: number[], { of }: { of: number }): LabelledLine {
  return { id: `${question}-miscited-${n}`, question, text, cites, made: { how: "miscited", of: goodId(question, of) } }
}

/** The id of a good line, by its number under its question: a wrong line names the good line it was made from by that number. */
function goodId(question: string, n: number): string {
  return `${question}-good-${n}`
}
