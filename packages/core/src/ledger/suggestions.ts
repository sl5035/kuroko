import type { Db } from "../store/database"
import { peopleToCompare, peopleWithAnyName, peopleWithName, type ComparedIdentity } from "../store/people"

/** The most people the suggestions compare, those seen most recently: the work grows with the square of their number. */
export const PEOPLE_COMPARED = 200

/** Two people who may be one: a merge moves `principalId` into `intoPrincipalId`. */
export interface Suggestion {
  principalId: string
  intoPrincipalId: string
}

type NameKind = NonNullable<ComparedIdentity["kind"]>

/** A person compared, with what their identities in the accounts in use go by, each name folded. */
interface Compared {
  id: string
  /** Each account and source they have an identity in: a source tells apart two people it knows. */
  places: Set<string>
  identities: Set<string>
  lastSeenAt: string
  goesBy: Record<NameKind, Set<string>>
}

/** A suggestion, with the later of the moments its two people were last seen. */
interface Pair extends Suggestion {
  lastSeenAt: string
}

/** The names of the people compared, each with whom it leads to. */
interface Index {
  /** Each full name, with its letter triples, the people compared who have it, and everybody in use who has it. */
  names: Map<string, { triples: Set<string>; compared: Set<string>; everybody: string[] }>
  /** Each letter triple, with the full names that have it. */
  byTriple: Map<string, Set<string>>
  /** Each login a first initial and a surname make, with the people compared whose full name makes it. */
  byInitials: Map<string, Set<string>>
  /** Each login of a person compared whom only logins name, with those people. */
  byLogin: Map<string, Set<string>>
}

/** How many letter triples two folded names share, and how many either has, each word padded with two spaces before and one after. */
export function sharedTriples(a: string, b: string): { shared: number; either: number } {
  const [ofA, ofB] = [triplesOf(a), triplesOf(b)]
  const shared = [...ofA].filter((triple) => ofB.has(triple)).length
  return { shared, either: ofA.size + ofB.size - shared }
}

/** The pairs of people who may be one person by their full names or a login, each pair once, the pair seen most recently first. */
export function suggestPeople(db: Db): Suggestion[] {
  const people = comparedPeople(peopleToCompare(db, PEOPLE_COMPARED))
  const index = indexOf(db, people)
  const candidates = new Map<string, string>()
  for (const person of people.values()) {
    const candidate = candidateOf(db, person, index)
    if (candidate !== undefined) candidates.set(person.id, candidate)
  }
  const pairs: Pair[] = []
  for (const [id, candidate] of candidates) {
    const [person, other] = [people.get(id), people.get(candidate)]
    // Each pair once, from the side whose id sorts first: one person in two pairs would join three people.
    if (person === undefined || other === undefined || id > candidate || candidates.get(candidate) !== id) continue
    if (![...person.places].some((place) => other.places.has(place))) pairs.push(pairOf(person, other))
  }
  return pairs
    .toSorted(
      (a, b) =>
        compare(b.lastSeenAt, a.lastSeenAt) || compare(a.principalId, b.principalId) || compare(a.intoPrincipalId, b.intoPrincipalId)
    )
    .map(({ principalId, intoPrincipalId }) => ({ principalId, intoPrincipalId }))
}

function comparedPeople(rows: readonly ComparedIdentity[]): Map<string, Compared> {
  const people = new Map<string, Compared>()
  for (const { principalId, identityId, accountId, source, lastSeenAt, name, kind } of rows) {
    const person = people.get(principalId) ?? {
      id: principalId,
      places: new Set<string>(),
      identities: new Set<string>(),
      lastSeenAt,
      goesBy: { name: new Set<string>(), given: new Set<string>(), handle: new Set<string>() }
    }
    people.set(principalId, person)
    person.places.add(JSON.stringify([accountId, source]))
    person.identities.add(identityId)
    if (lastSeenAt > person.lastSeenAt) person.lastSeenAt = lastSeenAt
    if (name !== null && kind !== null) person.goesBy[kind].add(name)
  }
  return people
}

// Everybody in use who has a full name counts against a suggestion, also somebody seen before those compared.
function indexOf(db: Db, people: Map<string, Compared>): Index {
  const index: Index = { names: new Map(), byTriple: new Map(), byInitials: new Map(), byLogin: new Map() }
  for (const { id, goesBy } of people.values()) {
    if (goesBy.name.size === 0) for (const login of goesBy.handle) addTo(index.byLogin, login, id)
    for (const name of goesBy.name) {
      for (const login of initialAndSurname(name)) addTo(index.byInitials, login, id)
      const known = index.names.get(name)
      if (known !== undefined) {
        known.compared.add(id)
        continue
      }
      const triples = triplesOf(name)
      index.names.set(name, { triples, compared: new Set([id]), everybody: peopleWithName(db, name) })
      for (const triple of triples) addTo(index.byTriple, triple, name)
    }
  }
  return index
}

// The first rung that finds anybody but the person decides, exact names before alike ones: its one person, or nobody when it
// finds more, so that a second person as close keeps the first from being suggested.
function candidateOf(db: Db, person: Compared, index: Index): string | undefined {
  const rungs =
    person.goesBy.name.size > 0
      ? [() => sameName(person, index), () => loginsNaming(person, index), () => alikeName(person, index)]
      : [() => namedByLogins(db, person, index)]
  for (const rung of rungs) {
    const found = rung()
    found.delete(person.id)
    if (found.size > 0) return found.size === 1 ? [...found][0] : undefined
  }
  return undefined
}

function sameName(person: Compared, index: Index): Set<string> {
  return new Set([...person.goesBy.name].flatMap((name) => index.names.get(name)?.everybody ?? []))
}

/** The people compared whom only logins name, whose login is a name of the person's, a handle, or a first initial and surname. */
function loginsNaming(person: Compared, index: Index): Set<string> {
  const { name, given, handle } = person.goesBy
  const forms = [...name, ...given, ...handle, ...[...name].flatMap(initialAndSurname)]
  return new Set(forms.flatMap((form) => [...(index.byLogin.get(form) ?? [])]))
}

/** The people compared with a full name that shares three fifths of the letter triples either has with one of the person's. */
function alikeName(person: Compared, index: Index): Set<string> {
  const found = new Set<string>()
  for (const name of person.goesBy.name) {
    const triples = triplesOf(name)
    const shared = new Map<string, number>()
    for (const triple of triples) for (const other of index.byTriple.get(triple) ?? []) shared.set(other, (shared.get(other) ?? 0) + 1)
    for (const [other, count] of shared) {
      const entry = index.names.get(other)
      // In integers, since 9 of 15 is exactly the limit.
      if (entry !== undefined && 5 * count >= 3 * (triples.size + entry.triples.size - count))
        for (const id of entry.compared) found.add(id)
    }
  }
  return found
}

// Exact only, never alike: a login that is nearly somebody's name or login is too weak a sign to suggest anybody.
function namedByLogins(db: Db, person: Compared, index: Index): Set<string> {
  return new Set([...person.goesBy.handle].flatMap((login) => [...peopleWithAnyName(db, login), ...(index.byInitials.get(login) ?? [])]))
}

// A merge pins each identity it moves, and the user undoes each on its own, so the person with fewer moves; the id settles a tie,
// so that a pair reads the same at every call.
function pairOf(one: Compared, other: Compared): Pair {
  const oneMoves = one.identities.size < other.identities.size || (one.identities.size === other.identities.size && one.id > other.id)
  const [moving, into] = oneMoves ? [one, other] : [other, one]
  return {
    principalId: moving.id,
    intoPrincipalId: into.id,
    lastSeenAt: one.lastSeenAt > other.lastSeenAt ? one.lastSeenAt : other.lastSeenAt
  }
}

function triplesOf(name: string): Set<string> {
  const triples = new Set<string>()
  for (const word of name.split(" ")) {
    const padded = `  ${word} `
    for (let start = 0; start + 3 <= padded.length; start++) triples.add(padded.slice(start, start + 3))
  }
  return triples
}

// The login `mokafor` is Maya Okafor's first initial and surname; a name of one word has no surname.
function initialAndSurname(name: string): string[] {
  const words = name.split(" ")
  const surname = words.length > 1 ? words.at(-1) : undefined
  return surname === undefined ? [] : [`${name.charAt(0)}${surname}`]
}

function addTo(map: Map<string, Set<string>>, key: string, value: string): void {
  const values = map.get(key)
  if (values === undefined) map.set(key, new Set([value]))
  else values.add(value)
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}
