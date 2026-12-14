import type { Migration } from "../migrate"
import { SQL as SETTINGS } from "./0001_settings"
import { SQL as KNOWLEDGE } from "./0002_knowledge"
import { SQL as MEETINGS } from "./0003_meetings"
import { SQL as MODELS_AND_ANSWERS } from "./0004_models_and_answers"
import { SQL as ANSWER_OBJECTS } from "./0005_answer_objects"
import { SQL as ERASED_HASHES } from "./0006_erased_hashes"
import { SQL as STT_USAGE } from "./0007_stt_usage"
import { SQL as OBJECT_STREAM } from "./0008_object_stream"
import { SQL as ACCOUNT_STATE } from "./0009_account_state"
import { SQL as SYNC_RUNTIME } from "./0010_sync_runtime"
import { SQL as CHUNK_OBJECTS } from "./0011_chunk_objects"
import { SQL as REMOVED_OBJECTS_CHUNKS } from "./0012_removed_objects_chunks"
import { SQL as ANSWER_TITLE_OBJECTS } from "./0013_answer_title_objects"
import { SQL as DELETED_OBJECT_KEYS } from "./0014_deleted_object_keys"
import { SQL as SWEEPS } from "./0015_sweeps"
import { SQL as FACT_TIMELINE } from "./0016_fact_timeline"
import { SQL as ANSWER_LINES } from "./0017_answer_lines"
import { SQL as ANSWER_TRAIL } from "./0018_answer_trail"
import { SQL as QUESTION_CANDIDATES } from "./0019_question_candidates"
import { SQL as SUGGESTED_ANSWERS } from "./0020_suggested_answers"
import { SQL as MODEL_CALL_CLASS } from "./0021_model_call_class"
import { SQL as BACKUP_STATE } from "./0022_backup_state"
import { SQL as CALENDAR } from "./0023_calendar"
import { SQL as EXTRACTION_OBJECTS } from "./0024_extraction_objects"
import { SQL as TOPIC_QUESTIONS } from "./0025_topic_questions"
import { SQL as WRITTEN_TIMES } from "./0026_written_times"
import { SQL as CHUNK_READINGS } from "./0027_chunk_readings"
import { SQL as TRACKER_FACTS_ALONE } from "./0028_tracker_facts_alone"

/** Every schema change, oldest first. The SQL is imported as text so the core bundles into one file. */
export const MIGRATIONS: readonly Migration[] = [
  { version: 1, name: "settings", sql: SETTINGS },
  { version: 2, name: "knowledge", sql: KNOWLEDGE },
  { version: 3, name: "meetings", sql: MEETINGS },
  { version: 4, name: "models_and_answers", sql: MODELS_AND_ANSWERS },
  { version: 5, name: "answer_objects", sql: ANSWER_OBJECTS },
  { version: 6, name: "erased_hashes", sql: ERASED_HASHES },
  { version: 7, name: "stt_usage", sql: STT_USAGE },
  { version: 8, name: "object_stream", sql: OBJECT_STREAM },
  { version: 9, name: "account_state", sql: ACCOUNT_STATE },
  { version: 10, name: "sync_runtime", sql: SYNC_RUNTIME },
  { version: 11, name: "chunk_objects", sql: CHUNK_OBJECTS },
  { version: 12, name: "removed_objects_chunks", sql: REMOVED_OBJECTS_CHUNKS },
  { version: 13, name: "answer_title_objects", sql: ANSWER_TITLE_OBJECTS },
  { version: 14, name: "deleted_object_keys", sql: DELETED_OBJECT_KEYS },
  { version: 15, name: "sweeps", sql: SWEEPS },
  { version: 16, name: "fact_timeline", sql: FACT_TIMELINE },
  { version: 17, name: "answer_lines", sql: ANSWER_LINES },
  { version: 18, name: "answer_trail", sql: ANSWER_TRAIL },
  { version: 19, name: "question_candidates", sql: QUESTION_CANDIDATES },
  { version: 20, name: "suggested_answers", sql: SUGGESTED_ANSWERS },
  { version: 21, name: "model_call_class", sql: MODEL_CALL_CLASS },
  { version: 22, name: "backup_state", sql: BACKUP_STATE, erases: true },
  { version: 23, name: "calendar", sql: CALENDAR },
  { version: 24, name: "extraction_objects", sql: EXTRACTION_OBJECTS },
  { version: 25, name: "topic_questions", sql: TOPIC_QUESTIONS },
  { version: 26, name: "written_times", sql: WRITTEN_TIMES },
  { version: 27, name: "chunk_readings", sql: CHUNK_READINGS },
  { version: 28, name: "tracker_facts_alone", sql: TRACKER_FACTS_ALONE, erases: true }
]
