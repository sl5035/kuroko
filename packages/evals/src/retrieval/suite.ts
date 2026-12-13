import fs from "node:fs"
import path from "node:path"
import { searchDepths, SETTLING_CANDIDATES } from "@kuroko/core/bench"
import { FakeClock, recordedNotes, startTestCore, type TestCore } from "@kuroko/core/testing"
import { RANK_LEGS, type Client, type MethodParams, type MethodResult } from "@kuroko/protocol"
import { z } from "zod"
import { NOTES_RECORDING } from "../notes/command"

type Legs = NonNullable<MethodParams<"search.query">["legs"]>
type LegStatuses = MethodResult<"search.query">["legs"]

/** The three hybrid searches the suite compares, each with the legs that answer in it: by key and word, by meaning, and by all of them. */
export const LEG_SETS = {
  keyword: ["exact", "keyword"],
  vector: ["vector"],
  both: ["exact", "keyword", "vector"]
} as const satisfies Record<string, Legs>

/** A search the suite scores: one of the hybrid searches, or the ranking an answer's evidence is filled from, which reads notes too. */
export type LegSet = keyof typeof LEG_SETS | "ranked"

export const LEG_SET_NAMES: readonly LegSet[] = ["keyword", "vector", "both", "ranked"]

/** How well one kind of search found the evidence, over every question that has an answer. */
export interface RetrievalScores {
  /** The share of a question's evidence objects that the first five hits hold, averaged over the questions. */
  recallAt5: number
  recallAt10: number
  /** One over the rank of the first hit that holds any of a question's evidence, none counting as zero, averaged over the questions. */
  mrr: number
}

export interface QuestionScores {
  recallAt5: number
  recallAt10: number
  reciprocalRank: number
}

export interface RetrievalResult {
  suite: "retrieval"
  workspace: string
  /** What stood in for the embedding model, and for the model that reads chunks for search: the suite calls neither. */
  embedding: string
  readings: string
  chunks: number
  /** What a workspace of so few chunks cannot show of a search, a sentence each; none once it is larger than a search is deep. */
  cannotShow: string[]
  questions: { answerable: number; unanswerable: number }
  /** The legs that answer in each search. */
  legs: Record<LegSet, string>
  scores: Record<LegSet, RetrievalScores>
  perQuestion: { id: string; kind: string; scores: Record<LegSet, QuestionScores> }[]
}

interface Question {
  id: string
  kind: "changed" | "history" | "unchanged" | "unanswerable"
  question: string
  evidence: { source: string; objectId: string }[]
}

const WORKSPACE_SCHEMA = z.object({ name: z.string(), end: z.string() })
const QUESTIONS_SCHEMA = z.array(
  z.object({
    id: z.string(),
    kind: z.enum(["changed", "history", "unchanged", "unanswerable"]),
    question: z.string(),
    evidence: z.array(z.object({ source: z.string(), objectId: z.string() }))
  })
)
const EMBEDDING = "vectors made from word hashes by the core's test double: no embedding model"
const READINGS = "the replies a recording kept of the small workspace's readings for search, replayed: no model"
// Made up, like every key in a test: it only makes the core take the stand-in for a provider's embedding model.
const MADE_UP_KEY = "made-up-key-of-the-retrieval-suite"
const DEEPEST_RANK = 10
// Far more than the background work needs for any workspace kept here; past it, something is stuck.
const MOST_TURNS = 10_000
const TURN_MS = 1_000

/**
 * Loads a workspace folder into a test core through the real ingest path, asks every question of its questions.json
 * through search.query in the question's own words, and scores what each kind of search found against the evidence
 * that holds the answer as it stands. No model is called: the vectors come from the core's test double.
 */
export async function runRetrievalSuite(workspaceDir: string): Promise<RetrievalResult> {
  const workspace = WORKSPACE_SCHEMA.parse(readJson(path.join(workspaceDir, "workspace.json")))
  const questions = QUESTIONS_SCHEMA.parse(readJson(path.join(workspaceDir, "questions.json")))
  const answerable = questions.filter((question) => question.kind !== "unanswerable")
  const { testCore, chunks } = await searchableCore(workspaceDir)
  try {
    const { client } = testCore
    const objectsOf = chunkObjects(client)
    const perQuestion: RetrievalResult["perQuestion"] = []
    for (const question of answerable) perQuestion.push(await scoreQuestion(client, objectsOf, question))
    return {
      suite: "retrieval",
      workspace: workspace.name,
      embedding: EMBEDDING,
      readings: READINGS,
      chunks,
      cannotShow: cannotShowAt(chunks),
      questions: { answerable: answerable.length, unanswerable: questions.length - answerable.length },
      legs: {
        keyword: LEG_SETS.keyword.join(", "),
        vector: LEG_SETS.vector.join(", "),
        both: LEG_SETS.both.join(", "),
        ranked: RANK_LEGS.join(", ")
      },
      scores: {
        keyword: averaged(perQuestion, "keyword"),
        vector: averaged(perQuestion, "vector"),
        both: averaged(perQuestion, "both"),
        ranked: averaged(perQuestion, "ranked")
      },
      perQuestion
    }
  } finally {
    await testCore.stop()
  }
}

/**
 * A test core that has loaded a workspace folder through the real ingest path, every chunk with its vector and its reading for search
 * from the recorded replies, and every note with its vector, and how many chunks the load cut. Whoever is handed it stops it.
 */
export async function searchableCore(workspaceDir: string): Promise<{ testCore: TestCore; chunks: number }> {
  const workspace = WORKSPACE_SCHEMA.parse(readJson(path.join(workspaceDir, "workspace.json")))
  // Set after the workspace's last moment, so that the load holds all of it.
  const clock = new FakeClock(Date.parse(workspace.end) + 1)
  const testCore = await startTestCore({ devMethods: true, clock, readLoadedWorkspaces: true })
  try {
    const { client } = testCore
    testCore.providers.openai.noteReplyAlways(recordedNotes(fs.readFileSync(NOTES_RECORDING, "utf8").split("\n")))
    await client.call("secrets.set", { name: "openai.apiKey", value: MADE_UP_KEY })
    const { chunks } = await client.call("dev.seed", { path: workspaceDir })
    await untilSearchable(testCore, chunks)
    return { testCore, chunks }
  } catch (err) {
    await testCore.stop()
    throw err
  }
}

/**
 * What a workspace of so many chunks cannot show of the searches the suite asks for. A step of a search that keeps as many
 * chunks as there are leaves none out, so no number of the suite moves for a change to that step.
 */
export function cannotShowAt(chunks: number): string[] {
  const { perLeg, firstPass } = searchDepths(DEEPEST_RANK)
  const firstPassDrops = `what the first pass of a search by meaning drops: it keeps ${firstPass} chunks, and the workspace has ${chunks}`
  const fusionIsWorth =
    `what fusing two searches that each found some chunks is worth: each leg brings ${perLeg} hits to the fusion, so search by meaning ` +
    `brings all ${chunks} chunks, and every hit of keyword search counts as found by both`
  const rankingDrops = `what the ranking's first passes drop: the fewest any keeps is ${SETTLING_CANDIDATES} chunks, and the workspace has ${chunks}`
  return [
    ...(chunks > firstPass ? [] : [firstPassDrops]),
    ...(chunks > perLeg ? [] : [fusionIsWorth]),
    ...(chunks > SETTLING_CANDIDATES ? [] : [rankingDrops])
  ]
}

function readJson(file: string): unknown {
  return JSON.parse(fs.readFileSync(file, "utf8"))
}

/**
 * Lets the core's background work go on until every chunk has its vector and its reading, and every note its vector: a search before
 * that would not be by meaning, nor the ranking by notes.
 */
async function untilSearchable({ client, platform }: TestCore, chunks: number): Promise<void> {
  let last = await client.call("health", {})
  for (let turns = 0; turns < MOST_TURNS; turns++) {
    const { vectors, notes } = last
    if (vectors.embedded === chunks && vectors.waiting === 0 && notes.waiting === 0 && notes.unembedded === 0) return
    // The embedding worker takes one batch each time the clock lets the background work go on, and a meeting is read once quiet a while.
    platform.clock.advance(TURN_MS)
    await platform.clock.turn()
    last = await client.call("health", {})
  }
  const { vectors, notes } = last
  throw new Error(
    `the chunks did not all get their vectors and readings within ${MOST_TURNS} turns of the background work: ` +
      `${vectors.embedded} of ${chunks} chunks have a vector, ${notes.waiting} wait to be read (${notes.failing} after a failed try, ` +
      `${notes.failure ?? "no failure"}) and ${notes.unembedded} notes wait for a vector`
  )
}

/** What names the objects a chunk was cut from, each as its source and id; a chunk is opened once however often it is found. */
function chunkObjects(client: Client): (chunkId: string) => Promise<string[]> {
  const opened = new Map<string, string[]>()
  return async (chunkId) => {
    const known = opened.get(chunkId)
    if (known !== undefined) return known
    const chunk = await client.call("search.open", { chunkId })
    const objects = chunk.spans.map((span) => nameOf({ source: chunk.source, objectId: span.objectId }))
    opened.set(chunkId, objects)
    return objects
  }
}

async function scoreQuestion(
  client: Client,
  objectsOf: (chunkId: string) => Promise<string[]>,
  { id, kind, question, evidence }: Question
): Promise<RetrievalResult["perQuestion"][number]> {
  const wanted = evidence.map(nameOf)
  const score = async (legSet: LegSet): Promise<QuestionScores> => {
    const found = await search(client, legSet, question)
    const unsearched = (legSet === "ranked" ? LEG_SETS.both : LEG_SETS[legSet]).filter((leg) => found.legs[leg] !== "ok")
    // A leg that took no part, or could not reach every chunk, would be scored as one that found nothing there.
    if (unsearched.length > 0) throw new Error(`the question ${id} was not searched in full by ${unsearched.join(", ")}`)
    const hits: string[][] = []
    for (const chunkId of found.chunkIds) hits.push(await objectsOf(chunkId))
    const first = hits.findIndex((objects) => objects.some((object) => wanted.includes(object)))
    const reciprocalRank = first < 0 ? 0 : rounded(1 / (first + 1))
    return { recallAt5: recall(wanted, hits.slice(0, 5)), recallAt10: recall(wanted, hits), reciprocalRank }
  }
  const scores = {
    keyword: await score("keyword"),
    vector: await score("vector"),
    both: await score("both"),
    ranked: await score("ranked")
  }
  return { id, kind, scores }
}

/** The first chunks a search found for the question, and how each of its legs ended; the ranking rests on all three. */
async function search(client: Client, legSet: LegSet, question: string): Promise<{ chunkIds: string[]; legs: LegStatuses }> {
  if (legSet !== "ranked") {
    const { hits, legs } = await client.call("search.query", { query: question, limit: DEEPEST_RANK, legs: [...LEG_SETS[legSet]] })
    return { chunkIds: hits.map((hit) => hit.chunkId), legs }
  }
  const { hits, legs } = await client.call("dev.rankEvidence", { question })
  return { chunkIds: hits.slice(0, DEEPEST_RANK).map((hit) => hit.chunkId), legs }
}

/** The share of the wanted objects that the hits hold among them. */
function recall(wanted: readonly string[], hits: readonly string[][]): number {
  return rounded(wanted.filter((object) => hits.some((objects) => objects.includes(object))).length / wanted.length)
}

function averaged(perQuestion: RetrievalResult["perQuestion"], legSet: LegSet): RetrievalScores {
  const mean = (pick: (scores: QuestionScores) => number): number =>
    rounded(perQuestion.reduce((sum, question) => sum + pick(question.scores[legSet]), 0) / perQuestion.length)
  return {
    recallAt5: mean((scores) => scores.recallAt5),
    recallAt10: mean((scores) => scores.recallAt10),
    mrr: mean((scores) => scores.reciprocalRank)
  }
}

function nameOf({ source, objectId }: { source: string; objectId: string }): string {
  return JSON.stringify([source, objectId])
}

/** To four places, so that a result file says the same on every run. */
function rounded(value: number): number {
  return Math.round(value * 10_000) / 10_000
}
