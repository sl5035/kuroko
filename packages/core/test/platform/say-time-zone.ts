import { systemClock } from "../../src/platform/clock"

// Stands in for a core started in the time zone its environment names: it writes the zone its clock reads the calendar in, and ends.
process.stdout.write(`${systemClock().timeZone()}\n`)
