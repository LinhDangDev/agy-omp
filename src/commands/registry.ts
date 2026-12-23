import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { AcpAvailableCommand } from "../acp/types.ts";

export type CommandCategory = "session" | "antigravity" | "project" | "ck" | "omp" | "skill";

export interface CommandFlagDef {
  flag: string;
  detail: string;
  recommended?: boolean;
}

export interface SlashCommandEntry {
  /** Canonical command name without leading `/` (e.g. "model", "usage", "ck:cook") */
  name: string;
  /** Display label (e.g. "/ck:cook") */
  label: string;
  /** Short, single-line sanitized description for Tern pickers */
  description: string;
  /** Full untrimmed description */
  fullDescription: string;
  category: CommandCategory;
  group: string;
  icon: string;
  /** True when pressing Enter in completion should execute immediately without waiting for args */
  instant: boolean;
  /** Whether `agy acp` natively registered this command in `available_commands_update` */
  isAcpNative: boolean;
  /** Whether this is a local agy-omp UI command */
  isBuiltin: boolean;
  /** Search aliases (e.g. ["cook", "ck-cook", "skill:cook"]) */
  aliases: string[];
  /** Optional path to SKILL.md when discovered on disk */
  skillPath?: string;
  /** Optional CLI-style flags for OMP-like `--flag` completion */
  flags?: CommandFlagDef[];
  /** Optional keyboard shortcut tokens for display in autocomplete hint column */
  shortcut?: string[];
}

export interface LocalSkillInfo {
  name: string;
  description: string;
  skillPath: string;
  source: "project" | "omp" | "global";
}

export interface CommandMatch {
  entry: SlashCommandEntry;
  score: number;
  hits: Array<[number, number]>;
  isRecent?: boolean;
}

export const BUILTIN_COMMANDS: Array<{
  name: string;
  detail: string;
  icon: string;
  instant: boolean;
  aliases?: string[];
  shortcut?: string[];
}> = [
  { name: "model", detail: "Switch Antigravity model (Neon, Carbon, Orchestrator, Claude)", icon: "sparkle", instant: true, shortcut: ["alt", "p"] },
  {
    name: "orchestrator",
    detail: "Configure Orchestrator Planner & Worker (Executor) models",
    icon: "cpu",
    instant: true,
    aliases: ["orch", "worker"],
    shortcut: ["alt", "o"],
  },
  {
    name: "skills",
    detail: "Browse & invoke skills (ClaudeKit, Project, OMP, Plugins)",
    icon: "layers",
    instant: true,
    aliases: ["skill"],
    shortcut: ["alt", "s"],
  },
  { name: "mode", detail: "Switch execution mode (Default / Accept edits / Auto / Plan / YOLO)", icon: "sliders", instant: true, shortcut: ["alt", "m"] },
  { name: "yolo", detail: "Toggle YOLO mode (auto-approve all tool permissions)", icon: "bolt", instant: true },
  { name: "effort", detail: "Switch reasoning effort level (Low / Medium / High / Extra)", icon: "brain", instant: true, shortcut: ["shift", "tab"] },
  { name: "resume", detail: "Browse and resume a previous Antigravity session", icon: "history", instant: true, aliases: ["sessions"] },
  { name: "fork", detail: "Fork current session into a new conversation branch", icon: "branch", instant: true },
  { name: "new", detail: "Start a fresh Antigravity conversation", icon: "plus", instant: true },
  { name: "copy", detail: "Copy the last answer to the clipboard", icon: "copy", instant: true },
  { name: "clear", detail: "Clear visible transcript (keeps active session)", icon: "trash", instant: true },
  { name: "context", detail: "Inspect context window, model, orchestrator & session info", icon: "chart", instant: true, aliases: ["ctx", "status"], shortcut: ["alt", "i"] },
  { name: "usage", detail: "Show 5-hour & weekly Google Antigravity account quota usage", icon: "chart", instant: true, aliases: ["quota"], shortcut: ["alt", "u"] },
  { name: "settings", detail: "Open Antigravity & Orchestrator settings", icon: "gear", instant: true, aliases: ["config"] },
  { name: "help", detail: "Show commands, skills, and keyboard shortcuts", icon: "help", instant: true, shortcut: ["?"] },
  { name: "quit", detail: "Exit agy-omp cleanly", icon: "log-out", instant: true, aliases: ["exit"] },
];

const NATIVE_AGY_COMMANDS = new Set([
  "goal",
  "compact",
  "schedule",
  "browser",
  "plan",
  "grill-me",
  "teamwork",
  "learn",
  "boost",
  "swarm",
  "usage",
]);

const INSTANT_AGY_COMMANDS = new Set(["usage", "compact", "learn", "grill-me"]);

const AGY_COMMAND_ICONS: Record<string, string> = {
  goal: "compass",
  compact: "minimize",
  schedule: "clock",
  browser: "globe",
  plan: "list-checks",
  "grill-me": "message",
  teamwork: "users",
  learn: "note",
  boost: "bolt",
  swarm: "flow",
  usage: "chart",
};

/** OMP-style flag catalog for ClaudeKit skills & common slash commands */
export const COMMAND_FLAGS: Record<string, CommandFlagDef[]> = {
  "ck:cook": [
    { flag: "--interactive", detail: "Full step-by-step workflow with user approval at milestones", recommended: true },
    { flag: "--fast", detail: "Fast execution (Scout → Plan → Code, skips deep research)" },
    { flag: "--tdd", detail: "Test-Driven Development (write failing tests first)" },
    { flag: "--parallel", detail: "Multi-agent parallel execution for independent modules" },
    { flag: "--auto", detail: "Autonomous mode for low-risk steps" },
    { flag: "--no-test", detail: "Skip test execution step" },
  ],
  "ck:plan": [
    { flag: "--hard", detail: "Deep research with researcher agents before finalizing plan", recommended: true },
    { flag: "--fast", detail: "Fast planning mode, skips research" },
    { flag: "--deep", detail: "Comprehensive architecture audit + per-phase scout" },
    { flag: "--two", detail: "Propose 2 distinct architectural approaches with pros/cons" },
    { flag: "--parallel", detail: "Parallel phase planning with multi-agents" },
    { flag: "--tdd", detail: "Structure all plan phases around TDD test gates" },
    { flag: "--html", detail: "Generate self-contained HTML editorial plan report" },
    { flag: "--wiki", detail: "Publish and sync plan to AgentWiki" },
    { flag: "--github", detail: "Sync plan phases to GitHub Issues & Milestones" },
  ],
  "ck:bootstrap": [
    { flag: "--full", detail: "Interactive end-to-end: Research → Tech Stack → Design → Plan → Code", recommended: true },
    { flag: "--auto", detail: "Autonomous bootstrap, stops only at Design approval" },
    { flag: "--fast", detail: "Quick bootstrap to runnable code ASAP" },
    { flag: "--parallel", detail: "Parallel subsystem scaffolding" },
  ],
  "ck:fix": [
    { flag: "--auto", detail: "Autonomous scout, root-cause diagnosis, and fix application", recommended: true },
    { flag: "--review", detail: "Present diagnostic report & diff for review before applying" },
    { flag: "--quick", detail: "Rapid fix for simple type, lint, or syntax errors" },
    { flag: "--parallel", detail: "Dispatch parallel agents per issue" },
  ],
  "ck:ship": [
    { flag: "official", detail: "Ship to main/production branch", recommended: true },
    { flag: "beta", detail: "Ship to dev/beta branch" },
    { flag: "--skip-tests", detail: "Skip test suite execution" },
    { flag: "--skip-review", detail: "Skip pre-landing AI code review" },
    { flag: "--skip-journal", detail: "Skip technical journal logging" },
    { flag: "--skip-docs", detail: "Skip updating docs/ directory" },
    { flag: "--dry-run", detail: "Simulate release pipeline without committing/pushing" },
  ],
  "ck:vibe": [
    { flag: "--ship", detail: "Auto-merge PR and watch CI until all checks pass" },
    { flag: "--beta", detail: "Target beta/dev branch instead of main" },
    { flag: "--advice", detail: "Enable Kongming advisory supervision" },
  ],
  "ck:review-pr": [
    { flag: "--fix", detail: "Auto-fix actionable findings, resolve conflicts, push & verify CI" },
    { flag: "--reply", detail: "Post final review feedback directly to the GitHub PR" },
    { flag: "--merge", detail: "Merge a ready PR and watch post-merge CI to green" },
  ],
  "ck:security": [
    { flag: "--red-team", detail: "4-persona attacker simulation sweep (STRIDE + OWASP)" },
    { flag: "--fix", detail: "Iteratively fix Critical & High severity vulnerabilities" },
  ],
  "ck:scenario": [
    { flag: "--saturation", detail: "Loop until 2 consecutive rounds find zero new edge cases" },
    { flag: "--iterations 3", detail: "Bounded loop with exact iteration count" },
    { flag: "--format table", detail: "Output as structured comparison table" },
  ],
  "ck:preview": [
    { flag: "--explain", detail: "Visual explanation" },
    { flag: "--diagram", detail: "System & architecture diagram" },
    { flag: "--slides", detail: "Slide presentation format" },
    { flag: "--ascii", detail: "ASCII terminal diagram" },
    { flag: "--html", detail: "Interactive self-contained HTML page" },
  ],
  "ck:team": [
    { flag: "--delegate", detail: "Lead agent coordinates only, never writes code" },
    { flag: "--worktree", detail: "Enforce isolated Git worktree per teammate" },
    { flag: "--plan-approval", detail: "Human approval gate before implementation" },
  ],
  "ck:retro": [
    { flag: "--compare", detail: "Compare metrics against preceding equal-length period" },
    { flag: "--team", detail: "Breakdown metrics per author/teammate" },
    { flag: "--format html", detail: "Output as self-contained HTML report" },
  ],
  orchestrator: [
    { flag: "planner", detail: "Pick Orchestrator Planner model" },
    { flag: "worker", detail: "Pick Orchestrator Worker (Executor) model" },
    { flag: "preset", detail: "Apply a Neon / Carbon Orchestrator preset" },
    { flag: "reload", detail: "Reload ACP session worker to apply changes immediately" },
  ],
  mode: [
    { flag: "default", detail: "Ask before running tools or editing files" },
    { flag: "accept-edits", detail: "Auto-approve file edits, confirm commands" },
    { flag: "auto", detail: "Antigravity native auto execution mode" },
    { flag: "plan", detail: "Read-only planning mode" },
    { flag: "yolo", detail: "Auto-approve all tool permission requests", recommended: true },
  ],
  yolo: [
    { flag: "on", detail: "Enable YOLO mode (auto-approve all permissions)" },
    { flag: "off", detail: "Disable YOLO mode and restore previous mode" },
    { flag: "status", detail: "Show current YOLO mode status" },
  ],
};

export function sanitizeDescription(raw: string | undefined | null, maxLen = 96): string {
  if (!raw) return "";
  const single = raw.replace(/\s+/g, " ").trim();
  if (single.length <= maxLen) return single;
  return `${single.slice(0, maxLen - 1).trimEnd()}…`;
}

function groupForCategory(cat: CommandCategory): string {
  switch (cat) {
    case "session":
      return "Session";
    case "antigravity":
      return "Antigravity";
    case "project":
      return "Project Skills";
    case "ck":
      return "ClaudeKit";
    case "omp":
      return "OMP Skills";
    case "skill":
      return "Skills";
  }
}

export class CommandRegistry {
  private entries = new Map<string, SlashCommandEntry>();
  private aliasIndex = new Map<string, string>();
  private acpCommands: AcpAvailableCommand[] = [];
  private localSkills: LocalSkillInfo[] = [];
  private recentNames: string[] = [];

  constructor(initialRecent: string[] = []) {
    this.recentNames = [...initialRecent];
    this.rebuild();
  }

  setAcpCommands(commands: AcpAvailableCommand[]): void {
    this.acpCommands = commands;
    this.rebuild();
  }

  setLocalSkills(skills: LocalSkillInfo[]): void {
    this.localSkills = skills;
    this.rebuild();
  }

  setRecent(names: string[]): void {
    this.recentNames = names.slice(0, 12);
  }

  getRecent(): string[] {
    return [...this.recentNames];
  }

  recordUsage(rawName: string): string[] {
    const clean = this.resolveCanonicalName(rawName) ?? rawName.replace(/^\//, "").trim();
    if (!clean) return this.getRecent();
    this.recentNames = [clean, ...this.recentNames.filter((n) => n !== clean)].slice(0, 12);
    return this.getRecent();
  }

  getAll(): SlashCommandEntry[] {
    return [...this.entries.values()];
  }

  getSkills(): SlashCommandEntry[] {
    return [...this.entries.values()].filter(
      (e) =>
        e.category === "project" ||
        e.category === "ck" ||
        e.category === "omp" ||
        e.category === "skill",
    );
  }

  getByName(nameOrAlias: string): SlashCommandEntry | undefined {
    const clean = nameOrAlias.replace(/^\//, "").trim().toLowerCase();
    if (!clean) return undefined;
    const direct = this.entries.get(clean);
    if (direct) return direct;
    const canonical = this.aliasIndex.get(clean);
    return canonical ? this.entries.get(canonical) : undefined;
  }

  resolveCanonicalName(nameOrAlias: string): string | undefined {
    return this.getByName(nameOrAlias)?.name;
  }

  getFlagsForCommand(cmdName: string): CommandFlagDef[] {
    const entry = this.getByName(cmdName);
    if (entry?.flags) return entry.flags;
    const key = (entry?.name ?? cmdName.replace(/^\//, "")).toLowerCase();
    return COMMAND_FLAGS[key] ?? [];
  }

  getInputHint(cmdName: string): string | undefined {
    const entry = this.getByName(cmdName);
    if (!entry) return undefined;
    if (entry.instant) return undefined;
    const flags = this.getFlagsForCommand(entry.name);
    if (flags.length > 0) {
      const preview = flags
        .slice(0, 4)
        .map((f) => f.flag)
        .join(" | ");
      return `[${preview}${flags.length > 4 ? " | …" : ""}] <task>`;
    }
    if (entry.name === "goal") return "<goal description>";
    if (entry.name === "schedule") return "<cron or delay> <task>";
    if (entry.name === "swarm" || entry.name === "teamwork") return "<task>";
    if (entry.name === "plan") return "<feature or change>";
    if (entry.name === "browser") return "<url or browser task>";
    if (entry.category === "project" || entry.category === "ck" || entry.category === "omp" || entry.category === "skill") {
      return "<args or prompt>";
    }
    return undefined;
  }

  private rebuild(): void {
    this.entries.clear();
    this.aliasIndex.clear();

    // Index local skills by lowercase name and normalized ck:* / ck-* variants
    const localByKey = new Map<string, LocalSkillInfo>();
    for (const sk of this.localSkills) {
      const k = sk.name.toLowerCase();
      if (!localByKey.has(k) || sk.source === "project") {
        localByKey.set(k, sk);
      }
    }

    // 1. Built-in agy-omp session commands
    for (const b of BUILTIN_COMMANDS) {
      const aliases = b.aliases ?? [];
      const entry: SlashCommandEntry = {
        name: b.name,
        label: `/${b.name}`,
        description: sanitizeDescription(b.detail),
        fullDescription: b.detail,
        category: "session",
        group: groupForCategory("session"),
        icon: b.icon,
        instant: b.instant,
        isAcpNative: false,
        isBuiltin: true,
        aliases,
        flags: COMMAND_FLAGS[b.name],
        ...(b.shortcut ? { shortcut: b.shortcut } : {}),
      };
      this.register(entry);
    }

    // 2. Deduplicate ACP availableCommands (`ck:*` wins over `ck-*`)
    const acpNames = new Set(this.acpCommands.map((c) => c.name.replace(/^\//, "").toLowerCase()));

    for (const cmd of this.acpCommands) {
      const rawName = cmd.name.replace(/^\//, "").trim();
      if (!rawName) continue;
      const low = rawName.toLowerCase();

      // Skip builtin collisions (keep agy-omp's native TUI handlers)
      if (this.entries.has(low)) continue;

      // Collapse duplicate `ck-<foo>` when canonical `ck:<foo>` exists
      if (low.startsWith("ck-")) {
        const colonVariant = `ck:${low.slice(3)}`;
        if (acpNames.has(colonVariant)) continue;
      }

      const isNativeAgy = NATIVE_AGY_COMMANDS.has(low);
      const isCk = low.startsWith("ck:") || low.startsWith("ck-");
      const shortCk = isCk ? low.slice(3) : null;
      const localMatch =
        localByKey.get(low) ?? (shortCk ? localByKey.get(shortCk) : undefined);

      let category: CommandCategory;
      if (isNativeAgy) {
        category = "antigravity";
      } else if (localMatch?.source === "project") {
        category = "project";
      } else if (isCk) {
        category = "ck";
      } else if (localMatch?.source === "omp") {
        category = "omp";
      } else {
        category = "skill";
      }

      const aliases: string[] = [];
      if (isCk && shortCk) {
        aliases.push(shortCk, `ck-${shortCk}`, `skill:${rawName}`, `skill:${shortCk}`);
      } else if (!isNativeAgy) {
        aliases.push(`skill:${rawName}`);
      }

      const icon = isNativeAgy
        ? (AGY_COMMAND_ICONS[low] ?? "sparkle")
        : category === "project"
          ? "folder"
          : category === "ck"
            ? "wand"
            : category === "omp"
              ? "bolt"
              : "sparkle";

      const entry: SlashCommandEntry = {
        name: rawName,
        label: `/${rawName}`,
        description: sanitizeDescription(cmd.description),
        fullDescription: cmd.description,
        category,
        group: groupForCategory(category),
        icon,
        instant: INSTANT_AGY_COMMANDS.has(low),
        isAcpNative: true,
        isBuiltin: false,
        aliases,
        skillPath: localMatch?.skillPath,
        flags: COMMAND_FLAGS[low] ?? (shortCk ? COMMAND_FLAGS[`ck:${shortCk}`] : undefined),
      };
      this.register(entry);
    }

    // 3. Local project & OMP skills not already advertised by ACP
    for (const sk of this.localSkills) {
      if (sk.source === "global") continue; // global skills are already discovered by agy acp
      const low = sk.name.toLowerCase();
      if (this.entries.has(low) || this.aliasIndex.has(low)) continue;

      const category: CommandCategory = sk.source === "project" ? "project" : "omp";
      const entry: SlashCommandEntry = {
        name: sk.name,
        label: `/${sk.name}`,
        description: sanitizeDescription(sk.description || `Local ${sk.source} skill`),
        fullDescription: sk.description || `Local ${sk.source} skill (${sk.skillPath})`,
        category,
        group: groupForCategory(category),
        icon: category === "project" ? "folder" : "bolt",
        instant: false,
        isAcpNative: false,
        isBuiltin: false,
        aliases: [`skill:${sk.name}`],
        skillPath: sk.skillPath,
      };
      this.register(entry);
    }
  }

  private register(entry: SlashCommandEntry): void {
    const key = entry.name.toLowerCase();
    this.entries.set(key, entry);
    for (const alias of entry.aliases) {
      const ak = alias.toLowerCase();
      if (!this.aliasIndex.has(ak) && !this.entries.has(ak)) {
        this.aliasIndex.set(ak, key);
      }
    }
  }

  /**
   * OMP-style multi-signal command & skill search with `/skill:` prefix filtering,
   * Recent MRU boost, alias matching, and description fallback.
   */
  search(
    rawQuery: string,
    opts: { limit?: number; skillsOnly?: boolean; inlineMode?: boolean; collapseSkills?: boolean } = {},
  ): CommandMatch[] {
    const limit = opts.limit ?? 48;
    const trimmed = rawQuery.trim().toLowerCase();

    // Detect `/skill:<subquery>` prefix (OMP native convention)
    const isSkillPrefix = trimmed.startsWith("skill:");
    const effectiveQuery = isSkillPrefix ? trimmed.slice(6).trim() : trimmed;
    const onlySkills = Boolean(opts.skillsOnly || isSkillPrefix);

    const pool = [...this.entries.values()].filter((e) => {
      if (onlySkills) {
        return (
          e.category === "project" ||
          e.category === "ck" ||
          e.category === "omp" ||
          e.category === "skill"
        );
      }
      if (opts.inlineMode) {
        // Mid-prompt `/...` excludes local UI commands like /quit, /clear, /settings
        return !e.isBuiltin;
      }
      return true;
    });

    if (!effectiveQuery) {
      const results: CommandMatch[] = [];
      const seen = new Set<string>();

      // Inject Recent MRU entries first
      const maxRecent = opts.collapseSkills ? 4 : 5;
      for (const recentName of this.recentNames) {
        const ent = this.entries.get(recentName.toLowerCase());
        if (!ent) continue;
        if (!pool.includes(ent)) continue;
        seen.add(ent.name);
        results.push({ entry: ent, score: 5000, hits: [], isRecent: true });
        if (results.length >= maxRecent) break;
      }

      // Order remaining entries cleanly by category priority
      const catRank: Record<CommandCategory, number> = {
        session: 1,
        antigravity: 2,
        project: 3,
        ck: 4,
        omp: 5,
        skill: 6,
      };
      const remaining = pool
        .filter((e) => {
          if (seen.has(e.name)) return false;
          if (opts.collapseSkills && !onlySkills && !opts.inlineMode) {
            return e.category === "session" || e.category === "antigravity";
          }
          return true;
        })
        .sort((a, b) => {
          const diff = catRank[a.category] - catRank[b.category];
          if (diff !== 0) return diff;
          return a.name.localeCompare(b.name);
        });

      for (const entry of remaining) {
        if (results.length >= limit) break;
        results.push({ entry, score: 0, hits: [] });
      }
      return results;
    }

    const scored: CommandMatch[] = [];
    const recentRank = new Map(this.recentNames.map((n, i) => [n.toLowerCase(), i]));

    for (const entry of pool) {
      const m = scoreEntry(entry, effectiveQuery);
      if (!m) continue;
      const recIdx = recentRank.get(entry.name.toLowerCase());
      const recentBonus = recIdx !== undefined ? Math.max(20, 120 - recIdx * 15) : 0;
      const catBonus =
        entry.category === "session"
          ? 45
          : entry.category === "antigravity"
            ? 35
            : entry.category === "project"
              ? 30
              : entry.category === "ck"
                ? 25
                : entry.category === "omp"
                  ? 20
                  : 0;
      scored.push({
        entry,
        score: m.score + recentBonus + catBonus,
        hits: m.hits,
      });
    }

    scored.sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name));
    return scored.slice(0, limit);
  }

  /**
   * Resolves `/skill:<name> ...` or local-only `/<skill> ...` before sending to `agy acp`.
   */
  resolveSubmission(rawPrompt: string): {
    text: string;
    invokedCommand?: string;
  } {
    const trimmed = rawPrompt.trim();
    if (!trimmed) return { text: trimmed };

    // Handle leading slash command or `/skill:<name>`
    if (trimmed.startsWith("/")) {
      const spaceIdx = trimmed.search(/\s/);
      const token = (spaceIdx === -1 ? trimmed.slice(1) : trimmed.slice(1, spaceIdx)).trim();
      const rest = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

      const lookupName = token.toLowerCase().startsWith("skill:") ? token.slice(6) : token;
      const entry = this.getByName(lookupName) ?? this.getByName(token);

      if (entry && !entry.isBuiltin) {
        if (entry.isAcpNative) {
          return {
            text: rest ? `/${entry.name} ${rest}` : `/${entry.name}`,
            invokedCommand: entry.name,
          };
        }
        if (entry.skillPath) {
          const instruction = `Use the "${entry.name}" skill by reading and following \`${entry.skillPath}\`.`;
          return {
            text: rest ? `${instruction}\n\nUser request:\n${rest}` : instruction,
            invokedCommand: entry.name,
          };
        }
      }
    }

    // Also normalize inline `/skill:<name>` mentions to `/<canonical>` when ACP-native
    const normalized = trimmed.replace(/(^|\s)\/skill:([A-Za-z0-9_:-]+)/g, (full, ws, rawName) => {
      const entry = this.getByName(rawName);
      if (!entry || entry.isBuiltin) return full;
      if (entry.isAcpNative) return `${ws}/${entry.name}`;
      if (entry.skillPath) return `${ws}skill "${entry.name}" (${entry.skillPath})`;
      return full;
    });

    return { text: normalized };
  }
}

function scoreEntry(
  entry: SlashCommandEntry,
  query: string,
): { score: number; hits: Array<[number, number]> } | null {
  const label = entry.label; // "/ck:cook"
  const lowLabel = label.toLowerCase();
  const lowName = entry.name.toLowerCase();

  // 1. Exact name match
  if (lowName === query) {
    return { score: 2500, hits: [[1, label.length]] };
  }

  // 2. Prefix on canonical name
  if (lowName.startsWith(query)) {
    return { score: 2000 - lowName.length, hits: [[1, 1 + query.length]] };
  }

  // 3. Exact or prefix match on short alias (e.g. "cook" -> "/ck:cook")
  for (const alias of entry.aliases) {
    const la = alias.toLowerCase();
    if (la === query) {
      const idx = lowLabel.indexOf(query);
      return {
        score: 2250,
        hits: idx !== -1 ? [[idx, idx + query.length]] : [],
      };
    }
    if (la.startsWith(query)) {
      const idx = lowLabel.indexOf(query);
      return {
        score: 1650 - la.length,
        hits: idx !== -1 ? [[idx, idx + query.length]] : [],
      };
    }
  }

  // 4. Contiguous substring inside canonical label
  const subIdx = lowLabel.indexOf(query);
  if (subIdx !== -1) {
    const boundary =
      subIdx <= 1 || lowLabel[subIdx - 1] === ":" || lowLabel[subIdx - 1] === "-" ? 120 : 0;
    return {
      score: 1300 + boundary - subIdx - lowLabel.length * 0.5,
      hits: [[subIdx, subIdx + query.length]],
    };
  }

  // 5. Fuzzy subsequence on label
  const fuzzy = fuzzySubsequence(lowLabel, query);
  if (fuzzy) {
    return { score: 700 + fuzzy.score - lowLabel.length * 0.5, hits: fuzzy.hits };
  }

  // 6. Substring match in description
  const descIdx = entry.description.toLowerCase().indexOf(query);
  if (descIdx !== -1) {
    return { score: 400 - Math.min(200, descIdx), hits: [] };
  }

  return null;
}

function fuzzySubsequence(
  text: string,
  query: string,
): { score: number; hits: Array<[number, number]> } | null {
  let qi = 0;
  let score = 0;
  let prevHit = -2;
  const hits: Array<[number, number]> = [];

  for (let i = 0; i < text.length && qi < query.length; i++) {
    if (text[i] === query[qi]) {
      if (i === prevHit + 1 && hits.length > 0) {
        hits[hits.length - 1]![1] = i + 1;
        score += 14;
      } else {
        hits.push([i, i + 1]);
        const boundary =
          i <= 1 || text[i - 1] === ":" || text[i - 1] === "-" || text[i - 1] === "_";
        score += boundary ? 12 : 4;
      }
      prevHit = i;
      qi++;
    }
  }
  return qi === query.length ? { score, hits } : null;
}

/**
 * Discovers local project, OMP, and global `SKILL.md` skills asynchronously.
 * Bounded so startup stays instant.
 */
export async function scanLocalSkills(cwd: string): Promise<LocalSkillInfo[]> {
  const home = homedir();
  const roots: Array<{ dir: string; source: LocalSkillInfo["source"] }> = [
    { dir: join(cwd, ".claude", "skills"), source: "project" },
    { dir: join(cwd, ".agents", "skills"), source: "project" },
    { dir: join(cwd, ".agent", "skills"), source: "project" },
    { dir: join(home, ".omp", "agent", "skills"), source: "omp" },
    { dir: join(home, ".omp", "agent", "managed-skills"), source: "omp" },
    { dir: join(home, ".agent", "skills"), source: "global" },
    { dir: join(home, ".agents", "skills"), source: "global" },
  ];

  const found: LocalSkillInfo[] = [];
  const seenPaths = new Set<string>();

  for (const { dir, source } of roots) {
    if (!existsSync(dir)) continue;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const ent of entries) {
      if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
      const skillFile = join(dir, ent.name, "SKILL.md");
      if (seenPaths.has(skillFile) || !existsSync(skillFile)) continue;
      seenPaths.add(skillFile);

      const meta = await readSkillFrontmatter(skillFile, ent.name);
      if (meta) {
        found.push({
          name: meta.name,
          description: meta.description,
          skillPath: skillFile,
          source,
        });
      }
    }
  }

  return found;
}

async function readSkillFrontmatter(
  skillFile: string,
  fallbackFolder: string,
): Promise<{ name: string; description: string } | null> {
  try {
    const raw = await readFile(skillFile, "utf8");
    const head = raw.slice(0, 2048);
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(head);
    if (!fm) {
      return { name: basename(fallbackFolder), description: "" };
    }
    const yaml = fm[1]!;
    const nameMatch = /^name:\s*["']?([^\r\n"']+)["']?\s*$/m.exec(yaml);
    const descMatch = /^description:\s*(?:>-?\r?\n\s*([^\r\n]+)|["']?([^\r\n"']+)["']?)/m.exec(yaml);
    const name = (nameMatch?.[1] ?? fallbackFolder).trim();
    const description = (descMatch?.[1] ?? descMatch?.[2] ?? "").trim();
    return { name, description };
  } catch {
    return null;
  }
}
