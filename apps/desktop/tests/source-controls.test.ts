import type { RecordedResponse } from "@kuroko/core/testing"
import { RpcError, SOURCE_SECRET_SLOTS, type Client, type SourceSecretSlot } from "@kuroko/protocol"
import { describe, expect, it } from "vitest"
import { CALENDAR_SCOPE } from "../src/main/google/oauth"
import { accountControls, CONTROL_METHODS } from "../src/renderer/lib/sources"
import { ownTestCore } from "./ownTestCore"
import { listed, withAccount } from "./vaultAndCore"

const TOKEN = "made-up-token-of-a-source-account"

/** A control that asks the core for something: one of the row's buttons, or the form that chooses what the account reads. */
type Control = keyof typeof CONTROL_METHODS | "choose"

/** For the core's one account: how it stands, and for each control asked in turn whether a row has it there and how the core answers. */
function rowAndCore(client: Client, accountId: string) {
  const standing = async () => (await client.call("sources.list", {})).accounts[0]
  /** Whether a row has a control as the account stands: its button, switched on, or for a choice also the form by itself. */
  const offers = async (control: Control): Promise<boolean> => {
    const row = accountControls(await standing())
    return (
      row !== null && (row.buttons.some((button) => button.control === control && !button.off) || (control === "choose" && row.choosing))
    )
  }
  /** Asks the core for what a control stands for: a form that chooses sends what the account reads, here nothing more or less. */
  const ask = (control: Control): Promise<unknown> =>
    control === "choose"
      ? client.call("sources.configure", { accountId, containers: [], since: null })
      : client.call(CONTROL_METHODS[control], { accountId })
  /** Whether the row has each control as the account stands when it is asked, and how the core answers it there. */
  const asked = async (...controls: Control[]): Promise<string[]> => {
    const said: string[] = []
    for (const control of controls) {
      const offered = await offers(control)
      const answer = await ask(control).then(
        () => "ok",
        (err: unknown) => (err instanceof RpcError ? err.code : "thrown")
      )
      said.push(`${control}: ${offered ? "offered" : "left out"}, ${answer}`)
      // A check that was asked for has ended before anything more is asked.
      if (control === "check") await listed(client, ([account]) => !account.checking)
    }
    return said
  }
  return { standing, asked }
}

// A whole core that reads a scripted source in the fixture's place, with one account that is taken through every place an
// account can stand in. There each control is asked of the core, whether or not a row has it.
describe("the controls of an account's row, asked of a core", () => {
  it("are answered wherever the row has them, and the core refuses none but what the row leaves out", async () => {
    const { client, accountId, tracker } = await withAccount()
    await client.subscribe(["sources.changed"])
    const { standing, asked } = rowAndCore(client, accountId)

    // Not set up, and never checked.
    await client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })
    expect(await asked("pause", "resume", "readAgain", "choose", "check")).toEqual([
      "pause: left out, conflict",
      "resume: left out, conflict",
      "readAgain: left out, conflict",
      "choose: left out, conflict",
      "check: offered, ok"
    ])
    // Not set up, after a check that passed: the choice sets the account up.
    expect((await standing()).check?.answer?.problem).toBeNull()
    expect(await asked("pause", "resume", "readAgain", "check", "choose")).toEqual([
      "pause: left out, conflict",
      "resume: left out, conflict",
      "readAgain: left out, conflict",
      "check: offered, ok",
      "choose: offered, ok"
    ])
    // Set up and reading: the core takes a resume there, which changes nothing.
    expect((await standing()).configured).toBe(true)
    expect(await asked("resume", "readAgain", "choose", "check", "pause")).toEqual([
      "resume: left out, ok",
      "readAgain: offered, ok",
      "choose: offered, ok",
      "check: offered, ok",
      "pause: offered, ok"
    ])
    // Paused: the core takes a pause there, which changes nothing.
    expect((await standing()).status).toBe("paused")
    expect(await asked("pause", "readAgain", "choose", "check", "resume")).toEqual([
      "pause: left out, ok",
      "readAgain: left out, conflict",
      "choose: offered, ok",
      "check: offered, ok",
      "resume: offered, ok"
    ])
    // Reading again, with a credential the source now refuses: no choice is taken until a check has passed again.
    expect((await standing()).status).toBe("connected")
    tracker.checks((_secrets, passed) => ({ ...passed, problem: "auth_failed", identity: null }))
    expect(await asked("check", "choose", "readAgain")).toEqual([
      "check: offered, ok",
      "choose: left out, conflict",
      "readAgain: offered, ok"
    ])
  })
})

/** A reply whose body is JSON. */
function json(body: unknown, status = 200): RecordedResponse {
  return { status, headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
}

// Google's token endpoint answers a refresh as its reference writes it, not recorded: a grant of about an hour, and the refusal
// of a grant revoked or run out. Made up: the client and the grant. A sign-in makes the account with its grant, which a check
// refreshes: nothing chooses what it reads, rests it, reads it now or takes a credential in its place.
describe("the controls of a Google account's row, asked of a core", () => {
  const SECRETS: Record<SourceSecretSlot<"google">, string> = {
    clientId: "made-up-client.apps.googleusercontent.com",
    clientSecret: "made-up-client-secret",
    refreshToken: "made-up-refresh-token"
  }
  const GRANTED = json({ access_token: "made-up-access-token", expires_in: 3_599, scope: CALENDAR_SCOPE, token_type: "Bearer" })
  const REFUSED = json({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, 400)
  /** How a row has, and the core answers, every control but the check, wherever a Google account stands. */
  const LEFT_OUT = [
    "pause: left out, conflict",
    "resume: left out, conflict",
    "readAgain: left out, conflict",
    "choose: left out, conflict"
  ]
  /** The row of a Google account: the check, off while one is under way or due, the removal, and never the form. */
  const row = (checking: boolean): unknown => ({
    buttons: [
      { control: "check", off: checking },
      { control: "remove", off: false }
    ],
    choosing: false
  })

  it("are the check and the removal wherever the account stands, and the core refuses every control the row leaves out", async () => {
    let refresh = GRANTED
    let refreshing = (): void => {}
    const { client, platform } = await ownTestCore({
      standIn: ({ url }) => {
        if (new URL(url).pathname !== "/token") return undefined
        refreshing()
        return refresh
      }
    })
    await client.subscribe(["sources.changed"])
    const { accountId } = await client.call("sources.connect", { source: "google" })
    for (const slot of SOURCE_SECRET_SLOTS.google) await client.call("sources.setSecret", { accountId, slot, value: SECRETS[slot] })
    const { standing, asked } = rowAndCore(client, accountId)

    // Never checked, then after a check that passed.
    expect(await asked("pause", "resume", "readAgain", "choose", "check")).toEqual([...LEFT_OUT, "check: offered, ok"])
    expect((await standing()).check?.answer?.problem).toBeNull()
    expect(accountControls(await standing())).toEqual(row(false))
    expect(await asked("pause", "resume", "readAgain", "choose")).toEqual(LEFT_OUT)
    // After a check that Google refused.
    refresh = REFUSED
    expect(await asked("check", "pause", "resume", "readAgain", "choose")).toEqual(["check: offered, ok", ...LEFT_OUT])
    expect((await standing()).check?.answer?.problem).toBe("auth_failed")
    expect(accountControls(await standing())).toEqual(row(false))
    // While a check is under way: the refresh has been asked for, and Google's answer waits on the clock.
    refresh = { ...GRANTED, afterMs: 1_000 }
    const asking = new Promise<void>((resolve) => {
      refreshing = () => resolve()
    })
    await client.call("sources.check", { accountId })
    await asking
    expect(accountControls(await standing())).toEqual(row(true))
    expect(await asked("pause", "resume", "readAgain", "choose")).toEqual(LEFT_OUT)
    platform.clock.advance(1_000)
    const [refreshed] = await listed(client, ([account]) => !account.checking)
    expect(refreshed.check?.answer?.problem).toBeNull()
    // Nor does the core take a credential in the place of the account's own, for which the row has no button.
    await expect(
      client.call("sources.replaceCredential", { accountId, secrets: { refreshToken: "made-up-refresh-token-of-another-grant" } })
    ).rejects.toMatchObject({ code: "conflict" })
  })
})
