import { RpcError } from "@kuroko/protocol"
import { describe, expect, it } from "vitest"
import { accountControls } from "../src/renderer/lib/sources"
import { listed, withAccount } from "./vaultAndCore"

const TOKEN = "made-up-token-of-a-source-account"

/** The method of the core's that each control of the core's own asks for, as a row asks it. */
const ASKED = {
  check: "sources.check",
  pause: "sources.pause",
  resume: "sources.resume",
  readAgain: "sources.syncNow"
} as const

/** A control that asks the core for something: one of the row's buttons, or the form that chooses what the account reads. */
type Control = keyof typeof ASKED | "choose"

// A whole core that reads a scripted source in the fixture's place, with one account that is taken through every place an
// account can stand in. There each control is asked of the core, whether or not a row has it.
describe("the controls of an account's row, asked of a core", () => {
  it("are answered wherever the row has them, and the core refuses none but what the row leaves out", async () => {
    const { client, accountId, tracker } = await withAccount()
    await client.subscribe(["sources.changed"])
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
        : client.call(ASKED[control], { accountId })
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
