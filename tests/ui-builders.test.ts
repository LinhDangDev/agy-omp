import { describe, expect, test } from "bun:test";
import { buildDockRegion, DRAFT_EDITOR_ID } from "../src/ui/composer.ts";
import {
  buildLayerRegion,
  COMPLETE_ITEM_PREFIX,
  COMPLETE_LIST_ID,
  computeGhostText,
  computeInlineArgHint,
} from "../src/ui/overlays.ts";
import { buildMainRegion, type TranscriptItem, type UiSettings } from "../src/ui/transcript.ts";

const SETTINGS: UiSettings = {
  diffMode: "auto",
  foldThinking: false,
  toolPreviewLines: 6,
  showRate: true,
  showUsage: true,
};

describe("OMP UI Builders (Tern ACP parity)", () => {
  test("renders omp.welcome card with logo blob, wordmark, version, and tip", () => {
    const main = buildMainRegion({
      agentName: "Google Antigravity",
      agentVersion: "1.5.30",
      cwd: "/workspace",
      modelLabel: "Gemini 4 Neon",
      modeLabel: "Default",
      effortLabel: "High",
      logoBlobId: "sha256-test",
      connecting: false,
      connectionError: null,
      items: [],
      settings: SETTINGS,
      now: 1000,
    });
    expect(main.id).toBe("main");
    const welcome = main.c?.[0];
    expect(welcome?.id).toBe("main.e0");
    expect(welcome?.k).toBe("card");
    expect(welcome?.p?.role).toBe("omp.welcome");

    const lockup = welcome?.c?.find((n) => n.id === "main.e0.lockup");
    expect(lockup?.c?.find((n) => n.id === "main.e0.lockup.logo")?.p?.blob).toBe("sha256-test");
    const mark = lockup?.c?.find((n) => n.id === "main.e0.lockup.mark");
    expect(mark?.c?.find((n) => n.id === "main.e0.lockup.mark.version")?.p?.spans).toEqual([
      { t: "1.5.30", s: "dim" },
    ]);
    expect(welcome?.c?.some((n) => n.id === "main.e0.tip")).toBe(true);
  });

  test("renders flat main children for prompts, thoughts, todo plan, bash, edit, read, reply, and notices", () => {
    const items: TranscriptItem[] = [
      { id: "p1", kind: "prompt", at: 1000, text: "Inspect repo" },
      {
        id: "th1",
        kind: "thought",
        at: 1100,
        data: { id: "th1", text: "Planning steps", startedAt: 1100, endedAt: 1600, live: false },
      },
      {
        id: "pl1",
        kind: "plan",
        at: 1650,
        status: "running",
        entries: [
          { content: "Run tests", status: "completed", priority: "high" },
          { content: "Patch bug", status: "in_progress", priority: "medium" },
        ],
      },
      {
        id: "t-bash",
        kind: "tool",
        at: 1700,
        data: {
          id: "t-bash",
          toolCallId: "tc-bash",
          name: "bash",
          title: "git status",
          kind: "execute",
          status: "completed",
          startedAt: 1700,
          endedAt: 2200,
          rawInput: { command: "git status" },
          content: [{ type: "content", content: { type: "text", text: "On branch main" } }],
          locations: [],
        },
      },
      {
        id: "t-edit",
        kind: "tool",
        at: 2300,
        data: {
          id: "t-edit",
          toolCallId: "tc-edit",
          name: "edit",
          title: "src/app.ts",
          kind: "edit",
          status: "completed",
          startedAt: 2300,
          endedAt: 2400,
          content: [
            {
              type: "diff",
              path: "/workspace/src/app.ts",
              oldText: "const a = 1;\n",
              newText: "const a = 2;\n",
            },
          ],
          locations: [{ path: "/workspace/src/app.ts", line: 1 }],
        },
      },
      {
        id: "t-read",
        kind: "tool",
        at: 2450,
        data: {
          id: "t-read",
          toolCallId: "tc-read",
          name: "read",
          title: "README.md",
          kind: "read",
          status: "completed",
          startedAt: 2450,
          endedAt: 2500,
          content: [],
          locations: [{ path: "/workspace/README.md", line: 1 }],
        },
      },
      {
        id: "r1",
        kind: "reply",
        at: 2600,
        text: "All done.",
        live: false,
        durationMs: 1600,
      },
      {
        id: "an1",
        kind: "agent-notice",
        at: 2700,
        severity: "warning",
        title: "Heads up",
        description: "Check logs",
      },
      {
        id: "n1",
        kind: "notice",
        at: 2800,
        severity: "info",
        text: "Copied last reply",
      },
    ];

    const main = buildMainRegion({
      agentName: "Google Antigravity",
      agentVersion: "1.5.30",
      cwd: "/workspace",
      modelLabel: "Gemini 4 Neon",
      modeLabel: "Default",
      effortLabel: "High",
      connecting: false,
      connectionError: null,
      items,
      settings: SETTINGS,
      now: 3000,
    });

    const kids = main.c ?? [];
    expect(kids.map((n) => n.id)).toEqual([
      "main.e0",
      "main.p1",
      "main.th1",
      "main.pl1",
      "main.tool:tc-bash",
      "main.tool:tc-edit",
      "main.tool:tc-read",
      "main.r1",
      "main.an1",
      "main.n1",
    ]);

    // Prompt card with hover tools
    const promptNode = kids[1];
    expect(promptNode?.k).toBe("card");
    expect(promptNode?.p?.role).toBe("omp.user");
    expect(promptNode?.p?.chatPart).toBe("prompt");
    const toolsRow = promptNode?.c?.find((n) => n.id === "main.p1.tools");
    expect(toolsRow?.p?.role).toBe("omp.user.tools");
    expect(toolsRow?.c?.find((n) => n.id === "main.p1.tools.copy")?.p?.actions).toEqual({
      click: "copy-message",
    });
    expect(toolsRow?.c?.find((n) => n.id === "main.p1.tools.edit")?.p?.actions).toEqual({
      click: "edit-message",
    });

    // Thought section collapsed when completed
    const thoughtSec = kids[2]?.c?.[0];
    expect(thoughtSec?.k).toBe("section");
    expect(thoughtSec?.p?.role).toBe("omp.thinking");
    expect(thoughtSec?.p?.collapsed).toBe(true);
    expect(thoughtSec?.p?.took).toBe(500);

    // Plan todo node
    const planNode = kids[3];
    expect(planNode?.k).toBe("tool");
    expect(planNode?.p?.role).toBe("omp.tool.todo");
    expect(planNode?.p?.target).toBe("1/2");
    expect(planNode?.c?.[0]?.k).toBe("checklist");

    // Bash tool uses omp.run + omp.run.foot
    const bashNode = kids[4];
    expect(bashNode?.k).toBe("tool");
    expect(bashNode?.p?.role).toBe("omp.tool.bash");
    expect(bashNode?.p?.frame).toBe("card");
    expect(bashNode?.p?.preview).toBe("children");
    const runCol = bashNode?.c?.[0];
    expect(runCol?.p?.role).toBe("omp.run");
    expect(runCol?.c?.some((n) => n.id === "main.tool:tc-bash.run.foot")).toBe(true);

    // Edit tool uses card frame + structured diff hunks + meta diff stat
    const editNode = kids[5];
    expect(editNode?.k).toBe("tool");
    expect(editNode?.p?.frame).toBe("card");
    expect(editNode?.p?.meta).toEqual(["+1 −1"]);
    const diffChild = editNode?.c?.find((n) => n.k === "diff");
    expect(Array.isArray(diffChild?.p?.hunks)).toBe(true);

    // Read tool is compact inline row with preview: "none"
    const readNode = kids[6];
    expect(readNode?.k).toBe("tool");
    expect(readNode?.p?.frame).toBe("inline");
    expect(readNode?.p?.preview).toBe("none");

    // Reply includes omp.turn.usage footer when complete
    const replyNode = kids[7];
    expect(replyNode?.p?.role).toBe("omp.assistant");
    expect(replyNode?.c?.some((n) => n.p?.role === "omp.turn.usage")).toBe(true);

    // Agent notice section & UI notice row
    expect(kids[8]?.k).toBe("section");
    expect(kids[8]?.p?.role).toBe("omp.notice.agent");
    expect(kids[9]?.k).toBe("row");
    expect(kids[9]?.p?.role).toBe("omp.notice.info");
  });

  test("renders dock HUD, queue, context meter, composer editor, and bar with Orchestrator seg", () => {
    const dock = buildDockRegion({
      draftText: "/co",
      cursor: 3,
      decor: [{ from: 0, to: 3, s: "accent" }],
      ghost: "ok ",
      busy: true,
      connecting: false,
      workingLabel: "Reading files",
      turnStartedAt: 1000,
      queuedPrompts: ["First follow-up", "Second follow-up"],
      hasPendingPermission: false,
      hasModalOverlay: false,
      modelLabel: "Orchestrator",
      modeLabel: "Default",
      effortLevel: "high",
      hasModeOption: true,
      hasEffortOption: true,
      isOrchestrator: true,
      orchestratorSummary: "Carbon → Neon",
      usage: { used: 25000, size: 100000 },
      tokensPerSec: 42.3,
      settings: SETTINGS,
      now: 5000,
    });

    expect(dock.id).toBe("dock");
    expect(dock.c?.map((n) => n.id)).toEqual(["dock.hud", "dock.queue", "dock.composer"]);

    const hud = dock.c?.[0];
    expect(hud?.p?.role).toBe("omp.hud.status");
    expect(hud?.c?.[0]?.p?.role).toBe("omp.working");

    const queue = dock.c?.[1];
    expect(queue?.p?.role).toBe("omp.queue");
    expect(queue?.c?.[0]?.c?.some((n) => n.p?.role === "omp.queue.count")).toBe(true);
    expect(queue?.c?.[1]?.c?.some((n) => n.p?.role === "omp.queue.edit")).toBe(true);

    const composer = dock.c?.[2];
    expect(composer?.p?.role).toBe("omp.editor");
    expect(composer?.p?.composerPart).toBe("composer");
    expect(composer?.c?.find((n) => n.id === "dock.composer.context")?.p?.value).toBe(0.25);

    const line = composer?.c?.find((n) => n.id === "dock.composer.line");
    const editor = line?.c?.find((n) => n.id === DRAFT_EDITOR_ID);
    expect(editor?.k).toBe("editor");
    expect(editor?.p?.ghost).toBe("ok ");

    const bar = composer?.c?.find((n) => n.id === "dock.composer.bar");
    expect(bar?.p?.role).toBe("omp.composer.bar");
    const extras = bar?.c?.find((n) => n.id === "dock.composer.bar.extras");
    expect(extras?.k).toBe("status");
    expect(extras?.c?.find((n) => n.id === "dock.composer.bar.extras.orch")?.p?.text).toBe("Carbon → Neon");
    expect(extras?.c?.find((n) => n.id === "dock.composer.bar.extras.rate")?.p?.text).toBe("42.3 tok/s");
    // Draft is non-empty so send kbd is shown instead of Stop
    expect(bar?.c?.some((n) => n.id === "dock.composer.bar.send")).toBe(true);

    // Empty draft while busy switches trailing action to Stop
    const busyEmpty = buildDockRegion({
      draftText: "",
      cursor: 0,
      decor: [],
      busy: true,
      connecting: false,
      workingLabel: "Working",
      turnStartedAt: 1000,
      queuedPrompts: [],
      hasPendingPermission: false,
      hasModalOverlay: false,
      modelLabel: "Gemini 4 Neon",
      modeLabel: "Default",
      effortLevel: null,
      hasModeOption: false,
      hasEffortOption: false,
      usage: null,
      tokensPerSec: 0,
      settings: SETTINGS,
      now: 2000,
    });
    const busyBar = busyEmpty.c?.find((n) => n.id === "dock.composer")?.c?.find((n) => n.id === "dock.composer.bar");
    expect(busyBar?.c?.some((n) => n.id === "dock.composer.bar.stop")).toBe(true);
  });

  test("renders always-present layer with permission modal, composer model picker + effort level, sessions cards, help, and caret completion", () => {
    const emptyLayer = buildLayerRegion({
      overlay: { type: "none" },
      completion: null,
      permission: null,
    });
    expect(emptyLayer).toEqual({ id: "layer", k: "col", c: [] });

    // Permission bottom overlay
    const permLayer = buildLayerRegion({
      overlay: { type: "none" },
      completion: null,
      permission: {
        toolCallId: "tc-perm",
        title: "Run `rm -rf build`?",
        detailCode: { text: "rm -rf build", lang: "bash" },
        options: [
          { optionId: "once", name: "Allow once", kind: "allow_once" },
          { optionId: "always", name: "Always allow", kind: "allow_always" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
      },
    });
    const permNode = permLayer.c?.[0];
    expect(permNode?.id).toBe("layer.permission");
    expect(permNode?.k).toBe("overlay");
    expect(permNode?.p?.anchor).toBe("bottom");
    expect(permNode?.p?.role).toBe("omp.overlay.permission");
    const permFoot = permNode?.c?.find((n) => n.id === "layer.permission.foot");
    const primaryBtn = permFoot?.c?.find((n) => n.id === "layer.permission.foot.0");
    expect(primaryBtn?.p?.actions).toEqual({ click: "perm-opt:once" });

    // Caret completion overlay + ghost text
    const compState = {
      trigger: { kind: "slash" as const, triggerStart: 0, queryStart: 1, queryEnd: 3, query: "mo" },
      items: [
        { id: "cmd:model", label: "/model", detail: "Switch model", icon: "sparkles" },
        { id: "cmd:mode", label: "/mode", detail: "Switch mode", icon: "sliders" },
      ],
      selectedId: "cmd:model",
      preFiltered: true,
    };
    expect(computeGhostText(compState)).toBe("del ");
    const compLayer = buildLayerRegion({
      overlay: { type: "none" },
      completion: compState,
      permission: null,
    });
    const compOverlay = compLayer.c?.[0];
    expect(compOverlay?.id).toBe("layer.complete");
    expect(compOverlay?.k).toBe("overlay");
    expect(compOverlay?.p?.role).toBe("omp.autocomplete");
    expect(compOverlay?.p?.anchor).toEqual({ caret: DRAFT_EDITOR_ID });
    const listNode = compOverlay?.c?.[0]?.c?.[0];
    expect(listNode?.id).toBe(COMPLETE_LIST_ID);
    expect(listNode?.p?.selected).toBe(`${COMPLETE_ITEM_PREFIX}cmd:model`);

    // Model picker anchored to composer with level bar
    const modelLayer = buildLayerRegion({
      overlay: {
        type: "picker",
        state: {
          kind: "model",
          title: "Models",
          noun: "models",
          query: "",
          selectedId: "neon",
          currentId: "neon",
          loading: false,
          error: null,
          items: [{ id: "neon", label: "Gemini 4 Neon", detail: "Fast" }],
          level: {
            steps: [
              { id: "low", label: "Low" },
              { id: "high", label: "High" },
            ],
            value: "high",
          },
        },
      },
      completion: null,
      permission: null,
    });
    const modelPicker = modelLayer.c?.[0];
    expect(modelPicker?.id).toBe("layer.models");
    expect(modelPicker?.k).toBe("picker");
    expect(modelPicker?.p?.anchor).toBe("composer");
    expect(modelPicker?.p?.search).toBe("list");
    expect(modelPicker?.p?.density).toBe("snug");
    expect(modelPicker?.p?.actions).toEqual([]);
    expect((modelPicker?.p?.level as { value?: string })?.value).toBe("high");

    // Sessions picker with cards layout & folder scope action
    const sessLayer = buildLayerRegion({
      overlay: {
        type: "picker",
        state: {
          kind: "sessions",
          title: "Sessions",
          noun: "sessions",
          query: "",
          selectedId: "s1",
          currentId: null,
          loading: false,
          error: null,
          allFolders: false,
          items: [{ id: "s1", label: "Fix bug", detail: "C:/repo", facts: { when: 1000 } }],
        },
      },
      completion: null,
      permission: null,
    });
    expect(sessLayer.c?.[0]?.id).toBe("layer.sessions");
    expect(sessLayer.c?.[0]?.p?.layout).toBe("cards");
    expect((sessLayer.c?.[0]?.p?.actions as Array<{ id: string }>).some((a) => a.id === "scope")).toBe(true);

    // Help overlay
    const helpLayer = buildLayerRegion({
      overlay: { type: "help" },
      completion: null,
      permission: null,
    });
    expect(helpLayer.c?.[0]?.id).toBe("layer.help");
    expect(helpLayer.c?.[0]?.k).toBe("overlay");
    expect(helpLayer.c?.[0]?.p?.role).toBe("omp.overlay.hotkeys");
  });

  test("renders composer image & paste chips, transcript prompt images, and OMP-grade autocomplete items", () => {
    const img = {
      id: "img1",
      name: "screenshot.png",
      mimeType: "image/png" as const,
      data: "iVBORw0KGgo=",
      size: 145_000,
      width: 1920,
      height: 1080,
      blobId: "blob-img-1",
      path: "C:/tmp/screenshot.png",
    };
    const paste = {
      n: 1,
      token: "[Paste #1, +14 lines]",
      content: "const a = 1;\nconst b = 2;\nconst c = 3;",
      lineCount: 14,
      charCount: 320,
    };

    // Composer chips visible when attachments exist
    const dockWithChips = buildDockRegion({
      draftText: `[Paste #1, +14 lines] `,
      cursor: 22,
      decor: [{ from: 0, to: 21, s: "accent" }],
      attachedImages: [img],
      pastedTexts: [paste],
      busy: false,
      connecting: false,
      workingLabel: "Working",
      turnStartedAt: null,
      queuedPrompts: [],
      hasPendingPermission: false,
      hasModalOverlay: false,
      modelLabel: "Gemini 4 Neon",
      modeLabel: "Default",
      effortLevel: "high",
      hasModeOption: true,
      hasEffortOption: true,
      usage: null,
      tokensPerSec: 0,
      settings: SETTINGS,
      now: 1000,
    });
    const composer = dockWithChips.c?.find((n) => n.id === "dock.composer");
    const chipsRow = composer?.c?.find((n) => n.id === "dock.composer.chips");
    expect(chipsRow?.p?.hidden).toBe(false);
    expect(chipsRow?.c?.length).toBe(2);
    const imgChip = chipsRow?.c?.[0];
    expect(imgChip?.k).toBe("attachment");
    expect(imgChip?.p?.blob).toBe("blob-img-1");
    expect(imgChip?.p?.removable).toBe(true);
    expect(imgChip?.p?.meta).toBe("PNG · 1920×1080 · 142 KB");
    const pasteChip = chipsRow?.c?.[1];
    expect(pasteChip?.k).toBe("card");
    expect(pasteChip?.p?.role).toBe("omp.composer.chip");
    expect(pasteChip?.p?.actions).toEqual({ click: "remove-paste=1" });

    // Prompt node renders omp.user.images thumbnails
    const main = buildMainRegion({
      agentName: "Antigravity",
      agentVersion: "1.5.31",
      cwd: "/workspace",
      modelLabel: "Gemini 4 Neon",
      modeLabel: "Default",
      effortLabel: "High",
      connecting: false,
      connectionError: null,
      items: [{ id: "p-img", kind: "prompt", at: 1000, text: "Inspect this", images: [img] }],
      settings: SETTINGS,
      now: 2000,
    });
    const promptNode = main.c?.find((n) => n.id === "main.p-img");
    const imgsRow = promptNode?.c?.find((n) => n.id === "main.p-img.images");
    expect(imgsRow?.p?.role).toBe("omp.user.images");
    expect(imgsRow?.c?.[0]?.k).toBe("image");
    expect(imgsRow?.c?.[0]?.p?.role).toBe("omp.user.image");
    expect(imgsRow?.c?.[0]?.p?.blob).toBe("blob-img-1");

    // Rich autocomplete popup preserves distinct icons, mark spans, value, hint, tone, and footer status
    const compLayer = buildLayerRegion({
      overlay: { type: "none" },
      permission: null,
      completion: {
        trigger: { kind: "slash", triggerStart: 0, queryStart: 1, queryEnd: 3, query: "mo" },
        preFiltered: true,
        selectedId: "cmd:model",
        statusText: "2 commands · ↑↓ navigate · Tab complete",
        items: [
          {
            id: "cmd:model",
            label: "/model",
            detail: "Switch Antigravity model",
            icon: "sparkle",
            tone: "accent",
            value: "Neon (High)",
            hint: ["alt", "p"],
            hits: [[1, 3]],
          },
          {
            id: "cmd:mode",
            label: "/mode",
            detail: "Switch mode",
            icon: "sliders",
            tone: "accent",
            value: "Default",
            hint: ["alt", "m"],
            hits: [[1, 3]],
          },
        ],
      },
    });
    const selectCol = compLayer.c?.[0]?.c?.[0];
    const listNode = selectCol?.c?.[0];
    expect(listNode?.p?.max).toEqual({ lines: 10 });
    expect(listNode?.p?.filter).toBeUndefined();
    const firstItem = listNode?.c?.[0];
    expect(firstItem?.p?.icon).toBe("sparkle");
    expect(firstItem?.p?.tone).toBe("accent");
    expect(firstItem?.p?.label).toEqual([
      { t: "mo", s: "mark" },
      { t: "del" },
    ]);
    expect(firstItem?.p?.value).toEqual([{ t: "Neon (High)", s: "muted" }]);
    expect(firstItem?.p?.hint).toEqual(["alt", "p"]);
    const statusNode = selectCol?.c?.find((n) => n.id === "layer.complete.select.status");
    expect(statusNode?.p?.spans).toEqual([
      { t: "2 commands · ↑↓ navigate · Tab complete", s: "muted" },
    ]);

    // Inline argument ghost hint after `/ck:cook `
    expect(
      computeInlineArgHint("/ck:cook ", 9, (cmd) => (cmd === "ck:cook" ? "[--interactive | --fast] <task>" : undefined)),
    ).toBe("[--interactive | --fast] <task>");
  });

  test("renders dock todo HUD checklist, hostChips, and attachment variant", () => {
    const dock = buildDockRegion({
      draftText: "",
      cursor: 0,
      decor: [],
      attachedImages: [
        {
          id: "img1",
          name: "snap.png",
          mimeType: "image/png",
          data: "AA==",
          width: 100,
          height: 100,
          size: 1200,
          blobId: "blob-1",
        },
      ],
      busy: false,
      connecting: false,
      workingLabel: "Working",
      turnStartedAt: null,
      queuedPrompts: [],
      hasPendingPermission: false,
      hasModalOverlay: false,
      modelLabel: "Gemini 4 Neon",
      modeLabel: "Default",
      effortLevel: "high",
      hasModeOption: true,
      hasEffortOption: true,
      usage: null,
      tokensPerSec: 0,
      planEntries: [
        { content: "Inspect codebase", status: "completed", priority: "high" },
        { content: "Run tests", status: "in_progress", priority: "medium" },
      ],
      settings: {
        ...SETTINGS,
        showTodoHud: true,
        attachmentStyle: "tile",
        hostChips: ["place", "git"],
      },
      now: 1000,
    });

    const todoRow = dock.c?.find((n) => n.id === "dock.todo");
    expect(todoRow?.k).toBe("row");
    const checklist = todoRow?.c?.find((n) => n.id === "dock.todo.checklist");
    expect(checklist?.k).toBe("checklist");
    expect(checklist?.p?.mode).toBe("hud");

    const composer = dock.c?.find((n) => n.id === "dock.composer");
    const chips = composer?.c?.find((n) => n.id === "dock.composer.chips");
    expect(chips?.c?.[0]?.p?.variant).toBe("tile");

    const bar = composer?.c?.find((n) => n.id === "dock.composer.bar");
    expect(bar?.p?.hostChips).toEqual(["place", "git"]);
  });

  test("renders tool inline approvals, exit badge, intent, preview lines, json fallback, and toasts", () => {
    const main = buildMainRegion({
      agentName: "Google Antigravity",
      agentVersion: "1.5.32",
      cwd: "/workspace",
      modelLabel: "Gemini 4 Neon",
      modeLabel: "Default",
      effortLabel: "High",
      connecting: false,
      connectionError: null,
      supportsJsonKind: true,
      settings: { ...SETTINGS, toolPreviewLines: 14 },
      now: 2000,
      toast: {
        id: 7,
        text: "Copied to clipboard",
        sub: "2 lines",
        tone: "success",
        ttl: 3000,
      },
      items: [
        {
          id: "t-bash-ask",
          kind: "tool",
          at: 1000,
          data: {
            id: "t-bash-ask",
            toolCallId: "tc-bash-ask",
            name: "bash",
            title: "bun test",
            kind: "execute",
            status: "failed",
            startedAt: 1000,
            endedAt: 1500,
            exitCode: 2,
            intent: "Verify unit test suite",
            rawInput: { command: "bun test" },
            content: [],
            locations: [],
            pendingApproval: {
              title: "Run bun test?",
              selectedOptionId: "allow_session",
              options: [
                { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
                { optionId: "allow_session", name: "Allow session", kind: "allow_always" },
                { optionId: "deny", name: "Deny", kind: "reject_once" },
              ],
            },
          },
        },
        {
          id: "t-json",
          kind: "tool",
          at: 1600,
          data: {
            id: "t-json",
            toolCallId: "tc-json",
            name: "custom_lookup",
            title: "Inspect JSON payload",
            kind: "other",
            status: "completed",
            startedAt: 1600,
            endedAt: 1800,
            rawOutput: { ok: true, count: 4 },
            content: [],
            locations: [],
            pendingApproval: {
              title: "Read payload?",
              selectedOptionId: "allow_once",
              options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
            },
          },
        },
      ],
    });

    const bashNode = main.c?.find((n) => n.id === "main.tool:tc-bash-ask");
    expect(bashNode?.p?.status).toBe("ask");
    expect(bashNode?.p?.confirm).toBe("scopes");
    expect(bashNode?.p?.exit).toBe(2);
    expect(bashNode?.p?.intent).toBe("Verify unit test suite");
    expect(bashNode?.p?.tools).toEqual([{ id: "copy", label: "Copy" }]);
    expect(bashNode?.p?.ask).toMatchObject({
      text: "Run bun test?",
      scope: "allow_session",
    });

    const jsonTool = main.c?.find((n) => n.id === "main.tool:tc-json");
    expect(jsonTool?.p?.status).toBe("ask");
    expect(jsonTool?.p?.confirm).toBe("card");
    expect(jsonTool?.p?.preview).toEqual({ lines: 14 });
    expect(jsonTool?.p?.tools).toEqual([{ id: "copy", label: "Copy" }]);
    expect(jsonTool?.c?.[0]).toMatchObject({
      id: "main.tool:tc-json.raw",
      k: "json",
      p: { key: "raw", value: { ok: true, count: 4 }, open: 1 },
    });

    const toastNode = main.c?.find((n) => n.id === "main.toast.7");
    expect(toastNode).toMatchObject({
      k: "toast",
      p: {
        text: "Copied to clipboard",
        sub: "2 lines",
        tone: "success",
        ttl: 3000,
      },
    });
  });

  test("renders rich pickers, liquid scope-bar autocomplete, and /context stats panel", () => {
    const richLayer = buildLayerRegion({
      autocompleteStyle: "bar",
      overlay: {
        type: "picker",
        state: {
          kind: "skills",
          title: "Skills & Commands",
          noun: "skills",
          query: "",
          selectedId: "ck:cook",
          currentId: null,
          loading: false,
          error: null,
          scopes: [
            { id: "all", label: "All", count: 2 },
            { id: "built-in", label: "Built-in", count: 1 },
            { id: "project", label: "Project", count: 1 },
          ],
          scope: "built-in",
          scopeStyle: "rail",
          tabs: [
            { id: "all", label: "All", count: 2 },
            { id: "recent", label: "Recent", count: 1 },
          ],
          tab: "all",
          previewMode: "aside",
          previewChildren: [
            { id: "layer.skills.preview.body", k: "md", p: { key: "body", text: "# Cook" } },
          ],
          confirm: { text: "Run selected skill?", act: "run", label: "Run" },
          items: [
            {
              id: "ck:cook",
              label: "/ck:cook",
              detail: "Implement features",
              scopeId: "built-in",
              mark: { text: "G", icon: "provider:google" },
              badges: [{ text: "skill", tone: "accent" }],
            },
            {
              id: "local:lint",
              label: "/local:lint",
              detail: "Project linter",
              scopeId: "project",
            },
          ],
        },
      },
      completion: null,
      permission: null,
    });

    const skillsPicker = richLayer.c?.find((n) => n.id === "layer.skills");
    expect(skillsPicker?.k).toBe("picker");
    expect(skillsPicker?.p?.scopeStyle).toBe("rail");
    expect(skillsPicker?.p?.scope).toBe("built-in");
    expect(skillsPicker?.p?.preview).toBe("aside");
    expect(skillsPicker?.p?.confirm).toEqual({
      text: "Run selected skill?",
      act: "run",
      label: "Run",
    });
    expect((skillsPicker?.p?.items as Array<{ id: string }>).map((i) => i.id)).toEqual(["ck:cook"]);
    expect(skillsPicker?.c?.[0]?.id).toBe("layer.skills.preview.body");

    const barLayer = buildLayerRegion({
      autocompleteStyle: "bar",
      overlay: { type: "none" },
      completion: {
        trigger: { kind: "slash", triggerStart: 0, queryStart: 1, queryEnd: 3, query: "ck" },
        selectedId: "ck:cook",
        scopes: [
          { id: "all", label: "All", count: 1 },
          { id: "skills", label: "Skills", count: 1 },
        ],
        scope: "skills",
        items: [
          {
            id: "ck:cook",
            label: "/ck:cook",
            detail: "Implement features",
            group: "Skills",
            value: "[--fast]",
            icon: "layers",
          },
        ],
      },
      permission: null,
    });

    const barComplete = barLayer.c?.find((n) => n.id === "layer.complete");
    expect(barComplete?.k).toBe("picker");
    expect(barComplete?.p?.modal).toBe(false);
    expect(barComplete?.p?.search).toBe("bar");
    expect(barComplete?.p?.anchor).toEqual({
      caret: DRAFT_EDITOR_ID,
      query: { from: 1, to: 3 },
    });
    expect(barComplete?.p?.scope).toBe("skills");

    const ctxLayer = buildLayerRegion({
      overlay: {
        type: "context",
        data: {
          sessionId: "sess-123",
          cwd: "D:/Vsense/Light/platform",
          modelLabel: "Orchestrator (Neon)",
          effortLabel: "High",
          modeLabel: "Default",
          isOrchestrator: true,
          orchestratorSummary: "Neon H -> Hydrogen H",
          usage: { used: 250000, size: 1000000 },
          turnCount: 4,
          skillCount: 12,
          toolCount: 9,
        },
      },
      completion: null,
      permission: null,
    });

    const ctxOverlay = ctxLayer.c?.find((n) => n.id === "layer.context");
    expect(ctxOverlay?.k).toBe("overlay");
    expect(ctxOverlay?.p?.role).toBe("omp.overlay.context");
    const ctxBody = ctxOverlay?.c?.find((n) => n.id === "layer.context.body");
    expect(ctxBody?.c?.some((n) => n.id === "layer.context.body.stats" && n.k === "stats")).toBe(true);
    expect(ctxBody?.c?.some((n) => n.id === "layer.context.body.meter" && n.k === "meter")).toBe(true);
    const kvNode = ctxBody?.c?.find((n) => n.id === "layer.context.body.kv");
    expect(kvNode?.k).toBe("kv");
    expect(kvNode?.p?.items).toContainEqual({ k: "Orchestrator", v: "Neon H -> Hydrogen H" });

    // Quota bar segment in dock + omp.overlay.usage modal
    const quotaSnap = {
      fetchedAt: Date.parse("2026-12-17T08:05:00Z"),
      groups: [
        {
          name: "Gemini Models",
          description: "Gemini 4 Neon, Orchestrator (Neon)",
          buckets: [
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remainingFraction: 0.93,
              usedFraction: 0.07,
              remainingPct: 93,
              usedPct: 7,
              resetTime: "2026-12-17T11:57:24Z",
            },
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remainingFraction: 0.43,
              usedFraction: 0.57,
              remainingPct: 43,
              usedPct: 57,
              resetTime: "2026-12-22T14:57:24Z",
            },
          ],
        },
      ],
    };

    const dockWithQuota = buildDockRegion({
      draftText: "",
      cursor: 0,
      decor: [],
      busy: false,
      connecting: false,
      workingLabel: "Working",
      turnStartedAt: null,
      queuedPrompts: [],
      hasPendingPermission: false,
      hasModalOverlay: false,
      modelLabel: "Orchestrator (Neon)",
      modeLabel: "Default",
      effortLevel: "High",
      hasModeOption: true,
      hasEffortOption: true,
      usage: { used: 10000, size: 1000000 },
      quota: quotaSnap,
      tokensPerSec: 0,
      settings: SETTINGS,
      now: Date.parse("2026-12-17T08:05:00Z"),
    });
    const composerBar = dockWithQuota.c?.find((n) => n.id === "dock.composer")?.c?.find((n) => n.id === "dock.composer.bar");
    const extras = composerBar?.c?.find((n) => n.id === "dock.composer.bar.extras");
    const quotaSeg = extras?.c?.find((n) => n.id === "dock.composer.bar.extras.quota");
    expect(quotaSeg?.p?.role).toBe("omp.composer.usage");
    expect(quotaSeg?.p?.text).toBe("5h 93% · wk 43%");
    expect(quotaSeg?.p?.actions).toEqual({ click: "open-usage" });

    const usageLayer = buildLayerRegion({
      overlay: {
        type: "usage",
        data: {
          snapshot: quotaSnap,
          loading: false,
          activeModelLabel: "Orchestrator (Neon)",
          sessionUsage: { used: 10000, size: 1000000 },
          turnCount: 3,
          now: Date.parse("2026-12-17T08:05:00Z"),
        },
      },
      completion: null,
      permission: null,
    });
    const usageOverlay = usageLayer.c?.find((n) => n.id === "layer.usage");
    expect(usageOverlay?.p?.role).toBe("omp.overlay.usage");
    const usageBody = usageOverlay?.c?.find((n) => n.id === "layer.usage.body");
    expect(usageBody?.c?.some((n) => n.id === "layer.usage.body.stats" && n.k === "stats")).toBe(true);
    expect(usageBody?.c?.some((n) => n.id === "layer.usage.body.group.0" && n.k === "card")).toBe(true);
    const usageFoot = usageOverlay?.c?.find((n) => n.id === "layer.usage.foot");
    expect(usageFoot?.c?.some((n) => n.id === "layer.usage.foot.refresh")).toBe(true);

    // YOLO mode renders warning tone and bolt icon in the composer mode chip
    const yoloDock = buildDockRegion({
      draftText: "",
      cursor: 0,
      decor: [],
      busy: false,
      connecting: false,
      workingLabel: "Working",
      turnStartedAt: null,
      queuedPrompts: [],
      hasPendingPermission: false,
      hasModalOverlay: false,
      modelLabel: "Gemini 4 Neon",
      modeLabel: "YOLO",
      isYoloMode: true,
      effortLevel: "High",
      hasModeOption: true,
      hasEffortOption: true,
      usage: null,
      tokensPerSec: 0,
      settings: SETTINGS,
      now: 2000,
    });
    const yoloBar = yoloDock.c?.find((n) => n.id === "dock.composer")?.c?.find((n) => n.id === "dock.composer.bar");
    const yoloModeChip = yoloBar?.c?.find((n) => n.id === "dock.composer.bar.mode");
    expect(yoloModeChip?.p?.tone).toBe("warning");
    expect(yoloModeChip?.c?.find((n) => n.id === "dock.composer.bar.mode.icon")?.p).toMatchObject({
      name: "bolt",
      tone: "warning",
    });
    expect(yoloModeChip?.c?.find((n) => n.id === "dock.composer.bar.mode.name")?.p).toMatchObject({
      text: "YOLO",
      tone: "warning",
    });
  });
});
