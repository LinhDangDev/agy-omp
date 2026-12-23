import { describe, expect, test } from "bun:test";
import {
  buildPrefsNode,
  buildPrefsPages,
  DEFAULT_HOST_CHIPS,
  DEFAULT_ORCH_EXECUTOR,
  DEFAULT_ORCH_PLANNER,
  DEFAULT_TOOL_PREVIEW_LINES,
  getVisiblePrefsRows,
  getVisiblePrefsSections,
  PREFS_NODE_ID,
  type PrefsBuildContext,
  type PrefsState,
} from "../src/ui/prefs.ts";
import type { UiSettings } from "../src/ui/transcript.ts";

const VALID_PREFS_ICONS = new Set(["cpu", "sliders", "ink", "keyboard", "help"]);

function makeSettings(overrides: Partial<UiSettings> = {}): UiSettings {
  return {
    diffMode: "auto",
    foldThinking: false,
    toolPreviewLines: DEFAULT_TOOL_PREVIEW_LINES,
    showRate: true,
    showUsage: true,
    syncAgySettings: true,
    permissionStyle: "inline",
    showTodoHud: true,
    useToasts: true,
    attachmentStyle: "tile",
    autocompleteStyle: "bar",
    hostChips: [...DEFAULT_HOST_CHIPS],
    ...overrides,
  };
}

function makePrefsContext(overrides: Partial<PrefsBuildContext> = {}): PrefsBuildContext {
  return {
    settings: makeSettings(),
    configOptions: [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "orchestrator-neon",
        options: [
          { value: "orchestrator-neon", name: "Orchestrator (Neon)" },
          { value: "gemini-4-neon", name: "Gemini 4 Neon" },
        ],
      },
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        type: "select",
        currentValue: "default",
        options: [
          { value: "default", name: "Default" },
          { value: "plan", name: "Plan" },
        ],
      },
      {
        id: "thought_level",
        name: "Thinking",
        category: "thought_level",
        type: "select",
        currentValue: "high",
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      },
      {
        id: "auto_approve",
        name: "Auto approve safe reads",
        description: "Skip prompt for read-only workspace checks",
        type: "boolean",
        currentValue: true,
      },
      {
        id: "sandbox_mode",
        name: "Sandbox profile",
        type: "select",
        currentValue: "workspace",
        options: [
          { value: "workspace", name: "Workspace" },
          { value: "strict", name: "Strict" },
        ],
      },
    ],
    legacyModels: {
      currentModelId: "orchestrator-neon",
      availableModels: [
        { modelId: "orchestrator-neon", name: "Orchestrator (Neon)" },
        { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
        { modelId: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)" },
      ],
    },
    modes: {
      currentModeId: "default",
      availableModes: [
        { id: "default", name: "Default" },
        { id: "plan", name: "Plan" },
      ],
    },
    modelId: "orchestrator-neon",
    modelLabel: "Orchestrator (Neon)",
    modeId: "default",
    effortValue: "high",
    effortSteps: [
      { id: "low", label: "Low" },
      { id: "high", label: "High" },
    ],
    orchestrator: {
      planner: DEFAULT_ORCH_PLANNER,
      executor: DEFAULT_ORCH_EXECUTOR,
    },
    isOrchestrator: true,
    ...overrides,
  };
}

describe("Native OMP Prefs Builder", () => {
  test("builds 5 prefs pages with valid icons and accurate per-page changed counters", () => {
    const defaultCtx = makePrefsContext();
    const defaultPages = buildPrefsPages(defaultCtx);

    expect(defaultPages.map((p) => p.id)).toEqual([
      "models",
      "session",
      "display",
      "composer",
      "shortcuts",
    ]);
    for (const p of defaultPages) {
      expect(VALID_PREFS_ICONS.has(p.icon)).toBe(true);
      expect(p.changed).toBeUndefined();
    }

    const modifiedCtx = makePrefsContext({
      settings: makeSettings({
        syncAgySettings: false, // models (+1)
        permissionStyle: "modal", // session (+1)
        diffMode: "split", // display (+1)
        useToasts: false, // display (+2)
        autocompleteStyle: "list", // composer (+1)
      }),
      orchestrator: {
        planner: "Gemini 4 Carbon (High)", // models (+2)
        executor: DEFAULT_ORCH_EXECUTOR,
      },
    });
    const modifiedPages = buildPrefsPages(modifiedCtx);
    const byId = Object.fromEntries(modifiedPages.map((p) => [p.id, p]));

    expect(byId.models?.changed).toBe(2);
    expect(byId.session?.changed).toBe(1);
    expect(byId.display?.changed).toBe(2);
    expect(byId.composer?.changed).toBe(1);
    expect(byId.shortcuts?.changed).toBeUndefined();
  });

  test("buildPrefsNode renders active page sections, controls, and ACP extra options", () => {
    const ctx = makePrefsContext();
    const sessionState: PrefsState = {
      page: "session",
      query: "",
      cursor: 1,
      focus: "sections",
      editing: { row: "ui:permissionStyle" },
    };

    const node = buildPrefsNode(sessionState, ctx);
    expect(node.id).toBe(PREFS_NODE_ID);
    expect(node.k).toBe("prefs");
    expect(node.p?.title).toBe("Antigravity Settings");
    expect(node.p?.page).toBe("session");
    expect(node.p?.cursor).toBe(1);
    expect(node.p?.focus).toBe("sections");
    expect(node.p?.editing).toEqual({ row: "ui:permissionStyle" });

    const sections = getVisiblePrefsSections(sessionState, ctx);
    expect(sections.map((s) => s.id)).toEqual(["execution", "acp-extra"]);
    // Without a search query, sections belong to the active page without page badges
    expect(sections[0]?.page).toBeUndefined();
    expect(sections[0]?.rows.map((r) => r.id)).toEqual(["ui:permissionStyle", "mode"]);
    const modeRow = sections[0]?.rows.find((r) => r.id === "mode");
    expect(modeRow?.control.k).toBe("choice");
    if (modeRow?.control.k === "choice") {
      expect(modeRow.control.style).toBe("menu");
      expect(modeRow.control.options.map((o) => o.value)).toEqual(["default", "plan", "yolo"]);
      for (const opt of modeRow.control.options) {
        if (opt.detail) {
          expect(opt.detail).not.toContain("\n");
          expect(opt.detail.length).toBeLessThanOrEqual(28);
        }
      }
    }

    const yoloRows = getVisiblePrefsRows(
      { page: "session", query: "", cursor: 0, focus: null },
      makePrefsContext({ modeId: "yolo" }),
    );
    const yoloModeRow = yoloRows.find((r) => r.id === "mode");
    if (yoloModeRow?.control.k === "choice") {
      expect(yoloModeRow.control.value).toBe("yolo");
    }

    // Verify ACP extra options exclude duplicate model/mode/thought_level options
    const acpExtraRows = sections[1]?.rows ?? [];
    expect(acpExtraRows.map((r) => r.id)).toEqual(["acp:auto_approve", "acp:sandbox_mode"]);
    expect(acpExtraRows[0]?.control).toEqual({ k: "switch", on: true });
    expect(acpExtraRows[1]?.control.k).toBe("choice");

    // Verify control kinds across composer, display, models, and shortcuts pages
    const composerRows = getVisiblePrefsRows({ page: "composer", query: "", cursor: 0, focus: null }, ctx);
    expect(composerRows.find((r) => r.id === "ui:autocompleteStyle")?.control.k).toBe("choice");
    expect(composerRows.find((r) => r.id === "ui:hostChips")?.control).toMatchObject({
      k: "multi",
      values: DEFAULT_HOST_CHIPS,
    });

    const displayRows = getVisiblePrefsRows({ page: "display", query: "", cursor: 0, focus: null }, ctx);
    expect(displayRows.find((r) => r.id === "ui:toolPreviewLines")?.control).toMatchObject({
      k: "number",
      value: DEFAULT_TOOL_PREVIEW_LINES,
      min: 3,
      max: 30,
    });

    const modelRows = getVisiblePrefsRows({ page: "models", query: "", cursor: 0, focus: null }, ctx);
    expect(modelRows.find((r) => r.id === "orch:reload")?.control).toMatchObject({
      k: "action",
      act: "orch-reload",
    });

    const shortcutRows = getVisiblePrefsRows({ page: "shortcuts", query: "", cursor: 0, focus: null }, ctx);
    expect(shortcutRows.find((r) => r.id === "key:context")?.control).toEqual({
      k: "keys",
      keys: [["alt", "i"]],
    });
  });

  test("searches across all prefs pages and annotates matched sections with page IDs", () => {
    const ctx = makePrefsContext();
    const searched = getVisiblePrefsSections(
      { page: "models", query: "toast", cursor: 0, focus: null },
      ctx,
    );

    expect(searched.length).toBe(1);
    expect(searched[0]?.page).toBe("display");
    expect(searched[0]?.rows.map((r) => r.id)).toEqual(["ui:useToasts"]);

    const crossPage = getVisiblePrefsSections(
      { page: "shortcuts", query: "host", cursor: 0, focus: null },
      ctx,
    );
    expect(crossPage.length).toBe(1);
    expect(crossPage[0]?.page).toBe("composer");
    expect(crossPage[0]?.rows.map((r) => r.id)).toEqual(["ui:hostChips"]);
  });
});
