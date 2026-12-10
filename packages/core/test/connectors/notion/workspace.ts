import { BOT, HANDBOOK, MAYA, ON_CALL, PRIYA, RELEASE, ROADMAP, ROADMAP_ROWS, ROW, TOGGLE, TOMAS, UNNAMED } from "./support"

// The made-up workspace that Notion's responses in fixtures/recordings/notion/written.json are written from, as plain data:
// a personal access token of Maya's, the handbook she chose, what lies under it, and what changed before it was asked by id.

/** Someone the workspace's pages name; since Notion's version of 2026-12-01, one who never gave a name has a null one. */
export interface Person {
  id: string
  name: string | null
  email: string
}

/** Where a page lies: at the top of the workspace, in a page, in a block of a page, or as a row of a database's data source. */
type Place = "workspace" | { page: string } | { block: string } | { rowOf: string }

/** A run of a paragraph: text as Notion writes it, or a person it mentions. */
type Run = string | { mention: string }

/** A part of a page's content, in the order written: a paragraph, a subpage, a toggle with subpages in it, or a database. */
export type Block = Run[] | { page: string } | { toggle: string; title: string; pages: string[] } | { database: string }

/** What a row holds in its database's columns beside its title. */
export interface RowValues {
  status: "Not started" | "In progress" | "Done"
  owners: string[]
  due: { start: string; end: string | null } | null
  done: boolean
  number: number
  /** Archived in its database: still one of its rows, and no deletion. */
  archived: boolean
}

/** A page, or a database's row, which is a page; each time is on a whole minute, as Notion keeps them. */
export interface Page {
  id: string
  title: string
  place: Place
  created: { at: string; by: string }
  edited: { at: string; by: string }
  content: Block[]
  row?: RowValues
  /** What became of it after the reads of the recording and before it was asked for by id: put in the trash, or out of sight. */
  removed?: "trashed" | "gone"
  /** In the trash before anything was read: only a search of the trash shows it. */
  trashedBefore?: true
}

/** A database: the data source its rows are pages of, its title, the page it lies in, and the prefix of its rows' ids. */
export interface Database {
  id: string
  dataSource: string
  title: string
  page: string
  prefix: string
}

/** The moment the reads of the recording are made: everything in the workspace happened by then, the draft's last edit at it. */
export const AT = "2026-10-10T10:00:00.000Z"
/** A moment inside the workspace's last hours: some pages and a row were edited after it. */
export const DURING = "2026-10-10T09:04:00.000Z"
/** The `date` of every reply, after everything happened: Notion's clock, which a page's 90 seconds are counted by. */
export const REPLIED = "Sat, 10 Oct 2026 10:00:30 GMT"

/** The workspace, by its id and its name. */
export const WORKSPACE = { id: "6f0c9e2d41b84a7c9d35e8b1a2c4f607", name: "Tallybrook" }
/** The bot that Maya's personal access token acts through: Notion names its owner beside it. */
export const TOKEN_BOT = { id: BOT, name: "Handbook reader", owner: MAYA }

/** The top page the planted text names, which the check offers and the account did not choose; a database lies in it. */
const MARLIN = "b56a6baa882a467986dcba227cbaa8bc"
const BOARD = "825be20f47b54135b3be31f5e1b25ab7"
const BOARD_ROWS = "9a571b83add34e9cb996913aab484c8b"
const BOARD_ROW = "cc85aa9fd5994e5f991bd6ecd76a6350"
/** A page with nothing under it, whose Markdown the file also stages with a child tag that yields no id. */
export const INCIDENTS = "3fc1133ad9b245f5a131594078691fe8"
/** Put in the trash after it was read, and edited after `DURING` before that. */
export const RETIRED = "2d764383daed47198acc861b657659ce"
/** Out of the token's sight after it was read: Notion answers 404 for it. */
export const VENDOR = "b8280476f39b457f849fc24aef77abc7"
/** The roadmap's other rows: the second of its first page, an archived one, and one made after `DURING`. */
export const SECOND_ROW = "27f26acff7944a41ab578e09e990407d"
const ARCHIVED_ROW = "3775510923b1422fb152dbc62eccb464"
const LATE_ROW = "21c3f14d495f41b09cd511092062a782"
/** A page of the handbook that was in the trash before anything was read. */
const OLD_CHECKLIST = "00d85be480dd4704b1c35884ece2f527"
/** A draft last edited as the recording was made, 30 seconds before Notion's replies: too new for any read, and in the trash after. */
const DRAFT = "7e76513caab7420aa46e232bee8476b6"

/** The written text: in a title, a container's name, the beginning of a text and the middle of one. */
export const WRITTEN = "marlin-teapot"
/** The said text: in what Notion says as it refuses a token, finds one short of a permission and limits a read. */
export const SAID = "saffron-gully"

export const PEOPLE: readonly Person[] = [
  { id: MAYA, name: "Maya Okafor", email: "maya.okafor@example.test" },
  { id: PRIYA, name: "Priya Raman", email: "priya.raman@example.test" },
  { id: TOMAS, name: "Tomás Okafor", email: "tomas.okafor@example.test" },
  { id: UNNAMED, name: null, email: "guest.editor@example.test" }
]

export const DATABASES: readonly Database[] = [
  { id: ROADMAP, dataSource: ROADMAP_ROWS, title: "Roadmap", page: HANDBOOK, prefix: "ENG" },
  { id: BOARD, dataSource: BOARD_ROWS, title: "Launch board", page: MARLIN, prefix: "LAUNCH" }
]

export const PAGES: readonly Page[] = [
  {
    id: MARLIN,
    title: "Marlin-teapot planning",
    place: "workspace",
    created: { at: "2026-10-10T08:00:00.000Z", by: MAYA },
    edited: { at: "2026-10-10T08:20:00.000Z", by: MAYA },
    content: [["What the launch needs, and by when."], { database: BOARD }]
  },
  {
    id: HANDBOOK,
    title: "Engineering handbook",
    place: "workspace",
    created: { at: "2026-10-10T08:01:00.000Z", by: MAYA },
    edited: { at: "2026-10-10T08:40:00.000Z", by: MAYA },
    content: [
      ["How the engineering team ships, who holds the pager and what comes next."],
      { page: RELEASE },
      { toggle: TOGGLE, title: "On call", pages: [ON_CALL] },
      { database: ROADMAP },
      // A linked view of the launch board, which lies in the planning page: its rows are none of the handbook's.
      { database: BOARD },
      { page: INCIDENTS },
      { page: RETIRED },
      { page: VENDOR },
      { page: DRAFT }
    ]
  },
  {
    id: VENDOR,
    title: "Vendor contacts",
    place: { page: HANDBOOK },
    created: { at: "2026-10-10T08:03:00.000Z", by: UNNAMED },
    edited: { at: "2026-10-10T08:30:00.000Z", by: MAYA },
    content: [["Ask the paging service's account manager before the contract renews in March."]],
    removed: "gone"
  },
  {
    id: RELEASE,
    title: "Release process",
    place: { page: HANDBOOK },
    created: { at: "2026-10-10T08:05:00.000Z", by: MAYA },
    edited: { at: "2026-10-10T08:45:00.000Z", by: PRIYA },
    content: [
      ["Marlin-teapot builds leave the release branch every Tuesday at 10:00."],
      ["Cut the branch from main, run the smoke tests against staging, then tag the build and post it in the release channel."]
    ]
  },
  {
    id: INCIDENTS,
    title: "Incident notes",
    place: { page: HANDBOOK },
    created: { at: "2026-10-10T08:06:00.000Z", by: MAYA },
    edited: { at: "2026-10-10T08:55:00.000Z", by: PRIYA },
    content: [["Write up each incident within two days: what broke, who noticed it and what changed after."]]
  },
  {
    id: RETIRED,
    title: "Retired runbook",
    place: { page: HANDBOOK },
    created: { at: "2026-10-10T08:07:00.000Z", by: MAYA },
    edited: { at: "2026-10-10T09:30:00.000Z", by: MAYA },
    content: [["The steps of the old deploy script, kept until the last service moves off it."]],
    removed: "trashed"
  },
  {
    id: ON_CALL,
    title: "On-call rota",
    place: { block: TOGGLE },
    created: { at: "2026-10-10T08:08:00.000Z", by: MAYA },
    edited: { at: "2026-10-10T09:40:00.000Z", by: PRIYA },
    content: [
      ["This week ", { mention: PRIYA }, " holds the pager, and hands it over on Monday at 09:00."],
      ["If the pager stays quiet for an hour, post in the marlin-teapot channel that it was tested."]
    ]
  },
  {
    id: ROW,
    title: "Ship the importer",
    place: { rowOf: ROADMAP_ROWS },
    created: { at: "2026-10-10T08:10:00.000Z", by: MAYA },
    edited: { at: "2026-10-10T08:50:00.000Z", by: PRIYA },
    content: [["Import the old tracker's issues, comments and labels."]],
    row: {
      status: "In progress",
      owners: [PRIYA, TOMAS],
      due: { start: "2026-11-02", end: "2026-11-06" },
      done: false,
      number: 42,
      archived: false
    }
  },
  {
    id: SECOND_ROW,
    title: "Retire the old tracker",
    place: { rowOf: ROADMAP_ROWS },
    created: { at: "2026-10-10T08:11:00.000Z", by: MAYA },
    edited: { at: "2026-10-10T08:52:00.000Z", by: MAYA },
    content: [["Once the importer has run twice without an error."]],
    row: { status: "Not started", owners: [MAYA], due: { start: "2026-11-20", end: null }, done: false, number: 43, archived: false }
  },
  {
    id: ARCHIVED_ROW,
    title: "Evaluate a second paging service",
    place: { rowOf: ROADMAP_ROWS },
    created: { at: "2026-10-10T08:12:00.000Z", by: PRIYA },
    edited: { at: "2026-10-10T08:58:00.000Z", by: PRIYA },
    content: [["Parked: the current service renewed for a year."]],
    row: { status: "Done", owners: [PRIYA], due: null, done: true, number: 44, archived: true }
  },
  {
    id: LATE_ROW,
    title: "Bring marlin-teapot into the release train",
    place: { rowOf: ROADMAP_ROWS },
    created: { at: "2026-10-10T09:20:00.000Z", by: MAYA },
    edited: { at: "2026-10-10T09:21:00.000Z", by: MAYA },
    content: [["Its builds go out with Tuesday's release from November on."]],
    row: { status: "Not started", owners: [TOMAS], due: { start: "2026-12-01", end: null }, done: false, number: 45, archived: false }
  },
  {
    id: BOARD_ROW,
    title: "Pick the launch date",
    place: { rowOf: BOARD_ROWS },
    created: { at: "2026-10-10T08:21:00.000Z", by: MAYA },
    edited: { at: "2026-10-10T08:25:00.000Z", by: MAYA },
    content: [["Before the beta opens."]],
    row: { status: "In progress", owners: [MAYA], due: null, done: false, number: 1, archived: false }
  },
  {
    id: DRAFT,
    title: "Handover notes",
    place: { page: HANDBOOK },
    created: { at: "2026-10-10T09:58:00.000Z", by: PRIYA },
    edited: { at: "2026-10-10T10:00:00.000Z", by: PRIYA },
    content: [["Started on the pager's handover, and not ready to be read."]],
    removed: "trashed"
  },
  {
    id: OLD_CHECKLIST,
    title: "Onboarding checklist",
    place: { page: HANDBOOK },
    created: { at: "2026-10-09T16:00:00.000Z", by: MAYA },
    edited: { at: "2026-10-10T08:35:00.000Z", by: MAYA },
    content: [["Superseded by the handbook itself."]],
    trashedBefore: true
  }
]
