import type { StatusCategory } from "@kuroko/core/events"
import type { PeopleSource } from "./world"

/** What every entry of a timeline says: when it happened and who did it. */
interface Entry {
  /** UTC in the fixed form YYYY-MM-DDTHH:MM:SS.sssZ. */
  at: string
  /** A person's id. */
  by: string
}

/** A source begins to know a person by another handle; `by` is that person. */
export interface PersonRenamed extends Entry {
  type: "person.renamed"
  source: PeopleSource
  handle: string
}

/** The tracker's page for what the tasks work towards; it names no owner and no date: the tasks do. */
export interface ProjectCreated extends Entry {
  type: "project.created"
  id: string
  /** The tracker's own id for the project. */
  trackerId: string
  name: string
  description: string
  /** The tracker's name for the state the project is in, and the one of the five categories that state counts as. */
  status: string
  statusCategory: StatusCategory
}

export interface TaskCreated extends Entry {
  type: "task.created"
  /** The task's key in the tracker, such as "ENG-101". */
  task: string
  title: string
  description: string
  status: string
  /** A person's id. */
  assignee: string
  /** A calendar day, YYYY-MM-DD. */
  dueDate: string
}

/** One field of a task takes a new value: a status, the id of the new assignee, or a calendar day. */
export interface TaskChanged extends Entry {
  type: "task.changed"
  task: string
  field: "status" | "assignee" | "dueDate"
  to: string
}

/** Something is settled; a later decision on the same topic replaces it. */
export interface DecisionMade extends Entry {
  type: "decision.made"
  topic: string
  value: string
  /** The id of the document, message or transcript line that says so. */
  statedIn: string
}

export interface PullRequestOpened extends Entry {
  type: "pull_request.opened"
  number: number
  /** Owner and name, such as "tallybrook/ledger-service". */
  repository: string
  title: string
  description: string
  /** The id of the person asked to review it. */
  reviewer: string
}

/** A review of a pull request, by its summary; `by` is the reviewer. */
export interface PullRequestReviewed extends Entry {
  type: "pull_request.reviewed"
  id: string
  number: number
  text: string
}

/** Any other comment on a pull request: a remark on one of its lines, or an answer to a review. */
export interface PullRequestCommented extends Entry {
  type: "pull_request.commented"
  id: string
  number: number
  text: string
}

export interface PullRequestMerged extends Entry {
  type: "pull_request.merged"
  number: number
}

export interface Section {
  heading: string
  text: string
}

export interface DocumentWritten extends Entry {
  type: "document.written"
  id: string
  title: string
  sections: Section[]
}

/** A document's whole content after an edit. */
export interface DocumentEdited extends Entry {
  type: "document.edited"
  /** The document's id. */
  document: string
  sections: Section[]
}

export interface MessagePosted extends Entry {
  type: "message.posted"
  id: string
  /** A channel's id. */
  channel: string
  /** The id of the message that started the thread this one replies in. */
  thread?: string
  text: string
}

export interface MessageEdited extends Entry {
  type: "message.edited"
  /** The message's id. */
  message: string
  text: string
}

export interface MessageDeleted extends Entry {
  type: "message.deleted"
  /** The message's id. */
  message: string
}

export interface TranscriptLine {
  /** A person's id. */
  speaker: string
  /** Milliseconds from the meeting's start. */
  startMs: number
  endMs: number
  text: string
}

/** A recorded meeting; `by` is the person whose Mac recorded it, so that person's lines came through its microphone. */
export interface MeetingHeld extends Entry {
  type: "meeting.held"
  id: string
  title: string
  lines: TranscriptLine[]
}

/** One thing that happened in a world. */
export type Happening =
  | PersonRenamed
  | ProjectCreated
  | TaskCreated
  | TaskChanged
  | DecisionMade
  | PullRequestOpened
  | PullRequestReviewed
  | PullRequestCommented
  | PullRequestMerged
  | DocumentWritten
  | DocumentEdited
  | MessagePosted
  | MessageEdited
  | MessageDeleted
  | MeetingHeld
