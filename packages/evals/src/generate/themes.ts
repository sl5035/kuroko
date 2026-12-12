/** A task a project of a theme may hold: a title that reads as a noun phrase, and a sentence on what it covers. */
export interface TaskIdea {
  title: string
  detail: string
}

/** Something a team settles in conversation: one short value at a time, which a later decision may replace. */
export interface Topic {
  /** What the world calls the topic, in lower case, as it stands inside a sentence. */
  name: string
  /** What opens the discussion of it. */
  ask: string
  question: string
  /** A sentence without its full stop that states the value, which stands where {value} is. */
  statement: string
  values: readonly string[]
  /** Words of the statement that a keyword search for the question should find together. */
  terms: readonly string[]
}

/** What one kind of project is made of; a world takes one theme and varies its names, keys, days and wording. */
export interface Theme {
  projects: readonly string[]
  prefixes: readonly string[]
  channels: readonly string[]
  /** What the project does, as a sentence that follows "One project at <company>, a made-up company: ". */
  blurb: string
  goal: string
  tasks: readonly TaskIdea[]
  topics: readonly Topic[]
}

const SEARCH: Theme = {
  projects: ["Search rewrite", "Search relaunch"],
  prefixes: ["SRCH", "FIND"],
  channels: ["search-rewrite", "proj-search"],
  blurb: "replacing the product's old search with a new index and a new query path.",
  goal: "Replace the old search with an index we can rebuild in hours, and answer a query in well under a second, without a customer noticing the switch.",
  tasks: [
    {
      title: "Query parser",
      detail: "Parses what a customer types into terms, phrases and filters, and rejects what the old parser silently dropped."
    },
    { title: "Index rebuild job", detail: "Builds the whole index from the primary database, in batches, and can be stopped and resumed." },
    {
      title: "Index rebuild monitoring",
      detail: "Dashboards and alerts for the rebuild: its progress, its lag and the batches that failed."
    },
    { title: "Ranking model", detail: "Scores a document against a query from text match, freshness and how often it was opened." },
    {
      title: "Ranking evaluation set",
      detail: "Two hundred queries with the documents a person judged right for each, to compare rankings on."
    },
    { title: "Typo tolerance", detail: "Finds a document though the query misspells a word by a letter or two." },
    { title: "Synonym dictionary", detail: "The list of words that count as the same in a query, and the screen support edits it on." },
    { title: "Search results page", detail: "The new results page: highlighted matches, filters on the left, and paging." },
    { title: "Search suggestions", detail: "Suggests completions while a customer types, from the queries that were most often run." },
    { title: "Permission filtering", detail: "Leaves out of the results every document the person asking may not open." },
    {
      title: "Old index shutdown",
      detail: "Switches the old index off and removes its nightly jobs once the new one has served every query for a while."
    },
    { title: "Shadow traffic comparison", detail: "Sends live queries to both searches and records where their first ten results differ." },
    { title: "Query latency tuning", detail: "Brings the slowest queries under the latency target: caching, shard sizes and timeouts." }
  ],
  topics: [
    {
      name: "the reindex batch size",
      ask: "How many documents should one batch of the reindex hold?",
      question: "How many documents does one batch of the reindex hold?",
      statement: "One batch of the reindex holds {value} documents",
      values: ["250", "500", "1,000", "2,000"],
      terms: ["batch", "reindex"]
    },
    {
      name: "the share of traffic on the new search",
      ask: "What share of queries should the new search take in the first stage of the rollout?",
      question: "What share of queries does the new search take in the first stage of the rollout?",
      statement: "In the first stage of the rollout the new search takes {value} of queries",
      values: ["1%", "5%", "10%", "20%"],
      terms: ["rollout", "queries"]
    },
    {
      name: "the query timeout",
      ask: "What timeout do we give a single query before we answer with what we have?",
      question: "What is the timeout of a single search query?",
      statement: "A single query gets a timeout of {value}",
      values: ["400 ms", "800 ms", "1.5 seconds", "2 seconds"],
      terms: ["query", "timeout"]
    },
    {
      name: "the vendor for typo data",
      ask: "Whose misspelling data do we license for typo tolerance?",
      question: "Which vendor's misspelling data is licensed for typo tolerance?",
      statement: "The misspelling data is licensed from {value}",
      values: ["Lexmoor", "Orthica", "Wordhaven"],
      terms: ["misspelling", "licensed"]
    },
    {
      name: "the switchover window",
      ask: "When in the week do we switch the last traffic over?",
      question: "In which window is the last traffic switched to the new search?",
      statement: "The last traffic is switched over in the window {value}",
      values: ["Tuesday 06:00 to 08:00 UTC", "Wednesday 05:00 to 07:00 UTC", "Sunday 02:00 to 04:00 UTC"],
      terms: ["switched", "window"]
    }
  ]
}

const MOBILE: Theme = {
  projects: ["Mobile 4.0 release", "Mobile app relaunch"],
  prefixes: ["MOB", "APP"],
  channels: ["mobile-release", "proj-mobile"],
  blurb: "shipping a new major version of the mobile app, with offline use and a new home screen.",
  goal: "Ship the new major version of the app to both stores with offline use, a new home screen and no loss of saved data on upgrade.",
  tasks: [
    {
      title: "Offline sync engine",
      detail: "Keeps a local copy of a user's data and reconciles it with the server when the phone is online again."
    },
    {
      title: "Offline sync conflict screen",
      detail: "Shows the user two versions of a record that changed on both sides and lets them keep one."
    },
    { title: "Home screen redesign", detail: "The new home screen: recent items, pinned items and the quick-add button." },
    { title: "Push notification settings", detail: "Lets a user choose which pushes they get, per kind and per project." },
    { title: "Crash reporting upgrade", detail: "Moves crash reports to the new collector and adds the release and device to each." },
    { title: "App store screenshots", detail: "New screenshots and descriptions for both stores, in the five sizes each asks for." },
    { title: "Version 3 data upgrade", detail: "Moves what version 3 saved on the phone into the new local store on first launch." },
    { title: "Passkey login", detail: "Sign-in with a passkey, with the password still there as the fallback." },
    { title: "Tablet layout", detail: "A two-column layout for tablets and for phones held sideways." },
    { title: "Startup time", detail: "Brings a cold start under the target on the slowest phone we support." },
    { title: "Beta program", detail: "Recruits the beta testers, sends them builds and collects what they report." },
    { title: "Accessibility pass", detail: "Screen-reader labels, text scaling and contrast on every screen of the new version." },
    { title: "Release checklist", detail: "The list of what has to be true before a build goes to the stores, and who signs each line." }
  ],
  topics: [
    {
      name: "the size of the staged rollout",
      ask: "What share of users gets the new version on the first day?",
      question: "What share of users gets the new version on the first day of the staged rollout?",
      statement: "On the first day the staged rollout reaches {value} of users",
      values: ["2%", "5%", "10%", "25%"],
      terms: ["staged", "rollout"]
    },
    {
      name: "the oldest system version we support",
      ask: "Which is the oldest version of the phone's system the new app still runs on?",
      question: "Which is the oldest system version the new app supports?",
      statement: "The oldest system version the new app supports is {value}",
      values: ["version 15", "version 16", "version 17"],
      terms: ["oldest", "supports"]
    },
    {
      name: "the retry cap of the sync",
      ask: "How often does the sync retry a failed upload before it gives up and tells the user?",
      question: "How many times does the sync retry a failed upload?",
      statement: "The sync retries a failed upload at most {value} times",
      values: ["3", "4", "6", "8"],
      terms: ["sync", "retries"]
    },
    {
      name: "the crash reporting vendor",
      ask: "Which crash reporting service do we go with?",
      question: "Which vendor collects the app's crash reports?",
      statement: "Crash reports are collected by {value}",
      values: ["Faultline Labs", "Crashwell", "Tracebloom"],
      terms: ["crash", "collected"]
    },
    {
      name: "the size of the beta group",
      ask: "How many testers do we want in the beta?",
      question: "How many testers are in the beta group?",
      statement: "The beta group has {value} testers",
      values: ["150", "300", "500", "800"],
      terms: ["beta", "testers"]
    }
  ]
}

const PIPELINE: Theme = {
  projects: ["Data pipeline rebuild", "Events pipeline v2"],
  prefixes: ["DATA", "PIPE"],
  channels: ["data-pipeline", "proj-pipeline"],
  blurb: "rebuilding the pipeline that carries product events into the warehouse.",
  goal: "Carry every product event into the warehouse within fifteen minutes, exactly once, and make a broken day cheap to load again.",
  tasks: [
    {
      title: "Event schema registry",
      detail: "One place that holds the shape of every event, and refuses a producer that breaks a shape."
    },
    {
      title: "Ingestion service",
      detail: "Takes events from the producers, checks them against the registry and writes them to the stream."
    },
    {
      title: "Ingestion load test",
      detail: "Drives the ingestion service at three times the peak of last quarter and records where it bends."
    },
    { title: "Deduplication stage", detail: "Drops an event that arrives twice, by its id, within the window we keep ids for." },
    { title: "Warehouse loader", detail: "Loads the stream into the warehouse in small files and compacts them every night." },
    { title: "Warehouse backfill", detail: "Loads the two years of history from the old tables into the new layout." },
    { title: "Late event handling", detail: "Puts an event that arrives days late into the partition of the day it happened." },
    {
      title: "Data quality checks",
      detail: "Row counts, null rates and freshness for each table, with an alert when one leaves its band."
    },
    { title: "Dashboard cutover", detail: "Points the forty dashboards at the new tables, one team at a time." },
    { title: "Old pipeline shutdown", detail: "Stops the old jobs and drops their tables once nothing has read them for two weeks." },
    { title: "Access controls", detail: "Column-level access for the tables that hold personal data." },
    { title: "Replay tool", detail: "Loads a chosen day again from the raw stream, replacing what the warehouse holds of it." },
    { title: "Cost report", detail: "What each table costs to keep and to query, broken down by team." }
  ],
  topics: [
    {
      name: "the retention of the raw stream",
      ask: "How long do we keep raw events in the stream?",
      question: "How long are raw events kept in the stream?",
      statement: "Raw events are kept in the stream for {value}",
      values: ["3 days", "7 days", "14 days", "30 days"],
      terms: ["raw", "stream"]
    },
    {
      name: "the deduplication window",
      ask: "For how long do we remember an event's id to drop a duplicate?",
      question: "How long is the deduplication window?",
      statement: "The deduplication window is {value}",
      values: ["6 hours", "24 hours", "48 hours", "72 hours"],
      terms: ["deduplication", "window"]
    },
    {
      name: "the retry cap of the loader",
      ask: "How many times does the loader retry a file before it parks it?",
      question: "How many times does the warehouse loader retry a file?",
      statement: "The loader retries a file at most {value} times before it parks it",
      values: ["2", "3", "5", "7"],
      terms: ["loader", "retries"]
    },
    {
      name: "the warehouse vendor",
      ask: "Which warehouse do the new tables live in?",
      question: "Which vendor's warehouse holds the new tables?",
      statement: "The new tables live in the warehouse of {value}",
      values: ["Glacierbase", "Stratalake", "Cinderhouse"],
      terms: ["warehouse", "tables"]
    },
    {
      name: "the size of the first dashboard cutover",
      ask: "How many dashboards do we move in the first wave?",
      question: "How many dashboards move in the first wave of the cutover?",
      statement: "The first wave of the cutover moves {value} dashboards",
      values: ["4", "8", "12", "20"],
      terms: ["wave", "dashboards"]
    }
  ]
}

const AUTH: Theme = {
  projects: ["Single sign-on rollout", "Login overhaul"],
  prefixes: ["AUTH", "SSO"],
  channels: ["sso-rollout", "proj-login"],
  blurb: "moving every customer's sign-in to single sign-on and retiring passwords kept in the product.",
  goal: "Let every customer sign in through their own identity provider, and retire the passwords the product keeps, without locking anyone out.",
  tasks: [
    {
      title: "Identity provider connection",
      detail: "Connects a customer's identity provider, with the metadata exchange and a test sign-in."
    },
    { title: "Identity provider admin screen", detail: "Where a customer's administrator enters, tests and switches on their connection." },
    { title: "Session service", detail: "Issues, refreshes and revokes sessions, in place of the cookies the old login set." },
    { title: "Session expiry settings", detail: "Lets a customer choose how long a session lives and how long it may sit idle." },
    { title: "Account linking", detail: "Joins the account a person had under a password to the one their identity provider names." },
    {
      title: "Password retirement",
      detail: "Switches password sign-in off for a customer once everyone of theirs has signed in the new way."
    },
    { title: "Recovery codes", detail: "One-time codes for the administrator who is locked out when the identity provider is down." },
    { title: "Sign-in audit log", detail: "Records every sign-in, refusal and revocation, for the customer to export." },
    {
      title: "Directory sync provisioning",
      detail: "Creates and removes accounts as the customer's directory says, with no invitation."
    },
    { title: "Login page", detail: "The new login page: the customer's domain first, then on to their identity provider." },
    { title: "Sign-in rate limiting", detail: "Slows down repeated failed sign-ins by address and by account." },
    { title: "Migration emails", detail: "The three emails that tell a customer's users what changes and when." },
    { title: "Support runbook", detail: "What support does for a customer who cannot sign in, case by case." }
  ],
  topics: [
    {
      name: "the lifetime of a session",
      ask: "How long does a session live by default before a person has to sign in again?",
      question: "What is the default lifetime of a session?",
      statement: "By default a session has a lifetime of {value}",
      values: ["8 hours", "12 hours", "24 hours", "7 days"],
      terms: ["session", "lifetime"]
    },
    {
      name: "the number of customers in the pilot",
      ask: "How many customers do we take into the pilot?",
      question: "How many customers are in the pilot of single sign-on?",
      statement: "The pilot takes {value} customers",
      values: ["5", "10", "15", "25"],
      terms: ["pilot", "customers"]
    },
    {
      name: "the limit on failed sign-ins",
      ask: "After how many failed sign-ins do we lock an account for a while?",
      question: "After how many failed sign-ins is an account locked?",
      statement: "An account is locked after {value} failed sign-ins in a row",
      values: ["5", "6", "8", "10"],
      terms: ["locked", "failed"]
    },
    {
      name: "the vendor for the identity broker",
      ask: "Which identity broker do we build on?",
      question: "Which vendor's identity broker is the rollout built on?",
      statement: "The rollout is built on the identity broker of {value}",
      values: ["Keystead", "Passbrook", "Gatewell"],
      terms: ["identity", "broker"]
    },
    {
      name: "the maintenance window of the session switch",
      ask: "When do we switch the session service on for everyone?",
      question: "In which window is the session service switched on for everyone?",
      statement: "The session service is switched on for everyone in the window {value}",
      values: ["Saturday 22:00 to 23:00 UTC", "Sunday 03:00 to 04:00 UTC", "Tuesday 01:00 to 02:00 UTC"],
      terms: ["session", "window"]
    }
  ]
}

const NOTIFICATIONS: Theme = {
  projects: ["Notification service", "Notifications overhaul"],
  prefixes: ["NOTE", "MSG"],
  channels: ["notifications", "proj-notify"],
  blurb: "putting every email, push and text message the product sends behind one notification service.",
  goal: "Send every email, push and text message through one service that knows a person's preferences, and never send the same thing twice.",
  tasks: [
    { title: "Preference centre", detail: "The page where a person chooses what they hear about, and through which channel." },
    { title: "Preference import", detail: "Brings the unsubscribe lists of the three old senders into the new preferences." },
    { title: "Template editor", detail: "Lets the product teams write and preview a message without a deploy." },
    { title: "Template translation", detail: "Keeps each template in the languages we send in, with a fallback when one is missing." },
    { title: "Delivery queue", detail: "Queues every message, retries what fails and gives up after the cap." },
    { title: "Digest emails", detail: "Bundles what happened in a day into one email for those who asked for a digest." },
    { title: "Quiet hours", detail: "Holds back pushes and texts during the hours a person marked as quiet." },
    { title: "Bounce handling", detail: "Stops sending to an address that bounced hard, and tells the account's owner." },
    { title: "Delivery dashboard", detail: "Sent, delivered, opened and failed, per channel and per template." },
    { title: "Text message sender", detail: "The adapter for the text message provider, with its cost per country." },
    { title: "Old sender removal", detail: "Removes the three old senders from the product code once nothing calls them." },
    { title: "Duplicate suppression", detail: "Drops a message whose content and recipient match one sent in the last minutes." },
    { title: "Per-customer rate limits", detail: "Caps how many messages one customer's actions can cause in an hour." }
  ],
  topics: [
    {
      name: "the retry cap of the delivery queue",
      ask: "How many times does the delivery queue retry a message before it gives up?",
      question: "How many times does the delivery queue retry a message?",
      statement: "The delivery queue retries a message at most {value} times",
      values: ["3", "4", "5", "7"],
      terms: ["delivery", "retries"]
    },
    {
      name: "the text message vendor",
      ask: "Which provider sends our text messages?",
      question: "Which vendor sends the text messages?",
      statement: "Text messages are sent through {value}",
      values: ["Mallow Relay", "Tessera Text", "Corvane"],
      terms: ["text", "messages"]
    },
    {
      name: "the hour the digest goes out",
      ask: "At which hour of a person's day does the digest go out?",
      question: "At which hour is the digest email sent?",
      statement: "The digest is sent at {value} in the recipient's own time",
      values: ["07:00", "08:00", "09:00", "17:00"],
      terms: ["digest", "sent"]
    },
    {
      name: "the first share of traffic on the new service",
      ask: "What share of messages goes through the new service in the first stage?",
      question: "What share of messages goes through the new service in the first stage?",
      statement: "In the first stage {value} of messages go through the new service",
      values: ["5%", "10%", "20%", "50%"],
      terms: ["stage", "messages"]
    },
    {
      name: "the window for duplicate suppression",
      ask: "Within how many minutes do we count a second identical message as a duplicate?",
      question: "How long is the window in which a second identical message is dropped as a duplicate?",
      statement: "A second identical message within {value} is dropped as a duplicate",
      values: ["2 minutes", "5 minutes", "10 minutes", "30 minutes"],
      terms: ["identical", "duplicate"]
    }
  ]
}

const OBSERVABILITY: Theme = {
  projects: ["Observability migration", "Metrics and logs move"],
  prefixes: ["OBS", "MON"],
  channels: ["observability", "proj-metrics"],
  blurb: "moving the product's logs, metrics and alerts onto one observability stack.",
  goal: "Put logs, metrics and traces of every service in one place, page a person only for what a customer would notice, and switch the old tools off.",
  tasks: [
    { title: "Log shipping agent", detail: "Runs on every host, ships its logs and drops the fields that hold personal data." },
    { title: "Log retention tiers", detail: "Keeps recent logs searchable and moves older ones to cheap storage." },
    { title: "Metrics collector", detail: "Scrapes every service's metrics and writes them to the new store." },
    { title: "Metrics naming cleanup", detail: "Renames the metrics that three teams named three ways, with aliases for a while." },
    { title: "Alert rules migration", detail: "Rewrites the alert rules of the old tool in the new one, and drops those nobody acted on." },
    { title: "Alert routing", detail: "Sends each alert to the team that owns the service, by the catalogue of services." },
    { title: "Tracing rollout", detail: "Adds trace propagation to the gateway and the ten busiest services." },
    { title: "Service dashboards", detail: "One standard dashboard per service: traffic, errors, latency and saturation." },
    { title: "On-call handbook", detail: "What the person on call does for each page, with links to the dashboards." },
    { title: "Old monitoring shutdown", detail: "Switches off the old monitoring tool and its agents once no alert lives there." },
    { title: "Sampling policy", detail: "Decides which traces are kept in full and which are sampled." },
    { title: "Cost guardrails", detail: "A cap on what each team may ingest in a day, with a warning before it is hit." },
    { title: "Status page integration", detail: "Opens a draft on the status page when an alert that customers would notice fires." }
  ],
  topics: [
    {
      name: "the retention of searchable logs",
      ask: "How long do logs stay searchable before they move to cold storage?",
      question: "How long do logs stay searchable before they move to cold storage?",
      statement: "Logs stay searchable for {value} before they move to cold storage",
      values: ["7 days", "14 days", "30 days", "45 days"],
      terms: ["logs", "searchable"]
    },
    {
      name: "the sampling rate of traces",
      ask: "What share of traces do we keep in full?",
      question: "What share of traces is kept in full?",
      statement: "We keep {value} of traces in full",
      values: ["1%", "5%", "10%", "25%"],
      terms: ["traces", "full"]
    },
    {
      name: "the observability vendor",
      ask: "Whose stack do we move onto?",
      question: "Which vendor's observability stack are the logs and metrics moving onto?",
      statement: "Logs and metrics move onto the stack of {value}",
      values: ["Lanternworks", "Beaconry", "Halewick Systems"],
      terms: ["stack", "metrics"]
    },
    {
      name: "the number of services in the first wave",
      ask: "How many services move in the first wave?",
      question: "How many services move in the first wave of the migration?",
      statement: "The first wave of the migration moves {value} services",
      values: ["3", "6", "10", "15"],
      terms: ["wave", "services"]
    },
    {
      name: "the repeat interval of a page",
      ask: "After how long does an unacknowledged page go out again?",
      question: "After how long is an unacknowledged page sent again?",
      statement: "An unacknowledged page is sent again after {value}",
      values: ["5 minutes", "10 minutes", "15 minutes", "30 minutes"],
      terms: ["unacknowledged", "page"]
    }
  ]
}

const ONBOARDING: Theme = {
  projects: ["New onboarding flow", "Signup redesign"],
  prefixes: ["ONB", "GROW"],
  channels: ["onboarding", "proj-signup"],
  blurb: "rebuilding what a new customer sees between signing up and first using the product.",
  goal: "Get a new customer from signing up to their first useful result in one sitting, and learn where the others stop.",
  tasks: [
    { title: "Signup form", detail: "The shortened signup form: an address, a password or a single sign-on, and nothing else." },
    {
      title: "Signup form validation",
      detail: "Checks an address and a company name as they are typed, with messages a person can act on."
    },
    { title: "Welcome checklist", detail: "The five steps a new customer sees on their first day, each ticked off as it is done." },
    { title: "Sample workspace", detail: "A workspace filled with made-up data that a new customer can try things on." },
    { title: "Invitation flow", detail: "Lets a new customer invite their colleagues by address or by a link." },
    { title: "Import wizard", detail: "Brings a customer's data in from a spreadsheet, with a preview before anything is saved." },
    { title: "Import error report", detail: "Tells a customer which rows of their file were left out and why." },
    { title: "Trial reminder emails", detail: "The four emails of the trial, each sent only to those who have not yet done its step." },
    { title: "Funnel analytics", detail: "Counts how many reach each step of the onboarding, per week and per channel they came from." },
    { title: "Experiment framework", detail: "Assigns a new customer to a variant and keeps them in it." },
    { title: "Product tour", detail: "A short guided tour of the three screens that matter most." },
    { title: "Plan picker", detail: "The page where a trial turns into a plan, with what each plan holds." },
    { title: "Help widget", detail: "A help button on every onboarding screen that opens the right article." }
  ],
  topics: [
    {
      name: "the length of the trial",
      ask: "How long should the trial run?",
      question: "How long does the trial run?",
      statement: "The trial runs for {value}",
      values: ["7 days", "14 days", "21 days", "30 days"],
      terms: ["trial", "runs"]
    },
    {
      name: "the share of signups in the experiment",
      ask: "What share of new signups sees the new flow while we test it?",
      question: "What share of new signups sees the new flow during the experiment?",
      statement: "During the experiment {value} of new signups see the new flow",
      values: ["10%", "20%", "33%", "50%"],
      terms: ["experiment", "signups"]
    },
    {
      name: "the row limit of an import",
      ask: "How many rows may one import file hold?",
      question: "How many rows may one import file hold?",
      statement: "One import file may hold up to {value} rows",
      values: ["5,000", "10,000", "25,000", "50,000"],
      terms: ["import", "rows"]
    },
    {
      name: "the vendor for the product tour",
      ask: "Do we buy the product tour, and from whom?",
      question: "Which vendor's tool is the product tour built with?",
      statement: "The product tour is built with the tool of {value}",
      values: ["Guidewick", "Stepfern", "Tourmaline Apps"],
      terms: ["tour", "tool"]
    },
    {
      name: "the number of invitations a trial may send",
      ask: "How many colleagues may a trial account invite?",
      question: "How many colleagues may a trial account invite?",
      statement: "A trial account may invite up to {value} colleagues",
      values: ["3", "5", "10", "20"],
      terms: ["invite", "colleagues"]
    }
  ]
}

const STORAGE: Theme = {
  projects: ["File storage move", "Attachment store migration"],
  prefixes: ["FILE", "STOR"],
  channels: ["storage-move", "proj-files"],
  blurb: "moving customers' uploaded files from the old file servers to an object store.",
  goal: "Move every uploaded file to the object store, keep each link working, and take the old file servers out of service.",
  tasks: [
    { title: "Upload path", detail: "Sends a new upload straight to the object store, in parts, and resumes one that broke off." },
    { title: "Upload virus scan", detail: "Scans each upload before anyone else can open it, and quarantines what fails." },
    { title: "Download links", detail: "Signed links that expire, in place of the old ones that never did." },
    { title: "File copy job", detail: "Copies the files of the old servers to the object store, customer by customer." },
    { title: "File copy verification", detail: "Compares the checksum of each copied file with its original and lists what differs." },
    { title: "Thumbnail service", detail: "Makes previews of images and documents when they are uploaded." },
    { title: "Storage quotas", detail: "Counts what each customer stores and stops uploads at the limit of their plan." },
    { title: "Retention and deletion", detail: "Deletes a file for good thirty days after its owner removed it." },
    { title: "Encryption keys", detail: "A key per customer, rotated on a schedule, for the files at rest." },
    {
      title: "Old file server shutdown",
      detail: "Takes the old file servers out of service once every link is answered by the object store."
    },
    { title: "Link redirects", detail: "Answers an old link with a redirect to the file's new place." },
    { title: "Region placement", detail: "Keeps a customer's files in the region their contract names." },
    { title: "Transfer cost report", detail: "What the copy and the downloads cost in transfer, per week." }
  ],
  topics: [
    {
      name: "the lifetime of a download link",
      ask: "How long should a signed download link stay valid?",
      question: "How long does a signed download link stay valid?",
      statement: "A signed download link stays valid for {value}",
      values: ["15 minutes", "1 hour", "6 hours", "24 hours"],
      terms: ["download", "link"]
    },
    {
      name: "the part size of an upload",
      ask: "In parts of what size do we send a large upload?",
      question: "What is the part size of a large upload?",
      statement: "A large upload is sent in parts of {value}",
      values: ["8 MB", "16 MB", "32 MB", "64 MB"],
      terms: ["upload", "parts"]
    },
    {
      name: "the object store vendor",
      ask: "Whose object store do we move to?",
      question: "Which vendor's object store are the files moving to?",
      statement: "The files move to the object store of {value}",
      values: ["Vaultmere", "Bucketfield", "Stowhaven"],
      terms: ["object", "store"]
    },
    {
      name: "the number of customers in the first copy batch",
      ask: "How many customers do we copy in the first batch?",
      question: "How many customers are copied in the first batch?",
      statement: "The first batch of the copy takes {value} customers",
      values: ["10", "25", "50", "100"],
      terms: ["batch", "customers"]
    },
    {
      name: "the retry cap of the copy job",
      ask: "How many times does the copy job retry a file?",
      question: "How many times does the copy job retry a file?",
      statement: "The copy job retries a file at most {value} times",
      values: ["2", "3", "5", "6"],
      terms: ["copy", "retries"]
    }
  ]
}

const API: Theme = {
  projects: ["Public API v2", "Partner API relaunch"],
  prefixes: ["API", "PLAT"],
  channels: ["api-v2", "proj-api"],
  blurb: "publishing a second version of the public API and moving partners onto it.",
  goal: "Publish a second version of the API that is consistent from one resource to the next, move every partner onto it, and set an end date for the first.",
  tasks: [
    {
      title: "Cursor pagination",
      detail: "Every list is paged by a cursor in place of a page number, which skipped rows under writes."
    },
    { title: "Error format", detail: "One shape for every error: a code, a message and the field at fault." },
    { title: "Rate limiting", detail: "Limits per key and per endpoint, with the headers that say what is left." },
    { title: "Rate limit dashboard", detail: "Shows a partner how close each of their keys came to its limits." },
    { title: "Scoped API keys", detail: "Keys that may do only what their scopes name, in place of keys that may do everything." },
    { title: "Webhook delivery", detail: "Delivers events to a partner's address, signed, with retries and a log they can read." },
    { title: "Webhook replay", detail: "Lets a partner ask for the events of a past hour again." },
    { title: "Reference documentation", detail: "Generated from the schema, with a worked example for every endpoint." },
    { title: "Client libraries", detail: "Generated clients in the four languages partners use most." },
    { title: "Sandbox environment", detail: "A place for partners to try calls on made-up data." },
    {
      title: "Version 1 deprecation notices",
      detail: "The headers, emails and dashboard banners that tell a partner the first version ends."
    },
    { title: "Partner migration guide", detail: "Endpoint by endpoint, what changes between the two versions." },
    { title: "Idempotency keys", detail: "Lets a partner repeat a write safely by sending the same key." }
  ],
  topics: [
    {
      name: "the default rate limit",
      ask: "How many requests a minute does a key get by default?",
      question: "How many requests a minute does an API key get by default?",
      statement: "By default a key gets {value} requests a minute",
      values: ["60", "120", "300", "600"],
      terms: ["requests", "minute"]
    },
    {
      name: "the retry cap of webhook delivery",
      ask: "How many times do we retry a webhook a partner did not accept?",
      question: "How many times is a webhook retried when a partner does not accept it?",
      statement: "A webhook that a partner does not accept is retried at most {value} times",
      values: ["3", "5", "8", "12"],
      terms: ["webhook", "retried"]
    },
    {
      name: "the largest page of a list",
      ask: "How many items may one page of a list hold at most?",
      question: "How many items may one page of a list hold at most?",
      statement: "One page of a list holds at most {value} items",
      values: ["50", "100", "200", "500"],
      terms: ["page", "items"]
    },
    {
      name: "the number of partners in the early access",
      ask: "How many partners do we let in for early access?",
      question: "How many partners are in the early access of the second version?",
      statement: "Early access to the second version goes to {value} partners",
      values: ["5", "8", "12", "20"],
      terms: ["early", "partners"]
    },
    {
      name: "the vendor of the documentation tool",
      ask: "Which tool renders the reference documentation?",
      question: "Which vendor's tool renders the reference documentation?",
      statement: "The reference documentation is rendered with the tool of {value}",
      values: ["Docwright", "Pagefern", "Inkwell Works"],
      terms: ["reference", "rendered"]
    }
  ]
}

const BUILD: Theme = {
  projects: ["Build speed-up", "Build acceleration"],
  prefixes: ["BLD", "CI"],
  channels: ["build-speed", "proj-ci"],
  blurb: "cutting the time a change waits for its build and tests from forty minutes to ten.",
  goal: "Bring the wait from a pushed change to a finished build under ten minutes, and make a red build mean that the change is wrong.",
  tasks: [
    { title: "Remote build cache", detail: "Shares compiled outputs between machines so that an unchanged module is not built twice." },
    { title: "Remote build cache eviction", detail: "Drops the cache entries nobody read for a while, before the disk fills." },
    { title: "Test splitting", detail: "Splits the test suite across runners by how long each file took last time." },
    { title: "Flaky test quarantine", detail: "Moves a test that fails without a change into a list that does not block a merge." },
    { title: "Flaky test report", detail: "A weekly list of the tests in quarantine and who owns each." },
    { title: "Runner autoscaling", detail: "Starts and stops build runners as the queue grows and shrinks." },
    { title: "Dependency caching", detail: "Keeps downloaded dependencies between runs, keyed by the lock file." },
    { title: "Merge queue", detail: "Builds each change on top of those ahead of it, so that the main branch stays green." },
    { title: "Build time dashboard", detail: "The wait of each stage, per day, with the slowest ten jobs." },
    { title: "Incremental lint", detail: "Lints only the files a change touched, and everything once a night." },
    { title: "Container image slimming", detail: "Shrinks the image the tests run in, so that a runner starts sooner." },
    { title: "Old build server removal", detail: "Switches the old build server off once no job is defined on it." },
    { title: "Preview environments", detail: "Starts a short-lived copy of the product for each change that asks for one." }
  ],
  topics: [
    {
      name: "the number of test shards",
      ask: "Across how many runners do we split the tests?",
      question: "Into how many shards is the test suite split?",
      statement: "The test suite is split into {value} shards",
      values: ["4", "8", "12", "16"],
      terms: ["suite", "shards"]
    },
    {
      name: "the retention of the build cache",
      ask: "How long do we keep a cache entry nobody reads?",
      question: "How long is an unread entry of the build cache kept?",
      statement: "An entry of the build cache that nobody reads is kept for {value}",
      values: ["3 days", "7 days", "14 days", "21 days"],
      terms: ["cache", "entry"]
    },
    {
      name: "the retry cap of a failed job",
      ask: "How often may a failed job be retried automatically?",
      question: "How many times is a failed build job retried automatically?",
      statement: "A failed job is retried automatically at most {value} times",
      values: ["1", "2", "3", "4"],
      terms: ["job", "retried"]
    },
    {
      name: "the vendor of the build runners",
      ask: "Whose machines do the builds run on?",
      question: "Which vendor's machines do the builds run on?",
      statement: "The builds run on the machines of {value}",
      values: ["Forgewell", "Anvilry", "Kilnhouse Compute"],
      terms: ["builds", "machines"]
    },
    {
      name: "the largest size of the merge queue",
      ask: "How many changes may wait in the merge queue at once?",
      question: "How many changes may wait in the merge queue at once?",
      statement: "At most {value} changes wait in the merge queue at once",
      values: ["5", "10", "15", "20"],
      terms: ["merge", "queue"]
    }
  ]
}

const LOCALIZATION: Theme = {
  projects: ["Localization rollout", "Multi-language launch"],
  prefixes: ["LOC", "LANG"],
  channels: ["localization", "proj-languages"],
  blurb: "offering the product in five more languages, with its text, its dates and its emails translated.",
  goal: "Offer the product in five more languages without a sentence left in English, a date in the wrong order or an email in the wrong tongue.",
  tasks: [
    { title: "String extraction", detail: "Pulls every piece of text a person can see out of the code and into message files." },
    { title: "String extraction lint", detail: "Fails the build when a change adds text that is not in a message file." },
    {
      title: "Translation workflow",
      detail: "Sends new and changed messages to the translators and brings their work back as a pull request."
    },
    { title: "Translation memory", detail: "Keeps what was translated before, so that the same sentence is not paid for twice." },
    { title: "Language picker", detail: "Lets a person choose their language, and remembers the choice on every device." },
    { title: "Date and number formats", detail: "Shows dates, times, numbers and currencies the way the readers of each language expect." },
    { title: "Right-to-left layout", detail: "Mirrors the layout for the languages that are read from right to left." },
    { title: "Translated emails", detail: "Sends every email in the recipient's language, with English as the fallback." },
    { title: "Pluralization rules", detail: "Chooses the right form of a word for one, few and many, as each language needs." },
    { title: "Screenshot review", detail: "Screenshots of every screen in every language, for the translators to check in context." },
    { title: "Help centre articles", detail: "The fifty most-read help articles, translated and linked from the product." },
    { title: "Font coverage", detail: "Makes sure the fonts hold every character the new languages use." },
    { title: "Multilingual search", detail: "Stemming and stop words for search in each of the new languages." }
  ],
  topics: [
    {
      name: "the number of languages in the first wave",
      ask: "How many languages do we launch in the first wave?",
      question: "How many languages are in the first wave of the launch?",
      statement: "The first wave of the launch has {value} languages",
      values: ["2", "3", "4", "5"],
      terms: ["wave", "languages"]
    },
    {
      name: "the translation vendor",
      ask: "Which agency translates for us?",
      question: "Which vendor translates the product's text?",
      statement: "The product's text is translated by {value}",
      values: ["Lingmoor", "Glossary House", "Babelwick"],
      terms: ["translated", "text"]
    },
    {
      name: "the turnaround of the translators",
      ask: "How quickly do the translators have to return a new string?",
      question: "Within how long does a new string come back from the translators?",
      statement: "A new string comes back from the translators within {value}",
      values: ["2 working days", "3 working days", "5 working days", "7 working days"],
      terms: ["string", "translators"]
    },
    {
      name: "the size of a language's beta",
      ask: "What share of its users sees a new language while it is in beta?",
      question: "What share of its users sees a new language during its beta?",
      statement: "During its beta a new language is shown to {value} of its users",
      values: ["5%", "10%", "25%", "50%"],
      terms: ["beta", "language"]
    },
    {
      name: "the text freeze before a release",
      ask: "For how long before a release do we freeze the text?",
      question: "How long before a release is the text frozen?",
      statement: "The text is frozen {value} before a release",
      values: ["3 days", "5 days", "one week", "two weeks"],
      terms: ["frozen", "release"]
    }
  ]
}

const DATABASE: Theme = {
  projects: ["Database upgrade", "Primary database move"],
  prefixes: ["DB", "DBA"],
  channels: ["db-upgrade", "proj-database"],
  blurb: "moving the product's primary database to a new major version on new machines.",
  goal: "Move the primary database to the new major version on new machines, with less than five minutes in which the product cannot write.",
  tasks: [
    { title: "Compatibility audit", detail: "Lists every query and extension that behaves differently on the new version." },
    { title: "Replica build", detail: "Builds the new machines as replicas of the old primary and keeps them in step." },
    { title: "Replica lag alerts", detail: "Pages the person on call when a new replica falls behind by more than the limit." },
    {
      title: "Connection pooler",
      detail: "Puts a pooler in front of the database, so that a switch of primary does not drop every connection."
    },
    { title: "Query plan review", detail: "Compares the plans of the hundred slowest queries on both versions." },
    { title: "Backup and restore drill", detail: "Restores last night's backup onto the new version and times it." },
    { title: "Backup retention policy", detail: "Decides how many daily and weekly backups are kept, and where." },
    { title: "Switchover runbook", detail: "The steps of the switch, minute by minute, with who does each." },
    { title: "Switchover rehearsal", detail: "Runs the switch on the staging database, twice, with the clock running." },
    { title: "Extension upgrades", detail: "Brings the three extensions the product uses to versions the new database takes." },
    { title: "Read traffic move", detail: "Moves the read-only queries to the new replicas ahead of the switch." },
    { title: "Old primary removal", detail: "Keeps the old primary for a while as a way back, then removes it." },
    { title: "Schema change freeze", detail: "Stops schema changes for the days around the switch, and says so to every team." }
  ],
  topics: [
    {
      name: "the limit on replica lag",
      ask: "How far may a replica fall behind before we page somebody?",
      question: "How far may a replica fall behind before somebody is paged?",
      statement: "Somebody is paged when a replica falls more than {value} behind",
      values: ["10 seconds", "30 seconds", "60 seconds", "2 minutes"],
      terms: ["replica", "paged"]
    },
    {
      name: "the switchover window",
      ask: "When do we make the switch?",
      question: "In which window is the switch to the new primary made?",
      statement: "The switch to the new primary is made in the window {value}",
      values: ["Sunday 04:00 to 05:00 UTC", "Saturday 23:00 to 24:00 UTC", "Wednesday 03:00 to 04:00 UTC"],
      terms: ["switch", "window"]
    },
    {
      name: "the first share of read traffic",
      ask: "What share of the read-only queries do we move first?",
      question: "What share of the read-only queries goes to the new replicas at first?",
      statement: "At first {value} of the read-only queries go to the new replicas",
      values: ["5%", "10%", "25%", "50%"],
      terms: ["read-only", "replicas"]
    },
    {
      name: "the number of daily backups",
      ask: "How many daily backups do we keep?",
      question: "How many daily backups are kept?",
      statement: "We keep {value} daily backups",
      values: ["7", "14", "30", "35"],
      terms: ["daily", "backups"]
    },
    {
      name: "the vendor for backups off site",
      ask: "Where do the backups go off site?",
      question: "Which vendor stores the backups off site?",
      statement: "The backups are stored off site with {value}",
      values: ["Coldharbour Storage", "Deepshelf", "Ironcrate"],
      terms: ["backups", "stored"]
    }
  ]
}

/**
 * The kinds of project a generated world is one of, none of them the billing migration of the sample workspace. A world
 * takes the theme at its seed's place, counted round the list, so the seeds 1 to 4 and 101 to 108 have twelve themes between them.
 */
export const THEMES: readonly Theme[] = [
  SEARCH,
  MOBILE,
  PIPELINE,
  AUTH,
  NOTIFICATIONS,
  OBSERVABILITY,
  ONBOARDING,
  STORAGE,
  API,
  BUILD,
  LOCALIZATION,
  DATABASE
]
