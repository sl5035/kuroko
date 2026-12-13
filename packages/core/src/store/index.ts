import type { Clock } from "../platform/clock"
import type { Logger } from "../platform/logger"
import type { HomePaths } from "../platform/paths"
import {
  BACKUPS_KEPT,
  clearErasedHashesInBackups,
  copyBeforeMigrating,
  pruneBackups,
  settleCopy,
  settleUnusedCopies,
  type UnusedCopy
} from "./backup"
import { markErased } from "./backupState"
import { openDatabase, truncateLog, type Db } from "./database"
import { noteOwedLineTimes } from "./documentLines"
import { clearErasedHashes } from "./events"
import { migrate, schemaVersion, type Migration } from "./migrate"
import { MIGRATIONS } from "./migrations"
import { ensureNoteVectorTables, layOutSignBits } from "./vectors"

export {
  clearFailure,
  countAccountRows,
  deleteAccount,
  deleteAccountRows,
  dueFailures,
  giveUpFailures,
  insertAccount,
  insertManagedAccount,
  isBeingRemoved,
  listAccounts,
  listFailures,
  listRemovals,
  listStreams,
  markStreamError,
  markStreamOk,
  nextFailureAt,
  OTHER_IDENTITY,
  readAccount,
  readAccountState,
  readFailure,
  readStream,
  restartStream,
  saveAccountConfig,
  saveCheckAnswer,
  saveCheckError,
  saveCursor,
  saveFailure,
  setAccountPaused,
  setAccountStatus,
  type AccountCheck,
  type AccountCounts,
  type AccountIdentity,
  type AccountInUse,
  type AccountState,
  type AccountStatus,
  type AccountTable,
  type CheckAnswer,
  type FailedItem,
  type FailureCount,
  type FailureRef,
  type OfferedContainer,
  type RowLimit,
  type SourceAccount,
  type StreamRef,
  type StreamState
} from "./accounts"
export {
  addAlias,
  deleteAliases,
  deleteAliasesReadAbout,
  deleteAliasesReadFrom,
  deleteAliasesReadFromRuns,
  foldName,
  hasAliases,
  resolveName,
  type AliasKind,
  type AliasTarget,
  type NameMatch,
  type NewAlias
} from "./aliases"
export {
  answerHasErasedObject,
  answersAskedIn,
  deleteUnshownLeftovers,
  eraseAnswersFrom,
  eraseUnshownAnswers,
  failRunningAnswers,
  finishAnswer,
  followUpsSince,
  insertAnswer,
  isAnswerHidden,
  readAnswer,
  recordReads,
  saveAnswerVerdict,
  showAnswer,
  startFollowUp,
  type AnswerCitation,
  type AnswerEnd,
  type AnswerOutcome,
  type AnswerState,
  type AnswerTimings,
  type AnswerTrigger,
  type AnswerVerdict,
  type NewAnswer,
  type StoredAnswer,
  type TrailStep
} from "./answers"
export {
  backupDatabase,
  BACKUPS_KEPT,
  backupTakenAt,
  checkCopy,
  CopyAbandonedError,
  CopyCheckFailedError,
  immutableUrl,
  keepOnly,
  keepOnlyOwn,
  newestBackup,
  placeCopy,
  pruneBackups,
  takeBackup,
  type BackupOptions,
  type PruneOptions,
  type TakeBackupOptions
} from "./backup"
export { markErased, markRewritten, readBackupState, settleOwed, startBackupState, type BackupState } from "./backupState"
export { itemsInRepository, repositoryHoldsLiveItem } from "./brief"
export {
  ASK_KINDS,
  CANDIDATE_OUTCOMES,
  CANDIDATE_SHAPES,
  CANDIDATE_VERDICTS,
  CHIP_OUTCOMES,
  insertCandidate,
  meetingCandidates,
  meetingChips,
  noteCandidateAnswer,
  settleCandidate,
  settleCandidatesLeftPending,
  settleChip,
  type AskKind,
  type CandidateEnding,
  type CandidateOutcome,
  type CandidateRecord,
  type CandidateShape,
  type CandidateVerdict,
  type ChipOutcome,
  type ChipRecord
} from "./candidates"
export {
  deleteAllCalendar,
  deleteCalendarEventsOf,
  deleteCalendarOf,
  deleteStaleCalendarEvents,
  readCalendarEvent,
  readCalendarEvents,
  readCalendarReads,
  replaceCalendarWindow,
  saveCalendarRead,
  type CalendarAttendeeRow,
  type CalendarPersonRow,
  type CalendarRead,
  type CalendarRow,
  type StoredCalendarEvent
} from "./calendar"
export {
  chunkedUnits,
  countChunksNaming,
  deleteChunksFrom,
  deleteChunksNaming,
  meetingChunkRowids,
  ownUnitChunks,
  readChunk,
  unitChunkHashes,
  writeChunk,
  writeChunkSpans,
  type ChunkHashes,
  type ChunkRow,
  type ChunkSpan,
  type UnitRef
} from "./chunks"
export {
  accountSpeakers,
  deleteDerivationClaims,
  deleteObjectClaims,
  deleteObjectKeys,
  derivationSpeakers,
  insertClaim,
  keyClaims,
  liveObjectsWithoutClaims,
  objectClaims,
  objectDerivations,
  objectKeys,
  type ClaimMethod,
  type ClaimOp,
  type ClaimQuote,
  type EffectiveBasis,
  type FactKey,
  type KeyClaim,
  type NewClaim,
  type ValueKind
} from "./claims"
export { openDatabase, truncateLog, type Db, type OpenDatabaseOptions, type SqlValue } from "./database"
export { forgetLineTimes, lineTimes, lineWords, noteLineTimes, noteOwedLineTimes, VERSIONS_A_READ, type LineTimes } from "./documentLines"
export {
  accountEntityIds,
  deleteBareTopic,
  deleteEntity,
  deleteUnspokenTopic,
  objectEntityId,
  readEntity,
  upsertEntity,
  type Entity,
  type EntityType
} from "./entities"
export {
  erasePayloadsBefore,
  hasLaterVersion,
  insertEvent,
  keptVersions,
  liveComments,
  liveCommentVersions,
  liveMessagesCreated,
  liveName,
  liveObject,
  livePlacements,
  liveThread,
  liveTranscriptLines,
  newestVersion,
  objectsOfKinds,
  readHead,
  readPlacement,
  sortsAfter,
  writeHead,
  type EventOp,
  type KeptVersion,
  type LiveMember,
  type LivePlacement,
  type NewEvent,
  type NewestVersion,
  type ObjectHead,
  type ObjectName,
  type ObjectRef,
  type Placement,
  type VersionRef,
  type Visibility
} from "./events"
export {
  deleteAccountExtractionRuns,
  deleteExtractionRuns,
  hasExtractionRun,
  insertExtractionRun,
  objectsSentTo,
  runsSentAccount,
  runsSentObject,
  unitRuns,
  unitsOwedExtraction,
  type ExtractionRun
} from "./extractionRuns"
export {
  deleteKeyFacts,
  deleteRetractedBefore,
  factEvidence,
  factsAsOf,
  oldestRetraction,
  statedSubjects,
  subjectFacts,
  supersededKeys,
  timelineKeys,
  writeKey,
  writeKeyCounted,
  type DatedFact,
  type EvidenceRole,
  type Fact,
  type FactEvidence,
  type FactStatus,
  type KeyChange,
  type KeyWrite,
  type RetractReason,
  type StatingChunk,
  type Stretch,
  type StretchLink,
  type SupersededKey
} from "./facts"
export {
  countJobs,
  deleteAccountJobs,
  deleteFailedJobsOf,
  deleteJobs,
  dueJobs,
  dueJobsOfKinds,
  finishJob,
  insertJob,
  leaseJob,
  nextRunAt,
  openJob,
  openStreamRunTimes,
  recordJobFailure,
  releaseJobs,
  requeueJob,
  rescheduleJob,
  type Job,
  type JobStatus
} from "./jobs"
export { issuePrefixes, openProjectNames, peopleNamedSince, repositoryNames, spokenName } from "./keyterms"
export {
  appendMeetingLine,
  deleteMeeting,
  insertMeeting,
  listMeetings,
  meetingLines,
  MEETINGS_ACCOUNT,
  readMeeting,
  recentMeetingLines,
  setMeetingStatus,
  unfinishedMeetings,
  type Meeting,
  type MeetingChannel,
  type MeetingLine,
  type MeetingStatus,
  type MeetingSummary,
  type MeetingWord,
  type NewMeetingLine,
  type RecentMeetingLine
} from "./meetings"
export { migrate, schemaVersion, type MigrateOptions, type Migration } from "./migrate"
export { MIGRATIONS } from "./migrations"
export {
  BUDGET_CLASSES,
  callTimes,
  insertModelCall,
  spendSince,
  usageSummary,
  type BudgetClass,
  type CallTime,
  type ClassSpend,
  type ModelCall,
  type ModelCallOutcome,
  type UsageRow
} from "./modelCalls"
export {
  accountIdentities,
  deleteIdentity,
  deletePrincipal,
  describeIdentity,
  eraseIdentityNames,
  hasIdentity,
  insertIdentity,
  joinPerson,
  markSeen,
  peopleWithAddress,
  peopleWithEmail,
  peopleWithExternalId,
  peopleWithHandle,
  readIdentity,
  readPrincipal,
  renamePrincipal,
  standsAlone,
  type Identity,
  type IdentityKind,
  type IdentityNames,
  type IdentityRef,
  type LinkMethod,
  type NewIdentity,
  type Principal
} from "./people"
export { finishRestore, RestoreRefusedError, settleRestore, swapInBackup, undoRestore, type RestoreRequest } from "./restore"
export {
  freeBytesAt,
  fullTextIndexes,
  hasRoomToRewrite,
  MERGE_PAGES,
  MERGE_SPACER_ROWID,
  MERGE_SPACER_WORD,
  MERGE_STEPS_AT_MOST,
  mergeFullTextIndexes,
  rewriteDatabase
} from "./rewrite"
export { readSetting, readSettings, writeSetting, writeSettings } from "./settings"
export {
  clearUnavailableRuns,
  countUnavailableRun,
  dropPassedLimits,
  endReconcile,
  limitedUntil,
  markStreamBlocked,
  readStreamRun,
  restartUnavailableWaits,
  saveLimit,
  setAsideCounts,
  streamBlockedBy,
  type StreamBlock,
  type StreamRun
} from "./streamRuns"
export {
  closeSttUsageLeftOpen,
  insertSttUsage,
  sttSpendSince,
  sttUsageSummary,
  updateSttUsage,
  type SttUsage,
  type SttUsageCount,
  type SttUsageRow
} from "./sttUsage"
export {
  beginComparing,
  beginListing,
  beginSweep,
  clearSweepItems,
  compareStep,
  confirmSweep,
  endSweep,
  endSweepReading,
  forgetSweepItems,
  giveUpSweep,
  hasSweepItemsToRead,
  planSweep,
  putOffSweep,
  readSweep,
  setSweepDue,
  storeListedPage,
  streamsToReread,
  sweepItemsToRead,
  sweepsShown,
  type HeldSweep,
  type Sweep,
  type SweepFailure,
  type SweepFinding,
  type SweepItem,
  type SweepPhase,
  type SweepShown
} from "./sweeps"
export {
  countTopics,
  foundTopic,
  keepQuestions,
  objectDecisionClaims,
  readDecisionClaims,
  topicDecisionClaims,
  type DecisionClaim,
  type DecisionQuestion,
  type NewTopic,
  type StoredDecisionClaim
} from "./topics"
export {
  correctVectorTimes,
  countNoteVectors,
  countVectors,
  dueEmbeddings,
  dueNoteEmbeddings,
  ensureNoteVectorTables,
  ensureVectorIndex,
  findVectorIndex,
  fullTable,
  hasVectors,
  layOutSignBits,
  nextEmbeddingAt,
  notesTable,
  otherIndexes,
  postponeEmbeddings,
  postponeNoteEmbeddings,
  queueNoteEmbeddings,
  queueUnembedded,
  queueUnembeddedNotes,
  queueUnit,
  removeIndexPart,
  removeOrphanVectors,
  removeReadings,
  removeVectors,
  signBits,
  syncChunkVectors,
  timeKey,
  vectorBytes,
  writeNoteVectors,
  writeVectors,
  type DueEmbedding,
  type DueNoteEmbedding,
  type EmbeddingModel,
  type NewNoteVector,
  type NewVector,
  type VectorCounts,
  type VectorIndex
} from "./vectors"

export interface OpenStoreOptions {
  paths: HomePaths
  clock: Clock
  logger: Logger
  /** The sqlite-vec library to load: undefined finds the installed package's, null loads none. */
  vecExtensionPath?: string | null
  /** Every schema change in order; this build's own list when omitted. */
  migrations?: readonly Migration[]
}

/**
 * Opens the database in the data folder and migrates it, copying it into the backups folder first when it already has a schema.
 * Before that copy it clears the hash of every content the log has erased, and after migrating in the backups it keeps. Then it
 * notes since when each line of a document has stood in it wherever that is owed, so that no answer shows a document without it.
 */
export function openStore({ paths, clock, logger, vecExtensionPath, migrations = MIGRATIONS }: OpenStoreOptions): Db {
  const db = openDatabase({ file: paths.dbFile, vecExtensionPath, logger })
  try {
    migrateBehindCopy(db, migrations, { dir: paths.backupsDir, clock, logger })
    const started = clock.now()
    const documents = noteOwedLineTimes(db)
    if (documents > 0) logger.info("store", "line_times_noted", { documents, ms: clock.now() - started })
    // An index made before notes were read has no tables for their vectors, and a migration cannot make one without the extension.
    ensureNoteVectorTables(db)
    const layingOut = clock.now()
    const rows = layOutSignBits(db)
    if (rows > 0) logger.info("store", "sign_bits_laid_out", { rows, ms: clock.now() - layingOut })
  } catch (err) {
    db.close()
    throw err
  }
  return db
}

/** Migrates with a copy taken first. It becomes a backup only if the schema then changed, and older copies go only once all of it did. */
function migrateBehindCopy(db: Db, migrations: readonly Migration[], backups: { dir: string; clock: Clock; logger: Logger }): void {
  const { dir, clock, logger } = backups
  // What a start that was killed left. It is settled before this start migrates, which would make any copy look moved on from.
  settleUnusedCopies(dir, schemaVersion(db), logger)
  let copy: UnusedCopy | undefined
  const takeCopy = (): void => {
    // A hash the log is to keep no longer goes before the copy is taken: cleared by a migration, it would stay in the copy.
    const cleared = clearErasedHashes(db)
    if (cleared > 0) logger.info("store", "erased_hashes_cleared", { events: cleared })
    copy = copyBeforeMigrating(db, schemaVersion(db), { dir, clock, logger })
  }
  try {
    migrate(db, migrations, { logger, beforeMigrate: takeCopy, onErasure: () => markErased(db, new Date(clock.now()).toISOString()) })
  } catch (err) {
    // A start that fails again and again would otherwise leave a copy each time, each the same as the database still is.
    try {
      if (copy !== undefined) settleCopy(copy, schemaVersion(db))
    } catch {
      // The migration's failure is the error to report; a copy that could not be settled adds nothing to it.
    }
    throw err
  }
  if (copy === undefined) return
  // What was cleared or migrated away is in the database file's pages until the log is copied over them, and no job asks for that.
  if (!truncateLog(db)) logger.warn("store", "log_not_emptied_after_migration", {})
  const kept = settleCopy(copy, schemaVersion(db))
  if (kept === undefined) return
  pruneBackups({ dir, keep: BACKUPS_KEPT, newest: kept, logger })
  clearErasedHashesInBackups({ dir, newest: kept, logger })
}
