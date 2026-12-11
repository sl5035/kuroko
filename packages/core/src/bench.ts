/**
 * What the evaluation takes of the core's own parts, which nothing in the core imports: a benchmark's store, embedding and searches, how
 * far a search looks, a meeting's candidates and chips, a document's numbered lines, the key reader, a provider's failure and call times.
 */
export { searchKeyword, STOP_WORD_COUNT } from "./index/keyword"
export { createRetriever, LEG_DEPTH, searchDepths } from "./index/retrieval"
export { searchVectors } from "./index/vectors"
export { embedBatch, queueAllUnembedded, vectorIndexInUse } from "./ingest/embed"
export { paragraphsOf } from "./ingest/extractContext"
export { ProviderError, type LlmEvent, type ModelRunner } from "./models/types"
export { KurokoError } from "./platform/errors"
export type { Logger } from "./platform/logger"
export { homePaths, prepareHome } from "./platform/paths"
export { seededRandom, type Random } from "./platform/random"
export { secretsFromEnv } from "./platform/secrets"
export {
  callTimes,
  fullTable,
  insertAccount,
  meetingCandidates,
  meetingChips,
  openStore,
  vectorBytes,
  writeChunk,
  type CallTime,
  type CandidateRecord,
  type ChipOutcome,
  type ChipRecord,
  type ChunkRow,
  type Db,
  type VectorIndex
} from "./store/index"
