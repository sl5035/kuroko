import { GENERATED_SETS } from "../command"
import { type Theme, THEMES, type Topic } from "../themes"

/** What sort of setting a topic is; two projects of a workspace with topics of one kind say alike things in alike words. */
export type TopicKind =
  | "batch"
  | "count"
  | "duration"
  | "first-wave"
  | "hour"
  | "interval"
  | "limit"
  | "retention"
  | "retry-cap"
  | "share"
  | "size"
  | "threshold"
  | "timeout"
  | "vendor"
  | "version"
  | "window"

/** A topic of a team's project: besides how it is first stated, how it is said in other words and a narrower case of it. */
export interface TeamTopic extends Topic {
  kind: TopicKind
  /** The value stated in words that share none of `terms`, which stands where {value} is; it never begins with a name. */
  restatement: string
  /** A case narrower than the topic, as a noun phrase that follows "for", such as "admin accounts". */
  narrower: string
}

/** A kind of project a team runs, with the eight topics each of its projects settles. */
export interface TeamTheme {
  theme: Theme
  topics: readonly TeamTopic[]
}

const FLAGS: Theme = {
  projects: ["Feature flag service", "Flag platform rebuild"],
  prefixes: ["FLAG", "TGL"],
  channels: ["feature-flags", "proj-flags"],
  blurb: "building a feature flag service that every product team switches its features on and off with.",
  goal: "Give every team one place to switch a feature on for some customers, roll it out step by step and turn it off within a minute, without a deploy.",
  tasks: [
    {
      title: "Flag evaluation library",
      detail: "What each service calls to ask whether a flag is on for a customer, with a local copy of the rules."
    },
    { title: "Rule editor screen", detail: "Where a product owner picks who gets a flag: by plan, by country or by a list of accounts." },
    { title: "Percentage rollouts", detail: "Turns a flag on for a growing share of customers, the same customers each time." },
    { title: "Change history", detail: "Records who changed which flag, when, and what it was before." },
    { title: "Kill switch", detail: "Turns a flag off everywhere within a minute, even when the rule service is down." },
    { title: "Config push service", detail: "Sends changed rules to every service that holds a local copy." },
    { title: "Unused flag report", detail: "Lists the flags nobody has changed for a long time, with their owners." },
    { title: "Flag import from config files", detail: "Moves the old on and off switches from config files into the new service." },
    { title: "Experiment hooks", detail: "Lets an experiment read which variant a customer got from the flag." },
    { title: "Access roles", detail: "Who may change a flag in production, and who only in staging." },
    { title: "Evaluation load test", detail: "Calls the evaluation path at peak traffic and records where it slows." },
    { title: "Flag naming checks", detail: "Checks a new flag's name against the naming rules before it is saved." },
    { title: "Browser flags", detail: "Flags the web app can read without asking the server on every page." }
  ],
  topics: []
}

const SUPPORT: Theme = {
  projects: ["Help center relaunch", "Support inbox rebuild"],
  prefixes: ["HELP", "SUP"],
  channels: ["support-tools", "proj-helpdesk"],
  blurb: "rebuilding the tools the support team answers customers with, from the inbox to the help center.",
  goal: "Answer every customer from one inbox, find the right help article in two clicks, and never lose a conversation when an agent goes off shift.",
  tasks: [
    { title: "Unified inbox", detail: "Brings email, chat and form requests into one list an agent works through." },
    { title: "Help article search", detail: "Finds the article that answers a customer's question as they type it." },
    { title: "Macro library", detail: "Saved replies an agent can insert and edit, shared across the team." },
    { title: "Routing rules", detail: "Sends a new request to the right queue by product, language and plan." },
    { title: "Website chat", detail: "The box on the website that opens a live conversation with the support team." },
    { title: "Feedback emails", detail: "Asks a customer after a solved request how it went." },
    { title: "Shift handover", detail: "Hands an agent's open conversations to the next shift with their notes." },
    { title: "Article import", detail: "Moves the old help articles into the new help center with their links intact." },
    { title: "Spam filter", detail: "Keeps automated and abusive messages out of the inbox." },
    { title: "Reporting dashboard", detail: "Response times, backlog and how customers rated us, per queue and per week." },
    { title: "Attachment previews", detail: "Shows images and documents a customer sent without downloading them." },
    { title: "Agent permissions", detail: "Who may see which queues, and who may refund or close an account." },
    { title: "Customer history panel", detail: "Shows an agent the customer's earlier requests and their plan beside the conversation." }
  ],
  topics: []
}

/** Days of the week and hours that a window may be: seven of them for each topic that is a window. */
const SEARCH_WINDOWS = [
  "Tuesday 06:00 to 08:00 UTC",
  "Wednesday 05:00 to 07:00 UTC",
  "Sunday 02:00 to 04:00 UTC",
  "Saturday 22:00 to 24:00 UTC",
  "Monday 04:00 to 06:00 UTC",
  "Thursday 03:00 to 05:00 UTC",
  "Sunday 20:00 to 22:00 UTC"
]
const DATABASE_WINDOWS = [
  "Sunday 04:00 to 05:00 UTC",
  "Saturday 23:00 to 24:00 UTC",
  "Wednesday 03:00 to 04:00 UTC",
  "Tuesday 02:00 to 03:00 UTC",
  "Sunday 06:00 to 07:00 UTC",
  "Friday 22:00 to 23:00 UTC",
  "Monday 01:00 to 02:00 UTC"
]
const AUTH_WINDOWS = [
  "Saturday 22:00 to 23:00 UTC",
  "Sunday 03:00 to 04:00 UTC",
  "Tuesday 01:00 to 02:00 UTC",
  "Wednesday 02:00 to 03:00 UTC",
  "Sunday 21:00 to 22:00 UTC",
  "Thursday 04:00 to 05:00 UTC",
  "Monday 00:00 to 01:00 UTC"
]

const SEARCH_TOPICS: readonly TeamTopic[] = [
  {
    kind: "batch",
    name: "the reindex batch size",
    ask: "How many documents should one batch of the reindex hold?",
    question: "How many documents does one batch of the reindex hold?",
    statement: "One batch of the reindex holds {value} documents",
    restatement: "The rebuild works through {value} docs at a time",
    narrower: "the archive index",
    values: ["250", "500", "1,000", "2,000", "4,000", "5,000", "8,000"],
    terms: ["batch", "reindex"]
  },
  {
    kind: "share",
    name: "the share of traffic on the new search",
    ask: "What share of queries should the new search take in the first stage of the rollout?",
    question: "What share of queries does the new search take in the first stage of the rollout?",
    statement: "In the first stage of the rollout the new search takes {value} of queries",
    restatement: "To start with, {value} of what customers type goes to the new engine",
    narrower: "internal staff accounts",
    values: ["1%", "2%", "5%", "10%", "15%", "20%", "30%"],
    terms: ["rollout", "queries"]
  },
  {
    kind: "timeout",
    name: "the query timeout",
    ask: "What timeout do we give a single query before we answer with what we have?",
    question: "What is the timeout of a single search query?",
    statement: "A single query gets a timeout of {value}",
    restatement: "We stop waiting and answer with what we have after {value}",
    narrower: "admin searches",
    values: ["400 ms", "600 ms", "800 ms", "1 second", "1.5 seconds", "2 seconds", "3 seconds"],
    terms: ["query", "timeout"]
  },
  {
    kind: "vendor",
    name: "the vendor for typo data",
    ask: "Whose misspelling data do we license for typo tolerance?",
    question: "Which vendor's misspelling data is licensed for typo tolerance?",
    statement: "The misspelling data is licensed from {value}",
    restatement: "Our lists of common slips of the keyboard come from {value}",
    narrower: "the German dictionary",
    values: ["Lexmoor", "Orthica", "Wordhaven", "Spellcraft Data", "Glossmark", "Typeline", "Varnell Lexica"],
    terms: ["misspelling", "licensed"]
  },
  {
    kind: "window",
    name: "the switchover window",
    ask: "When in the week do we switch the last traffic over?",
    question: "In which window is the last traffic switched to the new search?",
    statement: "The last traffic is switched over in the window {value}",
    restatement: "The remaining customers move across to the new engine during {value}",
    narrower: "the customers in Asia",
    values: SEARCH_WINDOWS,
    terms: ["switched", "window"]
  },
  {
    kind: "limit",
    name: "the cap on synonyms per word",
    ask: "How many synonyms may one word expand into?",
    question: "How many synonyms may one word have at most?",
    statement: "A word may have at most {value} synonyms",
    restatement: "We stop expanding a term after {value} alternatives",
    narrower: "product names",
    values: ["3", "5", "8", "10", "12", "15", "20"],
    terms: ["synonyms", "word"]
  },
  {
    kind: "interval",
    name: "the refresh interval of the index",
    ask: "How quickly should an edit show up in the index?",
    question: "How often does the index pick up changes?",
    statement: "The index picks up changes every {value}",
    restatement: "An edited document shows up in results within {value}",
    narrower: "the help center articles",
    values: ["30 seconds", "1 minute", "2 minutes", "5 minutes", "10 minutes", "15 minutes", "30 minutes"],
    terms: ["index", "changes"]
  },
  {
    kind: "threshold",
    name: "the limit on shadow differences",
    ask: "How often may the new search disagree with the old one before we stop the rollout?",
    question: "On what share of shadow queries may the new search differ from the old one before the rollout stops?",
    statement: "The new search may differ from the old one on at most {value} of shadow queries before we stop the rollout",
    restatement: "We halt if more than {value} of mirrored lookups disagree",
    narrower: "queries with filters",
    values: ["0.5%", "1%", "2%", "3%", "5%", "8%", "10%"],
    terms: ["shadow", "differ"]
  }
]

const MOBILE_TOPICS: readonly TeamTopic[] = [
  {
    kind: "share",
    name: "the size of the staged rollout",
    ask: "What share of users gets the new version on the first day?",
    question: "What share of users gets the new version on the first day of the staged rollout?",
    statement: "On the first day the staged rollout reaches {value} of users",
    restatement: "Day one of the release goes out to {value} of people",
    narrower: "users on tablets",
    values: ["1%", "2%", "5%", "10%", "15%", "20%", "25%"],
    terms: ["staged", "rollout"]
  },
  {
    kind: "version",
    name: "the oldest system version we support",
    ask: "Which is the oldest version of the phone's system the new app still runs on?",
    question: "Which is the oldest system version the new app supports?",
    statement: "The oldest system version the new app supports is {value}",
    restatement: "Phones older than {value} won't get the new app",
    narrower: "the tablet build",
    values: ["version 12", "version 13", "version 14", "version 15", "version 16", "version 17", "version 18"],
    terms: ["oldest", "supports"]
  },
  {
    kind: "retry-cap",
    name: "the retry cap of the sync",
    ask: "How often does the sync retry a failed upload before it gives up and tells the user?",
    question: "How many times does the sync retry a failed upload?",
    statement: "The sync retries a failed upload at most {value} times",
    restatement: "After {value} attempts to send a change, the app stops and shows an error",
    narrower: "photo uploads",
    values: ["2", "3", "4", "5", "6", "8", "10"],
    terms: ["sync", "retries"]
  },
  {
    kind: "vendor",
    name: "the crash reporting vendor",
    ask: "Which crash reporting service do we go with?",
    question: "Which vendor collects the app's crash reports?",
    statement: "Crash reports are collected by {value}",
    restatement: "When the app falls over, the stack trace goes to {value}",
    narrower: "the beta builds",
    values: ["Faultline Labs", "Crashwell", "Tracebloom", "Bugmoor", "Stackfern", "Wreckly", "Panicwell"],
    terms: ["crash", "collected"]
  },
  {
    kind: "count",
    name: "the size of the beta group",
    ask: "How many testers do we want in the beta?",
    question: "How many testers are in the beta group?",
    statement: "The beta group has {value} testers",
    restatement: "We're inviting {value} people to try the early builds",
    narrower: "the tablet beta",
    values: ["100", "150", "200", "300", "500", "800", "1,000"],
    terms: ["beta", "testers"]
  },
  {
    kind: "timeout",
    name: "the offline timeout of the sync",
    ask: "How long should the app wait on the server during a sync before it treats the phone as offline?",
    question: "How long does the app wait on the server during a sync before it treats the phone as offline?",
    statement: "During a sync the app treats the phone as offline after waiting {value} on the server",
    restatement: "If the server hasn't answered in {value}, we assume there's no connection",
    narrower: "the first sync after an upgrade",
    values: ["5 seconds", "8 seconds", "10 seconds", "15 seconds", "20 seconds", "30 seconds", "45 seconds"],
    terms: ["offline", "waiting"]
  },
  {
    kind: "size",
    name: "the cap on local storage",
    ask: "How much space may the app take on a phone for data it keeps for offline use?",
    question: "How much space may the app use on a phone for offline data?",
    statement: "The app keeps at most {value} of offline data on a phone",
    restatement: "We stop storing records on the device once they fill {value}",
    narrower: "phones with little free space",
    values: ["100 MB", "200 MB", "250 MB", "500 MB", "750 MB", "1 GB", "2 GB"],
    terms: ["offline", "data"]
  },
  {
    kind: "duration",
    name: "the code freeze before a store submission",
    ask: "How long before we submit to the stores do we freeze the code?",
    question: "How long before a store submission is the code frozen?",
    statement: "The code is frozen {value} before a store submission",
    restatement: "Nothing merges in the last {value} ahead of sending a build for review",
    narrower: "hotfix releases",
    values: ["2 days", "3 days", "4 days", "5 days", "one week", "10 days", "two weeks"],
    terms: ["frozen", "submission"]
  }
]

const PIPELINE_TOPICS: readonly TeamTopic[] = [
  {
    kind: "retention",
    name: "the retention of the raw stream",
    ask: "How long do we keep raw events in the stream?",
    question: "How long are raw events kept in the stream?",
    statement: "Raw events are kept in the stream for {value}",
    restatement: "We hold on to unprocessed events for {value}",
    narrower: "events that hold personal details",
    values: ["1 day", "3 days", "7 days", "14 days", "21 days", "30 days", "60 days"],
    terms: ["raw", "stream"]
  },
  {
    kind: "window",
    name: "the deduplication window",
    ask: "For how long do we remember an event's id to drop a duplicate?",
    question: "How long is the deduplication window?",
    statement: "The deduplication window is {value}",
    restatement: "An event id is remembered for {value} so that a repeat gets dropped",
    narrower: "events from the mobile apps",
    values: ["1 hour", "6 hours", "12 hours", "24 hours", "48 hours", "72 hours", "96 hours"],
    terms: ["deduplication", "window"]
  },
  {
    kind: "retry-cap",
    name: "the retry cap of the loader",
    ask: "How many times does the loader retry a file before it parks it?",
    question: "How many times does the warehouse loader retry a file?",
    statement: "The loader retries a file at most {value} times before it parks it",
    restatement: "A file that fails {value} times in a row goes to the parking area",
    narrower: "the nightly compaction files",
    values: ["2", "3", "4", "5", "6", "7", "10"],
    terms: ["loader", "retries"]
  },
  {
    kind: "vendor",
    name: "the warehouse vendor",
    ask: "Which warehouse do the new tables live in?",
    question: "Which vendor's warehouse holds the new tables?",
    statement: "The new tables live in the warehouse of {value}",
    restatement: "Everything we load from now on is hosted by {value}",
    narrower: "the finance team's data",
    values: ["Glacierbase", "Stratalake", "Cinderhouse", "Tidewell Data", "Quarrystone", "Ferncloud", "Larchbay"],
    terms: ["warehouse", "tables"]
  },
  {
    kind: "first-wave",
    name: "the size of the first dashboard cutover",
    ask: "How many dashboards do we move in the first wave?",
    question: "How many dashboards move in the first wave of the cutover?",
    statement: "The first wave of the cutover moves {value} dashboards",
    restatement: "We repoint {value} reports to the new data to begin with",
    narrower: "the executive reports",
    values: ["4", "6", "8", "10", "12", "16", "20"],
    terms: ["wave", "dashboards"]
  },
  {
    kind: "interval",
    name: "the freshness target of the warehouse",
    ask: "How fresh does the data in the warehouse have to be?",
    question: "Within how long must an event reach the warehouse?",
    statement: "An event must reach the warehouse within {value}",
    restatement: "Anything a user does should be queryable no later than {value} afterwards",
    narrower: "the events from the checkout screens",
    values: ["5 minutes", "10 minutes", "15 minutes", "30 minutes", "1 hour", "2 hours", "4 hours"],
    terms: ["event", "reach"]
  },
  {
    kind: "limit",
    name: "the cutoff for late events",
    ask: "How late may an event arrive and still go into the partition of its own day?",
    question: "How late may an event arrive and still land in its own day's partition?",
    statement: "An event that arrives up to {value} late still lands in its own day's partition",
    restatement: "Stragglers older than {value} get filed under the day they showed up",
    narrower: "events replayed by hand",
    values: ["1 day", "2 days", "3 days", "5 days", "7 days", "10 days", "14 days"],
    terms: ["late", "partition"]
  },
  {
    kind: "threshold",
    name: "the alert threshold for empty values",
    ask: "At what share of empty values should a column raise an alert?",
    question: "At what share of null values does a column raise an alert?",
    statement: "A column raises an alert once {value} of its values are null",
    restatement: "Someone gets paged if more than {value} of a field comes through empty",
    narrower: "optional columns",
    values: ["0.1%", "0.5%", "1%", "2%", "5%", "10%", "20%"],
    terms: ["alert", "null"]
  }
]

const AUTH_TOPICS: readonly TeamTopic[] = [
  {
    kind: "duration",
    name: "the lifetime of a session",
    ask: "How long does a session live by default before a person has to sign in again?",
    question: "What is the default lifetime of a session?",
    statement: "By default a session has a lifetime of {value}",
    restatement: "People get signed out automatically after {value}",
    narrower: "admin accounts",
    values: ["1 hour", "4 hours", "8 hours", "12 hours", "24 hours", "3 days", "7 days"],
    terms: ["session", "lifetime"]
  },
  {
    kind: "first-wave",
    name: "the number of customers in the pilot",
    ask: "How many customers do we take into the pilot?",
    question: "How many customers are in the pilot of the new sign-in?",
    statement: "The pilot takes {value} customers",
    restatement: "We start with {value} accounts on the new way of logging in",
    narrower: "customers in Europe",
    values: ["3", "5", "8", "10", "15", "20", "25"],
    terms: ["pilot", "customers"]
  },
  {
    kind: "limit",
    name: "the limit on failed sign-ins",
    ask: "After how many failed sign-ins do we lock an account for a while?",
    question: "After how many failed sign-ins is an account locked?",
    statement: "An account is locked after {value} failed sign-ins in a row",
    restatement: "Get the password wrong {value} times running and you're shut out for a while",
    narrower: "service accounts",
    values: ["3", "4", "5", "6", "8", "10", "12"],
    terms: ["locked", "failed"]
  },
  {
    kind: "vendor",
    name: "the vendor for the identity broker",
    ask: "Which identity broker do we build on?",
    question: "Which vendor's identity broker is the rollout built on?",
    statement: "The rollout is built on the identity broker of {value}",
    restatement: "Logins go through {value} under the hood",
    narrower: "the mobile apps",
    values: ["Keystead", "Passbrook", "Gatewell", "Doorline", "Sentrybell", "Latchford", "Wardmere"],
    terms: ["identity", "broker"]
  },
  {
    kind: "window",
    name: "the maintenance window of the session switch",
    ask: "When do we switch the session service on for everyone?",
    question: "In which window is the session service switched on for everyone?",
    statement: "The session service is switched on for everyone in the window {value}",
    restatement: "Everybody moves to the new login backend during {value}",
    narrower: "the customers on the old plans",
    values: AUTH_WINDOWS,
    terms: ["session", "window"]
  },
  {
    kind: "timeout",
    name: "the expiry of a sign-in link",
    ask: "How long should an emailed sign-in link keep working?",
    question: "How long does an emailed sign-in link stay valid?",
    statement: "An emailed sign-in link stays valid for {value}",
    restatement: "The button in the login email stops working after {value}",
    narrower: "invitations for new users",
    values: ["5 minutes", "10 minutes", "15 minutes", "20 minutes", "30 minutes", "1 hour", "2 hours"],
    terms: ["emailed", "link"]
  },
  {
    kind: "share",
    name: "the share of logins on the new service",
    ask: "What share of logins should the new service take at first?",
    question: "What share of logins goes through the new service in the first stage?",
    statement: "In the first stage the new service handles {value} of logins",
    restatement: "To begin with, {value} of people signing in hit the new code path",
    narrower: "logins from the mobile apps",
    values: ["1%", "5%", "10%", "20%", "25%", "33%", "50%"],
    terms: ["logins", "stage"]
  },
  {
    kind: "duration",
    name: "the length of a lockout",
    ask: "Once an account is locked, how long until it can try again?",
    question: "How long does a locked account stay locked?",
    statement: "A locked account stays locked for {value}",
    restatement: "After too many bad passwords, people wait {value} before they can try again",
    narrower: "accounts with two-factor",
    values: ["5 minutes", "10 minutes", "15 minutes", "30 minutes", "1 hour", "2 hours", "24 hours"],
    terms: ["locked", "stays"]
  }
]

const NOTIFICATIONS_TOPICS: readonly TeamTopic[] = [
  {
    kind: "retry-cap",
    name: "the retry cap of the delivery queue",
    ask: "How many times does the delivery queue retry a message before it gives up?",
    question: "How many times does the delivery queue retry a message?",
    statement: "The delivery queue retries a message at most {value} times",
    restatement: "A push or an email gets {value} attempts before we drop it",
    narrower: "password reset emails",
    values: ["2", "3", "4", "5", "6", "7", "10"],
    terms: ["delivery", "retries"]
  },
  {
    kind: "vendor",
    name: "the text message vendor",
    ask: "Which provider sends our text messages?",
    question: "Which vendor sends the text messages?",
    statement: "Text messages are sent through {value}",
    restatement: "SMS goes out via {value}",
    narrower: "numbers in Canada",
    values: ["Mallow Relay", "Tessera Text", "Corvane", "Pinglark", "Smsworth", "Relaywick", "Chirpstone"],
    terms: ["text", "messages"]
  },
  {
    kind: "hour",
    name: "the hour the digest goes out",
    ask: "At which hour of a person's day does the digest go out?",
    question: "At which hour is the digest email sent?",
    statement: "The digest is sent at {value} in the recipient's own time",
    restatement: "The daily summary email lands at {value} local",
    narrower: "weekend summaries",
    values: ["06:00", "07:00", "07:30", "08:00", "09:00", "12:00", "17:00"],
    terms: ["digest", "sent"]
  },
  {
    kind: "share",
    name: "the first share of traffic on the new service",
    ask: "What share of messages goes through the new service in the first stage?",
    question: "What share of messages goes through the new service in the first stage?",
    statement: "In the first stage {value} of messages go through the new service",
    restatement: "We route {value} of notifications through the rebuilt sender to begin with",
    narrower: "internal test accounts",
    values: ["1%", "5%", "10%", "20%", "25%", "40%", "50%"],
    terms: ["stage", "messages"]
  },
  {
    kind: "window",
    name: "the window for duplicate suppression",
    ask: "Within how many minutes do we count a second identical message as a duplicate?",
    question: "How long is the window in which a second identical message is dropped as a duplicate?",
    statement: "A second identical message within {value} is dropped as a duplicate",
    restatement: "If the same notification comes twice inside {value}, people only see one",
    narrower: "security alerts",
    values: ["1 minute", "2 minutes", "5 minutes", "10 minutes", "15 minutes", "30 minutes", "1 hour"],
    terms: ["identical", "duplicate"]
  },
  {
    kind: "limit",
    name: "the daily cap on pushes",
    ask: "How many push notifications may one person get in a day?",
    question: "How many push notifications may one person get in a day?",
    statement: "One person gets at most {value} push notifications a day",
    restatement: "After {value} alerts on someone's phone in one day, the rest wait for the summary email",
    narrower: "people on the free plan",
    values: ["5", "8", "10", "12", "15", "20", "30"],
    terms: ["push", "notifications"]
  },
  {
    kind: "hour",
    name: "the start of the night hold",
    ask: "From what hour do we hold back notifications at night?",
    question: "From what hour are notifications held back at night?",
    statement: "From {value} notifications are held back until the morning",
    restatement: "Nothing buzzes after {value} local time",
    narrower: "on-call alerts",
    values: ["20:00", "21:00", "21:30", "22:00", "22:30", "23:00", "00:00"],
    terms: ["held", "morning"]
  },
  {
    kind: "retention",
    name: "the retention of delivery logs",
    ask: "How long do we keep the log of what was sent to whom?",
    question: "How long is the log of delivered messages kept?",
    statement: "The log of delivered messages is kept for {value}",
    restatement: "Records of who got which notification are purged after {value}",
    narrower: "marketing email",
    values: ["7 days", "14 days", "30 days", "60 days", "90 days", "180 days", "one year"],
    terms: ["log", "delivered"]
  }
]

const OBSERVABILITY_TOPICS: readonly TeamTopic[] = [
  {
    kind: "retention",
    name: "the retention of searchable logs",
    ask: "How long do logs stay searchable before they move to cold storage?",
    question: "How long do logs stay searchable before they move to cold storage?",
    statement: "Logs stay searchable for {value} before they move to cold storage",
    restatement: "After {value}, old lines go to the archive and drop out of the search box",
    narrower: "audit records",
    values: ["3 days", "7 days", "14 days", "30 days", "45 days", "60 days", "90 days"],
    terms: ["logs", "searchable"]
  },
  {
    kind: "share",
    name: "the sampling rate of traces",
    ask: "What share of traces do we keep in full?",
    question: "What share of traces is kept in full?",
    statement: "We keep {value} of traces in full",
    restatement: "Only {value} of requests are recorded end to end",
    narrower: "requests that end in an error",
    values: ["0.5%", "1%", "5%", "10%", "20%", "25%", "50%"],
    terms: ["traces", "full"]
  },
  {
    kind: "vendor",
    name: "the observability vendor",
    ask: "Whose stack do we move onto?",
    question: "Which vendor's observability stack are the logs and metrics moving onto?",
    statement: "Logs and metrics move onto the stack of {value}",
    restatement: "Our dashboards and alerting will run on {value}",
    narrower: "the security team's logs",
    values: ["Lanternworks", "Beaconry", "Halewick Systems", "Gleamfield", "Watchmoor", "Signalbrook", "Lookfar"],
    terms: ["stack", "metrics"]
  },
  {
    kind: "first-wave",
    name: "the number of services in the first wave",
    ask: "How many services move in the first wave?",
    question: "How many services move in the first wave of the migration?",
    statement: "The first wave of the migration moves {value} services",
    restatement: "We start by cutting over {value} backends",
    narrower: "the payments team",
    values: ["2", "3", "5", "6", "8", "10", "15"],
    terms: ["wave", "services"]
  },
  {
    kind: "interval",
    name: "the repeat interval of a page",
    ask: "After how long does an unacknowledged page go out again?",
    question: "After how long is an unacknowledged page sent again?",
    statement: "An unacknowledged page is sent again after {value}",
    restatement: "If nobody answers the on-call alert, it rings again in {value}",
    narrower: "pages at night",
    values: ["2 minutes", "5 minutes", "10 minutes", "15 minutes", "20 minutes", "30 minutes", "1 hour"],
    terms: ["unacknowledged", "page"]
  },
  {
    kind: "retention",
    name: "the retention of detailed metrics",
    ask: "How long do we keep metrics at full resolution?",
    question: "How long are metrics kept at full resolution?",
    statement: "Metrics are kept at full resolution for {value}",
    restatement: "Fine-grained charts only go back {value}",
    narrower: "the customer-facing numbers",
    values: ["7 days", "15 days", "30 days", "45 days", "60 days", "90 days", "13 months"],
    terms: ["resolution", "metrics"]
  },
  {
    kind: "threshold",
    name: "the error rate alert",
    ask: "At what error rate should an alert fire?",
    question: "At what error rate does the alert fire?",
    statement: "The alert fires when the error rate passes {value}",
    restatement: "We get woken up once more than {value} of requests fail",
    narrower: "the login endpoints",
    values: ["0.1%", "0.5%", "1%", "2%", "3%", "5%", "10%"],
    terms: ["error", "rate"]
  },
  {
    kind: "interval",
    name: "the scrape interval",
    ask: "How often do we collect metrics from each service?",
    question: "How often are metrics collected from each service?",
    statement: "Metrics are collected from each service every {value}",
    restatement: "We poll every backend for its numbers on a {value} cycle",
    narrower: "the batch jobs",
    values: ["5 seconds", "10 seconds", "15 seconds", "30 seconds", "1 minute", "2 minutes", "5 minutes"],
    terms: ["collected", "service"]
  }
]

const ONBOARDING_TOPICS: readonly TeamTopic[] = [
  {
    kind: "duration",
    name: "the length of the trial",
    ask: "How long should the trial run?",
    question: "How long does the trial run?",
    statement: "The trial runs for {value}",
    restatement: "New accounts get {value} free before we ask for a card",
    narrower: "trials started through a partner",
    values: ["7 days", "10 days", "14 days", "21 days", "30 days", "45 days", "60 days"],
    terms: ["trial", "runs"]
  },
  {
    kind: "share",
    name: "the share of signups in the experiment",
    ask: "What share of new signups sees the new flow while we test it?",
    question: "What share of new signups sees the new flow during the experiment?",
    statement: "During the experiment {value} of new signups see the new flow",
    restatement: "We show the redesigned steps to {value} of people creating an account",
    narrower: "signups from mobile",
    values: ["5%", "10%", "20%", "25%", "33%", "50%", "75%"],
    terms: ["experiment", "signups"]
  },
  {
    kind: "limit",
    name: "the row limit of an import",
    ask: "How many rows may one import file hold?",
    question: "How many rows may one import file hold?",
    statement: "One import file may hold up to {value} rows",
    restatement: "Spreadsheets bigger than {value} lines get turned away at upload",
    narrower: "enterprise accounts",
    values: ["1,000", "5,000", "10,000", "20,000", "25,000", "50,000", "100,000"],
    terms: ["import", "rows"]
  },
  {
    kind: "vendor",
    name: "the vendor for the product tour",
    ask: "Do we buy the product tour, and from whom?",
    question: "Which vendor's tool is the product tour built with?",
    statement: "The product tour is built with the tool of {value}",
    restatement: "The walkthrough bubbles come from {value}",
    narrower: "the mobile app",
    values: ["Guidewick", "Stepfern", "Tourmaline Apps", "Pathlark", "Wayfinch", "Hintwell", "Coachmoor"],
    terms: ["tour", "tool"]
  },
  {
    kind: "limit",
    name: "the number of invitations a trial may send",
    ask: "How many colleagues may a trial account invite?",
    question: "How many colleagues may a trial account invite?",
    statement: "A trial account may invite up to {value} colleagues",
    restatement: "Free accounts can bring in at most {value} teammates",
    narrower: "trials of the education plan",
    values: ["3", "5", "8", "10", "15", "20", "25"],
    terms: ["invite", "colleagues"]
  },
  {
    kind: "timeout",
    name: "the expiry of the confirmation link",
    ask: "How long should the confirmation link in the welcome email work?",
    question: "How long does the confirmation link in the welcome email stay valid?",
    statement: "The confirmation link in the welcome email stays valid for {value}",
    restatement: "People have {value} to click through before they must ask for a fresh email",
    narrower: "accounts invited by a colleague",
    values: ["1 hour", "6 hours", "12 hours", "24 hours", "48 hours", "3 days", "7 days"],
    terms: ["confirmation", "link"]
  },
  {
    kind: "interval",
    name: "the delay of the first nudge email",
    ask: "How long after signup do we send the first nudge if someone stalls?",
    question: "How long after signup is the first nudge email sent to someone who stalls?",
    statement: "Someone who stalls gets the first nudge email {value} after signup",
    restatement: "If a new user goes quiet, we follow up {value} after they registered",
    narrower: "people who came from an invite",
    values: ["2 hours", "6 hours", "12 hours", "1 day", "2 days", "3 days", "5 days"],
    terms: ["nudge", "email"]
  },
  {
    kind: "count",
    name: "the number of steps in the signup flow",
    ask: "How many steps should the new signup flow have?",
    question: "How many steps does the new signup flow have?",
    statement: "The new signup flow has {value} steps",
    restatement: "Creating an account takes {value} screens from start to finish",
    narrower: "invited users",
    values: ["2", "3", "4", "5", "6", "7", "8"],
    terms: ["signup", "steps"]
  }
]

const STORAGE_TOPICS: readonly TeamTopic[] = [
  {
    kind: "duration",
    name: "the lifetime of a download link",
    ask: "How long should a signed download link stay valid?",
    question: "How long does a signed download link stay valid?",
    statement: "A signed download link stays valid for {value}",
    restatement: "A shared file URL stops working after {value}",
    narrower: "links shared outside the company",
    values: ["5 minutes", "15 minutes", "1 hour", "6 hours", "12 hours", "24 hours", "7 days"],
    terms: ["download", "link"]
  },
  {
    kind: "size",
    name: "the part size of an upload",
    ask: "In parts of what size do we send a large upload?",
    question: "What is the part size of a large upload?",
    statement: "A large upload is sent in parts of {value}",
    restatement: "Big files go up in chunks of {value}",
    narrower: "uploads from the mobile apps",
    values: ["5 MB", "8 MB", "16 MB", "32 MB", "50 MB", "64 MB", "100 MB"],
    terms: ["upload", "parts"]
  },
  {
    kind: "vendor",
    name: "the object store vendor",
    ask: "Whose object store do we move to?",
    question: "Which vendor's object store are the files moving to?",
    statement: "The files move to the object store of {value}",
    restatement: "Attachments will live with {value} after the move",
    narrower: "the copies we keep as backups",
    values: ["Vaultmere", "Bucketfield", "Stowhaven", "Cratewell", "Hoardley", "Silobrook", "Keepmoor"],
    terms: ["object", "store"]
  },
  {
    kind: "first-wave",
    name: "the number of customers in the first copy batch",
    ask: "How many customers do we copy in the first batch?",
    question: "How many customers are copied in the first batch?",
    statement: "The first batch of the copy takes {value} customers",
    restatement: "We move {value} accounts' files over to begin with",
    narrower: "customers in Australia",
    values: ["5", "10", "25", "40", "50", "75", "100"],
    terms: ["batch", "customers"]
  },
  {
    kind: "retry-cap",
    name: "the retry cap of the copy job",
    ask: "How many times does the copy job retry a file?",
    question: "How many times does the copy job retry a file?",
    statement: "The copy job retries a file at most {value} times",
    restatement: "A file that won't transfer after {value} attempts is flagged for a person",
    narrower: "files bigger than a gigabyte",
    values: ["2", "3", "4", "5", "6", "8", "10"],
    terms: ["copy", "retries"]
  },
  {
    kind: "limit",
    name: "the largest attachment",
    ask: "How big may a single attachment be?",
    question: "How big may a single attachment be?",
    statement: "A single attachment may be up to {value}",
    restatement: "We refuse anything heavier than {value} at upload",
    narrower: "the free plan",
    values: ["25 MB", "50 MB", "100 MB", "250 MB", "500 MB", "1 GB", "2 GB"],
    terms: ["single", "attachment"]
  },
  {
    kind: "window",
    name: "the bulk copy window",
    ask: "When in the day do we run the bulk copy so that customers don't notice?",
    question: "In which window does the bulk copy run each day?",
    statement: "The bulk copy runs each day in the window {value}",
    restatement: "We move files over during {value}, when traffic is lowest",
    narrower: "the customers in Asia",
    values: [
      "00:00 to 04:00 UTC",
      "01:00 to 05:00 UTC",
      "02:00 to 06:00 UTC",
      "22:00 to 02:00 UTC",
      "23:00 to 03:00 UTC",
      "03:00 to 07:00 UTC",
      "20:00 to 24:00 UTC"
    ],
    terms: ["bulk", "window"]
  },
  {
    kind: "retention",
    name: "the retention of deleted files",
    ask: "How long do we keep a deleted file before it's gone for good?",
    question: "How long is a deleted file kept before it is gone for good?",
    statement: "A deleted file is kept for {value} before it is gone for good",
    restatement: "The trash empties itself after {value}",
    narrower: "closed accounts",
    values: ["7 days", "14 days", "30 days", "60 days", "90 days", "180 days", "one year"],
    terms: ["deleted", "kept"]
  }
]

const API_TOPICS: readonly TeamTopic[] = [
  {
    kind: "limit",
    name: "the default rate limit",
    ask: "How many requests a minute does a key get by default?",
    question: "How many requests a minute does an API key get by default?",
    statement: "By default a key gets {value} requests a minute",
    restatement: "Out of the box a credential may call us {value} times every sixty seconds",
    narrower: "keys of the free plan",
    values: ["30", "60", "100", "120", "300", "600", "1,000"],
    terms: ["requests", "minute"]
  },
  {
    kind: "retry-cap",
    name: "the retry cap of webhook delivery",
    ask: "How many times do we retry a webhook a partner did not accept?",
    question: "How many times is a webhook retried when a partner does not accept it?",
    statement: "A webhook that a partner does not accept is retried at most {value} times",
    restatement: "We give up on an unanswered callback after {value} attempts",
    narrower: "partners in the sandbox",
    values: ["3", "5", "6", "8", "10", "12", "15"],
    terms: ["webhook", "retried"]
  },
  {
    kind: "limit",
    name: "the largest page of a list",
    ask: "How many items may one page of a list hold at most?",
    question: "How many items may one page of a list hold at most?",
    statement: "One page of a list holds at most {value} items",
    restatement: "A single response returns no more than {value} records",
    narrower: "the export endpoints",
    values: ["25", "50", "100", "200", "250", "500", "1,000"],
    terms: ["page", "items"]
  },
  {
    kind: "first-wave",
    name: "the number of partners in the early access",
    ask: "How many partners do we let in for early access?",
    question: "How many partners are in the early access of the second version?",
    statement: "Early access to the second version goes to {value} partners",
    restatement: "We're letting {value} integrators onto the new version before everyone else",
    narrower: "partners in Japan",
    values: ["3", "5", "8", "10", "12", "15", "20"],
    terms: ["early", "partners"]
  },
  {
    kind: "vendor",
    name: "the vendor of the documentation tool",
    ask: "Which tool renders the reference documentation?",
    question: "Which vendor's tool renders the reference documentation?",
    statement: "The reference documentation is rendered with the tool of {value}",
    restatement: "Our developer pages are built by {value}",
    narrower: "the internal endpoints",
    values: ["Docwright", "Pagefern", "Inkwell Works", "Specmoor", "Folioline", "Quillstack", "Manualwick"],
    terms: ["reference", "rendered"]
  },
  {
    kind: "timeout",
    name: "the request timeout",
    ask: "How long may a single request run before the gateway cuts it off?",
    question: "How long may a single request run before the gateway cuts it off?",
    statement: "The gateway cuts off a single request after {value}",
    restatement: "Calls that take longer than {value} get a timeout error",
    narrower: "the export endpoints",
    values: ["5 seconds", "10 seconds", "15 seconds", "20 seconds", "30 seconds", "45 seconds", "60 seconds"],
    terms: ["gateway", "request"]
  },
  {
    kind: "duration",
    name: "the notice before an old version is turned off",
    ask: "How much notice do partners get before we turn off an old version?",
    question: "How much notice do partners get before an old version is turned off?",
    statement: "Partners get {value} of notice before an old version is turned off",
    restatement: "We warn integrators {value} ahead of retiring an endpoint",
    narrower: "endpoints with a security problem",
    values: ["30 days", "60 days", "90 days", "six months", "nine months", "one year", "18 months"],
    terms: ["notice", "version"]
  },
  {
    kind: "duration",
    name: "the lifetime of an access token",
    ask: "How long should an access token live?",
    question: "How long does an access token live?",
    statement: "An access token lives for {value}",
    restatement: "Clients have to refresh their credentials every {value}",
    narrower: "tokens for internal tools",
    values: ["15 minutes", "30 minutes", "1 hour", "2 hours", "8 hours", "12 hours", "24 hours"],
    terms: ["access", "token"]
  }
]

const BUILD_TOPICS: readonly TeamTopic[] = [
  {
    kind: "count",
    name: "the number of test shards",
    ask: "Across how many runners do we split the tests?",
    question: "Into how many shards is the test suite split?",
    statement: "The test suite is split into {value} shards",
    restatement: "We spread the checks over {value} machines in parallel",
    narrower: "the nightly run",
    values: ["4", "6", "8", "10", "12", "16", "20"],
    terms: ["suite", "shards"]
  },
  {
    kind: "retention",
    name: "the retention of the build cache",
    ask: "How long do we keep a cache entry nobody reads?",
    question: "How long is an unread entry of the build cache kept?",
    statement: "An entry of the build cache that nobody reads is kept for {value}",
    restatement: "Compiled outputs nobody has touched get evicted after {value}",
    narrower: "release branches",
    values: ["2 days", "3 days", "5 days", "7 days", "10 days", "14 days", "21 days"],
    terms: ["cache", "entry"]
  },
  {
    kind: "retry-cap",
    name: "the retry cap of a failed job",
    ask: "How often may a failed job be retried automatically?",
    question: "How many times is a failed build job retried automatically?",
    statement: "A failed job is retried automatically at most {value} times",
    restatement: "A red step gets {value} more goes on its own before a person has to look",
    narrower: "the deploy jobs",
    values: ["1", "2", "3", "4", "5", "6", "8"],
    terms: ["job", "retried"]
  },
  {
    kind: "vendor",
    name: "the vendor of the build runners",
    ask: "Whose machines do the builds run on?",
    question: "Which vendor's machines do the builds run on?",
    statement: "The builds run on the machines of {value}",
    restatement: "Our pipelines execute on hardware rented from {value}",
    narrower: "the mobile builds",
    values: ["Forgewell", "Anvilry", "Kilnhouse Compute", "Smeltwick", "Hearthcore", "Bellowfield", "Tinderbay"],
    terms: ["builds", "machines"]
  },
  {
    kind: "limit",
    name: "the largest size of the merge queue",
    ask: "How many changes may wait in the merge queue at once?",
    question: "How many changes may wait in the merge queue at once?",
    statement: "At most {value} changes wait in the merge queue at once",
    restatement: "No more than {value} pull requests may line up to land together",
    narrower: "the release branch",
    values: ["5", "8", "10", "12", "15", "20", "30"],
    terms: ["merge", "queue"]
  },
  {
    kind: "timeout",
    name: "the time limit of a build",
    ask: "How long may a build run before we kill it?",
    question: "How long may a build run before it is killed?",
    statement: "A build is killed after running for {value}",
    restatement: "Anything still compiling after {value} gets stopped",
    narrower: "release builds",
    values: ["15 minutes", "20 minutes", "30 minutes", "45 minutes", "60 minutes", "90 minutes", "two hours"],
    terms: ["build", "killed"]
  },
  {
    kind: "threshold",
    name: "the threshold for quarantining a test",
    ask: "How often may a test fail on a clean rerun before we quarantine it?",
    question: "At what failure rate on clean reruns is a test quarantined?",
    statement: "A test is quarantined once it fails {value} of clean reruns",
    restatement: "Anything that breaks in more than {value} of retries with no code change gets pulled out",
    narrower: "the end-to-end tests",
    values: ["1%", "2%", "3%", "5%", "10%", "15%", "20%"],
    terms: ["quarantined", "reruns"]
  },
  {
    kind: "size",
    name: "the size of a runner",
    ask: "How many cores should one build runner have?",
    question: "How many cores does one build runner have?",
    statement: "One build runner has {value} cores",
    restatement: "Each machine in the pool gets {value} CPUs",
    narrower: "the runners for the mobile builds",
    values: ["4", "8", "12", "16", "24", "32", "48"],
    terms: ["runner", "cores"]
  }
]

const LOCALIZATION_TOPICS: readonly TeamTopic[] = [
  {
    kind: "first-wave",
    name: "the number of languages in the first wave",
    ask: "How many languages do we launch in the first wave?",
    question: "How many languages are in the first wave of the launch?",
    statement: "The first wave of the launch has {value} languages",
    restatement: "We go live in {value} locales to begin with",
    narrower: "the mobile apps",
    values: ["2", "3", "4", "5", "6", "7", "8"],
    terms: ["wave", "languages"]
  },
  {
    kind: "vendor",
    name: "the translation vendor",
    ask: "Which agency translates for us?",
    question: "Which vendor translates the product's text?",
    statement: "The product's text is translated by {value}",
    restatement: "Our copy goes out for translating to {value}",
    narrower: "the help center articles",
    values: ["Lingmoor", "Glossary House", "Babelwick", "Tonguefield", "Wordbridge", "Parlance Co", "Idiomly"],
    terms: ["translated", "text"]
  },
  {
    kind: "duration",
    name: "the turnaround of the translators",
    ask: "How quickly do the translators have to return a new string?",
    question: "Within how long does a new string come back from the translators?",
    statement: "A new string comes back from the translators within {value}",
    restatement: "The agency owes us each new piece of copy {value} after we send it",
    narrower: "strings marked urgent",
    values: ["1 working day", "2 working days", "3 working days", "4 working days", "5 working days", "7 working days", "10 working days"],
    terms: ["string", "translators"]
  },
  {
    kind: "share",
    name: "the size of a language's beta",
    ask: "What share of its users sees a new language while it is in beta?",
    question: "What share of its users sees a new language during its beta?",
    statement: "During its beta a new language is shown to {value} of its users",
    restatement: "While a locale is being tried out, {value} of the people who would get it actually do",
    narrower: "the right-to-left languages",
    values: ["5%", "10%", "15%", "20%", "25%", "33%", "50%"],
    terms: ["beta", "language"]
  },
  {
    kind: "duration",
    name: "the text freeze before a release",
    ask: "For how long before a release do we freeze the text?",
    question: "How long before a release is the text frozen?",
    statement: "The text is frozen {value} before a release",
    restatement: "No wording changes land in the last {value} ahead of shipping",
    narrower: "hotfix releases",
    values: ["2 days", "3 days", "5 days", "one week", "10 days", "two weeks", "three weeks"],
    terms: ["frozen", "release"]
  },
  {
    kind: "threshold",
    name: "the share of strings needed to turn a language on",
    ask: "What share of a language's strings must be translated before we turn it on?",
    question: "What share of a language's strings must be translated before it is turned on?",
    statement: "A language is turned on once {value} of its strings are translated",
    restatement: "We switch on a locale when {value} of its copy is done",
    narrower: "the languages of the help center",
    values: ["80%", "85%", "90%", "95%", "97%", "98%", "100%"],
    terms: ["strings", "translated"]
  },
  {
    kind: "limit",
    name: "the length limit of a button label",
    ask: "How long may a button label get in any language?",
    question: "How many characters may a button label have?",
    statement: "A button label may have at most {value} characters",
    restatement: "No text on a control may run past {value} letters in any locale",
    narrower: "the mobile apps",
    values: ["12", "15", "18", "20", "24", "25", "30"],
    terms: ["button", "characters"]
  },
  {
    kind: "duration",
    name: "the review of a new language",
    ask: "How long does a native speaker review a new language before launch?",
    question: "How long is a new language reviewed by a native speaker before launch?",
    statement: "A native speaker reviews a new language for {value} before launch",
    restatement: "Before a locale goes live, an in-country reviewer gets {value} with it",
    narrower: "languages we already sell in",
    values: ["2 days", "3 days", "5 days", "one week", "10 days", "two weeks", "three weeks"],
    terms: ["native", "speaker"]
  }
]

const DATABASE_TOPICS: readonly TeamTopic[] = [
  {
    kind: "threshold",
    name: "the limit on replica lag",
    ask: "How far may a replica fall behind before we page somebody?",
    question: "How far may a replica fall behind before somebody is paged?",
    statement: "Somebody is paged when a replica falls more than {value} behind",
    restatement: "On-call gets woken up once a copy of the data trails by over {value}",
    narrower: "the reporting copy",
    values: ["5 seconds", "10 seconds", "30 seconds", "60 seconds", "2 minutes", "5 minutes", "10 minutes"],
    terms: ["replica", "paged"]
  },
  {
    kind: "window",
    name: "the switchover window",
    ask: "When do we make the switch?",
    question: "In which window is the switch to the new primary made?",
    statement: "The switch to the new primary is made in the window {value}",
    restatement: "We move writes over to the upgraded machines during {value}",
    narrower: "the customers in Asia",
    values: DATABASE_WINDOWS,
    terms: ["switch", "window"]
  },
  {
    kind: "share",
    name: "the first share of read traffic",
    ask: "What share of the read-only queries do we move first?",
    question: "What share of the read-only queries goes to the new replicas at first?",
    statement: "At first {value} of the read-only queries go to the new replicas",
    restatement: "We point {value} of lookups at the upgraded copies to begin with",
    narrower: "the search service",
    values: ["1%", "5%", "10%", "20%", "25%", "33%", "50%"],
    terms: ["read-only", "replicas"]
  },
  {
    kind: "count",
    name: "the number of daily backups",
    ask: "How many daily backups do we keep?",
    question: "How many daily backups are kept?",
    statement: "We keep {value} daily backups",
    restatement: "The nightly snapshots are rotated so that the newest {value} stay around",
    narrower: "the analytics database",
    values: ["7", "10", "14", "21", "30", "35", "60"],
    terms: ["daily", "backups"]
  },
  {
    kind: "vendor",
    name: "the vendor for backups off site",
    ask: "Where do the backups go off site?",
    question: "Which vendor stores the backups off site?",
    statement: "The backups are stored off site with {value}",
    restatement: "Our copies outside the data center are held by {value}",
    narrower: "the encrypted archives",
    values: ["Coldharbour Storage", "Deepshelf", "Ironcrate", "Vaultbrook", "Shelfwick", "Cellarstone", "Pitfold"],
    terms: ["backups", "stored"]
  },
  {
    kind: "timeout",
    name: "the statement timeout",
    ask: "How long may a query run on the new primary before it is cancelled?",
    question: "How long may a query run on the new primary before it is cancelled?",
    statement: "A query on the new primary is cancelled after {value}",
    restatement: "Anything running longer than {value} gets killed by the database",
    narrower: "the reporting jobs",
    values: ["5 seconds", "10 seconds", "15 seconds", "30 seconds", "60 seconds", "2 minutes", "5 minutes"],
    terms: ["primary", "cancelled"]
  },
  {
    kind: "count",
    name: "the size of the connection pool",
    ask: "How many connections should each app server hold open?",
    question: "How many connections does each app server hold open?",
    statement: "Each app server holds {value} connections open",
    restatement: "Every web node keeps a pool of {value} sessions to the database",
    narrower: "the background workers",
    values: ["10", "20", "25", "40", "50", "75", "100"],
    terms: ["connections", "server"]
  },
  {
    kind: "duration",
    name: "the read-only period of the cutover",
    ask: "How long can we afford to be read-only during the cutover?",
    question: "How long is the database read-only during the cutover?",
    statement: "The database is read-only for {value} during the cutover",
    restatement: "Writes are paused for {value} while we move over",
    narrower: "the admin tools",
    values: ["5 minutes", "10 minutes", "15 minutes", "20 minutes", "30 minutes", "45 minutes", "one hour"],
    terms: ["read-only", "cutover"]
  }
]

const FLAGS_TOPICS: readonly TeamTopic[] = [
  {
    kind: "duration",
    name: "the cache lifetime of the flag rules",
    ask: "How long may a service keep its local copy of the rules before fetching them again?",
    question: "How long does a service keep its local copy of the flag rules before fetching them again?",
    statement: "A service keeps its local copy of the flag rules for {value} before fetching them again",
    restatement: "Each backend refreshes what it knows about toggles every {value}",
    narrower: "the checkout services",
    values: ["10 seconds", "30 seconds", "1 minute", "2 minutes", "5 minutes", "10 minutes", "15 minutes"],
    terms: ["local", "rules"]
  },
  {
    kind: "retention",
    name: "the age at which a flag counts as stale",
    ask: "After how long unchanged should a flag show up on the cleanup list?",
    question: "After how long unchanged does a flag count as stale?",
    statement: "A flag counts as stale once it has gone {value} unchanged",
    restatement: "Toggles nobody touched for {value} land on the cleanup list",
    narrower: "flags of the mobile apps",
    values: ["30 days", "45 days", "60 days", "90 days", "four months", "six months", "one year"],
    terms: ["stale", "unchanged"]
  },
  {
    kind: "share",
    name: "the step size of a percentage rollout",
    ask: "By how much should a percentage rollout grow at each step?",
    question: "By how much does a percentage rollout grow at each step?",
    statement: "A percentage rollout grows by {value} of customers at each step",
    restatement: "Every widening of a gradual release adds another {value} of accounts",
    narrower: "flags that touch checkout",
    values: ["1%", "2%", "5%", "10%", "15%", "20%", "25%"],
    terms: ["percentage", "step"]
  },
  {
    kind: "vendor",
    name: "the vendor of the edge network",
    ask: "Whose edge network serves the flag rules to browsers?",
    question: "Which vendor's edge network serves the flag rules to browsers?",
    statement: "The flag rules reach browsers through the edge network of {value}",
    restatement: "Web clients pull their toggle settings from {value}",
    narrower: "the customers in China",
    values: ["Edgemoor", "Fastwharf", "Relaymark", "Pointwell", "Nearbrook", "Hopfield Networks", "Cachewick"],
    terms: ["edge", "network"]
  },
  {
    kind: "retry-cap",
    name: "the retry cap of the config push",
    ask: "How many times does the push service retry a service that didn't take the new rules?",
    question: "How many times does the config push retry a service that did not take the new rules?",
    statement: "The config push retries a service at most {value} times",
    restatement: "If a backend doesn't confirm the update after {value} attempts, we alert",
    narrower: "services in the staging cluster",
    values: ["2", "3", "4", "5", "6", "8", "10"],
    terms: ["push", "retries"]
  },
  {
    kind: "timeout",
    name: "the evaluation timeout",
    ask: "How long may the library wait on the rule service before it falls back to the default?",
    question: "How long does the flag library wait on the rule service before it falls back to the default?",
    statement: "The library waits {value} on the rule service before it falls back to the default",
    restatement: "After {value} without an answer, a client just uses the safe value",
    narrower: "calls from the mobile apps",
    values: ["20 ms", "50 ms", "100 ms", "150 ms", "200 ms", "300 ms", "500 ms"],
    terms: ["falls", "default"]
  },
  {
    kind: "limit",
    name: "the cap on flags per team",
    ask: "How many live flags may one team have at a time?",
    question: "How many live flags may one team have at a time?",
    statement: "One team may have at most {value} live flags at a time",
    restatement: "Squads have to clean up before they own more than {value} active toggles",
    narrower: "the platform team",
    values: ["20", "25", "30", "40", "50", "75", "100"],
    terms: ["live", "flags"]
  },
  {
    kind: "retention",
    name: "the retention of the change history",
    ask: "How long do we keep the record of flag changes?",
    question: "How long is the record of flag changes kept?",
    statement: "The record of flag changes is kept for {value}",
    restatement: "We hold on to who toggled what for {value}",
    narrower: "changes made in staging",
    values: ["90 days", "six months", "one year", "18 months", "two years", "three years", "five years"],
    terms: ["record", "kept"]
  }
]

const SUPPORT_TOPICS: readonly TeamTopic[] = [
  {
    kind: "duration",
    name: "the first response target",
    ask: "How fast should a customer hear back from a person?",
    question: "How fast should a customer get a first reply from a person?",
    statement: "A customer gets a first reply from a person within {value}",
    restatement: "Nobody should wait longer than {value} to hear from an agent",
    narrower: "customers on the enterprise plan",
    values: ["30 minutes", "1 hour", "2 hours", "4 hours", "8 hours", "12 hours", "24 hours"],
    terms: ["first", "reply"]
  },
  {
    kind: "interval",
    name: "the auto-close period",
    ask: "After how long without an answer from the customer do we close a request?",
    question: "After how long without an answer from the customer is a request closed?",
    statement: "A request is closed after {value} without an answer from the customer",
    restatement: "If the person goes quiet for {value}, the conversation gets marked solved",
    narrower: "refund requests",
    values: ["2 days", "3 days", "4 days", "5 days", "7 days", "10 days", "14 days"],
    terms: ["closed", "answer"]
  },
  {
    kind: "vendor",
    name: "the vendor of the chat box",
    ask: "Whose chat box do we put on the website?",
    question: "Which vendor's chat box is on the website?",
    statement: "The chat box on the website comes from {value}",
    restatement: "Live conversations on our pages run through {value}",
    narrower: "the mobile app",
    values: ["Chatterwell", "Talkfern", "Parlorline", "Murmurly", "Hollerbay", "Ringmoor", "Quipstone"],
    terms: ["chat", "box"]
  },
  {
    kind: "share",
    name: "the share of requests on the new routing",
    ask: "What share of new requests should the new routing rules handle at first?",
    question: "What share of new requests do the new routing rules handle at first?",
    statement: "At first the new routing rules handle {value} of new requests",
    restatement: "To begin with, {value} of incoming tickets get sorted by the rebuilt logic",
    narrower: "requests in Spanish",
    values: ["5%", "10%", "20%", "25%", "30%", "50%", "75%"],
    terms: ["routing", "requests"]
  },
  {
    kind: "limit",
    name: "the size limit of a customer's files",
    ask: "How big may a file be that a customer sends us?",
    question: "How big may a file be that a customer sends to support?",
    statement: "A customer may send files of up to {value}",
    restatement: "Uploads above {value} bounce back with an error",
    narrower: "the enterprise portal",
    values: ["5 MB", "10 MB", "15 MB", "20 MB", "25 MB", "50 MB", "100 MB"],
    terms: ["customer", "files"]
  },
  {
    kind: "retention",
    name: "the retention of closed requests",
    ask: "How long do we keep a closed request before it's deleted?",
    question: "How long is a closed request kept before it is deleted?",
    statement: "A closed request is kept for {value} before it is deleted",
    restatement: "Solved conversations are purged after {value}",
    narrower: "customers in Germany",
    values: ["90 days", "six months", "one year", "18 months", "two years", "three years", "five years"],
    terms: ["closed", "deleted"]
  },
  {
    kind: "interval",
    name: "the delay of the feedback email",
    ask: "How long after a request is solved do we ask the customer how it went?",
    question: "How long after a request is solved is the feedback email sent?",
    statement: "The feedback email goes out {value} after a request is solved",
    restatement: "Customers are asked how we did {value} after we wrap up",
    narrower: "requests that were escalated",
    values: ["1 hour", "2 hours", "6 hours", "12 hours", "24 hours", "2 days", "3 days"],
    terms: ["feedback", "solved"]
  },
  {
    kind: "count",
    name: "the number of open conversations per agent",
    ask: "How many open conversations should one agent hold at a time?",
    question: "How many open conversations may one agent hold at a time?",
    statement: "One agent holds at most {value} open conversations at a time",
    restatement: "Nobody on shift gets more than {value} live tickets assigned",
    narrower: "agents in their first month",
    values: ["5", "8", "10", "12", "15", "20", "25"],
    terms: ["agent", "conversations"]
  }
]

/** The topics of each theme of the one-project workspaces, by the theme's first key prefix. */
const TOPICS_BY_PREFIX: Readonly<Record<string, readonly TeamTopic[]>> = {
  SRCH: SEARCH_TOPICS,
  MOB: MOBILE_TOPICS,
  DATA: PIPELINE_TOPICS,
  AUTH: AUTH_TOPICS,
  NOTE: NOTIFICATIONS_TOPICS,
  OBS: OBSERVABILITY_TOPICS,
  ONB: ONBOARDING_TOPICS,
  FILE: STORAGE_TOPICS,
  API: API_TOPICS,
  BLD: BUILD_TOPICS,
  LOC: LOCALIZATION_TOPICS,
  DB: DATABASE_TOPICS
}

/** The themes a set of one-project workspaces takes, by the same seeds, so that a team's sets split the themes as those do. */
function themesOf(seeds: readonly number[]): TeamTheme[] {
  return seeds.map((seed) => {
    const theme = THEMES[seed % THEMES.length]
    const topics = TOPICS_BY_PREFIX[theme?.prefixes[0] ?? ""]
    if (theme === undefined || topics === undefined) throw new Error(`the theme of seed ${seed} has no topics of a team`)
    return { theme, topics }
  })
}

/**
 * The themes of each set of team workspaces: those of the one-project workspaces of the same set, and for practice two
 * themes of its own, since a team holds six projects and that set has only four.
 */
export const TEAM_THEMES: Readonly<Record<"practice" | "test", readonly TeamTheme[]>> = {
  practice: [...themesOf(GENERATED_SETS.practice), { theme: FLAGS, topics: FLAGS_TOPICS }, { theme: SUPPORT, topics: SUPPORT_TOPICS }],
  test: themesOf(GENERATED_SETS.test)
}
