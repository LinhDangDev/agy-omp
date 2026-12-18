import { describe, expect, test } from "bun:test";
import { CommandRegistry } from "../src/commands/registry.ts";

describe("CommandRegistry (OMP-style skills & slash commands)", () => {
  const sampleAcpCommands = [
    { name: "goal", description: "Run until the specified goal is completely finished." },
    { name: "usage", description: "Show session token usage and account quota" },
    { name: "compact", description: "Compact the conversation now." },
    { name: "ck:cook", description: "Implement features, plans, and fixes with structured workflow." },
    { name: "ck-cook", description: "Duplicate dash alias of ck:cook." },
    { name: "ck:plan", description: "Plan implementations, design architectures, create roadmaps." },
    { name: "ck-plan", description: "Duplicate dash alias of ck:plan." },
    {
      name: "frontend-design",
      description: "Create polished frontend interfaces\nwith distinctive visual systems.",
    },
  ];

  test("registers /usage and /quota as builtin session commands even before ACP commands arrive", () => {
    const fresh = new CommandRegistry();

    const usage = fresh.getByName("usage");
    expect(usage?.name).toBe("usage");
    expect(usage?.category).toBe("session");
    expect(usage?.isBuiltin).toBe(true);
    expect(usage?.instant).toBe(true);
    expect(usage?.shortcut).toEqual(["alt", "u"]);

    expect(fresh.getByName("quota")?.name).toBe("usage");
    expect(fresh.search("usage")[0]?.entry.name).toBe("usage");
    expect(fresh.search("quota")[0]?.entry.name).toBe("usage");
  });

  test("deduplicates ck-* when ck:* exists, categorizes commands, and sanitizes descriptions", () => {
    const reg = new CommandRegistry();
    reg.setAcpCommands(sampleAcpCommands);

    const names = reg.getAll().map((e) => e.name);
    expect(names).toContain("ck:cook");
    expect(names).not.toContain("ck-cook");
    expect(names).toContain("ck:plan");
    expect(names).not.toContain("ck-plan");

    const usage = reg.getByName("usage");
    expect(usage?.category).toBe("session");
    expect(usage?.isBuiltin).toBe(true);
    expect(usage?.instant).toBe(true);

    const goal = reg.getByName("goal");
    expect(goal?.category).toBe("antigravity");
    expect(goal?.instant).toBe(false);

    const fd = reg.getByName("frontend-design");
    expect(fd?.description).not.toContain("\n");

    // Alias lookup works for both ck-cook and short name cook
    expect(reg.getByName("ck-cook")?.name).toBe("ck:cook");
    expect(reg.getByName("cook")?.name).toBe("ck:cook");
    expect(reg.getByName("orch")?.name).toBe("orchestrator");
  });

  test("supports /skill: prefix filtering, description search, and Recent MRU ordering", () => {
    const reg = new CommandRegistry(["ck:cook", "usage"]);
    reg.setAcpCommands(sampleAcpCommands);

    // Empty query puts Recent items first
    const empty = reg.search("", { limit: 20 });
    expect(empty[0]?.entry.name).toBe("ck:cook");
    expect(empty[0]?.isRecent).toBe(true);
    expect(empty[1]?.entry.name).toBe("usage");
    expect(empty[1]?.isRecent).toBe(true);

    // `skill:` filters strictly to skills (excludes builtins & antigravity native commands)
    const skillOnly = reg.search("skill:cook");
    expect(skillOnly.length).toBe(1);
    expect(skillOnly[0]?.entry.name).toBe("ck:cook");

    const allSkillsViaPrefix = reg.search("skill:");
    expect(allSkillsViaPrefix.some((m) => m.entry.name === "model")).toBe(false);
    expect(allSkillsViaPrefix.some((m) => m.entry.name === "usage")).toBe(false);
    expect(allSkillsViaPrefix.some((m) => m.entry.name === "frontend-design")).toBe(true);

    // Description search finds frontend-design via "visual systems"
    const byDesc = reg.search("visual systems");
    expect(byDesc[0]?.entry.name).toBe("frontend-design");
  });

  test("resolves /skill:<name> for ACP skills and expands local-only OMP skills with SKILL.md path", () => {
    const reg = new CommandRegistry();
    reg.setAcpCommands(sampleAcpCommands);
    reg.setLocalSkills([
      {
        name: "my-omp-audit",
        description: "Custom OMP audit workflow",
        skillPath: "/home/user/.omp/agent/skills/my-omp-audit/SKILL.md",
        source: "omp",
      },
    ]);

    // ACP-native skill normalizes `/skill:cook` -> `/ck:cook`
    expect(reg.resolveSubmission("/skill:cook --tdd fix auth")).toEqual({
      text: "/ck:cook --tdd fix auth",
      invokedCommand: "ck:cook",
    });

    // Inline `/skill:` mention normalizes cleanly
    expect(reg.resolveSubmission("please run /skill:plan on this repo")).toEqual({
      text: "please run /ck:plan on this repo",
    });

    // Local/OMP-only skill expands into explicit SKILL.md instruction
    const localRes = reg.resolveSubmission("/my-omp-audit check security");
    expect(localRes.invokedCommand).toBe("my-omp-audit");
    expect(localRes.text).toContain("/home/user/.omp/agent/skills/my-omp-audit/SKILL.md");
    expect(localRes.text).toContain("check security");

    // Flags lookup works for canonical and alias names
    const cookFlags = reg.getFlagsForCommand("cook");
    expect(cookFlags.some((f) => f.flag === "--tdd")).toBe(true);
    expect(cookFlags.some((f) => f.flag === "--fast")).toBe(true);

    // /sessions maps to resume and /copy resolves as instant builtin
    expect(reg.getByName("sessions")?.name).toBe("resume");
    expect(reg.getByName("copy")?.instant).toBe(true);
  });

  test("collapseSkills hides skill items on empty query while preserving Recent & valid Tern icons", () => {
    const reg = new CommandRegistry(["ck:cook"]);
    reg.setAcpCommands(sampleAcpCommands);

    const collapsed = reg.search("", { limit: 48, collapseSkills: true });
    const names = collapsed.map((m) => m.entry.name);
    // Recent skill stays surfaced, other skills are collapsed behind /skill:
    expect(names).toContain("ck:cook");
    expect(names).toContain("model");
    expect(names).toContain("usage");
    expect(names).not.toContain("ck:plan");
    expect(names).not.toContain("frontend-design");

    // Typing `plan` still finds `/ck:plan` directly even when collapseSkills is true
    const filtered = reg.search("plan", { limit: 48, collapseSkills: true });
    expect(filtered.some((m) => m.entry.name === "ck:plan")).toBe(true);

    // Every command icon uses a valid Tern icon name (no legacy lucide aliases)
    const invalidIcons = new Set([
      "sparkles",
      "settings",
      "git-branch",
      "help-circle",
      "bar-chart",
      "book-open",
      "message-circle",
      "refresh-cw",
      "zap",
      "pencil",
    ]);
    for (const entry of reg.getAll()) {
      expect(invalidIcons.has(entry.icon)).toBe(false);
    }
  });
});
