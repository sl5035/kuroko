import { addAlias, foldName, type AliasKind } from "../store/aliases"
import type { Db } from "../store/database"
import { readEntity } from "../store/entities"
import type { ObjectRef } from "../store/events"
import { ensureEntity, type SourceEntity } from "./facts"
import { entityIdOf } from "./ids"

/** One version of a thing as it names itself. */
export interface Naming {
  /** Whether it is the newest version of the object the log holds: only that one says what the thing is called now. */
  newest: boolean
  /** This installation's clock, which dates an entity that is new. */
  at: string
}

/** What one version of an issue or a pull request says it is called, and where it lies. */
export interface ItemNames {
  key: string
  /** The keys the item had before, as its source lists them. */
  earlierKeys: readonly string[]
  /** What the item lies in: for a pull request, its repository's name. */
  containerId: string | null
}

// The sources whose issues lie in repositories, as a pull request of any source does.
const ISSUES_IN_REPOSITORIES: readonly string[] = ["github"]
const PROJECT_PREFIX = "project:"
const REPOSITORY_PREFIX = "repository:"

/** An issue or a pull request as something facts can be about: it is called by its key. */
export function itemEntity(object: ObjectRef, type: "issue" | "pull_request", key: string): SourceEntity {
  return { ...object, type, label: key }
}

/** Whether a document is a project: its tracker gives it an id that says so. */
export function isProject(objectId: string): boolean {
  return objectId.startsWith(PROJECT_PREFIX)
}

/** A project as something facts can be about: it is called by its title. */
export function projectEntity(object: ObjectRef, title: string): SourceEntity {
  return { ...object, type: "project", label: title }
}

/**
 * The repository an item lies in, or undefined for an item that lies in none: a pull request's container is one, and so is an
 * issue's where the source keeps issues in repositories. No event is the repository's own, so its object id is made from its name.
 */
export function repositoryEntity(item: ObjectRef, type: "issue" | "pull_request", containerId: string | null): SourceEntity | undefined {
  if (containerId === null || (type === "issue" && !ISSUES_IN_REPOSITORIES.includes(item.source))) return undefined
  // A container with no name to go by is no repository: nothing would find its entity.
  if (foldName(containerId) === "") return undefined
  return {
    accountId: item.accountId,
    source: item.source,
    objectId: `${REPOSITORY_PREFIX}${containerId}`,
    type: "repository",
    label: containerId
  }
}

/**
 * Stores the names one version of an issue or a pull request gives: its key and the keys it had before, and its repository's
 * name with and without the owner. Returns the id of the item's entity.
 */
export function nameItem(db: Db, object: ObjectRef, type: "issue" | "pull_request", names: ItemNames, naming: Naming): string {
  const repository = repositoryEntity(object, type, names.containerId)
  if (repository !== undefined) {
    const short = repository.label.slice(repository.label.lastIndexOf("/") + 1)
    nameThing(db, repository, "title", [repository.label, short], naming)
  }
  return nameThing(db, itemEntity(object, type, names.key), "key", [names.key, ...names.earlierKeys], naming)
}

/** Stores the name one version of a project gives: its title. Returns the id of the project's entity. */
export function nameProject(db: Db, object: ObjectRef, title: string, naming: Naming): string {
  return nameThing(db, projectEntity(object, title), "title", [title], naming)
}

/** Makes sure a thing's entity is there, called what its newest version calls it, and adds the names this version gives. */
function nameThing(db: Db, thing: SourceEntity, kind: AliasKind, names: readonly string[], { newest, at }: Naming): string {
  const known = readEntity(db, entityIdOf(thing))
  const id = newest || known === undefined ? ensureEntity(db, thing, at) : known.id
  for (const alias of names) addAlias(db, { targetKind: "entity", targetId: id, alias, kind })
  return id
}
