/** daily_update 的类型与常量（无运行时依赖，避免循环 import）。 */

export type StageName =
  | "calendar"
  | "daily"
  | "auction"
  | "pools"
  | "index"
  | "fund"
  | "derived"
  | "minute"
  | "lhb"
  | "ref";

export const STAGE_ORDER: readonly StageName[] = [
  "calendar",
  "daily",
  "auction",
  "pools",
  "index",
  "fund",
  "derived",
  "minute",
  "lhb",
  "ref",
];

export const ALL_STAGES: readonly StageName[] = STAGE_ORDER;

/** 默认每日维护核心阶段（不含 17:05 的 lhb；lhb 需显式传 --stages lhb 或 all） */
export const DEFAULT_STAGES: readonly StageName[] = [
  "calendar",
  "daily",
  "auction",
  "pools",
  "index",
  "fund",
  "derived",
  "minute",
  "ref",
];

export type StageStatus = "ok" | "skipped" | "failed" | "partial" | "not_ready" | "planned";

export interface StageGap {
  code: string;
  message: string;
}

export interface StageResult {
  date: string | null;
  stage: StageName | "calendar";
  status: StageStatus;
  rows_written: number;
  written: Record<string, number>;
  gaps: StageGap[];
  skip_reason?: string;
  notes?: string[];
  details?: Record<string, unknown>;
  error?: string;
}

export interface ValidationIssue {
  code: string;
  message: string;
  date?: string;
  table?: string;
}

export interface ValidationResult {
  status: "ok" | "warn" | "failed" | "skipped";
  checks: string[];
  errors: ValidationIssue[];
  anomalies: ValidationIssue[];
  note?: string;
}

export interface UpdateSummary {
  ok: boolean;
  dry_run: boolean;
  db: string;
  dates: string[];
  non_trading_dates: string[];
  stages_requested: StageName[];
  results: StageResult[];
  validation: ValidationResult;
  metadata_refresh?: Record<string, unknown>;
  migration?: Record<string, unknown>;
  needs_registration: { id: string; reason: string }[];
  source_call_mode?: string;
  backup?: BackupSummary;
  exit_code: number;
  error?: string;
  duration_ms?: number;
}

export interface BackupSummary {
  path: string | null;
  created: boolean;
  reused: boolean;
  skipped: boolean;
  reason?: string;
  size_bytes?: number;
}

export interface UpdateOptions {
  dbPath: string;
  /** 显式 --date(单日)；与 start/end 互斥 */
  date?: string;
  start?: string;
  end?: string;
  stages: StageName[];
  dryRun: boolean;
  force: boolean;
  fundCodes: string[];
  fundCodesSource: string | null;
  now: Date;
  workDir: string;
  fixtureDir?: string;
  python?: string;
  maxWindowDays: number;
  lhbFinalizeHm: string;
  ttlMinutes: number;
  purpose: string;
}

export interface ClockInfo {
  day: string;
  hm: string;
  iso: string;
}
