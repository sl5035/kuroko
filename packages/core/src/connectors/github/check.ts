import { z } from "zod"
import { isoTimeSchema, personRef, type CheckResult } from "../contract"
import { AuthFailedError } from "../errors"
import { readBody, type Reply } from "../transport"
import type { Client } from "./client"
import { SOURCE } from "./names"
import { meSchema, repositorySchema } from "./schemas"
import { isRepositoryId, probePaths } from "./streams"

/** The most pages of repositories a check reads, a hundred repositories each. */
export const REPOSITORY_PAGES = 10

// The two forms GitHub writes a token's expiry in, with UTC by name or with an offset; one in another form is not guessed at.
const EXPIRY = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) (UTC|[+-]\d{4})$/

/** A time written out with its zone, in the form every time has; null for what is no time, or one outside the years that form holds. */
function instantOf(written: string): string | null {
  const at = Date.parse(written)
  if (Number.isNaN(at)) return null
  const instant = new Date(at).toISOString()
  return isoTimeSchema.safeParse(instant).success ? instant : null
}

/** When the token stops working, where the reply says so in a form that can be read. */
function expiryOf(reply: Reply): string | null {
  const [, day, time, zone] = EXPIRY.exec(reply.headers.get("github-authentication-token-expiration") ?? "") ?? []
  if (day === undefined || time === undefined || zone === undefined) return null
  // The runtime takes a day its month lacks for a day of the next month: a date is one only if it reads back as it was written.
  if (instantOf(`${day}T${time}Z`) !== `${day}T${time}.000Z`) return null
  return instantOf(`${day}T${time}${zone === "UTC" ? "Z" : `${zone.slice(0, 3)}:${zone.slice(3)}`}`)
}

/** The permissions a refusal says its request needs, as GitHub names them, each once. */
function permissionsOf(reply: Reply): string[] {
  const named = (reply.headers.get("x-accepted-github-permissions") ?? "").split(/[,;]/).map((name) => name.trim())
  return [...new Set(named.filter((name) => name !== ""))]
}

/**
 * Asks GitHub who the token acts as, which repositories it reads, and whether it may read issues and pull requests.
 * `chosen` are the repositories the account reads now: the first of them is the one the permissions are tried on.
 */
export async function checkCredential(client: Client, chosen: readonly string[], signal: AbortSignal): Promise<CheckResult> {
  const nothing = { identity: null, missing: [], containers: [], expiresAt: null }
  try {
    const me = await client.get("/user", signal, { reads: [200, 403] })
    if (me.status === 403) return { problem: "forbidden", ...nothing, missing: permissionsOf(me) }
    const { id, login } = readBody(me, meSchema)
    const result: CheckResult = {
      problem: null,
      identity: { ref: personRef(SOURCE, String(id)), name: login },
      missing: [],
      containers: [],
      expiresAt: expiryOf(me)
    }
    let next: string | null = "/user/repos?per_page=100&sort=full_name"
    for (let pages = 0; next !== null && pages < REPOSITORY_PAGES; pages++) {
      const reply = await client.get(next, signal, { reads: [200, 403] })
      if (reply.status === 403) return { ...result, problem: "forbidden", missing: permissionsOf(reply) }
      for (const { id: repositoryId, full_name: name, private: hidden } of readBody(reply, z.array(repositorySchema))) {
        result.containers.push({ id: String(repositoryId), name, visibility: hidden ? "private" : "public" })
      }
      next = client.next(reply)
    }
    // A token has one set of permissions for all its repositories, so one repository tells of them.
    const own = chosen.find(isRepositoryId)
    const probed = own ?? result.containers[0]?.id
    if (probed === undefined) return result
    for (const path of probePaths(probed)) {
      // A repository that cannot be seen at all says nothing of a permission.
      const reply = await client.get(path, signal, { reads: [200, 301, 403, 404, 410] })
      if (reply.status !== 403) continue
      const named = permissionsOf(reply)
      // On a repository nobody chose, only a refusal that names a permission is the token's: any other may be the repository's own.
      if (own === undefined && named.length === 0) continue
      result.problem = "forbidden"
      result.missing.push(...named.filter((name) => !result.missing.includes(name)))
    }
    return result
  } catch (err) {
    // A token GitHub refuses at any of these requests, or one that could not be sent at all, has failed.
    if (err instanceof AuthFailedError) return { problem: "auth_failed", ...nothing }
    throw err
  }
}
