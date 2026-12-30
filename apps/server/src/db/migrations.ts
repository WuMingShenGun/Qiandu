import type { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_PREP_HARD_TIMEOUT_SECONDS,
  DEFAULT_PREP_IDLE_TIMEOUT_SECONDS,
  PREP_HARD_TIMEOUT_RANGE,
  PREP_IDLE_TIMEOUT_RANGE,
  tokenizeForFts,
  type ChapterSource,
} from '@qiandu/shared';
import { computeChapterPrepRanges } from '../library/section-classifier.ts';
import { reinstallNoteIndexTriggers } from '../retrieval/local-index.ts';

export interface DatabaseMigration {
  readonly version: number;
  readonly name: string;
  readonly manageOwnTransaction?: boolean;
  up(db: DatabaseSync, appliedAt?: string): void;
}

export const LATEST_SCHEMA_VERSION = 25;

export const DEFAULT_MIGRATIONS: readonly DatabaseMigration[] = [
  {
    version: 1,
    name: 'init_system_meta',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS system_meta (
          key TEXT PRIMARY KEY,
          value_json TEXT NOT NULL,
          schema_version INTEGER NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;
      `);
    },
  },
  {
    version: 2,
    name: '0002_auth_and_settings',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS owner_credential (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          username TEXT NOT NULL DEFAULT 'owner',
          password_hash TEXT NOT NULL,
          failed_attempts INTEGER NOT NULL DEFAULT 0,
          locked_until_ms INTEGER,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;

        CREATE TABLE IF NOT EXISTS auth_sessions (
          id TEXT PRIMARY KEY,
          token_hash TEXT NOT NULL UNIQUE,
          device_label TEXT NOT NULL,
          user_agent TEXT,
          ip TEXT,
          created_at TEXT NOT NULL,
          last_seen_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          expires_at_ms INTEGER NOT NULL,
          revoked_at TEXT
        ) STRICT;

        CREATE INDEX IF NOT EXISTS idx_auth_sessions_active
          ON auth_sessions (revoked_at, expires_at_ms);

        CREATE TABLE IF NOT EXISTS password_reset_tokens (
          id TEXT PRIMARY KEY,
          token_hash TEXT NOT NULL UNIQUE,
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          expires_at_ms INTEGER NOT NULL,
          used_at TEXT
        ) STRICT;

        CREATE TABLE IF NOT EXISTS runtime_settings (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          ai_enabled INTEGER NOT NULL DEFAULT 1 CHECK (ai_enabled IN (0, 1)),
          daily_new INTEGER NOT NULL DEFAULT 15 CHECK (daily_new >= 0),
          daily_total INTEGER NOT NULL DEFAULT 30 CHECK (daily_total >= 0),
          per_book_ratio REAL NOT NULL DEFAULT 0.75 CHECK (per_book_ratio > 0 AND per_book_ratio <= 1),
          prep_max_parallel INTEGER NOT NULL DEFAULT 3 CHECK (prep_max_parallel >= 1),
          updated_at TEXT NOT NULL
        ) STRICT;
      `);
    },
  },
  {
    version: 3,
    name: 'http_model_gateway',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS model_providers (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL CHECK (kind IN ('http', 'acp')),
          display_name TEXT NOT NULL,
          default_protocol TEXT CHECK (
            default_protocol IS NULL OR default_protocol IN (
              'openai-chat',
              'openai-responses',
              'anthropic-messages',
              'gemini'
            )
          ),
          base_url TEXT,
          protocol_base_urls_json TEXT NOT NULL DEFAULT '{}',
          api_key_encrypted TEXT,
          api_key_masked TEXT,
          preset TEXT,
          allow_fallback INTEGER NOT NULL DEFAULT 0 CHECK (allow_fallback IN (0, 1)),
          max_concurrency INTEGER NOT NULL DEFAULT 20 CHECK (max_concurrency >= 1),
          enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
          sort_order INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;

        CREATE INDEX IF NOT EXISTS idx_model_providers_sort
          ON model_providers (sort_order, created_at);

        CREATE TABLE IF NOT EXISTS model_catalog (
          id TEXT PRIMARY KEY,
          provider_id TEXT NOT NULL REFERENCES model_providers(id) ON DELETE CASCADE,
          model_id TEXT NOT NULL,
          display_name TEXT NOT NULL,
          protocol TEXT CHECK (
            protocol IS NULL OR protocol IN (
              'openai-chat',
              'openai-responses',
              'anthropic-messages',
              'gemini'
            )
          ),
          tier TEXT NOT NULL DEFAULT 'standard' CHECK (tier IN ('fast', 'standard', 'deep', 'vision')),
          context_window INTEGER NOT NULL CHECK (context_window > 0),
          max_output INTEGER NOT NULL CHECK (max_output > 0),
          input_modalities_json TEXT NOT NULL,
          reasoning_levels_json TEXT NOT NULL,
          capability_source TEXT NOT NULL DEFAULT 'default' CHECK (
            capability_source IN ('manual', 'synced', 'default')
          ),
          unit_price_json TEXT,
          enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
          sort_order INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (provider_id, model_id)
        ) STRICT;

        CREATE INDEX IF NOT EXISTS idx_model_catalog_provider_sort
          ON model_catalog (provider_id, sort_order, created_at);

        CREATE INDEX IF NOT EXISTS idx_model_catalog_model_id
          ON model_catalog (model_id, enabled, sort_order);

        CREATE TABLE IF NOT EXISTS model_usage_logs (
          id TEXT PRIMARY KEY,
          request_id TEXT,
          provider_id TEXT NOT NULL,
          model_id TEXT NOT NULL,
          protocol TEXT,
          task_type TEXT NOT NULL CHECK (
            task_type IN ('parse', 'prep', 'learn', 'post', 'review', 'classify', 'research', 'chat')
          ),
          status TEXT NOT NULL CHECK (status IN ('succeeded', 'failed', 'canceled')),
          latency_ms INTEGER NOT NULL CHECK (latency_ms >= 0),
          input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
          output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
          cache_hit_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_hit_tokens >= 0),
          cache_write_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_write_tokens >= 0),
          usage_estimated INTEGER NOT NULL DEFAULT 0 CHECK (usage_estimated IN (0, 1)),
          error_code TEXT,
          created_at TEXT NOT NULL
        ) STRICT;

        CREATE INDEX IF NOT EXISTS idx_model_usage_logs_created_at
          ON model_usage_logs (created_at DESC);

        CREATE INDEX IF NOT EXISTS idx_model_usage_logs_provider_model
          ON model_usage_logs (provider_id, model_id, created_at DESC);

        CREATE TABLE IF NOT EXISTS gateway_idempotency (
          request_id TEXT PRIMARY KEY,
          payload_hash TEXT NOT NULL,
          response_json TEXT NOT NULL,
          created_at TEXT NOT NULL
        ) STRICT;
      `);
    },
  },
  {
    version: 4,
    name: 'library_and_parse_jobs',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS books (
          id TEXT PRIMARY KEY,
          file_hash TEXT NOT NULL UNIQUE,
          title TEXT NOT NULL,
          original_filename TEXT NOT NULL,
          file_size_bytes INTEGER NOT NULL CHECK (file_size_bytes > 0),
          original_pdf_path TEXT NOT NULL CHECK (original_pdf_path LIKE 'books/%'),
          reading_mode TEXT NOT NULL DEFAULT 'cognitive'
            CHECK (reading_mode IN ('cognitive', 'reflective')),
          sub_genre TEXT NOT NULL DEFAULT 'undecided'
            CHECK (sub_genre IN ('biography', 'memoir', 'philosophy', 'literature', 'undecided')),
          allow_outbound_content INTEGER NOT NULL DEFAULT 1
            CHECK (allow_outbound_content IN (0, 1)),
          reading_goal TEXT,
          page_count INTEGER NOT NULL DEFAULT 0 CHECK (page_count >= 0),
          import_status TEXT NOT NULL DEFAULT 'uploading'
            CHECK (import_status IN ('uploading', 'parsing', 'parse_failed', 'parse_canceled', 'readable')),
          deleted_at TEXT,
          purge_after TEXT,
          purge_after_ms INTEGER,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;

        CREATE INDEX IF NOT EXISTS idx_books_active_updated
          ON books (deleted_at, updated_at);

        CREATE INDEX IF NOT EXISTS idx_books_purge_after
          ON books (purge_after_ms)
          WHERE deleted_at IS NOT NULL;

        CREATE TABLE IF NOT EXISTS book_pages (
          book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
          physical_page INTEGER NOT NULL CHECK (physical_page >= 1),
          layer_type TEXT NOT NULL CHECK (layer_type IN ('native', 'ocr')),
          printed_page TEXT NOT NULL,
          canonical_text TEXT NOT NULL,
          paragraphs_json TEXT NOT NULL,
          has_native_text INTEGER NOT NULL DEFAULT 0 CHECK (has_native_text IN (0, 1)),
          char_count INTEGER NOT NULL DEFAULT 0 CHECK (char_count >= 0),
          width REAL,
          height REAL,
          extracted_at TEXT NOT NULL,
          PRIMARY KEY (book_id, physical_page, layer_type)
        ) STRICT;

        CREATE TABLE IF NOT EXISTS book_chapters (
          id TEXT PRIMARY KEY,
          book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
          chapter_index INTEGER NOT NULL CHECK (chapter_index >= 0),
          title TEXT NOT NULL,
          level INTEGER NOT NULL DEFAULT 1 CHECK (level >= 1),
          start_physical_page INTEGER NOT NULL CHECK (start_physical_page >= 1),
          end_physical_page INTEGER NOT NULL CHECK (end_physical_page >= 1),
          start_printed_page TEXT NOT NULL,
          end_printed_page TEXT NOT NULL,
          source TEXT NOT NULL CHECK (source IN ('outline', 'heuristic', 'fallback')),
          confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
          created_at TEXT NOT NULL,
          UNIQUE (book_id, chapter_index)
        ) STRICT;

        CREATE INDEX IF NOT EXISTS idx_book_chapters_book
          ON book_chapters (book_id, chapter_index);

        CREATE TABLE IF NOT EXISTS async_jobs (
          id TEXT PRIMARY KEY,
          job_type TEXT NOT NULL DEFAULT 'pdf_parse'
            CHECK (job_type IN ('pdf_parse', 'ocr', 'prep', 'qc')),
          book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
          status TEXT NOT NULL
            CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'canceled', 'retrying')),
          stage TEXT NOT NULL
            CHECK (stage IN ('upload', 'parse', 'chapterize', 'prep', 'qc')),
          progress_percent INTEGER NOT NULL DEFAULT 0
            CHECK (progress_percent >= 0 AND progress_percent <= 100),
          processed_pages INTEGER NOT NULL DEFAULT 0 CHECK (processed_pages >= 0),
          total_pages INTEGER NOT NULL DEFAULT 0 CHECK (total_pages >= 0),
          attempt INTEGER NOT NULL DEFAULT 1 CHECK (attempt >= 1),
          error_code TEXT,
          error_message TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          started_at TEXT,
          finished_at TEXT
        ) STRICT;

        CREATE INDEX IF NOT EXISTS idx_async_jobs_book_created
          ON async_jobs (book_id, created_at);

        CREATE INDEX IF NOT EXISTS idx_async_jobs_status
          ON async_jobs (status);

        CREATE TABLE IF NOT EXISTS parse_checkpoints (
          job_id TEXT NOT NULL REFERENCES async_jobs(id) ON DELETE CASCADE,
          book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
          stage TEXT NOT NULL
            CHECK (stage IN ('upload', 'parse', 'chapterize', 'prep', 'qc')),
          item_key TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('completed', 'failed')),
          payload_json TEXT,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (book_id, stage, item_key)
        ) STRICT;

        CREATE INDEX IF NOT EXISTS idx_parse_checkpoints_job
          ON parse_checkpoints (job_id);
      `);
    },
  },
  {
    version: 5,
    name: 'ocr_wordbox_layers',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS ocr_settings (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
          engine TEXT NOT NULL DEFAULT 'paddleocr'
            CHECK (engine IN ('paddleocr')),
          model TEXT NOT NULL DEFAULT 'PP-OCRv6'
            CHECK (model IN ('PP-OCRv6', 'PaddleOCR-VL-1.6')),
          base_url TEXT NOT NULL DEFAULT 'https://paddleocr.aistudio-app.com',
          api_key_encrypted TEXT,
          api_key_masked TEXT,
          dpi INTEGER NOT NULL DEFAULT 200 CHECK (dpi >= 72 AND dpi <= 600),
          poll_interval_ms INTEGER NOT NULL DEFAULT 1000
            CHECK (poll_interval_ms >= 20 AND poll_interval_ms <= 60000),
          timeout_ms INTEGER NOT NULL DEFAULT 120000
            CHECK (timeout_ms >= 100 AND timeout_ms <= 600000),
          updated_at TEXT NOT NULL
        ) STRICT;

        CREATE TABLE IF NOT EXISTS book_page_word_boxes (
          book_id TEXT NOT NULL,
          physical_page INTEGER NOT NULL CHECK (physical_page >= 1),
          layer_type TEXT NOT NULL CHECK (layer_type IN ('ocr')),
          word_boxes_json TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (book_id, physical_page, layer_type),
          FOREIGN KEY (book_id, physical_page, layer_type)
            REFERENCES book_pages (book_id, physical_page, layer_type)
            ON DELETE CASCADE
        ) STRICT;

        CREATE TABLE IF NOT EXISTS ocr_job_targets (
          job_id TEXT PRIMARY KEY REFERENCES async_jobs(id) ON DELETE CASCADE,
          book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
          target_pages_json TEXT NOT NULL,
          created_at TEXT NOT NULL
        ) STRICT;

        CREATE INDEX IF NOT EXISTS idx_ocr_job_targets_book
          ON ocr_job_targets (book_id);
      `);
    },
  },
  {
    version: 6,
    name: 'acp_providers',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS acp_provider_configs (
          provider_id TEXT PRIMARY KEY REFERENCES model_providers(id) ON DELETE CASCADE,
          driver TEXT NOT NULL CHECK (driver IN ('agy', 'gemini-cli', 'custom-acp')),
          command TEXT NOT NULL,
          args_json TEXT NOT NULL DEFAULT '[]',
          auth_home TEXT NOT NULL,
          auth_status TEXT NOT NULL DEFAULT 'logged_out'
            CHECK (auth_status IN ('logged_out', 'logging_in', 'logged_in', 'expired')),
          account_label TEXT,
          env_encrypted TEXT,
          env_keys_json TEXT NOT NULL DEFAULT '[]',
          env_hash TEXT NOT NULL DEFAULT '',
          pure_chat INTEGER NOT NULL DEFAULT 1 CHECK (pure_chat IN (0, 1)),
          idle_timeout_ms INTEGER NOT NULL DEFAULT 900000 CHECK (idle_timeout_ms >= 1000),
          updated_at TEXT NOT NULL
        ) STRICT;

        CREATE INDEX IF NOT EXISTS idx_acp_provider_configs_driver
          ON acp_provider_configs (driver);
      `);
    },
  },
  {
    version: 7,
    name: 'unified_notes_and_anchors',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS notes (
          id TEXT PRIMARY KEY,
          book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
          type TEXT NOT NULL CHECK (type IN ('margin', 'insight')),
          body TEXT NOT NULL DEFAULT '',
          category TEXT CHECK (
            category IS NULL OR category IN ('thought', 'question', 'disagree', 'connection')
          ),
          anchor_kind TEXT NOT NULL CHECK (anchor_kind IN ('quote', 'chapter', 'book')),
          physical_page INTEGER,
          printed_page TEXT,
          layer_type TEXT CHECK (layer_type IS NULL OR layer_type IN ('native', 'ocr')),
          start_offset INTEGER,
          end_offset INTEGER,
          quote TEXT,
          context_before TEXT,
          context_after TEXT,
          chapter_id TEXT REFERENCES book_chapters(id) ON DELETE SET NULL,
          anchor_status TEXT NOT NULL DEFAULT 'anchored'
            CHECK (anchor_status IN ('anchored', 'needs_reanchor')),
          deleted_at TEXT,
          undo_token TEXT,
          undo_expires_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          CHECK (
            anchor_kind != 'quote' OR (
              physical_page IS NOT NULL AND physical_page >= 1 AND
              printed_page IS NOT NULL AND
              layer_type IS NOT NULL AND
              start_offset IS NOT NULL AND start_offset >= 0 AND
              end_offset IS NOT NULL AND end_offset > start_offset AND
              quote IS NOT NULL AND length(quote) >= 1
            )
          )
        ) STRICT;

        CREATE INDEX IF NOT EXISTS idx_notes_book_page_offset
          ON notes (book_id, physical_page, start_offset)
          WHERE deleted_at IS NULL;

        CREATE INDEX IF NOT EXISTS idx_notes_book_chapter
          ON notes (book_id, chapter_id)
          WHERE deleted_at IS NULL;

        CREATE INDEX IF NOT EXISTS idx_notes_undo_expires_at
          ON notes (undo_expires_at)
          WHERE deleted_at IS NOT NULL;
      `);
    },
  },
  {
    version: 8,
    name: 'p1_cognitive_foundation',
    up(db, appliedAt = new Date().toISOString()) {
      db.exec(`
        ALTER TABLE books ADD COLUMN source_language TEXT NOT NULL DEFAULT 'zh' CHECK (source_language IN ('zh','en','other'));
        ALTER TABLE books ADD COLUMN qa_language TEXT NOT NULL DEFAULT 'zh' CHECK (qa_language IN ('zh','book'));
        ALTER TABLE books ADD COLUMN prep_status TEXT NOT NULL DEFAULT 'not_started' CHECK (prep_status IN ('not_started','queued','running','partial','completed','failed'));
        ALTER TABLE books ADD COLUMN prep_denominator_locked INTEGER NOT NULL DEFAULT 0 CHECK (prep_denominator_locked IN (0,1));
        ALTER TABLE books ADD COLUMN active_l2_denominator INTEGER NOT NULL DEFAULT 0 CHECK (active_l2_denominator >= 0);
        ALTER TABLE runtime_settings ADD COLUMN allow_answer_paste INTEGER NOT NULL DEFAULT 0 CHECK (allow_answer_paste IN (0,1));
        ALTER TABLE runtime_settings ADD COLUMN target_retention REAL NOT NULL DEFAULT 0.8 CHECK (target_retention BETWEEN 0.75 AND 0.9);
        ALTER TABLE runtime_settings ADD COLUMN timezone TEXT NOT NULL DEFAULT 'UTC';

        CREATE TABLE tier_model_defaults (
          tier TEXT PRIMARY KEY CHECK (tier IN ('fast','standard','deep','vision')),
          catalog_model_id TEXT REFERENCES model_catalog(id) ON DELETE SET NULL,
          explicit_binding INTEGER NOT NULL DEFAULT 0 CHECK (explicit_binding IN (0, 1)),
          bound_model_id_snapshot TEXT NULL,
          reasoning_level TEXT CHECK (reasoning_level IN ('low','medium','high','max')),
          updated_at TEXT NOT NULL,
          CHECK ((explicit_binding = 0 AND catalog_model_id IS NULL AND bound_model_id_snapshot IS NULL)
            OR (explicit_binding = 1 AND bound_model_id_snapshot IS NOT NULL
              AND (catalog_model_id IS NULL OR catalog_model_id = bound_model_id_snapshot)))
        ) STRICT;

        CREATE TABLE chapter_prep_states (
          chapter_id TEXT PRIMARY KEY REFERENCES book_chapters(id) ON DELETE CASCADE,
          book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
          status TEXT NOT NULL DEFAULT 'not_started' CHECK (status IN ('not_started','queued','extracting','clustering','qc','ready','partial_available','needs_ocr','failed')),
          prompt_version TEXT,
          qa_language_used TEXT CHECK (qa_language_used IN ('zh','book')),
          total_clusters INTEGER NOT NULL DEFAULT 0 CHECK (total_clusters >= 0),
          usable_clusters INTEGER NOT NULL DEFAULT 0 CHECK (usable_clusters >= 0),
          total_objects INTEGER NOT NULL DEFAULT 0 CHECK (total_objects >= 0),
          error_code TEXT, error_message TEXT, prepared_at TEXT, updated_at TEXT NOT NULL
        ) STRICT;
        CREATE INDEX idx_chapter_prep_states_status ON chapter_prep_states (book_id, status);

        CREATE TABLE reading_units (
          id TEXT PRIMARY KEY,
          book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
          chapter_id TEXT NOT NULL REFERENCES book_chapters(id) ON DELETE CASCADE,
          unit_index INTEGER NOT NULL CHECK (unit_index >= 0), title TEXT,
          start_anchor_json TEXT NOT NULL, end_anchor_json TEXT NOT NULL,
          start_physical_page INTEGER NOT NULL CHECK (start_physical_page >= 1),
          end_physical_page INTEGER NOT NULL CHECK (end_physical_page >= 1),
          char_count INTEGER NOT NULL DEFAULT 0 CHECK (char_count >= 0),
          created_at TEXT NOT NULL, UNIQUE (chapter_id, unit_index)
        ) STRICT;
        CREATE INDEX idx_reading_units_page ON reading_units (book_id, start_physical_page);

        CREATE TABLE knowledge_objects (
          id TEXT PRIMARY KEY,
          book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
          chapter_id TEXT REFERENCES book_chapters(id) ON DELETE SET NULL,
          chapter_seq INTEGER NOT NULL DEFAULT 0 CHECK (chapter_seq >= 0),
          object_type TEXT NOT NULL CHECK (object_type IN ('claim','concept','relation')),
          statement TEXT NOT NULL, anchors_json TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'candidate' CHECK (status IN ('candidate','judged','scheduled','paused_quota','disabled')),
          importance INTEGER NOT NULL DEFAULT 3 CHECK (importance BETWEEN 1 AND 5),
          is_orphaned INTEGER NOT NULL DEFAULT 0 CHECK (is_orphaned IN (0,1)),
          state_version INTEGER NOT NULL DEFAULT 1 CHECK (state_version >= 1),
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        ) STRICT;
        CREATE INDEX idx_knowledge_objects_chapter ON knowledge_objects (book_id, chapter_id, chapter_seq);
        CREATE INDEX idx_knowledge_objects_status ON knowledge_objects (book_id, status);
        CREATE INDEX idx_knowledge_objects_orphaned ON knowledge_objects (book_id, is_orphaned);

        CREATE TABLE knowledge_edges (
          id TEXT PRIMARY KEY,
          book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
          layer TEXT NOT NULL CHECK (layer IN ('l1','l2')),
          source_id TEXT NOT NULL, target_id TEXT NOT NULL, edge_type TEXT NOT NULL,
          evidence_anchor_json TEXT NOT NULL, created_at TEXT NOT NULL,
          CHECK ((layer = 'l1' AND edge_type IN ('problem_answer','premise_conclusion','parallel','rebuttal'))
              OR (layer = 'l2' AND edge_type IN ('support','causal','example','contrast','dependency','parallel')))
        ) STRICT;
        CREATE INDEX idx_knowledge_edges_source ON knowledge_edges (book_id, layer, source_id);

        CREATE TABLE argument_clusters (
          id TEXT PRIMARY KEY,
          book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
          chapter_id TEXT NOT NULL REFERENCES book_chapters(id) ON DELETE CASCADE,
          cluster_seq INTEGER NOT NULL CHECK (cluster_seq >= 0), claim TEXT NOT NULL,
          anchors_json TEXT NOT NULL, unit_ids_json TEXT NOT NULL,
          child_object_ids_json TEXT NOT NULL, child_snapshots_json TEXT NOT NULL,
          importance INTEGER NOT NULL DEFAULT 3 CHECK (importance BETWEEN 1 AND 5),
          stale INTEGER NOT NULL DEFAULT 0 CHECK (stale IN (0,1)),
          is_orphaned INTEGER NOT NULL DEFAULT 0 CHECK (is_orphaned IN (0,1)),
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        ) STRICT;
        CREATE INDEX idx_argument_clusters_chapter ON argument_clusters (book_id, chapter_id, cluster_seq);
        CREATE INDEX idx_argument_clusters_stale ON argument_clusters (book_id, stale);

        CREATE TABLE questions (
          id TEXT PRIMARY KEY,
          book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
          chapter_id TEXT NOT NULL REFERENCES book_chapters(id) ON DELETE CASCADE,
          cluster_id TEXT REFERENCES argument_clusters(id) ON DELETE SET NULL,
          question_type TEXT NOT NULL CHECK (question_type IN ('pre_reading','cluster_checkpoint','single_checkpoint','causal','relation','application','variant')),
          stem TEXT NOT NULL, answer_points_json TEXT NOT NULL,
          coverage_object_ids_json TEXT NOT NULL, evidence_anchors_json TEXT NOT NULL,
          question_version INTEGER NOT NULL DEFAULT 1 CHECK (question_version >= 1),
          qc_status TEXT NOT NULL DEFAULT 'passed' CHECK (qc_status IN ('passed','rejected')),
          qc_reason TEXT, used_count INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0), created_at TEXT NOT NULL
        ) STRICT;
        CREATE INDEX idx_questions_chapter ON questions (book_id, chapter_id, question_type);
        CREATE INDEX idx_questions_cluster ON questions (cluster_id);

        CREATE TABLE review_items (
          id TEXT PRIMARY KEY,
          book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
          knowledge_object_id TEXT NOT NULL UNIQUE REFERENCES knowledge_objects(id) ON DELETE CASCADE,
          fsrs_state_json TEXT NOT NULL, baseline_before_today_json TEXT, last_judged_local_day TEXT, due_at TEXT NOT NULL,
          last_verdict TEXT CHECK (last_verdict IN ('hit','partial','missed')),
          last_rating TEXT CHECK (last_rating IN ('again','hard','good','easy')),
          consecutive_easy INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_easy >= 0),
          is_stabilized INTEGER NOT NULL DEFAULT 0 CHECK (is_stabilized IN (0,1)),
          state_version INTEGER NOT NULL DEFAULT 1 CHECK (state_version >= 1),
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        ) STRICT;
        CREATE INDEX idx_review_items_due ON review_items (book_id, due_at);

        CREATE TABLE review_logs (
          id TEXT PRIMARY KEY,
          book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
          review_item_id TEXT NOT NULL REFERENCES review_items(id) ON DELETE CASCADE,
          learning_event_id TEXT,
          rating TEXT NOT NULL CHECK (rating IN ('again','hard','good','easy')),
          rating_source TEXT NOT NULL CHECK (rating_source IN ('model_default','user_confirmed','user_downgraded','user_self_rated')),
          scheduler_before_json TEXT NOT NULL, scheduler_after_json TEXT NOT NULL,
          local_day TEXT NOT NULL, reviewed_at TEXT NOT NULL
        ) STRICT;
        CREATE INDEX idx_review_logs_reviewed ON review_logs (review_item_id, reviewed_at);

        CREATE TABLE learning_sessions (
          id TEXT PRIMARY KEY,
          book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
          chapter_id TEXT REFERENCES book_chapters(id) ON DELETE SET NULL,
          mode TEXT NOT NULL DEFAULT 'cognitive' CHECK (mode IN ('cognitive','reflective')),
          stage TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','closed')),
          resume_payload_json TEXT, started_at TEXT NOT NULL, updated_at TEXT NOT NULL, closed_at TEXT
        ) STRICT;
        CREATE INDEX idx_learning_sessions_status ON learning_sessions (book_id, status, updated_at);

        CREATE TABLE learning_events (
          id TEXT PRIMARY KEY,
          session_id TEXT REFERENCES learning_sessions(id) ON DELETE SET NULL,
          book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
          chapter_id TEXT REFERENCES book_chapters(id) ON DELETE SET NULL,
          cluster_id TEXT REFERENCES argument_clusters(id) ON DELETE SET NULL,
          object_ids_json TEXT NOT NULL,
          event_type TEXT NOT NULL CHECK (event_type IN ('pre_reading','checkpoint','post_free_recall','post_explain','post_apply','post_reclaim','review','variant')),
          trigger_reason TEXT NOT NULL CHECK (trigger_reason IN ('cluster_end','due','manual')),
          question_id TEXT, question_snapshot_json TEXT NOT NULL, question_version INTEGER NOT NULL DEFAULT 1,
          answer_text TEXT NOT NULL DEFAULT '', answer_mode TEXT NOT NULL DEFAULT 'free_text',
          hint_level TEXT NOT NULL DEFAULT 'none' CHECK (hint_level IN ('none','direction','keywords','half_answer','full_answer')),
          hint_trace_json TEXT NOT NULL DEFAULT '[]', point_judgments_json TEXT NOT NULL DEFAULT '[]',
          explicit_exclusions_json TEXT NOT NULL DEFAULT '[]',
          model_suggested_rating TEXT CHECK (model_suggested_rating IN ('again','hard','good','easy')),
          final_rating TEXT CHECK (final_rating IN ('again','hard','good','easy')),
          rating_source TEXT CHECK (rating_source IN ('model_default','user_confirmed','user_downgraded','user_self_rated')),
          scheduler_before_json TEXT, scheduler_after_json TEXT,
          state_write INTEGER NOT NULL DEFAULT 0 CHECK (state_write IN (0,1)),
          pending_draft_json TEXT, confirmed_at TEXT, request_id TEXT UNIQUE, payload_hash TEXT,
          started_at TEXT NOT NULL, submitted_at TEXT, elapsed_ms INTEGER NOT NULL DEFAULT 0 CHECK (elapsed_ms >= 0),
          local_day TEXT NOT NULL, tz_offset INTEGER NOT NULL DEFAULT 0,
          supersedes TEXT, superseded_by TEXT, merge_reason TEXT, created_at TEXT NOT NULL
        ) STRICT;
        CREATE INDEX idx_learning_events_chapter ON learning_events (book_id, chapter_id, created_at);
        CREATE INDEX idx_learning_events_session ON learning_events (session_id, created_at);
        CREATE INDEX idx_learning_events_type ON learning_events (book_id, event_type, created_at);

        CREATE TABLE reading_progress (
          book_id TEXT PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
          current_physical_page INTEGER NOT NULL DEFAULT 1 CHECK (current_physical_page >= 1),
          current_chapter_id TEXT REFERENCES book_chapters(id) ON DELETE SET NULL,
          current_unit_id TEXT REFERENCES reading_units(id) ON DELETE SET NULL,
          last_stage TEXT NOT NULL DEFAULT 'reading', scroll_ratio REAL NOT NULL DEFAULT 0,
          zoom REAL NOT NULL DEFAULT 1, chapter_states_json TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL
        ) STRICT;
      `);
      db.prepare(
        'INSERT OR IGNORE INTO runtime_settings (id, updated_at) VALUES (1, ?)',
      ).run(appliedAt);
      db.prepare(
        `INSERT INTO tier_model_defaults (tier, reasoning_level, updated_at) VALUES
          ('fast','low',?), ('standard','medium',?), ('deep','high',?), ('vision',NULL,?)`,
      ).run(appliedAt, appliedAt, appliedAt, appliedAt);
    },
  },
  {
    version: 9,
    name: 'p2_reflective_notes_retrieval_chat',
    up(db, appliedAt = new Date().toISOString()) {
      db.exec(`
        ALTER TABLE runtime_settings ADD COLUMN allow_ai_read_notes INTEGER NOT NULL DEFAULT 0 CHECK (allow_ai_read_notes IN (0, 1));
        ALTER TABLE runtime_settings ADD COLUMN auto_classify_notes INTEGER NOT NULL DEFAULT 1 CHECK (auto_classify_notes IN (0, 1));
        ALTER TABLE runtime_settings ADD COLUMN research_enhanced_mode INTEGER NOT NULL DEFAULT 0 CHECK (research_enhanced_mode IN (0, 1));
        ALTER TABLE books ADD COLUMN entry_card_dismissed INTEGER NOT NULL DEFAULT 0 CHECK (entry_card_dismissed IN (0, 1));
        ALTER TABLE books ADD COLUMN entry_card_cache_json TEXT;
        ALTER TABLE notes ADD COLUMN category_source TEXT CHECK (category_source IS NULL OR category_source IN ('manual', 'ai'));
        ALTER TABLE notes ADD COLUMN last_ai_body_snapshot TEXT;
        ALTER TABLE notes ADD COLUMN last_ai_processed_at TEXT;
        ALTER TABLE reading_progress ADD COLUMN pause_point_json TEXT;
        ALTER TABLE chapter_prep_states ADD COLUMN prep_mode TEXT NOT NULL DEFAULT 'full' CHECK (prep_mode IN ('full', 'structure_only'));

        CREATE TABLE note_ai_drafts (note_id TEXT PRIMARY KEY REFERENCES notes(id) ON DELETE CASCADE, book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE, category TEXT NOT NULL CHECK (category IN ('question', 'disagree')), title TEXT NOT NULL, summary TEXT NOT NULL, citations_json TEXT NOT NULL DEFAULT '[]', model_display_name TEXT, vision_used INTEGER NOT NULL DEFAULT 0 CHECK (vision_used IN (0, 1)), created_at TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;
        CREATE INDEX idx_note_ai_drafts_book_updated ON note_ai_drafts (book_id, updated_at);
        CREATE TABLE book_chunks (id TEXT PRIMARY KEY, book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE, chapter_id TEXT REFERENCES book_chapters(id) ON DELETE SET NULL, physical_page INTEGER NOT NULL CHECK (physical_page >= 1), printed_page TEXT NOT NULL, layer_type TEXT NOT NULL CHECK (layer_type IN ('native', 'ocr')), chunk_index INTEGER NOT NULL CHECK (chunk_index >= 0), start_offset INTEGER NOT NULL CHECK (start_offset >= 0), end_offset INTEGER NOT NULL CHECK (end_offset > start_offset), text TEXT NOT NULL, content_hash TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE (book_id, physical_page, layer_type, chunk_index)) STRICT;
        CREATE INDEX idx_book_chunks_location ON book_chunks (book_id, chapter_id, physical_page);
        CREATE TABLE embedding_settings (id INTEGER PRIMARY KEY CHECK (id = 1), enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)), preset TEXT NOT NULL DEFAULT 'zhipu-embedding-3' CHECK (preset IN ('zhipu-embedding-3', 'custom')), base_url TEXT NOT NULL DEFAULT 'https://open.bigmodel.cn/api/paas/v4', model_id TEXT NOT NULL DEFAULT 'embedding-3', dimensions INTEGER NOT NULL DEFAULT 1024 CHECK (dimensions >= 64 AND dimensions <= 8192), api_key_encrypted TEXT, api_key_masked TEXT, is_local INTEGER NOT NULL DEFAULT 0 CHECK (is_local IN (0, 1)), updated_at TEXT NOT NULL) STRICT;
        CREATE TABLE embedding_index_state (id INTEGER PRIMARY KEY CHECK (id = 1), status TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'running', 'completed', 'failed')), config_fingerprint TEXT NOT NULL DEFAULT '', indexed_chunks INTEGER NOT NULL DEFAULT 0 CHECK (indexed_chunks >= 0), total_chunks INTEGER NOT NULL DEFAULT 0 CHECK (total_chunks >= 0), indexed_notes INTEGER NOT NULL DEFAULT 0 CHECK (indexed_notes >= 0), total_notes INTEGER NOT NULL DEFAULT 0 CHECK (total_notes >= 0), last_error TEXT, updated_at TEXT NOT NULL) STRICT;
        CREATE TABLE chunk_embeddings (chunk_id TEXT PRIMARY KEY REFERENCES book_chunks(id) ON DELETE CASCADE, book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE, config_fingerprint TEXT NOT NULL, dimensions INTEGER NOT NULL CHECK (dimensions > 0), content_hash TEXT NOT NULL, vector BLOB NOT NULL, updated_at TEXT NOT NULL) STRICT;
        CREATE INDEX idx_chunk_embeddings_config ON chunk_embeddings (book_id, config_fingerprint);
        CREATE TABLE note_embeddings (note_id TEXT PRIMARY KEY REFERENCES notes(id) ON DELETE CASCADE, book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE, config_fingerprint TEXT NOT NULL, dimensions INTEGER NOT NULL CHECK (dimensions > 0), content_hash TEXT NOT NULL, includes_quote INTEGER NOT NULL DEFAULT 0 CHECK (includes_quote IN (0, 1)), vector BLOB NOT NULL, updated_at TEXT NOT NULL) STRICT;
        CREATE INDEX idx_note_embeddings_config ON note_embeddings (book_id, config_fingerprint);
        CREATE TABLE web_search_providers (id TEXT PRIMARY KEY, preset TEXT NOT NULL CHECK (preset IN ('exa', 'deepseek-search', 'custom')), display_name TEXT NOT NULL, base_url TEXT NOT NULL, api_key_encrypted TEXT, api_key_masked TEXT, auth_header TEXT, auth_prefix TEXT, http_method TEXT NOT NULL DEFAULT 'POST' CHECK (http_method IN ('GET', 'POST')), enable_fetch INTEGER NOT NULL DEFAULT 0 CHECK (enable_fetch IN (0, 1)), enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)), is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)), sort_order INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;
        CREATE INDEX idx_web_search_providers_enabled ON web_search_providers (enabled, is_default, sort_order);
        CREATE TABLE chat_threads (id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('free_chat', 'selection_query', 'reflective_dialogue')), book_id TEXT REFERENCES books(id) ON DELETE CASCADE, chapter_id TEXT REFERENCES book_chapters(id) ON DELETE SET NULL, title TEXT NOT NULL, scope TEXT NOT NULL DEFAULT 'library' CHECK (scope IN ('book', 'library')), model_id TEXT, reasoning_level TEXT CHECK (reasoning_level IS NULL OR reasoning_level IN ('low', 'medium', 'high', 'max')), locked INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0, 1)), opening_trace_json TEXT, selection_context_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;
        CREATE INDEX idx_chat_threads_book_kind_updated ON chat_threads (book_id, kind, updated_at DESC);
        CREATE INDEX idx_chat_threads_updated ON chat_threads (updated_at DESC);
        CREATE TABLE chat_messages (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE, role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')), content TEXT NOT NULL, citations_json TEXT NOT NULL DEFAULT '[]', jump_cards_json TEXT NOT NULL DEFAULT '[]', web_sources_json TEXT NOT NULL DEFAULT '[]', model_meta_json TEXT, request_id TEXT UNIQUE, created_at TEXT NOT NULL) STRICT;
        CREATE INDEX idx_chat_messages_thread_created ON chat_messages (thread_id, created_at ASC);
        CREATE VIRTUAL TABLE IF NOT EXISTS book_chunks_fts USING fts5(chunk_id UNINDEXED, book_id UNINDEXED, tokens, tokenize='unicode61');
        CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(note_id UNINDEXED, book_id UNINDEXED, body_tokens, quote_tokens, tokenize='unicode61');
      `);
      db.prepare(
        'INSERT INTO embedding_settings (id, updated_at) VALUES (1, ?)',
      ).run(appliedAt);
      db.prepare(
        'INSERT INTO embedding_index_state (id, updated_at) VALUES (1, ?)',
      ).run(appliedAt);
    },
  },
  {
    version: 10,
    name: 'friendly_model_capability_sources',
    up(db) {
      db.exec(`
        CREATE TEMP TABLE tier_model_bindings AS
          SELECT tier, catalog_model_id FROM tier_model_defaults;
        CREATE TABLE model_catalog_next (
          id TEXT PRIMARY KEY,
          provider_id TEXT NOT NULL REFERENCES model_providers(id) ON DELETE CASCADE,
          model_id TEXT NOT NULL,
          display_name TEXT NOT NULL,
          protocol TEXT CHECK (protocol IS NULL OR protocol IN (
            'openai-chat', 'openai-responses', 'anthropic-messages', 'gemini'
          )),
          tier TEXT NOT NULL DEFAULT 'standard' CHECK (tier IN ('fast', 'standard', 'deep', 'vision')),
          context_window INTEGER NOT NULL CHECK (context_window > 0),
          max_output INTEGER NOT NULL CHECK (max_output > 0),
          input_modalities_json TEXT NOT NULL,
          reasoning_levels_json TEXT NOT NULL,
          capability_source TEXT NOT NULL DEFAULT 'default' CHECK (
            capability_source IN ('manual', 'synced', 'default', 'known', 'user-confirmed')
          ),
          unit_price_json TEXT,
          enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
          sort_order INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (provider_id, model_id)
        ) STRICT;
        INSERT INTO model_catalog_next SELECT * FROM model_catalog;
        DROP TABLE model_catalog;
        ALTER TABLE model_catalog_next RENAME TO model_catalog;
        CREATE INDEX idx_model_catalog_provider_sort
          ON model_catalog (provider_id, sort_order, created_at);
        CREATE INDEX idx_model_catalog_model_id
          ON model_catalog (model_id, enabled, sort_order);
        UPDATE tier_model_defaults SET catalog_model_id = (
          SELECT catalog_model_id FROM tier_model_bindings
          WHERE tier_model_bindings.tier = tier_model_defaults.tier
        );
        DROP TABLE tier_model_bindings;
      `);
    },
  },
  {
    version: 11,
    name: 'p3_review',
    up(db) {
      db.exec(`
        ALTER TABLE review_items ADD COLUMN admitted_local_day TEXT;
        ALTER TABLE review_items ADD COLUMN first_reviewed_at TEXT;
        ALTER TABLE review_items ADD COLUMN baseline_easy INTEGER NOT NULL DEFAULT 0 CHECK (baseline_easy >= 0);
        CREATE INDEX idx_review_admission ON review_items(admitted_local_day);
        CREATE TABLE review_sessions (
          id TEXT PRIMARY KEY,
          started_at TEXT NOT NULL, updated_at TEXT NOT NULL, closed_at TEXT
        ) STRICT;
        -- Keep all book content (including resumable drafts) on cascading events.
        ALTER TABLE learning_events ADD COLUMN review_session_id TEXT REFERENCES review_sessions(id) ON DELETE SET NULL;
        ALTER TABLE learning_events ADD COLUMN review_lease_token TEXT;
        CREATE INDEX idx_review_session_events ON learning_events(review_session_id, created_at)
          WHERE review_session_id IS NOT NULL;

        CREATE TABLE review_leases (
          object_id TEXT PRIMARY KEY REFERENCES knowledge_objects(id) ON DELETE CASCADE,
          book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
          session_id TEXT NOT NULL REFERENCES review_sessions(id) ON DELETE CASCADE,
          token TEXT NOT NULL, expires_at TEXT NOT NULL,
          state_version INTEGER NOT NULL CHECK (state_version >= 1),
          item_version INTEGER NOT NULL CHECK (item_version >= 1)
        ) STRICT;
        CREATE INDEX idx_review_lease_expiry ON review_leases(expires_at);
        CREATE INDEX idx_review_lease_holder ON review_leases(session_id, token);

        CREATE TABLE review_reservations (
          book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
          object_id TEXT NOT NULL REFERENCES knowledge_objects(id) ON DELETE CASCADE,
          local_day TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('new','total')),
          session_id TEXT NOT NULL REFERENCES review_sessions(id),
          token TEXT NOT NULL, consumed_at TEXT,
          PRIMARY KEY(local_day, kind, object_id)
        ) STRICT;
        CREATE INDEX idx_review_reservation_token ON review_reservations(token);

        CREATE TABLE review_deferrals (
          book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
          object_id TEXT NOT NULL REFERENCES knowledge_objects(id) ON DELETE CASCADE,
          local_day TEXT NOT NULL, PRIMARY KEY(local_day, object_id)
        ) STRICT;
      `);
    },
  },
  {
    version: 12,
    name: 'expand_reasoning_levels_and_ocr_models',
    up(db) {
      db.exec(`
        CREATE TABLE tier_model_defaults_next (
          tier TEXT PRIMARY KEY CHECK (tier IN ('fast','standard','deep','vision')),
          catalog_model_id TEXT REFERENCES model_catalog(id) ON DELETE SET NULL,
          explicit_binding INTEGER NOT NULL DEFAULT 0 CHECK (explicit_binding IN (0, 1)),
          bound_model_id_snapshot TEXT NULL,
          reasoning_level TEXT CHECK (reasoning_level IN ('minimum','minimal','low','medium','high','xhigh','max')),
          updated_at TEXT NOT NULL,
          CHECK ((explicit_binding = 0 AND catalog_model_id IS NULL AND bound_model_id_snapshot IS NULL)
            OR (explicit_binding = 1 AND bound_model_id_snapshot IS NOT NULL
              AND (catalog_model_id IS NULL OR catalog_model_id = bound_model_id_snapshot)))
        ) STRICT;
        INSERT INTO tier_model_defaults_next SELECT * FROM tier_model_defaults;
        DROP TABLE tier_model_defaults;
        ALTER TABLE tier_model_defaults_next RENAME TO tier_model_defaults;

        -- Preserve rowids for chat ordering and replay when timestamps tie.
        CREATE TABLE chat_threads_next (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL CHECK (kind IN ('free_chat', 'selection_query', 'reflective_dialogue')),
          book_id TEXT REFERENCES books(id) ON DELETE CASCADE,
          chapter_id TEXT REFERENCES book_chapters(id) ON DELETE SET NULL,
          title TEXT NOT NULL,
          scope TEXT NOT NULL DEFAULT 'library' CHECK (scope IN ('book', 'library')),
          model_id TEXT,
          reasoning_level TEXT CHECK (reasoning_level IS NULL OR reasoning_level IN ('minimum','minimal','low','medium','high','xhigh','max')),
          locked INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0, 1)),
          opening_trace_json TEXT,
          selection_context_json TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;
        INSERT INTO chat_threads_next (rowid, id, kind, book_id, chapter_id, title, scope, model_id,
          reasoning_level, locked, opening_trace_json, selection_context_json, created_at, updated_at)
          SELECT rowid, * FROM chat_threads;

        -- Copy messages before dropping the parent to avoid cascading deletes.
        CREATE TABLE chat_messages_next (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL REFERENCES chat_threads_next(id) ON DELETE CASCADE,
          role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
          content TEXT NOT NULL,
          citations_json TEXT NOT NULL DEFAULT '[]',
          jump_cards_json TEXT NOT NULL DEFAULT '[]',
          web_sources_json TEXT NOT NULL DEFAULT '[]',
          model_meta_json TEXT,
          request_id TEXT UNIQUE,
          created_at TEXT NOT NULL
        ) STRICT;
        INSERT INTO chat_messages_next (rowid, id, thread_id, role, content, citations_json,
          jump_cards_json, web_sources_json, model_meta_json, request_id, created_at)
          SELECT rowid, * FROM chat_messages;
        DROP TABLE chat_messages;
        DROP TABLE chat_threads;
        ALTER TABLE chat_threads_next RENAME TO chat_threads;
        ALTER TABLE chat_messages_next RENAME TO chat_messages;
        CREATE INDEX idx_chat_threads_book_kind_updated ON chat_threads (book_id, kind, updated_at DESC);
        CREATE INDEX idx_chat_threads_updated ON chat_threads (updated_at DESC);
        CREATE INDEX idx_chat_messages_thread_created ON chat_messages (thread_id, created_at ASC);

        CREATE TABLE ocr_settings_next (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
          engine TEXT NOT NULL DEFAULT 'paddleocr'
            CHECK (engine IN ('paddleocr')),
          model TEXT NOT NULL DEFAULT 'PP-OCRv6'
            CHECK (model IN ('PP-OCRv6', 'PaddleOCR-VL-1.8')),
          base_url TEXT NOT NULL DEFAULT 'https://paddleocr.aistudio-app.com',
          api_key_encrypted TEXT,
          api_key_masked TEXT,
          dpi INTEGER NOT NULL DEFAULT 200 CHECK (dpi >= 72 AND dpi <= 600),
          poll_interval_ms INTEGER NOT NULL DEFAULT 1000
            CHECK (poll_interval_ms >= 20 AND poll_interval_ms <= 60000),
          timeout_ms INTEGER NOT NULL DEFAULT 120000
            CHECK (timeout_ms >= 100 AND timeout_ms <= 600000),
          updated_at TEXT NOT NULL
        ) STRICT;
        INSERT INTO ocr_settings_next
          SELECT id, enabled, engine,
            CASE model WHEN 'PaddleOCR-VL-1.6' THEN 'PaddleOCR-VL-1.8' ELSE model END,
            base_url, api_key_encrypted, api_key_masked, dpi, poll_interval_ms, timeout_ms, updated_at
          FROM ocr_settings;
        DROP TABLE ocr_settings;
        ALTER TABLE ocr_settings_next RENAME TO ocr_settings;
      `);
    },
  },
  {
    version: 13,
    name: 'prep_timeout_and_reasoning_settings',
    up(db) {
      db.exec(`
        ALTER TABLE runtime_settings ADD COLUMN prep_idle_timeout_seconds INTEGER NOT NULL DEFAULT ${DEFAULT_PREP_IDLE_TIMEOUT_SECONDS} CHECK (prep_idle_timeout_seconds BETWEEN ${PREP_IDLE_TIMEOUT_RANGE.min} AND ${PREP_IDLE_TIMEOUT_RANGE.max});
        ALTER TABLE runtime_settings ADD COLUMN prep_hard_timeout_seconds INTEGER NOT NULL DEFAULT ${DEFAULT_PREP_HARD_TIMEOUT_SECONDS} CHECK (prep_hard_timeout_seconds BETWEEN ${PREP_HARD_TIMEOUT_RANGE.min} AND ${PREP_HARD_TIMEOUT_RANGE.max});
        ALTER TABLE runtime_settings ADD COLUMN prep_reasoning_level TEXT NOT NULL DEFAULT 'medium' CHECK (prep_reasoning_level IN ('minimal', 'low', 'medium', 'high', 'xhigh', 'max'));
      `);
    },
  },
  {
    version: 14,
    name: 'section_kind_and_prep_ranges',
    up(db) {
      db.exec(`
        ALTER TABLE book_chapters ADD COLUMN section_kind TEXT NOT NULL DEFAULT 'content' CHECK (section_kind IN ('content', 'front_matter', 'back_matter', 'toc'));
        ALTER TABLE book_chapters ADD COLUMN kind_source TEXT NOT NULL DEFAULT 'rule' CHECK (kind_source IN ('rule', 'ai', 'user'));
        ALTER TABLE book_chapters ADD COLUMN kind_confidence REAL NOT NULL DEFAULT 0.5 CHECK (kind_confidence >= 0 AND kind_confidence <= 1);
        ALTER TABLE book_chapters ADD COLUMN kind_disagreement INTEGER NOT NULL DEFAULT 0 CHECK (kind_disagreement IN (0, 1));
        ALTER TABLE book_chapters ADD COLUMN prep_start_physical_page INTEGER CHECK (prep_start_physical_page IS NULL OR prep_start_physical_page >= 1);
        ALTER TABLE book_chapters ADD COLUMN prep_end_physical_page INTEGER CHECK (prep_end_physical_page IS NULL OR (prep_start_physical_page IS NOT NULL AND prep_end_physical_page IS NOT NULL AND prep_end_physical_page >= prep_start_physical_page));
      `);
      const chapterRows = db
        .prepare(
          `SELECT book_id, id, chapter_index, title, level, start_physical_page, end_physical_page, source
           FROM book_chapters ORDER BY book_id, chapter_index`,
        )
        .all() as Array<{
        readonly book_id: string;
        readonly id: string;
        readonly chapter_index: number;
        readonly title: string;
        readonly level: number;
        readonly start_physical_page: number;
        readonly end_physical_page: number;
        readonly source: ChapterSource;
      }>;
      if (chapterRows.length === 0) return;
      const selectPages = db.prepare(
        `SELECT physical_page, layer_type, has_native_text, canonical_text
         FROM book_pages WHERE book_id=? ORDER BY physical_page`,
      );
      const pagesFor = (bookId: string) => {
        const byPage = new Map<number, { native: string; ocr: string }>();
        for (const row of selectPages.iterate(bookId) as Iterable<{
          readonly physical_page: number;
          readonly layer_type: string;
          readonly has_native_text: number;
          readonly canonical_text: string;
        }>) {
          const entry = byPage.get(row.physical_page) ?? {
            native: '',
            ocr: '',
          };
          if (row.layer_type === 'native') {
            entry.native = row.has_native_text === 1 ? row.canonical_text : '';
          } else {
            entry.ocr = row.canonical_text;
          }
          byPage.set(row.physical_page, entry);
        }
        return [...byPage.entries()]
          .sort(([left], [right]) => left - right)
          .map(([physicalPage, text]) => ({
            physicalPage,
            canonicalText: text.native.trim() ? text.native : text.ocr,
          }));
      };
      const update = db.prepare(
        `UPDATE book_chapters
         SET prep_start_physical_page=?, prep_end_physical_page=?
         WHERE id=? AND book_id=?`,
      );
      let currentBook: string | null = null;
      let rows: typeof chapterRows = [];
      const flush = () => {
        if (currentBook === null || rows.length === 0) return;
        const ranges = computeChapterPrepRanges(
          rows.map((row) => ({
            chapterIndex: row.chapter_index,
            level: row.level,
            startPhysicalPage: row.start_physical_page,
            endPhysicalPage: row.end_physical_page,
            source: row.source,
          })),
          pagesFor(currentBook),
        );
        for (const row of rows) {
          const range = ranges.get(row.chapter_index);
          if (!range) continue;
          update.run(
            range.prepStartPhysicalPage,
            range.prepEndPhysicalPage,
            row.id,
            row.book_id,
          );
        }
      };
      for (const row of chapterRows) {
        if (row.book_id !== currentBook) {
          flush();
          currentBook = row.book_id;
          rows = [];
        }
        rows.push(row);
      }
      flush();
    },
  },
  {
    version: 15,
    name: 'acp_agy_only',
    up(db) {
      db.exec(`
        -- Purge historical non-'agy' ACP providers (gemini-cli, custom-acp) and any
        -- orphaned ACP-kind provider rows, clearing their catalog entries and tier
        -- binding references while keeping HTTP providers and 'agy' ACP providers
        -- completely intact. Managed credential/workspace directories for purged
        -- providers are pruned best-effort when the ACP provider store initializes.
        UPDATE tier_model_defaults
        SET catalog_model_id = NULL
        WHERE catalog_model_id IN (
          SELECT m.id FROM model_catalog m
          WHERE m.provider_id IN (
            SELECT c.provider_id FROM acp_provider_configs c WHERE c.driver <> 'agy'
            UNION
            SELECT p.id FROM model_providers p
            WHERE p.kind = 'acp' AND NOT EXISTS (
              SELECT 1 FROM acp_provider_configs c
              WHERE c.provider_id = p.id AND c.driver = 'agy'
            )
          )
        );

        DELETE FROM model_catalog
        WHERE provider_id IN (
          SELECT c.provider_id FROM acp_provider_configs c WHERE c.driver <> 'agy'
          UNION
          SELECT p.id FROM model_providers p
          WHERE p.kind = 'acp' AND NOT EXISTS (
            SELECT 1 FROM acp_provider_configs c
            WHERE c.provider_id = p.id AND c.driver = 'agy'
          )
        );

        DELETE FROM acp_provider_configs WHERE driver <> 'agy';

        DELETE FROM model_providers
        WHERE kind = 'acp'
          AND NOT EXISTS (
            SELECT 1 FROM acp_provider_configs c
            WHERE c.provider_id = model_providers.id AND c.driver = 'agy'
          );

        DROP TABLE IF EXISTS acp_provider_configs_next;
        CREATE TABLE acp_provider_configs_next (
          provider_id TEXT PRIMARY KEY REFERENCES model_providers(id) ON DELETE CASCADE,
          driver TEXT NOT NULL CHECK (driver IN ('agy')),
          command TEXT NOT NULL,
          args_json TEXT NOT NULL DEFAULT '[]',
          auth_home TEXT NOT NULL,
          auth_status TEXT NOT NULL DEFAULT 'logged_out'
            CHECK (auth_status IN ('logged_out', 'logging_in', 'logged_in', 'expired')),
          account_label TEXT,
          env_encrypted TEXT,
          env_keys_json TEXT NOT NULL DEFAULT '[]',
          env_hash TEXT NOT NULL DEFAULT '',
          pure_chat INTEGER NOT NULL DEFAULT 1 CHECK (pure_chat IN (0, 1)),
          idle_timeout_ms INTEGER NOT NULL DEFAULT 900000 CHECK (idle_timeout_ms >= 1000),
          updated_at TEXT NOT NULL
        ) STRICT;

        INSERT INTO acp_provider_configs_next (
          provider_id, driver, command, args_json, auth_home, auth_status,
          account_label, env_encrypted, env_keys_json, env_hash, pure_chat,
          idle_timeout_ms, updated_at
        )
        SELECT
          provider_id, driver, command, args_json, auth_home, auth_status,
          account_label, env_encrypted, env_keys_json, env_hash, pure_chat,
          idle_timeout_ms, updated_at
        FROM acp_provider_configs;

        DROP TABLE acp_provider_configs;
        ALTER TABLE acp_provider_configs_next RENAME TO acp_provider_configs;
        CREATE INDEX IF NOT EXISTS idx_acp_provider_configs_driver
          ON acp_provider_configs (driver);
      `);
    },
  },
  {
    version: 16,
    name: 'acp_provider_accounts',
    up(db, appliedAt = new Date().toISOString()) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS acp_provider_accounts (
          id TEXT PRIMARY KEY,
          provider_id TEXT NOT NULL REFERENCES acp_provider_configs(provider_id) ON DELETE CASCADE,
          nickname TEXT,
          account_label TEXT,
          auth_home TEXT NOT NULL,
          auth_status TEXT NOT NULL DEFAULT 'logged_out'
            CHECK (auth_status IN ('logged_out', 'logging_in', 'logged_in', 'expired')),
          is_active INTEGER NOT NULL DEFAULT 0 CHECK (is_active IN (0, 1)),
          usage_snapshot_json TEXT,
          usage_updated_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;

        CREATE UNIQUE INDEX IF NOT EXISTS idx_acp_provider_accounts_active
          ON acp_provider_accounts (provider_id)
          WHERE is_active = 1;

        CREATE INDEX IF NOT EXISTS idx_acp_provider_accounts_provider
          ON acp_provider_accounts (provider_id, created_at, id);
      `);

      interface LegacyAgyProviderRow {
        readonly id: string;
        readonly display_name: string;
        readonly enabled: number;
        readonly sort_order: number;
        readonly created_at: string;
        readonly auth_home: string;
        readonly auth_status: string;
        readonly account_label: string | null;
      }

      const legacyProviders = db
        .prepare(
          `SELECT
             p.id, p.display_name, p.enabled, p.sort_order, p.created_at,
             c.auth_home, c.auth_status, c.account_label
           FROM model_providers p
           INNER JOIN acp_provider_configs c ON c.provider_id = p.id
           WHERE p.kind = 'acp' AND c.driver = 'agy'
           ORDER BY
             CASE WHEN p.enabled = 1 AND c.auth_status = 'logged_in' THEN 0 ELSE 1 END ASC,
             CASE WHEN p.enabled = 1 THEN 0 ELSE 1 END ASC,
             p.sort_order ASC,
             p.created_at ASC,
             p.id ASC`,
        )
        .all() as unknown as LegacyAgyProviderRow[];

      if (legacyProviders.length === 0) {
        return;
      }

      const canonical = legacyProviders[0]!;
      const multipleLegacyProviders = legacyProviders.length > 1;
      const chosenActiveProvider =
        legacyProviders.find(
          (row) => row.enabled === 1 && row.auth_status === 'logged_in',
        ) ?? canonical;

      const findAccountById = db.prepare(
        'SELECT id FROM acp_provider_accounts WHERE id = ?',
      );
      const insertAccount = db.prepare(
        `INSERT INTO acp_provider_accounts (
           id, provider_id, nickname, account_label, auth_home, auth_status,
           is_active, usage_snapshot_json, usage_updated_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 0, NULL, NULL, ?, ?)`,
      );

      const accountIdByLegacyProvider = new Map<string, string>();
      for (const legacy of legacyProviders) {
        const baseId = `acct-${legacy.id}`;
        const existing = findAccountById.get(baseId) as
          { readonly id: string } | undefined;
        if (existing) {
          // Re-running v16 on an already-migrated database keeps existing rows.
          accountIdByLegacyProvider.set(legacy.id, existing.id);
          continue;
        }
        let accountId = baseId;
        let suffix = 2;
        while (findAccountById.get(accountId)) {
          accountId = `${baseId}-${suffix}`;
          suffix += 1;
        }
        const displayName = legacy.display_name.trim();
        const nickname =
          multipleLegacyProviders && displayName.length > 0
            ? displayName
            : null;
        insertAccount.run(
          accountId,
          canonical.id,
          nickname,
          legacy.account_label,
          legacy.auth_home,
          legacy.auth_status,
          appliedAt,
          appliedAt,
        );
        accountIdByLegacyProvider.set(legacy.id, accountId);
      }

      const existingActiveAccount = db
        .prepare(
          `SELECT id FROM acp_provider_accounts
           WHERE provider_id = ? AND is_active = 1 LIMIT 1`,
        )
        .get(canonical.id) as { readonly id: string } | undefined;
      const chosenActiveAccountId =
        accountIdByLegacyProvider.get(chosenActiveProvider.id) ?? null;
      if (!existingActiveAccount && chosenActiveAccountId !== null) {
        db.prepare(
          `UPDATE acp_provider_accounts
           SET is_active = 1, updated_at = ?
           WHERE id = ?`,
        ).run(appliedAt, chosenActiveAccountId);
      }

      interface CatalogRow {
        readonly id: string;
        readonly model_id: string;
        readonly display_name: string;
        readonly protocol: string | null;
        readonly tier: string;
        readonly context_window: number;
        readonly max_output: number;
        readonly input_modalities_json: string;
        readonly reasoning_levels_json: string;
        readonly capability_source: string;
        readonly unit_price_json: string | null;
        readonly enabled: number;
        readonly sort_order: number;
        readonly created_at: string;
        readonly updated_at: string;
      }

      const selectLegacyCatalog = db.prepare(
        `SELECT id, model_id, display_name, protocol, tier, context_window,
                max_output, input_modalities_json, reasoning_levels_json,
                capability_source, unit_price_json, enabled, sort_order,
                created_at, updated_at
         FROM model_catalog
         WHERE provider_id = ?
         ORDER BY sort_order ASC, created_at ASC, id ASC`,
      );
      const findCanonicalCatalogByModel = db.prepare(
        `SELECT id FROM model_catalog
         WHERE provider_id = ? AND model_id = ?`,
      );
      const findCatalogById = db.prepare(
        'SELECT id, provider_id, model_id FROM model_catalog WHERE id = ?',
      );
      const insertMovedCatalog = db.prepare(
        `INSERT INTO model_catalog (
           id, provider_id, model_id, display_name, protocol, tier,
           context_window, max_output, input_modalities_json,
           reasoning_levels_json, capability_source, unit_price_json,
           enabled, sort_order, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const updateTierRefs = db.prepare(
        `UPDATE tier_model_defaults
         SET catalog_model_id = CASE WHEN catalog_model_id = ? THEN ? ELSE catalog_model_id END,
             bound_model_id_snapshot = CASE WHEN bound_model_id_snapshot = ? THEN ? ELSE bound_model_id_snapshot END,
             updated_at = ?
         WHERE catalog_model_id = ? OR bound_model_id_snapshot = ?`,
      );
      const updateChatThreadRefs = db.prepare(
        'UPDATE chat_threads SET model_id = ? WHERE model_id = ?',
      );
      const updateUsageLogModelRefs = db.prepare(
        'UPDATE model_usage_logs SET model_id = ? WHERE model_id = ?',
      );
      const updateUsageLogProviderOnly = db.prepare(
        'UPDATE model_usage_logs SET provider_id = ? WHERE provider_id = ?',
      );
      const deleteCatalogRow = db.prepare(
        'DELETE FROM model_catalog WHERE id = ? AND provider_id = ?',
      );

      for (const legacy of legacyProviders) {
        if (legacy.id === canonical.id) {
          continue;
        }
        const legacyCatalogRows = selectLegacyCatalog.all(
          legacy.id,
        ) as unknown as CatalogRow[];
        for (const catalogRow of legacyCatalogRows) {
          const canonicalMatch = findCanonicalCatalogByModel.get(
            canonical.id,
            catalogRow.model_id,
          ) as { readonly id: string } | undefined;
          let targetCatalogId: string;
          if (canonicalMatch) {
            targetCatalogId = canonicalMatch.id;
          } else {
            const baseId = `${canonical.id}/${catalogRow.model_id}`;
            let candidateId = baseId;
            let suffix = 2;
            while (true) {
              const existingById = findCatalogById.get(candidateId) as
                | {
                    readonly id: string;
                    readonly provider_id: string;
                    readonly model_id: string;
                  }
                | undefined;
              if (!existingById) {
                break;
              }
              if (
                existingById.provider_id === canonical.id &&
                existingById.model_id === catalogRow.model_id
              ) {
                break;
              }
              candidateId = `${baseId}~${legacy.id}${suffix > 2 ? `-${suffix}` : ''}`;
              suffix += 1;
            }
            targetCatalogId = candidateId;
            const existingById = findCatalogById.get(candidateId) as
              { readonly id: string } | undefined;
            if (!existingById) {
              insertMovedCatalog.run(
                candidateId,
                canonical.id,
                catalogRow.model_id,
                catalogRow.display_name,
                catalogRow.protocol,
                catalogRow.tier,
                catalogRow.context_window,
                catalogRow.max_output,
                catalogRow.input_modalities_json,
                catalogRow.reasoning_levels_json,
                catalogRow.capability_source,
                catalogRow.unit_price_json,
                catalogRow.enabled,
                catalogRow.sort_order,
                catalogRow.created_at,
                catalogRow.updated_at,
              );
            }
          }
          updateTierRefs.run(
            catalogRow.id,
            targetCatalogId,
            catalogRow.id,
            targetCatalogId,
            appliedAt,
            catalogRow.id,
            catalogRow.id,
          );
          updateChatThreadRefs.run(targetCatalogId, catalogRow.id);
          updateUsageLogModelRefs.run(targetCatalogId, catalogRow.id);
          deleteCatalogRow.run(catalogRow.id, legacy.id);
        }
        updateUsageLogProviderOnly.run(canonical.id, legacy.id);
        db.prepare(
          'DELETE FROM acp_provider_configs WHERE provider_id = ?',
        ).run(legacy.id);
        db.prepare(
          "DELETE FROM model_providers WHERE id = ? AND kind = 'acp'",
        ).run(legacy.id);
      }

      const activeAccount = db
        .prepare(
          `SELECT auth_home, auth_status, account_label
           FROM acp_provider_accounts
           WHERE provider_id = ? AND is_active = 1
           LIMIT 1`,
        )
        .get(canonical.id) as
        | {
            readonly auth_home: string;
            readonly auth_status: string;
            readonly account_label: string | null;
          }
        | undefined;
      if (activeAccount) {
        db.prepare(
          `UPDATE acp_provider_configs
           SET auth_home = ?, auth_status = ?, account_label = ?, updated_at = ?
           WHERE provider_id = ?
             AND (
               auth_home IS NOT ?
               OR auth_status IS NOT ?
               OR account_label IS NOT ?
             )`,
        ).run(
          activeAccount.auth_home,
          activeAccount.auth_status,
          activeAccount.account_label,
          appliedAt,
          canonical.id,
          activeAccount.auth_home,
          activeAccount.auth_status,
          activeAccount.account_label,
        );
      }
    },
  },
  {
    version: 17,
    name: 'streaming_thought',
    up(db) {
      db.exec(`
        ALTER TABLE chat_messages ADD COLUMN thought TEXT;
        ALTER TABLE learning_events ADD COLUMN thought TEXT;
      `);
    },
  },
  {
    version: 18,
    name: 'checkpoint_threads_and_messages',
    up(db) {
      db.exec(`
        CREATE TABLE checkpoint_threads (
          id TEXT PRIMARY KEY,
          book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
          chapter_id TEXT NOT NULL REFERENCES book_chapters(id) ON DELETE CASCADE,
          question_id TEXT NOT NULL,
          seq INTEGER NOT NULL CHECK (seq >= 1),
          title TEXT NOT NULL,
          parent_thread_id TEXT REFERENCES checkpoint_threads(id) ON DELETE SET NULL,
          forked_before_message_id TEXT,
          active_event_id TEXT,
          is_confirmed INTEGER NOT NULL DEFAULT 0 CHECK (is_confirmed IN (0, 1)),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;

        CREATE INDEX idx_checkpoint_threads_question
          ON checkpoint_threads (book_id, chapter_id, question_id, seq);

        CREATE TABLE checkpoint_messages (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL REFERENCES checkpoint_threads(id) ON DELETE CASCADE,
          book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
          role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
          intent TEXT NOT NULL CHECK (intent IN ('answer', 'followup', 'supplement_regrade', 'grade_feedback', 'tutor_reply')),
          content TEXT NOT NULL,
          thought TEXT,
          evidence_anchors_json TEXT NOT NULL DEFAULT '[]',
          learning_event_id TEXT,
          model_meta_json TEXT,
          request_id TEXT UNIQUE,
          created_at TEXT NOT NULL
        ) STRICT;

        CREATE INDEX idx_checkpoint_messages_thread
          ON checkpoint_messages (thread_id, created_at, id);
      `);
      const history = db
        .prepare(
          `SELECT e.id, e.book_id, e.question_id,
             COALESCE(e.chapter_id, q.chapter_id) AS chapter_id,
             e.answer_mode, e.answer_text, e.thought, e.pending_draft_json,
             e.point_judgments_json, e.confirmed_at, e.created_at,
             e.started_at, e.submitted_at
           FROM learning_events e
           LEFT JOIN questions q ON q.id = e.question_id AND q.book_id = e.book_id
           WHERE e.event_type = 'checkpoint'
             AND e.question_id IS NOT NULL
             AND COALESCE(e.chapter_id, q.chapter_id) IS NOT NULL
             AND (
               TRIM(e.answer_text) <> ''
               OR (
                 e.answer_mode NOT IN ('skipped', 'rescued')
                 AND (e.pending_draft_json IS NOT NULL OR e.confirmed_at IS NOT NULL)
               )
             )
           ORDER BY e.created_at ASC, e.rowid ASC`,
        )
        .all() as Array<{
        id: string;
        book_id: string;
        question_id: string;
        chapter_id: string;
        answer_mode: string;
        answer_text: string;
        thought: string | null;
        pending_draft_json: string | null;
        point_judgments_json: string;
        confirmed_at: string | null;
        created_at: string;
        started_at: string | null;
        submitted_at: string | null;
      }>;
      const insertThread = db.prepare(
        `INSERT OR IGNORE INTO checkpoint_threads (
           id, book_id, chapter_id, question_id, seq, title,
           parent_thread_id, forked_before_message_id, active_event_id,
           is_confirmed, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?)`,
      );
      const insertMessage = db.prepare(
        `INSERT OR IGNORE INTO checkpoint_messages (
           id, thread_id, book_id, role, intent, content, thought,
           evidence_anchors_json, learning_event_id, model_meta_json,
           request_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      );
      const parseJson = (value: string | null): unknown => {
        if (!value) return null;
        try {
          return JSON.parse(value) as unknown;
        } catch {
          return null;
        }
      };
      // A pre-v18 database can hold several checkpoint events for one
      // question; give each its own seq and title instead of colliding on 1.
      const questionSeq = new Map<string, number>();
      for (const event of history) {
        const threadId = `cp-thread-${event.id}`;
        const seqKey = `${event.book_id}\0${event.chapter_id}\0${event.question_id}`;
        const seq = (questionSeq.get(seqKey) ?? 0) + 1;
        questionSeq.set(seqKey, seq);
        const threadUpdatedAt =
          event.submitted_at ?? event.confirmed_at ?? event.created_at;
        const isConfirmed =
          !!event.confirmed_at &&
          event.answer_mode !== 'skipped' &&
          event.answer_mode !== 'rescued';
        insertThread.run(
          threadId,
          event.book_id,
          event.chapter_id,
          event.question_id,
          seq,
          `对话 ${seq}`,
          event.id,
          isConfirmed ? 1 : 0,
          event.created_at,
          threadUpdatedAt,
        );
        const messageAt =
          event.submitted_at ??
          event.confirmed_at ??
          event.started_at ??
          event.created_at;
        if (event.answer_text.trim().length > 0) {
          insertMessage.run(
            `cp-msg-${event.id}-1`,
            threadId,
            event.book_id,
            'user',
            'answer',
            event.answer_text,
            null,
            '[]',
            null,
            null,
            messageAt,
          );
        }
        const pending = parseJson(event.pending_draft_json) as {
          overallFeedback?: unknown;
          thought?: unknown;
          modelUsed?: unknown;
          providerName?: unknown;
          reasoningLevel?: unknown;
          pointJudgments?: unknown;
        } | null;
        const hasPendingVerdict =
          !!pending &&
          typeof pending === 'object' &&
          (typeof pending.overallFeedback === 'string' ||
            Array.isArray(pending.pointJudgments));
        const judgments = (parseJson(event.point_judgments_json) ??
          []) as Array<Record<string, unknown>>;
        const isGradedClosure =
          event.answer_mode === 'free_text' &&
          !!event.confirmed_at &&
          Array.isArray(judgments) &&
          judgments.length > 0;
        if (!hasPendingVerdict && !isGradedClosure && !event.thought) {
          continue;
        }
        if (
          !hasPendingVerdict &&
          !isGradedClosure &&
          event.answer_mode !== 'free_text'
        ) {
          continue;
        }
        let overallFeedback =
          hasPendingVerdict && typeof pending!.overallFeedback === 'string'
            ? pending!.overallFeedback
            : '';
        if (!overallFeedback && Array.isArray(judgments)) {
          overallFeedback = judgments
            .map((judgment) =>
              typeof judgment.explanation === 'string'
                ? judgment.explanation
                : typeof judgment.feedback === 'string'
                  ? judgment.feedback
                  : '',
            )
            .filter((entry) => entry.length > 0)
            .join('\n\n');
        }
        const pendingPoints = Array.isArray(pending?.pointJudgments)
          ? (pending!.pointJudgments as Array<Record<string, unknown>>)
          : [];
        const evidenceAnchors = pendingPoints.flatMap((point) =>
          Array.isArray(point.evidenceAnchors) ? point.evidenceAnchors : [],
        );
        const modelMeta =
          hasPendingVerdict &&
          typeof pending!.modelUsed === 'string' &&
          typeof pending!.providerName === 'string'
            ? {
                modelUsed: pending!.modelUsed,
                providerName: pending!.providerName,
                reasoningLevel:
                  typeof pending!.reasoningLevel === 'string'
                    ? pending!.reasoningLevel
                    : null,
              }
            : null;
        const thought =
          typeof event.thought === 'string'
            ? event.thought
            : hasPendingVerdict && typeof pending?.thought === 'string'
              ? pending!.thought
              : null;
        insertMessage.run(
          `cp-msg-${event.id}-2`,
          threadId,
          event.book_id,
          'assistant',
          'grade_feedback',
          overallFeedback,
          thought,
          JSON.stringify(evidenceAnchors),
          event.id,
          modelMeta ? JSON.stringify(modelMeta) : null,
          messageAt,
        );
      }
    },
  },
  {
    version: 19,
    name: 'prep_strategy_chapter_switch_and_usage_detail',
    up(db) {
      db.exec(`
        ALTER TABLE books
          ADD COLUMN prep_strategy TEXT NOT NULL DEFAULT 'progressive'
          CHECK (prep_strategy IN ('progressive', 'full_book'));

        ALTER TABLE book_chapters
          ADD COLUMN prep_enabled INTEGER NOT NULL DEFAULT 1
          CHECK (prep_enabled IN (0, 1));

        UPDATE book_chapters
           SET prep_enabled = CASE WHEN section_kind = 'content' THEN 1 ELSE 0 END;

        ALTER TABLE model_usage_logs ADD COLUMN book_id TEXT;
        ALTER TABLE model_usage_logs ADD COLUMN sub_task TEXT;
        ALTER TABLE model_usage_logs ADD COLUMN error_detail_redacted TEXT;

        CREATE INDEX IF NOT EXISTS idx_usage_logs_book_created
          ON model_usage_logs(book_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_usage_logs_task_created
          ON model_usage_logs(task_type, created_at);
      `);
    },
  },
  {
    version: 20,
    name: 'cognitive_archetype_review_freeze_and_graph_corrections',
    up(db) {
      // Q12A / D78a: learning_events.answer_mode 已存在且无 CHECK，本迁移不新增列、不加 CHECK；
      // answer_mode 值集由共享层与服务层校验，见 spec §3.1。
      db.exec(`
        ALTER TABLE books
          ADD COLUMN cognitive_archetype TEXT NOT NULL DEFAULT 'general'
          CHECK (cognitive_archetype IN ('system_tech', 'argument_history', 'methodology', 'conceptual_theory', 'general'));

        ALTER TABLE books
          ADD COLUMN archetype_confirmed INTEGER NOT NULL DEFAULT 0
          CHECK (archetype_confirmed IN (0, 1));

        ALTER TABLE chapter_prep_states ADD COLUMN pre_reading_map_json TEXT;

        ALTER TABLE learning_events ADD COLUMN takeaway_json TEXT;

        CREATE INDEX IF NOT EXISTS idx_learning_events_book_takeaway
          ON learning_events(book_id, event_type)
          WHERE takeaway_json IS NOT NULL;

        ALTER TABLE runtime_settings ADD COLUMN vacation_paused_at TEXT;
        ALTER TABLE runtime_settings ADD COLUMN backlog_soft_landing_until_day TEXT;
        ALTER TABLE review_items ADD COLUMN postponed_until_at TEXT;

        CREATE TABLE review_freeze_logs (
          id TEXT PRIMARY KEY,
          action_kind TEXT NOT NULL CHECK (action_kind IN ('pause_start', 'pause_resume', 'postpone_due')),
          scope TEXT NOT NULL CHECK (scope IN ('all', 'book')),
          book_id TEXT,
          shifted_days INTEGER NOT NULL DEFAULT 0 CHECK (shifted_days >= 0 AND shifted_days <= 365),
          affected_items INTEGER NOT NULL DEFAULT 0,
          note TEXT,
          created_at TEXT NOT NULL
        ) STRICT;

        CREATE TABLE graph_corrections (
          id TEXT PRIMARY KEY,
          book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
          action_type TEXT NOT NULL CHECK (action_type IN ('hide_node', 'merge_node', 'delete_edge')),
          target_layer TEXT NOT NULL CHECK (target_layer IN ('l1', 'l2')),
          target_id TEXT NOT NULL,
          secondary_id TEXT,
          anchor_fingerprint_json TEXT NOT NULL,
          statement_snapshot TEXT,
          payload_json TEXT NOT NULL,
          review_status TEXT NOT NULL DEFAULT 'applied'
            CHECK (review_status IN ('applied', 'needs_confirm', 'revoked')),
          revoked_at TEXT,
          created_at TEXT NOT NULL
        ) STRICT;

        CREATE INDEX idx_graph_corrections_book_active
          ON graph_corrections(book_id, action_type, review_status)
          WHERE revoked_at IS NULL;
      `);
    },
  },
  {
    version: 21,
    name: 'region_notes_quiz_workshop_and_book_syntheses',
    manageOwnTransaction: true,
    up(db, appliedAt = new Date().toISOString()) {
      if (db.isTransaction) {
        throw new Error(
          'CRITICAL_MIGRATION_ABORT: v21 must not enter inside an active transaction',
        );
      }

      db.exec('PRAGMA foreign_keys = OFF;');
      const fkOffRow = db.prepare('PRAGMA foreign_keys;').get() as
        { foreign_keys: number } | undefined;
      if (fkOffRow?.foreign_keys !== 0) {
        db.exec('PRAGMA foreign_keys = ON;');
        throw new Error(
          'CRITICAL_MIGRATION_ABORT: PRAGMA foreign_keys failed to turn OFF (active outer transaction detected)',
        );
      }
      db.exec('PRAGMA legacy_alter_table = OFF;');

      let failed = false;
      let migrationError: unknown;
      db.exec('BEGIN IMMEDIATE;');
      try {
        // 1. Capture and drop all persistent & TEMP triggers attached to notes.
        const persistentTriggers = db
          .prepare(
            "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'notes' AND sql IS NOT NULL",
          )
          .all() as Array<{ name: string; sql: string }>;
        for (const trigger of persistentTriggers) {
          db.exec(
            `DROP TRIGGER IF EXISTS main."${trigger.name.replaceAll('"', '""')}";`,
          );
        }
        const tempTriggers = db
          .prepare(
            "SELECT name FROM sqlite_temp_master WHERE type = 'trigger' AND tbl_name = 'notes'",
          )
          .all() as Array<{ name: string }>;
        for (const trigger of tempTriggers) {
          db.exec(
            `DROP TRIGGER IF EXISTS temp."${trigger.name.replaceAll('"', '""')}";`,
          );
        }

        // 2. Capture rowid invariants before rebuilding notes.
        const beforeStats = db
          .prepare(
            'SELECT COUNT(*) AS cnt, MIN(rowid) AS min_id, MAX(rowid) AS max_id, SUM(rowid) AS sum_id FROM notes',
          )
          .get() as {
          cnt: number;
          min_id: number | null;
          max_id: number | null;
          sum_id: number | null;
        };

        // 3. Build notes_v21 preserving every v20 column/constraint and expanding anchor_kind for 'region'.
        db.exec(`
          CREATE TABLE notes_v21 (
            id TEXT PRIMARY KEY,
            book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
            type TEXT NOT NULL CHECK (type IN ('margin', 'insight')),
            body TEXT NOT NULL DEFAULT '',
            category TEXT CHECK (
              category IS NULL OR category IN ('thought', 'question', 'disagree', 'connection')
            ),
            anchor_kind TEXT NOT NULL CHECK (anchor_kind IN ('quote', 'chapter', 'book', 'region')),
            physical_page INTEGER,
            printed_page TEXT,
            layer_type TEXT CHECK (layer_type IS NULL OR layer_type IN ('native', 'ocr')),
            start_offset INTEGER,
            end_offset INTEGER,
            quote TEXT,
            context_before TEXT,
            context_after TEXT,
            chapter_id TEXT REFERENCES book_chapters(id) ON DELETE SET NULL,
            anchor_status TEXT NOT NULL DEFAULT 'anchored'
              CHECK (anchor_status IN ('anchored', 'needs_reanchor')),
            deleted_at TEXT,
            undo_token TEXT,
            undo_expires_at TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            category_source TEXT CHECK (category_source IS NULL OR category_source IN ('manual', 'ai')),
            last_ai_body_snapshot TEXT,
            last_ai_processed_at TEXT,
            region_box_json TEXT,
            crop_image_path TEXT,
            client_request_id TEXT UNIQUE,
            CHECK (
              anchor_kind != 'quote' OR (
                physical_page IS NOT NULL AND physical_page >= 1 AND
                printed_page IS NOT NULL AND
                layer_type IS NOT NULL AND
                start_offset IS NOT NULL AND start_offset >= 0 AND
                end_offset IS NOT NULL AND end_offset > start_offset AND
                quote IS NOT NULL AND length(quote) >= 1
              )
            ),
            CHECK (
              anchor_kind != 'region' OR (
                physical_page IS NOT NULL AND physical_page >= 1 AND
                region_box_json IS NOT NULL
              )
            )
          ) STRICT;

          INSERT INTO notes_v21 (
            rowid, id, book_id, type, body, category, anchor_kind, physical_page,
            printed_page, layer_type, start_offset, end_offset, quote, context_before,
            context_after, chapter_id, anchor_status, deleted_at, undo_token,
            undo_expires_at, created_at, updated_at, category_source,
            last_ai_body_snapshot, last_ai_processed_at,
            region_box_json, crop_image_path, client_request_id
          )
          SELECT
            rowid, id, book_id, type, body, category, anchor_kind, physical_page,
            printed_page, layer_type, start_offset, end_offset, quote, context_before,
            context_after, chapter_id, anchor_status, deleted_at, undo_token,
            undo_expires_at, created_at, updated_at, category_source,
            last_ai_body_snapshot, last_ai_processed_at,
            NULL, NULL, NULL
          FROM notes;
        `);

        const afterStats = db
          .prepare(
            'SELECT COUNT(*) AS cnt, MIN(rowid) AS min_id, MAX(rowid) AS max_id, SUM(rowid) AS sum_id FROM notes_v21',
          )
          .get() as {
          cnt: number;
          min_id: number | null;
          max_id: number | null;
          sum_id: number | null;
        };
        if (
          afterStats.cnt !== beforeStats.cnt ||
          afterStats.min_id !== beforeStats.min_id ||
          afterStats.max_id !== beforeStats.max_id ||
          afterStats.sum_id !== beforeStats.sum_id
        ) {
          throw new Error(
            `CRITICAL_MIGRATION_ABORT: notes rowid stats mismatch (before=${JSON.stringify(beforeStats)}, after=${JSON.stringify(afterStats)})`,
          );
        }

        // 4. Swap table and restore the 3 persistent indexes + any persistent triggers.
        db.exec(`
          DROP TABLE notes;
          ALTER TABLE notes_v21 RENAME TO notes;

          CREATE INDEX IF NOT EXISTS idx_notes_book_page_offset
            ON notes (book_id, physical_page, start_offset)
            WHERE deleted_at IS NULL;

          CREATE INDEX IF NOT EXISTS idx_notes_book_chapter
            ON notes (book_id, chapter_id)
            WHERE deleted_at IS NULL;

          CREATE INDEX IF NOT EXISTS idx_notes_undo_expires_at
            ON notes (undo_expires_at)
            WHERE deleted_at IS NOT NULL;
        `);
        for (const trigger of persistentTriggers) {
          db.exec(trigger.sql);
        }

        // 5. Reconcile standalone notes_fts without touching its table DDL or tokenizer.
        const hasNotesFts = Boolean(
          db
            .prepare(
              "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'notes_fts'",
            )
            .get(),
        );
        if (hasNotesFts) {
          db.exec(
            'DELETE FROM notes_fts WHERE note_id NOT IN (SELECT id FROM notes WHERE deleted_at IS NULL);',
          );
          const missingNotes = db
            .prepare(
              `SELECT id, book_id, body, quote FROM notes
               WHERE deleted_at IS NULL AND id NOT IN (SELECT note_id FROM notes_fts)`,
            )
            .all() as Array<{
            id: string;
            book_id: string;
            body: string;
            quote: string | null;
          }>;
          if (missingNotes.length > 0) {
            const insertFts = db.prepare(
              'INSERT INTO notes_fts(note_id, book_id, body_tokens, quote_tokens) VALUES (?, ?, ?, ?)',
            );
            for (const note of missingNotes) {
              insertFts.run(
                note.id,
                note.book_id,
                tokenizeForFts(note.body),
                tokenizeForFts(note.quote ?? ''),
              );
            }
          }
          db.exec(
            "INSERT INTO notes_fts(notes_fts) VALUES('integrity-check');",
          );
        }

        // 6. Add Wave 3 columns and tables in the same transaction.
        db.exec(`
          ALTER TABLE books ADD COLUMN page_offset INTEGER;
          ALTER TABLE books ADD COLUMN crop_margins_json TEXT;

          ALTER TABLE runtime_settings
            ADD COLUMN interactive_idle_timeout_seconds INTEGER NOT NULL DEFAULT 90
            CHECK (interactive_idle_timeout_seconds BETWEEN 15 AND 600);

          CREATE TABLE book_syntheses (
            id TEXT PRIMARY KEY,
            book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
            scope_kind TEXT NOT NULL CHECK (scope_kind IN ('book', 'part')),
            part_chapter_id TEXT REFERENCES book_chapters(id) ON DELETE SET NULL,
            skeleton_json TEXT NOT NULL,
            bridge_attempt_text TEXT,
            bridge_feedback_md TEXT,
            bridge_thought TEXT,
            tension_items_json TEXT NOT NULL DEFAULT '[]',
            saved_note_id TEXT REFERENCES notes(id) ON DELETE SET NULL,
            status TEXT NOT NULL CHECK (status IN ('active', 'completed')),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          ) STRICT;

          CREATE INDEX idx_book_syntheses_book ON book_syntheses(book_id, updated_at DESC);

          CREATE TABLE quiz_sessions (
            id TEXT PRIMARY KEY,
            book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
            scope_kind TEXT NOT NULL CHECK (scope_kind IN ('read_chapters', 'selected_chapters', 'full_book', 'weak_and_questions')),
            allowed_chapter_ids_json TEXT NOT NULL,
            lenses_json TEXT NOT NULL,
            item_count INTEGER NOT NULL CHECK (item_count BETWEEN 1 AND 15),
            status TEXT NOT NULL CHECK (status IN ('generating', 'active', 'completed', 'failed')),
            error_message TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          ) STRICT;

          CREATE INDEX idx_quiz_sessions_book ON quiz_sessions(book_id, created_at DESC);

          CREATE TABLE quiz_items (
            id TEXT PRIMARY KEY,
            quiz_session_id TEXT NOT NULL REFERENCES quiz_sessions(id) ON DELETE CASCADE,
            book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
            item_index INTEGER NOT NULL,
            lens TEXT NOT NULL CHECK (lens IN (
              'fallacy_trap', 'boundary_failure', 'cross_chapter_bridge',
              'case_diagnosis', 'personal_clash', 'core_skeleton'
            )),
            target_object_ids_json TEXT NOT NULL,
            target_cluster_ids_json TEXT NOT NULL,
            source_note_id TEXT REFERENCES notes(id) ON DELETE SET NULL,
            stem_json TEXT NOT NULL,
            evidence_anchors_json TEXT NOT NULL,
            user_stance TEXT CHECK (user_stance IS NULL OR user_stance IN ('valid', 'flawed')),
            answer_text TEXT,
            feedback_md TEXT,
            thought TEXT,
            grounded_verdict TEXT CHECK (grounded_verdict IS NULL OR grounded_verdict IN ('strong', 'partial', 'missed')),
            reasoning_verdict TEXT CHECK (reasoning_verdict IS NULL OR reasoning_verdict IN ('coherent', 'flawed', 'unanswered')),
            jump_cards_json TEXT NOT NULL DEFAULT '[]',
            followup_messages_json TEXT NOT NULL DEFAULT '[]',
            fsrs_synced_at TEXT,
            saved_note_id TEXT REFERENCES notes(id) ON DELETE SET NULL,
            request_id TEXT UNIQUE,
            created_at TEXT NOT NULL,
            answered_at TEXT
          ) STRICT;

          CREATE INDEX idx_quiz_items_book_created ON quiz_items(book_id, created_at DESC);
        `);

        // 7. Verify whole-database FK integrity and record migration atomically.
        const fkViolations = db.prepare('PRAGMA foreign_key_check;').all();
        if (fkViolations.length > 0) {
          throw new Error(
            `Foreign key check failed after table rebuild: ${JSON.stringify(fkViolations.slice(0, 5))}`,
          );
        }

        db.exec(`
          CREATE TABLE IF NOT EXISTS schema_migrations (
            version INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            applied_at TEXT NOT NULL
          ) STRICT;
        `);
        db.prepare(
          'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
        ).run(21, 'region_notes_quiz_workshop_and_book_syntheses', appliedAt);
        db.exec('PRAGMA user_version = 21;');
        db.exec('COMMIT;');
      } catch (err) {
        failed = true;
        migrationError = err;
        if (db.isTransaction) {
          db.exec('ROLLBACK;');
        }
      } finally {
        db.exec('PRAGMA foreign_keys = ON;');
      }

      const fkOnRow = db.prepare('PRAGMA foreign_keys;').get() as
        { foreign_keys: number } | undefined;
      if (fkOnRow?.foreign_keys !== 1) {
        throw new Error(
          'CRITICAL_MIGRATION_ABORT: PRAGMA foreign_keys failed to restore ON',
        );
      }
      if (failed) {
        throw migrationError;
      }

      const hasNotesFtsAfterCommit = Boolean(
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'notes_fts'",
          )
          .get(),
      );
      if (hasNotesFtsAfterCommit) {
        reinstallNoteIndexTriggers(db);
      }
    },
  },
  {
    version: 22,
    name: 'epub_reflow_page_blocks_and_device_pairing',
    manageOwnTransaction: true,
    up(db, appliedAt = new Date().toISOString()) {
      if (db.isTransaction) {
        throw new Error(
          'CRITICAL_MIGRATION_ABORT: v22 must not enter inside an active transaction',
        );
      }

      db.exec('PRAGMA foreign_keys = OFF;');
      const fkOffRow = db.prepare('PRAGMA foreign_keys;').get() as
        { foreign_keys: number } | undefined;
      if (fkOffRow?.foreign_keys !== 0) {
        db.exec('PRAGMA foreign_keys = ON;');
        throw new Error(
          'CRITICAL_MIGRATION_ABORT: PRAGMA foreign_keys failed to turn OFF (active outer transaction detected)',
        );
      }
      db.exec('PRAGMA legacy_alter_table = OFF;');

      let failed = false;
      let migrationError: unknown;
      db.exec('BEGIN IMMEDIATE;');
      try {
        // 1. Capture and drop all persistent & TEMP triggers attached to async_jobs.
        const persistentTriggers = db
          .prepare(
            "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'async_jobs' AND sql IS NOT NULL",
          )
          .all() as Array<{ name: string; sql: string }>;
        for (const trigger of persistentTriggers) {
          db.exec(
            `DROP TRIGGER IF EXISTS main."${trigger.name.replaceAll('"', '""')}";`,
          );
        }
        const tempTriggers = db
          .prepare(
            "SELECT name FROM sqlite_temp_master WHERE type = 'trigger' AND tbl_name = 'async_jobs'",
          )
          .all() as Array<{ name: string }>;
        for (const trigger of tempTriggers) {
          db.exec(
            `DROP TRIGGER IF EXISTS temp."${trigger.name.replaceAll('"', '""')}";`,
          );
        }

        // 2. Capture rowid invariants before rebuilding async_jobs.
        const beforeStats = db
          .prepare(
            'SELECT COUNT(*) AS cnt, MIN(rowid) AS min_id, MAX(rowid) AS max_id, SUM(rowid) AS sum_id FROM async_jobs',
          )
          .get() as {
          cnt: number;
          min_id: number | null;
          max_id: number | null;
          sum_id: number | null;
        };

        // 3. Build async_jobs_v22 preserving every column/constraint and expanding job_type for 'epub_parse'.
        db.exec(`
          CREATE TABLE async_jobs_v22 (
            id TEXT PRIMARY KEY,
            job_type TEXT NOT NULL DEFAULT 'pdf_parse'
              CHECK (job_type IN ('pdf_parse', 'epub_parse', 'ocr', 'prep', 'qc')),
            book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
            status TEXT NOT NULL
              CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'canceled', 'retrying')),
            stage TEXT NOT NULL
              CHECK (stage IN ('upload', 'parse', 'chapterize', 'prep', 'qc')),
            progress_percent INTEGER NOT NULL DEFAULT 0
              CHECK (progress_percent >= 0 AND progress_percent <= 100),
            processed_pages INTEGER NOT NULL DEFAULT 0 CHECK (processed_pages >= 0),
            total_pages INTEGER NOT NULL DEFAULT 0 CHECK (total_pages >= 0),
            attempt INTEGER NOT NULL DEFAULT 1 CHECK (attempt >= 1),
            error_code TEXT,
            error_message TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            started_at TEXT,
            finished_at TEXT
          ) STRICT;

          INSERT INTO async_jobs_v22 (
            rowid, id, job_type, book_id, status, stage, progress_percent,
            processed_pages, total_pages, attempt, error_code, error_message,
            created_at, updated_at, started_at, finished_at
          )
          SELECT
            rowid, id, job_type, book_id, status, stage, progress_percent,
            processed_pages, total_pages, attempt, error_code, error_message,
            created_at, updated_at, started_at, finished_at
          FROM async_jobs;
        `);

        const afterStats = db
          .prepare(
            'SELECT COUNT(*) AS cnt, MIN(rowid) AS min_id, MAX(rowid) AS max_id, SUM(rowid) AS sum_id FROM async_jobs_v22',
          )
          .get() as {
          cnt: number;
          min_id: number | null;
          max_id: number | null;
          sum_id: number | null;
        };
        if (
          afterStats.cnt !== beforeStats.cnt ||
          afterStats.min_id !== beforeStats.min_id ||
          afterStats.max_id !== beforeStats.max_id ||
          afterStats.sum_id !== beforeStats.sum_id
        ) {
          throw new Error(
            `CRITICAL_MIGRATION_ABORT: async_jobs rowid stats mismatch (before=${JSON.stringify(beforeStats)}, after=${JSON.stringify(afterStats)})`,
          );
        }

        // 4. Swap table and restore indexes + persistent triggers.
        db.exec(`
          DROP TABLE async_jobs;
          ALTER TABLE async_jobs_v22 RENAME TO async_jobs;

          CREATE INDEX IF NOT EXISTS idx_async_jobs_book_created
            ON async_jobs (book_id, created_at);

          CREATE INDEX IF NOT EXISTS idx_async_jobs_status
            ON async_jobs (status);
        `);
        for (const trigger of persistentTriggers) {
          db.exec(trigger.sql);
        }

        // 5. Add Wave 4 columns and tables in the same transaction.
        db.exec(`
          ALTER TABLE books
            ADD COLUMN file_format TEXT NOT NULL DEFAULT 'pdf'
            CHECK (file_format IN ('pdf', 'epub'));

          ALTER TABLE books
            ADD COLUMN preferred_render_mode TEXT NOT NULL DEFAULT 'auto'
            CHECK (preferred_render_mode IN ('auto', 'canvas', 'reflow'));

          ALTER TABLE book_pages
            ADD COLUMN has_visual_figures INTEGER NOT NULL DEFAULT 0
            CHECK (has_visual_figures IN (0, 1));

          ALTER TABLE book_pages ADD COLUMN spine_item_id TEXT;

          CREATE TABLE book_page_blocks (
            book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
            physical_page INTEGER NOT NULL,
            layer_type TEXT NOT NULL CHECK (layer_type IN ('native', 'ocr')),
            has_stitched_next_prefix INTEGER NOT NULL DEFAULT 0 CHECK (has_stitched_next_prefix IN (0, 1)),
            skipped_head_end_offset INTEGER NOT NULL DEFAULT 0,
            blocks_json TEXT NOT NULL,
            schema_ver INTEGER NOT NULL DEFAULT 1,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (book_id, physical_page, layer_type)
          ) STRICT;

          CREATE TABLE book_media_assets (
            id TEXT PRIMARY KEY,
            book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
            asset_kind TEXT NOT NULL CHECK (asset_kind IN ('image', 'footnote')),
            logical_key TEXT NOT NULL,
            physical_page INTEGER NOT NULL,
            mime_type TEXT,
            derived_rel_path TEXT,
            alt_or_caption TEXT,
            footnote_text TEXT,
            width INTEGER,
            height INTEGER,
            created_at TEXT NOT NULL,
            UNIQUE (book_id, asset_kind, logical_key)
          ) STRICT;

          CREATE TABLE auth_pairing_tokens (
            id TEXT PRIMARY KEY,
            token_hash TEXT NOT NULL UNIQUE,
            target_origin TEXT NOT NULL,
            tls_mode TEXT NOT NULL CHECK (tls_mode IN ('external_https', 'local_ca_https', 'lan_http_online_only')),
            created_at TEXT NOT NULL,
            expires_at_ms INTEGER NOT NULL,
            consumed_at_ms INTEGER,
            consumed_session_id TEXT
          ) STRICT;
        `);

        // 6. Verify whole-database FK integrity and record migration atomically.
        const fkViolations = db.prepare('PRAGMA foreign_key_check;').all();
        if (fkViolations.length > 0) {
          throw new Error(
            `Foreign key check failed after table rebuild: ${JSON.stringify(fkViolations.slice(0, 5))}`,
          );
        }

        db.exec(`
          CREATE TABLE IF NOT EXISTS schema_migrations (
            version INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            applied_at TEXT NOT NULL
          ) STRICT;
        `);
        db.prepare(
          'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
        ).run(22, 'epub_reflow_page_blocks_and_device_pairing', appliedAt);
        db.exec('PRAGMA user_version = 22;');
        db.exec('COMMIT;');
      } catch (err) {
        failed = true;
        migrationError = err;
        if (db.isTransaction) {
          db.exec('ROLLBACK;');
        }
      } finally {
        db.exec('PRAGMA foreign_keys = ON;');
      }

      const fkOnRow = db.prepare('PRAGMA foreign_keys;').get() as
        { foreign_keys: number } | undefined;
      if (fkOnRow?.foreign_keys !== 1) {
        throw new Error(
          'CRITICAL_MIGRATION_ABORT: PRAGMA foreign_keys failed to restore ON',
        );
      }
      if (failed) {
        throw migrationError;
      }
    },
  },
  {
    version: 23,
    name: 'multi_ocr_settings_and_async_jobs_ocr_stage',
    manageOwnTransaction: true,
    up(db, appliedAt = new Date().toISOString()) {
      if (db.isTransaction) {
        throw new Error(
          'CRITICAL_MIGRATION_ABORT: v23 must not enter inside an active transaction',
        );
      }

      db.exec('PRAGMA foreign_keys = OFF;');
      const fkOffRow = db.prepare('PRAGMA foreign_keys;').get() as
        { foreign_keys: number } | undefined;
      if (fkOffRow?.foreign_keys !== 0) {
        db.exec('PRAGMA foreign_keys = ON;');
        throw new Error(
          'CRITICAL_MIGRATION_ABORT: PRAGMA foreign_keys failed to turn OFF (active outer transaction detected)',
        );
      }
      db.exec('PRAGMA legacy_alter_table = OFF;');

      let failed = false;
      let migrationError: unknown;
      db.exec('BEGIN IMMEDIATE;');
      try {
        // 1. Rebuild ocr_settings with multi-engine isolated columns while preserving legacy PaddleOCR columns.
        db.exec(`
          CREATE TABLE ocr_settings_v23 (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
            engine TEXT NOT NULL DEFAULT 'paddleocr'
              CHECK (engine IN ('local_ppocr', 'paddleocr', 'mineru', 'vision')),
            fallback_engine TEXT
              CHECK (fallback_engine IS NULL OR fallback_engine IN ('local_ppocr', 'paddleocr', 'mineru', 'vision')),
            model TEXT NOT NULL DEFAULT 'PP-OCRv6'
              CHECK (model IN ('PP-OCRv6', 'PaddleOCR-VL-1.8')),
            base_url TEXT NOT NULL DEFAULT 'https://paddleocr.aistudio-app.com',
            api_key_encrypted TEXT,
            api_key_masked TEXT,
            dpi INTEGER NOT NULL DEFAULT 200 CHECK (dpi >= 72 AND dpi <= 600),
            poll_interval_ms INTEGER NOT NULL DEFAULT 1000
              CHECK (poll_interval_ms >= 20 AND poll_interval_ms <= 60000),
            timeout_ms INTEGER NOT NULL DEFAULT 120000
              CHECK (timeout_ms >= 100 AND timeout_ms <= 600000),
            mineru_base_url TEXT NOT NULL DEFAULT 'https://mineru.net',
            mineru_api_key_encrypted TEXT,
            mineru_api_key_masked TEXT,
            mineru_model_version TEXT NOT NULL DEFAULT 'vlm',
            mineru_batch_size INTEGER NOT NULL DEFAULT 10
              CHECK (mineru_batch_size >= 1 AND mineru_batch_size <= 50),
            mineru_poll_interval_ms INTEGER NOT NULL DEFAULT 1000
              CHECK (mineru_poll_interval_ms >= 20 AND mineru_poll_interval_ms <= 60000),
            mineru_timeout_ms INTEGER NOT NULL DEFAULT 120000
              CHECK (mineru_timeout_ms >= 100 AND mineru_timeout_ms <= 600000),
            local_ppocr_tier TEXT NOT NULL DEFAULT 'small'
              CHECK (local_ppocr_tier IN ('small', 'medium')),
            local_ppocr_model_dir TEXT NOT NULL DEFAULT '',
            local_ppocr_mirror_url TEXT NOT NULL DEFAULT 'https://www.modelscope.cn/models',
            vision_model_id TEXT,
            vision_dpi INTEGER NOT NULL DEFAULT 150
              CHECK (vision_dpi >= 72 AND vision_dpi <= 600),
            vision_concurrency INTEGER NOT NULL DEFAULT 2
              CHECK (vision_concurrency >= 1 AND vision_concurrency <= 5),
            updated_at TEXT NOT NULL,
            CHECK (fallback_engine IS NULL OR fallback_engine != engine)
          ) STRICT;

          INSERT INTO ocr_settings_v23 (
            id, enabled, engine, model, base_url, api_key_encrypted, api_key_masked,
            dpi, poll_interval_ms, timeout_ms, updated_at
          )
          SELECT
            id, enabled, engine, model, base_url, api_key_encrypted, api_key_masked,
            dpi, poll_interval_ms, timeout_ms, updated_at
          FROM ocr_settings;

          DROP TABLE ocr_settings;
          ALTER TABLE ocr_settings_v23 RENAME TO ocr_settings;
        `);

        // 2. Capture and drop all persistent & TEMP triggers attached to async_jobs.
        const persistentTriggers = db
          .prepare(
            "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'async_jobs' AND sql IS NOT NULL",
          )
          .all() as Array<{ name: string; sql: string }>;
        for (const trigger of persistentTriggers) {
          db.exec(
            `DROP TRIGGER IF EXISTS main."${trigger.name.replaceAll('"', '""')}";`,
          );
        }
        const tempTriggers = db
          .prepare(
            "SELECT name FROM sqlite_temp_master WHERE type = 'trigger' AND tbl_name = 'async_jobs'",
          )
          .all() as Array<{ name: string }>;
        for (const trigger of tempTriggers) {
          db.exec(
            `DROP TRIGGER IF EXISTS temp."${trigger.name.replaceAll('"', '""')}";`,
          );
        }

        // 3. Capture rowid invariants before rebuilding async_jobs.
        const beforeStats = db
          .prepare(
            'SELECT COUNT(*) AS cnt, MIN(rowid) AS min_id, MAX(rowid) AS max_id, SUM(rowid) AS sum_id FROM async_jobs',
          )
          .get() as {
          cnt: number;
          min_id: number | null;
          max_id: number | null;
          sum_id: number | null;
        };

        // 4. Rebuild async_jobs to add 'ocr' stage and active/fallback/override OCR columns.
        db.exec(`
          CREATE TABLE async_jobs_v23 (
            id TEXT PRIMARY KEY,
            job_type TEXT NOT NULL DEFAULT 'pdf_parse'
              CHECK (job_type IN ('pdf_parse', 'epub_parse', 'ocr', 'prep', 'qc')),
            book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
            status TEXT NOT NULL
              CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'canceled', 'retrying')),
            stage TEXT NOT NULL
              CHECK (stage IN ('upload', 'parse', 'ocr', 'chapterize', 'prep', 'qc')),
            progress_percent INTEGER NOT NULL DEFAULT 0
              CHECK (progress_percent >= 0 AND progress_percent <= 100),
            processed_pages INTEGER NOT NULL DEFAULT 0 CHECK (processed_pages >= 0),
            total_pages INTEGER NOT NULL DEFAULT 0 CHECK (total_pages >= 0),
            attempt INTEGER NOT NULL DEFAULT 1 CHECK (attempt >= 1),
            error_code TEXT,
            error_message TEXT,
            ocr_engine TEXT
              CHECK (ocr_engine IS NULL OR ocr_engine IN ('local_ppocr', 'paddleocr', 'mineru', 'vision')),
            ocr_fallback_from TEXT
              CHECK (ocr_fallback_from IS NULL OR ocr_fallback_from IN ('local_ppocr', 'paddleocr', 'mineru', 'vision')),
            ocr_engine_override TEXT
              CHECK (ocr_engine_override IS NULL OR ocr_engine_override IN ('local_ppocr', 'paddleocr', 'mineru', 'vision')),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            started_at TEXT,
            finished_at TEXT
          ) STRICT;

          INSERT INTO async_jobs_v23 (
            rowid, id, job_type, book_id, status, stage, progress_percent,
            processed_pages, total_pages, attempt, error_code, error_message,
            created_at, updated_at, started_at, finished_at
          )
          SELECT
            rowid, id, job_type, book_id, status, stage, progress_percent,
            processed_pages, total_pages, attempt, error_code, error_message,
            created_at, updated_at, started_at, finished_at
          FROM async_jobs;
        `);

        const afterStats = db
          .prepare(
            'SELECT COUNT(*) AS cnt, MIN(rowid) AS min_id, MAX(rowid) AS max_id, SUM(rowid) AS sum_id FROM async_jobs_v23',
          )
          .get() as {
          cnt: number;
          min_id: number | null;
          max_id: number | null;
          sum_id: number | null;
        };
        if (
          afterStats.cnt !== beforeStats.cnt ||
          afterStats.min_id !== beforeStats.min_id ||
          afterStats.max_id !== beforeStats.max_id ||
          afterStats.sum_id !== beforeStats.sum_id
        ) {
          throw new Error(
            `CRITICAL_MIGRATION_ABORT: async_jobs rowid stats mismatch (before=${JSON.stringify(beforeStats)}, after=${JSON.stringify(afterStats)})`,
          );
        }

        // 5. Swap table and restore indexes + persistent triggers.
        db.exec(`
          DROP TABLE async_jobs;
          ALTER TABLE async_jobs_v23 RENAME TO async_jobs;

          CREATE INDEX IF NOT EXISTS idx_async_jobs_book_created
            ON async_jobs (book_id, created_at);

          CREATE INDEX IF NOT EXISTS idx_async_jobs_status
            ON async_jobs (status);
        `);
        for (const trigger of persistentTriggers) {
          db.exec(trigger.sql);
        }

        // 6. Verify whole-database FK integrity and record migration atomically.
        const fkViolations = db.prepare('PRAGMA foreign_key_check;').all();
        if (fkViolations.length > 0) {
          throw new Error(
            `Foreign key check failed after v23 table rebuild: ${JSON.stringify(fkViolations.slice(0, 5))}`,
          );
        }

        db.exec(`
          CREATE TABLE IF NOT EXISTS schema_migrations (
            version INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            applied_at TEXT NOT NULL
          ) STRICT;
        `);
        db.prepare(
          'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
        ).run(23, 'multi_ocr_settings_and_async_jobs_ocr_stage', appliedAt);
        db.exec('PRAGMA user_version = 23;');
        db.exec('COMMIT;');
      } catch (err) {
        failed = true;
        migrationError = err;
        if (db.isTransaction) {
          db.exec('ROLLBACK;');
        }
      } finally {
        db.exec('PRAGMA foreign_keys = ON;');
      }

      const fkOnRow = db.prepare('PRAGMA foreign_keys;').get() as
        { foreign_keys: number } | undefined;
      if (fkOnRow?.foreign_keys !== 1) {
        throw new Error(
          'CRITICAL_MIGRATION_ABORT: PRAGMA foreign_keys failed to restore ON',
        );
      }
      if (failed) {
        throw migrationError;
      }
    },
  },
  {
    version: 24,
    name: 'companion_dialogue_threads_and_messages',
    up(db) {
      db.exec(`
        CREATE TABLE companion_threads (
          id TEXT PRIMARY KEY,
          book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
          title TEXT NOT NULL,
          parent_thread_id TEXT REFERENCES companion_threads(id) ON DELETE SET NULL,
          forked_before_message_id TEXT,
          cursor_chapter_id TEXT REFERENCES book_chapters(id) ON DELETE SET NULL,
          cursor_cluster_id TEXT REFERENCES argument_clusters(id) ON DELETE SET NULL,
          cursor_unit_id TEXT REFERENCES reading_units(id) ON DELETE SET NULL,
          cursor_phase TEXT NOT NULL CHECK (cursor_phase IN ('chapter_opening','jump_in_intro','beat_predict','beat_reading','beat_debrief','cluster_challenge','cluster_confirm','chapter_closing','chapter_done')),
          track_mode TEXT NOT NULL DEFAULT 'read_guided' CHECK (track_mode IN ('read_guided','coach_explain')),
          temp_track_override TEXT CHECK (temp_track_override IS NULL OR temp_track_override IN ('coach_explain')),
          intensity TEXT NOT NULL DEFAULT 'standard' CHECK (intensity IN ('standard','light')),
          active_hint_level TEXT NOT NULL DEFAULT 'none' CHECK (active_hint_level IN ('none','direction','keywords','half_answer','full_answer')),
          milestone_digests_json TEXT NOT NULL DEFAULT '[]',
          pending_confirm_event_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;

        CREATE TABLE companion_messages (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL REFERENCES companion_threads(id) ON DELETE CASCADE,
          seq INTEGER NOT NULL,
          role TEXT NOT NULL CHECK (role IN ('user','assistant')),
          kind TEXT NOT NULL CHECK (kind IN ('opening','jump_in','reading_task','prediction','debrief','challenge','hint','interjection_q','interjection_a','confirm_card','closing','transition','coach_turn')),
          content TEXT NOT NULL,
          thought TEXT,
          structured_payload_json TEXT,
          cursor_snapshot_json TEXT,
          learning_event_id TEXT,
          request_id TEXT UNIQUE,
          model_meta_json TEXT,
          created_at TEXT NOT NULL
        ) STRICT;

        CREATE INDEX idx_companion_threads_book
          ON companion_threads (book_id, updated_at);

        CREATE UNIQUE INDEX idx_companion_messages_thread_seq
          ON companion_messages (thread_id, seq);

        CREATE INDEX idx_knowledge_edges_target
          ON knowledge_edges (book_id, layer, target_id);
      `);
    },
  },
  {
    version: 25,
    name: 'chapter_prep_companion_lesson',
    up(db) {
      db.exec(
        'ALTER TABLE chapter_prep_states ADD COLUMN companion_lesson_json TEXT;',
      );
    },
  },
];
