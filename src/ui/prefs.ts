import {
  type AgyOrchestratorConfig,
  formatOrchestratorSummary,
  getOrchestratorWorkerCandidates,
  matchOrchestratorPreset,
  ORCHESTRATOR_PRESETS,
} from "../acp/agy-settings.ts";
import {
  YOLO_MODE_ID,
  YOLO_MODE_LABEL,
} from "../acp/omp-settings.ts";
import {
  type AcpConfigOption,
  type AcpLegacyModelState,
  type AcpSessionModeState,
  flattenConfigOptions,
} from "../acp/types.ts";
import type { TspNode } from "../tsp/types.ts";
import type { UiSettings } from "./transcript.ts";

export const PREFS_NODE_ID = "layer.prefs";

export type PrefsPageId = "models" | "session" | "display" | "composer" | "shortcuts";

export interface PrefsEditingState {
  row: string;
  option?: string;
  draft?: string;
  cursor?: number;
}

export interface PrefsState {
  page: PrefsPageId;
  query: string;
  cursor: number;
  focus: string | null;
  editing?: PrefsEditingState;
}

export interface PrefsChoiceOption {
  value: string;
  label?: string;
  detail?: string;
}

export type PrefsControl =
  | { k: "switch"; on: boolean }
  | {
      k: "choice";
      value: string;
      options: PrefsChoiceOption[];
      style?: "auto" | "segmented" | "menu";
      mono?: boolean;
    }
  | {
      k: "number";
      value: number;
      min?: number;
      max?: number;
      step?: number;
      unit?: string;
      labels?: Record<string, string>;
    }
  | {
      k: "text";
      value: string;
      placeholder?: string;
      secret?: boolean;
      mono?: boolean;
    }
  | { k: "keys"; keys: string[][] }
  | {
      k: "multi";
      values: string[];
      options: PrefsChoiceOption[];
      ordered?: boolean;
    }
  | { k: "action"; act?: string; label?: string };

export interface PrefsRowDef {
  id: string;
  label: string;
  hint?: string;
  warning?: string;
  disabled?: string;
  changed?: boolean;
  defaultLabel?: string;
  control: PrefsControl;
}

export interface PrefsSectionDef {
  id: string;
  title: string;
  page: PrefsPageId;
  rows: PrefsRowDef[];
}

export interface PrefsPageMeta {
  id: PrefsPageId;
  label: string;
  group: string;
  icon: string;
  lead: string;
  changed?: number;
}

export interface PrefsBuildContext {
  settings: UiSettings;
  configOptions: AcpConfigOption[];
  legacyModels: AcpLegacyModelState | null;
  modes: AcpSessionModeState | null;
  modelId: string;
  modelLabel: string;
  modeId: string;
  effortValue: string | null;
  effortSteps: Array<{ id: string; label: string }>;
  orchestrator: AgyOrchestratorConfig;
  isOrchestrator: boolean;
}

export const PREFS_PAGE_ORDER: PrefsPageId[] = [
  "models",
  "session",
  "display",
  "composer",
  "shortcuts",
];

const PAGE_DEFS: Array<{
  id: PrefsPageId;
  label: string;
  group: string;
  icon: string;
  lead: string;
}> = [
  {
    id: "models",
    label: "Models & Orchestrator",
    group: "Agent",
    icon: "cpu",
    lead: "Select the active Antigravity model, reasoning effort, and Orchestrator Planner → Worker pairing.",
  },
  {
    id: "session",
    label: "Session & ACP",
    group: "Agent",
    icon: "sliders",
    lead: "Configure execution mode, tool approval style, and Antigravity ACP session options.",
  },
  {
    id: "display",
    label: "Display & Chat",
    group: "Appearance",
    icon: "ink",
    lead: "Tune diffs, thinking blocks, tool previews, todo HUD pill, and toast notifications.",
  },
  {
    id: "composer",
    label: "Composer & Input",
    group: "Appearance",
    icon: "keyboard",
    lead: "Customize inline autocomplete style, image attachment chips, and status bar host chips.",
  },
  {
    id: "shortcuts",
    label: "Shortcuts",
    group: "Reference",
    icon: "help",
    lead: "Keyboard shortcuts available across the composer, pickers, and transcript.",
  },
];

export const DEFAULT_HOST_CHIPS: Array<"place" | "git" | "pull"> = ["place", "git", "pull"];
export const DEFAULT_ORCH_PLANNER = "Gemini 4 Neon (High)";
export const DEFAULT_ORCH_EXECUTOR = "Gemini 4 Hydrogen (High)";
export const DEFAULT_TOOL_PREVIEW_LINES = 10;

function isModelConfig(opt: AcpConfigOption): boolean {
  return opt.category === "model" || (/model/i.test(opt.id) && opt.type === "select");
}

function isModeConfig(opt: AcpConfigOption): boolean {
  return opt.category === "mode" || (/^mode$/i.test(opt.id) && opt.type === "select");
}

function isEffortConfig(opt: AcpConfigOption): boolean {
  return opt.category === "thought_level" || (/(effort|thought|reason)/i.test(opt.id) && opt.type === "select");
}

function buildModelChoices(ctx: PrefsBuildContext): PrefsChoiceOption[] {
  const modelOpt = ctx.configOptions.find(isModelConfig);
  if (modelOpt && modelOpt.type === "select") {
    const flat = flattenConfigOptions(modelOpt.options);
    if (flat.length > 0) {
      return flat.map((o) => ({
        value: o.value,
        label: o.name,
        ...(o.description ? { detail: o.description } : {}),
      }));
    }
  }
  if (ctx.legacyModels && ctx.legacyModels.availableModels.length > 0) {
    return ctx.legacyModels.availableModels.map((m) => ({
      value: m.modelId,
      label: m.name,
      ...(m.description ? { detail: m.description } : {}),
    }));
  }
  const fallbackVal = ctx.modelId || ctx.modelLabel || "default";
  return [{ value: fallbackVal, label: ctx.modelLabel || fallbackVal }];
}

const COMPACT_MODE_DETAILS: Record<string, string> = {
  default: "Ask before edits & tools",
  "accept-edits": "Auto-approve file edits",
  auto: "Auto-approve safe actions",
  plan: "Read-only planning mode",
  [YOLO_MODE_ID]: "Auto-approve all tools",
};

function formatPrefsModeDetail(
  modeId: string,
  rawDescription?: string | null,
): string | undefined {
  const compact = COMPACT_MODE_DETAILS[modeId.trim().toLowerCase()];
  if (compact) return compact;
  if (!rawDescription) return undefined;
  const single = rawDescription.replace(/\s+/g, " ").trim();
  if (!single) return undefined;
  return single.length <= 26 ? single : `${single.slice(0, 25).trimEnd()}…`;
}

function buildModeChoices(ctx: PrefsBuildContext): PrefsChoiceOption[] {
  const choices: PrefsChoiceOption[] = [];
  const modeOpt = ctx.configOptions.find(isModeConfig);
  if (modeOpt && modeOpt.type === "select") {
    const flat = flattenConfigOptions(modeOpt.options);
    for (const o of flat) {
      const detail = formatPrefsModeDetail(o.value, o.description);
      choices.push({
        value: o.value,
        label: o.name,
        ...(detail ? { detail } : {}),
      });
    }
  }
  if (choices.length === 0 && ctx.modes && ctx.modes.availableModes.length > 0) {
    for (const m of ctx.modes.availableModes) {
      const detail = formatPrefsModeDetail(m.id, m.description);
      choices.push({
        value: m.id,
        label: m.name,
        ...(detail ? { detail } : {}),
      });
    }
  }
  if (choices.length === 0) {
    const detail = formatPrefsModeDetail("default");
    choices.push({
      value: "default",
      label: "Default",
      ...(detail ? { detail } : {}),
    });
  }
  if (!choices.some((c) => c.value.toLowerCase() === YOLO_MODE_ID)) {
    const detail = formatPrefsModeDetail(YOLO_MODE_ID);
    choices.push({
      value: YOLO_MODE_ID,
      label: YOLO_MODE_LABEL,
      ...(detail ? { detail } : {}),
    });
  }
  return choices;
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((v, i) => v === b[i]);
}

export function buildPrefsSections(ctx: PrefsBuildContext): PrefsSectionDef[] {
  const sections: PrefsSectionDef[] = [];

  // 1. Models & Orchestrator
  const modelChoices = buildModelChoices(ctx);
  const currentModelVal =
    modelChoices.find((c) => c.value === ctx.modelId)?.value ??
    modelChoices[0]?.value ??
    ctx.modelId;

  const effortOptions: PrefsChoiceOption[] =
    ctx.effortSteps.length > 0
      ? ctx.effortSteps.map((s) => ({ value: s.id, label: s.label }))
      : [{ value: "none", label: "N/A" }];
  const currentEffortVal =
    ctx.effortSteps.length > 0
      ? (ctx.effortValue ?? ctx.effortSteps[0]!.id)
      : "none";

  const syncAgyOn = ctx.settings.syncAgySettings !== false;

  const workerCandidates = getOrchestratorWorkerCandidates(ctx.legacyModels?.availableModels);
  const makeRoleOptions = (currentVal: string): PrefsChoiceOption[] => {
    const opts: PrefsChoiceOption[] = workerCandidates.map((c) => ({
      value: c.name,
      label: c.name,
      detail: c.group,
    }));
    if (currentVal && !opts.some((o) => o.value === currentVal)) {
      opts.unshift({ value: currentVal, label: currentVal });
    }
    return opts;
  };

  const matchedPreset = matchOrchestratorPreset(ctx.modelId || ctx.modelLabel, ctx.orchestrator);
  const presetOptions: PrefsChoiceOption[] = [
    ...ORCHESTRATOR_PRESETS.map((p) => ({
      value: p.id,
      label: p.label,
      detail: p.detail,
    })),
    {
      value: "custom",
      label: "Custom",
      detail: formatOrchestratorSummary(ctx.orchestrator),
    },
  ];

  sections.push({
    id: "active-model",
    title: "Active Model",
    page: "models",
    rows: [
      {
        id: "model",
        label: "Model",
        hint: "Antigravity model or Orchestrator profile for this session",
        control: {
          k: "choice",
          value: currentModelVal,
          options: modelChoices,
          style: "menu",
          mono: true,
        },
      },
      {
        id: "effort",
        label: "Thinking effort",
        hint: "Reasoning depth passed to Antigravity when supported by the model",
        ...(ctx.effortSteps.length === 0
          ? { disabled: "Current model has no separate effort selector" }
          : {}),
        control: {
          k: "choice",
          value: currentEffortVal,
          options: effortOptions,
          style: "auto",
        },
      },
      {
        id: "ui:syncAgySettings",
        label: "Sync default model with agy settings.json",
        hint: "Load saved model on startup and persist model switches",
        changed: !syncAgyOn,
        defaultLabel: "On",
        control: {
          k: "switch",
          on: syncAgyOn,
        },
      },
    ],
  });

  sections.push({
    id: "orchestrator",
    title: "Orchestrator Planner & Worker",
    page: "models",
    rows: [
      {
        id: "orch:planner",
        label: "Planner model",
        hint: "Saved to ~/.gemini/antigravity-cli/settings.json (orchestrator.planner)",
        changed: ctx.orchestrator.planner !== DEFAULT_ORCH_PLANNER,
        defaultLabel: DEFAULT_ORCH_PLANNER,
        control: {
          k: "choice",
          value: ctx.orchestrator.planner,
          options: makeRoleOptions(ctx.orchestrator.planner),
          style: "menu",
          mono: true,
        },
      },
      {
        id: "orch:executor",
        label: "Worker (Executor) model",
        hint: "Saved to ~/.gemini/antigravity-cli/settings.json (orchestrator.executor)",
        changed: ctx.orchestrator.executor !== DEFAULT_ORCH_EXECUTOR,
        defaultLabel: DEFAULT_ORCH_EXECUTOR,
        control: {
          k: "choice",
          value: ctx.orchestrator.executor,
          options: makeRoleOptions(ctx.orchestrator.executor),
          style: "menu",
          mono: true,
        },
      },
      {
        id: "orch:preset",
        label: "Orchestrator preset",
        hint: "Apply a one-click Neon or Carbon Planner → Worker pairing",
        control: {
          k: "choice",
          value: matchedPreset?.id ?? "custom",
          options: presetOptions,
          style: "menu",
        },
      },
      {
        id: "orch:reload",
        label: "Reload Orchestrator worker",
        hint: "Restart ACP worker now so updated planner/executor take effect",
        control: {
          k: "action",
          act: "orch-reload",
          label: "Reload worker",
        },
      },
    ],
  });

  // 2. Session & ACP
  const modeChoices = buildModeChoices(ctx);
  const currentModeVal =
    modeChoices.find((m) => m.value === ctx.modeId)?.value ?? modeChoices[0]!.value;
  const permStyle = ctx.settings.permissionStyle ?? "inline";

  sections.push({
    id: "execution",
    title: "Execution & Approvals",
    page: "session",
    rows: [
      {
        id: "ui:permissionStyle",
        label: "Permission prompts",
        hint: "Inline renders approval scopes directly inside the tool card like OMP",
        changed: permStyle !== "inline",
        defaultLabel: "Inline on tool",
        control: {
          k: "choice",
          value: permStyle,
          options: [
            { value: "inline", label: "Inline on tool", detail: "Show scopes strip inside tool card" },
            { value: "modal", label: "Bottom modal", detail: "Show modal overlay above dock" },
          ],
          style: "segmented",
        },
      },
      {
        id: "mode",
        label: "Execution mode",
        hint: "Controls how Antigravity edits files and requests tool permissions",
        ...(modeChoices.length <= 1 && !ctx.configOptions.some(isModeConfig) && !(ctx.modes?.availableModes.length)
          ? { disabled: "Antigravity ACP has not advertised additional modes" }
          : {}),
        control: {
          k: "choice",
          value: currentModeVal,
          options: modeChoices,
          style: "menu",
        },
      },
    ],
  });

  const extraAcpOpts = ctx.configOptions.filter(
    (o) => !isModelConfig(o) && !isModeConfig(o) && !isEffortConfig(o),
  );
  if (extraAcpOpts.length > 0) {
    sections.push({
      id: "acp-extra",
      title: "Antigravity ACP Options",
      page: "session",
      rows: extraAcpOpts.map((opt) => {
        if (opt.type === "boolean") {
          return {
            id: `acp:${opt.id}`,
            label: opt.name,
            ...(opt.description ? { hint: opt.description } : {}),
            control: {
              k: "switch",
              on: Boolean(opt.currentValue),
            },
          };
        }
        const flat = flattenConfigOptions(opt.options);
        const options: PrefsChoiceOption[] =
          flat.length > 0
            ? flat.map((o) => ({
                value: o.value,
                label: o.name,
                ...(o.description ? { detail: o.description } : {}),
              }))
            : [{ value: String(opt.currentValue), label: String(opt.currentValue) }];
        return {
          id: `acp:${opt.id}`,
          label: opt.name,
          ...(opt.description ? { hint: opt.description } : {}),
          control: {
            k: "choice",
            value: String(opt.currentValue),
            options,
            style: "menu",
          },
        };
      }),
    });
  }

  // 3. Display & Chat
  const showTodoHud = ctx.settings.showTodoHud !== false;
  const useToasts = ctx.settings.useToasts !== false;
  const previewLines = Math.max(3, Math.min(30, ctx.settings.toolPreviewLines || DEFAULT_TOOL_PREVIEW_LINES));

  sections.push({
    id: "transcript",
    title: "Transcript & Tools",
    page: "display",
    rows: [
      {
        id: "ui:diffMode",
        label: "Diff layout",
        hint: "Auto follows Tern Settings › Agents › Chat › Edits",
        changed: ctx.settings.diffMode !== "auto",
        defaultLabel: "Auto",
        control: {
          k: "choice",
          value: ctx.settings.diffMode,
          options: [
            { value: "auto", label: "Auto" },
            { value: "unified", label: "Unified" },
            { value: "split", label: "Split" },
          ],
          style: "segmented",
        },
      },
      {
        id: "ui:foldThinking",
        label: "Fold completed thinking",
        hint: "Collapse finished thinking sections after a turn finishes",
        changed: ctx.settings.foldThinking !== false,
        defaultLabel: "Off",
        control: {
          k: "switch",
          on: ctx.settings.foldThinking,
        },
      },
      {
        id: "ui:toolPreviewLines",
        label: "Tool preview lines",
        hint: "Visible lines on collapsed bash/edit tool cards before Show all",
        changed: previewLines !== DEFAULT_TOOL_PREVIEW_LINES,
        defaultLabel: `${DEFAULT_TOOL_PREVIEW_LINES} lines`,
        control: {
          k: "number",
          value: previewLines,
          min: 3,
          max: 30,
          step: 1,
          unit: " lines",
        },
      },
      {
        id: "ui:showTodoHud",
        label: "Todo HUD pill above composer",
        hint: "Show live plan progress pill docked above the composer",
        changed: !showTodoHud,
        defaultLabel: "On",
        control: {
          k: "switch",
          on: showTodoHud,
        },
      },
      {
        id: "ui:useToasts",
        label: "Toast notifications",
        hint: "Show floating glass toasts for copy, session, and clipboard notices",
        changed: !useToasts,
        defaultLabel: "On",
        control: {
          k: "switch",
          on: useToasts,
        },
      },
    ],
  });

  sections.push({
    id: "metrics",
    title: "Meters & Telemetry",
    page: "display",
    rows: [
      {
        id: "ui:showUsage",
        label: "Context window meter",
        hint: "Display token usage bar along the composer top edge",
        changed: !ctx.settings.showUsage,
        defaultLabel: "On",
        control: {
          k: "switch",
          on: ctx.settings.showUsage,
        },
      },
      {
        id: "ui:showRate",
        label: "Live token rate",
        hint: "Display streaming tok/s segment in the composer bar",
        changed: !ctx.settings.showRate,
        defaultLabel: "On",
        control: {
          k: "switch",
          on: ctx.settings.showRate,
        },
      },
    ],
  });

  // 4. Composer & Input
  const acStyle = ctx.settings.autocompleteStyle ?? "bar";
  const attStyle = ctx.settings.attachmentStyle ?? "tile";
  const hostChips = ctx.settings.hostChips ?? DEFAULT_HOST_CHIPS;

  sections.push({
    id: "composer-bar",
    title: "Composer Bar & Popups",
    page: "composer",
    rows: [
      {
        id: "ui:autocompleteStyle",
        label: "Inline autocomplete style",
        hint: "OMP Scope Bar pins a liquid filter bar beside the composer for / and @",
        changed: acStyle !== "bar",
        defaultLabel: "OMP Scope Bar",
        control: {
          k: "choice",
          value: acStyle,
          options: [
            { value: "bar", label: "OMP Scope Bar", detail: "Liquid bar + scope pills" },
            { value: "list", label: "Compact List", detail: "Caret-anchored menu list" },
          ],
          style: "segmented",
        },
      },
      {
        id: "ui:attachmentStyle",
        label: "Image attachment style",
        hint: "How pasted or dropped images appear in the composer tray",
        changed: attStyle !== "tile",
        defaultLabel: "Tiles",
        control: {
          k: "choice",
          value: attStyle,
          options: [
            { value: "tile", label: "Tiles" },
            { value: "chip", label: "Chips" },
            { value: "pill", label: "Pills" },
          ],
          style: "segmented",
        },
      },
      {
        id: "ui:hostChips",
        label: "Tern host status chips",
        hint: "Choose which Tern host chips appear in the composer bottom bar",
        changed: !sameStringArray(hostChips, DEFAULT_HOST_CHIPS),
        defaultLabel: "All",
        control: {
          k: "multi",
          values: [...hostChips],
          options: [
            { value: "place", label: "Folder" },
            { value: "git", label: "Git branch" },
            { value: "pull", label: "Pull request" },
          ],
        },
      },
    ],
  });

  // 5. Shortcuts
  sections.push({
    id: "keys-nav",
    title: "Pickers & Navigation",
    page: "shortcuts",
    rows: [
      {
        id: "key:model",
        label: "Switch model",
        control: { k: "keys", keys: [["alt", "p"], ["ctrl", "m"]] },
      },
      {
        id: "key:orch",
        label: "Orchestrator Planner & Worker",
        control: { k: "keys", keys: [["alt", "o"]] },
      },
      {
        id: "key:skills",
        label: "Browse & invoke skills",
        control: { k: "keys", keys: [["alt", "s"], ["ctrl", "k"]] },
      },
      {
        id: "key:mode",
        label: "Switch execution mode",
        control: { k: "keys", keys: [["alt", "m"]] },
      },
      {
        id: "key:effort",
        label: "Cycle thinking effort",
        control: { k: "keys", keys: [["shift", "tab"], ["alt", "t"]] },
      },
      {
        id: "key:context",
        label: "Open Context & Session panel",
        control: { k: "keys", keys: [["alt", "i"]] },
      },
    ],
  });

  sections.push({
    id: "keys-edit",
    title: "Transcript & Editing",
    page: "shortcuts",
    rows: [
      {
        id: "key:tools",
        label: "Toggle all tool outputs",
        control: { k: "keys", keys: [["ctrl", "o"]] },
      },
      {
        id: "key:todo",
        label: "Toggle plan to-do list",
        control: { k: "keys", keys: [["ctrl", "t"]] },
      },
      {
        id: "key:paste",
        label: "Paste image, file, or text",
        control: { k: "keys", keys: [["ctrl", "v"]] },
      },
      {
        id: "key:clear",
        label: "Clear draft (press twice)",
        control: { k: "keys", keys: [["esc"], ["esc"]] },
      },
    ],
  });

  return sections;
}

export function buildPrefsPages(ctx: PrefsBuildContext): PrefsPageMeta[] {
  const allSections = buildPrefsSections(ctx);
  const changedByPage = new Map<PrefsPageId, number>();

  for (const sec of allSections) {
    let count = changedByPage.get(sec.page) ?? 0;
    for (const row of sec.rows) {
      if (row.control.k === "action" || row.control.k === "keys") continue;
      if (row.changed) count += 1;
    }
    changedByPage.set(sec.page, count);
  }

  return PAGE_DEFS.map((p) => {
    const changed = changedByPage.get(p.id) ?? 0;
    return {
      ...p,
      ...(changed > 0 ? { changed } : {}),
    };
  });
}

export function getVisiblePrefsSections(
  state: PrefsState,
  ctx: PrefsBuildContext,
): Array<{ id: string; title: string; page?: PrefsPageId; rows: PrefsRowDef[] }> {
  const allSections = buildPrefsSections(ctx);
  const q = state.query.trim().toLowerCase();

  if (!q) {
    return allSections
      .filter((s) => s.page === state.page && s.rows.length > 0)
      .map((s) => ({
        id: s.id,
        title: s.title,
        rows: s.rows,
      }));
  }

  const tokens = q.split(/\s+/).filter(Boolean);
  const out: Array<{ id: string; title: string; page: PrefsPageId; rows: PrefsRowDef[] }> = [];

  for (const sec of allSections) {
    const secMatches = tokens.every((t) => sec.title.toLowerCase().includes(t));
    const rows = secMatches
      ? sec.rows
      : sec.rows.filter((r) => {
          const hay = `${r.label} ${r.hint ?? ""} ${r.id} ${sec.title}`.toLowerCase();
          return tokens.every((t) => hay.includes(t));
        });
    if (rows.length > 0) {
      out.push({
        id: sec.id,
        title: sec.title,
        page: sec.page,
        rows,
      });
    }
  }

  return out;
}

export function getVisiblePrefsRows(state: PrefsState, ctx: PrefsBuildContext): PrefsRowDef[] {
  return getVisiblePrefsSections(state, ctx).flatMap((s) => s.rows);
}

export function buildPrefsNode(state: PrefsState, ctx: PrefsBuildContext): TspNode {
  const pagesMeta = buildPrefsPages(ctx);
  const activeMeta = pagesMeta.find((p) => p.id === state.page) ?? pagesMeta[0]!;
  const sections = getVisiblePrefsSections(state, ctx);

  return {
    id: PREFS_NODE_ID,
    k: "prefs",
    p: {
      key: "prefs",
      title: "Antigravity Settings",
      lead: activeMeta.lead,
      pages: pagesMeta.map((p) => ({
        id: p.id,
        label: p.label,
        group: p.group,
        icon: p.icon,
        ...(p.changed ? { changed: p.changed } : {}),
      })),
      page: state.page,
      sections,
      query: state.query,
      cursor: state.cursor,
      ...(state.focus ? { focus: state.focus } : {}),
      ...(state.editing ? { editing: state.editing } : {}),
    },
  };
}
