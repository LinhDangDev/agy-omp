import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_PANE_STATE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export interface PaneRecoveryRecord {
  version: 1;
  pane: string;
  sessionId: string;
  cwd: string;
  resumeCommand: string;
  resumeArgs: string[];
  pid: number;
  updatedAt: number;
}

/**
 * Validates and normalizes a Tern pane identifier so it is safe to use as a filename.
 */
export function sanitizePaneId(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return /^[A-Za-z0-9_-]{1,64}$/.test(trimmed) ? trimmed : null;
}

/**
 * Resolves `${XDG_STATE_HOME:-~/.local/state}/agy-omp/panes` for per-pane recovery records.
 */
export function resolvePaneStateDir(
  env: Record<string, string | undefined> = process.env,
  home = homedir(),
): string {
  const xdg = env.XDG_STATE_HOME?.trim();
  const baseDir = xdg && xdg.length > 0 ? xdg : join(home, ".local", "state");
  return join(baseDir, "agy-omp", "panes");
}

/**
 * Resolves the state file path for a validated pane identifier, or `null` when invalid.
 */
export function resolvePaneStatePath(
  paneId: string,
  env?: Record<string, string | undefined>,
  home?: string,
): string | null {
  const safe = sanitizePaneId(paneId);
  if (!safe) return null;
  return join(resolvePaneStateDir(env, home), `${safe}.json`);
}

function parsePaneRecoveryRecord(parsed: unknown): PaneRecoveryRecord | null {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== 1) return null;

  const pane = typeof obj.pane === "string" ? sanitizePaneId(obj.pane) : null;
  const sessionId = typeof obj.sessionId === "string" ? obj.sessionId.trim() : "";
  const cwd = typeof obj.cwd === "string" ? obj.cwd.trim() : "";
  const resumeCommand = typeof obj.resumeCommand === "string" ? obj.resumeCommand.trim() : "";
  if (!pane || !sessionId || !cwd || !resumeCommand) return null;

  if (!Array.isArray(obj.resumeArgs) || !obj.resumeArgs.every((a) => typeof a === "string")) {
    return null;
  }
  if (
    typeof obj.pid !== "number" ||
    !Number.isFinite(obj.pid) ||
    typeof obj.updatedAt !== "number" ||
    !Number.isFinite(obj.updatedAt)
  ) {
    return null;
  }

  return {
    version: 1,
    pane,
    sessionId,
    cwd,
    resumeCommand,
    resumeArgs: [...obj.resumeArgs],
    pid: obj.pid,
    updatedAt: obj.updatedAt,
  };
}

function readRecordFromFile(filePath: string): PaneRecoveryRecord | null {
  try {
    if (!existsSync(filePath)) return null;
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return parsePaneRecoveryRecord(parsed);
  } catch {
    return null;
  }
}

/**
 * Atomically persists a pane recovery record so the Tern host plugin can restore the session.
 */
export function writePaneRecoveryState(
  record: PaneRecoveryRecord,
  stateDir = resolvePaneStateDir(),
): { ok: boolean; path?: string; error?: string } {
  const safePane = sanitizePaneId(record.pane);
  if (!safePane) {
    return { ok: false, error: "Invalid pane ID" };
  }
  if (
    !record.sessionId.trim() ||
    !record.resumeCommand.trim() ||
    !record.cwd.trim() ||
    !Array.isArray(record.resumeArgs)
  ) {
    return { ok: false, error: "Incomplete pane recovery record" };
  }

  const target = join(stateDir, `${safePane}.json`);
  const tmp = `${target}.tmp.${process.pid}.${Date.now()}`;
  try {
    if (!existsSync(stateDir)) {
      mkdirSync(stateDir, { recursive: true });
    }
    const payload: PaneRecoveryRecord = {
      ...record,
      pane: safePane,
      version: 1,
    };
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    renameSync(tmp, target);
    return { ok: true, path: target };
  } catch (err) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      // ignore temp cleanup failure
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Reads and validates the recovery state for `paneId`, returning `null` when absent or invalid.
 */
export function readPaneRecoveryState(
  paneId: string | null | undefined,
  stateDir = resolvePaneStateDir(),
): PaneRecoveryRecord | null {
  const safePane = sanitizePaneId(paneId);
  if (!safePane) return null;
  return readRecordFromFile(join(stateDir, `${safePane}.json`));
}

/**
 * Removes any persisted recovery state for `paneId`. Returns `true` if a file was removed.
 */
export function clearPaneRecoveryState(
  paneId: string | null | undefined,
  stateDir = resolvePaneStateDir(),
): boolean {
  const safePane = sanitizePaneId(paneId);
  if (!safePane) return false;
  const target = join(stateDir, `${safePane}.json`);
  try {
    unlinkSync(target);
    return true;
  } catch (err: any) {
    if (err?.code === "ENOENT") return false;
    return false;
  }
}

/**
 * Removes malformed or expired pane recovery state files from `stateDir`.
 */
export function pruneStalePaneRecoveryStates(
  maxAgeMs = DEFAULT_PANE_STATE_MAX_AGE_MS,
  now = Date.now(),
  stateDir = resolvePaneStateDir(),
): number {
  if (!existsSync(stateDir)) return 0;
  let removed = 0;
  let entries: string[] = [];
  try {
    entries = readdirSync(stateDir);
  } catch {
    return 0;
  }

  for (const name of entries) {
    if (!name.endsWith(".json") || name.includes(".tmp.")) continue;
    const fullPath = join(stateDir, name);
    const rec = readRecordFromFile(fullPath);
    const stale = !rec || rec.updatedAt <= 0 || now - rec.updatedAt > maxAgeMs;
    if (!stale) continue;
    try {
      unlinkSync(fullPath);
      removed += 1;
    } catch {
      // ignore concurrent unlink
    }
  }

  return removed;
}
