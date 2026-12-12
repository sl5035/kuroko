/** Made-up given names; a world draws its people from them, no two with the same one. */
export const GIVEN_NAMES = [
  "Priya",
  "Omar",
  "Lena",
  "Dario",
  "Mei",
  "Tobias",
  "Anika",
  "Rafael",
  "Ingrid",
  "Kofi",
  "Yara",
  "Milan",
  "Sofia",
  "Hugo",
  "Nadia",
  "Emre",
  "Carmen",
  "Jules",
  "Aiko",
  "Bram",
  "Leila",
  "Oskar",
  "Tamsin",
  "Viktor",
  "Noor",
  "Felix",
  "Greta",
  "Idris",
  "Marta",
  "Quentin",
  "Rosa",
  "Stellan",
  "Uma",
  "Wendel",
  "Xenia",
  "Zoran"
] as const

export const FAMILY_NAMES = [
  "Raman",
  "Haddad",
  "Vogel",
  "Conti",
  "Lindqvist",
  "Asante",
  "Petrov",
  "Morales",
  "Sorensen",
  "Tanaka",
  "Okonkwo",
  "Bellamy",
  "Kowalski",
  "Draper",
  "Nakamura",
  "Fontaine",
  "Achterberg",
  "Sandoval",
  "Ibarra",
  "Whitcombe",
  "Marchetti",
  "Dlamini",
  "Halloran",
  "Yilmaz",
  "Castell",
  "Brandvold",
  "Ferreira",
  "Novak",
  "Quigley",
  "Thackeray",
  "Ueda",
  "Vasquez",
  "Zielinski",
  "Okoro",
  "Lambrecht",
  "Eastman"
] as const

/** The short names some of the given names go by, which a text uses now and then in place of the name. */
export const NICKNAMES: Readonly<Record<string, string>> = {
  Priya: "Pri",
  Tobias: "Tobi",
  Rafael: "Rafa",
  Viktor: "Vik",
  Tamsin: "Tam",
  Quentin: "Quent",
  Stellan: "Stel",
  Wendel: "Wen",
  Sofia: "Sofi",
  Nadia: "Nads"
}

/** Made-up companies. */
export const COMPANIES = [
  "Fernhollow",
  "Quillmere",
  "Marrowgate",
  "Sundapple",
  "Osterfen",
  "Pellwood",
  "Wrenmoor",
  "Larkhaven",
  "Dunmere",
  "Ashgrove",
  "Thistlewick",
  "Corbury"
] as const

/** The names a tracker may give its four states, from not begun to finished. */
export const STATE_NAMES = [
  ["Todo", "In Progress", "In Review", "Done"],
  ["Backlog", "Started", "In Review", "Shipped"],
  ["Planned", "In Progress", "In QA", "Done"]
] as const

/** What a sentence about a task is made from: how the task is named, a person, a day, and what else the sentence mentions. */
export interface Words {
  /** The task, as its key, its title or both. */
  ref: string
  /** A person by their given name. */
  name: string
  /** A day as people write it. */
  date: string
  /** A state of the tracker by its name. */
  state: string
  /** A sentence that gives a reason. */
  reason: string
}

type Sentence = (words: Words) => string

/** The first owner and due date of a task, as the kickoff says them in chat. */
export const INTRODUCED_IN_CHAT: readonly Sentence[] = [
  ({ ref, name, date }) => `${ref} goes to ${name}, due ${date}.`,
  ({ ref, name, date }) => `${name} is taking ${ref}. Target: ${date}.`,
  ({ ref, name, date }) => `${ref}: ${name} owns it and it is due ${date}.`,
  ({ ref, name, date }) => `For ${ref} the owner is ${name}. Due date ${date}.`,
  ({ ref, name, date }) => `${name} has ${ref}, with ${date} as the due date.`,
  ({ ref, name, date }) => `Assigning ${ref} to ${name}. We want it by ${date}.`
]

/** The same, as it is said aloud in the kickoff meeting. */
export const INTRODUCED_IN_MEETING: readonly Sentence[] = [
  ({ ref, name, date }) => `${name}, you have ${ref}, and we said ${date} for it.`,
  ({ ref, name, date }) => `Then ${ref}. That one is ${name}'s, due ${date}.`,
  ({ ref, name, date }) => `${ref} is with ${name}, and the date on it is ${date}.`,
  ({ ref, name, date }) => `Next is ${ref}, which ${name} owns. We are aiming for ${date}.`,
  ({ ref, name, date }) => `I have put ${name} on ${ref}, to be done by ${date}.`
]

/** A new owner, said outright. */
export const OWNER_SAID: readonly Sentence[] = [
  ({ ref, name }) => `${ref} moves to ${name}.`,
  ({ ref, name }) => `Reassigning ${ref} to ${name} as of today.`,
  ({ ref, name }) => `${name} is the new owner of ${ref}.`,
  ({ ref, name }) => `Heads up: ${name} takes over ${ref}.`,
  ({ ref, name }) => `From today ${ref} is ${name}'s.`,
  ({ ref, name }) => `${ref} has been handed over to ${name}.`
]

/** A new owner, to be understood from what the one before says as they hand the task on. */
export const OWNER_IMPLIED: readonly Sentence[] = [
  ({ ref, name }) => `${name}'s got ${ref} from here.`,
  ({ ref, name }) => `${name}, ${ref} is all yours. My notes are in the ticket.`,
  ({ ref, name }) => `I am stepping back from ${ref}. ${name} has the context and carries on with it.`,
  ({ ref, name }) => `${name} will be picking up ${ref} from me.`,
  ({ ref, name }) => `Thanks ${name} for jumping in on ${ref}. I am around for questions this week.`,
  ({ ref, name }) => `I walked ${name} through ${ref} today, it is in good hands.`
]

/** A later due date, said outright. */
export const DUE_SAID: readonly Sentence[] = [
  ({ ref, date }) => `${ref} is now due ${date}.`,
  ({ ref, date, reason }) => `Pushing ${ref} to ${date}. ${reason}`,
  ({ ref, date }) => `New due date for ${ref}: ${date}.`,
  ({ ref, date, reason }) => `${ref} slips to ${date}. ${reason}`,
  ({ ref, date }) => `Moved the due date on ${ref} to ${date}.`,
  ({ ref, date, reason }) => `${reason} The due date of ${ref} becomes ${date}.`
]

/** A later due date, to be understood from what is said. */
export const DUE_IMPLIED: readonly Sentence[] = [
  ({ ref, date, reason }) => `${ref} won't land before ${date}. ${reason}`,
  ({ ref, date }) => `Realistically ${ref} lands on ${date} now.`,
  ({ ref, date, reason }) => `${reason} I am planning ${ref} for ${date} instead.`,
  ({ ref, date }) => `No way around it, ${ref} needs until ${date}.`,
  ({ ref, date }) => `Let's stop pretending on ${ref}: ${date} is when it will be finished.`
]

/** A later due date, said only as how much later; `date` is that length, such as "another week". */
export const DUE_IMPLIED_BY_LENGTH: readonly Sentence[] = [
  ({ ref, date, reason }) => `We need ${date} on ${ref}. ${reason}`,
  ({ ref, date, reason }) => `${reason} That costs ${ref} ${date}.`,
  ({ ref, date }) => `${ref} is going to take ${date} longer than the ticket said.`,
  ({ ref, date, reason }) => `Please give ${ref} ${date}. ${reason}`,
  ({ ref, date }) => `I was too hopeful about ${ref}: add ${date}.`
]

/** Why a task is late. */
export const RUNNING_LATE = [
  "Staging was down for two days.",
  "Review took longer than planned.",
  "The upstream interface changed under us.",
  "We lost most of a week to the incident.",
  "The first approach did not hold up under load.",
  "Security asked for another pass.",
  "Two of the edge cases turned out to be the common case."
] as const

/** A new state, said outright. */
export const STATE_SAID: readonly Sentence[] = [
  ({ ref, state }) => `${ref} is now ${state}.`,
  ({ ref, state }) => `Moved ${ref} to ${state}.`,
  ({ ref, state }) => `${ref}: status ${state}.`,
  ({ ref, state }) => `Status update, ${ref} is ${state}.`,
  ({ ref, state }) => `Flipped ${ref} to ${state} just now.`
]

/** A new state, to be understood from what is said: a task that was begun, one that waits for its review, one that is finished. */
export const STATE_IMPLIED: readonly (readonly Sentence[])[] = [
  [
    ({ ref }) => `Started on ${ref} today.`,
    ({ ref }) => `Picking up ${ref} as of today.`,
    ({ ref }) => `Finally got to ${ref}, the first commits are up.`,
    ({ ref }) => `${ref} is under way.`,
    ({ ref }) => `Heads down on ${ref} from today.`
  ],
  [
    ({ ref }) => `The pull request for ${ref} is up, reviews welcome.`,
    ({ ref }) => `${ref} is ready for eyes.`,
    ({ ref }) => `The code for ${ref} is out for review.`,
    ({ ref }) => `Who can look over ${ref}? It is ready.`,
    ({ ref }) => `${ref} is waiting on a reviewer now.`
  ],
  [
    ({ ref }) => `${ref} is live.`,
    ({ ref }) => `${ref} is merged and deployed.`,
    ({ ref }) => `Closed out ${ref}, nothing is left on my side.`,
    ({ ref }) => `${ref} is finished, there is nothing left to do on it.`,
    ({ ref }) => `That is ${ref} wrapped up, it went out with today's deploy.`
  ]
]

/** A remark on a task by whoever owns it then; it says nothing of the owner, the due date or the state. */
export const PROGRESS: readonly Sentence[] = [
  ({ ref }) => `Small update on ${ref}: the tests are green locally.`,
  ({ ref }) => `Found an edge case in ${ref}, fixing it before I go on.`,
  ({ ref }) => `${ref} hit a flaky test today, back on it tomorrow.`,
  ({ ref }) => `The hard part of ${ref} is behind me, I think.`,
  ({ ref }) => `Could use a second opinion on ${ref} when somebody has ten minutes.`,
  ({ ref }) => `Wrote up my notes on ${ref}, comments welcome.`,
  ({ ref }) => `Pairing on ${ref} tomorrow if anyone wants to join.`
]

/** What a sentence about something settled is made from. */
export interface DecisionWords {
  /** The sentence that states the value, without its full stop. */
  statement: string
  /** The topic as it stands inside a sentence, such as "the query timeout". */
  topic: string
  reason: string
}

type DecisionSentence = (words: DecisionWords) => string

/** A statement as it stands after a colon inside a sentence: no statement of a theme begins with a name, so in lower case. */
function afterColon(statement: string): string {
  return `${statement.charAt(0).toLowerCase()}${statement.slice(1)}`
}

/** What settles a topic, in chat or aloud. */
export const SETTLED: readonly DecisionSentence[] = [
  ({ statement }) => `Decision: ${afterColon(statement)}.`,
  ({ statement }) => `Let me settle it. ${statement}.`,
  ({ statement }) => `I will make the call. ${statement}.`,
  ({ statement }) => `OK, here is what we go with. ${statement}.`,
  ({ statement }) => `Calling it. ${statement}.`,
  ({ statement, topic }) => `That closes the question of ${topic}. ${statement}.`
]

/** What is said before a topic is settled; none of it names a value. */
export const WEIGHING = [
  "I would start careful and see what the numbers say.",
  "What did the last test run tell us?",
  "No strong view, as long as we write it down.",
  "The figures from staging should settle it.",
  "I can live with whatever we pick, the reasoning matters more to me.",
  "Whatever we choose, let's not reopen it every week."
] as const

/** What replaces an earlier decision on a topic; each names the topic, and gives a reason only before the new value. */
export const REPLACED: readonly DecisionSentence[] = [
  ({ statement, topic, reason }) => `${reason} So ${topic} changes. ${statement}.`,
  ({ statement, topic }) => `Update on ${topic}. ${statement}.`,
  ({ statement, topic }) => `We came back to ${topic}. New call: ${afterColon(statement)}.`,
  ({ statement, topic, reason }) => `${reason} So from now on, for ${topic}: ${afterColon(statement)}.`,
  ({ statement, topic }) => `Scratch the earlier call on ${topic}. ${statement}.`,
  ({ statement, topic, reason }) => `About ${topic}. ${reason} The new rule: ${afterColon(statement)}.`
]

/** Why a decision is replaced. */
export const SECOND_THOUGHTS = [
  "The load test changed our minds.",
  "Last week's numbers do not support what we had.",
  "Operations asked for a change after the dry run.",
  "The earlier choice did not survive the pilot.",
  "We learned more in staging.",
  "The first customers showed us that the old setting was wrong."
] as const

/** What puts another value up for discussion. */
export const PROPOSED: readonly DecisionSentence[] = [
  ({ statement, topic }) => `An idea about ${topic}, not a decision. What if it were like this: ${afterColon(statement)}?`,
  ({ statement, topic }) => `Could we look at ${topic} again? I would propose this: ${afterColon(statement)}.`,
  ({ statement, topic }) => `Floating a proposal on ${topic}. ${statement}. Thoughts?`,
  ({ statement, topic }) => `I keep wondering about ${topic}. Suggestion: ${afterColon(statement)}.`,
  ({ statement }) => `Proposal for discussion, nothing more yet: ${afterColon(statement)}.`
]

/** What turns the proposal down and says what stands. */
export const TURNED_DOWN: readonly DecisionSentence[] = [
  ({ statement, reason }) => `I would rather not. ${reason} It stays as it is: ${afterColon(statement)}.`,
  ({ statement, reason }) => `We talked it through and are not doing that. ${reason} Unchanged: ${afterColon(statement)}.`,
  ({ statement, reason }) => `No change. ${reason} As before: ${afterColon(statement)}.`,
  ({ statement, reason }) => `Thanks, but the proposal is off the table. ${reason} Still true: ${afterColon(statement)}.`,
  ({ statement, reason }) => `Not adopted. ${reason} What we decided stands: ${afterColon(statement)}.`
]

/** Why a proposal is turned down. */
export const NOT_NOW = [
  "It would cost us more than it gains.",
  "Nobody has time to test it before the date.",
  "The risk is not worth it this late.",
  "We tried something like it last year and rolled it back.",
  "It solves a problem we do not have yet."
] as const

/** A proposal to give a task to somebody else, and its refusal; `name` is the one proposed in the first and the owner in the second. */
export const OWNER_PROPOSED: readonly Sentence[] = [
  ({ ref, name }) => `Just a thought: could ${name} take ${ref} instead?`,
  ({ ref, name }) => `Would it help if ${name} took ${ref}? Only asking.`,
  ({ ref, name }) => `Proposal: we give ${ref} to ${name} to spread the load.`,
  ({ ref, name }) => `What about ${name} for ${ref}? Not decided, just an idea.`,
  ({ ref, name }) => `Suggestion to think about: ${name} could carry ${ref}.`
]

export const OWNER_KEPT: readonly Sentence[] = [
  ({ ref, name, reason }) => `No, ${ref} stays with ${name}. ${reason}`,
  ({ ref, name, reason }) => `We are not doing that. ${reason} ${name} keeps ${ref}.`,
  ({ ref, name, reason }) => `${reason} So no swap: ${name} still owns ${ref}.`,
  ({ ref, name, reason }) => `Thought about it and decided against. ${reason} ${name} remains the owner of ${ref}.`,
  ({ ref, name, reason }) => `Not happening. ${reason} ${name} still has ${ref}.`
]

/** Why a task is not handed to somebody else. */
export const NO_SWAP = [
  "A handover now would cost more than it saves.",
  "Everybody else is fully booked.",
  "The context is too much to pass on mid-way.",
  "It is too close to the date for a change of hands.",
  "Whoever took it would need two weeks just to read in."
] as const

/** Chatter that is about nothing the project decides. */
export const OFF_TOPIC = [
  "Team lunch is on Friday. Add your order to the sheet by noon tomorrow.",
  "The wifi on the third floor is being replaced on Thursday morning. Expect dropouts.",
  "Whoever left the umbrella in the meeting room, it is at the front desk.",
  "Reminder that expenses for last month close on Wednesday.",
  "The coffee machine is fixed. Please be gentle with it.",
  "Monday is the quarterly planning day, so there is no standup.",
  "Fire drill at 11 tomorrow. Take your laptop if you must.",
  "Does anyone have a spare monitor cable? Mine gave up.",
  "The bike room code changes at the end of the week, ask at reception.",
  "Photos from the offsite are in the shared folder.",
  "I am baking for the charity sale, tell me about allergies.",
  "The lift is out of order again, the stairs it is.",
  "Standup moves to 9:45 this week because of the all-hands.",
  "Parking spots 12 to 18 are closed for repainting until Tuesday.",
  "New joiner in the design team today, say hello if you pass by.",
  "Is the big meeting room free after four? I need it for an interview.",
  "The heating is stuck on high on our side. Facilities know.",
  "Board games after work on Thursday, the usual corner.",
  "Please label your food in the fridge, it gets cleared on Fridays.",
  "Laptop refresh forms are due this week for anyone with a machine older than four years.",
  "The plants by the window need a volunteer over the holidays.",
  "Quiz night was won by the support team, again.",
  "Anyone else getting the calendar invites twice? Asking before I file a ticket with IT.",
  "Thanks to whoever restocked the tea."
] as const

/** What opens the kickoff, in which the lead says who has which task. */
export const KICKOFF_OPENED = [
  "Welcome, everyone. This is the kickoff, so I will walk through who has what.",
  "Thanks for making time. Let's go through the tickets one by one.",
  "Okay, kickoff. I filed the tickets earlier today, here is who takes which.",
  "Good to have everybody in one call. First the tickets, then questions.",
  "Let's begin. I want everyone to leave knowing what is theirs."
] as const

/** What opens and closes a weekly meeting, and what is said in between that states nothing. */
export const MEETING_OPENED = [
  "Okay, let's start. I will go through the board top to bottom.",
  "Right, weekly sync. Anything urgent before we walk the tickets?",
  "Hello all. Same order as always, board first.",
  "Let's get going, we have half an hour.",
  "Thanks for joining. Let's see where things stand."
] as const

export const MEETING_CLOSED = [
  "That is everything from me. Thanks all.",
  "Good, we are done. Shout in the channel if something comes up.",
  "Anything else? No? Then see you next week.",
  "That is our time, let's stop here.",
  "Thanks everyone, back to work."
] as const

export const MEETING_SMALL_TALK = [
  "Nothing is blocking me this week.",
  "The demo on Friday is still on, bring questions.",
  "Can everyone update their tickets before Thursday?",
  "I will send the notes around after this.",
  "Sorry, I was on mute. Nothing new from my side.",
  "One reminder: please keep the comments on your tickets up to date.",
  "I am out on Friday afternoon, just so you know.",
  "The retro is next week, think of one thing to change."
] as const

/** What tells the team that the design document is there; {title} stands for its title. */
export const DOCUMENT_ANNOUNCED = [
  'The design doc is up, it is called "{title}". Comments are welcome.',
  'I wrote up the plan, see "{title}".',
  '"{title}" is in the shared drive now, please read it this week.',
  'The first version of "{title}" is ready for comments.',
  'For everyone who asked where things are written down: "{title}".'
] as const

/** What the lead writes when the project begins; it names the project, the key prefix and the state every task begins in. */
export const KICKED_OFF: readonly ((words: { project: string; prefix: string; state: string }) => string)[] = [
  ({ project, prefix, state }) => `Kicking off the ${project}. Every ticket is under ${prefix} and starts in ${state}.`,
  ({ project, prefix, state }) =>
    `We are starting the ${project} today. The tickets are filed under ${prefix}, all of them in ${state} for now.`,
  ({ project, prefix, state }) =>
    `The ${project} begins this week. Look for ${prefix} in the tracker, everything sits in ${state} until somebody starts it.`,
  ({ project, prefix, state }) => `Here we go with the ${project}. I filed the work under ${prefix}, each ticket in ${state}.`,
  ({ project, prefix, state }) => `Welcome to the ${project}. All of the work is in the tracker under ${prefix}, in ${state} to begin with.`
]

/** A way the design document lists the tasks: the lines above its rows, where the rows do not label their own columns, and a row. */
export interface PlanStyle {
  header: readonly string[]
  row(task: { key: string; title: string; owner: string; due: string }): string
}

/** How the design document lists a task with its owner and due date; a world keeps to one of them. */
export const PLAN_ROWS: readonly PlanStyle[] = [
  { header: [], row: ({ key, title, owner, due }) => `${key} ${title}: owner ${owner}, due ${due}` },
  {
    header: ["| Key | Task | Owner | Due |", "| --- | --- | --- | --- |"],
    row: ({ key, title, owner, due }) => `| ${key} | ${title} | ${owner} | ${due} |`
  },
  { header: [], row: ({ key, title, owner, due }) => `- ${title} (${key}) is owned by ${owner} and due on ${due}` },
  { header: [], row: ({ key, title, owner, due }) => `${key} / ${title} / owner: ${owner} / due: ${due}` },
  { header: [], row: ({ key, title, owner, due }) => `* ${key}, ${title}. Owner: ${owner}. Due: ${due}.` }
]

/** What is asked of a task; `ref` names it by its key or by its title, and `name` is its owner of today. */
export const ASKED = {
  ownerNow: [
    ({ ref }) => `Who owns ${ref} now?`,
    ({ ref }) => `Who is the current owner of ${ref}?`,
    ({ ref }) => `Who is ${ref} assigned to?`,
    ({ ref }) => `Who has ${ref} at the moment?`,
    ({ ref }) => `Who is responsible for ${ref} today?`
  ],
  dueNow: [
    ({ ref }) => `When is ${ref} due?`,
    ({ ref }) => `What is the due date of ${ref}?`,
    ({ ref }) => `What is the current due date for ${ref}?`,
    ({ ref }) => `By when is ${ref} supposed to be done?`,
    ({ ref }) => `Which day is ${ref} due now?`
  ],
  stateNow: [
    ({ ref }) => `What is the status of ${ref}?`,
    ({ ref }) => `What state is ${ref} in?`,
    ({ ref }) => `Where does ${ref} stand in the tracker?`,
    ({ ref }) => `What is the current status of ${ref}?`,
    ({ ref }) => `Which state is ${ref} in right now?`
  ],
  ownerBefore: [
    ({ ref, name }) => `Who owned ${ref} right before ${name}?`,
    ({ ref, name }) => `Who was the owner of ${ref} right before ${name} took it?`,
    ({ ref, name }) => `Just before ${name} took over ${ref}, who had it?`,
    ({ ref }) => `Who was ${ref} assigned to just before its current owner?`,
    ({ ref }) => `Whose was ${ref} immediately before the latest reassignment?`
  ],
  dueBefore: [
    ({ ref }) => `When was ${ref} due before its date last moved?`,
    ({ ref }) => `What due date did ${ref} have right before the current one?`,
    ({ ref }) => `Before the latest slip, when was ${ref} due?`,
    ({ ref }) => `What was the previous due date of ${ref}?`,
    ({ ref }) => `When was ${ref} supposed to be done before the most recent change of date?`
  ],
  ownerOn: [
    ({ ref, date }) => `Who owned ${ref} on ${date}?`,
    ({ ref, date }) => `Who was ${ref} assigned to on ${date}?`,
    ({ ref, date }) => `On ${date}, who was the owner of ${ref}?`,
    ({ ref, date }) => `Who had ${ref} on ${date}?`,
    ({ ref, date }) => `Whose task was ${ref} on ${date}?`
  ]
} as const satisfies Record<string, readonly Sentence[]>

/** Questions no source of a world answers, each with words that no text of a world holds; {project} stands for the project's name. */
export const NOWHERE = [
  { id: "budget", question: "What is the budget for the {project}?", terms: ["budget"] },
  { id: "headcount", question: "How much headcount was approved for the {project}?", terms: ["headcount"] },
  { id: "account-manager", question: "Who is our account manager for the {project}?", terms: ["manager"] },
  { id: "sponsor", question: "Who is the executive sponsor of the {project}?", terms: ["sponsor"] },
  { id: "procurement", question: "Who is the procurement contact for the {project}?", terms: ["procurement"] },
  { id: "law-firm", question: "Which law firm reviewed the {project}?", terms: ["law", "firm"] },
  { id: "person-weeks", question: "At how many person-weeks was the {project} estimated?", terms: ["person-weeks", "estimated"] }
] as const
