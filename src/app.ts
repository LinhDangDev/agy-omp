import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  type AgyOrchestratorConfig,
  classifyModelGroup,
  formatAgySettingsModelName,
  formatOrchestratorSummary,
  getOrchestratorWorkerCandidates,
  isOrchestratorModelId,
  ORCHESTRATOR_PRESETS,
  readAgyCliSettings,
  readOrchestratorConfig,
  resolveAcpModelTarget,
  updateAgyCliSettings,
} from "./acp/agy-settings.ts";
import { type AgyQuotaSnapshot, fetchAgyUsage, formatQuotaSummarySeg } from "./acp/agy-usage.ts";
import {
  clearPaneRecoveryState,
  pruneStalePaneRecoveryStates,
  sanitizePaneId,
  writePaneRecoveryState,
} from "./acp/pane-state.ts";
import {
  isModeConfigOption,
  isYoloModeId,
  pickAutoApproveOption,
  readOmpSettings,
  resolveCanonicalModeId,
  resolveYoloBackingMode,
  saveDefaultMode,
  updateOmpSettings,
  YOLO_MODE_DESCRIPTION,
  YOLO_MODE_ID,
  YOLO_MODE_LABEL,
} from "./acp/omp-settings.ts";
import { AcpClient } from "./acp/client.ts";
import type {
  AcpAvailableCommand,
  AcpConfigOption,
  AcpContentBlock,
  AcpLegacyModelState,
  AcpNewSessionResult,
  AcpPermissionOption,
  AcpPlanEntry,
  AcpRequestPermissionParams,
  AcpSessionInfo,
  AcpSessionModeState,
  AcpSessionUpdate,
  AcpToolCallData,
  AcpUsageUpdate,
} from "./acp/types.ts";
import { flattenConfigOptions } from "./acp/types.ts";
import { CommandRegistry, scanLocalSkills } from "./commands/registry.ts";
import {
  type AttachedImage,
  cacheClipboardImageToTemp,
  expandPasteTokens,
  extractImageFilePaths,
  formatPasteToken,
  getImageDimensions,
  loadImageFromFile,
  type PastedTextChip,
  pruneUnusedPastes,
  readClipboard,
  readClipboardText,
  shouldCollapseLargePaste,
  type SupportedImageMime,
} from "./editor/clipboard.ts";
import { type FileEntry, fuzzyMatch, getFileIconName, scanWorkspaceFiles } from "./editor/files.ts";
import { EditorState } from "./editor/state.ts";
import { TspClient } from "./tsp/client.ts";
import type { KeyEvent, TspEvent, TspNode } from "./tsp/types.ts";
import { buildDockRegion, DRAFT_EDITOR_ID, normalizeEffortLevel } from "./ui/composer.ts";
import { buildDiffHunks } from "./ui/diff-util.ts";
import {
  type ActiveOverlay,
  buildLayerRegion,
  COMPLETE_ITEM_PREFIX,
  COMPLETE_LIST_ID,
  type CompletionPopupState,
  computeGhostText,
  computeInlineArgHint,
  type ContextPanelData,
  type EffortLevelBar,
  filterPickerItems,
  type ModalPickerState,
  type PermissionOverlayData,
  type PickerItemData,
  type PickerScope,
  pickerNodeId,
  type UsagePanelData,
} from "./ui/overlays.ts";
import {
  DEFAULT_HOST_CHIPS,
  DEFAULT_ORCH_EXECUTOR,
  DEFAULT_ORCH_PLANNER,
  DEFAULT_TOOL_PREVIEW_LINES,
  getVisiblePrefsRows,
  PREFS_NODE_ID,
  PREFS_PAGE_ORDER,
  type PrefsBuildContext,
  type PrefsPageId,
  type PrefsState,
} from "./ui/prefs.ts";
import {
  ANTIGRAVITY_LOGO_SVG,
  buildMainRegion,
  guessLangFromPath,
  type ThoughtBlock,
  type ToastData,
  type ToolBlock,
  type TranscriptItem,
  type UiSettings,
} from "./ui/transcript.ts";

export interface AppLaunchOptions {
  cwd: string;
  initialPrompt?: string;
  resumeSessionId?: string;
  continueLatest?: boolean;
  initialModel?: string;
  initialMode?: string;
  sandbox?: boolean;
  skipPermissions?: boolean;
  agent?: string;
  addDirs?: string[];
  agyBinary?: string;
}

/**
 * Quotes a CLI argument safely for POSIX shells or Windows command prompts.
 */
export function quoteShellArg(
  value: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (value.length === 0) {
    return platform === "win32" ? '""' : "''";
  }
  if (platform === "win32") {
    if (/^[A-Za-z0-9_./:\\@%+=,-]+$/.test(value)) return value;
    return `"${value.replace(/"/g, '\\"')}"`;
  }
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Builds the CLI argument vector for `agy-omp --resume <sessionId>` while omitting
 * transient startup flags (`--model`, `--mode`, `--continue`, initial prompt).
 */
export function buildResumeArgs(
  sessionId: string | null | undefined,
  opts?: Partial<AppLaunchOptions>,
  env?: { currentCwd?: string },
): string[] | null {
  const cleanId = sessionId?.trim();
  if (!cleanId) return null;

  const args = ["--resume", cleanId];

  if (
    opts?.cwd &&
    opts.cwd.trim() &&
    env?.currentCwd &&
    resolve(opts.cwd) !== resolve(env.currentCwd)
  ) {
    args.push("--cwd", opts.cwd);
  }

  for (const dir of opts?.addDirs ?? []) {
    if (dir.trim()) {
      args.push("--add-dir", dir);
    }
  }

  const agent = opts?.agent?.trim();
  if (agent) {
    args.push("--agent", agent);
  }
  if (opts?.sandbox) {
    args.push("--sandbox");
  }
  if (opts?.skipPermissions) {
    args.push("--dangerously-skip-permissions");
  }

  const agyBinary = opts?.agyBinary?.trim();
  if (agyBinary) {
    args.push("--agy-bin", agyBinary);
  }

  return args;
}

/**
 * Builds an executable `agy-omp --resume <sessionId>` command preserving
 * relevant workspace/runtime flags while omitting transient startup flags.
 */
export function buildResumeCommand(
  sessionId: string | null | undefined,
  opts?: Partial<AppLaunchOptions>,
  env?: { currentCwd?: string; platform?: NodeJS.Platform },
): string | null {
  const args = buildResumeArgs(sessionId, opts, { currentCwd: env?.currentCwd });
  if (!args) return null;
  const platform = env?.platform ?? process.platform;
  return ["agy-omp", ...args]
    .map((arg, idx) => (idx === 0 ? arg : quoteShellArg(arg, platform)))
    .join(" ");
}

export interface ShutdownOptions {
  preservePaneState?: boolean;
  printResumeHint?: boolean;
  exitCode?: number;
}

/**
 * Formats the OMP-style resume command hint printed after closing the surface.
 */
export function formatExitResumeHint(
  sessionId: string | null | undefined,
  opts?: Partial<AppLaunchOptions>,
  env?: { currentCwd?: string; isTTY?: boolean; platform?: NodeJS.Platform },
): string | null {
  const cmd = buildResumeCommand(sessionId, opts, {
    currentCwd: env?.currentCwd,
    platform: env?.platform,
  });
  if (!cmd) return null;
  if (env?.isTTY) {
    return `\n\x1b[2mResume this session with:\x1b[0m\n\x1b[2m${cmd}\x1b[0m\n`;
  }
  return `\nResume this session with:\n${cmd}\n`;
}

interface PendingPermission {
  toolCallId: string;
  options: AcpPermissionOption[];
  overlay: PermissionOverlayData;
  resolve: (res: { outcome: "selected"; optionId: string } | { outcome: "cancelled" }) => void;
}

interface QueuedPrompt {
  text: string;
  displayText?: string;
  images?: AttachedImage[];
}

const DEFAULT_SETTINGS: UiSettings = {
  diffMode: "auto",
  foldThinking: false,
  toolPreviewLines: DEFAULT_TOOL_PREVIEW_LINES,
  showRate: true,
  showUsage: true,
  syncAgySettings: true,
  recentCommands: [],
  permissionStyle: "inline",
  showTodoHud: true,
  useToasts: true,
  attachmentStyle: "tile",
  autocompleteStyle: "bar",
  hostChips: [...DEFAULT_HOST_CHIPS],
};

const AGY_OMP_SURFACE_CSS = `
.sf-card[data-role='omp.welcome'] [data-role='omp.welcome.wordmark'] {
  letter-spacing: -0.02em;
}
.sf-seg[data-id='dock.composer.bar.extras.orch'] {
  color: var(--omp-statusLineModel, var(--accent-ink));
}
.sf-overlay[data-role='omp.overlay.context'] .sf-stats {
  margin-bottom: 4px;
}
`.trim();

export class AgyOmpApp {
  private opts: AppLaunchOptions;
  private tsp: TspClient;
  private acp: AcpClient;
  private editor = new EditorState();
  private settings: UiSettings;
  private commands: CommandRegistry;
  private orchestratorConfig: AgyOrchestratorConfig;
  private savedAgyModel: string | undefined;

  // Session & ACP metadata
  private sessionId: string | null = null;
  private sessionHasTurns = false;
  private ternPaneId: string | null;
  private paneStateDir?: string;
  private agentName = "Antigravity";
  private agentVersion = "";
  private logoBlobId: string | null = null;
  private connecting = true;
  private connectionError: string | null = null;
  private configOptions: AcpConfigOption[] = [];
  private modes: AcpSessionModeState | null = null;
  private yoloMode = false;
  private lastNonYoloModeId = "default";
  private legacyModels: AcpLegacyModelState | null = null;
  private availableCommands: AcpAvailableCommand[] = [];
  private usage: AcpUsageUpdate | null = null;
  private quota: AgyQuotaSnapshot | null = null;
  private quotaLoading = false;
  private lastQuotaFetchAt = 0;
  private quotaFetchInFlight: Promise<void> | null = null;
  private sessions: AcpSessionInfo[] = [];
  private workspaceFiles: FileEntry[] = [];

  // Transcript & turn state (flat items directly inside `main`)
  private items: TranscriptItem[] = [];
  private idSeq = 0;
  private activeThoughtItem: Extract<TranscriptItem, { kind: "thought" }> | null = null;
  private activeTextItem: Extract<TranscriptItem, { kind: "reply" }> | null = null;
  private activePlanItem: Extract<TranscriptItem, { kind: "plan" }> | null = null;
  private toolsByCallId = new Map<string, ToolBlock>();
  private latestPlanEntries: AcpPlanEntry[] = [];
  private toolsExpandedAll = false;
  private planCollapsed = false;
  private lastAssistantText = "";
  private toast: ToastData | null = null;
  private toastSeq = 0;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;

  private busy = false;
  private workingLabel = "Working";
  private turnStartedAt: number | null = null;
  private streamChars = 0;
  private streamStartedAt: number | null = null;
  private tokensPerSec = 0;
  private queuedPrompts: QueuedPrompt[] = [];
  private attachedImages: AttachedImage[] = [];
  private pastedTexts: PastedTextChip[] = [];
  private imageSeq = 0;
  private pasteSeq = 0;
  private pendingPermission: PendingPermission | null = null;

  // UI overlays & completion
  private overlay: ActiveOverlay = { type: "none" };
  private completionSelectedId: string | null = null;
  private completionDismissedAtText: string | null = null;
  private completionScope = "all";
  private lastCompletionKind: string | null = null;
  private skillPreviewCache = new Map<string, string>();
  private skillPreviewLoading = new Set<string>();
  private lastCtrlC = 0;
  private lastEscAt = 0;
  private renderScheduled = false;
  private disposed = false;

  constructor(opts: AppLaunchOptions) {
    this.opts = opts;
    this.ternPaneId = sanitizePaneId(process.env.TERN_PANE);
    this.settings = loadSettings();
    if (opts.skipPermissions) {
      this.yoloMode = true;
    }
    this.commands = new CommandRegistry(this.settings.recentCommands ?? []);
    const agyCliSettings = readAgyCliSettings();
    this.savedAgyModel = typeof agyCliSettings.model === "string" ? agyCliSettings.model : undefined;
    this.orchestratorConfig = readOrchestratorConfig();

    this.tsp = new TspClient(
      "acp",
      {
        onKey: (k) => this.handleKey(k),
        onPaste: (text) => this.handlePaste(text),
        onEvent: (ev) => this.handleTspEvent(ev),
        onHello: () => {
          if (this.tsp.hasFeature("styles")) {
            this.tsp.sendStylesheet("agy-omp", AGY_OMP_SURFACE_CSS);
          }
          this.syncFocus();
          this.scheduleRender();
        },
        onNoTsp: () => this.handleNoTsp(),
      },
      { app: "agy", ver: "0.1.0" },
    );

    this.acp = new AcpClient({
      binary: opts.agyBinary ?? "agy",
      cwd: opts.cwd,
      sandbox: opts.sandbox,
      skipPermissions: opts.skipPermissions,
      agent: opts.agent,
      addDirs: opts.addDirs,
      onSessionUpdate: (sid, update) => this.handleSessionUpdate(sid, update),
      onPermissionRequest: (params) => this.handlePermissionRequest(params),
      onStderr: (line) => this.handleAcpStderr(line),
      onExit: (code) => {
        if (!this.disposed) {
          this.connecting = false;
          this.busy = false;
          this.connectionError = `Antigravity ACP process exited (code ${code ?? "unknown"}).`;
          this.addNotice("error", "Antigravity disconnected", this.connectionError);
          this.emitProgramStatus("done");
          this.scheduleRender();
        }
      },
    });
  }

  async run(): Promise<void> {
    process.on("SIGINT", () =>
      this.shutdown(false, { preservePaneState: false, printResumeHint: true, exitCode: 0 }),
    );
    process.on("SIGTERM", () =>
      this.shutdown(false, { preservePaneState: true, printResumeHint: false, exitCode: 143 }),
    );
    if (process.platform !== "win32") {
      process.on("SIGHUP", () =>
        this.shutdown(false, { preservePaneState: true, printResumeHint: false, exitCode: 129 }),
      );
    }
    process.stdin.once("end", () =>
      this.shutdown(false, { preservePaneState: true, printResumeHint: false, exitCode: 129 }),
    );
    if (this.ternPaneId) {
      pruneStalePaneRecoveryStates(undefined, undefined, this.paneStateDir);
    }

    // 1. Open OMP-role TSP surface (`acp`), upload Antigravity SVG logo blob, render frame 1, focus composer
    this.tsp.start({
      id: "acp",
      mode: "inline",
      title: "Antigravity",
      role: "omp.session",
    });
    this.logoBlobId = this.tsp.sendBlob("image/svg+xml", loadAntigravityLogo());
    this.tsp.sendStylesheet("agy-omp", AGY_OMP_SURFACE_CSS);
    this.tsp.render(this.buildRegions());
    this.tsp.focus(DRAFT_EDITOR_ID);

    // 2. Scan workspace files & local/OMP skills in background
    scanWorkspaceFiles(this.opts.cwd)
      .then((files) => {
        this.workspaceFiles = files;
      })
      .catch(() => {});

    scanLocalSkills(this.opts.cwd)
      .then((skills) => {
        this.commands.setLocalSkills(skills);
        this.scheduleRender();
      })
      .catch(() => {});

    // 3. Connect to `agy acp --process-per-session`
    try {
      const init = await this.acp.start();
      if (init.agentInfo?.title || init.agentInfo?.name) {
        this.agentName = init.agentInfo.title || init.agentInfo.name;
      }
      if (init.agentInfo?.version) {
        this.agentVersion = init.agentInfo.version;
      }

      const authRes = await this.acp.authenticate();
      const tierName = authRes?._meta?.antigravity?.tier?.name;
      if (tierName && !this.agentName.includes(tierName)) {
        this.agentName = `Antigravity · ${tierName}`;
      }

      let sessionRes: AcpNewSessionResult;
      if (this.opts.resumeSessionId) {
        sessionRes = await this.acp.loadSession(this.opts.resumeSessionId, this.opts.cwd);
        this.sessionHasTurns = true;
      } else if (this.opts.continueLatest) {
        const listed = await this.acp.listSessions(this.opts.cwd).catch(() => ({ sessions: [] }));
        const latest = listed.sessions[0];
        sessionRes = latest
          ? await this.acp.loadSession(latest.sessionId, this.opts.cwd)
          : await this.acp.newSession(this.opts.cwd, this.opts.addDirs);
        this.sessionHasTurns = Boolean(latest);
      } else {
        sessionRes = await this.acp.newSession(this.opts.cwd, this.opts.addDirs);
        this.sessionHasTurns = false;
      }

      this.applySessionState(sessionRes);
      this.syncPaneRecoveryState();
      this.connecting = false;
      this.connectionError = null;

      if (this.opts.initialModel) {
        await this.selectModel(this.opts.initialModel, false).catch(() => {});
      } else if (this.settings.syncAgySettings !== false && this.savedAgyModel) {
        await this.selectModel(this.savedAgyModel, false).catch(() => {});
      }
      const targetMode =
        this.opts.initialMode ??
        (this.opts.skipPermissions ? YOLO_MODE_ID : undefined) ??
        this.settings.defaultMode;
      if (targetMode) {
        await this.selectMode(targetMode, false).catch(() => {});
      }

      this.emitProgramStatus("idle");
      this.scheduleRender();

      if (this.opts.initialPrompt) {
        void this.submitPromptText(this.opts.initialPrompt);
      }
    } catch (err) {
      this.connecting = false;
      this.connectionError =
        err instanceof Error ? err.message : `Failed to start agy acp: ${String(err)}`;
      this.addNotice("error", "Could not connect to Antigravity ACP", this.connectionError);
      this.scheduleRender();
    }
  }

  shutdown(keepTranscript = false, options: ShutdownOptions = {}): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.toastTimer) {
      clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    if (this.pendingPermission) {
      this.pendingPermission.resolve({ outcome: "cancelled" });
      this.pendingPermission = null;
    }
    if (!options.preservePaneState && this.ternPaneId) {
      clearPaneRecoveryState(this.ternPaneId, this.paneStateDir);
    }
    this.tsp.setProgramStatus("idle");
    this.acp.stop();
    this.tsp.close(keepTranscript);
    if (options.printResumeHint !== false) {
      this.printExitResumeHint();
    }
    process.exit(options.exitCode ?? 0);
  }

  private syncPaneRecoveryState(): void {
    if (!this.ternPaneId) return;
    if (this.sessionId && this.sessionHasTurns) {
      const resumeArgs = buildResumeArgs(this.sessionId, this.opts, {
        currentCwd: this.opts.cwd,
      });
      const resumeCommand = buildResumeCommand(this.sessionId, this.opts, {
        currentCwd: this.opts.cwd,
      });
      if (resumeArgs && resumeCommand) {
        writePaneRecoveryState(
          {
            version: 1,
            pane: this.ternPaneId,
            sessionId: this.sessionId,
            cwd: this.opts.cwd,
            resumeCommand,
            resumeArgs,
            pid: process.pid,
            updatedAt: Date.now(),
          },
          this.paneStateDir,
        );
      }
    } else {
      clearPaneRecoveryState(this.ternPaneId, this.paneStateDir);
    }
  }

  private printExitResumeHint(): void {
    if (!this.sessionId || !this.sessionHasTurns) return;
    const hint = formatExitResumeHint(this.sessionId, this.opts, {
      currentCwd: process.cwd(),
      isTTY: Boolean(process.stdout.isTTY),
    });
    if (!hint) return;
    try {
      process.stdout.write(hint);
    } catch {
      // ignore EPIPE during teardown
    }
  }

  private handleNoTsp(): void {
    this.acp.stop();
    this.tsp.close(false);
    process.stderr.write(
      "agy-omp requires Tern with Native Program Surfaces enabled (TERM_PROGRAM=tern, TERN_TSP!=0).\n" +
        "Run inside Tern, or run `agy` directly for standard CLI mode.\n",
    );
    process.exit(1);
  }

  private nextId(prefix: string): string {
    return `${prefix}${(++this.idSeq).toString(36)}`;
  }

  private syncFocus(): void {
    const hasModal = this.pendingPermission !== null || this.overlay.type !== "none";
    this.tsp.focus(hasModal ? null : DRAFT_EDITOR_ID);
  }

  private emitProgramStatus(state: "idle" | "working" | "done" | "blocked"): void {
    this.tsp.setProgramStatus(state, {
      app: "agy",
      model: this.getModelLabel(),
      tokens: this.usage?.used,
    });
  }

  private applySessionState(res: AcpNewSessionResult): void {
    this.sessionId = res.sessionId;
    if (res.modes !== undefined) this.modes = res.modes;
    if (res.models !== undefined) this.legacyModels = res.models;
    if (res.configOptions !== undefined && res.configOptions !== null) {
      this.configOptions = res.configOptions;
    }
  }

  // ---- Config / Model / Mode / Effort helpers ----

  private getModelConfigOption(): AcpConfigOption | undefined {
    return (
      this.configOptions.find((o) => o.category === "model") ??
      this.configOptions.find((o) => /model/i.test(o.id) && o.type === "select")
    );
  }

  private getModeConfigOption(): AcpConfigOption | undefined {
    return this.configOptions.find(isModeConfigOption);
  }

  private getEffortConfigOption(): AcpConfigOption | undefined {
    return (
      this.configOptions.find((o) => o.category === "thought_level") ??
      this.configOptions.find((o) => /(effort|thought|reason)/i.test(o.id) && o.type === "select")
    );
  }

  private getModelLabel(): string {
    const opt = this.getModelConfigOption();
    if (opt && opt.type === "select") {
      const flat = flattenConfigOptions(opt.options);
      const cur = flat.find((f) => f.value === opt.currentValue);
      return cur?.name ?? String(opt.currentValue);
    }
    if (this.legacyModels) {
      const cur = this.legacyModels.availableModels.find(
        (m) => m.modelId === this.legacyModels!.currentModelId,
      );
      return cur?.name ?? this.legacyModels.currentModelId;
    }
    return "Antigravity";
  }

  private getModeLabel(): string {
    if (this.yoloMode) return YOLO_MODE_LABEL;
    const opt = this.getModeConfigOption();
    if (opt && opt.type === "select") {
      const flat = flattenConfigOptions(opt.options);
      const cur = flat.find((f) => f.value === opt.currentValue);
      return cur?.name ?? String(opt.currentValue);
    }
    if (this.modes) {
      const cur = this.modes.availableModes.find((m) => m.id === this.modes!.currentModeId);
      return cur?.name ?? this.modes.currentModeId;
    }
    return "Default";
  }

  private getEffortLabel(): string | null {
    const opt = this.getEffortConfigOption();
    if (opt && opt.type === "select") {
      const flat = flattenConfigOptions(opt.options);
      const cur = flat.find((f) => f.value === opt.currentValue);
      return cur?.name ?? String(opt.currentValue);
    }
    const modelLbl = this.getModelLabel();
    const m = /\((none|low|medium|high|xhigh|extra|max)\)\s*$/i.exec(modelLbl);
    return m ? m[1]! : null;
  }

  private getCurrentModelId(): string {
    const opt = this.getModelConfigOption();
    if (opt && opt.type === "select") return String(opt.currentValue);
    return this.legacyModels?.currentModelId ?? "";
  }

  private getUpstreamModeId(): string {
    const opt = this.getModeConfigOption();
    if (opt && opt.type === "select") return String(opt.currentValue);
    return this.modes?.currentModeId ?? "default";
  }

  private getCurrentModeId(): string {
    if (this.yoloMode) return YOLO_MODE_ID;
    return this.getUpstreamModeId();
  }

  private isOrchestratorActive(): boolean {
    return isOrchestratorModelId(this.getCurrentModelId()) || isOrchestratorModelId(this.getModelLabel());
  }

  private persistDefaultModelToAgySettings(): void {
    if (this.settings.syncAgySettings === false) return;
    const formatted = formatAgySettingsModelName(this.getModelLabel(), this.getEffortLabel());
    if (!formatted || formatted === "Antigravity") return;
    this.savedAgyModel = formatted;
    updateAgyCliSettings({ model: formatted });
  }

  private async selectModel(modelInput: string, persistToAgy = true): Promise<void> {
    if (!this.sessionId) return;
    const resolved = resolveAcpModelTarget(
      modelInput,
      this.configOptions,
      this.legacyModels?.availableModels,
    );
    const targetModelId = resolved.modelValue ?? resolved.legacyModelId ?? modelInput;

    const opt = this.getModelConfigOption();
    if (opt) {
      const res = await this.acp.setConfigOption(this.sessionId, opt.id, targetModelId);
      if (res.configOptions) this.configOptions = res.configOptions;
      else opt.currentValue = targetModelId;

      if (resolved.thoughtLevel) {
        const effOpt = this.getEffortConfigOption();
        if (effOpt && effOpt.currentValue !== resolved.thoughtLevel) {
          const effRes = await this.acp
            .setConfigOption(this.sessionId, effOpt.id, resolved.thoughtLevel)
            .catch(() => null);
          if (effRes?.configOptions) this.configOptions = effRes.configOptions;
          else effOpt.currentValue = resolved.thoughtLevel;
        }
      }
    } else if (this.legacyModels) {
      await this.acp.setModel(this.sessionId, targetModelId);
      this.legacyModels.currentModelId = targetModelId;
    }

    if (this.legacyModels && resolved.legacyModelId) {
      this.legacyModels.currentModelId = resolved.legacyModelId;
    }

    if (persistToAgy) {
      this.persistDefaultModelToAgySettings();
    }
    this.scheduleRender();
  }

  private async setUpstreamMode(modeId: string): Promise<void> {
    if (!this.sessionId) return;
    const opt = this.getModeConfigOption();
    if (opt) {
      const res = await this.acp.setConfigOption(this.sessionId, opt.id, modeId);
      if (res.configOptions) this.configOptions = res.configOptions;
      else opt.currentValue = modeId;
    } else if (this.modes) {
      await this.acp.setMode(this.sessionId, modeId);
      this.modes.currentModeId = modeId;
    }
  }

  private async selectMode(modeId: string, persist = true): Promise<void> {
    const target = resolveCanonicalModeId(modeId, this.configOptions, this.modes?.availableModes);
    if (!target) return;

    if (isYoloModeId(target)) {
      const currentUpstream = this.getUpstreamModeId();
      if (currentUpstream && currentUpstream.toLowerCase() !== "plan") {
        this.lastNonYoloModeId = currentUpstream;
      }
      this.yoloMode = true;

      if (this.sessionId) {
        const backing = resolveYoloBackingMode(this.configOptions, this.modes?.availableModes);
        if (backing && currentUpstream !== backing) {
          await this.setUpstreamMode(backing);
        }
      }

      if (this.pendingPermission) {
        const chosen = pickAutoApproveOption(this.pendingPermission.options);
        if (chosen) {
          this.resolvePermission("option", chosen.optionId);
        }
      }

      if (persist) {
        this.settings.defaultMode = YOLO_MODE_ID;
        saveDefaultMode(YOLO_MODE_ID);
        this.showToast("warning", "YOLO mode enabled", "Auto-approving all tool permissions");
      }
      this.scheduleRender();
      return;
    }

    const wasYolo = this.yoloMode;
    this.yoloMode = false;

    if (this.sessionId) {
      await this.setUpstreamMode(target);
    }

    if (target.toLowerCase() !== "plan") {
      this.lastNonYoloModeId = target;
    }

    if (persist) {
      this.settings.defaultMode = target;
      saveDefaultMode(target);
      if (wasYolo) {
        if (this.opts.skipPermissions) {
          this.showToast(
            "warning",
            "YOLO UI disabled",
            "Launched with --dangerously-skip-permissions; restart without it to require prompts",
          );
        } else {
          this.showToast("info", "YOLO mode disabled", `Switched to ${this.getModeLabel()}`);
        }
      }
    }
    this.scheduleRender();
  }

  private async selectEffort(effortId: string): Promise<void> {
    if (!this.sessionId) return;
    const opt = this.getEffortConfigOption();
    if (opt) {
      const res = await this.acp.setConfigOption(this.sessionId, opt.id, effortId);
      if (res.configOptions) this.configOptions = res.configOptions;
      else opt.currentValue = effortId;
      this.persistDefaultModelToAgySettings();
      this.scheduleRender();
      return;
    }
    if (this.legacyModels) {
      const curId = this.legacyModels.currentModelId;
      const base = curId.replace(/-(none|low|medium|high|xhigh|max)$/i, "");
      const candidate = this.legacyModels.availableModels.find(
        (m) => m.modelId === `${base}-${effortId}` || m.modelId.endsWith(`-${effortId}`),
      );
      if (candidate) {
        await this.selectModel(candidate.modelId);
      }
    }
  }

  private getEffortBarData(): EffortLevelBar | undefined {
    const opt = this.getEffortConfigOption();
    if (opt && opt.type === "select") {
      const flat = flattenConfigOptions(opt.options);
      if (flat.length > 0) {
        return {
          steps: flat.map((o) => ({ id: o.value, label: o.name })),
          value: String(opt.currentValue),
        };
      }
    }
    if (this.legacyModels) {
      const curId = this.legacyModels.currentModelId;
      const base = curId.replace(/-(none|low|medium|high|xhigh|max)$/i, "");
      const siblings = this.legacyModels.availableModels.filter((m) =>
        m.modelId.startsWith(`${base}-`),
      );
      if (siblings.length > 1) {
        const steps = siblings.map((m) => {
          const lvl = m.modelId.slice(base.length + 1);
          return { id: lvl, label: capitalize(lvl) };
        });
        return {
          steps,
          value: normalizeEffortLevel(this.getEffortLabel() ?? steps[0]!.id),
        };
      }
    }
    return undefined;
  }

  private cycleEffort(): void {
    const bar = this.getEffortBarData();
    if (!bar || bar.steps.length < 2) return;
    const idx = bar.steps.findIndex((s) => s.id === bar.value);
    const next = bar.steps[(idx + 1) % bar.steps.length]!;
    void this.selectEffort(next.id).catch((e) =>
      this.addNotice("error", "Effort switch failed", String(e)),
    );
  }

  private async updateOrchestratorPair(
    patch: Partial<AgyOrchestratorConfig>,
    switchToOrchestratorModelId?: string,
  ): Promise<void> {
    const next: AgyOrchestratorConfig = {
      planner: patch.planner ?? this.orchestratorConfig.planner,
      executor: patch.executor ?? this.orchestratorConfig.executor,
    };
    const writeRes = updateAgyCliSettings({ orchestrator: next });
    this.orchestratorConfig = next;

    if (!writeRes.ok) {
      this.addNotice(
        "error",
        "Could not save Orchestrator settings",
        writeRes.error ?? "Failed to write ~/.gemini/antigravity-cli/settings.json",
      );
      this.scheduleRender();
      return;
    }

    if (switchToOrchestratorModelId) {
      await this.selectModel(switchToOrchestratorModelId, true).catch((e) =>
        this.addNotice("error", "Model switch failed", String(e)),
      );
    }

    const summary = `Planner: **${next.planner}** · Worker: **${next.executor}**`;
    if (this.isOrchestratorActive() && !this.busy && this.sessionId) {
      await this.reloadOrchestratorSession(summary);
    } else {
      this.showToast(
        "success",
        "Orchestrator updated",
        `${next.planner} → ${next.executor}${this.busy ? " (run /orchestrator reload after turn)" : ""}`,
      );
    }
  }

  private async reloadOrchestratorSession(extraDetail?: string): Promise<void> {
    if (!this.sessionId) return;
    if (this.busy) {
      this.addNotice(
        "warning",
        "Session busy",
        "Wait for the current turn to finish (or press Esc) before reloading the Orchestrator worker.",
      );
      this.scheduleRender();
      return;
    }

    const prevSessionId = this.sessionId;
    const prevModelId = this.getCurrentModelId();
    const prevModeId = this.getCurrentModeId();
    const hasTurns =
      this.sessionHasTurns || this.items.some((it) => it.kind === "prompt" || it.kind === "reply");

    try {
      await this.acp.closeSession(prevSessionId);
      const res = hasTurns
        ? await this.acp.loadSession(prevSessionId, this.opts.cwd)
        : await this.acp.newSession(this.opts.cwd, this.opts.addDirs);
      this.applySessionState(res);
      this.sessionHasTurns = hasTurns;
      this.syncPaneRecoveryState();

      if (prevModelId) {
        await this.selectModel(prevModelId, false).catch(() => {});
      }
      if (
        prevModeId &&
        (isYoloModeId(prevModeId) || prevModeId !== this.getUpstreamModeId())
      ) {
        await this.selectMode(prevModeId, false).catch(() => {});
      }

      const detail =
        extraDetail?.replace(/\*\*/g, "") ??
        `Planner: ${this.orchestratorConfig.planner} · Worker: ${this.orchestratorConfig.executor}`;
      this.showToast("success", "Orchestrator worker reloaded", detail);
    } catch (err) {
      this.addNotice("error", "Orchestrator worker reload failed", String(err));
    }
    this.scheduleRender();
  }

  // ---- ACP Session Updates ----

  private finishOpenThoughts(): void {
    if (this.activeThoughtItem && this.activeThoughtItem.data.live) {
      this.activeThoughtItem.data.live = false;
      this.activeThoughtItem.data.endedAt = Date.now();
    }
    this.activeThoughtItem = null;
  }

  private finishOpenText(): void {
    if (this.activeTextItem && this.activeTextItem.live) {
      this.activeTextItem.live = false;
    }
    this.activeTextItem = null;
  }

  private handleSessionUpdate(_sessionId: string, update: AcpSessionUpdate): void {
    const now = Date.now();

    switch (update.sessionUpdate) {
      case "user_message_chunk": {
        if (update.content.type === "image" && update.content.data && update.content.mimeType && !this.busy) {
          if (!this.sessionHasTurns) {
            this.sessionHasTurns = true;
            this.syncPaneRecoveryState();
          }
          const bytes = new Uint8Array(Buffer.from(update.content.data, "base64"));
          const mimeType = update.content.mimeType as SupportedImageMime;
          const blobId = this.tsp.sendBlob(mimeType, bytes);
          const dims = getImageDimensions(bytes, mimeType);
          const id = `img${++this.imageSeq}`;
          const ext = mimeType.split("/")[1]?.replace("jpeg", "jpg") ?? "png";
          const img: AttachedImage = {
            id,
            name: `Image #${this.imageSeq}.${ext}`,
            mimeType,
            data: update.content.data,
            size: bytes.byteLength,
            ...(dims ? { width: dims.width, height: dims.height } : {}),
            blobId,
          };
          const last = this.items[this.items.length - 1];
          if (last && last.kind === "prompt") {
            last.images = [...(last.images ?? []), img];
          } else {
            this.finishOpenThoughts();
            this.finishOpenText();
            this.activePlanItem = null;
            this.items.push({ id: this.nextId("e"), kind: "prompt", at: now, text: "", images: [img] });
          }
          break;
        }
        const txt = extractBlockText(update.content);
        if (!txt || this.busy) break;
        if (!this.sessionHasTurns) {
          this.sessionHasTurns = true;
          this.syncPaneRecoveryState();
        }
        const last = this.items[this.items.length - 1];
        if (last && last.kind === "prompt") {
          last.text += txt;
        } else {
          this.finishOpenThoughts();
          this.finishOpenText();
          this.activePlanItem = null;
          this.items.push({ id: this.nextId("e"), kind: "prompt", at: now, text: txt });
        }
        break;
      }

      case "agent_thought_chunk": {
        const txt = extractBlockText(update.content);
        if (!txt) break;
        this.finishOpenText();
        this.workingLabel = "Thinking";
        this.recordStreamChars(txt.length, now);
        if (this.activeThoughtItem && this.activeThoughtItem.data.live) {
          this.activeThoughtItem.data.text += txt;
        } else {
          const thought: ThoughtBlock = {
            id: this.nextId("th"),
            text: txt,
            startedAt: now,
            live: true,
          };
          const item: Extract<TranscriptItem, { kind: "thought" }> = {
            id: this.nextId("e"),
            kind: "thought",
            at: now,
            data: thought,
          };
          this.items.push(item);
          this.activeThoughtItem = item;
        }
        break;
      }

      case "agent_message_chunk": {
        const txt = extractBlockText(update.content);
        if (!txt) break;
        if (!this.sessionHasTurns) {
          this.sessionHasTurns = true;
          this.syncPaneRecoveryState();
        }
        this.finishOpenThoughts();
        this.workingLabel = "Responding";
        this.recordStreamChars(txt.length, now);
        this.lastAssistantText += txt;
        if (this.activeTextItem) {
          this.activeTextItem.text += txt;
          this.activeTextItem.live = this.busy;
        } else {
          const item: Extract<TranscriptItem, { kind: "reply" }> = {
            id: this.nextId("e"),
            kind: "reply",
            at: now,
            text: txt,
            live: this.busy,
          };
          this.items.push(item);
          this.activeTextItem = item;
        }
        break;
      }

      case "tool_call":
      case "tool_call_update": {
        this.upsertToolCall(update, now);
        break;
      }

      case "plan": {
        const entries = update.entries ?? [];
        this.latestPlanEntries = entries;
        const allDone = entries.length > 0 && entries.every((e) => e.status === "completed");
        if (this.activePlanItem) {
          this.activePlanItem.entries = entries;
          this.activePlanItem.status = allDone ? "done" : "running";
        } else {
          const planItem: Extract<TranscriptItem, { kind: "plan" }> = {
            id: this.nextId("plan-"),
            kind: "plan",
            at: now,
            entries,
            status: allDone ? "done" : "running",
          };
          this.items.push(planItem);
          this.activePlanItem = planItem;
        }
        const activeEntry = entries.find((e) => e.status === "in_progress");
        if (activeEntry) {
          this.workingLabel = activeEntry.content;
        }
        break;
      }

      case "available_commands_update": {
        this.availableCommands = update.availableCommands ?? [];
        this.commands.setAcpCommands(this.availableCommands);
        break;
      }

      case "current_mode_update": {
        if (this.modes) this.modes.currentModeId = update.currentModeId;
        const opt = this.getModeConfigOption();
        if (opt) opt.currentValue = update.currentModeId;
        if (this.yoloMode && update.currentModeId.toLowerCase() === "plan") {
          this.yoloMode = false;
        }
        break;
      }

      case "config_option_update": {
        this.configOptions = update.configOptions ?? [];
        if (this.yoloMode && this.getUpstreamModeId().toLowerCase() === "plan") {
          this.yoloMode = false;
        }
        break;
      }

      case "session_info_update": {
        if (update.title) {
          this.tsp.setTitle(`${update.title} · Antigravity`);
        }
        break;
      }

      case "usage_update": {
        this.usage = {
          used: update.used,
          size: update.size,
          cost: update.cost,
        };
        if (this.busy) {
          this.emitProgramStatus("working");
        }
        break;
      }

      case "notice": {
        const severity =
          update.severity === "error"
            ? "error"
            : update.severity === "warning"
              ? "warning"
              : "info";
        this.items.push({
          id: this.nextId("n"),
          kind: "agent-notice",
          at: now,
          severity,
          title: update.title,
          description: update.description ?? undefined,
        });
        break;
      }

      case "compaction_update": {
        if (update.status === "in_progress") {
          this.workingLabel = "Compacting context";
        } else if (update.status === "completed") {
          this.addNotice("info", "Context compacted");
        } else if (update.status === "failed" && update.error) {
          this.addNotice("error", "Compaction failed", update.error);
        }
        break;
      }

      case "compaction_summary_chunk": {
        const txt = extractBlockText(update.content);
        if (!txt) break;
        const last = this.items[this.items.length - 1];
        if (last && last.kind === "agent-notice" && last.title === "Compaction Summary") {
          last.description = (last.description ?? "") + txt;
        } else {
          this.items.push({
            id: this.nextId("n"),
            kind: "agent-notice",
            at: now,
            severity: "info",
            title: "Compaction Summary",
            description: txt,
          });
        }
        break;
      }
    }

    this.scheduleRender();
  }

  private upsertToolCall(data: AcpToolCallData, now: number): void {
    this.finishOpenThoughts();
    this.finishOpenText();

    const extractIntent = (rawIn: unknown): string | undefined => {
      if (!rawIn || typeof rawIn !== "object" || Array.isArray(rawIn)) return undefined;
      const obj = rawIn as Record<string, unknown>;
      for (const k of ["toolSummary", "description", "intent"]) {
        if (typeof obj[k] === "string" && (obj[k] as string).trim()) {
          return (obj[k] as string).trim();
        }
      }
      return undefined;
    };

    const extractExit = (rawOut: unknown): number | undefined => {
      if (!rawOut || typeof rawOut !== "object" || Array.isArray(rawOut)) return undefined;
      const obj = rawOut as Record<string, unknown>;
      for (const k of ["exitCode", "exit_code", "exitStatus", "code"]) {
        if (typeof obj[k] === "number" && Number.isFinite(obj[k])) {
          return obj[k] as number;
        }
      }
      return undefined;
    };

    let tool = this.toolsByCallId.get(data.toolCallId);
    if (!tool) {
      tool = {
        id: this.nextId("t"),
        toolCallId: data.toolCallId,
        name: data.name ?? data.kind ?? "tool",
        title: data.title ?? data.name ?? "Tool",
        kind: data.kind ?? "other",
        status: data.status ?? "in_progress",
        startedAt: now,
        content: data.content ?? [],
        locations: data.locations ?? [],
        rawInput: data.rawInput,
        rawOutput: data.rawOutput,
        intent: extractIntent(data.rawInput),
        exitCode: extractExit(data.rawOutput),
      };
      this.toolsByCallId.set(data.toolCallId, tool);
      this.items.push({
        id: `tool:${data.toolCallId}`,
        kind: "tool",
        at: now,
        data: tool,
      });
    } else {
      if (data.title) tool.title = data.title;
      if (data.name) tool.name = data.name;
      if (data.kind) tool.kind = data.kind;
      if (data.status) {
        tool.status = data.status;
        if (data.status === "completed" || data.status === "failed") {
          tool.endedAt = now;
        }
      }
      if (data.content) tool.content = data.content;
      if (data.locations) tool.locations = data.locations;
      if (data.rawInput !== undefined) {
        tool.rawInput = data.rawInput;
        const nextIntent = extractIntent(data.rawInput);
        if (nextIntent) tool.intent = nextIntent;
      }
      if (data.rawOutput !== undefined) {
        tool.rawOutput = data.rawOutput;
        const nextExit = extractExit(data.rawOutput);
        if (nextExit !== undefined) tool.exitCode = nextExit;
      }
    }

    if (tool.status === "in_progress" || tool.status === "pending") {
      this.workingLabel = tool.title || "Running tool";
    }
  }

  private handlePermissionRequest(
    params: AcpRequestPermissionParams,
  ): Promise<{ outcome: "selected"; optionId: string } | { outcome: "cancelled" }> {
    const now = Date.now();
    this.upsertToolCall({ ...params.toolCall, status: "in_progress" }, now);
    const tool = this.toolsByCallId.get(params.toolCall.toolCallId)!;

    if (this.yoloMode || this.opts.skipPermissions) {
      const chosen = pickAutoApproveOption(params.options);
      if (chosen) {
        tool.pendingApproval = undefined;
        tool.approved =
          chosen.kind === "allow_always"
            ? "always"
            : chosen.name.toLowerCase().includes("session")
              ? "session"
              : "once";
        this.scheduleRender();
        return Promise.resolve({ outcome: "selected", optionId: chosen.optionId });
      }
    }

    const overlay = buildPermissionDataFromToolCall(params.toolCall, tool, params.options);

    const allowOpts = params.options.filter(
      (o) => o.kind !== "reject_once" && o.kind !== "reject_always",
    );
    const primaryAllow = allowOpts.find((o) => o.kind === "allow_once") ?? allowOpts[0];
    const useInline = this.settings.permissionStyle !== "modal";

    if (useInline) {
      tool.pendingApproval = {
        title: overlay.title,
        options: params.options,
        selectedOptionId: primaryAllow?.optionId ?? params.options[0]?.optionId ?? "",
      };
    } else {
      tool.pendingApproval = undefined;
    }

    this.workingLabel = "Waiting for approval";
    this.emitProgramStatus("blocked");

    return new Promise((resolve) => {
      this.pendingPermission = {
        toolCallId: params.toolCall.toolCallId,
        options: params.options,
        overlay,
        resolve,
      };
      this.syncFocus();
      this.scheduleRender();
      if (useInline) {
        queueMicrotask(() => {
          if (!this.disposed) {
            this.tsp.reveal(`main.tool:${tool.toolCallId}`, "end");
          }
        });
      }
    });
  }

  private resolvePermission(action: "deny" | "option", optionId?: string): void {
    const perm = this.pendingPermission;
    if (!perm) return;
    this.pendingPermission = null;

    const tool = this.toolsByCallId.get(perm.toolCallId);
    const fallbackSelectedId = tool?.pendingApproval?.selectedOptionId;
    if (tool) {
      tool.pendingApproval = undefined;
    }

    if (action === "deny") {
      const rejectOpt =
        perm.options.find((o) => o.kind === "reject_once") ??
        perm.options.find((o) => o.kind === "reject_always");
      if (tool) {
        tool.status = "cancelled";
        tool.approved = "denied";
        tool.endedAt = Date.now();
      }
      if (rejectOpt) {
        perm.resolve({ outcome: "selected", optionId: rejectOpt.optionId });
      } else {
        perm.resolve({ outcome: "cancelled" });
      }
    } else {
      const allowOpts = perm.options.filter(
        (o) => o.kind !== "reject_once" && o.kind !== "reject_always",
      );
      const effectiveId = optionId ?? fallbackSelectedId;
      const chosen =
        (effectiveId ? allowOpts.find((o) => o.optionId === effectiveId) : undefined) ??
        allowOpts.find((o) => o.kind === "allow_once") ??
        allowOpts[0];
      if (tool) {
        tool.status = "in_progress";
        tool.approved =
          chosen?.kind === "allow_always"
            ? "always"
            : chosen?.name.toLowerCase().includes("session")
              ? "session"
              : "once";
      }
      if (chosen) {
        perm.resolve({ outcome: "selected", optionId: chosen.optionId });
      } else {
        perm.resolve({ outcome: "cancelled" });
      }
    }

    this.workingLabel = "Working";
    this.emitProgramStatus("working");
    this.syncFocus();
    this.scheduleRender();
  }

  private handleAcpStderr(line: string): void {
    if (/login|unauthenticated|permission denied|fatal/i.test(line) && !this.sessionId) {
      this.connectionError = line;
      this.scheduleRender();
    }
  }

  private recordStreamChars(chars: number, now: number): void {
    if (this.streamStartedAt === null) this.streamStartedAt = now;
    this.streamChars += chars;
    const elapsedSec = Math.max(0.25, (now - this.streamStartedAt) / 1000);
    this.tokensPerSec = this.streamChars / 4 / elapsedSec;
  }

  private addNotice(severity: "info" | "warning" | "error", title: string, description?: string): void {
    const text = description ? `${title}: ${description}` : title;
    this.items.push({
      id: this.nextId("n"),
      kind: "notice",
      at: Date.now(),
      severity,
      text,
    });
  }

  private showToast(
    tone: ToastData["tone"],
    text: string,
    sub?: string,
    ttl?: number,
  ): void {
    if (this.toastTimer) {
      clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    if (this.settings.useToasts === false) {
      this.addNotice(tone === "success" ? "info" : tone, text, sub);
      this.scheduleRender();
      return;
    }
    const toastId = ++this.toastSeq;
    this.toast = {
      id: toastId,
      tone,
      text,
      ...(sub ? { sub } : {}),
      ...(ttl !== undefined ? { ttl } : {}),
    };
    this.toastTimer = setTimeout(() => {
      this.toastTimer = null;
      if (!this.disposed && this.toast?.id === toastId) {
        this.toast = null;
        this.scheduleRender();
      }
    }, (ttl ?? 3200) + 400);
    this.scheduleRender();
  }

  // ---- Attachments, Clipboard & Prompt Submission ----

  private attachImageBytes(
    bytes: Uint8Array,
    mimeType: SupportedImageMime,
    opts?: { name?: string; width?: number; height?: number; path?: string },
  ): void {
    const blobId = this.tsp.sendBlob(mimeType, bytes);
    const dims =
      opts?.width && opts?.height
        ? { width: opts.width, height: opts.height }
        : getImageDimensions(bytes, mimeType);
    const cachedPath = opts?.path ?? cacheClipboardImageToTemp(bytes, mimeType, blobId);
    const seq = ++this.imageSeq;
    const ext =
      mimeType === "image/jpeg"
        ? "jpg"
        : mimeType === "image/gif"
          ? "gif"
          : mimeType === "image/webp"
            ? "webp"
            : "png";
    const name = opts?.name ?? `Image #${seq}.${ext}`;
    const data = Buffer.from(bytes).toString("base64");

    this.attachedImages.push({
      id: `img${seq}`,
      name,
      mimeType,
      data,
      size: bytes.byteLength,
      ...(dims ? { width: dims.width, height: dims.height } : {}),
      blobId,
      ...(cachedPath ? { path: cachedPath } : {}),
    });
    this.completionDismissedAtText = null;
    this.scheduleRender();
  }

  private async attachImagePaths(paths: string[]): Promise<void> {
    for (const p of paths) {
      try {
        const loaded = loadImageFromFile(p);
        this.attachImageBytes(loaded.bytes, loaded.mimeType, {
          name: loaded.name,
          width: loaded.width,
          height: loaded.height,
          path: loaded.path,
        });
      } catch (err) {
        this.addNotice(
          "warning",
          "Could not attach image",
          err instanceof Error ? err.message : String(err),
        );
        this.scheduleRender();
      }
    }
  }

  private insertPastedText(text: string, raw = false): void {
    const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    if (!normalized) return;

    if (!raw) {
      const imagePaths = extractImageFilePaths(normalized);
      if (imagePaths.length > 0) {
        void this.attachImagePaths(imagePaths);
        return;
      }

      if (shouldCollapseLargePaste(normalized)) {
        const n = ++this.pasteSeq;
        const lineCount = normalized.split("\n").length;
        const charCount = normalized.length;
        const token = formatPasteToken(n, lineCount, charCount);
        this.pastedTexts.push({
          n,
          token,
          content: normalized,
          lineCount,
          charCount,
        });
        this.editor.insert(token);
        this.completionDismissedAtText = null;
        this.completionSelectedId = null;
        this.scheduleRender();
        return;
      }
    }

    this.editor.insert(normalized);
    this.completionDismissedAtText = null;
    this.completionSelectedId = null;
    this.scheduleRender();
  }

  private async handleClipboardPaste(raw = false): Promise<void> {
    if (this.overlay.type === "picker") {
      const txt = await readClipboardText();
      if (txt && this.overlay.type === "picker") {
        this.overlay.state.query += txt.replace(/[\r\n]+/g, " ");
        this.scheduleRender();
      }
      return;
    }

    if (this.overlay.type !== "none" || this.pendingPermission) return;

    if (raw) {
      const txt = await readClipboardText();
      if (txt) {
        this.insertPastedText(txt, true);
      } else {
        this.showToast("info", "No text in clipboard to paste");
      }
      return;
    }

    const res = await readClipboard();
    if (res.kind === "image") {
      this.attachImageBytes(res.bytes, res.mimeType, {
        name: res.name,
        width: res.width,
        height: res.height,
        path: res.path,
      });
    } else if (res.kind === "files") {
      await this.attachImagePaths(res.paths);
    } else if (res.kind === "text") {
      this.insertPastedText(res.text, false);
    } else {
      this.showToast("info", "Clipboard is empty");
    }
  }

  private async submitDraft(): Promise<void> {
    const raw = this.editor.text.trim();
    const images = [...this.attachedImages];
    if (!raw && images.length === 0) return;

    const expanded = expandPasteTokens(raw, this.pastedTexts);
    if (raw) this.editor.recordHistory(raw);
    this.editor.clear();
    this.attachedImages = [];
    this.pastedTexts = [];
    this.completionDismissedAtText = null;
    this.completionSelectedId = null;
    await this.submitPromptText(expanded, images, raw || undefined);
  }

  private recordCommandUsage(cmdName: string): void {
    const updated = this.commands.recordUsage(cmdName);
    this.settings.recentCommands = updated;
    saveSettings(this.settings);
  }

  private async submitPromptText(
    raw: string,
    images: AttachedImage[] = [],
    displayPrompt?: string,
  ): Promise<void> {
    if (raw.startsWith("/")) {
      const space = raw.search(/\s/);
      const rawToken = (space === -1 ? raw.slice(1) : raw.slice(1, space)).trim();
      const cmd = rawToken.toLowerCase();
      const arg = space === -1 ? "" : raw.slice(space + 1).trim();

      if (await this.tryRunBuiltinCommand(cmd, arg)) {
        this.recordCommandUsage(cmd);
        this.scheduleRender();
        return;
      }
    }

    if (!this.sessionId) {
      this.addNotice("warning", "Not connected", "Waiting for Antigravity ACP session.");
      this.scheduleRender();
      return;
    }

    const resolved = this.commands.resolveSubmission(raw);
    if (resolved.invokedCommand) {
      this.recordCommandUsage(resolved.invokedCommand);
    }

    const shownPrompt = displayPrompt ?? raw;
    if (this.busy) {
      this.queuedPrompts.push({
        text: resolved.text,
        ...(shownPrompt !== resolved.text ? { displayText: shownPrompt } : {}),
        ...(images.length > 0 ? { images } : {}),
      });
      this.scheduleRender();
      return;
    }

    await this.executeTurn(resolved.text, shownPrompt, images);
  }

  private async tryRunBuiltinCommand(cmd: string, arg: string): Promise<boolean> {
    switch (cmd) {
      case "model":
        if (arg) {
          await this.selectModel(arg).catch((e) =>
            this.addNotice("error", "Model switch failed", String(e)),
          );
        } else {
          this.openModelPicker();
        }
        return true;

      case "orchestrator":
      case "orch":
      case "worker": {
        const sub = arg.toLowerCase();
        if (sub === "planner" || sub === "plan") {
          this.openOrchestratorRolePicker("planner");
        } else if (sub === "worker" || sub === "executor" || sub === "exec") {
          this.openOrchestratorRolePicker("executor");
        } else if (sub === "preset" || sub === "presets") {
          this.openOrchestratorPresetPicker();
        } else if (sub === "reload") {
          await this.reloadOrchestratorSession();
        } else {
          this.openOrchestratorMenu();
        }
        return true;
      }

      case "skills":
      case "skill": {
        if (arg) {
          const firstSpace = arg.search(/\s/);
          const candidateName = (firstSpace === -1 ? arg : arg.slice(0, firstSpace)).trim();
          const restArgs = firstSpace === -1 ? "" : arg.slice(firstSpace + 1).trim();
          const exactSkill = this.commands.getByName(candidateName);
          if (exactSkill && !exactSkill.isBuiltin && exactSkill.category !== "antigravity") {
            const expanded = restArgs ? `/${exactSkill.name} ${restArgs}` : `/${exactSkill.name}`;
            void this.submitPromptText(expanded);
            return true;
          }
          this.openSkillsPicker(arg);
        } else {
          this.openSkillsPicker();
        }
        return true;
      }

      case "mode":
        if (arg) {
          await this.selectMode(arg).catch((e) =>
            this.addNotice("error", "Mode switch failed", String(e)),
          );
        } else {
          this.openModePicker();
        }
        return true;

      case "yolo": {
        const sub = arg.trim().toLowerCase();
        if (sub === "status") {
          this.addNotice(
            this.yoloMode ? "warning" : "info",
            `YOLO mode is ${this.yoloMode ? "ON" : "OFF"}`,
            `Current mode: ${this.getModeLabel()} · saved default: ${this.settings.defaultMode ?? "none"}`,
          );
        } else if (sub === "on" || sub === "enable" || (!sub && !this.yoloMode)) {
          await this.selectMode(YOLO_MODE_ID).catch((e) =>
            this.addNotice("error", "Failed to enable YOLO mode", String(e)),
          );
        } else if (sub === "off" || sub === "disable" || (!sub && this.yoloMode)) {
          const fallback =
            this.lastNonYoloModeId && !isYoloModeId(this.lastNonYoloModeId)
              ? this.lastNonYoloModeId
              : "default";
          await this.selectMode(fallback).catch((e) =>
            this.addNotice("error", "Failed to disable YOLO mode", String(e)),
          );
        } else {
          this.addNotice("warning", "Usage: /yolo [on | off | status]");
        }
        return true;
      }

      case "effort":
        if (arg) {
          await this.selectEffort(arg).catch((e) =>
            this.addNotice("error", "Effort switch failed", String(e)),
          );
        } else {
          this.openEffortPicker();
        }
        return true;

      case "resume":
      case "sessions":
        if (arg) {
          await this.resumeSession(arg);
        } else {
          await this.openResumePicker(false);
        }
        return true;

      case "fork":
        await this.forkCurrentSession();
        return true;

      case "new":
        await this.startNewSession();
        return true;

      case "copy": {
        const text = this.lastAssistantText.trim();
        if (!text) {
          this.showToast("info", "Nothing to copy yet");
        } else {
          this.tsp.copyToClipboard(text);
          this.showToast("success", "Copied last answer to clipboard");
        }
        return true;
      }

      case "clear":
        this.items = [];
        this.activeThoughtItem = null;
        this.activeTextItem = null;
        this.activePlanItem = null;
        this.latestPlanEntries = [];
        this.toolsByCallId.clear();
        this.lastAssistantText = "";
        return true;

      case "context":
      case "ctx":
      case "status":
        this.openContextPanel();
        return true;

      case "usage":
      case "quota":
        this.openUsagePanel(true);
        return true;

      case "settings":
      case "config":
        this.openConfigPicker();
        return true;

      case "help":
        this.overlay = { type: "help" };
        this.syncFocus();
        return true;

      case "quit":
      case "exit":
        this.shutdown(false);
        return true;

      default:
        return false;
    }
  }

  private async executeTurn(
    promptText: string,
    displayPrompt?: string,
    images: AttachedImage[] = [],
  ): Promise<void> {
    if (!this.sessionId) return;
    this.sessionHasTurns = true;
    this.syncPaneRecoveryState();

    this.items.push({
      id: this.nextId("e"),
      kind: "prompt",
      at: Date.now(),
      text: displayPrompt ?? promptText,
      ...(images.length > 0 ? { images } : {}),
    });
    this.activeThoughtItem = null;
    this.activeTextItem = null;
    this.activePlanItem = null;
    this.lastAssistantText = "";
    this.busy = true;
    this.workingLabel = "Working";
    this.turnStartedAt = Date.now();
    this.streamChars = 0;
    this.streamStartedAt = null;
    this.tokensPerSec = 0;
    this.emitProgramStatus("working");
    this.scheduleRender();

    const blocks: AcpContentBlock[] = images.map((img) => ({
      type: "image",
      mimeType: img.mimeType,
      data: img.data,
    }));
    if (promptText.length > 0 || blocks.length === 0) {
      blocks.push({ type: "text", text: promptText });
    }

    try {
      const res = await this.acp.prompt(this.sessionId, blocks);
      this.finishOpenThoughts();
      const finishedText = this.activeTextItem as Extract<TranscriptItem, { kind: "reply" }> | null;
      if (finishedText) {
        finishedText.live = false;
        if (this.turnStartedAt !== null) {
          finishedText.durationMs = Math.max(0, Date.now() - this.turnStartedAt);
        }
        if (res.stopReason === "cancelled") {
          finishedText.interrupted = true;
        }
      }
      const finishedPlan = this.activePlanItem as Extract<TranscriptItem, { kind: "plan" }> | null;
      if (finishedPlan) {
        finishedPlan.status = "done";
      }
    } catch (err) {
      this.finishOpenThoughts();
      this.finishOpenText();
      this.addNotice(
        "error",
        "Prompt failed",
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      this.busy = false;
      this.turnStartedAt = null;
      this.tokensPerSec = 0;
      this.activeThoughtItem = null;
      this.activeTextItem = null;
      this.activePlanItem = null;
      this.emitProgramStatus("done");
      this.scheduleRender();

      const next = this.queuedPrompts.shift();
      if (next && !this.disposed) {
        void this.executeTurn(next.text, next.displayText ?? next.text, next.images ?? []);
      }
    }
  }

  private cancelTurn(): void {
    if (this.pendingPermission) {
      this.resolvePermission("deny");
      return;
    }
    if (this.busy && this.sessionId) {
      this.workingLabel = "Stopping…";
      this.acp.cancel(this.sessionId);
      this.scheduleRender();
    }
  }

  private async startNewSession(): Promise<void> {
    const prevId = this.sessionId;
    const prevModelId = this.getCurrentModelId();
    const targetMode = this.settings.defaultMode ?? this.getCurrentModeId();
    try {
      if (prevId) {
        await this.acp.closeSession(prevId);
      }
      const res = await this.acp.newSession(this.opts.cwd, this.opts.addDirs);
      this.applySessionState(res);
      this.sessionHasTurns = false;
      this.syncPaneRecoveryState();
      if (prevModelId) {
        await this.selectModel(prevModelId, false).catch(() => {});
      }
      if (targetMode) {
        await this.selectMode(targetMode, false).catch(() => {});
      }
      this.items = [];
      this.activeThoughtItem = null;
      this.activeTextItem = null;
      this.activePlanItem = null;
      this.latestPlanEntries = [];
      this.toolsByCallId.clear();
      this.usage = null;
      this.lastAssistantText = "";
      this.showToast("info", "New session started");
    } catch (err) {
      this.addNotice("error", "Failed to start new session", String(err));
    }
    this.scheduleRender();
  }

  private async restoreActiveModel(
    targetModel: string | undefined,
    targetEffort?: string,
  ): Promise<void> {
    if (targetModel && targetModel !== this.getCurrentModelId()) {
      await this.selectModel(targetModel, false).catch(() => {});
    }
    if (targetEffort && this.sessionId) {
      const effOpt = this.getEffortConfigOption();
      if (effOpt && String(effOpt.currentValue) !== targetEffort) {
        const effRes = await this.acp
          .setConfigOption(this.sessionId, effOpt.id, targetEffort)
          .catch(() => null);
        if (effRes?.configOptions) this.configOptions = effRes.configOptions;
        else effOpt.currentValue = targetEffort;
      }
    }
  }

  private async forkCurrentSession(): Promise<void> {
    if (!this.sessionId) return;
    if (this.busy) {
      this.addNotice("warning", "Session busy", "Wait for the current turn to finish before forking.");
      this.scheduleRender();
      return;
    }
    const prevModelId = this.getCurrentModelId();
    const prevEffortOpt = this.getEffortConfigOption();
    const prevEffort =
      typeof prevEffortOpt?.currentValue === "string" ? prevEffortOpt.currentValue : undefined;
    const targetModel =
      prevModelId || (this.settings.syncAgySettings !== false ? this.savedAgyModel : undefined);
    const targetMode = this.settings.defaultMode ?? this.getCurrentModeId();
    try {
      const res = await this.acp.forkSession(this.sessionId, this.opts.cwd);
      this.applySessionState(res);
      await this.restoreActiveModel(targetModel, prevEffort);
      if (targetMode) {
        await this.selectMode(targetMode, false).catch(() => {});
      }
      this.sessionHasTurns = true;
      this.syncPaneRecoveryState();
      this.showToast("success", "Session forked", res.sessionId);
    } catch (err) {
      this.addNotice("error", "Failed to fork session", String(err));
    }
    this.scheduleRender();
  }

  private async resumeSession(sessionId: string): Promise<void> {
    const prevModelId = this.getCurrentModelId();
    const prevEffortOpt = this.getEffortConfigOption();
    const prevEffort =
      typeof prevEffortOpt?.currentValue === "string" ? prevEffortOpt.currentValue : undefined;
    const targetModel =
      prevModelId || (this.settings.syncAgySettings !== false ? this.savedAgyModel : undefined);

    this.overlay = { type: "none" };
    this.items = [];
    this.activeThoughtItem = null;
    this.activeTextItem = null;
    this.activePlanItem = null;
    this.latestPlanEntries = [];
    this.toolsByCallId.clear();
    this.lastAssistantText = "";
    this.syncFocus();
    this.scheduleRender();

    try {
      const res = await this.acp.loadSession(sessionId, this.opts.cwd);
      this.applySessionState(res);
      await this.restoreActiveModel(targetModel, prevEffort);
      const targetMode =
        this.settings.defaultMode ?? (this.yoloMode ? YOLO_MODE_ID : undefined);
      if (targetMode) {
        await this.selectMode(targetMode, false).catch(() => {});
      }
      this.sessionHasTurns = true;
      this.syncPaneRecoveryState();
      this.finishOpenThoughts();
      this.finishOpenText();
      this.showToast("info", "Session resumed", sessionId);
    } catch (err) {
      this.addNotice("error", "Failed to resume session", String(err));
    }
    this.syncFocus();
    this.scheduleRender();
  }

  // ---- Overlays & Pickers ----

  private openModelPicker(): void {
    const opt = this.getModelConfigOption();
    let items: PickerItemData[] = [];
    let currentId: string | null = null;
    const orchSummary = formatOrchestratorSummary(this.orchestratorConfig);

    const makeModelItem = (
      id: string,
      label: string,
      group: string,
      description?: string | null,
    ): PickerItemData => {
      const isOrch = isOrchestratorModelId(id) || isOrchestratorModelId(label);
      const scopeId = isOrch
        ? "orchestrator"
        : group === "Claude"
          ? "anthropic"
          : group === "Gemini 4" || /gemini|google/i.test(label)
            ? "google"
            : "other";
      const mark = isOrch ? undefined : buildModelMark(label);
      const detail = isOrch
        ? `Planner → Worker: ${orchSummary} (/orch)`
        : (description ?? undefined);
      return {
        id,
        label,
        detail,
        group,
        scopeId,
        icon: isOrch ? "cpu" : "sparkle",
        ...(mark ? { mark } : {}),
        ...(isOrch ? { badges: [{ text: "Orchestrator", tone: "accent" }] } : {}),
        mono: true,
      };
    };

    if (opt && opt.type === "select") {
      currentId = String(opt.currentValue);
      items = flattenConfigOptions(opt.options).map((o) =>
        makeModelItem(o.value, o.name, o.group ?? classifyModelGroup(o.name), o.description),
      );
    } else if (this.legacyModels) {
      currentId = this.legacyModels.currentModelId;
      items = this.legacyModels.availableModels.map((m) =>
        makeModelItem(m.modelId, m.name, classifyModelGroup(m.name), m.description),
      );
    }

    const countByScope = (s: string) => items.filter((it) => it.scopeId === s).length;
    const scopes: PickerScope[] = [
      { id: "all", label: "All models", icon: "sparkle", count: items.length },
      ...(countByScope("orchestrator") > 0
        ? [{ id: "orchestrator", label: "Orchestrator", icon: "cpu", count: countByScope("orchestrator") }]
        : []),
      ...(countByScope("google") > 0
        ? [
            {
              id: "google",
              label: "Google Gemini",
              mark: { text: "Google", icon: "provider:google" },
              count: countByScope("google"),
            },
          ]
        : []),
      ...(countByScope("anthropic") > 0
        ? [
            {
              id: "anthropic",
              label: "Anthropic Claude",
              mark: { text: "Anthropic", icon: "provider:anthropic" },
              count: countByScope("anthropic"),
            },
          ]
        : []),
    ];

    this.overlay = {
      type: "picker",
      state: {
        kind: "model",
        title: "Model",
        noun: "models",
        query: "",
        selectedId: currentId ?? items[0]?.id ?? null,
        currentId,
        loading: false,
        error: items.length === 0 ? "Antigravity ACP has not advertised models yet." : null,
        items,
        scopes: scopes.length > 2 ? scopes : undefined,
        scope: scopes.length > 2 ? "all" : undefined,
        scopeStyle: scopes.length > 2 ? "rail" : undefined,
        previewMode: "aside",
        level: this.getEffortBarData(),
      },
    };
    this.syncFocus();
    this.scheduleRender();
  }

  private openOrchestratorMenu(): void {
    const orch = this.orchestratorConfig;
    const items: PickerItemData[] = [
      {
        id: "orch:planner",
        label: `Planner · ${orch.planner}`,
        detail: "High-reasoning planner (agy settings.json › orchestrator.planner)",
        group: "Planner & Worker",
        icon: "sparkle",
      },
      {
        id: "orch:executor",
        label: `Worker (Executor) · ${orch.executor}`,
        detail: "Execution worker model (agy settings.json › orchestrator.executor)",
        group: "Planner & Worker",
        icon: "cpu",
      },
      {
        id: "orch:preset",
        label: "Apply Neon / Carbon Preset…",
        detail: "One-click Planner → Worker pairings",
        group: "Planner & Worker",
        icon: "bolt",
      },
      {
        id: "orch:switch:gemini-pro-orchestrator-neon",
        label: "Use Orchestrator (Neon)",
        detail: formatOrchestratorSummary(orch),
        group: "Switch Orchestrator Model",
        icon: "cpu",
      },
      {
        id: "orch:switch:gemini-pro-orchestrator",
        label: "Use Orchestrator (Carbon)",
        detail: formatOrchestratorSummary(orch),
        group: "Switch Orchestrator Model",
        icon: "cpu",
      },
      {
        id: "orch:switch:gemini-pro-orchestrator-argon",
        label: "Use Orchestrator (Argon)",
        detail: formatOrchestratorSummary(orch),
        group: "Switch Orchestrator Model",
        icon: "cpu",
      },
      {
        id: "orch:reload",
        label: "Reload ACP Session Worker Now",
        detail: "Respawn worker so updated planner/worker apply immediately",
        group: "Session",
        icon: "repeat",
      },
      {
        id: "orch:settings",
        label: "Open Settings (/config)",
        detail: "View all ACP session options & display preferences",
        group: "Session",
        icon: "gear",
      },
    ];

    this.overlay = {
      type: "picker",
      state: {
        kind: "orchestrator-menu",
        title: `Orchestrator · ${formatOrchestratorSummary(orch)}`,
        noun: "options",
        query: "",
        selectedId: items[0]!.id,
        currentId: null,
        loading: false,
        error: null,
        previewMode: "aside",
        items,
      },
    };
    this.syncFocus();
    this.scheduleRender();
  }

  private openOrchestratorRolePicker(role: "planner" | "executor"): void {
    const candidates = getOrchestratorWorkerCandidates(this.legacyModels?.availableModels);
    const current =
      role === "planner" ? this.orchestratorConfig.planner : this.orchestratorConfig.executor;

    const items: PickerItemData[] = candidates.map((c) => {
      const scopeId = c.group === "Claude" ? "anthropic" : "google";
      const mark = buildModelMark(c.name);
      return {
        id: c.name,
        label: c.name,
        group: c.group,
        scopeId,
        icon: role === "planner" ? "sparkle" : "cpu",
        ...(mark ? { mark } : {}),
        mono: true,
      };
    });

    const gCount = items.filter((it) => it.scopeId === "google").length;
    const aCount = items.filter((it) => it.scopeId === "anthropic").length;
    const scopes: PickerScope[] = [
      { id: "all", label: "All models", icon: "sparkle", count: items.length },
      ...(gCount > 0
        ? [{ id: "google", label: "Google Gemini", mark: { text: "Google", icon: "provider:google" }, count: gCount }]
        : []),
      ...(aCount > 0
        ? [{ id: "anthropic", label: "Anthropic Claude", mark: { text: "Anthropic", icon: "provider:anthropic" }, count: aCount }]
        : []),
    ];

    this.overlay = {
      type: "picker",
      state: {
        kind: role === "planner" ? "orchestrator-planner" : "orchestrator-executor",
        title: role === "planner" ? "Orchestrator Planner Model" : "Orchestrator Worker Model",
        noun: "models",
        query: "",
        selectedId: current,
        currentId: current,
        loading: false,
        error: null,
        items,
        scopes: scopes.length > 2 ? scopes : undefined,
        scope: scopes.length > 2 ? "all" : undefined,
        scopeStyle: scopes.length > 2 ? "rail" : undefined,
        previewMode: "aside",
      },
    };
    this.syncFocus();
    this.scheduleRender();
  }

  private openOrchestratorPresetPicker(): void {
    const items: PickerItemData[] = ORCHESTRATOR_PRESETS.map((p) => ({
      id: p.id,
      label: p.label,
      detail: p.detail,
      group: p.orchestratorModelId.includes("neon") ? "Orchestrator (Neon)" : "Orchestrator (Carbon)",
      icon: "bolt",
    }));

    this.overlay = {
      type: "picker",
      state: {
        kind: "orchestrator-preset",
        title: "Orchestrator Presets",
        noun: "presets",
        query: "",
        selectedId: items[0]?.id ?? null,
        currentId: null,
        loading: false,
        error: null,
        previewMode: "aside",
        items,
      },
    };
    this.syncFocus();
    this.scheduleRender();
  }

  private openSkillsPicker(initialQuery = ""): void {
    const matches = this.commands.search("", { limit: 400, skillsOnly: true });
    const items: PickerItemData[] = matches.map((m) => {
      const flags = this.commands.getFlagsForCommand(m.entry.name);
      const scopeIds = [m.entry.category, ...(m.isRecent ? ["recent"] : [])];
      return {
        id: m.entry.name,
        label: m.entry.label,
        detail: m.entry.description,
        group: m.isRecent ? "Recent" : m.entry.group,
        icon: m.entry.icon,
        scopeId: m.entry.category,
        scopeIds,
        ...(m.isRecent ? { badges: [{ text: "recent", tone: "accent" }] } : {}),
        ...(flags.length > 0 ? { facts: { flags: `${flags.length} flags` } } : {}),
        mono: true,
      };
    });

    const countScope = (s: string) =>
      items.filter((it) => it.scopeIds?.includes(s) || it.scopeId === s).length;
    const scopes: PickerScope[] = [
      { id: "all", label: "All skills", icon: "layers", count: items.length },
      ...(countScope("recent") > 0
        ? [{ id: "recent", label: "Recent", icon: "history", count: countScope("recent") }]
        : []),
      ...(countScope("project") > 0
        ? [{ id: "project", label: "Project", icon: "folder", count: countScope("project") }]
        : []),
      ...(countScope("ck") > 0
        ? [{ id: "ck", label: "ClaudeKit", icon: "wand", count: countScope("ck") }]
        : []),
      ...(countScope("omp") > 0
        ? [{ id: "omp", label: "OMP", icon: "bolt", count: countScope("omp") }]
        : []),
      ...(countScope("skill") > 0
        ? [{ id: "skill", label: "Plugins", icon: "sparkle", count: countScope("skill") }]
        : []),
    ];

    const selectedId = items[0]?.id ?? null;
    if (selectedId) this.ensureSkillPreviewLoaded(selectedId);

    this.overlay = {
      type: "picker",
      state: {
        kind: "skills",
        title: `Skills (${items.length})`,
        noun: "skills",
        query: initialQuery,
        selectedId,
        currentId: null,
        loading: false,
        error: items.length === 0 ? "No skills discovered yet (waiting for ACP)." : null,
        items,
        scopes: scopes.length > 2 ? scopes : undefined,
        scope: scopes.length > 2 ? "all" : undefined,
        scopeStyle: scopes.length > 2 ? "column" : undefined,
        columns: [{ id: "flags", head: "Flags", format: "dim", priority: 50 }],
        previewMode: "side",
      },
    };
    this.syncFocus();
    this.scheduleRender();
  }

  private openModePicker(): void {
    const opt = this.getModeConfigOption();
    let items: PickerItemData[] = [];

    if (opt && opt.type === "select") {
      items = flattenConfigOptions(opt.options).map((o) => ({
        id: o.value,
        label: o.name,
        detail: o.description ?? undefined,
        icon: "sliders",
      }));
    } else if (this.modes) {
      items = this.modes.availableModes.map((m) => ({
        id: m.id,
        label: m.name,
        detail: m.description ?? undefined,
        icon: "sliders",
      }));
    }

    if (!items.some((it) => isYoloModeId(it.id))) {
      items.push({
        id: YOLO_MODE_ID,
        label: YOLO_MODE_LABEL,
        detail: YOLO_MODE_DESCRIPTION,
        icon: "bolt",
        badges: [{ text: "No prompts", tone: "warning" }],
      });
    }

    const currentId = this.getCurrentModeId() || items[0]?.id || null;

    this.overlay = {
      type: "picker",
      state: {
        kind: "mode",
        title: "Mode",
        noun: "modes",
        query: "",
        selectedId: currentId ?? items[0]?.id ?? null,
        currentId,
        loading: false,
        error: null,
        items,
      },
    };
    this.syncFocus();
    this.scheduleRender();
  }

  private openEffortPicker(): void {
    const bar = this.getEffortBarData();
    const items: PickerItemData[] = (bar?.steps ?? []).map((s) => ({
      id: s.id,
      label: s.label,
      icon: "brain",
    }));
    const currentId = bar?.value ?? null;

    this.overlay = {
      type: "picker",
      state: {
        kind: "effort",
        title: "Reasoning Effort",
        noun: "effort levels",
        query: "",
        selectedId: currentId ?? items[0]?.id ?? null,
        currentId,
        loading: false,
        error: items.length === 0 ? "Current Antigravity model has no separate effort selector." : null,
        items,
      },
    };
    this.syncFocus();
    this.scheduleRender();
  }

  private async openResumePicker(allFolders = false): Promise<void> {
    const canDelete = Boolean(
      this.acp.getInitializeResult()?.agentCapabilities?.sessionCapabilities?.delete,
    );
    const customActions: Array<Record<string, unknown>> = [
      { id: "use", keys: ["enter"], label: "Resume", primary: true },
      ...(canDelete ? [{ id: "delete", label: "Delete", danger: true }] : []),
      { end: true, id: "close", keys: ["esc"], label: "Close" },
    ];

    const pickerState: ModalPickerState = {
      kind: "sessions",
      title: "Sessions",
      noun: "sessions",
      query: "",
      selectedId: null,
      currentId: this.sessionId,
      loading: true,
      error: null,
      items: [],
      allFolders,
      tabs: [
        { id: "folder", label: "This folder" },
        { id: "all", label: "All folders" },
      ],
      tab: allFolders ? "all" : "folder",
      previewMode: "side",
      customActions,
    };
    this.overlay = { type: "picker", state: pickerState };
    this.syncFocus();
    this.scheduleRender();

    try {
      const res = await this.acp.listSessions(allFolders ? undefined : this.opts.cwd);
      this.sessions = res.sessions ?? [];
      pickerState.loading = false;
      pickerState.items = this.sessions.map((s) => ({
        id: s.sessionId,
        label: s.title || s.sessionId,
        detail: allFolders && s.cwd ? s.cwd : undefined,
        title: formatSessionTooltip(s.updatedAt),
        group: classifySessionDateGroup(s.updatedAt),
        facts: { when: formatCompactAge(s.updatedAt) },
        ...(s.sessionId === this.sessionId
          ? { badges: [{ text: "current", tone: "accent" }] }
          : {}),
      }));
      pickerState.selectedId = pickerState.items[0]?.id ?? null;
    } catch (err) {
      pickerState.loading = false;
      pickerState.error =
        err instanceof Error ? err.message : "Could not list sessions from Antigravity ACP.";
    }
    this.scheduleRender();
  }

  private openConfigPicker(initialPage?: PrefsPageId): void {
    this.overlay = {
      type: "prefs",
      state: {
        page: initialPage ?? "models",
        query: "",
        cursor: 0,
        focus: null,
      },
    };
    this.syncFocus();
    this.scheduleRender();
  }

  private buildUsagePanelData(): UsagePanelData {
    return {
      snapshot: this.quota,
      loading: this.quotaLoading,
      activeModelLabel: this.getModelLabel(),
      sessionUsage: this.usage,
      turnCount: this.items.filter((it) => it.kind === "prompt").length,
      now: Date.now(),
    };
  }

  private openUsagePanel(forceRefresh = true): void {
    this.overlay = { type: "usage", data: this.buildUsagePanelData() };
    this.syncFocus();
    this.scheduleRender();
    void this.refreshQuota(forceRefresh);
  }

  private async refreshQuota(force = false): Promise<void> {
    if (this.disposed) return;
    const now = Date.now();
    if (!force && this.lastQuotaFetchAt > 0 && now - this.lastQuotaFetchAt < 60_000) {
      return;
    }
    if (this.quotaFetchInFlight) {
      return this.quotaFetchInFlight;
    }

    this.quotaLoading = true;
    if (this.overlay.type === "usage") {
      this.overlay = { type: "usage", data: this.buildUsagePanelData() };
      this.scheduleRender();
    }

    const job = (async () => {
      try {
        const snap = await fetchAgyUsage({ binary: this.opts.agyBinary });
        if (this.disposed) return;
        this.lastQuotaFetchAt = Date.now();
        if (snap.groups.length > 0 || !this.quota || this.quota.groups.length === 0) {
          this.quota = snap;
        }
      } finally {
        this.quotaLoading = false;
        this.quotaFetchInFlight = null;
        if (!this.disposed) {
          if (this.overlay.type === "usage") {
            this.overlay = { type: "usage", data: this.buildUsagePanelData() };
          }
          this.scheduleRender();
        }
      }
    })();

    this.quotaFetchInFlight = job;
    return job;
  }

  private openContextPanel(): void {
    const data: ContextPanelData = {
      sessionId: this.sessionId,
      cwd: this.opts.cwd,
      modelLabel: this.getModelLabel(),
      effortLabel: this.getEffortLabel(),
      modeLabel: this.getModeLabel(),
      isOrchestrator: this.isOrchestratorActive(),
      orchestratorSummary: `${this.orchestratorConfig.planner} → ${this.orchestratorConfig.executor}`,
      usage: this.usage,
      turnCount: this.items.filter((it) => it.kind === "prompt").length,
      skillCount: this.commands.getSkills().length,
      toolCount: this.toolsByCallId.size,
    };
    this.overlay = { type: "context", data };
    this.syncFocus();
    this.scheduleRender();
  }

  private buildPrefsContext(): PrefsBuildContext {
    const effortBar = this.getEffortBarData();
    return {
      settings: this.settings,
      configOptions: this.configOptions,
      legacyModels: this.legacyModels,
      modes: this.modes,
      modelId: this.getCurrentModelId(),
      modelLabel: this.getModelLabel(),
      modeId: this.getCurrentModeId(),
      effortValue: effortBar?.value ?? null,
      effortSteps: effortBar?.steps ?? [],
      orchestrator: this.orchestratorConfig,
      isOrchestrator: this.isOrchestratorActive(),
    };
  }

  private async applyPrefsChange(itemId: string, value: unknown): Promise<void> {
    if (itemId === "model" && typeof value === "string") {
      await this.selectModel(value).catch((e) =>
        this.addNotice("error", "Model switch failed", String(e)),
      );
      return;
    }
    if (itemId === "effort" && typeof value === "string") {
      await this.selectEffort(value).catch((e) =>
        this.addNotice("error", "Effort switch failed", String(e)),
      );
      return;
    }
    if (itemId === "mode" && typeof value === "string") {
      await this.selectMode(value).catch((e) =>
        this.addNotice("error", "Mode switch failed", String(e)),
      );
      return;
    }
    if (itemId.startsWith("acp:") && this.sessionId) {
      const configId = itemId.slice(4);
      if (typeof value === "string" || typeof value === "boolean") {
        await this.acp
          .setConfigOption(this.sessionId, configId, value)
          .then((res) => {
            if (res.configOptions) this.configOptions = res.configOptions;
          })
          .catch((e) => this.addNotice("error", "Option update failed", String(e)));
      }
      this.scheduleRender();
      return;
    }
    if (itemId === "orch:planner") {
      const next = value === null ? DEFAULT_ORCH_PLANNER : String(value);
      await this.updateOrchestratorPair({ planner: next });
      return;
    }
    if (itemId === "orch:executor") {
      const next = value === null ? DEFAULT_ORCH_EXECUTOR : String(value);
      await this.updateOrchestratorPair({ executor: next });
      return;
    }
    if (itemId === "orch:preset") {
      const preset = ORCHESTRATOR_PRESETS.find((p) => p.id === value);
      if (preset) {
        await this.updateOrchestratorPair(
          { planner: preset.planner, executor: preset.executor },
          preset.orchestratorModelId,
        );
      }
      return;
    }

    if (itemId === "ui:syncAgySettings") {
      this.settings.syncAgySettings = value === null ? true : Boolean(value);
    } else if (itemId === "ui:permissionStyle") {
      this.settings.permissionStyle = value === "modal" ? "modal" : "inline";
    } else if (itemId === "ui:diffMode") {
      this.settings.diffMode =
        value === "unified" || value === "split" ? value : "auto";
    } else if (itemId === "ui:foldThinking") {
      this.settings.foldThinking = value === null ? false : Boolean(value);
    } else if (itemId === "ui:toolPreviewLines") {
      const num = value === null ? DEFAULT_TOOL_PREVIEW_LINES : Number(value);
      if (Number.isFinite(num)) {
        this.settings.toolPreviewLines = Math.max(3, Math.min(30, Math.round(num)));
      }
    } else if (itemId === "ui:showTodoHud") {
      this.settings.showTodoHud = value === null ? true : Boolean(value);
    } else if (itemId === "ui:useToasts") {
      this.settings.useToasts = value === null ? true : Boolean(value);
    } else if (itemId === "ui:showUsage") {
      this.settings.showUsage = value === null ? true : Boolean(value);
    } else if (itemId === "ui:showRate") {
      this.settings.showRate = value === null ? true : Boolean(value);
    } else if (itemId === "ui:autocompleteStyle") {
      this.settings.autocompleteStyle = value === "list" ? "list" : "bar";
    } else if (itemId === "ui:attachmentStyle") {
      this.settings.attachmentStyle =
        value === "chip" || value === "pill" ? value : "tile";
    } else if (itemId === "ui:hostChips") {
      if (value === null) {
        this.settings.hostChips = [...DEFAULT_HOST_CHIPS];
      } else if (Array.isArray(value)) {
        this.settings.hostChips = value.filter(
          (v): v is "place" | "git" | "pull" =>
            v === "place" || v === "git" || v === "pull",
        );
      }
    }
    saveSettings(this.settings);
    this.scheduleRender();
  }

  private ensureSkillPreviewLoaded(skillName: string): void {
    const entry = this.commands.getByName(skillName);
    const skillPath = entry?.skillPath;
    if (!skillPath) return;
    if (this.skillPreviewCache.has(skillPath) || this.skillPreviewLoading.has(skillPath)) {
      return;
    }
    this.skillPreviewLoading.add(skillPath);
    readFile(skillPath, "utf8")
      .then((raw) => {
        const lines = raw.split(/\r?\n/).slice(0, 50).join("\n");
        const excerpt = lines.length > 2400 ? `${lines.slice(0, 2400)}\n…` : lines;
        this.skillPreviewCache.set(skillPath, excerpt);
        this.skillPreviewLoading.delete(skillPath);
        if (this.overlay.type === "picker" && this.overlay.state.kind === "skills") {
          this.scheduleRender();
        }
      })
      .catch(() => {
        this.skillPreviewLoading.delete(skillPath);
      });
  }

  private buildPickerPreview(state: ModalPickerState): TspNode[] | undefined {
    const selId = state.selectedId;
    if (!selId) return undefined;

    if (
      state.kind === "model" ||
      state.kind === "orchestrator-planner" ||
      state.kind === "orchestrator-executor" ||
      state.kind === "orchestrator-preset" ||
      state.kind === "orchestrator-menu"
    ) {
      const item = state.items.find((it) => it.id === selId);
      if (!item) return undefined;

      const isOrch =
        state.kind === "orchestrator-menu" ||
        state.kind === "orchestrator-preset" ||
        isOrchestratorModelId(item.id) ||
        isOrchestratorModelId(item.label);

      const kvItems: Array<{ k: string; v: string }> = [
        { k: "Selection", v: item.label },
        ...(state.kind === "model" ? [{ k: "Model ID", v: item.id }] : []),
        ...(item.group ? [{ k: "Family", v: item.group }] : []),
      ];

      if (state.kind === "model" && state.level) {
        const curStep = state.level.steps.find((s) => s.id === state.level!.value);
        kvItems.push({ k: "Effort", v: curStep?.label ?? state.level.value });
      }

      if (isOrch) {
        kvItems.push(
          { k: "Planner", v: this.orchestratorConfig.planner },
          { k: "Worker", v: this.orchestratorConfig.executor },
        );
      }

      const nodes: TspNode[] = [
        {
          id: "layer.picker.pv.kv",
          k: "kv",
          p: { key: "pv-kv", items: kvItems },
        },
      ];
      if (item.detail) {
        nodes.push({
          id: "layer.picker.pv.desc",
          k: "md",
          p: { key: "pv-desc", text: item.detail },
        });
      }
      return nodes;
    }

    if (state.kind === "skills") {
      const entry = this.commands.getByName(selId);
      if (!entry) return undefined;

      const hint = this.commands.getInputHint(entry.name);
      const flags = this.commands.getFlagsForCommand(entry.name);
      const nodes: TspNode[] = [
        {
          id: "layer.skills.pv.head",
          k: "row",
          p: { key: "pv-head", align: "center", gap: "sm" },
          c: [
            {
              id: "layer.skills.pv.head.title",
              k: "text",
              p: { key: "title", spans: [{ t: entry.label, s: "strong" }] },
            },
            {
              id: "layer.skills.pv.head.badge",
              k: "badge",
              p: { key: "badge", text: entry.group, tone: "accent" },
            },
          ],
        },
        {
          id: "layer.skills.pv.desc",
          k: "md",
          p: { key: "pv-desc", text: entry.fullDescription || entry.description },
        },
        {
          id: "layer.skills.pv.usage",
          k: "code",
          p: {
            key: "pv-usage",
            lang: "bash",
            text: hint ? `/${entry.name} ${hint}` : `/${entry.name}`,
          },
        },
      ];

      if (flags.length > 0) {
        nodes.push({
          id: "layer.skills.pv.flags",
          k: "kv",
          p: {
            key: "pv-flags",
            items: flags.slice(0, 8).map((f) => ({ k: f.flag, v: f.detail })),
          },
        });
      }

      if (entry.skillPath) {
        const excerpt = this.skillPreviewCache.get(entry.skillPath);
        if (excerpt) {
          nodes.push({
            id: "layer.skills.pv.doc",
            k: "code",
            p: {
              key: "pv-doc",
              lang: "markdown",
              text: excerpt,
              preview: { lines: 16 },
            },
          });
        }
      }
      return nodes;
    }

    if (state.kind === "sessions") {
      const sess = this.sessions.find((s) => s.sessionId === selId);
      if (!sess) return undefined;
      const kvItems: Array<{ k: string; v: string }> = [
        { k: "Title", v: sess.title || "Untitled session" },
        { k: "Session ID", v: sess.sessionId },
        ...(sess.cwd ? [{ k: "Workspace", v: sess.cwd }] : []),
        ...(sess.updatedAt ? [{ k: "Updated", v: formatSessionTooltip(sess.updatedAt) ?? sess.updatedAt }] : []),
        ...(sess.sessionId === this.sessionId ? [{ k: "Status", v: "Current active session" }] : []),
      ];
      return [
        {
          id: "layer.sessions.pv.kv",
          k: "kv",
          p: { key: "pv-kv", items: kvItems },
        },
      ];
    }

    return undefined;
  }

  private openConfigOptionPicker(opt: AcpConfigOption): void {
    const flat = flattenConfigOptions(opt.options);
    const currentId = String(opt.currentValue);
    this.overlay = {
      type: "picker",
      state: {
        kind: "config-option",
        configId: opt.id,
        title: opt.name,
        noun: opt.name.toLowerCase(),
        query: "",
        selectedId: currentId,
        currentId,
        loading: false,
        error: null,
        items: flat.map((o) => ({
          id: o.value,
          label: o.name,
          detail: o.description ?? undefined,
          group: o.group,
        })),
      },
    };
    this.syncFocus();
    this.scheduleRender();
  }

  // ---- Completion Popup (`/cmd`, `/skill:`, `--flag`, and `@file`) ----

  private getActiveCompletion(): CompletionPopupState | null {
    if (this.overlay.type !== "none" || this.pendingPermission) return null;
    if (this.completionDismissedAtText === this.editor.text) return null;

    const trigger = this.editor.getCompletionTrigger();
    if (!trigger) {
      this.lastCompletionKind = null;
      this.completionScope = "all";
      return null;
    }

    if (this.lastCompletionKind !== trigger.kind) {
      this.lastCompletionKind = trigger.kind;
      this.completionScope = "all";
    }

    if (trigger.kind === "slash") {
      const skillCount = this.commands.getSkills().length;
      const isSkillFilter = trigger.query.trim().toLowerCase().startsWith("skill:");
      const scope = !trigger.inline && !isSkillFilter ? this.completionScope : "all";

      const matches = this.commands.search(trigger.query, {
        limit: 48,
        inlineMode: trigger.inline,
        collapseSkills: !trigger.inline && scope === "all",
        skillsOnly: scope === "skills",
      });

      const scopedMatches = matches.filter((m) => {
        if (scope === "session") return m.entry.category === "session";
        if (scope === "antigravity") return m.entry.category === "antigravity";
        return true;
      });

      const toneByCat: Record<string, string> = {
        session: "accent",
        antigravity: "info",
        ck: "warning",
        project: "success",
        omp: "success",
        skill: "muted",
      };
      const badgeByCat: Record<string, string> = {
        session: "Session",
        antigravity: "Antigravity",
        project: "Project",
        ck: "ClaudeKit",
        omp: "OMP",
        skill: "Skill",
      };

      const items: PickerItemData[] = scopedMatches.map((m) => {
        const ent = m.entry;
        let value: string | undefined;
        if (ent.name === "model") value = this.getModelLabel();
        else if (ent.name === "orchestrator") value = formatOrchestratorSummary(this.orchestratorConfig);
        else if (ent.name === "mode") value = this.getModeLabel();
        else if (ent.name === "yolo") value = this.yoloMode ? "ON" : "OFF";
        else if (ent.name === "effort") value = this.getEffortLabel() ?? undefined;
        else if (ent.name === "skills") value = `${skillCount} skills`;
        else if (ent.name === "usage") {
          value =
            this.quota && this.quota.groups.length > 0
              ? formatQuotaSummarySeg(this.quota, this.getModelLabel())?.text
              : undefined;
        } else value = m.isRecent ? "Recent" : badgeByCat[ent.category];

        return {
          id: `cmd:${ent.name}`,
          label: ent.label,
          detail: ent.description,
          group: m.isRecent ? "Recent" : ent.group,
          icon: ent.icon,
          tone: toneByCat[ent.category],
          value,
          hint: ent.shortcut,
          hits: m.hits,
          instant: ent.instant,
        };
      });

      if (!trigger.query.trim() && !trigger.inline && skillCount > 0 && scope === "all") {
        items.push({
          id: "cmd:skill:",
          label: "/skill:",
          detail: "Browse & filter all installed skills",
          group: "Skills",
          icon: "layers",
          tone: "accent",
          value: `${skillCount} skills`,
          insertText: "/skill:",
          keepOpen: true,
        });
      }

      const scopes: PickerScope[] | undefined =
        !trigger.inline && !isSkillFilter
          ? [
              { id: "all", label: "All", icon: "sparkle" },
              { id: "session", label: "Session", icon: "sliders" },
              { id: "antigravity", label: "Antigravity", icon: "bolt" },
              ...(skillCount > 0
                ? [{ id: "skills", label: "Skills", icon: "layers", count: skillCount }]
                : []),
            ]
          : undefined;

      if (items.length === 0 && !scopes) return null;

      const statusText = isSkillFilter
        ? `${items.length} skills · Tab insert · Enter run · Esc close`
        : !trigger.query.trim() && !trigger.inline && skillCount > 0
          ? `${items.length} commands · ↑↓ navigate · Tab complete · Enter run · /skill: for ${skillCount} skills`
          : `${items.length} commands · ↑↓ navigate · Tab complete · Enter run`;

      return {
        trigger,
        items,
        preFiltered: true,
        noun: isSkillFilter || scope === "skills" ? "skills" : "commands",
        selectedId: this.completionSelectedId ?? items[0]?.id ?? null,
        statusText,
        ...(scopes ? { scopes, scope } : {}),
      };
    }

    if (trigger.kind === "flag" && trigger.commandName) {
      const allFlags = this.commands.getFlagsForCommand(trigger.commandName);
      if (allFlags.length === 0) return null;

      const existingTokens = new Set(this.editor.text.split(/\s+/));
      const available = allFlags.filter((f) => !existingTokens.has(f.flag));
      if (available.length === 0) return null;

      const flagItems: PickerItemData[] = available.map((f) => ({
        id: `flag:${f.flag}`,
        label: f.flag,
        detail: f.detail,
        group: "Flags",
        icon: "sliders",
        tone: f.recommended ? "accent" : "info",
        value: f.recommended ? "recommended" : undefined,
        mono: true,
      }));

      const matched = fuzzyMatch(
        flagItems,
        trigger.query,
        (i) => `${i.label} ${i.detail ?? ""}`,
        20,
      );
      if (matched.length === 0) return null;

      const items = matched.map((m) => ({ ...m.item, hits: m.hits }));
      return {
        trigger,
        items,
        preFiltered: true,
        noun: "flags",
        selectedId: this.completionSelectedId ?? items[0]!.id,
        statusText: `${items.length} flags for /${trigger.commandName} · Tab add · Esc close`,
      };
    }

    const showFullPath = trigger.query.includes("/");
    const allFileItems: PickerItemData[] = this.workspaceFiles.map((f) => {
      const scopeId = classifyFileScope(f.name);
      return {
        id: `file:${f.path}`,
        label: showFullPath ? f.path : f.name,
        detail: f.dir || undefined,
        icon: getFileIconName(f.path),
        scopeId,
        insertText: `@${f.path} `,
        value: scopeId === "images" ? "image" : undefined,
        mono: true,
      };
    });

    const countFileScope = (s: string) =>
      allFileItems.filter((it) => it.scopeId === s).length;
    const fileScopes: PickerScope[] = [
      { id: "all", label: "All files", icon: "files", count: allFileItems.length },
      ...(countFileScope("code") > 0 || this.completionScope === "code"
        ? [{ id: "code", label: "Code", icon: "file-code", count: countFileScope("code") }]
        : []),
      ...(countFileScope("docs") > 0 || this.completionScope === "docs"
        ? [{ id: "docs", label: "Docs", icon: "doc", count: countFileScope("docs") }]
        : []),
      ...(countFileScope("images") > 0 || this.completionScope === "images"
        ? [{ id: "images", label: "Images", icon: "file-image", count: countFileScope("images") }]
        : []),
    ];

    const activeFileScope = this.completionScope;
    const scopedFiles =
      activeFileScope === "all"
        ? allFileItems
        : allFileItems.filter((it) => it.scopeId === activeFileScope);

    const matched = fuzzyMatch(
      scopedFiles,
      trigger.query,
      (i) => i.insertText?.slice(1).trimEnd() ?? i.label,
      40,
    );
    if (matched.length === 0 && fileScopes.length <= 1) return null;
    const items = matched.map((m) => ({
      ...m.item,
      hits: showFullPath ? m.hits : [],
    }));
    return {
      trigger,
      items,
      preFiltered: true,
      noun: "files",
      selectedId: this.completionSelectedId ?? items[0]?.id ?? null,
      statusText: `${items.length} files · Tab insert · Esc close`,
      ...(fileScopes.length > 1 ? { scopes: fileScopes, scope: activeFileScope } : {}),
    };
  }

  private acceptCompletion(comp: CompletionPopupState, itemId?: string, executeSlash = false): void {
    const chosen =
      comp.items.find((it) => it.id === (itemId ?? comp.selectedId)) ?? comp.items[0];
    if (!chosen) return;

    if (chosen.keepOpen && chosen.insertText) {
      this.editor.applyCompletion(comp.trigger, chosen.insertText);
      this.completionSelectedId = null;
      this.completionDismissedAtText = null;
      this.completionScope = "all";
      this.scheduleRender();
      return;
    }

    if (chosen.insertText) {
      this.editor.applyCompletion(comp.trigger, chosen.insertText);
      this.completionSelectedId = null;
      this.completionScope = "all";
      this.scheduleRender();
      return;
    }

    if (comp.trigger.kind === "slash") {
      const cmdLabel = chosen.label;
      if (executeSlash && !comp.trigger.inline && chosen.instant) {
        this.editor.clear();
        this.completionSelectedId = null;
        this.completionScope = "all";
        void this.submitPromptText(cmdLabel);
        return;
      }
      this.editor.applyCompletion(comp.trigger, `${cmdLabel} `);
    } else if (comp.trigger.kind === "flag") {
      this.editor.applyCompletion(comp.trigger, `${chosen.label} `);
    } else {
      this.editor.applyCompletion(comp.trigger, `@${chosen.label} `);
    }
    this.completionSelectedId = null;
    this.completionScope = "all";
    this.scheduleRender();
  }

  // ---- Input & TSP Event Handling ----

  private handlePaste(text: string): void {
    if (this.overlay.type === "picker") {
      this.overlay.state.query += text.replace(/[\r\n]+/g, " ");
      this.scheduleRender();
      return;
    }
    if (this.overlay.type === "prefs") {
      const clean = text.replace(/[\r\n]+/g, " ");
      const st = this.overlay.state;
      st.query = st.query.slice(0, st.cursor) + clean + st.query.slice(st.cursor);
      st.cursor += clean.length;
      st.focus = null;
      this.scheduleRender();
      return;
    }
    if (this.overlay.type === "none" && !this.pendingPermission) {
      this.insertPastedText(text, false);
    }
  }

  private handleKey(key: KeyEvent): void {
    // Ctrl+C: close overlay / cancel turn / clear draft / exit on double Ctrl+C
    if (key.ctrl && key.name === "c") {
      if (this.pendingPermission) {
        this.resolvePermission("deny");
        return;
      }
      if (this.overlay.type !== "none") {
        this.overlay = { type: "none" };
        this.syncFocus();
        this.scheduleRender();
        return;
      }
      if (this.busy) {
        this.cancelTurn();
        return;
      }
      if (
        this.editor.text.length > 0 ||
        this.attachedImages.length > 0 ||
        this.pastedTexts.length > 0
      ) {
        this.editor.clear();
        this.attachedImages = [];
        this.pastedTexts = [];
        this.completionDismissedAtText = null;
        this.completionSelectedId = null;
        this.scheduleRender();
        return;
      }
      const now = Date.now();
      if (now - this.lastCtrlC < 1500) {
        this.shutdown(false);
        return;
      }
      this.lastCtrlC = now;
      this.showToast("info", "Press Ctrl+C again to exit", undefined, 1500);
      return;
    }

    if (
      key.ctrl &&
      key.name === "d" &&
      this.editor.text.length === 0 &&
      this.attachedImages.length === 0 &&
      this.overlay.type === "none" &&
      !this.pendingPermission
    ) {
      this.shutdown(false);
      return;
    }

    // 1. Help Overlay keys
    if (this.overlay.type === "help") {
      if (key.name === "escape" || key.text === "?") {
        this.overlay = { type: "none" };
        this.syncFocus();
        this.scheduleRender();
      }
      return;
    }

    // 1b. Context & Session Overlay keys
    if (this.overlay.type === "context") {
      if (key.name === "escape") {
        this.overlay = { type: "none" };
        this.syncFocus();
        this.scheduleRender();
      } else if (key.name === "s" && !key.ctrl && !key.alt && !key.meta) {
        this.openConfigPicker();
      }
      return;
    }

    // 1b2. Quota & Usage Overlay keys
    if (this.overlay.type === "usage") {
      if (key.name === "escape") {
        this.overlay = { type: "none" };
        this.syncFocus();
        this.scheduleRender();
      } else if (key.name === "r" && !key.ctrl && !key.alt && !key.meta) {
        void this.refreshQuota(true);
      }
      return;
    }

    // 1c. Native Prefs Settings keys
    if (this.overlay.type === "prefs") {
      this.handlePrefsKey(this.overlay.state, key);
      return;
    }

    // 2. Modal Picker keys
    if (this.overlay.type === "picker") {
      this.handleModalPickerKey(this.overlay.state, key);
      return;
    }

    // 3. Pending Permission Prompt keys
    if (this.pendingPermission) {
      const tool = this.toolsByCallId.get(this.pendingPermission.toolCallId);
      const allowOpts = this.pendingPermission.options.filter(
        (o) => o.kind !== "reject_once" && o.kind !== "reject_always",
      );
      if (
        tool?.pendingApproval &&
        allowOpts.length > 1 &&
        (key.name === "up" || key.name === "down" || key.name === "left" || key.name === "right")
      ) {
        const curIdx = Math.max(
          0,
          allowOpts.findIndex((o) => o.optionId === tool.pendingApproval!.selectedOptionId),
        );
        const delta = key.name === "down" || key.name === "right" ? 1 : -1;
        tool.pendingApproval.selectedOptionId =
          allowOpts[(curIdx + delta + allowOpts.length) % allowOpts.length]!.optionId;
        this.scheduleRender();
        return;
      }
      if (key.name === "escape") {
        this.resolvePermission("deny");
        return;
      }
      if (key.name === "enter" || key.text === "1") {
        this.resolvePermission("option");
        return;
      }
      if (key.text && /^[2-9]$/.test(key.text)) {
        const primary = allowOpts.find((o) => o.kind === "allow_once") ?? allowOpts[0];
        const secondary = allowOpts.filter((o) => o !== primary);
        const idx = Number.parseInt(key.text, 10) - 2;
        if (secondary[idx]) {
          this.resolvePermission("option", secondary[idx]!.optionId);
        }
        return;
      }
      return;
    }

    // 4. Inline Caret Completion Popup keys
    const comp = this.getActiveCompletion();
    if (comp) {
      const list = comp.items;
      if (key.name === "escape") {
        this.completionDismissedAtText = this.editor.text;
        this.completionSelectedId = null;
        this.scheduleRender();
        return;
      }
      if (
        key.name === "up" ||
        key.name === "down" ||
        key.name === "pageup" ||
        key.name === "pagedown" ||
        (key.ctrl && (key.name === "n" || key.name === "p"))
      ) {
        if (list.length === 0) return;
        const idx = Math.max(
          0,
          list.findIndex((it) => it.id === comp.selectedId),
        );
        let nextIdx: number;
        if (key.name === "pageup" || key.name === "pagedown") {
          const step = key.name === "pagedown" ? 5 : -5;
          nextIdx = Math.max(0, Math.min(list.length - 1, idx + step));
        } else {
          const delta = key.name === "down" || (key.ctrl && key.name === "n") ? 1 : -1;
          nextIdx = (idx + delta + list.length) % list.length;
        }
        const next = list[nextIdx];
        if (next) {
          this.completionSelectedId = next.id;
          this.scheduleRender();
        }
        return;
      }
      if (key.name === "tab") {
        this.acceptCompletion(comp, undefined, false);
        return;
      }
      if (key.name === "enter" && !key.shift && !key.alt && !key.ctrl) {
        this.acceptCompletion(comp, undefined, true);
        return;
      }
    }

    // 5. Global Tern ACP shortcuts
    if (key.name === "escape") {
      if (this.busy) {
        this.cancelTurn();
        return;
      }
      if (
        this.editor.text.length > 0 ||
        this.attachedImages.length > 0 ||
        this.pastedTexts.length > 0
      ) {
        const now = Date.now();
        if (now - this.lastEscAt < 600) {
          this.editor.clear();
          this.attachedImages = [];
          this.pastedTexts = [];
          this.completionDismissedAtText = null;
          this.completionSelectedId = null;
          this.lastEscAt = 0;
          this.scheduleRender();
        } else {
          this.lastEscAt = now;
        }
      }
      return;
    }

    // Clipboard paste (Ctrl+Shift+V / Alt+Shift+V raw text; Ctrl+V / Alt+V image/files/text)
    if (key.shift && (key.ctrl || key.alt) && key.name === "v") {
      void this.handleClipboardPaste(true);
      return;
    }
    if ((key.ctrl || key.alt) && key.name === "v") {
      void this.handleClipboardPaste(false);
      return;
    }

    if ((key.name === "tab" && key.shift) || (key.alt && key.name === "t")) {
      this.cycleEffort();
      return;
    }
    if ((key.alt && key.name === "p") || (key.ctrl && key.name === "m")) {
      this.openModelPicker();
      return;
    }
    if (key.alt && key.name === "m") {
      this.openModePicker();
      return;
    }
    if (key.alt && key.name === "o") {
      this.openOrchestratorMenu();
      return;
    }
    if (key.alt && key.name === "s") {
      this.openSkillsPicker();
      return;
    }
    if (key.alt && key.name === "i") {
      this.openContextPanel();
      return;
    }
    if (key.alt && key.name === "u") {
      this.openUsagePanel(true);
      return;
    }
    if (key.ctrl && key.name === "o") {
      this.toolsExpandedAll = !this.toolsExpandedAll;
      this.scheduleRender();
      return;
    }
    if (key.ctrl && key.name === "t") {
      this.planCollapsed = !this.planCollapsed;
      this.scheduleRender();
      return;
    }
    if (key.alt && key.name === "up") {
      const lastQueued = this.queuedPrompts.pop();
      if (lastQueued !== undefined) {
        const txt = lastQueued.displayText ?? lastQueued.text;
        this.editor.setText(txt, txt.length);
        if (lastQueued.images && lastQueued.images.length > 0) {
          this.attachedImages.push(...lastQueued.images);
        }
        this.completionDismissedAtText = null;
        this.scheduleRender();
      }
      return;
    }
    if (key.text === "?" && !key.ctrl && !key.alt && !key.meta && this.editor.text.length === 0) {
      this.overlay = { type: "help" };
      this.syncFocus();
      this.scheduleRender();
      return;
    }

    // 6. Composer Editor keys
    if (key.name === "enter") {
      if (key.shift || key.alt) {
        this.editor.insert("\n");
        this.completionDismissedAtText = null;
        this.scheduleRender();
      } else {
        void this.submitDraft();
      }
      return;
    }
    if (key.ctrl && (key.name === "j" || key.name === "enter")) {
      if (key.name === "j") {
        this.editor.insert("\n");
        this.completionDismissedAtText = null;
        this.scheduleRender();
      } else {
        void this.submitDraft();
      }
      return;
    }
    if (key.ctrl && key.name === "q") {
      void this.submitDraft();
      return;
    }

    if (key.name === "backspace") {
      if (this.editor.text.length === 0 && this.attachedImages.length > 0) {
        this.attachedImages.pop();
        this.scheduleRender();
        return;
      }
      if (this.editor.backspace(key.ctrl || key.alt)) {
        this.pastedTexts = pruneUnusedPastes(this.editor.text, this.pastedTexts);
        this.completionDismissedAtText = null;
        this.completionSelectedId = null;
        this.scheduleRender();
      }
      return;
    }

    if (key.name === "delete") {
      if (this.editor.deleteForward(key.ctrl || key.alt)) {
        this.pastedTexts = pruneUnusedPastes(this.editor.text, this.pastedTexts);
        this.completionDismissedAtText = null;
        this.scheduleRender();
      }
      return;
    }

    if (key.alt && key.name === "d") {
      if (this.editor.deleteForward(true)) {
        this.pastedTexts = pruneUnusedPastes(this.editor.text, this.pastedTexts);
        this.completionDismissedAtText = null;
        this.scheduleRender();
      }
      return;
    }

    if (key.ctrl && key.name === "u") {
      if (this.editor.killToLineStart()) {
        this.pastedTexts = pruneUnusedPastes(this.editor.text, this.pastedTexts);
        this.scheduleRender();
      }
      return;
    }
    if (key.ctrl && key.name === "k") {
      if (this.editor.cursor < this.editor.text.length) {
        if (this.editor.killToLineEnd()) {
          this.pastedTexts = pruneUnusedPastes(this.editor.text, this.pastedTexts);
          this.scheduleRender();
        }
      } else {
        this.openSkillsPicker();
      }
      return;
    }
    if (key.ctrl && key.name === "y") {
      if (this.editor.yank()) {
        this.completionDismissedAtText = null;
        this.scheduleRender();
      }
      return;
    }
    if (key.ctrl && key.name === "w") {
      if (this.editor.backspace(true)) {
        this.pastedTexts = pruneUnusedPastes(this.editor.text, this.pastedTexts);
        this.scheduleRender();
      }
      return;
    }
    if (key.ctrl && key.name === "a") {
      this.editor.moveHome(false);
      this.scheduleRender();
      return;
    }
    if (key.ctrl && key.name === "e") {
      this.editor.moveEnd(false);
      this.scheduleRender();
      return;
    }
    if (key.ctrl && key.shift && key.name === "z") {
      if (this.editor.redo()) {
        this.pastedTexts = pruneUnusedPastes(this.editor.text, this.pastedTexts);
        this.scheduleRender();
      }
      return;
    }
    if (key.ctrl && key.name === "z") {
      if (this.editor.undo()) {
        this.pastedTexts = pruneUnusedPastes(this.editor.text, this.pastedTexts);
        this.scheduleRender();
      }
      return;
    }

    if ((key.alt && key.name === "b") || (key.name === "left" && (key.ctrl || key.alt))) {
      this.editor.moveLeft(true);
      this.scheduleRender();
      return;
    }
    if ((key.alt && key.name === "f") || (key.name === "right" && (key.ctrl || key.alt))) {
      this.editor.moveRight(true);
      this.scheduleRender();
      return;
    }
    if (key.name === "left") {
      this.editor.moveLeft(false);
      this.scheduleRender();
      return;
    }
    if (key.name === "right") {
      this.editor.moveRight(false);
      this.scheduleRender();
      return;
    }
    if (key.name === "home") {
      this.editor.moveHome(key.ctrl);
      this.scheduleRender();
      return;
    }
    if (key.name === "end") {
      this.editor.moveEnd(key.ctrl);
      this.scheduleRender();
      return;
    }
    if (key.name === "up") {
      if (this.editor.historyPrev()) this.scheduleRender();
      return;
    }
    if (key.name === "down") {
      if (this.editor.historyNext()) this.scheduleRender();
      return;
    }

    if (key.text && !key.ctrl && !key.alt && !key.meta) {
      this.editor.insert(key.text);
      this.completionDismissedAtText = null;
      this.completionSelectedId = null;
      this.scheduleRender();
    }
  }

  private handlePrefsKey(state: PrefsState, key: KeyEvent): void {
    const ctx = this.buildPrefsContext();
    const rows = getVisiblePrefsRows(state, ctx);

    if (key.name === "escape") {
      if (state.editing) {
        state.editing = undefined;
        this.scheduleRender();
      } else if (state.query.length > 0) {
        state.query = "";
        state.cursor = 0;
        state.focus = null;
        this.scheduleRender();
      } else {
        this.overlay = { type: "none" };
        this.syncFocus();
        this.scheduleRender();
      }
      return;
    }

    if (state.editing) {
      const editRow = rows.find((r) => r.id === state.editing!.row);
      if (editRow && editRow.control.k === "choice") {
        const control = editRow.control;
        const opts = control.options;
        if (
          (key.name === "up" || key.name === "down" || (key.ctrl && (key.name === "n" || key.name === "p"))) &&
          opts.length > 0
        ) {
          const curIdx = Math.max(
            0,
            opts.findIndex((o) => o.value === (state.editing!.option ?? control.value)),
          );
          const delta = key.name === "down" || (key.ctrl && key.name === "n") ? 1 : -1;
          state.editing.option = opts[(curIdx + delta + opts.length) % opts.length]!.value;
          this.scheduleRender();
          return;
        }
        if (key.name === "enter") {
          const chosen = state.editing.option ?? control.value;
          state.editing = undefined;
          void this.applyPrefsChange(editRow.id, chosen);
          return;
        }
      }
      return;
    }

    if (key.name === "tab") {
      const curIdx = Math.max(0, PREFS_PAGE_ORDER.indexOf(state.page));
      const delta = key.shift ? -1 : 1;
      state.page = PREFS_PAGE_ORDER[(curIdx + delta + PREFS_PAGE_ORDER.length) % PREFS_PAGE_ORDER.length]!;
      state.focus = null;
      this.scheduleRender();
      return;
    }

    if (
      key.name === "up" ||
      key.name === "down" ||
      key.name === "pageup" ||
      key.name === "pagedown" ||
      (key.ctrl && (key.name === "n" || key.name === "p"))
    ) {
      if (rows.length === 0) return;
      const curIdx = state.focus ? rows.findIndex((r) => r.id === state.focus) : -1;
      let nextIdx: number;
      if (key.name === "pageup" || key.name === "pagedown") {
        const step = key.name === "pagedown" ? 6 : -6;
        nextIdx = Math.max(0, Math.min(rows.length - 1, (curIdx === -1 ? 0 : curIdx) + step));
      } else {
        const delta = key.name === "down" || (key.ctrl && key.name === "n") ? 1 : -1;
        nextIdx =
          curIdx === -1
            ? delta > 0
              ? 0
              : rows.length - 1
            : (curIdx + delta + rows.length) % rows.length;
      }
      state.focus = rows[nextIdx]!.id;
      this.scheduleRender();
      return;
    }

    const focusedRow = rows.find((r) => r.id === state.focus) ?? rows[0];

    if (key.name === "left" || key.name === "right") {
      const delta = key.name === "right" ? 1 : -1;
      if (focusedRow && !focusedRow.disabled && state.focus) {
        if (focusedRow.control.k === "number") {
          const step = focusedRow.control.step ?? 1;
          const min = focusedRow.control.min ?? 1;
          const max = focusedRow.control.max ?? 100;
          const next = Math.max(min, Math.min(max, focusedRow.control.value + delta * step));
          void this.applyPrefsChange(focusedRow.id, next);
          return;
        }
        if (focusedRow.control.k === "choice" && focusedRow.control.style !== "menu") {
          const control = focusedRow.control;
          const opts = control.options;
          if (opts.length > 1) {
            const idx = Math.max(0, opts.findIndex((o) => o.value === control.value));
            const next = opts[(idx + delta + opts.length) % opts.length]!.value;
            void this.applyPrefsChange(focusedRow.id, next);
            return;
          }
        }
      }
      state.cursor = Math.max(0, Math.min(state.query.length, state.cursor + delta));
      this.scheduleRender();
      return;
    }

    if (key.name === "enter" || (key.name === "space" && state.query.length === 0)) {
      if (!focusedRow || focusedRow.disabled) return;
      state.focus = focusedRow.id;
      if (focusedRow.control.k === "switch") {
        void this.applyPrefsChange(focusedRow.id, !focusedRow.control.on);
      } else if (focusedRow.control.k === "choice") {
        const control = focusedRow.control;
        const opts = control.options;
        const totalChars = opts.reduce((s, o) => s + (o.label ?? o.value).length, 0);
        const isMenu =
          control.style === "menu" ||
          (control.style !== "segmented" && (opts.length > 4 || totalChars > 28));
        if (isMenu) {
          state.editing = { row: focusedRow.id, option: control.value };
          this.scheduleRender();
        } else if (opts.length > 1) {
          const idx = Math.max(0, opts.findIndex((o) => o.value === control.value));
          const next = opts[(idx + 1) % opts.length]!.value;
          void this.applyPrefsChange(focusedRow.id, next);
        }
      } else if (focusedRow.control.k === "action") {
        if (focusedRow.control.act === "orch-reload") {
          this.overlay = { type: "none" };
          this.syncFocus();
          void this.reloadOrchestratorSession();
        }
      } else if (focusedRow.control.k === "multi") {
        const firstOpt = focusedRow.control.options[0];
        if (firstOpt) {
          const cur = focusedRow.control.values;
          const next = cur.includes(firstOpt.value)
            ? cur.filter((v) => v !== firstOpt.value)
            : [...cur, firstOpt.value];
          void this.applyPrefsChange(focusedRow.id, next);
        }
      }
      return;
    }

    if (key.name === "backspace") {
      if (state.cursor > 0 && state.query.length > 0) {
        state.query = state.query.slice(0, state.cursor - 1) + state.query.slice(state.cursor);
        state.cursor -= 1;
        state.focus = null;
        this.scheduleRender();
      }
      return;
    }

    if (key.text && !key.ctrl && !key.alt && !key.meta) {
      state.query =
        state.query.slice(0, state.cursor) + key.text + state.query.slice(state.cursor);
      state.cursor += key.text.length;
      state.focus = null;
      this.scheduleRender();
    }
  }

  private handleModalPickerKey(state: ModalPickerState, key: KeyEvent): void {
    const scopedItems = filterPickerItems(state);
    const matched = fuzzyMatch(
      scopedItems,
      state.query,
      (it) => `${it.label} ${it.detail ?? ""}`,
      120,
    );

    if (key.name === "escape") {
      if (state.confirm) {
        state.confirm = undefined;
        this.scheduleRender();
        return;
      }
      this.overlay = { type: "none" };
      this.syncFocus();
      this.scheduleRender();
      return;
    }

    if (state.kind === "model" && state.level && (key.name === "left" || key.name === "right")) {
      const steps = state.level.steps;
      if (steps.length > 0) {
        const curIdx = Math.max(0, steps.findIndex((s) => s.id === state.level!.value));
        const delta = key.name === "right" ? 1 : -1;
        const nextStep = steps[(curIdx + delta + steps.length) % steps.length]!;
        state.level.value = nextStep.id;
        void this.selectEffort(nextStep.id).catch((e) =>
          this.addNotice("error", "Effort switch failed", String(e)),
        );
        this.scheduleRender();
      }
      return;
    }

    if (key.name === "tab") {
      if (state.kind === "sessions") {
        void this.openResumePicker(!state.allFolders);
        return;
      }
      if (state.tabs && state.tabs.length > 1) {
        const curIdx = Math.max(0, state.tabs.findIndex((t) => t.id === state.tab));
        const delta = key.shift ? -1 : 1;
        state.tab = state.tabs[(curIdx + delta + state.tabs.length) % state.tabs.length]!.id;
        this.scheduleRender();
        return;
      }
      if (state.scopes && state.scopes.length > 1) {
        const curIdx = Math.max(0, state.scopes.findIndex((s) => s.id === (state.scope ?? "all")));
        const delta = key.shift ? -1 : 1;
        state.scope = state.scopes[(curIdx + delta + state.scopes.length) % state.scopes.length]!.id;
        const nextFiltered = filterPickerItems(state);
        if (!nextFiltered.some((it) => it.id === state.selectedId)) {
          state.selectedId = nextFiltered[0]?.id ?? null;
        }
        if (state.kind === "skills" && state.selectedId) {
          this.ensureSkillPreviewLoaded(state.selectedId);
        }
        this.scheduleRender();
        return;
      }
    }

    if (
      key.name === "up" ||
      key.name === "down" ||
      key.name === "pageup" ||
      key.name === "pagedown" ||
      (key.ctrl && (key.name === "n" || key.name === "p"))
    ) {
      if (matched.length === 0) return;
      const curIdx = Math.max(
        0,
        matched.findIndex((m) => m.item.id === state.selectedId),
      );
      if (key.name === "pageup" || key.name === "pagedown") {
        const step = key.name === "pagedown" ? 8 : -8;
        const nextIdx = Math.max(0, Math.min(matched.length - 1, curIdx + step));
        state.selectedId = matched[nextIdx]!.item.id;
      } else {
        const delta = key.name === "down" || (key.ctrl && key.name === "n") ? 1 : -1;
        state.selectedId = matched[(curIdx + delta + matched.length) % matched.length]!.item.id;
      }
      if (state.kind === "skills" && state.selectedId) {
        this.ensureSkillPreviewLoaded(state.selectedId);
      }
      this.scheduleRender();
      return;
    }

    if (key.name === "enter") {
      if (state.confirm && state.kind === "sessions" && state.selectedId) {
        const delId = state.selectedId;
        state.confirm = undefined;
        void this.acp
          .deleteSession(delId)
          .then(() => {
            this.showToast("info", "Session deleted");
            return this.openResumePicker(Boolean(state.allFolders));
          })
          .catch((err) => {
            this.addNotice("error", "Failed to delete session", String(err));
            this.scheduleRender();
          });
        return;
      }
      const targetId = state.selectedId ?? matched[0]?.item.id;
      if (targetId) this.activateModalPickerItem(state, targetId);
      return;
    }

    if (key.name === "backspace") {
      if (state.query.length > 0) {
        state.query = state.query.slice(0, -1);
        this.scheduleRender();
      }
      return;
    }

    if (key.text && !key.ctrl && !key.alt && !key.meta) {
      state.query += key.text;
      this.scheduleRender();
    }
  }

  private activateModalPickerItem(state: ModalPickerState, itemId: string): void {
    const kind = state.kind;

    this.overlay = { type: "none" };
    this.syncFocus();
    this.scheduleRender();

    if (kind === "model") {
      void this.selectModel(itemId).catch((e) =>
        this.addNotice("error", "Failed to switch model", String(e)),
      );
    } else if (kind === "mode") {
      void this.selectMode(itemId).catch((e) =>
        this.addNotice("error", "Failed to switch mode", String(e)),
      );
    } else if (kind === "effort") {
      void this.selectEffort(itemId).catch((e) =>
        this.addNotice("error", "Failed to switch effort", String(e)),
      );
    } else if (kind === "config-option" && state.configId && this.sessionId) {
      const modeOpt = this.getModeConfigOption();
      const isModeOpt = modeOpt ? state.configId === modeOpt.id : /^mode$/i.test(state.configId);
      if (isModeOpt) {
        void this.selectMode(itemId).catch((e) =>
          this.addNotice("error", "Failed to switch mode", String(e)),
        );
        return;
      }
      void this.acp
        .setConfigOption(this.sessionId, state.configId, itemId)
        .then((res) => {
          if (res.configOptions) this.configOptions = res.configOptions;
          if (state.configId === "model" || state.configId === "thought_level") {
            this.persistDefaultModelToAgySettings();
          }
          this.scheduleRender();
        })
        .catch((err) => {
          this.addNotice("error", "Failed to update option", String(err));
          this.scheduleRender();
        });
    } else if (kind === "sessions") {
      void this.resumeSession(itemId);
    } else if (kind === "skills") {
      const prefix = `/${itemId} `;
      this.recordCommandUsage(itemId);
      if (this.editor.text.trim().length === 0) {
        this.editor.setText(prefix, prefix.length);
      } else {
        const needsSpace =
          this.editor.cursor > 0 && !/\s/.test(this.editor.text[this.editor.cursor - 1]!);
        this.editor.insert(needsSpace ? ` ${prefix}` : prefix);
      }
      this.completionDismissedAtText = null;
      this.syncFocus();
      this.scheduleRender();
    } else if (kind === "orchestrator-menu") {
      if (itemId === "orch:planner") {
        this.openOrchestratorRolePicker("planner");
      } else if (itemId === "orch:executor") {
        this.openOrchestratorRolePicker("executor");
      } else if (itemId === "orch:preset") {
        this.openOrchestratorPresetPicker();
      } else if (itemId.startsWith("orch:switch:")) {
        const modelId = itemId.slice("orch:switch:".length);
        void this.selectModel(modelId, true).catch((e) =>
          this.addNotice("error", "Failed to switch Orchestrator model", String(e)),
        );
      } else if (itemId === "orch:reload") {
        void this.reloadOrchestratorSession();
      } else if (itemId === "orch:settings") {
        this.openConfigPicker();
      }
    } else if (kind === "orchestrator-planner") {
      void this.updateOrchestratorPair({ planner: itemId });
    } else if (kind === "orchestrator-executor") {
      void this.updateOrchestratorPair({ executor: itemId });
    } else if (kind === "orchestrator-preset") {
      const preset = ORCHESTRATOR_PRESETS.find((p) => p.id === itemId);
      if (preset) {
        void this.updateOrchestratorPair(
          { planner: preset.planner, executor: preset.executor },
          preset.orchestratorModelId,
        );
      }
    }
  }

  private handleTspEvent(ev: TspEvent): void {
    // 1. Native editing events on the composer draft
    if (ev.ev === "focus" && ev.id === DRAFT_EDITOR_ID && this.overlay.type === "none" && !this.pendingPermission) {
      this.tsp.focus(DRAFT_EDITOR_ID);
      return;
    }

    if (
      ev.ev === "edit" &&
      ev.id === DRAFT_EDITOR_ID &&
      typeof ev.from === "number" &&
      typeof ev.to === "number" &&
      typeof ev.text === "string" &&
      typeof ev.cursor === "number" &&
      typeof ev.len === "number"
    ) {
      if (this.editor.applyNativeEdit(ev.from, ev.to, ev.text, ev.cursor, ev.len)) {
        this.pastedTexts = pruneUnusedPastes(this.editor.text, this.pastedTexts);
        this.completionDismissedAtText = null;
        this.scheduleRender();
      }
      return;
    }

    if (ev.ev === "undo" && ev.id === DRAFT_EDITOR_ID) {
      if (this.editor.undo()) {
        this.pastedTexts = pruneUnusedPastes(this.editor.text, this.pastedTexts);
        this.scheduleRender();
      }
      return;
    }

    // 2. Native `send` event (from Agents widget, Carly, or Send selection to agent)
    if (ev.ev === "send" && typeof ev.text === "string") {
      const trimmed = ev.text.trim();
      if (trimmed) {
        this.editor.recordHistory(trimmed);
        void this.submitPromptText(trimmed);
      }
      return;
    }

    // 3. Caret completion list / OMP scope-bar pointer events
    if (ev.id === COMPLETE_LIST_ID || ev.id === "layer.complete") {
      const comp = this.getActiveCompletion();
      if (!comp) return;
      const rawItem = typeof ev.item === "string" ? ev.item : "";
      const itemId = rawItem.startsWith(COMPLETE_ITEM_PREFIX)
        ? rawItem.slice(COMPLETE_ITEM_PREFIX.length)
        : rawItem;
      if (ev.ev === "select" && itemId) {
        this.completionSelectedId = itemId;
        this.scheduleRender();
      } else if (ev.ev === "activate" && itemId) {
        this.acceptCompletion(comp, itemId, true);
      } else if (ev.ev === "action") {
        if (ev.act === "scope" && typeof ev.value === "string") {
          this.completionScope = ev.value === this.completionScope ? "all" : ev.value;
          this.completionSelectedId = null;
          this.scheduleRender();
        } else if (ev.act === "close" || ev.act === "escape") {
          this.completionDismissedAtText = this.editor.text;
          this.completionSelectedId = null;
          this.scheduleRender();
        }
      }
      return;
    }

    // 3a. Toast dismiss (must run before generic overlay dismiss)
    if (ev.ev === "dismiss" && typeof ev.id === "string" && ev.id.startsWith("main.toast.")) {
      if (this.toastTimer) {
        clearTimeout(this.toastTimer);
        this.toastTimer = null;
      }
      this.toast = null;
      this.scheduleRender();
      return;
    }

    // 3b. Light-dismiss overlays (e.g. Help / Context / Composer-anchored sheets)
    if (ev.ev === "dismiss" && this.overlay.type !== "none") {
      this.overlay = { type: "none" };
      this.syncFocus();
      this.scheduleRender();
      return;
    }

    // 3c. Native Prefs Settings pointer events
    if (this.overlay.type === "prefs" && ev.id === PREFS_NODE_ID) {
      this.handlePrefsEvent(this.overlay.state, ev);
      return;
    }

    // 4. Modal picker pointer events
    if (this.overlay.type === "picker" && ev.id === pickerNodeId(this.overlay.state.kind)) {
      const state = this.overlay.state;
      if (ev.ev === "select" && typeof ev.item === "string") {
        state.selectedId = ev.item;
        if (state.kind === "skills") {
          this.ensureSkillPreviewLoaded(ev.item);
        }
        this.scheduleRender();
      } else if (ev.ev === "activate" && typeof ev.item === "string") {
        this.activateModalPickerItem(state, ev.item);
      } else if (ev.ev === "action") {
        if (ev.act === "close" || ev.act === "escape") {
          this.overlay = { type: "none" };
          this.syncFocus();
          this.scheduleRender();
        } else if (ev.act === "clear") {
          state.query = "";
          this.scheduleRender();
        } else if (ev.act === "use" && state.selectedId) {
          this.activateModalPickerItem(state, state.selectedId);
        } else if (ev.act === "tab" && state.kind === "sessions" && typeof ev.value === "string") {
          void this.openResumePicker(ev.value === "all");
        } else if (ev.act === "scope") {
          if (state.kind === "sessions") {
            void this.openResumePicker(!state.allFolders);
          } else if (typeof ev.value === "string") {
            state.scope = ev.value === state.scope ? "all" : ev.value;
            const filtered = filterPickerItems(state);
            if (!filtered.some((it) => it.id === state.selectedId)) {
              state.selectedId = filtered[0]?.id ?? null;
            }
            if (state.kind === "skills" && state.selectedId) {
              this.ensureSkillPreviewLoaded(state.selectedId);
            }
            this.scheduleRender();
          }
        } else if (ev.act === "delete" && state.kind === "sessions" && state.selectedId) {
          const target = state.items.find((it) => it.id === state.selectedId);
          state.confirm = {
            text: `Delete "${target?.label ?? state.selectedId}"?`,
            act: "confirm-delete",
            label: "Delete",
          };
          this.scheduleRender();
        } else if (ev.act === "confirm-delete" && state.kind === "sessions" && state.selectedId) {
          const delId = state.selectedId;
          state.confirm = undefined;
          void this.acp
            .deleteSession(delId)
            .then(() => {
              this.showToast("info", "Session deleted");
              return this.openResumePicker(Boolean(state.allFolders));
            })
            .catch((err) => {
              this.addNotice("error", "Failed to delete session", String(err));
              this.scheduleRender();
            });
        } else if (ev.act === "cancel" && state.confirm) {
          state.confirm = undefined;
          this.scheduleRender();
        } else if (ev.act === "level" && state.kind === "model" && typeof ev.value === "string") {
          if (state.level) state.level.value = ev.value;
          void this.selectEffort(ev.value).catch((e) =>
            this.addNotice("error", "Effort switch failed", String(e)),
          );
          this.scheduleRender();
        }
      }
      return;
    }

    // 5. Inline tool approval actions (`status: "ask"`, `confirm: "card" | "scopes"`)
    if (
      this.pendingPermission &&
      ev.ev === "action" &&
      ev.id === `main.tool:${this.pendingPermission.toolCallId}`
    ) {
      if (ev.act === "deny") {
        this.resolvePermission("deny");
        return;
      }
      if (ev.act === "allow") {
        const optId = typeof ev.value === "string" && ev.value ? ev.value : undefined;
        this.resolvePermission("option", optId);
        return;
      }
      if (ev.act === "always") {
        const alwaysOpt = this.pendingPermission.options.find((o) => o.kind === "allow_always");
        this.resolvePermission("option", alwaysOpt?.optionId);
        return;
      }
    }

    // 5b. Modal permission overlay actions (`perm-deny`, `perm-opt:<optionId>`)
    if (ev.ev === "action" && this.pendingPermission) {
      if (
        ev.act === "perm-deny" ||
        ev.act === "close" ||
        ev.id === "layer.permission.foot.deny"
      ) {
        this.resolvePermission("deny");
        return;
      }
      if (
        typeof ev.act === "string" &&
        (ev.act.startsWith("perm-opt:") || ev.act.startsWith("perm-opt="))
      ) {
        this.resolvePermission("option", ev.act.slice(9));
        return;
      }
      if (ev.act === "perm-opt" && typeof ev.value === "string") {
        this.resolvePermission("option", ev.value);
        return;
      }
    }

    // 6. Generic button / chip / message actions
    if (ev.ev === "action") {
      if (
        ev.act === "remove" &&
        typeof ev.id === "string" &&
        ev.id.startsWith("dock.composer.chips.img:")
      ) {
        const imgId = ev.id.slice("dock.composer.chips.img:".length);
        this.attachedImages = this.attachedImages.filter((im) => im.id !== imgId);
        this.scheduleRender();
        return;
      }
      if (
        ev.act === "remove-paste" ||
        (typeof ev.act === "string" && ev.act.startsWith("remove-paste="))
      ) {
        const rawN =
          typeof ev.value === "string" || typeof ev.value === "number"
            ? String(ev.value)
            : typeof ev.act === "string" && ev.act.includes("=")
              ? ev.act.slice(ev.act.indexOf("=") + 1)
              : "";
        const pasteNum = Number.parseInt(rawN, 10);
        if (Number.isFinite(pasteNum)) {
          const target = this.pastedTexts.find((p) => p.n === pasteNum);
          this.pastedTexts = this.pastedTexts.filter((p) => p.n !== pasteNum);
          if (target && this.editor.text.includes(target.token)) {
            const nextText = this.editor.text.split(target.token).join("");
            this.editor.setText(nextText, Math.min(this.editor.cursor, nextText.length));
          }
          this.scheduleRender();
        }
        return;
      }

      const resolvePromptActionMsgId = (): string | undefined => {
        if (typeof ev.id === "string") {
          const m = /^main\.([^.]+)\.tools\.(?:copy|edit)$/.exec(ev.id);
          if (m?.[1]) return m[1];
        }
        if (typeof ev.value === "string") return ev.value;
        if (typeof ev.act === "string") {
          const eq = ev.act.indexOf("=");
          if (eq !== -1) return ev.act.slice(eq + 1);
        }
        return undefined;
      };

      if (
        ev.act === "copy" &&
        typeof ev.id === "string" &&
        ev.id.startsWith("main.tool:")
      ) {
        const callId = ev.id.slice("main.tool:".length);
        const tool = this.toolsByCallId.get(callId);
        if (tool) {
          const copied = extractToolCopyText(tool);
          if (copied) {
            this.tsp.copyToClipboard(copied);
            this.showToast("success", "Copied tool output");
          }
        }
        return;
      }

      if (
        ev.act === "copy-message" ||
        (typeof ev.act === "string" && ev.act.startsWith("copy-message="))
      ) {
        const msgId = resolvePromptActionMsgId();
        const found = msgId
          ? this.items.find((it) => it.id === msgId && it.kind === "prompt")
          : undefined;
        if (found && found.kind === "prompt") {
          this.tsp.copyToClipboard(found.text);
          this.showToast("success", "Copied message");
        }
        return;
      }
      if (
        ev.act === "edit-message" ||
        (typeof ev.act === "string" && ev.act.startsWith("edit-message="))
      ) {
        const msgId = resolvePromptActionMsgId();
        const found = msgId
          ? this.items.find((it) => it.id === msgId && it.kind === "prompt")
          : undefined;
        if (found && found.kind === "prompt") {
          this.editor.setText(found.text, found.text.length);
          if (found.images && found.images.length > 0) {
            this.attachedImages.push(...found.images);
          }
          this.syncFocus();
          this.scheduleRender();
        }
        return;
      }

      switch (ev.act) {
        case "open-model":
          this.openModelPicker();
          break;
        case "open-orchestrator":
          this.openOrchestratorMenu();
          break;
        case "open-skills":
          this.openSkillsPicker();
          break;
        case "open-mode":
          this.openModePicker();
          break;
        case "open-effort":
          this.openEffortPicker();
          break;
        case "cycle-effort":
          this.cycleEffort();
          break;
        case "open-resume":
          void this.openResumePicker(false);
          break;
        case "open-settings":
          this.openConfigPicker();
          break;
        case "open-usage":
          this.openUsagePanel(true);
          break;
        case "refresh-usage":
          void this.refreshQuota(true);
          break;
        case "open-help":
          this.overlay = { type: "help" };
          this.syncFocus();
          this.scheduleRender();
          break;
        case "close-overlay":
        case "close":
          this.overlay = { type: "none" };
          this.syncFocus();
          this.scheduleRender();
          break;
        case "submit-draft":
          void this.submitDraft();
          break;
        case "cancel-turn":
          this.cancelTurn();
          break;
        case "edit-last-queued": {
          const lastQueued = this.queuedPrompts.pop();
          if (lastQueued !== undefined) {
            const txt = lastQueued.displayText ?? lastQueued.text;
            this.editor.setText(txt, txt.length);
            if (lastQueued.images && lastQueued.images.length > 0) {
              this.attachedImages.push(...lastQueued.images);
            }
            this.completionDismissedAtText = null;
            this.syncFocus();
            this.scheduleRender();
          }
          break;
        }
      }
    }
  }

  private handlePrefsEvent(state: PrefsState, ev: TspEvent): void {
    if (ev.ev === "action") {
      if (ev.act === "page" && typeof ev.value === "string") {
        state.page = ev.value as PrefsPageId;
        state.focus = null;
        state.editing = undefined;
        this.scheduleRender();
      } else if (ev.act === "close") {
        if (typeof ev.value === "string" && ev.value.length > 0) {
          state.editing = undefined;
          this.scheduleRender();
        } else {
          this.overlay = { type: "none" };
          this.syncFocus();
          this.scheduleRender();
        }
      } else if (ev.act === "orch-reload") {
        this.overlay = { type: "none" };
        this.syncFocus();
        void this.reloadOrchestratorSession();
      }
      return;
    }

    if (ev.ev === "activate" && typeof ev.item === "string") {
      const rows = getVisiblePrefsRows(state, this.buildPrefsContext());
      const row = rows.find((r) => r.id === ev.item);
      if (row && !row.disabled && row.control.k === "choice") {
        state.focus = row.id;
        state.editing =
          state.editing?.row === row.id
            ? undefined
            : { row: row.id, option: row.control.value };
        this.scheduleRender();
      }
      return;
    }

    if (ev.ev === "select" && typeof ev.item === "string") {
      const eq = ev.item.indexOf("=");
      if (eq !== -1 && state.editing) {
        const rowId = ev.item.slice(0, eq);
        const optVal = ev.item.slice(eq + 1);
        if (state.editing.row === rowId) {
          state.editing.option = optVal;
          this.scheduleRender();
        }
      } else {
        state.focus = ev.item;
        this.scheduleRender();
      }
      return;
    }

    if (ev.ev === "change" && typeof ev.item === "string") {
      state.focus = ev.item;
      if (state.editing?.row === ev.item) {
        state.editing = undefined;
      }
      void this.applyPrefsChange(ev.item, ev.value);
    }
  }

  // ---- Rendering ----

  private scheduleRender(): void {
    if (this.renderScheduled || this.disposed) return;
    this.renderScheduled = true;
    queueMicrotask(() => {
      this.renderScheduled = false;
      if (this.disposed) return;
      this.tsp.render(this.buildRegions());
    });
  }

  private buildRegions() {
    const now = Date.now();
    const modelLabel = this.getModelLabel();
    const modeLabel = this.getModeLabel();
    const effortLabel = this.getEffortLabel();
    const isOrch = this.isOrchestratorActive();
    const orchSummary = formatOrchestratorSummary(this.orchestratorConfig);
    const comp = this.getActiveCompletion();
    let ghost: string | undefined;
    if (this.overlay.type === "none" && !this.pendingPermission) {
      ghost = comp
        ? computeGhostText(comp)
        : computeInlineArgHint(this.editor.text, this.editor.cursor, (c) =>
            this.commands.getInputHint(c),
          );
    }

    if (
      this.overlay.type === "picker" &&
      this.overlay.state.previewMode &&
      this.overlay.state.previewMode !== "none"
    ) {
      this.overlay.state.previewChildren = this.buildPickerPreview(this.overlay.state);
    }

    const main = buildMainRegion({
      agentName: this.agentName,
      agentVersion: this.agentVersion,
      cwd: this.opts.cwd,
      modelLabel,
      modeLabel,
      effortLabel,
      isOrchestrator: isOrch,
      orchestratorSummary: `${this.orchestratorConfig.planner} → ${this.orchestratorConfig.executor}`,
      skillCount: this.commands.getSkills().length,
      logoBlobId: this.logoBlobId,
      hour12: this.tsp.isHour12(),
      toolsExpandedAll: this.toolsExpandedAll,
      planCollapsed: this.planCollapsed,
      connecting: this.connecting,
      connectionError: this.connectionError,
      items: this.items,
      settings: this.settings,
      toast: this.toast,
      supportsJsonKind: this.tsp.hasKind("json"),
      now,
    });

    const dock = buildDockRegion({
      draftText: this.editor.text,
      cursor: this.editor.cursor,
      decor: this.editor.getDecorations(),
      ghost,
      attachedImages: this.attachedImages,
      pastedTexts: this.pastedTexts,
      busy: this.busy,
      connecting: this.connecting,
      workingLabel: this.workingLabel,
      turnStartedAt: this.turnStartedAt,
      queuedPrompts: this.queuedPrompts.map((q) => {
        const imgNote = q.images?.length
          ? `[${q.images.length} image${q.images.length > 1 ? "s" : ""}] `
          : "";
        return `${imgNote}${q.displayText ?? q.text}`.trim();
      }),
      hasPendingPermission: this.pendingPermission !== null,
      hasModalOverlay: this.overlay.type !== "none",
      modelLabel,
      modeLabel,
      isYoloMode: this.yoloMode,
      effortLevel: effortLabel,
      hasModeOption: Boolean(
        this.getModeConfigOption() || (this.modes && this.modes.availableModes.length > 0) || this.yoloMode,
      ),
      hasEffortOption: Boolean(this.getEffortBarData()),
      isOrchestrator: isOrch,
      orchestratorSummary: orchSummary,
      usage: this.usage,
      quota: this.quota,
      tokensPerSec: this.tokensPerSec,
      planEntries: this.latestPlanEntries,
      settings: this.settings,
      now,
    });

    const modalPermission =
      this.pendingPermission && this.settings.permissionStyle === "modal"
        ? this.pendingPermission.overlay
        : null;

    const layer = buildLayerRegion({
      overlay: this.overlay,
      completion: comp,
      permission: modalPermission,
      acpCommands: this.availableCommands,
      prefsContext: this.overlay.type === "prefs" ? this.buildPrefsContext() : undefined,
      autocompleteStyle: this.settings.autocompleteStyle ?? "bar",
    });

    return { main, dock, layer };
  }
}

function buildPermissionDataFromToolCall(
  tc: AcpToolCallData,
  tool: ToolBlock,
  options: AcpPermissionOption[],
): PermissionOverlayData {
  const input =
    (tc.rawInput ?? tool.rawInput) && typeof (tc.rawInput ?? tool.rawInput) === "object"
      ? ((tc.rawInput ?? tool.rawInput) as Record<string, unknown>)
      : {};

  const diffPart =
    tc.content?.find((c) => c.type === "diff") ??
    tool.content.find((c) => c.type === "diff");
  if (diffPart && diffPart.type === "diff") {
    const res = buildDiffHunks(diffPart.oldText, diffPart.newText);
    if (res.hunks.length > 0) {
      return {
        toolCallId: tc.toolCallId,
        title: tc.title || tool.title || `Edit ${diffPart.path}`,
        detailDiff: { hunks: res.hunks, lang: guessLangFromPath(diffPart.path) },
        options,
      };
    }
  }

  const cmd =
    typeof input.CommandLine === "string"
      ? input.CommandLine
      : typeof input.command === "string"
        ? input.command
        : typeof input.cmd === "string"
          ? input.cmd
          : undefined;
  if (cmd) {
    return {
      toolCallId: tc.toolCallId,
      title: tc.title || tool.title || "Run command",
      detailCode: { text: cmd, lang: "bash" },
      options,
    };
  }

  if (Object.keys(input).length > 0) {
    return {
      toolCallId: tc.toolCallId,
      title: tc.title || tool.title || `Allow ${tc.name || "tool"}?`,
      detailCode: { text: JSON.stringify(input, null, 2), lang: "json" },
      options,
    };
  }

  return {
    toolCallId: tc.toolCallId,
    title: tc.title || tool.title || `Allow ${tc.name || "tool"}?`,
    options,
  };
}

function loadAntigravityLogo(): string {
  const iconPath = join(
    homedir(),
    "AppData",
    "Local",
    "Tern",
    "acp",
    "icons",
    "antigravity-acp.svg",
  );
  try {
    if (existsSync(iconPath)) {
      const content = readFileSync(iconPath, "utf8");
      if (content.includes("<svg")) return content;
    }
  } catch {
    // use embedded SVG
  }
  return ANTIGRAVITY_LOGO_SVG;
}

function extractBlockText(block: AcpContentBlock): string {
  if (block.type === "text" && typeof block.text === "string") return block.text;
  if (block.type === "resource" && block.resource?.text) return block.resource.text;
  return "";
}

function formatCompactAge(iso?: string | null): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "now";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h`;
  return `${Math.floor(diffSec / 86400)}d`;
}

function formatSessionTooltip(iso?: string | null): string | undefined {
  if (!iso) return undefined;
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function classifySessionDateGroup(iso?: string | null): string {
  if (!iso) return "Earlier";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "Earlier";
  const now = new Date();
  const d = new Date(ts);
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startYesterday = startToday - 86_400_000;
  const startWeek = startToday - 6 * 86_400_000;
  if (ts >= startToday) return "Today";
  if (ts >= startYesterday) return "Yesterday";
  if (ts >= startWeek) return "This week";
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function capitalize(s: string): string {
  if (!s) return s;
  return s[0]!.toUpperCase() + s.slice(1);
}

function loadSettings(): UiSettings {
  const parsed = readOmpSettings() as Partial<UiSettings>;
  return { ...DEFAULT_SETTINGS, ...parsed };
}

function saveSettings(settings: UiSettings): void {
  updateOmpSettings(settings as unknown as Record<string, unknown>);
}

function buildModelMark(nameOrId: string): { text: string; icon?: string } | undefined {
  const low = nameOrId.toLowerCase();
  if (
    low.includes("gemini") ||
    low.includes("google") ||
    low.includes("neon") ||
    low.includes("carbon") ||
    low.includes("hydrogen") ||
    low.includes("argon")
  ) {
    return { text: "Google", icon: "provider:google" };
  }
  if (low.includes("claude") || low.includes("opus") || low.includes("sonnet") || low.includes("haiku")) {
    return { text: "Anthropic", icon: "provider:anthropic" };
  }
  return undefined;
}

function classifyFileScope(fileName: string): "code" | "docs" | "images" {
  if (/\.(png|jpe?g|gif|webp|svg|bmp|ico)$/i.test(fileName)) return "images";
  if (/\.(md|mdx|txt|json|jsonc|yml|yaml|toml|csv|xml|ini|conf)$/i.test(fileName)) return "docs";
  return "code";
}

function extractToolCopyText(tool: ToolBlock): string {
  const chunks: string[] = [];
  for (const part of tool.content) {
    if (part.type === "diff") {
      const hunks = buildDiffHunks(part.oldText, part.newText).hunks;
      if (hunks.length > 0) {
        chunks.push(
          hunks
            .map((h) => `@@ -${h.oldStart} +${h.newStart} @@\n${h.lines.join("\n")}`)
            .join("\n"),
        );
      } else {
        chunks.push(part.newText);
      }
    } else if (part.type === "content" && part.content.type === "text" && part.content.text) {
      chunks.push(part.content.text);
    }
  }
  if (chunks.length === 0 && tool.rawOutput !== undefined && tool.rawOutput !== null) {
    chunks.push(
      typeof tool.rawOutput === "string"
        ? tool.rawOutput
        : JSON.stringify(tool.rawOutput, null, 2),
    );
  }
  if (
    chunks.length === 0 &&
    tool.rawInput &&
    typeof tool.rawInput === "object" &&
    !Array.isArray(tool.rawInput)
  ) {
    const inp = tool.rawInput as Record<string, unknown>;
    for (const k of ["CommandLine", "command", "cmd"]) {
      const v = inp[k];
      if (typeof v === "string" && v.trim()) {
        chunks.push(v);
        break;
      }
    }
  }
  return chunks.join("\n").trim();
}
