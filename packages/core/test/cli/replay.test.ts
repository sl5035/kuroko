import fs from "node:fs"
import path from "node:path"
import { describe, expect, onTestFinished, test } from "vitest"
import { memorySecrets } from "../../src/platform/secrets"
import { MEETING_REST_MS } from "../../src/server/scheduler"
import { openDatabase } from "../../src/store/index"
import { createTestPlatform, FakeClock, MemoryLogger, ScriptedStt, type TestCore } from "../../src/testing/index"
import { ownTempHome, startProcess } from "../platform/support"
import { eventLoopTurn, ownTestCore, RECORDED_SESSION, recordedSession, STT_KEYS } from "../server/support"
import { answeringCore, type FakeProcess, homeFlag, ownHost, runCommand } from "./support"

const THEM = [
  "   0:01  them: Okay, cutover check-in. Theo, is dual-write still clean in production?",
  "   0:15  them: Good. Who is on call with you for the cutover night?",
  "   0:24  them: Then the read-only window starts at ten in the evening on the twenty-first.",
  "   0:31  them: Do we know how long the final backfill takes?",
  "   0:43  them: Fine. Decision: we cut over on the twenty-first, and Theo sends the cutover checklist to support tomorrow.",
  "   0:55  them: Great. Thanks, all."
]
const YOU = [
  "   0:07  you: Yes. Dual-write has been clean in production since the third, and the backfill dry run matched every invoice.",
  "   0:19  you: Sam Whitlock is. He offered at the billing sync.",
  "   0:24  you (echo): then the read only window starts at ten in the evening on the twenty first",
  "   0:36  you: About twenty minutes on staging, so thirty minutes in production is safe.",
  "   0:50  you: Will do. I'll post the checklist in the billing migration channel."
]
// The lines in the order they were said, which is the order a session stores them in when they arrive at their recorded times.
const AS_SPOKEN = [THEM[0], YOU[0], THEM[1], YOU[1], THEM[2], YOU[2], THEM[3], YOU[3], THEM[4], YOU[4], THEM[5]]
const SPOKEN = [...recordedSession().map((event) => event.text), "cutover", "dual-write", "backfill", "Whitlock", "checklist"]

/** The lines a command printed, without the empty one after the last line break. */
function printed(host: FakeProcess): string[] {
  return host.stdout().split("\n").slice(0, -1)
}

/** Writes a recording of the test's own into a temporary folder, a line for each item, and returns the file. */
function recording(name: string, lines: unknown[]): string {
  const file = path.join(ownTempHome().home, name)
  fs.writeFileSync(file, lines.map((line) => `${typeof line === "string" ? line : JSON.stringify(line)}\n`).join(""))
  return file
}

/**
 * Lets a core's background work go on, one job each time its clock lets it, until nothing is queued. The clock moves by the
 * rest that follows a job taken while a meeting was live: begun then, it ends only as its time passes.
 */
async function settled({ client, platform }: TestCore): Promise<void> {
  for (;;) {
    const { pending, running } = (await client.call("health", {})).jobs
    if (pending + running === 0) return
    platform.clock.advance(MEETING_REST_MS)
    await eventLoopTurn()
  }
}

describe("kuroko replay --fast", () => {
  test("plays the recording at once through a core of its own, prints each line as the core stores it, and then the meeting and how many lines it holds", async () => {
    const { home } = ownTempHome()
    const platform = createTestPlatform()
    const [replaying, listing] = [ownHost(), ownHost()]

    expect(await runCommand(["replay", RECORDED_SESSION, "--fast", "--keep", ...homeFlag(home)], replaying, platform)).toBe(0)
    expect(await runCommand(["meetings", ...homeFlag(home)], listing)).toBe(0)

    // No time passes in a replay at once, so the microphone's lines wait for the echo filter until the session is finished.
    const [, meetingId] = /^meeting (\S+): 11 lines stored$/.exec(printed(replaying).at(-1) ?? "") ?? []
    expect(printed(replaying).slice(0, -1)).toEqual([...THEM, ...YOU])
    expect(meetingId).toMatch(/^[0-9A-Z]{26}$/)
    expect(replaying.stderr()).toBe("")
    expect(listing.stdout()).toMatch(
      new RegExp(`^${meetingId}: \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}, finished, 11 lines, "cutover-check-in"\\n$`)
    )
    expect(platform.clock.monotonic()).toBe(0)
    platform.logger.assertNoContent(SPOKEN)
  })

  test("plays it through the core that is running on the data folder, where its lines can then be searched and shown as they were spoken", async () => {
    const testCore = await ownTestCore()
    const { home, platform } = testCore
    const [replaying, searching, showing] = [ownHost(), ownHost(), ownHost()]

    expect(await runCommand(["replay", RECORDED_SESSION, "--fast", "--keep", ...homeFlag(home)], replaying)).toBe(0)
    await settled(testCore)
    expect(await runCommand(["search", "who is on call for the cutover night", "--limit", "1", ...homeFlag(home)], searching)).toBe(0)
    const [, meetingId = ""] = /^meeting (\S+): /.exec(printed(replaying).at(-1) ?? "") ?? []
    expect(await runCommand(["meetings", "show", meetingId, ...homeFlag(home)], showing)).toBe(0)

    expect(printed(searching)[0]).toMatch(/^1\. cutover-check-in, \d{4}-\d{2}-\d{2} \(meeting, \d{4}-\d{2}-\d{2}\) \[keyword\]$/)
    expect(printed(searching)[1]).toContain("Who is on call with you for the cutover night?")
    expect(printed(showing).slice(1)).toEqual(AS_SPOKEN)
    platform.logger.assertNoContent(SPOKEN)
  })

  test("without --keep has the meeting erased when the replay ends, and says so", async () => {
    const { home, client } = await ownTestCore()
    const host = ownHost()

    expect(await runCommand(["replay", RECORDED_SESSION, "--fast", ...homeFlag(home)], host)).toBe(0)

    expect(printed(host).slice(0, -1)).toEqual([...THEM, ...YOU])
    expect(printed(host).at(-1)).toMatch(
      /^meeting [0-9A-Z]{26}: 11 lines heard, and erased with the meeting: replay with --keep to keep them$/
    )
    expect(await client.call("meetings.list", {})).toEqual({ meetings: [] })
    expect(await client.call("sources.list", {})).toEqual({ accounts: [] })
  })

  test("needs no key for speech-to-text, and uses none it finds", async () => {
    const stt = new ScriptedStt()
    const { home } = await ownTestCore({ stt, secrets: memorySecrets(STT_KEYS) })
    const host = ownHost()

    expect(await runCommand(["replay", RECORDED_SESSION, "--fast", ...homeFlag(home)], host)).toBe(0)

    expect(stt.streams).toEqual([])
  })
})

describe("kuroko replay", () => {
  /**
   * Runs a replay to its end, moving the clock on a tenth of a second at a time; `watch` sees each moment before the clock
   * leaves it. The command times itself by the clock given, which is a core's own when the replay is to run through that core.
   */
  async function paced(argv: string[], host: FakeProcess, watch: (elapsedMs: number) => void = () => {}, clock = new FakeClock()) {
    const platform = createTestPlatform({ clock })
    const began = clock.monotonic()
    const state = { over: false }
    const exit = runCommand(argv, host, platform).finally(() => (state.over = true))
    while (!state.over) {
      for (let turn = 0; turn < 20; turn++) await eventLoopTurn()
      watch(clock.monotonic() - began)
      clock.advance(100)
    }
    return { status: await exit, elapsedMs: clock.monotonic() - began, platform }
  }

  test("sends each event when the clock has reached its recorded time, so that the lines are stored as they were spoken", async () => {
    // The other side speaks, the microphone answers half a second later, and the other side speaks again a second and a half on.
    const file = recording("paced.jsonl", [
      { atMs: 1_000, kind: "final", channel: "system", text: "Who is on call?", startMs: 100, endMs: 600 },
      { atMs: 1_500, kind: "final", channel: "microphone", text: "The okapi team is.", startMs: 700, endMs: 1_100 },
      { atMs: 3_000, kind: "final", channel: "system", text: "Good.", startMs: 2_400, endMs: 2_700 }
    ])
    const { home } = ownTempHome()
    const host = ownHost()
    const seen = new Map<number, number>()

    const { status, elapsedMs, platform } = await paced(["replay", file, "--keep", ...homeFlag(home)], host, (at) =>
      seen.set(at, printed(host).length)
    )

    expect(status).toBe(0)
    expect(printed(host)).toEqual([
      "   0:00  them: Who is on call?",
      "   0:00  you: The okapi team is.",
      "   0:02  them: Good.",
      expect.stringMatching(/^meeting [0-9A-Z]{26}: 3 lines stored$/)
    ])
    // The microphone's line waited a second for the echo filter, and was stored before the line the other side said after it.
    expect([seen.get(900), seen.get(1_400), seen.get(2_400), seen.get(2_900)]).toEqual([0, 1, 1, 2])
    expect(elapsedMs).toBeGreaterThanOrEqual(3_000)
    expect(elapsedMs).toBeLessThan(4_000)
    platform.logger.assertNoContent(["okapi", "on call"])
  })

  test("titles the meeting after the recording's file, and sends each event as it was recorded, without the moment it was sent at", async () => {
    const events = [
      { atMs: 0, kind: "partial", channel: "system", text: "Who is", startMs: 100, endMs: 600 },
      { atMs: 0, kind: "final", channel: "system", text: "Who is on call?", startMs: 100, endMs: 1_400 },
      { atMs: 0, kind: "turnEnd", channel: "system", text: "", startMs: 1_400, endMs: 1_400 }
    ]
    const file = recording("heron census.jsonl", [events[0], "", events[1], "   ", events[2]])
    const standIn = await answeringCore({
      "events.subscribe": { topics: ["session.transcript"] },
      "session.start": { meetingId: "meeting-stand-in" },
      "session.transcriptEvent": {},
      "session.finish": { meetingId: "meeting-stand-in", lines: 1 }
    })
    const host = ownHost()

    expect(await runCommand(["replay", file, "--fast", ...homeFlag(standIn.home)], host)).toBe(0)

    expect(standIn.calls()).toEqual([
      { method: "events.subscribe", params: { topics: ["session.transcript"] } },
      { method: "session.start", params: { title: "heron census", keep: false, source: "transcript" } },
      ...events.map(({ atMs: _atMs, ...said }) => ({ method: "session.transcriptEvent", params: said })),
      { method: "session.finish", params: {} }
    ])
    expect(host.stdout()).toBe("meeting meeting-stand-in: 1 line heard, and erased with the meeting: replay with --keep to keep them\n")
  })

  test("with --keep asks for a meeting that is kept, and reads a recording named by a path from the working directory", async () => {
    const file = recording("made-up.jsonl", [
      { atMs: 0, kind: "final", channel: "system", text: "Who is on call?", startMs: 100, endMs: 1_400 }
    ])
    const standIn = await answeringCore({
      "events.subscribe": { topics: ["session.transcript"] },
      "session.start": { meetingId: "meeting-stand-in" },
      "session.transcriptEvent": {},
      "session.finish": { meetingId: "meeting-stand-in", lines: 2 }
    })
    const host = ownHost()

    expect(await runCommand(["replay", path.relative(process.cwd(), file), "--keep", "--fast", ...homeFlag(standIn.home)], host)).toBe(0)

    expect(standIn.calls()[1]).toEqual({ method: "session.start", params: { title: "made-up", keep: true, source: "transcript" } })
    expect(host.stdout()).toBe("meeting meeting-stand-in: 2 lines stored\n")
  })

  test.each([
    ["a path nothing is at", (): string => path.join(ownTempHome().home, "no-recording.jsonl")],
    ["a folder", (): string => ownTempHome().paths.logsDir]
  ])("prints one line to stderr and exits with 1 for %s, having asked the core for nothing", async (_label, where) => {
    const standIn = await answeringCore({})
    const host = ownHost()

    expect(await runCommand(["replay", where(), ...homeFlag(standIn.home)], host)).toBe(1)

    expect(host.stderr()).toBe("kuroko: KurokoError: replay was given a path that is no file\n")
    expect(host.stdout()).toBe("")
    expect(standIn.calls()).toEqual([])
  })

  test.each([
    ["text that is not JSON", "the wombat said this"],
    [
      "an event without the moment it was sent at",
      { kind: "final", channel: "system", text: "The wombat said this.", startMs: 0, endMs: 900 }
    ],
    [
      "an event that ends before it begins",
      { atMs: 0, kind: "final", channel: "system", text: "The wombat said this.", startMs: 900, endMs: 0 }
    ],
    ["an event of a kind there is none of", { atMs: 0, kind: "word", channel: "system", text: "wombat", startMs: 0, endMs: 900 }],
    [
      "an event with a member no event has",
      { atMs: 0, kind: "final", channel: "system", text: "wombat", startMs: 0, endMs: 900, speaker: "wombat" }
    ]
  ])("names the line that holds %s by its number alone, exits with 1 and starts no session", async (_label, bad) => {
    const good = { atMs: 0, kind: "final", channel: "system", text: "Who is on call?", startMs: 0, endMs: 900 }
    const { home, client, platform } = await ownTestCore()
    const host = ownHost()

    expect(await runCommand(["replay", recording("spoilt.jsonl", [good, "", bad, good]), "--fast", ...homeFlag(home)], host)).toBe(1)

    expect(host.stderr()).toBe("kuroko: KurokoError: line 3 of the recording is not an event of a recorded session\n")
    expect(host.stdout()).toBe("")
    expect(await client.call("meetings.list", {})).toEqual({ meetings: [] })
    platform.logger.assertNoContent(["wombat"])
  })

  test("prints the core's refusal and exits with 1 while another session runs there, and leaves that session as it is", async () => {
    const { home, client } = await ownTestCore()
    const { meetingId } = await client.call("session.start", { source: "transcript" })
    const host = ownHost()

    expect(await runCommand(["replay", RECORDED_SESSION, "--fast", ...homeFlag(home)], host)).toBe(1)

    expect(host.stderr()).toBe("kuroko: RpcError: the session is live, so it cannot take start\n")
    expect(host.stdout()).toBe("")
    expect(await client.call("session.get", {})).toEqual({ state: "live", meetingId })
  })

  test("that the core refuses on the way exits with 1 and leaves the meeting interrupted, with the lines it had stored", async () => {
    const file = recording("cut-short.jsonl", [
      { atMs: 500, kind: "final", channel: "system", text: "Who is on call?", startMs: 100, endMs: 400 },
      { atMs: 1_500, kind: "final", channel: "system", text: "Nobody has counted the herons.", startMs: 900, endMs: 1_400 }
    ])
    const { home, client, platform } = await ownTestCore()
    const host = ownHost()
    // A second in, someone else pauses the session: the replay's next event is refused, and the replay gives up.
    const pauseAtOne = (elapsedMs: number): void => {
      if (elapsedMs === 1_000) void client.call("session.pause", {})
    }

    const { status } = await paced(["replay", file, "--keep", ...homeFlag(home)], host, pauseAtOne, platform.clock)
    while ((await client.call("session.get", {})).state !== "idle") await eventLoopTurn()

    expect(status).toBe(1)
    expect(host.stderr()).toBe("kuroko: RpcError: the session is paused, so it cannot take transcriptEvent\n")
    expect(printed(host)).toEqual(["   0:00  them: Who is on call?"])
    expect(await client.call("meetings.list", {})).toMatchObject({ meetings: [{ title: "cut-short", status: "interrupted", lines: 1 }] })
  })

  // A command that only lost its core asks its question again of the core that follows. A replay that did would store its lines twice.
  describe("whose core stops once the session has started", () => {
    const THREE = [
      { atMs: 500, kind: "final", channel: "system", text: "Who is on call?", startMs: 100, endMs: 400 },
      { atMs: 1_500, kind: "final", channel: "system", text: "Nobody has counted the herons.", startMs: 900, endMs: 1_400 },
      { atMs: 2_500, kind: "final", channel: "system", text: "The okapi census moved to Friday.", startMs: 1_900, endMs: 2_400 }
    ]

    /** Plays the three lines into a core that is stopped a second in, as `kuroko serve` is when it is interrupted, and lists what is left. */
    async function cutOff(flags: string[]) {
      const temp = ownTempHome()
      const serving = await ownTestCore({}, { ...temp, remove: () => {} })
      const [replaying, listing] = [ownHost(), ownHost()]
      const stopAtOne = (elapsedMs: number): void => {
        if (elapsedMs === 1_000) void serving.core.stop()
      }

      const argv = ["replay", recording("cut-off.jsonl", THREE), ...flags, ...homeFlag(temp.home)]
      const { status } = await paced(argv, replaying, stopAtOne, serving.platform.clock)
      // The folder is free for the next command's own core only once the one that served it has let go of it.
      await serving.core.stopped
      await runCommand(["meetings", ...homeFlag(temp.home)], listing)
      const db = openDatabase({ file: temp.paths.dbFile, vecExtensionPath: null, logger: new MemoryLogger() })
      onTestFinished(() => db.close())
      return { status, replaying, listed: printed(listing), logged: db.all("SELECT op FROM source_event WHERE source = 'meeting'") }
    }

    test("is not played again in a core of its own: it says how far it came and what to do, exits with 1, and no line is stored twice", async () => {
      const { status, replaying, listed, logged } = await cutOff(["--keep"])

      expect(status).toBe(1)
      const [, meetingId] = /^kuroko: KurokoError: .* meeting (\S+) holds /.exec(replaying.stderr()) ?? []
      expect(replaying.stderr()).toBe(
        `kuroko: KurokoError: the connection to the core was lost after 1 of 3 events, and meeting ${meetingId} holds the lines ` +
          `stored until then: erase it with \`kuroko meetings delete ${meetingId}\` before you replay the recording again\n`
      )
      expect(printed(replaying)).toEqual(["   0:00  them: Who is on call?"])
      expect(listed).toEqual([expect.stringMatching(new RegExp(`^${meetingId}: .*, interrupted, 1 line, "cut-off"$`))])
      expect(logged).toEqual([{ op: "upsert" }])
    })

    test("without --keep says that the meeting is erased, and leaves none behind", async () => {
      const { status, replaying, listed, logged } = await cutOff([])

      expect(status).toBe(1)
      expect(replaying.stderr()).toBe(
        "kuroko: KurokoError: the connection to the core was lost after 1 of 3 events, and the meeting, which was not to be kept, " +
          "is erased: replay the recording again\n"
      )
      expect(printed(replaying)).toEqual(["   0:00  them: Who is on call?"])
      expect(listed).toEqual(["no meetings are kept"])
      expect(logged).toEqual([])
    })
  })

  // Without a core serving the folder the replay runs in a core of its own, in the command's process: what ends that process ends the core.
  describe("that is interrupted", () => {
    const TWO = [
      { atMs: 500, kind: "final", channel: "system", text: "Who is on call?", startMs: 100, endMs: 400 },
      { atMs: 600_000, kind: "final", channel: "system", text: "Nobody has counted the herons.", startMs: 900, endMs: 1_400 }
    ]

    /** What a data folder holds of meetings once no core runs on it: the rows of the two tables, and whether a socket is left. */
    function leftIn(paths: { dbFile: string; socket: string }) {
      const db = openDatabase({ file: paths.dbFile, vecExtensionPath: null, logger: new MemoryLogger() })
      onTestFinished(() => db.close())
      return {
        meetings: db.all("SELECT title, status, keep FROM meeting"),
        lines: db.all("SELECT seq FROM meeting_segment"),
        socket: fs.existsSync(paths.socket)
      }
    }

    test.each([
      ["SIGINT", 130],
      ["SIGTERM", 143]
    ] as const)(
      "by %s in a core of its own stops that core before it ends with %i: nothing is left of a meeting that was not to be kept",
      async (signal, exit) => {
        const { home, paths } = ownTempHome()
        const host = ownHost()
        const interruptAtOne = (elapsedMs: number): void => {
          if (elapsedMs === 1_000) host.signal(signal)
        }

        const { status, elapsedMs, platform } = await paced(
          ["replay", recording("interrupted.jsonl", TWO), ...homeFlag(home)],
          host,
          interruptAtOne
        )

        // It did not wait out the ten minutes to the recording's next event.
        expect(status).toBe(exit)
        expect(elapsedMs).toBeLessThan(2_000)
        expect(printed(host)).toEqual(["   0:00  them: Who is on call?"])
        expect(host.stderr()).toBe("")
        expect(leftIn(paths)).toEqual({ meetings: [], lines: [], socket: false })
        expect(platform.logger.records.filter((record) => record.scope === "core").map((record) => record.event)).toEqual([
          "ready",
          "stopped"
        ])
        platform.logger.assertNoContent(["on call", "herons"])
      }
    )

    // Starting a process takes a moment, and on a busy machine longer than a test usually gets.
    test(
      "as a process of its own, by the signal itself, has erased the meeting and closed its core's socket when the process ends",
      { timeout: 60_000 },
      async () => {
        const { home, paths } = ownTempHome()
        const child = startProcess("src/bin/kuroko.ts", ["replay", recording("interrupted.jsonl", TWO), ...homeFlag(home)])
        let printedSoFar = ""
        // The first line is printed once the core has stored it, and the next is ten minutes off: the signal finds the replay waiting.
        await new Promise<void>((resolve) => {
          child.stdout.setEncoding("utf8").on("data", (text: string) => {
            printedSoFar += text
            if (printedSoFar.includes("\n")) resolve()
          })
        })
        child.kill("SIGINT")
        const ending = await new Promise((resolve) => child.once("close", (status, signal) => resolve({ status, signal })))

        expect(ending).toEqual({ status: 130, signal: null })
        expect(printedSoFar).toBe("   0:00  them: Who is on call?\n")
        expect(leftIn(paths)).toEqual({ meetings: [], lines: [], socket: false })
      }
    )

    test("with --keep leaves the meeting interrupted in the folder, with the lines stored until then", async () => {
      const { home, paths } = ownTempHome()
      const host = ownHost()
      const interruptAtOne = (elapsedMs: number): void => {
        if (elapsedMs === 1_000) host.signal("SIGINT")
      }

      const { status } = await paced(["replay", recording("interrupted.jsonl", TWO), "--keep", ...homeFlag(home)], host, interruptAtOne)

      expect(status).toBe(130)
      expect(leftIn(paths)).toEqual({
        meetings: [{ title: "interrupted", status: "interrupted", keep: 1 }],
        lines: [{ seq: 1 }],
        socket: false
      })
    })

    test("while it plays into the core that is running on the folder ends at once, and that core erases the meeting and runs on", async () => {
      const { home, client, platform } = await ownTestCore()
      const host = ownHost()
      const interruptAtOne = (elapsedMs: number): void => {
        if (elapsedMs === 1_000) host.signal("SIGINT")
      }

      const { status, elapsedMs } = await paced(
        ["replay", recording("interrupted.jsonl", TWO), ...homeFlag(home)],
        host,
        interruptAtOne,
        platform.clock
      )
      while ((await client.call("session.get", {})).state !== "idle") await eventLoopTurn()

      expect(status).toBe(130)
      expect(elapsedMs).toBeLessThan(2_000)
      expect(host.stderr()).toBe("")
      expect(await client.call("meetings.list", {})).toEqual({ meetings: [] })
      expect(await client.call("health", {})).toMatchObject({ status: "ok", session: "idle" })
    })
  })
})
