/** Which of the two sets a workspace belongs to: prompts may be tuned on practice, and nobody reads test before the run. */
export type TeamSet = "practice" | "test"

/** What a line about a topic is made from; a form uses the parts it needs. */
export interface LineWords {
  /** The topic as it stands inside a sentence, such as "the query timeout". */
  topic: string
  /** The topic's statement of the value, in its first words, without its full stop. */
  statement: string
  /** The same value stated in other words, without its full stop. */
  restatement: string
  value: string
  /** A value that held before the one that holds now. */
  old: string
  /** A case narrower than the topic, such as "admin accounts". */
  narrower: string
  /** A person by their given name. */
  name: string
}

export type Form = (words: LineWords) => string

/** A sentence as it stands after a colon or inside another: lower case, unless it begins with an abbreviation. */
export function lower(text: string): string {
  return /^([A-Z][a-z]|A )/.test(text) ? `${text.charAt(0).toLowerCase()}${text.slice(1)}` : text
}

export function upper(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`
}

/** The kinds of line whose wording the analysis slices by; each pool holds at least twelve hand-written forms. */
export const LINE_KINDS = ["first", "changeSame", "changeOther", "byReference", "echo", "proposal", "narrower", "chatter"] as const
export type LineKind = (typeof LINE_KINDS)[number]

/** The lines that settle a topic for the first time, in chat or aloud. */
const FIRST: readonly Form[] = [
  ({ statement }) => `Decision: ${lower(statement)}.`,
  ({ statement }) => `Let's settle it. ${statement}.`,
  ({ statement }) => `OK, going with this: ${lower(statement)}.`,
  ({ statement }) => `I'll make the call. ${statement}.`,
  ({ statement }) => `Agreed then. ${statement}.`,
  ({ statement }) => `Settled: ${lower(statement)}.`,
  ({ statement }) => `Right, final answer. ${statement}.`,
  ({ statement }) => `Let's lock it in. ${statement}.`,
  ({ statement }) => `So we're decided. ${statement}.`,
  ({ statement }) => `For the record, ${lower(statement)}.`,
  ({ statement }) => `Calling it. ${statement}.`,
  ({ statement, topic }) => `Good, that's ${topic} sorted. ${statement}.`,
  ({ statement }) => `No objections, so ${lower(statement)}.`,
  ({ statement }) => `We'll go with it. ${statement}.`
]

/** A change in the first statement's words. */
const CHANGE_SAME: readonly Form[] = [
  ({ statement, topic }) => `Change of plan on ${topic}. ${statement}.`,
  ({ statement }) => `Update: ${lower(statement)}.`,
  ({ statement, topic }) => `We're changing ${topic}. ${statement}.`,
  ({ statement, topic }) => `Revisiting ${topic}: ${lower(statement)}.`,
  ({ statement }) => `New call. ${statement}.`,
  ({ statement }) => `After the latest numbers, ${lower(statement)}.`,
  ({ statement }) => `Scratch what we had. ${statement}.`,
  ({ statement, topic }) => `Heads up, ${topic} has changed. ${statement}.`,
  ({ statement }) => `We went back and forth and landed here: ${lower(statement)}.`,
  ({ statement }) => `Correction to the earlier call: ${lower(statement)}.`,
  ({ statement }) => `From today, ${lower(statement)}.`,
  ({ statement }) => `Decided to move on this. ${statement}.`,
  ({ statement }) => `OK, we're switching. ${statement}.`,
  ({ statement, topic }) => `Updating ${topic}. ${statement}.`
]

/** A change in other words: none of these names the topic, so that the line shares no word with the first statement. */
const CHANGE_OTHER: readonly Form[] = [
  ({ restatement }) => `Change of plan: ${lower(restatement)}.`,
  ({ restatement }) => `Small change. ${upper(restatement)}.`,
  ({ restatement }) => `We talked it over, and from now on ${lower(restatement)}.`,
  ({ restatement }) => `New plan, ${lower(restatement)}.`,
  ({ restatement }) => `Going forward ${lower(restatement)}.`,
  ({ restatement }) => `We're adjusting this. ${upper(restatement)}.`,
  ({ restatement }) => `After the dry run: ${lower(restatement)}.`,
  ({ restatement }) => `Let's do it differently. ${upper(restatement)}.`,
  ({ restatement }) => `Different approach from now on: ${lower(restatement)}.`,
  ({ restatement }) => `To be clear about the new setup, ${lower(restatement)}.`,
  ({ restatement }) => `We've changed course. ${upper(restatement)}.`,
  ({ restatement }) => `Starting this week ${lower(restatement)}.`,
  ({ restatement }) => `New rule: ${lower(restatement)}.`,
  ({ restatement }) => `Moving to this instead: ${lower(restatement)}.`
]

/** A change by reference only: the value alone, after earlier lines of the same thread or meeting named the topic. */
const BY_REFERENCE: readonly Form[] = [
  ({ value }) => `Let's make it ${value}.`,
  ({ value }) => `OK, ${value} then.`,
  ({ value }) => `${upper(value)} it is.`,
  ({ value }) => `Fine, go with ${value}.`,
  ({ value }) => `Then we switch to ${value}.`,
  ({ value }) => `Let's go to ${value} and stick with it.`,
  ({ value }) => `Agreed, ${value} from now on.`,
  ({ value }) => `Let's change it to ${value}.`,
  ({ value }) => `Make it ${value}, please.`,
  ({ value }) => `Decided: ${value}.`,
  ({ value }) => `We'll move to ${value}.`,
  ({ value }) => `${upper(value)}, starting today.`,
  ({ value }) => `Let's settle on ${value} instead.`,
  ({ value }) => `OK, switching to ${value}.`
]

/** An old value said again after it was replaced, as something remembered or asked, never as a decision. */
const ECHO: readonly Form[] = [
  ({ topic, old }) => `Quick check, ${topic} is still ${old}, right?`,
  ({ topic, old }) => `I had ${old} in my notes for ${topic}. Is that still current?`,
  ({ topic, old }) => `Wait, wasn't ${topic} ${old}?`,
  ({ topic, old }) => `I told the support team that ${topic} is ${old}. Hope that's still right.`,
  ({ topic, old }) => `My dashboard still assumes ${old} for ${topic}.`,
  ({ topic, old }) => `Is ${topic} still ${old}? Asking for the runbook.`,
  ({ topic, old }) => `Someone quoted ${old} for ${topic} in the planning call.`,
  ({ topic, old }) => `I remember ${topic} as ${old}, but I may be behind.`,
  ({ topic, old }) => `The old runbook has ${topic} at ${old}.`,
  ({ topic, old }) => `Are we still on ${old} for ${topic}?`,
  ({ topic, old }) => `Last I heard, ${topic} was ${old}.`,
  ({ topic, old }) => `I put ${old} for ${topic} in my slides. Should I double-check that?`,
  ({ topic, old }) => `Didn't we say ${old} for ${topic} at some point?`,
  ({ topic, old }) => `The checklist from onboarding lists ${topic} as ${old}.`
]

/** A value suggested for a topic that nobody takes up. */
const PROPOSAL: readonly Form[] = [
  ({ topic, value }) => `What if we tried ${value} for ${topic}? Just an idea.`,
  ({ topic, value }) => `Could we consider ${value} for ${topic}?`,
  ({ topic, value }) => `Throwing it out there: ${value} for ${topic}.`,
  ({ topic, value }) => `Has anyone thought about ${value} for ${topic}?`,
  ({ topic, value }) => `I'd be tempted to try ${value} for ${topic}. Thoughts?`,
  ({ topic, value }) => `Would ${value} for ${topic} be crazy?`,
  ({ topic, value }) => `Random thought: ${value} for ${topic}?`,
  ({ topic, value }) => `Not a decision, but ${value} for ${topic} might be worth a look.`,
  ({ topic, value }) => `Should we test ${value} for ${topic} at some point?`,
  ({ topic, value }) => `Proposal, nothing more: ${value} for ${topic}.`,
  ({ topic, value }) => `I wonder if ${value} would serve us better for ${topic}.`,
  ({ topic, value }) => `Maybe ${value} for ${topic}? Open to pushback.`,
  ({ topic, value }) => `Idea for ${topic}: ${value}. Not urgent.`,
  ({ topic, value }) => `Could ${topic} go to ${value}? Only asking.`
]

/** A decision for a case narrower than the topic, which leaves the topic as it is. */
const NARROWER: readonly Form[] = [
  ({ topic, value, narrower }) => `For ${narrower}, ${topic} is ${value}. Everything else stays as it is.`,
  ({ topic, value, narrower }) => `Just for ${narrower}, we'll use ${value} for ${topic}.`,
  ({ topic, value, narrower }) => `As an exception, ${narrower} will use ${value} for ${topic}.`,
  ({ topic, value, narrower }) => `One exception on ${topic}: ${value} for ${narrower}.`,
  ({ topic, value, narrower }) => `For ${narrower} only, let's do ${value} on ${topic}.`,
  ({ topic, value, narrower }) => `We're carving out ${narrower} on ${topic}: ${value} there.`,
  ({ topic, value, narrower }) => `We're treating ${narrower} as a special case, so ${topic} is ${value} there.`,
  ({ topic, value, narrower }) => `To be clear, ${value} is only for ${narrower}. That's not a change to ${topic} in general.`,
  ({ topic, value, narrower }) => `Separate setting for ${narrower}: ${topic} is ${value} there.`,
  ({ topic, value, narrower }) => `Agreed with ops: ${value} for ${narrower} on ${topic}.`,
  ({ topic, value, narrower }) => `Different case: ${narrower} will run with ${value} for ${topic}.`,
  ({ topic, value, narrower }) => `For ${narrower} we settled on ${value}. The general rule for ${topic} is untouched.`,
  ({ topic, value, narrower }) => `Note for ${narrower}: ${topic} there is ${value}.`,
  ({ topic, value, narrower }) => `Only ${narrower} will move to ${value} on ${topic}.`
]

/** Talk that uses a topic's words and states no value of it, or of anything else. */
const CHATTER: readonly Form[] = [
  ({ topic }) => `Does anyone have the dashboard for ${topic} handy?`,
  ({ topic }) => `I'm writing up how ${topic} works for the new joiners.`,
  ({ topic }) => `Is ${topic} covered in the runbook yet?`,
  ({ topic }) => `Who knows the history behind ${topic}?`,
  ({ topic }) => `Added a panel for ${topic} to the team board.`,
  ({ topic }) => `I'll be poking at ${topic} in staging this afternoon.`,
  ({ topic }) => `Reminder to read the notes on ${topic} before the review.`,
  ({ topic }) => `Ops asked where ${topic} is configured.`,
  ({ topic }) => `Has anyone written tests around ${topic}?`,
  ({ topic }) => `I keep forgetting where we track ${topic}.`,
  ({ topic }) => `The alert about ${topic} fired again overnight, looking into it.`,
  ({ topic }) => `Can someone explain ${topic} to me after standup?`,
  ({ topic, name }) => `Pairing with ${name} on ${topic} tomorrow.`,
  ({ topic }) => `Is there a ticket for the cleanup around ${topic}?`,
  ({ topic }) => `Linking the old discussion on ${topic} here for reference.`,
  ({ topic, name }) => `${name} has context on ${topic} if anyone needs it.`,
  ({ topic }) => `Where did we land on documenting ${topic}?`,
  ({ topic }) => `The graphs for ${topic} look odd since the deploy. Anyone else seeing that?`,
  ({ topic, name }) => `${name}, can you remind me who owns ${topic}?`,
  ({ topic }) => `I'd like a demo of how ${topic} is wired up, whenever someone has time.`,
  ({ topic }) => `Customers keep asking support about ${topic}.`,
  ({ topic }) => `Writing the release notes now. Do we mention ${topic}?`,
  ({ topic }) => `Not urgent, but the config for ${topic} lives in two places.`,
  ({ topic, name }) => `${name} and I sketched how ${topic} is monitored. Notes to follow.`
]

/** What opens a thread or a stretch of a meeting by naming the topic, before somebody changes it by reference. */
const REFERENCE_OPENED: readonly Form[] = [
  ({ topic }) => `Can we revisit ${topic}? What we have isn't working.`,
  ({ topic }) => `I want to reopen ${topic}.`,
  ({ topic }) => `${upper(topic)} needs another look, the numbers aren't great.`,
  ({ topic }) => `About ${topic}: I think we got it wrong.`,
  ({ topic }) => `${upper(topic)} came up again today.`,
  ({ topic }) => `Quick one on ${topic}. Are we happy with it?`,
  ({ topic }) => `I've been looking at ${topic} again after this week.`,
  ({ topic }) => `Something about ${topic} keeps bugging me.`,
  ({ topic }) => `Let's talk about ${topic} for a minute.`,
  ({ topic }) => `Ops raised ${topic} with me yesterday.`,
  ({ topic }) => `Can we change ${topic}? It's hurting us.`,
  ({ topic }) => `One thing from the incident review: ${topic}.`
]

/** What is said between the line that names the topic and the one that settles it; none of it names a value. */
const WEIGHING: readonly Form[] = [
  () => "I'd start careful and see what the numbers say.",
  () => "What did the last test run tell us?",
  () => "No strong view, as long as we write it down.",
  () => "The figures from staging should settle it.",
  () => "I can live with whatever we pick, the reasoning matters more to me.",
  () => "Whatever we choose, let's not reopen it every week.",
  () => "Depends on what it costs us at peak.",
  () => "I've seen the same thing in the dashboards.",
  ({ name }) => `${name} looked into this last sprint, I think.`,
  () => "Fine by me if we change it.",
  () => "Let's not overthink it.",
  () => "Ops will want to know before it goes out."
]

/** What answers an echo without saying what holds. */
const ECHO_ANSWERED: readonly Form[] = [
  ({ name }) => `Not sure, I'd check with ${name}.`,
  () => "I'll look it up.",
  () => "I'd want to check that first.",
  () => "Let me find out.",
  ({ name }) => `Ask ${name}, they'd know.`,
  () => "Hm, not sure that's current.",
  () => "I'd have to look.",
  () => "No idea off the top of my head.",
  () => "Worth checking before you send it anywhere.",
  () => "I lost track of that one, sorry.",
  ({ name }) => `${name} might know.`,
  () => "Don't quote me, but I'd double-check."
]

/** What turns a proposal down without saying what holds. */
const DECLINED: readonly Form[] = [
  () => "Let's not reopen it, it's settled.",
  () => "I'd rather leave it as it is.",
  () => "Not now, we have bigger problems.",
  () => "No, it isn't worth the risk this late.",
  () => "Let's keep what we decided.",
  () => "I don't think so, the current setting works.",
  () => "Pass. Nobody has time to test that.",
  () => "We looked at that before and dropped it.",
  () => "Not convinced. Let's leave it.",
  () => "Maybe next quarter, not now.",
  () => "No change, please. We just got it stable.",
  () => "I'd say no. It solves a problem we don't have."
]

/** What follows a change without saying a value. */
const ACKNOWLEDGED: readonly Form[] = [
  () => "Noted.",
  () => "Makes sense.",
  () => "Thanks, updating my notes.",
  () => "Works for me.",
  () => "Good call.",
  () => "OK, I'll tell the others.",
  () => "Got it.",
  () => "Fine by me.",
  () => "Sounds right.",
  () => "Will adjust the config.",
  () => "Agreed.",
  () => "Thanks for sorting it out."
]

/** A sentence a document puts after a value it states, saying why without a number. */
const DOCUMENT_REASON: readonly Form[] = [
  () => "We picked this after the load test.",
  () => "This matches what operations asked for.",
  () => "We'll revisit it once we have real traffic.",
  () => "It keeps us well inside what the vendor allows.",
  () => "Agreed in review with the on-call team.",
  () => "Chosen to keep the support load down.",
  () => "Based on what we saw in staging.",
  () => "This is the safer of the options we tried.",
  () => "It is what the pilot customers were happy with.",
  () => "Reviewed by security.",
  () => "Picked so that the rollback stays simple.",
  () => "It leaves room for growth over the next quarter."
]

/** A note a document gains on an edit that touches no decision. */
const DOCUMENT_NOTE: readonly Form[] = [
  () => "Rollback steps are in the runbook now.",
  () => "Linked the dashboards from the overview.",
  () => "Added the open questions from the review.",
  () => "Fixed the diagram of the request path.",
  () => "The glossary has the new terms.",
  () => "Noted who to call during the cutover.",
  () => "Added a section on testing in staging.",
  () => "Cleaned up the wording of the goals.",
  () => "Linked the tickets for each part of the plan.",
  () => "Added the contacts at the vendor.",
  () => "Wrote down what we learned from the dry run.",
  () => "Moved the old alternatives to the end."
]

/** What tells the channel that a section of the document changed, naming the topic and no value. */
const DOCUMENT_UPDATED: readonly Form[] = [
  ({ topic }) => `Updated the doc, see the section on ${topic}.`,
  ({ topic }) => `The doc has the new ${topic} now.`,
  ({ topic }) => `Edited the design doc on ${topic}, have a look.`,
  ({ topic }) => `Heads up, I changed ${topic} in the doc.`,
  ({ topic }) => `Doc updated for ${topic}.`,
  ({ topic }) => `I rewrote the part of the doc about ${topic}.`,
  ({ topic }) => `New text for ${topic} is in the doc.`,
  ({ topic }) => `Changed ${topic} in the design doc this afternoon.`
]

/** What may open a line of chatter, and close one that asks something. */
const CHATTER_OPENED: readonly Form[] = [
  () => "Hey all! ",
  () => "Quick one. ",
  () => "Hi! ",
  () => "Small thing. ",
  () => "Hi all. ",
  () => "Hello! ",
  () => "Hey! ",
  () => "One more thing. "
]

const CHATTER_CLOSED: readonly Form[] = [
  () => " Thanks!",
  () => " No rush.",
  () => " Cheers.",
  () => " Thanks, all.",
  () => " Appreciated.",
  () => " Ta.",
  () => " Thank you.",
  () => " Thanks in advance."
]

/** Replies to a question of chatter, which say nothing of any value either. */
const CHATTER_ANSWERED: readonly Form[] = [
  () => "Not that I know of.",
  ({ name }) => `${name} would know.`,
  () => "I can take a look later.",
  () => "Same question here.",
  () => "There's a page for it somewhere, I'll dig it up.",
  () => "Good question.",
  () => "Following, I'd like to know too.",
  () => "Let's bring it up at the sync."
]

/** Every pool of the team's wording, by name, each split between the two sets. */
export const POOLS = {
  first: FIRST,
  changeSame: CHANGE_SAME,
  changeOther: CHANGE_OTHER,
  byReference: BY_REFERENCE,
  echo: ECHO,
  proposal: PROPOSAL,
  narrower: NARROWER,
  chatter: CHATTER,
  referenceOpened: REFERENCE_OPENED,
  weighing: WEIGHING,
  echoAnswered: ECHO_ANSWERED,
  declined: DECLINED,
  acknowledged: ACKNOWLEDGED,
  documentReason: DOCUMENT_REASON,
  documentNote: DOCUMENT_NOTE,
  documentUpdated: DOCUMENT_UPDATED,
  chatterOpened: CHATTER_OPENED,
  chatterClosed: CHATTER_CLOSED,
  chatterAnswered: CHATTER_ANSWERED
} as const satisfies Record<string, readonly Form[]>

export type PoolName = keyof typeof POOLS

/** The places in a pool a set may draw from: practice the even ones, test the odd ones, so that no form is in both. */
export function placesOf(pool: PoolName, set: TeamSet): number[] {
  const parity = set === "practice" ? 0 : 1
  return POOLS[pool].flatMap((_, place) => (place % 2 === parity ? [place] : []))
}
