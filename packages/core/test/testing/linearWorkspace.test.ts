import { describe, expect, test } from "vitest"
import { LINEAR_WORKSPACE, type LinearWorkspaceComment, type LinearWorkspaceIssue } from "../../src/testing/linearWorkspace"

/** The made-up word a recorded file of the workspace plants, which no log record may hold. */
const PLANTED = "wren-lattice"
// The three moments a recorded file reads the workspace by: where its account starts, inside its last hour, and after all of it.
const SINCE = "2026-10-01T00:00:00.000Z"
const DURING = "2026-10-10T09:04:00.000Z"
const AT = "2026-10-10T10:00:00.000Z"
// The forms Linear sends a time and a day in, and the form of every id here: made up, and told apart by its last three digits.
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const DAY = /^\d{4}-\d{2}-\d{2}$/
const MADE_UP_ID = /^5b0e4d1c-0000-4000-8000-000000000[0-9a-f]{3}$/

/** Every value held under a member of that name, at any depth of `value`. */
function valuesOf(value: unknown, name: string): unknown[] {
  if (Array.isArray(value)) return value.flatMap((item) => valuesOf(item, name))
  if (value === null || typeof value !== "object") return []
  return Object.entries(value).flatMap(([key, held]) => [...(key === name ? [held] : []), ...valuesOf(held, name)])
}

/** The values that are set: one that is null names nothing. */
function nonNull<T>(values: readonly (T | null)[]): T[] {
  return values.flatMap((value) => (value === null ? [] : [value]))
}

/** Every time the workspace holds: when each thing was made and last changed, and when an issue goes to the trash afterwards. */
function timesOf(): unknown[] {
  return ["createdAt", "updatedAt", "trashedAt"].flatMap((name) => valuesOf(LINEAR_WORKSPACE, name))
}

/** Whether a text of that form reads back as it is written: one that names no moment, such as the thirtieth of February, does not. */
function readsBack(text: unknown, form: RegExp): boolean {
  if (typeof text !== "string" || !form.test(text)) return false
  const moment = Date.parse(text)
  return !Number.isNaN(moment) && new Date(moment).toISOString().startsWith(text)
}

/** The last three digits of an item's id: what tells it from the others. */
function digitsOf({ node }: { node: { id: string } }): string {
  return node.id.slice(-3)
}

/** The issue of that key. */
function issueOf(key: string): LinearWorkspaceIssue {
  const found = LINEAR_WORKSPACE.issues.find(({ node }) => node.identifier === key)
  if (found === undefined) throw new Error(`the workspace holds no issue ${key}`)
  return found
}

/** The keys of the issues that `which` picks. */
function keysOf(which: (issue: LinearWorkspaceIssue) => boolean): string[] {
  return LINEAR_WORKSPACE.issues.filter(which).map(({ node }) => node.identifier)
}

/** The comments that `which` picks, each told by the last three digits of its id. */
function commentsThat(which: (comment: LinearWorkspaceComment) => boolean): string[] {
  return LINEAR_WORKSPACE.comments.filter(which).map(digitsOf)
}

describe("the made-up Linear workspace", () => {
  test("is one workspace of two teams, three people and an app's user, five states, eight issues, seven comments and two projects", () => {
    const { createdAt, viewer, teams, users, states, projectStatuses, comments, projects } = LINEAR_WORKSPACE

    expect(createdAt).toBe("2026-09-15T08:00:00.000Z")
    expect(teams.map(({ key, visibility }) => [key, visibility])).toEqual([
      ["ENG", "public"],
      ["OPS", "private"]
    ])
    expect(users.map(({ name, app }) => [name, app])).toEqual([
      ["Ada Lindqvist", false],
      ["Bram Osei", false],
      ["Chidi Varga", false],
      ["Deploy Notes", true]
    ])
    expect([states.length, projectStatuses.length, comments.length, projects.length]).toEqual([5, 2, 7, 2])
    expect(keysOf(() => true)).toEqual(["ENG-1", "ENG-2", "ENG-3", "ENG-4", "ENG-5", "ENG-6", "ENG-7", "ENG-8"])
    // A sync finds every issue in the first team, and the key acts as the first of the people.
    expect(keysOf(({ team }) => team !== teams[0]?.id)).toEqual([])
    expect(viewer).toEqual({ id: users[0]?.id, name: "Ada Lindqvist" })
  })

  test("names only made-up people", () => {
    const addresses = valuesOf(LINEAR_WORKSPACE, "email")
    const links = valuesOf(LINEAR_WORKSPACE, "url")

    // Nothing stands between the at sign and the name that is kept for examples: no subdomain, which a stricter rule would refuse.
    expect(addresses.filter((address) => typeof address !== "string" || !/^[a-z-]+@example\.test$/.test(address))).toEqual([])
    expect(links.filter((link) => typeof link !== "string" || !link.startsWith("https://linear.example/"))).toEqual([])
    // Every person has an address, and every person, issue, comment and project a link: the two lists above held them all.
    expect([addresses.length, links.length]).toEqual([4, 4 + 8 + 7 + 2])
  })

  test("holds what a recorded file tries a connector on: both kinds of a bot's comment, the trash, and three items gone when asked for again", () => {
    const { teams, issues } = LINEAR_WORKSPACE
    const inTheTrash = issueOf("ENG-5").node.id
    const going = [issueOf("ENG-7").node.id, issueOf("ENG-8").node.id]

    // The two marks Linear has for a bot's comment: written by an app's user, and credited to a bot with nobody else named.
    expect(commentsThat(({ node }) => node.user?.app === true)).toEqual(["502"])
    expect(commentsThat(({ node }) => node.botActor !== null && node.user === null && node.externalUser === null)).toEqual(["506"])
    // An issue that is in the trash when a sync finds it, with a comment on it.
    expect(keysOf(({ node }) => node.trashed === true)).toEqual(["ENG-5"])
    expect(commentsThat(({ node }) => node.issueId === inTheTrash)).toEqual(["507"])
    // What only asking shows afterwards: an issue put in the trash, an issue moved to the other team, and a comment deleted.
    expect(issues.flatMap(({ node, after }) => (after === undefined ? [] : [[node.identifier, after]]))).toEqual([
      ["ENG-7", { trashedAt: "2026-10-10T09:50:00.000Z" }],
      ["ENG-8", { movedTo: teams[1]?.id }]
    ])
    expect(commentsThat(({ after }) => after !== undefined)).toEqual(["503"])
    // No comment stands on an issue that goes: what became of a comment is then its own affair alone.
    expect(commentsThat(({ node }) => going.includes(node.issueId))).toEqual([])
  })

  test("holds a comment that was edited after it was written", () => {
    const edited = LINEAR_WORKSPACE.comments.filter(({ node }) => node.updatedAt !== node.createdAt)

    expect(edited.map((comment) => [digitsOf(comment), comment.node.createdAt, comment.node.updatedAt])).toEqual([
      ["501", "2026-10-02T10:25:00.000Z", "2026-10-02T10:30:00.000Z"]
    ])
  })

  // Linear's schema says a bot is credited wherever no user of the workspace is: so it is for what a person outside it wrote.
  test("holds a comment an outside person wrote through an integration, which quotes a passage of its issue", () => {
    const { users, comments } = LINEAR_WORKSPACE
    const [outside, ...others] = comments.filter(({ node }) => node.externalUser !== null)

    expect(others).toEqual([])
    expect(outside?.node).toMatchObject({ user: null, externalUser: { name: "Dana Whitcombe" }, botActor: { type: "integration" } })
    expect(users.map(({ id }) => id)).not.toContain(outside?.node.externalUser?.id)
    expect(issueOf("ENG-4").node.id).toBe(outside?.node.issueId)
    expect(issueOf("ENG-4").node.description).toContain(outside?.node.quotedText)
  })

  // A project is as visible as the least visible of its teams, so the workspace holds one of each kind.
  test("holds a project of the public team alone, and one that the private team shares", () => {
    const { teams, projects } = LINEAR_WORKSPACE

    expect(projects.map((project) => [project.node.name, project.teams])).toEqual([
      ["Checkout rewrite", [teams[0]?.id]],
      ["Billing export", [teams[0]?.id, teams[1]?.id]]
    ])
  })

  test("holds an issue whose history is longer than its first page says, and one with an earlier key", () => {
    const { issues } = LINEAR_WORKSPACE
    const cut = issues.filter(({ firstPage }) => firstPage !== undefined)

    expect(cut.map(({ node, firstPage, history }) => [node.identifier, firstPage, history.length])).toEqual([["ENG-4", 2, 4]])
    expect(keysOf(({ node }) => node.previousIdentifiers.length > 0)).toEqual(["ENG-3"])
    expect(issueOf("ENG-3").node.previousIdentifiers).toEqual(["OPS-14"])
    // Newest first, as Linear sends a history: a first page that is cut short then holds its newest entries.
    for (const { history } of issues) {
      const made = history.map(({ createdAt }) => createdAt)
      expect(made).toEqual(made.toSorted().toReversed())
    }
  })

  test("names no person, state, team, issue or project it does not hold, and each by the name it holds", () => {
    const { viewer, teams, users, states, projectStatuses, issues, comments, projects } = LINEAR_WORKSPACE
    const nameOf = new Map(users.map(({ id, name }) => [id, name]))
    const stateOf = new Map(states.map((state) => [state.id, state]))
    const statusOf = new Map(projectStatuses.map((status) => [status.id, status]))
    const authors = nonNull(comments.map(({ node }) => node.user))
    const people = nonNull([
      viewer,
      ...authors,
      ...issues.flatMap(({ node }) => [node.assignee, node.creator]),
      ...projects.flatMap(({ node }) => [node.lead, node.creator])
    ])
    const entries = issues.flatMap(({ history }) => history)
    const peopleOfChanges = nonNull(entries.flatMap(({ actorId, fromAssigneeId, toAssigneeId }) => [actorId, fromAssigneeId, toAssigneeId]))
    const statesOfChanges = nonNull(entries.flatMap(({ fromStateId, toStateId }) => [fromStateId, toStateId]))
    const teamsNamed = [
      ...issues.map(({ team }) => team),
      ...issues.flatMap(({ after }) => (after !== undefined && "movedTo" in after ? [after.movedTo] : [])),
      ...projects.flatMap((project) => project.teams)
    ]

    // An id the workspace does not hold has no name here, so its pair differs from what the item says.
    expect(people.map(({ id, name }) => [id, name])).toEqual(people.map(({ id }) => [id, nameOf.get(id)]))
    expect(authors.map(({ id, app }) => [id, app])).toEqual(authors.map(({ id }) => [id, users.find((user) => user.id === id)?.app]))
    expect(peopleOfChanges.filter((id) => !nameOf.has(id))).toEqual([])
    expect(issues.map(({ node }) => node.state)).toEqual(issues.map(({ node }) => stateOf.get(node.state.id)))
    expect(statesOfChanges.filter((id) => !stateOf.has(id))).toEqual([])
    expect(projects.map(({ node }) => node.status)).toEqual(projects.map(({ node }) => statusOf.get(node.status.id)))
    expect(teamsNamed.filter((id) => !teams.some((team) => team.id === id))).toEqual([])
    expect(comments.filter(({ node }) => !issues.some((issue) => issue.node.id === node.issueId))).toEqual([])
    expect(nonNull(issues.map(({ node }) => node.project))).toEqual([{ id: projects[0]?.node.id, name: projects[0]?.node.name }])
    // Every history here names somebody and some state: a history of none would have left two of the lists above empty.
    expect([peopleOfChanges.length, statesOfChanges.length].map((count) => count > 0)).toEqual([true, true])
  })

  test("gives every item an id of its own, and every time in the form Linear sends", () => {
    const { teams, users, states, projectStatuses, issues, comments, projects } = LINEAR_WORKSPACE
    const nodes = [...issues, ...comments, ...projects].map(({ node }) => node)
    const outsiders = nonNull(comments.map(({ node }) => node.externalUser))
    const ids = [
      ...teams,
      ...users,
      ...states,
      ...projectStatuses,
      ...nodes,
      ...issues.flatMap(({ history }) => history),
      ...outsiders
    ].map(({ id }) => id)
    const times = timesOf()
    const days = nonNull(["dueDate", "targetDate", "fromDueDate", "toDueDate"].flatMap((name) => valuesOf(LINEAR_WORKSPACE, name)))

    expect(new Set(ids).size).toBe(ids.length)
    expect(ids.filter((id) => !MADE_UP_ID.test(id))).toEqual([])
    expect(times.filter((time) => !readsBack(time, TIME))).toEqual([])
    expect(days.filter((day) => !readsBack(day, DAY))).toEqual([])
    // The workspace's own time, two of each person, issue, comment and project, one of each change, and the time of the trash.
    expect([ids.length, times.length, days.length]).toEqual([2 + 4 + 5 + 2 + 8 + 7 + 2 + 10 + 1, 1 + 2 * (4 + 8 + 7 + 2) + 10 + 1, 3])
  })

  // A log record written in a hurry holds a title, a name or the first words of a text: a word planted deep in one text would miss it.
  test("holds one made-up word in a title, in a team's name, and at the beginning and in the middle of a text", () => {
    const placeIn = (text: string | null): number => (text === null ? -1 : text.indexOf(PLANTED))

    expect(keysOf(({ node }) => placeIn(node.title) !== -1)).toEqual(["ENG-4"])
    expect(LINEAR_WORKSPACE.teams.filter(({ name }) => placeIn(name) !== -1).map(({ key }) => key)).toEqual(["OPS"])
    expect(keysOf(({ node }) => placeIn(node.description) === 0)).toEqual(["ENG-6"])
    expect(keysOf(({ node }) => placeIn(node.description) > 0)).toEqual(["ENG-1"])
    // Each of the three issues is one a sync stores: none is in the trash, and none goes afterwards.
    expect(keysOf(({ node, after }) => node.trashed === true || after !== undefined)).toEqual(["ENG-5", "ENG-7", "ENG-8"])
  })

  // A listing names what a stream holds whatever its account's start, so nothing here is older than the start a recorded file has.
  test("fits the moments a recorded file reads it by: nothing was changed before its start, and all of it happened before its end", () => {
    const { issues, comments, projects } = LINEAR_WORKSPACE
    const changed = [...issues, ...comments, ...projects].map(({ node }) => node.updatedAt)

    expect(changed.filter((time) => time < SINCE)).toEqual([])
    expect(timesOf().filter((time) => typeof time !== "string" || time >= AT)).toEqual([])
  })

  // A file asks by id on a clock that stands inside the recording. A reading timed by that clock stores a removal behind a
  // version that is newer than it: so one item that is gone by then has to have changed after that moment, or nothing would show.
  test("holds items changed after a moment in its last hour, one of them gone when it is asked for again", () => {
    const { teams, issues, comments } = LINEAR_WORKSPACE
    const late = [...issues, ...comments].filter(({ node }) => node.updatedAt > DURING)

    expect(late.map(digitsOf)).toEqual(["406", "408", "505"])
    expect(late.filter(({ after }) => after !== undefined).map(digitsOf)).toEqual(["408"])
    expect(issueOf("ENG-8").after).toEqual({ movedTo: teams[1]?.id })
  })
})
