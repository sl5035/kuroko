import type { SourceEvent } from "../../../src/connectors/contract"

/**
 * One event of each kind, worked out by hand: what a first read of a public team makes of the issue ENG-3, of the comment that
 * was edited after it was written, of the project "Checkout rewrite" and of Chidi Varga, all of the made-up workspace.
 */
export const WORKED_EVENTS = {
  issue: {
    source: "linear",
    objectId: "issue:5b0e4d1c-0000-4000-8000-000000000403",
    kind: "issue",
    sourceVersion: "2026-10-08T09:00:00.000Z",
    via: "backfill",
    occurredAt: "2026-10-08T09:00:00.000Z",
    actorRef: null,
    visibility: "public",
    op: "upsert",
    payload: {
      url: "https://linear.example/larkfield/issue/ENG-3",
      createdAt: "2026-10-07T15:00:00.000Z",
      authorName: null,
      key: "ENG-3",
      title: "Show the order number on the receipt",
      text: "",
      containerId: "5b0e4d1c-0000-4000-8000-0000000000e1",
      fields: { status: "In Review", assignee: "Bram Osei", dueDate: null, previousKeys: "OPS-14" },
      changes: [
        {
          field: "assignee",
          from: "Chidi Varga",
          to: "Bram Osei",
          at: "2026-10-07T16:00:00.000Z",
          actorRef: "linear:user:5b0e4d1c-0000-4000-8000-000000000103",
          fromRef: "linear:user:5b0e4d1c-0000-4000-8000-000000000103",
          toRef: "linear:user:5b0e4d1c-0000-4000-8000-000000000102"
        },
        {
          field: "dueDate",
          from: "2026-10-30",
          to: null,
          at: "2026-10-07T16:00:00.000Z",
          actorRef: "linear:user:5b0e4d1c-0000-4000-8000-000000000103"
        },
        {
          field: "status",
          from: "Backlog",
          to: "In Review",
          at: "2026-10-08T08:50:00.000Z",
          actorRef: null,
          fromRef: "5b0e4d1c-0000-4000-8000-000000000201",
          toRef: "5b0e4d1c-0000-4000-8000-000000000204",
          fromCategory: "backlog",
          toCategory: "started"
        }
      ],
      refs: { assignee: ["linear:user:5b0e4d1c-0000-4000-8000-000000000102"], status: "5b0e4d1c-0000-4000-8000-000000000204" },
      statusCategory: "started"
    }
  },
  comment: {
    source: "linear",
    objectId: "comment:5b0e4d1c-0000-4000-8000-000000000501",
    kind: "comment",
    sourceVersion: "2026-10-02T10:30:00.000Z",
    via: "backfill",
    occurredAt: "2026-10-02T10:30:00.000Z",
    actorRef: "linear:user:5b0e4d1c-0000-4000-8000-000000000102",
    visibility: "public",
    op: "upsert",
    payload: {
      url: "https://linear.example/larkfield/issue/ENG-1#comment-1",
      createdAt: "2026-10-02T10:25:00.000Z",
      authorName: "Bram Osei",
      parentId: "issue:5b0e4d1c-0000-4000-8000-000000000401",
      text: "It also happens on the hotel network."
    }
  },
  project: {
    source: "linear",
    objectId: "project:5b0e4d1c-0000-4000-8000-000000000301",
    kind: "document",
    sourceVersion: "2026-10-03T09:00:00.000Z",
    via: "backfill",
    occurredAt: "2026-10-03T09:00:00.000Z",
    actorRef: null,
    visibility: "public",
    op: "upsert",
    payload: {
      url: "https://linear.example/larkfield/project/checkout-rewrite",
      createdAt: "2026-10-01T09:00:00.000Z",
      authorName: "Ada Lindqvist",
      title: "Checkout rewrite",
      text: "One payment step in place of three.\n\nThe card form, the retry and the receipt move to one page.",
      containerId: null,
      fields: { status: "In Progress", lead: "Ada Lindqvist", targetDate: "2026-11-30" },
      refs: { status: "5b0e4d1c-0000-4000-8000-000000000211" },
      statusCategory: "started"
    }
  },
  person: {
    source: "linear",
    objectId: "linear:user:5b0e4d1c-0000-4000-8000-000000000103",
    kind: "person",
    sourceVersion: "2026-10-02T11:00:00.000Z",
    via: "backfill",
    occurredAt: "2026-10-02T11:00:00.000Z",
    actorRef: null,
    visibility: "public",
    op: "upsert",
    payload: {
      url: "https://linear.example/larkfield/profiles/chidi",
      createdAt: "2026-10-01T08:15:00.000Z",
      displayName: "Chidi Varga",
      handle: "chidi",
      email: "chidi@example.test",
      bot: false
    }
  }
} satisfies Record<string, SourceEvent>
