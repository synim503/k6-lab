export type UserRole = 'ADMIN' | 'USER' | 'VIEWER';

export interface HostKeyPromptState {
  hostKeyRequired?: boolean;
  host: string;
  port: number;
  keyType?: string | null;
  fingerprint: string;
  mismatch?: boolean;
  expectedFingerprint?: string | null;
  repoId?: number | null;
  [key: string]: unknown;
}

export interface ScriptScheduleProfileDto {
  id: number;
  name: string;
  folder?: string | null;
  durationSec?: number | null;
  generatorCount?: number | null;
  valid?: boolean;
  opsCount?: number;
}

export interface ScriptScheduleDto {
  id: number;
  name: string;
  generatorCount?: number | null;
  baseOk?: boolean;
  baseDurationSec?: number | null;
  profiles?: ScriptScheduleProfileDto[];
}

export interface CompareOpDto {
  name: string;
  avgRps?: number | null;
  p50Ms?: number | null;
  p90Ms?: number | null;
  p95Ms?: number | null;
  p99Ms?: number | null;
  slaThresholdMs?: number | null;
  slaPercentile?: number | null;
  errorPct?: number | null;
  slaOk?: boolean | null;
}

export interface CompareStepDto {
  stepNo: number;
  label?: string | null;
  levelPct?: number | null;
  status?: string | null;
  targetRps?: number | null;
  actualRps?: number | null;
  worstP95Ms?: number | null;
  errorPct?: number | null;
}

export interface CompareRunDto {
  id: number;
  scriptId?: number | null;
  scriptName: string;
  versionNumber?: number | null;
  profileName?: string | null;
  status: string;
  conclusion?: string | null;
  baseline?: boolean;
  startedAt?: string | null;
  durationSec?: number | null;
  generatorCount?: number | null;
  maxOkRps?: number | null;
  avgRps?: number | null;
  peakRps?: number | null;
  p50Ms?: number | null;
  p90Ms?: number | null;
  p95Ms?: number | null;
  p99Ms?: number | null;
  errorPct?: number | null;
  dropped?: number | null;
  operations?: CompareOpDto[];
  steps?: CompareStepDto[];
}

export interface CompareRunsResponse {
  runs: CompareRunDto[];
}

export interface TrendPointDto {
  runId: number;
  startedAt?: string | null;
  versionNumber?: number | null;
  profileName?: string | null;
  status: string;
  conclusion?: string | null;
  baseline?: boolean;
  maxOkRps?: number | null;
  avgRps?: number | null;
  p95Ms?: number | null;
  p99Ms?: number | null;
  errorPct?: number | null;
}

export interface ScriptTrendsResponse {
  profiles: string[];
  points: TrendPointDto[];
}
