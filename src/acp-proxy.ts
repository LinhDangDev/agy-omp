#!/usr/bin/env bun
/**
 * Transparent ACP (Agent Client Protocol) stdio proxy for Tern's built-in native ACP UI (`tern-acp`).
 *
 * Bridges Tern's native Rust/GPU ACP client <-> `agy acp --process-per-session`, adding:
 * 1. Native Tern configOptions dropdowns for Orchestrator Planner, Worker (Executor), and Presets
 *    (synced atomically with `~/.gemini/antigravity-cli/settings.json` + transparent worker reload).
 * 2. Auto-sync of the user's saved default model (e.g. `Orchestrator (Neon)`) on `session/new`.
 * 3. OMP-style Skills & Slash Commands natively inside Tern's built-in `/` autocomplete:
 *    - Deduplicates `ck:*` vs `ck-*` duplicates and trims multi-line descriptions to clean 1-line hints
 *    - Adds `input.hint` showing ClaudeKit/OMP flags (`--interactive | --fast | --tdd | --hard ...`)
 *    - Injects local Project & OMP skills (`~/.omp/agent/skills`, `.claude/skills`, `.agents/skills`)
 *    - Adds instant local `/orch` and `/skills` commands (zero LLM tokens)
 *    - Normalizes `/skill:<name>` (leading or inline) & expands local-only `SKILL.md` skills on prompt
 */

import type {
  AgyOrchestratorConfig,
} from "./acp/agy-settings.ts";
import {
  computeModelRestorePlan,
  formatAgySettingsModelName,
  formatOrchestratorSummary,
  getOrchestratorWorkerCandidates,
  isOrchestratorModelId,
  matchOrchestratorPreset,
  ORCHESTRATOR_PRESETS,
  readAgyCliSettings,
  readOrchestratorConfig,
  updateAgyCliSettings,
} from "./acp/agy-settings.ts";
import { fetchAgyUsage, formatUsageMarkdown } from "./acp/agy-usage.ts";
import type {
  AcpAvailableCommand,
  AcpConfigOption,
  AcpContentBlock,
  AcpLegacyModel,
  JsonRpcId,
} from "./acp/types.ts";
import { flattenConfigOptions } from "./acp/types.ts";
import { CommandRegistry, scanLocalSkills } from "./commands/registry.ts";

export const ORCH_PRESET_CONFIG_ID = "orchestrator_preset";
export const ORCH_PLANNER_CONFIG_ID = "orchestrator_planner";
export const ORCH_EXECUTOR_CONFIG_ID = "orchestrator_executor";

export interface SessionTrack {
  clientSessionId: string;
  upstreamSessionId: string;
  cwd: string;
  hasTurns: boolean;
  busy: boolean;
  rawConfigOptions: AcpConfigOption[];
  legacyModels: AcpLegacyModel[];
  currentModelValue: string;
  currentModeValue: string;
  registry: CommandRegistry;
  rawAcpCommands: AcpAvailableCommand[];
}

export function buildEnrichedConfigOptions(
  rawConfigOptions: AcpConfigOption[],
  legacyModels: AcpLegacyModel[],
  orch: AgyOrchestratorConfig,
): AcpConfigOption[] {
  const base = rawConfigOptions.filter(
    (o) =>
      o.id !== ORCH_PRESET_CONFIG_ID &&
      o.id !== ORCH_PLANNER_CONFIG_ID &&
      o.id !== ORCH_EXECUTOR_CONFIG_ID,
  );

  const modelOpt =
    base.find((o) => o.category === "model") ??
    base.find((o) => /model/i.test(o.id) && o.type === "select");
  const currentModelVal = modelOpt ? String(modelOpt.currentValue) : "";
  const flatModels = modelOpt ? flattenConfigOptions(modelOpt.options) : [];
  const currentModelName = flatModels.find((m) => m.value === currentModelVal)?.name ?? currentModelVal;

  const orchActive =
    isOrchestratorModelId(currentModelVal) || isOrchestratorModelId(currentModelName);
  if (!orchActive) {
    return base;
  }

  const candidates = getOrchestratorWorkerCandidates(legacyModels);
  const candidateOptions = candidates.map((c) => ({ value: c.name, name: c.name }));
  if (!candidateOptions.some((o) => o.value === orch.planner)) {
    candidateOptions.unshift({ value: orch.planner, name: orch.planner });
  }
  if (!candidateOptions.some((o) => o.value === orch.executor)) {
    candidateOptions.unshift({ value: orch.executor, name: orch.executor });
  }

  const matchedPreset = matchOrchestratorPreset(currentModelVal, orch);
  const presetOptions = [
    ...ORCHESTRATOR_PRESETS.map((p) => ({
      value: p.id,
      name: p.label,
      description: p.detail,
    })),
    { value: "custom", name: `Custom (${formatOrchestratorSummary(orch)})` },
  ];

  const orchOptions: AcpConfigOption[] = [
    {
      id: ORCH_PLANNER_CONFIG_ID,
      name: "Orchestrator Planner",
      description: "Planner model saved to ~/.gemini/antigravity-cli/settings.json (orchestrator.planner)",
      type: "select",
      currentValue: orch.planner,
      options: candidateOptions,
    },
    {
      id: ORCH_EXECUTOR_CONFIG_ID,
      name: "Orchestrator Worker",
      description: "Worker (Executor) model saved to ~/.gemini/antigravity-cli/settings.json (orchestrator.executor)",
      type: "select",
      currentValue: orch.executor,
      options: candidateOptions,
    },
    {
      id: ORCH_PRESET_CONFIG_ID,
      name: "Orchestrator Preset",
      description: "Quick Neon / Carbon Planner → Worker pairing",
      type: "select",
      currentValue: matchedPreset?.id ?? "custom",
      options: presetOptions,
    },
  ];

  // Insert Orchestrator controls right after `model` option so they appear next to Model in Tern's bar
  const modelIdx = modelOpt ? base.indexOf(modelOpt) : -1;
  if (modelIdx >= 0) {
    return [...base.slice(0, modelIdx + 1), ...orchOptions, ...base.slice(modelIdx + 1)];
  }
  return [...orchOptions, ...base];
}

export function buildTernAvailableCommands(registry: CommandRegistry): AcpAvailableCommand[] {
  const out: AcpAvailableCommand[] = [
    {
      name: "orch",
      description: "[AGY] Show or set Orchestrator Planner & Worker models (Neon / Carbon)",
      input: { hint: "[status | planner <model> | worker <model> | preset <id> | neon | carbon | reload]" },
    },
    {
      name: "skills",
      description: "[OMP] Search & list installed skills with ClaudeKit flags and descriptions",
      input: { hint: "[filter]" },
    },
    {
      name: "usage",
      description: "[AGY] Show Google Antigravity 5h & weekly quota usage (live, zero tokens)",
    },
  ];

  const seen = new Set<string>(["orch", "skills", "usage"]);
  const catTag: Record<string, string> = {
    antigravity: "[AGY]",
    project: "[Project]",
    ck: "[CK]",
    omp: "[OMP]",
    skill: "[Skill]",
  };
  const catOrder: Record<string, number> = {
    antigravity: 1,
    project: 2,
    ck: 3,
    omp: 4,
    skill: 5,
  };

  const entries = registry
    .getAll()
    .filter((e) => !e.isBuiltin)
    .sort((a, b) => {
      const diff = (catOrder[a.category] ?? 9) - (catOrder[b.category] ?? 9);
      if (diff !== 0) return diff;
      return a.name.localeCompare(b.name);
    });

  for (const e of entries) {
    const key = e.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const tag = catTag[e.category] ?? "";
    const desc = tag ? `${tag} ${e.description}` : e.description;
    const hint = registry.getInputHint(e.name);

    out.push({
      name: e.name,
      description: desc,
      ...(hint ? { input: { hint } } : {}),
    });
  }

  return out;
}

export function rewritePromptBlocks(
  blocks: AcpContentBlock[],
  registry: CommandRegistry,
): { blocks: AcpContentBlock[]; localCommand?: { cmd: string; arg: string } } {
  const firstTextIdx = blocks.findIndex((b) => b.type === "text" && typeof b.text === "string");
  if (firstTextIdx === -1) return { blocks };

  const rawText = (blocks[firstTextIdx]!.text ?? "").trim();

  // Check proxy-local instant commands (`/orch`, `/orchestrator`, `/skills`)
  if (rawText.startsWith("/")) {
    const spaceIdx = rawText.search(/\s/);
    const token = (spaceIdx === -1 ? rawText.slice(1) : rawText.slice(1, spaceIdx)).toLowerCase();
    const arg = spaceIdx === -1 ? "" : rawText.slice(spaceIdx + 1).trim();

    if (token === "orch" || token === "orchestrator" || token === "worker") {
      return { blocks, localCommand: { cmd: "orch", arg } };
    }
    if (token === "skills") {
      return { blocks, localCommand: { cmd: "skills", arg } };
    }
    if (token === "usage" || token === "quota") {
      return { blocks, localCommand: { cmd: "usage", arg } };
    }
    if (token === "skill" && !arg) {
      return { blocks, localCommand: { cmd: "skills", arg: "" } };
    }
    if (token === "skill" && arg) {
      // `/skill cook --tdd fix` -> resolve as `/skill:cook --tdd fix`
      const sp = arg.search(/\s/);
      const skName = sp === -1 ? arg : arg.slice(0, sp);
      const skRest = sp === -1 ? "" : arg.slice(sp + 1).trim();
      const resolved = registry.resolveSubmission(skRest ? `/skill:${skName} ${skRest}` : `/skill:${skName}`);
      const next = [...blocks];
      next[firstTextIdx] = { ...blocks[firstTextIdx]!, text: resolved.text };
      return { blocks: next };
    }
  }

  // Normalize `/skill:<name>`, `ck-*`, short aliases, or local/OMP-only skills
  const resolved = registry.resolveSubmission(blocks[firstTextIdx]!.text ?? "");
  if (resolved.text !== blocks[firstTextIdx]!.text) {
    const next = [...blocks];
    next[firstTextIdx] = { ...blocks[firstTextIdx]!, text: resolved.text };
    return { blocks: next };
  }

  return { blocks };
}

export function resolveCandidateModelName(
  query: string,
  legacyModels: AcpLegacyModel[],
): string | null {
  const q = query.trim().toLowerCase();
  if (!q) return null;
  const candidates = getOrchestratorWorkerCandidates(legacyModels);

  const exact = candidates.find((c) => c.name.toLowerCase() === q || c.id.toLowerCase() === q);
  if (exact) return exact.name;

  // Allow shorthand like "neon high", "hydrogen high", "carbon medium", "opus high"
  const tokens = q.split(/[\s()-]+/).filter(Boolean);
  const matched = candidates.find((c) => {
    const low = c.name.toLowerCase();
    return tokens.every((t) => low.includes(t));
  });
  return matched?.name ?? null;
}

export function formatSkillsMarkdown(registry: CommandRegistry, filter: string): string {
  const matches = registry.search(filter, { limit: 35, skillsOnly: true });
  if (matches.length === 0) {
    return `No skills matched \`${filter}\`.`;
  }

  const lines: string[] = [
    filter
      ? `### Skills matching \`${filter}\` (${matches.length})`
      : `### Installed Skills (showing ${matches.length} of ${registry.getSkills().length})`,
    "",
  ];

  let lastGroup = "";
  for (const m of matches) {
    if (m.entry.group !== lastGroup) {
      lastGroup = m.entry.group;
      lines.push(`#### ${lastGroup}`);
    }
    const hint = registry.getInputHint(m.entry.name);
    const hintStr = hint ? ` \`${hint}\`` : "";
    lines.push(`- **\`${m.entry.label}\`**${hintStr} — ${m.entry.description}`);
  }
  lines.push("", "_Tip: Invoke any skill via `/<name>` or `/skill:<name>` (works at start or inline)._");
  return lines.join("\n");
}

interface PendingUpstreamRpc {
  resolve: (result: unknown) => void;
  reject: (err: { code: number; message: string; data?: unknown }) => void;
}

export class AgyAcpProxy {
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private upstreamNextId = 1_000_000;
  private pendingUpstream = new Map<JsonRpcId, PendingUpstreamRpc>();
  private sessionsByClient = new Map<string, SessionTrack>();
  private clientIdByUpstream = new Map<string, string>();
  private agyBinary: string;
  private agyArgs: string[];

  constructor(opts: { agyBinary?: string; agyArgs?: string[] } = {}) {
    this.agyBinary = opts.agyBinary ?? process.env.AGY_BIN ?? "agy";
    this.agyArgs = opts.agyArgs ?? ["acp", "--process-per-session", ...process.argv.slice(2)];
  }

  async start(): Promise<void> {
    const proc = Bun.spawn([this.agyBinary, ...this.agyArgs], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env },
    });
    this.proc = proc;

    const cleanup = () => {
      try {
        (this.proc?.stdin as { end?: () => void } | null)?.end?.();
      } catch {
        // ignore
      }
      try {
        this.proc?.kill();
      } catch {
        // ignore
      }
    };
    process.on("SIGINT", () => {
      cleanup();
      process.exit(0);
    });
    process.on("SIGTERM", () => {
      cleanup();
      process.exit(0);
    });

    // Forward upstream stderr straight to our stderr
    void this.pipeLines(proc.stderr as ReadableStream<Uint8Array>, (line) => {
      process.stderr.write(`${line}\n`);
    });

    // Read upstream JSON-RPC messages (agy acp -> proxy -> Tern)
    void this.pipeLines(proc.stdout as ReadableStream<Uint8Array>, (line) => {
      void this.handleUpstreamLine(line);
    });

    // Read client JSON-RPC messages (Tern -> proxy -> agy acp); shut down upstream cleanly on EOF
    void this.pipeLines(Bun.stdin.stream() as ReadableStream<Uint8Array>, (line) => {
      void this.handleClientLine(line);
    }).then(() => {
      cleanup();
    });

    proc.exited.then((code) => {
      for (const [, p] of this.pendingUpstream) {
        p.reject({ code: -32603, message: `agy acp exited with code ${code}` });
      }
      this.pendingUpstream.clear();
      process.exit(code ?? 0);
    });
  }

  private sendToClient(msg: Record<string, unknown>): void {
    process.stdout.write(`${JSON.stringify(msg)}\n`);
  }

  private sendToUpstream(msg: Record<string, unknown>): void {
    if (!this.proc?.stdin || typeof this.proc.stdin === "number") return;
    try {
      this.proc.stdin.write(`${JSON.stringify(msg)}\n`);
      this.proc.stdin.flush?.();
    } catch {
      // ignore on shutdown
    }
  }

  private requestUpstream<T = any>(method: string, params?: unknown): Promise<T> {
    const id = ++this.upstreamNextId;
    return new Promise<T>((resolve, reject) => {
      this.pendingUpstream.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
      });
      this.sendToUpstream({
        jsonrpc: "2.0",
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      });
    });
  }

  private async pipeLines(
    stream: ReadableStream<Uint8Array>,
    onLine: (line: string) => void,
  ): Promise<void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl = buf.indexOf("\n");
        while (nl !== -1) {
          const line = buf.slice(0, nl).replace(/\r$/, "");
          buf = buf.slice(nl + 1);
          if (line.length > 0) onLine(line);
          nl = buf.indexOf("\n");
        }
      }
      if (buf.trim().length > 0) onLine(buf.trim());
    } catch {
      // closed
    } finally {
      reader.releaseLock();
    }
  }

  private mapClientToUpstreamSessionId(clientSid: string): string {
    return this.sessionsByClient.get(clientSid)?.upstreamSessionId ?? clientSid;
  }

  private mapUpstreamToClientSessionId(upstreamSid: string): string {
    return this.clientIdByUpstream.get(upstreamSid) ?? upstreamSid;
  }

  private emitSessionUpdate(clientSessionId: string, update: Record<string, unknown>): void {
    this.sendToClient({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: clientSessionId,
        update,
      },
    });
  }

  // ---- Client (Tern) -> Proxy -> Upstream (agy acp) ----

  private async handleClientLine(line: string): Promise<void> {
    let msg: Record<string, any>;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }

    // Response from Tern to an upstream agent request (e.g. session/request_permission, fs/*)
    if ("id" in msg && !("method" in msg)) {
      this.sendToUpstream(msg);
      return;
    }

    // Notification from Tern (e.g. session/cancel)
    if ("method" in msg && !("id" in msg)) {
      if (msg.params?.sessionId) {
        msg = {
          ...msg,
          params: {
            ...msg.params,
            sessionId: this.mapClientToUpstreamSessionId(String(msg.params.sessionId)),
          },
        };
      }
      this.sendToUpstream(msg);
      return;
    }

    // Request from Tern
    const clientId = msg.id as JsonRpcId;
    const method = String(msg.method ?? "");
    const params = (msg.params ?? {}) as Record<string, any>;

    try {
      if (method === "session/new") {
        await this.handleSessionNew(clientId, params);
        return;
      }
      if (method === "session/load" || method === "session/resume") {
        await this.handleSessionLoadOrResume(clientId, method, params);
        return;
      }
      if (method === "session/set_config_option") {
        await this.handleSetConfigOption(clientId, params);
        return;
      }
      if (method === "session/prompt") {
        await this.handleSessionPrompt(clientId, params);
        return;
      }

      // Default transparent passthrough with sessionId translation
      const fwdParams =
        params && typeof params.sessionId === "string"
          ? { ...params, sessionId: this.mapClientToUpstreamSessionId(params.sessionId) }
          : params;

      const result = await this.requestUpstream(method, fwdParams);
      this.sendToClient({ jsonrpc: "2.0", id: clientId, result });
    } catch (err: any) {
      this.sendToClient({
        jsonrpc: "2.0",
        id: clientId,
        error: {
          code: typeof err?.code === "number" ? err.code : -32603,
          message: typeof err?.message === "string" ? err.message : String(err),
          ...(err?.data !== undefined ? { data: err.data } : {}),
        },
      });
    }
  }

  private async applySavedModelToTrack(track: SessionTrack): Promise<void> {
    const savedModel = readAgyCliSettings().model;
    const plan = computeModelRestorePlan(
      typeof savedModel === "string" ? savedModel : undefined,
      track.rawConfigOptions,
      track.legacyModels,
    );
    if (!plan) return;

    try {
      if (plan.modelValue) {
        const sw = await this.requestUpstream<{ configOptions?: AcpConfigOption[] }>(
          "session/set_config_option",
          {
            sessionId: track.upstreamSessionId,
            configId: plan.modelConfigId,
            value: plan.modelValue,
          },
        );
        if (sw?.configOptions) {
          this.updateTrackConfig(track, sw.configOptions);
        }
      }
      if (plan.thoughtLevel) {
        const effOpt =
          track.rawConfigOptions.find((o) => o.category === "thought_level") ??
          track.rawConfigOptions.find((o) => o.id === plan.effortConfigId);
        if (effOpt && String(effOpt.currentValue) !== plan.thoughtLevel) {
          const effSw = await this.requestUpstream<{ configOptions?: AcpConfigOption[] }>(
            "session/set_config_option",
            {
              sessionId: track.upstreamSessionId,
              configId: effOpt.id,
              value: plan.thoughtLevel,
            },
          ).catch(() => null);
          if (effSw?.configOptions) {
            this.updateTrackConfig(track, effSw.configOptions);
          }
        }
      }
    } catch {
      // keep server default if saved model is unavailable
    }
  }

  private async handleSessionNew(clientId: JsonRpcId, params: Record<string, any>): Promise<void> {
    const cwd = typeof params.cwd === "string" ? params.cwd : process.cwd();
    const res = await this.requestUpstream<Record<string, any>>("session/new", params);
    const sid = String(res.sessionId);

    const track = this.registerSession(sid, cwd, res);

    // Auto-apply saved default model from `~/.gemini/antigravity-cli/settings.json` (e.g. "Orchestrator (Neon)")
    await this.applySavedModelToTrack(track);

    const orch = readOrchestratorConfig();
    const enriched = buildEnrichedConfigOptions(track.rawConfigOptions, track.legacyModels, orch);

    this.sendToClient({
      jsonrpc: "2.0",
      id: clientId,
      result: {
        ...res,
        configOptions: enriched,
      },
    });

    // Scan local Project & OMP skills asynchronously and refresh available_commands_update
    void scanLocalSkills(cwd).then((skills) => {
      track.registry.setLocalSkills(skills);
      if (track.rawAcpCommands.length > 0) {
        this.emitSessionUpdate(track.clientSessionId, {
          sessionUpdate: "available_commands_update",
          availableCommands: buildTernAvailableCommands(track.registry),
        });
      }
    });
  }

  private async handleSessionLoadOrResume(
    clientId: JsonRpcId,
    method: string,
    params: Record<string, any>,
  ): Promise<void> {
    const cwd = typeof params.cwd === "string" ? params.cwd : process.cwd();
    const res = await this.requestUpstream<Record<string, any>>(method, params);
    const sid = String(params.sessionId ?? res.sessionId);
    const track = this.registerSession(sid, cwd, res);
    track.hasTurns = true;

    await this.applySavedModelToTrack(track);

    const orch = readOrchestratorConfig();
    const enriched = buildEnrichedConfigOptions(track.rawConfigOptions, track.legacyModels, orch);

    this.sendToClient({
      jsonrpc: "2.0",
      id: clientId,
      result: {
        ...res,
        configOptions: enriched,
      },
    });

    void scanLocalSkills(cwd).then((skills) => {
      track.registry.setLocalSkills(skills);
      if (track.rawAcpCommands.length > 0) {
        this.emitSessionUpdate(track.clientSessionId, {
          sessionUpdate: "available_commands_update",
          availableCommands: buildTernAvailableCommands(track.registry),
        });
      }
    });
  }

  private registerSession(
    sid: string,
    cwd: string,
    res: Record<string, any>,
  ): SessionTrack {
    const rawConfigOptions = Array.isArray(res.configOptions)
      ? (res.configOptions as AcpConfigOption[])
      : [];
    const legacyModels = Array.isArray(res.models?.availableModels)
      ? (res.models.availableModels as AcpLegacyModel[])
      : [];

    const existing = this.sessionsByClient.get(sid);
    const track: SessionTrack = existing ?? {
      clientSessionId: sid,
      upstreamSessionId: sid,
      cwd,
      hasTurns: false,
      busy: false,
      rawConfigOptions: [],
      legacyModels: [],
      currentModelValue: "",
      currentModeValue: "default",
      registry: new CommandRegistry(),
      rawAcpCommands: [],
    };
    track.cwd = cwd;
    if (legacyModels.length > 0) track.legacyModels = legacyModels;
    this.updateTrackConfig(track, rawConfigOptions);

    this.sessionsByClient.set(sid, track);
    this.clientIdByUpstream.set(track.upstreamSessionId, sid);
    return track;
  }

  private updateTrackConfig(track: SessionTrack, rawConfigOptions: AcpConfigOption[]): void {
    track.rawConfigOptions = rawConfigOptions;
    const mOpt =
      rawConfigOptions.find((o) => o.category === "model") ??
      rawConfigOptions.find((o) => /model/i.test(o.id) && o.type === "select");
    if (mOpt) track.currentModelValue = String(mOpt.currentValue);
    const modeOpt =
      rawConfigOptions.find((o) => o.category === "mode") ??
      rawConfigOptions.find((o) => /^mode$/i.test(o.id) && o.type === "select");
    if (modeOpt) track.currentModeValue = String(modeOpt.currentValue);
  }

  private async handleSetConfigOption(
    clientId: JsonRpcId,
    params: Record<string, any>,
  ): Promise<void> {
    const clientSid = String(params.sessionId ?? "");
    const configId = String(params.configId ?? "");
    const value = params.value;
    const track = this.sessionsByClient.get(clientSid);

    // 1. Proxy-managed Orchestrator Planner / Worker / Preset options
    if (
      track &&
      (configId === ORCH_PLANNER_CONFIG_ID ||
        configId === ORCH_EXECUTOR_CONFIG_ID ||
        configId === ORCH_PRESET_CONFIG_ID)
    ) {
      const orch = readOrchestratorConfig();
      let switchModelId: string | undefined;

      if (configId === ORCH_PLANNER_CONFIG_ID && typeof value === "string") {
        orch.planner = value;
      } else if (configId === ORCH_EXECUTOR_CONFIG_ID && typeof value === "string") {
        orch.executor = value;
      } else if (configId === ORCH_PRESET_CONFIG_ID && typeof value === "string") {
        const preset = ORCHESTRATOR_PRESETS.find((p) => p.id === value);
        if (preset) {
          orch.planner = preset.planner;
          orch.executor = preset.executor;
          switchModelId = preset.orchestratorModelId;
        }
      }

      const writeRes = updateAgyCliSettings({ orchestrator: orch });
      if (!writeRes.ok) {
        this.sendToClient({
          jsonrpc: "2.0",
          id: clientId,
          error: { code: -32603, message: `Failed to save settings.json: ${writeRes.error}` },
        });
        return;
      }

      if (switchModelId && switchModelId !== track.currentModelValue) {
        const sw = await this.requestUpstream<{ configOptions?: AcpConfigOption[] }>(
          "session/set_config_option",
          { sessionId: track.upstreamSessionId, configId: "model", value: switchModelId },
        );
        if (sw?.configOptions) this.updateTrackConfig(track, sw.configOptions);
        this.persistActiveModelName(track);
      }

      await this.reloadWorkerTransparently(track);

      const enriched = buildEnrichedConfigOptions(track.rawConfigOptions, track.legacyModels, orch);
      this.sendToClient({
        jsonrpc: "2.0",
        id: clientId,
        result: { configOptions: enriched },
      });
      this.emitSessionUpdate(track.clientSessionId, {
        sessionUpdate: "config_option_update",
        configOptions: enriched,
      });
      this.emitSessionUpdate(track.clientSessionId, {
        sessionUpdate: "notice",
        severity: "info",
        title: "Orchestrator updated",
        description: `Planner: ${orch.planner} → Worker: ${orch.executor}`,
      });
      return;
    }

    // 2. Upstream ACP config option (`model`, `thought_level`, `mode`, etc.)
    const upstreamSid = track?.upstreamSessionId ?? clientSid;
    const res = await this.requestUpstream<Record<string, any>>("session/set_config_option", {
      ...params,
      sessionId: upstreamSid,
    });

    if (track && Array.isArray(res?.configOptions)) {
      this.updateTrackConfig(track, res.configOptions as AcpConfigOption[]);
      if (configId === "model" || configId === "thought_level") {
        this.persistActiveModelName(track);
      }
      const orch = readOrchestratorConfig();
      const enriched = buildEnrichedConfigOptions(track.rawConfigOptions, track.legacyModels, orch);
      this.sendToClient({
        jsonrpc: "2.0",
        id: clientId,
        result: { ...res, configOptions: enriched },
      });
      return;
    }

    this.sendToClient({ jsonrpc: "2.0", id: clientId, result: res });
  }

  private persistActiveModelName(track: SessionTrack): void {
    const mOpt = track.rawConfigOptions.find((o) => o.category === "model");
    const eOpt = track.rawConfigOptions.find((o) => o.category === "thought_level");
    if (!mOpt) return;
    const mName =
      flattenConfigOptions(mOpt.options).find((o) => o.value === mOpt.currentValue)?.name ??
      String(mOpt.currentValue);
    const eName = eOpt
      ? (flattenConfigOptions(eOpt.options).find((o) => o.value === eOpt.currentValue)?.name ??
        String(eOpt.currentValue))
      : null;
    const formatted = formatAgySettingsModelName(mName, eName);
    if (formatted) updateAgyCliSettings({ model: formatted });
  }

  /**
   * Transparently retires the old `agy acp` worker and boots a fresh worker that reads
   * the updated `~/.gemini/antigravity-cli/settings.json` (`orchestrator.planner`/`executor`)
   * without breaking Tern's open session tab.
   */
  private async reloadWorkerTransparently(track: SessionTrack): Promise<boolean> {
    if (track.busy) return false;
    const oldUpstream = track.upstreamSessionId;
    const targetModel = track.currentModelValue;
    const targetMode = track.currentModeValue;

    try {
      await this.requestUpstream("session/close", { sessionId: oldUpstream }).catch(() => {});

      let newUpstream = oldUpstream;
      let res: Record<string, any> | null = null;

      if (track.hasTurns) {
        res = await this.requestUpstream<Record<string, any>>("session/load", {
          sessionId: oldUpstream,
          cwd: track.cwd,
          mcpServers: [],
        }).catch(() => null);
      }

      if (!res) {
        res = await this.requestUpstream<Record<string, any>>("session/new", {
          cwd: track.cwd,
          mcpServers: [],
        });
        newUpstream = String(res.sessionId);
      }

      this.clientIdByUpstream.delete(oldUpstream);
      track.upstreamSessionId = newUpstream;
      this.clientIdByUpstream.set(newUpstream, track.clientSessionId);

      if (Array.isArray(res.configOptions)) {
        this.updateTrackConfig(track, res.configOptions);
      }
      if (Array.isArray(res.models?.availableModels)) {
        track.legacyModels = res.models.availableModels;
      }

      if (targetModel && targetModel !== track.currentModelValue) {
        const sw = await this.requestUpstream<{ configOptions?: AcpConfigOption[] }>(
          "session/set_config_option",
          { sessionId: newUpstream, configId: "model", value: targetModel },
        ).catch(() => null);
        if (sw?.configOptions) this.updateTrackConfig(track, sw.configOptions);
      }
      if (targetMode && targetMode !== "default" && targetMode !== track.currentModeValue) {
        const sw = await this.requestUpstream<{ configOptions?: AcpConfigOption[] }>(
          "session/set_config_option",
          { sessionId: newUpstream, configId: "mode", value: targetMode },
        ).catch(() => null);
        if (sw?.configOptions) this.updateTrackConfig(track, sw.configOptions);
      }
      return true;
    } catch {
      return false;
    }
  }

  private async handleSessionPrompt(
    clientId: JsonRpcId,
    params: Record<string, any>,
  ): Promise<void> {
    const clientSid = String(params.sessionId ?? "");
    const track = this.sessionsByClient.get(clientSid);
    const blocks = Array.isArray(params.prompt) ? (params.prompt as AcpContentBlock[]) : [];

    if (!track) {
      const result = await this.requestUpstream("session/prompt", params);
      this.sendToClient({ jsonrpc: "2.0", id: clientId, result });
      return;
    }

    const rewritten = rewritePromptBlocks(blocks, track.registry);

    // Handle proxy-local `/orch` and `/skills` commands instantly (0 tokens, native Markdown reply)
    if (rewritten.localCommand) {
      const replyMd = await this.runLocalProxyCommand(
        track,
        rewritten.localCommand.cmd,
        rewritten.localCommand.arg,
      );
      this.emitSessionUpdate(track.clientSessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: replyMd },
      });
      this.sendToClient({
        jsonrpc: "2.0",
        id: clientId,
        result: { stopReason: "end_turn" },
      });
      return;
    }

    track.busy = true;
    track.hasTurns = true;
    try {
      const result = await this.requestUpstream("session/prompt", {
        ...params,
        sessionId: track.upstreamSessionId,
        prompt: rewritten.blocks,
      });
      this.sendToClient({ jsonrpc: "2.0", id: clientId, result });
    } finally {
      track.busy = false;
    }
  }

  private async runLocalProxyCommand(
    track: SessionTrack,
    cmd: string,
    arg: string,
  ): Promise<string> {
    if (cmd === "skills") {
      return formatSkillsMarkdown(track.registry, arg);
    }
    if (cmd === "usage") {
      const snapshot = await fetchAgyUsage({ binary: this.agyBinary });
      return formatUsageMarkdown(snapshot, track.currentModelValue);
    }

    // `/orch` command
    const orch = readOrchestratorConfig();
    const parts = arg.trim().split(/\s+/).filter(Boolean);
    const sub = (parts[0] ?? "status").toLowerCase();
    const rest = parts.slice(1).join(" ").trim();

    if (sub === "status" || !arg.trim()) {
      const presetLines = ORCHESTRATOR_PRESETS.map(
        (p) => `- \`/orch preset ${p.id}\` — **${p.label}** (${p.detail})`,
      ).join("\n");
      return [
        "### Orchestrator Configuration",
        `- **Active Model**: \`${track.currentModelValue}\``,
        `- **Planner**: **${orch.planner}**`,
        `- **Worker (Executor)**: **${orch.executor}**`,
        "",
        "### Quick Commands",
        "- `/orch planner <model>` — e.g. `/orch planner neon high` or `/orch planner carbon high`",
        "- `/orch worker <model>` — e.g. `/orch worker hydrogen high` or `/orch worker neon high`",
        "- `/orch neon` / `/orch carbon` — Switch active model to Orchestrator (Neon) or Orchestrator (Carbon)",
        "- `/orch reload` — Reload ACP worker immediately to apply settings",
        "",
        "### Presets",
        presetLines,
      ].join("\n");
    }

    if (sub === "neon" || sub === "carbon" || sub === "argon") {
      const targetId =
        sub === "neon"
          ? "gemini-pro-orchestrator-neon"
          : sub === "carbon"
            ? "gemini-pro-orchestrator"
            : "gemini-pro-orchestrator-argon";
      const sw = await this.requestUpstream<{ configOptions?: AcpConfigOption[] }>(
        "session/set_config_option",
        { sessionId: track.upstreamSessionId, configId: "model", value: targetId },
      );
      if (sw?.configOptions) this.updateTrackConfig(track, sw.configOptions);
      this.persistActiveModelName(track);
      const enriched = buildEnrichedConfigOptions(track.rawConfigOptions, track.legacyModels, orch);
      this.emitSessionUpdate(track.clientSessionId, {
        sessionUpdate: "config_option_update",
        configOptions: enriched,
      });
      return `Switched to **Orchestrator (${sub[0]!.toUpperCase() + sub.slice(1)})**.\n- Planner: **${orch.planner}**\n- Worker: **${orch.executor}**`;
    }

    if (sub === "planner" || sub === "plan" || sub === "worker" || sub === "executor" || sub === "exec") {
      const isPlanner = sub === "planner" || sub === "plan";
      const resolved = resolveCandidateModelName(rest, track.legacyModels);
      if (!resolved) {
        const list = getOrchestratorWorkerCandidates(track.legacyModels)
          .map((c) => `- \`${c.name}\``)
          .join("\n");
        return `Could not match model \`${rest || "(empty)"}\`.\n\nAvailable models:\n${list}`;
      }
      if (isPlanner) orch.planner = resolved;
      else orch.executor = resolved;
      updateAgyCliSettings({ orchestrator: orch });
      const reloaded = await this.reloadWorkerTransparently(track);
      const enriched = buildEnrichedConfigOptions(track.rawConfigOptions, track.legacyModels, orch);
      this.emitSessionUpdate(track.clientSessionId, {
        sessionUpdate: "config_option_update",
        configOptions: enriched,
      });
      return `Updated Orchestrator **${isPlanner ? "Planner" : "Worker"}** → **${resolved}**.\n- Active pair: **${orch.planner}** → **${orch.executor}**\n- Worker reloaded: ${reloaded ? "yes (active immediately)" : "saved (will apply on next reload)"}`;
    }

    if (sub === "preset") {
      const preset = ORCHESTRATOR_PRESETS.find(
        (p) => p.id.toLowerCase() === rest.toLowerCase() || p.label.toLowerCase().includes(rest.toLowerCase()),
      );
      if (!preset) {
        return `Unknown preset \`${rest}\`. Available: ${ORCHESTRATOR_PRESETS.map((p) => `\`${p.id}\``).join(", ")}.`;
      }
      orch.planner = preset.planner;
      orch.executor = preset.executor;
      updateAgyCliSettings({ orchestrator: orch });
      const sw = await this.requestUpstream<{ configOptions?: AcpConfigOption[] }>(
        "session/set_config_option",
        { sessionId: track.upstreamSessionId, configId: "model", value: preset.orchestratorModelId },
      );
      if (sw?.configOptions) this.updateTrackConfig(track, sw.configOptions);
      this.persistActiveModelName(track);
      await this.reloadWorkerTransparently(track);
      const enriched = buildEnrichedConfigOptions(track.rawConfigOptions, track.legacyModels, orch);
      this.emitSessionUpdate(track.clientSessionId, {
        sessionUpdate: "config_option_update",
        configOptions: enriched,
      });
      return `Applied preset **${preset.label}**.\n- Planner: **${orch.planner}**\n- Worker: **${orch.executor}**`;
    }

    if (sub === "reload") {
      const ok = await this.reloadWorkerTransparently(track);
      return ok
        ? `Reloaded ACP worker.\n- Planner: **${orch.planner}**\n- Worker: **${orch.executor}**`
        : "Could not reload worker right now (session busy).";
    }

    return `Unknown \`/orch\` subcommand \`${sub}\`. Run \`/orch\` to see usage and presets.`;
  }

  // ---- Upstream (agy acp) -> Proxy -> Client (Tern) ----

  private async handleUpstreamLine(line: string): Promise<void> {
    let msg: Record<string, any>;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }

    // Response to a proxy-initiated upstream request
    if ("id" in msg && !("method" in msg)) {
      const pending = this.pendingUpstream.get(msg.id);
      if (pending) {
        this.pendingUpstream.delete(msg.id);
        if (msg.error) pending.reject(msg.error);
        else pending.resolve(msg.result);
        return;
      }
      // Otherwise forward response verbatim to Tern
      this.sendToClient(msg);
      return;
    }

    // Incoming notification from agy acp (e.g. session/update)
    if ("method" in msg && !("id" in msg)) {
      if (msg.method === "session/update" && msg.params?.sessionId && msg.params?.update) {
        const upstreamSid = String(msg.params.sessionId);
        const clientSid = this.mapUpstreamToClientSessionId(upstreamSid);
        const track = this.sessionsByClient.get(clientSid);
        const update = msg.params.update as Record<string, any>;

        if (track && update.sessionUpdate === "available_commands_update") {
          track.rawAcpCommands = Array.isArray(update.availableCommands)
            ? (update.availableCommands as AcpAvailableCommand[])
            : [];
          track.registry.setAcpCommands(track.rawAcpCommands);
          this.emitSessionUpdate(clientSid, {
            sessionUpdate: "available_commands_update",
            availableCommands: buildTernAvailableCommands(track.registry),
          });
          return;
        }

        if (track && update.sessionUpdate === "config_option_update") {
          const rawOpts = Array.isArray(update.configOptions)
            ? (update.configOptions as AcpConfigOption[])
            : [];
          this.updateTrackConfig(track, rawOpts);
          const orch = readOrchestratorConfig();
          this.emitSessionUpdate(clientSid, {
            sessionUpdate: "config_option_update",
            configOptions: buildEnrichedConfigOptions(rawOpts, track.legacyModels, orch),
          });
          return;
        }

        // Default session/update passthrough with translated sessionId
        this.sendToClient({
          ...msg,
          params: {
            ...msg.params,
            sessionId: clientSid,
          },
        });
        return;
      }

      this.sendToClient(msg);
      return;
    }

    // Incoming request from agy acp to client (e.g. session/request_permission, fs/*)
    if ("method" in msg && "id" in msg) {
      if (msg.params?.sessionId) {
        msg = {
          ...msg,
          params: {
            ...msg.params,
            sessionId: this.mapUpstreamToClientSessionId(String(msg.params.sessionId)),
          },
        };
      }
      this.sendToClient(msg);
    }
  }
}

if (import.meta.main) {
  const proxy = new AgyAcpProxy();
  await proxy.start();
}
