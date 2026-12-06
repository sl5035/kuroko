/** One query the connector sends, and the most complexity points Linear counts for it at its largest page. */
export interface LinearQuery {
  name: string
  text: string
  points: number
}

/** The most items a page of changes holds, and the most that one request asks for by id. */
export const PAGE_SIZE = 50
/** The entries of its history that come with an issue. */
export const HISTORY_SIZE = 25
/** The entries of a longer history that each further request brings. */
export const HISTORY_MORE_SIZE = 100
/** The most ids a page of a listing holds, and the most names that one request asks for. */
export const LISTING_SIZE = 250
/** How many of a project's teams are asked for: enough to tell whether every one of them is public. */
export const PROJECT_TEAMS_SIZE = 10
/** No query may cost more: half of what Linear refuses a single query at. */
export const QUERY_CEILING = 5_000

const PAGE_INFO = `pageInfo { hasNextPage endCursor }`
// Asked of every list that is read in one request: a list that says it goes on is not taken for whole.
const MORE = `pageInfo { hasNextPage }`
const HISTORY_FIELDS = `nodes { id createdAt actorId fromAssigneeId toAssigneeId fromStateId toStateId fromDueDate toDueDate fromPriority toPriority }
      ${PAGE_INFO}`

const ISSUE = `fragment IssueFields on Issue {
  id identifier title description url priority priorityLabel dueDate createdAt updatedAt trashed previousIdentifiers
  state { id name type }
  assignee { id name }
  creator { id name }
  project { id name }
  history(first: ${HISTORY_SIZE}, includeArchived: true, orderBy: createdAt) {
      ${HISTORY_FIELDS}
  }
}`
const COMMENT = `fragment CommentFields on Comment {
  id body url createdAt updatedAt quotedText issueId
  issue { trashed }
  user { id name app }
  externalUser { id name }
  botActor { type }
}`
const PROJECT = `fragment ProjectFields on Project {
  id name description content url createdAt updatedAt trashed targetDate
  status { id name type }
  lead { id name }
  creator { id name }
  teams(first: ${PROJECT_TEAMS_SIZE}, includeArchived: true) { nodes { visibility } ${MORE} }
}`
const USER = `fragment UserFields on User { id name displayName email app url createdAt updatedAt }`
// The stream's team as the key sees it now: a list that is empty, and no error, for a team it no longer shows.
const TEAM = `teams(first: 1, includeArchived: true, filter: { id: { eq: $team } }) { nodes { id visibility } ${MORE} }`
const IN_TEAM = `team: { id: { eq: $team } }`
const ON_TEAM_ISSUE = `issue: { team: { id: { eq: $team } } }`
const OF_TEAM = `accessibleTeams: { some: { id: { eq: $team } } }`
const SLICE = `updatedAt: { gte: $from, lt: $to }`
const SLICE_VARS = `$from: DateTimeOrDuration!, $to: DateTimeOrDuration!, $first: Int!, $after: String`
const IDS_VARS = `$team: ID!, $since: DateTimeOrDuration!, $first: Int!, $after: String`

/** Every query, by its name: the nineteen below. */
export const QUERIES = {
  Viewer: {
    name: "Viewer",
    points: 578,
    text: `query Viewer($after: String) {
  viewer { id name }
  teams(first: ${LISTING_SIZE}, after: $after) { nodes { id key name visibility } ${PAGE_INFO} }
}`
  },
  IssueChanged: {
    name: "IssueChanged",
    points: 7,
    text: `query IssueChanged($team: ID!, $from: DateTimeOrDuration!) {
  organization { createdAt }
  ${TEAM}
  issues(first: 1, includeArchived: true, filter: { ${IN_TEAM}, updatedAt: { gte: $from } }) { nodes { id } ${MORE} }
}`
  },
  CommentChanged: {
    name: "CommentChanged",
    points: 7,
    text: `query CommentChanged($team: ID!, $from: DateTimeOrDuration!) {
  organization { createdAt }
  ${TEAM}
  comments(first: 1, includeArchived: true, filter: { ${ON_TEAM_ISSUE}, updatedAt: { gte: $from } }) { nodes { id } ${MORE} }
}`
  },
  ProjectChanged: {
    name: "ProjectChanged",
    points: 7,
    text: `query ProjectChanged($team: ID!, $from: DateTimeOrDuration!) {
  organization { createdAt }
  ${TEAM}
  projects(first: 1, includeArchived: true, filter: { ${OF_TEAM}, updatedAt: { gte: $from } }) { nodes { id } ${MORE} }
}`
  },
  UserChanged: {
    name: "UserChanged",
    points: 4,
    text: `query UserChanged($from: DateTimeOrDuration!) {
  organization { createdAt }
  users(first: 1, includeArchived: true, includeDisabled: true, filter: { updatedAt: { gte: $from } }) { nodes { id } ${MORE} }
}`
  },
  Issues: {
    name: "Issues",
    points: 3_042,
    text: `query Issues($team: ID!, ${SLICE_VARS}) {
  issues(first: $first, after: $after, includeArchived: true, orderBy: updatedAt, filter: { ${IN_TEAM}, ${SLICE} }) { nodes { ...IssueFields } ${PAGE_INFO} }
}
${ISSUE}`
  },
  Comments: {
    name: "Comments",
    points: 322,
    text: `query Comments($team: ID!, ${SLICE_VARS}) {
  comments(first: $first, after: $after, includeArchived: true, orderBy: updatedAt, filter: { ${ON_TEAM_ISSUE}, ${SLICE} }) { nodes { ...CommentFields } ${PAGE_INFO} }
}
${COMMENT}`
  },
  Projects: {
    name: "Projects",
    points: 1_382,
    text: `query Projects($team: ID!, ${SLICE_VARS}) {
  projects(first: $first, after: $after, includeArchived: true, orderBy: updatedAt, filter: { ${OF_TEAM}, ${SLICE} }) { nodes { ...ProjectFields } ${PAGE_INFO} }
}
${PROJECT}`
  },
  Users: {
    name: "Users",
    points: 92,
    text: `query Users(${SLICE_VARS}) {
  users(first: $first, after: $after, includeArchived: true, includeDisabled: true, orderBy: updatedAt, filter: { ${SLICE} }) { nodes { ...UserFields } ${PAGE_INFO} }
}
${USER}`
  },
  IssueHistory: {
    name: "IssueHistory",
    points: 213,
    text: `query IssueHistory($id: ID!, $after: String!) {
  issues(first: 1, includeArchived: true, filter: { id: { eq: $id } }) {
    nodes {
      id
      history(first: ${HISTORY_MORE_SIZE}, after: $after, includeArchived: true, orderBy: createdAt) {
        ${HISTORY_FIELDS}
      }
    }
  }
}`
  },
  UserNames: {
    name: "UserNames",
    points: 302,
    text: `query UserNames($ids: [ID!]!, $first: Int!) {
  users(first: $first, includeArchived: true, includeDisabled: true, filter: { id: { in: $ids } }) { nodes { id name } ${MORE} }
}`
  },
  StateNames: {
    name: "StateNames",
    points: 327,
    text: `query StateNames($ids: [ID!]!, $first: Int!) {
  workflowStates(first: $first, includeArchived: true, filter: { id: { in: $ids } }) { nodes { id name type } ${MORE} }
}`
  },
  IssueIds: {
    name: "IssueIds",
    points: 302,
    text: `query IssueIds(${IDS_VARS}) {
  issues(first: $first, after: $after, includeArchived: true, orderBy: createdAt, filter: { ${IN_TEAM}, updatedAt: { gte: $since } }) { nodes { id trashed } ${PAGE_INFO} }
}`
  },
  CommentIds: {
    name: "CommentIds",
    points: 1_377,
    text: `query CommentIds(${IDS_VARS}) {
  comments(first: $first, after: $after, includeArchived: true, orderBy: createdAt, filter: { ${ON_TEAM_ISSUE}, updatedAt: { gte: $since } }) { nodes { id user { app } externalUser { id } botActor { type } issue { trashed } } ${PAGE_INFO} }
}`
  },
  ProjectIds: {
    name: "ProjectIds",
    points: 302,
    text: `query ProjectIds(${IDS_VARS}) {
  projects(first: $first, after: $after, includeArchived: true, orderBy: createdAt, filter: { ${OF_TEAM}, updatedAt: { gte: $since } }) { nodes { id trashed } ${PAGE_INFO} }
}`
  },
  IssuesByIds: {
    name: "IssuesByIds",
    points: 3_045,
    text: `query IssuesByIds($team: ID!, $ids: [ID!]!, $first: Int!) {
  ${TEAM}
  issues(first: $first, includeArchived: true, filter: { id: { in: $ids }, ${IN_TEAM} }) { nodes { ...IssueFields } ${MORE} }
}
${ISSUE}`
  },
  CommentsByIds: {
    name: "CommentsByIds",
    points: 325,
    text: `query CommentsByIds($team: ID!, $ids: [ID!]!, $first: Int!) {
  ${TEAM}
  comments(first: $first, includeArchived: true, filter: { id: { in: $ids }, ${ON_TEAM_ISSUE} }) { nodes { ...CommentFields } ${MORE} }
}
${COMMENT}`
  },
  ProjectsByIds: {
    name: "ProjectsByIds",
    points: 1_385,
    text: `query ProjectsByIds($team: ID!, $ids: [ID!]!, $first: Int!) {
  ${TEAM}
  projects(first: $first, includeArchived: true, filter: { id: { in: $ids }, ${OF_TEAM} }) { nodes { ...ProjectFields } ${MORE} }
}
${PROJECT}`
  },
  UsersByIds: {
    name: "UsersByIds",
    points: 92,
    text: `query UsersByIds($ids: [ID!]!, $first: Int!) {
  users(first: $first, includeArchived: true, includeDisabled: true, filter: { id: { in: $ids } }) { nodes { ...UserFields } ${MORE} }
}
${USER}`
  }
} as const satisfies Record<string, LinearQuery>
