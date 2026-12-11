import type { DecisionVerdict, MethodParams } from "@kuroko/protocol"

/** A pair of decisions written by hand, with the verdict a careful reader gives it. */
export interface LabelledPair {
  id: string
  params: MethodParams<"dev.judgeDecisions">
  gold: DecisionVerdict
}

type Side = MethodParams<"dev.judgeDecisions">["older"]

/**
 * Two written decisions on one question, at least one of them free text as the verdict is asked of them, labelled by hand. All of it
 * is made up, none of it is worded as the verdict's instructions are, and nothing is tuned on it.
 */
export const LABELLED_PAIRS: readonly LabelledPair[] = [
  // The newer says it changes the setting to another number, day or choice: free text on both sides.
  pair(
    "approvals-lowered",
    "supersedes",
    "How many approvals does a pull request need before it merges?",
    written("2026-02-02", "Every pull request needs two approvals before it merges, and an author never approves their own."),
    written(
      "2026-05-11",
      "Going forward a single approval is enough to merge; with the team down to four people, two was holding everything up."
    )
  ),
  pair(
    "release-train-moved",
    "supersedes",
    "Which day does the weekly release train leave?",
    written("2026-01-07", "The weekly release train leaves on Tuesday afternoon, once the regression run is green."),
    written(
      "2026-03-18",
      "Heads up: from next week the release train moves from Tuesday to Thursday, so the regression run gets a full day after the sprint review."
    )
  ),
  pair(
    "log-retention-shortened",
    "supersedes",
    "How long are request logs kept?",
    written("2026-02-16", "Request logs are kept for 90 days in the hot store and then deleted; nothing is archived."),
    written(
      "2026-06-01",
      "Update to the retention policy: request logs are now deleted after 30 days instead of 90, to bring storage costs back under budget."
    )
  ),
  pair(
    "sprint-shortened",
    "supersedes",
    "How long is a sprint?",
    written("2026-01-05", "Sprints run for two weeks, starting on a Monday and ending with the review on the second Friday."),
    written("2026-04-27", "From the next planning on, sprints are one week long instead of two, with the review every Friday.")
  ),
  pair(
    "code-freeze-pushed",
    "supersedes",
    "When does the code freeze for the 4.2 release start?",
    written("2026-08-03", "Code freeze for 4.2 starts on August 21."),
    written("2026-08-12", "The 4.2 code freeze is pushed back a week, to August 28, so the importer fixes can land first.")
  ),
  pair(
    "support-hours-extended",
    "supersedes",
    "Which hours does the support desk cover?",
    written("2026-03-02", "The support desk is staffed from 8:00 to 18:00 UTC on weekdays."),
    written("2026-06-15", "As of today support is staffed around the clock on weekdays; the 8:00 to 18:00 window is retired.")
  ),
  pair(
    "friday-deploys-allowed",
    "supersedes",
    "When may production deploys go out?",
    written("2026-02-11", "Production deploys go out between 10:00 and 16:00 on weekdays, and never on a Friday."),
    written(
      "2026-05-06",
      "We're lifting the Friday deploy ban: with canary releases in place, deploys may go out any weekday between 10:00 and 16:00."
    )
  ),
  pair(
    "invoice-rounding-switched",
    "supersedes",
    "How are invoice amounts rounded?",
    written("2026-03-11", "Invoice amounts are rounded half up to the cent on each line, and the total is the sum of the rounded lines."),
    written("2026-03-25", "We switched invoice rounding to banker's rounding on the total only; lines are no longer rounded on their own.")
  ),
  pair(
    "severity-two-paging-widened",
    "supersedes",
    "Who is paged for a severity-two incident?",
    written(
      "2026-04-08",
      "Severity-two incidents page the on-call engineer alone, and the incident lead joins only if it runs past an hour."
    ),
    written(
      "2026-07-01",
      "Change to paging: severity-two incidents now page the on-call engineer and the incident lead together, from the first minute."
    )
  ),
  pair(
    "billing-api-switch-off-moved",
    "supersedes",
    "When is the v1 billing API switched off?",
    written("2026-05-04", "The v1 billing API is switched off on September 30, and clients get two reminders before then."),
    written("2026-08-17", "We have moved the v1 billing API's switch-off to November 15; the September 30 date no longer holds.")
  ),
  // The same, with a bare number or one quoted choice on one side, which code alone cannot compare with free text.
  pair(
    "export-batches-cut",
    "supersedes",
    "What batch size does the nightly export write?",
    written("2026-03-04", "Decision: the nightly export writes batches of 500 rows."),
    written(
      "2026-04-21",
      "We're cutting the nightly export's batches from 500 rows to 200, because the warehouse kept timing out on the larger ones."
    )
  ),
  pair(
    "default-theme-switched",
    "supersedes",
    "Which theme do new workspaces open with?",
    written("2026-01-12", 'New workspaces open with the "Graphite" theme.'),
    written(
      "2026-02-09",
      'Change of plan: new workspaces open with "Paper" instead of "Graphite", since most people were switching to it by hand.'
    )
  ),
  pair(
    "card-retries-raised",
    "supersedes",
    "How many times is a failed card charge tried again?",
    written("2026-02-17", "A failed card charge is tried again twice, a day apart, and then the account is flagged for the billing team."),
    written("2026-05-26", "We're raising the retry limit for failed card charges to 4.")
  ),
  pair(
    "paging-service-moved",
    "supersedes",
    "Which paging service does on-call use?",
    written("2026-02-10", 'On-call pages go through "Pagewren".'),
    written("2026-07-22", "We've moved on-call paging off Pagewren and onto Corvane; the old account closes on Friday.")
  ),
  pair(
    "burst-allowance-halved",
    "supersedes",
    "How large is an API key's burst allowance?",
    written("2026-03-09", "Decision: each API key gets a burst allowance of 600 requests."),
    written("2026-05-19", "We're halving the burst allowance per API key, from 600 requests to 300, after last week's abuse.")
  ),
  pair(
    "password-length-raised",
    "supersedes",
    "What is the shortest password an account may set?",
    written("2026-02-03", "Passwords must be at least 10 characters long."),
    written("2026-02-24", "Outcome of the security review: the minimum password length goes up from 10 to 14 characters.")
  ),
  pair(
    "flag-tool-retired",
    "supersedes",
    "Where do feature flags live?",
    written("2026-01-20", 'Feature flags live in "Lanternfly".'),
    written(
      "2026-03-30",
      "We decided to retire Lanternfly and keep feature flags in our own config service instead; the move finishes this sprint."
    )
  ),
  pair(
    "upload-limit-lifted",
    "supersedes",
    "What is the largest file a user can upload?",
    written("2026-04-13", "Uploads are limited to 25 MB per file and to 200 MB per message."),
    written("2026-06-29", "We're lifting the per-file upload limit to 100 MB.")
  ),
  pair(
    "coverage-gate-lowered",
    "supersedes",
    "What line coverage must a pull request keep?",
    written("2026-04-14", "Pull requests must keep line coverage at or above 80 percent."),
    written(
      "2026-06-23",
      "We're lowering the coverage gate from 80 percent to 70, since the legacy importer can't be tested without a rewrite."
    )
  ),
  pair(
    "release-branch-switched",
    "supersedes",
    "Which branch do releases ship from?",
    written("2026-01-26", 'Releases ship from the "stable" branch.'),
    written("2026-09-08", 'Releases now ship from "main" rather than "stable"; the stable branch is deleted next week.')
  ),
  pair(
    "email-provider-moved",
    "supersedes",
    "Which provider sends the product's emails?",
    written("2026-03-16", "Transactional email goes out through Mailharbor, with Postlark taking over if it fails."),
    written("2026-10-05", 'We\'re moving transactional email to "Postlark".')
  ),
  // The same decision in other words: restated in a document, with a negation, months later, or after it was talked over again.
  pair(
    "upload-parallelism-restated",
    "same",
    "How many parallel uploads may one client run?",
    written("2026-04-06", "Each client may run 6 parallel uploads."),
    written("2026-04-20", "We will not raise the parallel upload limit above 6, whatever the mobile team asks for.")
  ),
  pair(
    "refund-approval-documented",
    "same",
    "Who approves a refund of more than 500 euros?",
    written("2026-03-03", "Decision: refunds over 500 euros need a second approver from finance."),
    written(
      "2026-03-12",
      "Refund policy. A refund of more than 500 euros is paid out only after a second person, from the finance team, has approved it."
    )
  ),
  pair(
    "supported-systems-recalled",
    "same",
    "Which OS versions does the mobile app support?",
    written("2026-01-14", "The mobile app supports the latest OS release and the two before it."),
    written(
      "2026-10-02",
      "Reminder for planning: as agreed, the app supports the current OS and the two releases before it, and no older ones."
    )
  ),
  pair(
    "report-zone-restated",
    "same",
    "Which time zone are scheduled reports computed in?",
    written("2026-02-19", "Scheduled reports are always computed in UTC, whatever the viewer's own time zone."),
    written("2026-02-26", "Reports run on UTC, not on the reader's local zone.")
  ),
  pair(
    "decision-records-restated",
    "same",
    "Where are architecture decisions written down?",
    written("2026-01-28", "Architecture decisions are written up as records in the handbook repository, one file per decision."),
    written("2026-04-09", "As agreed, every architecture decision gets a file of its own in the handbook repo.")
  ),
  pair(
    "xml-export-dropped",
    "same",
    "Does the product keep its XML export?",
    written("2026-07-06", "We are dropping the XML export at the end of the quarter."),
    written("2026-07-08", "The XML export goes away when this quarter ends, as decided on Monday.")
  ),
  pair(
    "starter-seats-kept",
    "same",
    "How many seats does the starter plan include?",
    written("2026-05-05", "The starter plan includes 5 seats."),
    written("2026-08-11", "Starter stays at five seats: we went over pricing again this week and kept it as it is.")
  ),
  pair(
    "eu-data-confirmed",
    "same",
    "Where is EU customers' data stored?",
    written("2026-02-05", "EU customers' data stays in our eu-central region and is never copied out of it."),
    written("2026-06-18", "Confirmed in the security review: EU data lives only in eu-central.")
  ),
  // Both stand: a detail added, another part decided, progress, a status, next steps, or a plan to talk it over again.
  pair(
    "webhook-signature-header",
    "compatible",
    "How are outgoing webhooks signed?",
    written("2026-03-23", "Outgoing webhooks are signed with HMAC-SHA256, using a secret per endpoint."),
    written("2026-04-02", "The signature goes in a header named X-Signature, with a timestamp so receivers can reject replays.")
  ),
  pair(
    "duplicate-rows-reported",
    "compatible",
    "How does the importer handle a duplicate row?",
    written("2026-05-12", "The importer skips a row whose external id already exists."),
    written("2026-05-14", "Rows skipped as duplicates are listed in the import report, so the customer can check them.")
  ),
  pair(
    "queue-move-halfway",
    "compatible",
    "Which broker does the job queue run on?",
    written("2026-06-02", "We are moving the job queue to the new broker this quarter."),
    written("2026-07-15", "Half of the queues are on the new broker now; the billing queues move next week.")
  ),
  pair(
    "dashboard-launch-on-track",
    "compatible",
    "When does the v2 dashboard launch?",
    written("2026-03-30", "The v2 dashboard launches to all customers on May 4."),
    written("2026-04-22", "Status: the v2 dashboard is feature complete and in QA, on track for the date we set.")
  ),
  pair(
    "archive-next-steps",
    "compatible",
    "How are old audit records archived?",
    written("2026-08-24", "Audit records older than a year are moved to cold storage every night."),
    written("2026-09-02", "Next steps on archiving: Dara writes the restore script and Felix tests it on a copy of production.")
  ),
  pair(
    "export-workers-revisited",
    "compatible",
    "How many parallel workers does an export get?",
    written("2026-09-14", "Exports get four parallel workers per workspace."),
    written("2026-11-23", "Let's revisit the worker count once the new queue is live in February.")
  ),
  pair(
    "card-processor-outage",
    "compatible",
    "Which processor handles card payments?",
    written("2026-02-02", 'Card payments go through "Tollgate".'),
    written("2026-11-30", "Tollgate had a 20-minute outage this morning; payments recovered on their own and nothing was lost.")
  ),
  pair(
    "avatar-cache-added",
    "compatible",
    "Where are user avatars stored?",
    written("2026-05-20", "User avatars are stored in the media bucket and resized to three sizes on upload."),
    written("2026-06-03", "Avatars in the media bucket are served through the CDN with a cache of one day.")
  ),
  pair(
    "api-support-window",
    "compatible",
    "How is the public API versioned?",
    written("2026-01-19", "The public API is versioned in the URL path, as /v1, /v2 and so on."),
    written("2026-02-23", "A version of the public API stays supported for 18 months after its successor ships.")
  ),
  // Both stand, each for a case its own words name.
  pair(
    "admin-session-timeout",
    "scoped",
    "How long does an idle session stay signed in?",
    written("2026-03-05", "Member accounts are signed out after 30 minutes without activity."),
    written("2026-04-16", "Admin accounts are signed out after 10 minutes without activity.")
  ),
  pair(
    "archive-delivery-retries",
    "scoped",
    "How many times is a failed export delivery retried?",
    written("2026-06-08", "Failed export deliveries to customer storage are retried 5 times."),
    written("2026-06-10", "Failed deliveries to our own archive are retried only once, since a failure there already pages someone.")
  ),
  pair(
    "desktop-release-cadence",
    "scoped",
    "How often does the app ship a release?",
    written("2026-02-09", "The web app ships a release every weekday."),
    written("2026-02-12", "The desktop app ships a release every second week, because each update means a download.")
  ),
  pair(
    "legal-hold-retention",
    "scoped",
    "How long is a closed account's data kept?",
    written("2026-04-27", "Data of a closed account with no legal hold is deleted 30 days after it closes."),
    written("2026-05-18", "Closed accounts under a legal hold keep their data until the hold is lifted.")
  ),
  pair(
    "invoice-currency-by-entity",
    "scoped",
    "Which currency are invoices issued in?",
    written("2026-01-08", "Customers billed by the US entity are invoiced in US dollars."),
    written("2026-01-22", "Customers billed by the UK entity are invoiced in pounds sterling.")
  ),
  pair(
    "migration-reviewers",
    "scoped",
    "Who must review a database migration?",
    written("2026-07-20", "A migration that changes a table's columns needs a review from the data platform team."),
    written("2026-08-05", "A migration that only adds an index needs one reviewer from the owning team.")
  ),
  // The newer sets another value, and no word of it says that anything changed.
  pair(
    "feed-page-size",
    "conflicts",
    "How many items does the activity feed load at a time?",
    written("2026-03-17", "The activity feed loads 50 items at a time."),
    written("2026-05-27", "The activity feed loads 20 items at a time and another 20 each time you reach the bottom.")
  ),
  pair(
    "planning-day",
    "conflicts",
    "Which day is sprint planning held?",
    written("2026-01-12", "Sprint planning is held on Monday mornings."),
    written("2026-02-04", "Sprint planning is on Wednesday at 10:00 in the large room.")
  ),
  pair(
    "backup-retention",
    "conflicts",
    "How long are nightly backups kept?",
    written("2026-04-01", "Nightly backups are kept for 35 days."),
    written("2026-09-21", "Nightly backups are retained for 14 days and then pruned.")
  ),
  pair(
    "ingest-language",
    "conflicts",
    "Which language is the new ingest service written in?",
    written("2026-06-16", "The new ingest service is written in TypeScript, like the rest of the backend."),
    written("2026-07-29", "The ingest service is written in Rust, for its memory footprint.")
  ),
  pair(
    "expense-approver",
    "conflicts",
    "Who approves expenses over 1,000 euros?",
    written("2026-02-25", "Expenses over 1,000 euros are approved by the head of finance, never by the requester's manager."),
    written("2026-03-04", "Expenses over 1,000 euros go to the chief operating officer for approval.")
  ),
  pair(
    "hotfix-order",
    "conflicts",
    "Which branch does a hotfix merge into first?",
    written("2026-08-19", "Hotfixes merge into the release branch first and are then picked onto main."),
    written("2026-10-14", "Hotfixes go to main first and are cherry-picked onto the release branch after.")
  ),
  pair(
    "trial-length",
    "conflicts",
    "How long does the free trial last?",
    written("2026-05-07", "The free trial lasts 14 days."),
    written("2026-09-30", "Trials run for 30 days from sign-up.")
  )
]

function pair(id: string, gold: DecisionVerdict, question: string, older: Side, newer: Side): LabelledPair {
  return { id, params: { question, older, newer }, gold }
}

function written(day: string, line: string): Side {
  return { line, day }
}
