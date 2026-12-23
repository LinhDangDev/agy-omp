import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import {
  AgyOmpApp,
  buildResumeCommand,
  formatExitResumeHint,
  quoteShellArg,
} from "../src/app.ts";

describe("exit resume hint helpers", () => {
  test("quoteShellArg handles safe tokens, quotes, metacharacters, and empty strings on POSIX and win32", () => {
    expect(quoteShellArg("sess_123-abc/foo:bar@baz", "linux")).toBe("sess_123-abc/foo:bar@baz");
    expect(quoteShellArg("dir with spaces", "linux")).toBe("'dir with spaces'");
    expect(quoteShellArg("it's here", "linux")).toBe("'it'\\''s here'");
    expect(quoteShellArg('say "hi"', "linux")).toBe('\'say "hi"\'');
    expect(quoteShellArg("a;b&c|d$e", "linux")).toBe("'a;b&c|d$e'");
    expect(quoteShellArg("", "linux")).toBe("''");

    expect(quoteShellArg("C:\\Users\\niksun\\repo", "win32")).toBe("C:\\Users\\niksun\\repo");
    expect(quoteShellArg("C:\\My Projects\\app", "win32")).toBe('"C:\\My Projects\\app"');
    expect(quoteShellArg('say "hi"', "win32")).toBe('"say \\"hi\\""');
    expect(quoteShellArg("a;b&c|d$e", "win32")).toBe('"a;b&c|d$e"');
    expect(quoteShellArg("", "win32")).toBe('""');
  });

  test("buildResumeCommand returns null for missing or blank session IDs", () => {
    expect(buildResumeCommand(null)).toBeNull();
    expect(buildResumeCommand(undefined)).toBeNull();
    expect(buildResumeCommand("")).toBeNull();
    expect(buildResumeCommand("   \t  ")).toBeNull();
  });

  test("buildResumeCommand formats minimal command and omits matching cwd and transient flags", () => {
    const cwd = resolve("/tmp/example-workspace");
    expect(
      buildResumeCommand(
        " 0195f1aa-1234-7000-8000-abcdef012345 ",
        {
          cwd,
          continueLatest: true,
          initialModel: "gemini-pro-orchestrator-neon",
          initialMode: "yolo",
          initialPrompt: "fix the tests",
        },
        { currentCwd: cwd, platform: "linux" },
      ),
    ).toBe("agy-omp --resume 0195f1aa-1234-7000-8000-abcdef012345");
  });

  test("buildResumeCommand preserves workspace and runtime flags when provided", () => {
    expect(
      buildResumeCommand(
        "sess-42",
        {
          cwd: "/tmp/other workspace",
          addDirs: ["/tmp/extra one", "   ", "/tmp/extra-two"],
          agent: "architect pro",
          sandbox: true,
          skipPermissions: true,
          agyBinary: "/opt/bin/agy custom",
          initialModel: "claude-opus",
          initialMode: "plan",
          continueLatest: true,
          initialPrompt: "hello",
        },
        { currentCwd: "/tmp/current", platform: "linux" },
      ),
    ).toBe(
      "agy-omp --resume sess-42 --cwd '/tmp/other workspace' --add-dir '/tmp/extra one' --add-dir /tmp/extra-two --agent 'architect pro' --sandbox --dangerously-skip-permissions --agy-bin '/opt/bin/agy custom'",
    );
  });

  test("formatExitResumeHint handles TTY vs non-TTY formatting", () => {
    expect(formatExitResumeHint("", {}, { isTTY: true })).toBeNull();

    expect(
      formatExitResumeHint(
        "sess-99",
        { cwd: "/tmp/proj" },
        { currentCwd: "/tmp/proj", isTTY: false, platform: "linux" },
      ),
    ).toBe("\nResume this session with:\nagy-omp --resume sess-99\n");

    expect(
      formatExitResumeHint(
        "sess-99",
        { cwd: "/tmp/proj" },
        { currentCwd: "/tmp/proj", isTTY: true, platform: "linux" },
      ),
    ).toBe("\n\x1b[2mResume this session with:\x1b[0m\n\x1b[2magy-omp --resume sess-99\x1b[0m\n");
  });
});

describe("AgyOmpApp.shutdown exit resume hint", () => {
  function runShutdownCase(setup: { sessionId: string | null; sessionHasTurns: boolean }) {
    const app = new AgyOmpApp({ cwd: process.cwd(), agent: "coder" });
    const events: string[] = [];
    const written: string[] = [];
    const exitCodes: number[] = [];

    const internal = app as unknown as {
      sessionId: string | null;
      sessionHasTurns: boolean;
      tsp: { setProgramStatus: (...args: unknown[]) => void; close: (keep?: boolean) => void };
      acp: { stop: () => void };
    };
    internal.sessionId = setup.sessionId;
    internal.sessionHasTurns = setup.sessionHasTurns;
    internal.tsp = {
      setProgramStatus: () => {
        events.push("tsp.setProgramStatus");
      },
      close: () => {
        events.push("tsp.close");
      },
    };
    internal.acp = {
      stop: () => {
        events.push("acp.stop");
      },
    };

    const origWrite = process.stdout.write.bind(process.stdout);
    const origExit = process.exit;

    process.stdout.write = ((chunk: string | Uint8Array) => {
      events.push("stdout.write");
      written.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stdout.write;

    process.exit = ((code?: number) => {
      events.push("process.exit");
      exitCodes.push(code ?? 0);
      return undefined as never;
    }) as typeof process.exit;

    try {
      app.shutdown(false);
    } finally {
      process.stdout.write = origWrite;
      process.exit = origExit;
    }

    return { events, written, exitCodes };
  }

  test("prints nothing when sessionId is null", () => {
    const res = runShutdownCase({ sessionId: null, sessionHasTurns: true });
    expect(res.written).toEqual([]);
    expect(res.events).toEqual([
      "tsp.setProgramStatus",
      "acp.stop",
      "tsp.close",
      "process.exit",
    ]);
    expect(res.exitCodes).toEqual([0]);
  });

  test("prints nothing when session has no turns", () => {
    const res = runShutdownCase({ sessionId: "sess-empty", sessionHasTurns: false });
    expect(res.written).toEqual([]);
    expect(res.events).toEqual([
      "tsp.setProgramStatus",
      "acp.stop",
      "tsp.close",
      "process.exit",
    ]);
    expect(res.exitCodes).toEqual([0]);
  });

  test("prints formatted resume hint after tsp.close when session has activity", () => {
    const res = runShutdownCase({ sessionId: "sess-active-1", sessionHasTurns: true });
    const expected = formatExitResumeHint(
      "sess-active-1",
      { cwd: process.cwd(), agent: "coder" },
      { currentCwd: process.cwd(), isTTY: Boolean(process.stdout.isTTY) },
    );
    expect(res.written).toEqual([expected!]);
    expect(res.events).toEqual([
      "tsp.setProgramStatus",
      "acp.stop",
      "tsp.close",
      "stdout.write",
      "process.exit",
    ]);
    expect(res.exitCodes).toEqual([0]);
  });
});
