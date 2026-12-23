import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearPaneRecoveryState,
  DEFAULT_PANE_STATE_MAX_AGE_MS,
  type PaneRecoveryRecord,
  pruneStalePaneRecoveryStates,
  readPaneRecoveryState,
  resolvePaneStateDir,
  resolvePaneStatePath,
  sanitizePaneId,
  writePaneRecoveryState,
} from "../src/acp/pane-state.ts";
import { AgyOmpApp, buildResumeArgs, buildResumeCommand } from "../src/app.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "agy-omp-pane-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("pane-state recovery store", () => {
  test("sanitizePaneId accepts safe IDs and rejects traversal/invalid characters", () => {
    expect(sanitizePaneId("1778116460547")).toBe("1778116460547");
    expect(sanitizePaneId(" pane_abc-123 ")).toBe("pane_abc-123");
    expect(sanitizePaneId(null)).toBeNull();
    expect(sanitizePaneId(undefined)).toBeNull();
    expect(sanitizePaneId("")).toBeNull();
    expect(sanitizePaneId("   ")).toBeNull();
    expect(sanitizePaneId("../evil")).toBeNull();
    expect(sanitizePaneId("foo/bar")).toBeNull();
    expect(sanitizePaneId("foo.json")).toBeNull();
    expect(sanitizePaneId("a".repeat(65))).toBeNull();
  });

  test("resolvePaneStateDir and resolvePaneStatePath use XDG_STATE_HOME with ~/.local/state fallback", () => {
    const fakeHome = "/home/tester";
    expect(resolvePaneStateDir({}, fakeHome)).toBe(
      join(fakeHome, ".local", "state", "agy-omp", "panes"),
    );
    expect(resolvePaneStateDir({ XDG_STATE_HOME: "/var/tmp/xdg-state" }, fakeHome)).toBe(
      join("/var/tmp/xdg-state", "agy-omp", "panes"),
    );

    expect(resolvePaneStatePath("42", { XDG_STATE_HOME: "/var/tmp/state" }, fakeHome)).toBe(
      join("/var/tmp/state", "agy-omp", "panes", "42.json"),
    );
    expect(resolvePaneStatePath("../bad", { XDG_STATE_HOME: "/var/tmp/state" }, fakeHome)).toBeNull();
  });

  test("writePaneRecoveryState, readPaneRecoveryState, overwrite, and clearPaneRecoveryState work atomically", () => {
    const dir = makeTempDir();
    const rec1: PaneRecoveryRecord = {
      version: 1,
      pane: "1001",
      sessionId: "sess-one",
      cwd: "/tmp/proj",
      resumeCommand: "agy-omp --resume sess-one",
      resumeArgs: ["--resume", "sess-one"],
      pid: 12345,
      updatedAt: 1_700_000_000_000,
    };

    const wr1 = writePaneRecoveryState(rec1, dir);
    expect(wr1.ok).toBe(true);
    expect(wr1.path).toBe(join(dir, "1001.json"));
    expect(readPaneRecoveryState("1001", dir)).toEqual(rec1);

    // Overwrite same pane with updated session
    const rec2: PaneRecoveryRecord = {
      ...rec1,
      sessionId: "sess-two",
      resumeCommand: "agy-omp --resume sess-two --sandbox",
      resumeArgs: ["--resume", "sess-two", "--sandbox"],
      updatedAt: 1_700_000_123_000,
    };
    expect(writePaneRecoveryState(rec2, dir).ok).toBe(true);
    expect(readPaneRecoveryState("1001", dir)).toEqual(rec2);

    // Invalid pane rejected cleanly
    expect(writePaneRecoveryState({ ...rec2, pane: "../bad" }, dir).ok).toBe(false);

    // Clear existing vs missing
    expect(clearPaneRecoveryState("1001", dir)).toBe(true);
    expect(readPaneRecoveryState("1001", dir)).toBeNull();
    expect(clearPaneRecoveryState("1001", dir)).toBe(false);
    expect(clearPaneRecoveryState("../bad", dir)).toBe(false);
  });

  test("pruneStalePaneRecoveryStates removes expired and malformed JSON files while preserving fresh ones", () => {
    const dir = makeTempDir();
    const now = 2_000_000_000_000;

    // Missing dir returns 0
    expect(pruneStalePaneRecoveryStates(DEFAULT_PANE_STATE_MAX_AGE_MS, now, join(dir, "missing"))).toBe(0);

    const fresh: PaneRecoveryRecord = {
      version: 1,
      pane: "fresh1",
      sessionId: "s-fresh",
      cwd: "/tmp/fresh",
      resumeCommand: "agy-omp --resume s-fresh",
      resumeArgs: ["--resume", "s-fresh"],
      pid: 100,
      updatedAt: now - 60_000,
    };
    const expired: PaneRecoveryRecord = {
      ...fresh,
      pane: "expired1",
      sessionId: "s-expired",
      updatedAt: now - DEFAULT_PANE_STATE_MAX_AGE_MS - 1,
    };

    writePaneRecoveryState(fresh, dir);
    writePaneRecoveryState(expired, dir);
    writeFileSync(join(dir, "corrupt.json"), "{not-valid-json", "utf8");
    writeFileSync(join(dir, "wrongver.json"), JSON.stringify({ version: 2, pane: "wrongver" }), "utf8");
    writeFileSync(join(dir, "fresh1.json.tmp.99.1"), "temp-file", "utf8");

    const removed = pruneStalePaneRecoveryStates(DEFAULT_PANE_STATE_MAX_AGE_MS, now, dir);
    expect(removed).toBe(3);
    expect(existsSync(join(dir, "fresh1.json"))).toBe(true);
    expect(existsSync(join(dir, "expired1.json"))).toBe(false);
    expect(existsSync(join(dir, "corrupt.json"))).toBe(false);
    expect(existsSync(join(dir, "wrongver.json"))).toBe(false);
    expect(existsSync(join(dir, "fresh1.json.tmp.99.1"))).toBe(true);
  });
});

describe("buildResumeArgs & AgyOmpApp pane recovery lifecycle", () => {
  test("buildResumeArgs matches buildResumeCommand and omits transient flags", () => {
    const opts = {
      cwd: "/tmp/work dir",
      addDirs: ["/tmp/extra one", "   ", "/tmp/extra-two"],
      agent: "architect",
      sandbox: true,
      skipPermissions: true,
      agyBinary: "/opt/bin/agy custom",
      initialModel: "gemini-4",
      initialMode: "yolo",
      continueLatest: true,
      initialPrompt: "hello",
    };

    const args = buildResumeArgs("sess-abc", opts, { currentCwd: "/tmp/other" });
    expect(args).toEqual([
      "--resume",
      "sess-abc",
      "--cwd",
      "/tmp/work dir",
      "--add-dir",
      "/tmp/extra one",
      "--add-dir",
      "/tmp/extra-two",
      "--agent",
      "architect",
      "--sandbox",
      "--dangerously-skip-permissions",
      "--agy-bin",
      "/opt/bin/agy custom",
    ]);

    const cmd = buildResumeCommand("sess-abc", opts, {
      currentCwd: "/tmp/other",
      platform: "linux",
    });
    expect(cmd).toBe(
      "agy-omp --resume sess-abc --cwd '/tmp/work dir' --add-dir '/tmp/extra one' --add-dir /tmp/extra-two --agent architect --sandbox --dangerously-skip-permissions --agy-bin '/opt/bin/agy custom'",
    );
    expect(buildResumeArgs("   ", opts)).toBeNull();
  });

  function createTestApp(paneDir: string, paneId: string | null) {
    const app = new AgyOmpApp({ cwd: process.cwd(), sandbox: true });
    const internal = app as unknown as {
      sessionId: string | null;
      sessionHasTurns: boolean;
      ternPaneId: string | null;
      paneStateDir?: string;
      syncPaneRecoveryState: () => void;
      tsp: { setProgramStatus: (...args: unknown[]) => void; close: (keep?: boolean) => void };
      acp: { stop: () => void };
    };
    internal.ternPaneId = paneId;
    internal.paneStateDir = paneDir;
    internal.tsp = {
      setProgramStatus: () => {},
      close: () => {},
    };
    internal.acp = {
      stop: () => {},
    };
    return { app, internal };
  }

  test("syncPaneRecoveryState writes record when active and clears when sessionHasTurns is false", () => {
    const dir = makeTempDir();
    const { internal } = createTestApp(dir, "9001");

    internal.sessionId = "sess-live";
    internal.sessionHasTurns = true;
    internal.syncPaneRecoveryState();

    const saved = readPaneRecoveryState("9001", dir);
    expect(saved).not.toBeNull();
    expect(saved?.sessionId).toBe("sess-live");
    expect(saved?.resumeArgs).toEqual(["--resume", "sess-live", "--sandbox"]);
    expect(saved?.resumeCommand).toBe("agy-omp --resume sess-live --sandbox");
    expect(saved?.pid).toBe(process.pid);

    internal.sessionHasTurns = false;
    internal.syncPaneRecoveryState();
    expect(readPaneRecoveryState("9001", dir)).toBeNull();
  });

  test("clean shutdown clears pane state and prints resume hint, while daemon kill preserves state", () => {
    const dir = makeTempDir();
    const origWrite = process.stdout.write.bind(process.stdout);
    const origExit = process.exit;

    // 1. Clean user shutdown
    {
      const { app, internal } = createTestApp(dir, "9002");
      internal.sessionId = "sess-clean-exit";
      internal.sessionHasTurns = true;
      internal.syncPaneRecoveryState();
      expect(readPaneRecoveryState("9002", dir)).not.toBeNull();

      const written: string[] = [];
      const codes: number[] = [];
      process.stdout.write = ((chunk: string | Uint8Array) => {
        written.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
        return true;
      }) as typeof process.stdout.write;
      process.exit = ((code?: number) => {
        codes.push(code ?? 0);
        return undefined as never;
      }) as typeof process.exit;

      try {
        app.shutdown(false);
      } finally {
        process.stdout.write = origWrite;
        process.exit = origExit;
      }

      expect(readPaneRecoveryState("9002", dir)).toBeNull();
      expect(written.join("")).toContain("agy-omp --resume sess-clean-exit --sandbox");
      expect(codes).toEqual([0]);
    }

    // 2. Daemon restart / SIGTERM shutdown preserves pane state and skips resume hint
    {
      const { app, internal } = createTestApp(dir, "9003");
      internal.sessionId = "sess-daemon-restart";
      internal.sessionHasTurns = true;
      internal.syncPaneRecoveryState();
      expect(readPaneRecoveryState("9003", dir)).not.toBeNull();

      const written: string[] = [];
      const codes: number[] = [];
      process.stdout.write = ((chunk: string | Uint8Array) => {
        written.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
        return true;
      }) as typeof process.stdout.write;
      process.exit = ((code?: number) => {
        codes.push(code ?? 0);
        return undefined as never;
      }) as typeof process.exit;

      try {
        app.shutdown(false, {
          preservePaneState: true,
          printResumeHint: false,
          exitCode: 143,
        });
      } finally {
        process.stdout.write = origWrite;
        process.exit = origExit;
      }

      const preserved = readPaneRecoveryState("9003", dir);
      expect(preserved?.sessionId).toBe("sess-daemon-restart");
      expect(written).toEqual([]);
      expect(codes).toEqual([143]);
    }
  });
});

describe("Tern plugin manifest & Luau scripts sanity", () => {
  test("plugin.toml, host.luau, and window.luau share matching schema and storage keys", () => {
    const root = join(import.meta.dir, "..");
    const toml = readFileSync(join(root, "plugin", "plugin.toml"), "utf8");
    const host = readFileSync(join(root, "plugin", "host.luau"), "utf8");
    const win = readFileSync(join(root, "plugin", "window.luau"), "utf8");

    expect(toml).toContain('host = "host.luau"');
    expect(toml).toContain('window = "window.luau"');

    for (const [name, src] of [
      ["host.luau", host],
      ["window.luau", win],
    ] as const) {
      expect(src.startsWith("--!strict"), name).toBe(true);
      expect(src.includes("require("), name).toBe(false);
      expect(src.includes("agy-omp/panes"), name).toBe(true);
      expect(src.includes("auto_resume"), name).toBe(true);
      expect(src.includes("interrupted_sessions"), name).toBe(true);
    }
  });
});
