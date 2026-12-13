/**
 * What the evaluation takes of the core's own parts, which nothing in the core imports: a benchmark's store, readings, embedding, searches
 * and ranking, how far a search looks, a meeting's candidates and chips, a document's numbered lines, the key reader, a provider's failure
 * and call times, a store's count of topics, its decision claims and how its readings for search came out, a call's cost, and what a model
 * runner of the evaluation's own is built from, as the core builds its own.
 */
export { searchKeyword, STOP_WORD_COUNT } from "./index/keyword"
export { createRanker, SETTLING_CANDIDATES } from "./index/ranking"
export { createRetriever, LEG_DEPTH, searchDepths } from "./index/retrieval"
export { searchVectors } from "./index/vectors"
export { embedBatch, queueAllUnembedded, vectorIndexInUse } from "./ingest/embed"
export { paragraphsOf } from "./ingest/extractContext"
export { createAnthropicProvider } from "./models/anthropic"
export { CATALOG, costOf } from "./models/catalog"
export type { ModelSettings } from "./models/config"
export { createOpenAiProvider } from "./models/openai"
export { createProviderRegistry, type ProviderAdapters } from "./models/registry"
export { createModelRunner } from "./models/run"
export { ProviderError, type LlmEvent, type LlmUsage, type ModelRunner, type RoleRequest } from "./models/types"
export { KurokoError } from "./platform/errors"
export { createAllowList, createHttp } from "./platform/http"
export type { Logger } from "./platform/logger"
export { homePaths, prepareHome } from "./platform/paths"
export { seededRandom, type Random } from "./platform/random"
export { memorySecrets, secretsFromEnv } from "./platform/secrets"
export {
  callTimes,
  countTopics,
  fullTable,
  insertAccount,
  lineTimes,
  meetingCandidates,
  meetingChips,
  openDatabase,
  openStore,
  readDecisionClaims,
  vectorBytes,
  writeChunk,
  type CallTime,
  type CandidateRecord,
  type ChipOutcome,
  type ChipRecord,
  type ChunkRow,
  type Db,
  type StoredDecisionClaim,
  type VectorIndex
} from "./store/index"
export { queueChunksOwedNotes, tallyReadings, writeReading, type NewNote, type ReadingTally } from "./store/notes"
