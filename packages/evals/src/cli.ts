import fs from "node:fs"
import path from "node:path"
import { systemClock, type Clock } from "@kuroko/core/clock"
import { RECORDER_COMMANDS, RECORDER_USAGE, runRecorder } from "@kuroko/core/testing"
import { ANALYSIS_USAGE, ANALYZE, parseAnalyzeArgs, runAnalyze } from "./analysis/command"
import { parseAnswersArgs, runAnswers } from "./answers/command"
import { BENCH_RESULT_FILE, parseBenchArgs, runSearchBench } from "./bench/command"
import { ownTimingCore, parseEmbeddingTimesArgs, runEmbeddingTimes, TIME_EMBEDDINGS, type TimingCore } from "./embeddings/command"
import { recordExtraction } from "./extraction/command"
import { GENERATED_DIR, isGeneratedSet, runGenerate } from "./generate/command"
import { parseTeamArgs, runTeamGenerate } from "./generate/team/command"
import type { generateTeamWorkspace } from "./generate/team/workspace"
import { recordLineChecks, RECORDINGS_DIR, type LineCheckSeams } from "./lines/command"
import { recordMeeting } from "./meeting/command"
import { parsePrepareArgs, runPrepare } from "./prepare/command"
import { parseReadingArgs, READING, runReading } from "./reading/command"
import { LABELS_FILE, MEETING_FILE } from "./meeting/labels"
import { NOTES_RECORDING, parseRecordNotesArgs, RECORD_NOTES, recordNotes } from "./notes/command"
import { RETRIEVAL_RESULT_DIR, runRetrieval } from "./retrieval/command"
import { runScoring, SCORING_USAGE, type ScoringSeams } from "./scoring/command"
import type { KeyInput } from "./scoring/handGrade"
import { recordVerdicts } from "./verdicts/command"
import { workspaceFiles } from "./workspaces/emit"
import { SMALL_WORLD } from "./workspaces/small"

/** What a command needs from the process it runs in; Node's `process` is one. */
export interface EvalHost {
  stdout: { write(text: string): unknown }
  stderr: { write(text: string): unknown }
  /**
   * The environment the recorder reads a throwaway account's secret from, and `time-embeddings`, `record-checks`, `record-meeting`,
   * `record-extraction`, `record-verdicts`, `record-notes`, `answers`, `prepare` and `grade` a model's key; no other command reads it.
   */
  env: Record<string, string | undefined>
  /** The terminal's input, for `hand-grade`, which reads keys as they are pressed. */
  stdin?: KeyInput
}

/**
 * What a test hands a command in place of the real clock, of where a result, a recording or a generated workspace is kept, of the
 * real seams and adapters of the core that a recording or an answer is made on, of the meeting it replays, and of the grader.
 */
export interface RunSeams extends ScoringSeams {
  /** The clock a benchmark times its work on, and the one the core of a recording of the extraction model keeps. */
  clock?: Clock
  /** The file the search benchmark's result is written to. */
  resultFile?: string
  /** The folder the retrieval suite's result is written into, the score of a recording of a model, and the meeting's result. */
  resultDir?: string
  /** What runs `record` and `probe`, in place of the recorder, which asks a source. */
  recorder?: typeof runRecorder
  /** What starts the core `time-embeddings` asks, in place of one of its own, which asks a model provider. */
  timingCore?: () => Promise<TimingCore>
  /** The folder a recording of the checker, of the labelled meeting, of the extraction model or of the verdict is written into. */
  recordingDir?: string
  /** What a recording or an answer starts its core with, and the grader builds its client with, in place of the real seams and adapters. */
  core?: LineCheckSeams["core"]
  /** The meeting a recording of the labelled meeting replays, and its labels. */
  meetingFile?: string
  labelsFile?: string
  /** The folder the generated workspaces are written into, each set in a folder of its own. */
  generatedDir?: string
  /** What makes a team workspace of a seed, so that a test never makes one of the test set's. */
  teamWorkspace?: typeof generateTeamWorkspace
}

/** Where the small workspace is kept: fixtures/workspaces/small at the repository's root. */
export const SMALL_WORKSPACE_DIR = path.resolve(import.meta.dirname, "../../../fixtures/workspaces/small")

const USAGE = `usage: pnpm eval <command>

  fixtures           write the small workspace's files to fixtures/workspaces/small
  fixtures --check   change nothing, and fail if those files are not exactly what the code produces
  generate <set>     write the made-up workspaces of a set, each from its seed, to packages/evals/generated/<set>/project-<seed>:
                     practice has the seeds 1 to 4, and test the seeds 101 to 108; no model is called
  generate team <set> [--chatter <n>] [--seeds <first>-<last>]
                     write the made-up workspaces of six projects in a team, each from its seed, to
                     packages/evals/generated/team-<set>/chatter-<n>/team-<seed>, refusing one its truth audit fails:
                     practice has the seeds 1001 to 1008, and test the seeds 2001 to 2020, or for test alone those from
                     <first> to <last> that --seeds names, drawn as test draws; <n> lines of chatter, 0, 2000 or 10000,
                     and 2000 unless told otherwise; for practice, print the labels' shares and each workspace's size; no
                     model is called
  retrieval          load the small workspace into a test core, ask every question of its questions.json through search,
                     and write how well keyword search, search by meaning and both found the evidence to
                     packages/evals/results/retrieval-small.json; no model is called
  record-checks      put every labelled line of the small workspace to the model that checks an answer's lines, with
                     the key in OPENAI_API_KEY or ANTHROPIC_API_KEY, and write its replies to
                     packages/evals/recordings/line-check-<provider>.jsonl and their score to
                     packages/evals/results/line-check-<provider>.json
  record-extraction  put every labelled unit of what people write and say to the model that reads them for facts, with
                     the key in OPENAI_API_KEY or ANTHROPIC_API_KEY, print whether that model stays or the role moves up
                     a tier, and write its replies to packages/evals/recordings/extraction-<provider>.jsonl and their
                     score to packages/evals/results/extraction-<provider>.json
  record-verdicts    put every pair of decisions written by hand to the model that judges whether the later replaces
                     the earlier, with the key in OPENAI_API_KEY or ANTHROPIC_API_KEY, print whether the verdict stays
                     on that model or moves to the deep one, and write its replies to
                     packages/evals/recordings/verdict-<provider>.jsonl and their score to
                     packages/evals/results/verdict-<provider>.json
  record-notes --limit-usd <n>
                     load the small workspace into a core of its own that reads every chunk it reads for search with
                     OpenAI's model and the key in OPENAI_API_KEY, and write every call with its raw reply to
                     fixtures/recordings/notes/small.jsonl, which a test double replays; nothing is kept when a call
                     failed or the calls cost more than <n> dollars
  record-meeting     replay the labelled meeting fixtures/sessions/migration-standup.jsonl through a core of its own with
                     suggestions on and the key in OPENAI_API_KEY or ANTHROPIC_API_KEY, opening each chip as it appears,
                     and write the model's replies to packages/evals/recordings/meeting-chips-<provider>.jsonl and which
                     turns got a chip, beside never and every candidate, to packages/evals/results/meeting-chips-<provider>.json
  bench-search [--chunks <n>]
                     time keyword, vector and hybrid search over a temporary database of <n> made-up chunks, 300000
                     unless told otherwise, and write the result to packages/evals/results/bench-search.json
  time-embeddings <model> [--cold <n>] [--warm <n>]
                     time how long OpenAI's <model> takes to embed ten made-up questions in turn at 512 dimensions, on a
                     core of its own and the key in OPENAI_API_KEY: --cold calls 25 s apart, from 0 to 100 and 20 unless
                     told otherwise, then --warm calls back to back, from 1 to 500 and 50 unless told otherwise; print
                     the median, the 95th percentile and the slowest of each, and keep no reply
  answers --workspace <dir> [--workspace <dir> …] --versions <a,b,…> --out <file> [--limit-usd <n>] [--concurrency <n>] [--homes <dir>]
          [--picks <file>] [--primary]
                     load each workspace folder into a core of its own, or with --homes start a core on each home of it
                     that prepare made, with the key in OPENAI_API_KEY, put every question of its questions.json to each
                     named version of the answerer (rag, rag-recheck, rag-history, timeline, timeline-nocheck,
                     timeline-nodates, timeline-small, rag-lines, rag-wide, same-layout, read-all, timeline-built,
                     timeline-full, full-no-spoken, full-no-marks, full-no-linking, and the small model's rag-small,
                     rag-history-small, rag-lines-small, rag-wide-small, same-layout-small, read-all-small,
                     timeline-built-small and timeline-full-small, and rag-new, rag-history-new and timeline-tracker, shown
                     what rag, rag-history and timeline are under the later versions' prompt, and wide-full, shown what
                     rag-wide is with the records and marks of timeline-full's pack; those shown the product's
                     pack only with --homes; rag-deep, shown as many of the 50 top hits as fit 12000 characters, and
                     decision-index, shown as many of the chunks <file> names for the question as fit them, a JSON line
                     for each question with its workspace, its questionId and its chunkIds in a home, best first, only
                     with --homes and --picks; and agent and product, answered by the core of the home that links by meaning
                     with its own models, only with --homes: agent by its deeper search offered search and read alone, and
                     product by its own answer to the question typed),
                     <n> questions at a time, 4 unless told otherwise, and append a line for each answer to <file>; what
                     the file holds an answer of is not asked again, and the run stops once the answers it wrote cost more
                     than <n> dollars, 5 unless told otherwise; with --primary, only the questions whose labels mark
                     them primary are put
  answers --workspace <dir> --versions <a,b,…> --question "<text or id>"
                     put that one question to the versions and print their answers under each other; nothing is kept
  prepare --workspace <dir> [--workspace <dir> …] --homes <dir> [--linking on|off|both] [--concurrency <n>] --limit-usd <n> [--again]
                     load each workspace into a core of its own on <dir>/<workspace>/on and, or, off, where a decision whose
                     question names no topic is looked up by meaning or not, on unless told otherwise, with the key in
                     OPENAI_API_KEY; the core reads every chunk it reads for search; wait until every chunk has its vector,
                     every chunk read its reading and every note its vector, and keep every model call in
                     <dir>/<workspace>/<on|off>.cassette.jsonl and what came of it in <dir>/<workspace>/<on|off>.prepared.json;
                     <n> homes at a time, 4 unless told otherwise; a home prepared already is left as it is unless --again
                     says to prepare it again from scratch, a half-prepared one is prepared again from scratch, and a home's
                     core is stopped once this run's calls have cost more than the limit
  reading --workspace <dir> [--workspace <dir> …] --homes <dir> --out <path>
                     measure how the core read each team workspace into its on and off homes that prepare made, against the
                     truth its generator holds for the workspace's seed: the statements of a decision's value a claim was read
                     from, by place and wording, the look-alike lines read as a decision and with what speech act, and how the
                     claims of each decision were filed on topics; write <path>.json and its tables to <path>.md, print the
                     tables, and refuse a workspace the generator does not write or a home not prepared from it; no model is called
${SCORING_USAGE}
${ANALYSIS_USAGE}
${RECORDER_USAGE}`
const BENCH_SEARCH = "bench-search"
const RETRIEVAL = "retrieval"
const RECORD_CHECKS = "record-checks"
const RECORD_EXTRACTION = "record-extraction"
const RECORD_VERDICTS = "record-verdicts"
const RECORD_MEETING = "record-meeting"
const GENERATE = "generate"
const ANSWERS = "answers"
const PREPARE = "prepare"
const TEAM = "team"
const EXIT_OK = 0
const EXIT_DIFFERENT = 1
const EXIT_USAGE = 2

/**
 * Resolves to a `pnpm eval` command's exit status: 0 when it worked, 1 when the files in `dir` are not what the code produces, a recording
 * was not kept, a recording or a probe failed, a timing's core refused it, or a run of answers or of the grader did not finish, 2 when the
 * command was not understood or a timing has no key.
 */
export async function run(argv: string[], host: EvalHost, dir: string = SMALL_WORKSPACE_DIR, seams: RunSeams = {}): Promise<number> {
  if (RECORDER_COMMANDS.some((command) => command === argv[0])) {
    // The recorder reads its own command line, and says in a line of its own what it does not understand of it.
    const recorderHost = { env: host.env, stdout: host.stdout, stderr: host.stderr }
    return (seams.recorder ?? runRecorder)(argv, recorderHost, { clock: seams.clock ?? systemClock() })
  }
  const benchOptions = argv[0] === BENCH_SEARCH ? parseBenchArgs(argv.slice(1)) : undefined
  if (benchOptions !== undefined) {
    return runSearchBench(benchOptions, host, { clock: seams.clock ?? systemClock(), resultFile: seams.resultFile ?? BENCH_RESULT_FILE })
  }
  const timingOptions = argv[0] === TIME_EMBEDDINGS ? parseEmbeddingTimesArgs(argv.slice(1)) : undefined
  if (timingOptions !== undefined) {
    const startCore = seams.timingCore ?? (() => ownTimingCore())
    return runEmbeddingTimes(timingOptions, host, { clock: seams.clock ?? systemClock(), startCore })
  }
  const answersOptions = argv[0] === ANSWERS ? parseAnswersArgs(argv.slice(1)) : undefined
  if (answersOptions !== undefined) return runAnswers(answersOptions, host, { clock: seams.clock ?? systemClock(), core: seams.core })
  const prepareOptions = argv[0] === PREPARE ? parsePrepareArgs(argv.slice(1)) : undefined
  if (prepareOptions !== undefined) return runPrepare(prepareOptions, host, { clock: seams.clock ?? systemClock(), core: seams.core })
  const notesOptions = argv[0] === RECORD_NOTES ? parseRecordNotesArgs(argv.slice(1)) : undefined
  if (notesOptions !== undefined) {
    const clock = seams.clock ?? systemClock()
    return recordNotes(notesOptions, host, { workspaceDir: dir, recordingFile: NOTES_RECORDING, clock, core: seams.core })
  }
  const readingOptions = argv[0] === READING ? parseReadingArgs(argv.slice(1)) : undefined
  if (readingOptions !== undefined) return runReading(readingOptions, host)
  if (argv.length === 2 && argv[0] === GENERATE && isGeneratedSet(argv[1])) {
    return runGenerate(argv[1], host, seams.generatedDir ?? GENERATED_DIR)
  }
  const scoring = await runScoring(argv, host, seams.clock ?? systemClock(), seams)
  if (scoring !== undefined) return scoring
  const analyzeOptions = argv[0] === ANALYZE ? parseAnalyzeArgs(argv.slice(1)) : undefined
  if (analyzeOptions !== undefined) return runAnalyze(host, analyzeOptions, seams.resultDir ?? RETRIEVAL_RESULT_DIR)
  if (argv.length === 1 && argv[0] === RETRIEVAL) {
    return runRetrieval(host, { workspaceDir: dir, resultDir: seams.resultDir ?? RETRIEVAL_RESULT_DIR })
  }
  if (argv.length === 1 && argv[0] === RECORD_CHECKS) {
    return recordLineChecks(host, {
      workspaceDir: dir,
      recordingDir: seams.recordingDir ?? RECORDINGS_DIR,
      resultDir: seams.resultDir ?? RETRIEVAL_RESULT_DIR,
      core: seams.core
    })
  }
  if (argv.length === 1 && argv[0] === RECORD_EXTRACTION) {
    return recordExtraction(host, {
      recordingDir: seams.recordingDir ?? RECORDINGS_DIR,
      resultDir: seams.resultDir ?? RETRIEVAL_RESULT_DIR,
      clock: seams.clock ?? systemClock(),
      core: seams.core
    })
  }
  if (argv.length === 1 && argv[0] === RECORD_VERDICTS) {
    return recordVerdicts(host, {
      recordingDir: seams.recordingDir ?? RECORDINGS_DIR,
      resultDir: seams.resultDir ?? RETRIEVAL_RESULT_DIR,
      core: seams.core
    })
  }
  if (argv.length === 1 && argv[0] === RECORD_MEETING) {
    return recordMeeting(host, {
      workspaceDir: dir,
      meetingFile: seams.meetingFile ?? MEETING_FILE,
      labelsFile: seams.labelsFile ?? LABELS_FILE,
      recordingDir: seams.recordingDir ?? RECORDINGS_DIR,
      resultDir: seams.resultDir ?? RETRIEVAL_RESULT_DIR,
      core: seams.core
    })
  }
  const teamOptions = argv[0] === GENERATE && argv[1] === TEAM ? parseTeamArgs(argv.slice(2)) : undefined
  if (teamOptions !== undefined) {
    return runTeamGenerate(teamOptions, host, { dir: seams.generatedDir ?? GENERATED_DIR, generate: seams.teamWorkspace })
  }
  const check = argv.length === 2 && argv[1] === "--check"
  if (argv[0] !== "fixtures" || (argv.length > 1 && !check)) {
    host.stderr.write(`${USAGE}\n`)
    return EXIT_USAGE
  }
  const files = workspaceFiles(SMALL_WORLD)
  if (!check) {
    writeFiles(dir, files)
    host.stdout.write(`wrote ${Object.keys(files).length} files to ${dir}\n`)
    return EXIT_OK
  }
  const problems = differences(dir, files)
  if (problems.length === 0) {
    host.stdout.write(`${dir} holds exactly what the code produces\n`)
    return EXIT_OK
  }
  host.stderr.write(`${dir} does not hold what the code produces:\n${problems.map((problem) => `  ${problem}\n`).join("")}`)
  host.stderr.write("run `pnpm eval fixtures` to write the files again\n")
  return EXIT_DIFFERENT
}

function writeFiles(dir: string, files: Record<string, string>): void {
  fs.mkdirSync(dir, { recursive: true })
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text)
}

/** What keeps a folder from holding exactly `files`: each file that is missing, differs or is not one of them, by name. */
function differences(dir: string, files: Record<string, string>): string[] {
  const present = fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []
  const problems: string[] = []
  for (const [name, text] of Object.entries(files)) {
    if (!present.includes(name)) problems.push(`${name} is missing`)
    else if (!fs.readFileSync(path.join(dir, name)).equals(Buffer.from(text))) problems.push(`${name} differs`)
  }
  // A hidden file, such as the one Finder leaves in a folder it has shown, is no part of a workspace.
  for (const name of present) {
    if (!name.startsWith(".") && !Object.hasOwn(files, name)) problems.push(`${name} is not a file the code produces`)
  }
  return problems
}

// Set rather than forced, so what was written to stdout has left before the process ends.
if (import.meta.main) process.exitCode = await run(process.argv.slice(2), process)
