import { addAlias, deleteAliases, foldName, type AliasKind } from "../store/aliases"
import type { Db } from "../store/database"
import {
  describeIdentity,
  eraseIdentityNames,
  insertIdentity,
  joinPerson,
  markSeen,
  peopleWithEmail,
  peopleWithExternalId,
  peopleWithHandle,
  readIdentity,
  renamePrincipal,
  standsAlone,
  type Identity
} from "../store/people"
import { identityIdOf, principalIdOf } from "./ids"

/** Names a person as one account of one source knows them: `ref` is the id every event of that source names them by. */
export interface PersonRef {
  accountId: string
  source: string
  ref: string
}

/** One version of a person's own event. */
export interface PersonVersion extends PersonRef {
  displayName: string
  handle: string | null
  /** An address the source vouches for, as the source writes it. */
  email: string | null
  bot: boolean
  /** When the version happened at its source. */
  at: string
  /** Whether it is the newest version of the person the log holds. */
  newest: boolean
}

/** The mailboxes that are no one person's: an address of one of them joins nobody. */
export const ROLE_MAILBOXES: readonly string[] = ["eng", "team", "noreply", "no-reply"]

const ADDRESS = /^[^@\s]+@[^@\s]+$/
const GITHUB = "github"
// GitHub's two forms of an address that hides a person's own: with the account's number before the login, and without.
const NO_REPLY = /^(?:(\d+)\+)?([^@+\s]+)@users\.noreply\.github\.com$/

/**
 * Makes sure the identity an event names is there, and that the stretch of time it was seen in holds `at`. A new one is
 * stored with the person made for it, whose id comes from the identity's. Returns the identity's id.
 */
export function seeIdentity(db: Db, { accountId, source, ref }: PersonRef, at: string): string {
  const id = identityIdOf(accountId, source, ref)
  const known = readIdentity(db, id)
  if (known === undefined) insertIdentity(db, { id, accountId, source, externalId: ref, principalId: principalIdOf(id), at })
  else {
    markSeen(db, id, at)
    // A person is called by the identity seen first, which one with a name may have become by being seen earlier.
    if (known.displayName !== null && at < known.firstSeenAt) renamePrincipal(db, known.principalId)
  }
  return id
}

/**
 * Takes in one version of a person's own event. Every version gives the identity its names to be found by, and the newest also
 * says what the identity is called now, may join it to a person, and names that person. Returns the identity's id.
 */
export function recordPerson(db: Db, person: PersonVersion): string {
  const id = seeIdentity(db, person, person.at)
  for (const [kind, alias] of namesOf(person)) addAlias(db, { targetKind: "identity", targetId: id, alias, kind })
  if (!person.newest) return id
  const written = person.email?.trim().toLowerCase() ?? ""
  // A text that is no address joins nobody: a source that wrote the same placeholder for everyone would make them one person.
  const address = !person.bot && ADDRESS.test(written) ? written : null
  const emailNorm = address === null || NO_REPLY.test(address) || isRoleMailbox(address) ? null : address
  describeIdentity(db, id, { handle: person.handle, displayName: person.displayName, emailNorm, kind: person.bot ? "bot" : "person" })
  const identity = readIdentity(db, id)
  if (identity === undefined) return id
  const joined = address === null ? undefined : join(db, identity, address)
  renamePrincipal(db, joined ?? identity.principalId)
  return id
}

/**
 * Erases what a deleted person's events said of them: the identity's names, its address, and its person's name where that was
 * this identity's. The identity stays with its person, since facts name it.
 */
export function forgetPerson(db: Db, { accountId, source, ref }: PersonRef): void {
  const identity = readIdentity(db, identityIdOf(accountId, source, ref))
  if (identity === undefined) return
  deleteAliases(db, "identity", identity.id)
  eraseIdentityNames(db, identity.id)
  renamePrincipal(db, identity.principalId)
}

/** The names a version of a person gives: the whole name, its first word when there are more, and the handle. */
function namesOf({ displayName, handle, bot }: PersonVersion): [AliasKind, string][] {
  const [given, ...rest] = displayName.trim().split(/\s+/)
  // A login that a source also gives as the name is a handle and nothing more; a name of several words is no login.
  if (handle !== null && rest.length === 0 && foldName(displayName) === foldName(handle)) return [["handle", handle]]
  const names: [AliasKind, string][] = [["name", displayName]]
  // The first word of a bot's name is a product's, and would count as the given name of whoever shares it.
  if (!bot && given !== undefined && rest.length > 0) names.push(["given", given])
  if (handle !== null) names.push(["handle", handle])
  return names
}

function isRoleMailbox(address: string): boolean {
  return ROLE_MAILBOXES.includes(address.slice(0, address.indexOf("@")))
}

/**
 * Joins an identity that stands alone to the one person its address points at, and returns that person's id: by GitHub's
 * no-reply form first, which is never compared as an address, and else by an equal address. With no such person, or two, it stays.
 */
function join(db: Db, identity: Identity, address: string): string | undefined {
  if (!standsAlone(db, identity)) return undefined
  const hidden = NO_REPLY.exec(address)
  const people =
    hidden !== null
      ? githubPeople(db, identity.id, hidden[1], hidden[2])
      : identity.emailNorm === null
        ? []
        : peopleWithEmail(db, identity.id, identity.emailNorm)
  const [only] = people
  if (only === undefined || people.length > 1) return undefined
  joinPerson(db, identity, only, hidden !== null ? "noreply" : "email")
  return only
}

/** The people GitHub's no-reply address names: by the account's number when the address has one, else by the login. */
function githubPeople(db: Db, identityId: string, number: string | undefined, login: string | undefined): string[] {
  if (number !== undefined) return peopleWithExternalId(db, identityId, GITHUB, `${GITHUB}:user:${number}`)
  return login === undefined ? [] : peopleWithHandle(db, identityId, GITHUB, login)
}
