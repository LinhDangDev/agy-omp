import { describe, expect, test } from "bun:test";
import {
  buildEnrichedConfigOptions,
  buildEnrichedLegacyModes,
  buildTernAvailableCommands,
  ORCH_EXECUTOR_CONFIG_ID,
  ORCH_PLANNER_CONFIG_ID,
  ORCH_PRESET_CONFIG_ID,
  resolveCandidateModelName,
  rewritePromptBlocks,
} from "../src/acp-proxy.ts";
import type { AcpConfigOption, AcpLegacyModel } from "../src/acp/types.ts";
import { CommandRegistry } from "../src/commands/registry.ts";

describe("AgyAcpProxy helpers for Tern native ACP", () => {
  const legacyModels: AcpLegacyModel[] = [
    { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
    { modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
    { modelId: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)" },
    { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
    { modelId: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
  ];

  test("injects Orchestrator Planner, Worker, and Preset configOptions only when Orchestrator model is active", () => {
    const baseNonOrch: AcpConfigOption[] = [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "gemini-4-neon",
        options: [
          { value: "gemini-4-neon", name: "Gemini 4 Neon" },
          { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
        ],
      },
      { id: "thought_level", name: "Thinking Level", category: "thought_level", type: "select", currentValue: "high", options: [] },
      { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default", options: [] },
    ];

    const nonOrch = buildEnrichedConfigOptions(baseNonOrch, legacyModels, {
      planner: "Gemini 4 Neon (High)",
      executor: "Gemini 4 Hydrogen (High)",
    });
    expect(nonOrch.map((o) => o.id)).toEqual(["model", "thought_level", "mode"]);

    const baseOrch: AcpConfigOption[] = [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "gemini-pro-orchestrator-neon",
        options: [
          { value: "gemini-4-neon", name: "Gemini 4 Neon" },
          { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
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
          { value: "auto", name: "Auto" },
        ],
      },
    ];

    const orchEnriched = buildEnrichedConfigOptions(baseOrch, legacyModels, {
      planner: "Gemini 4 Neon (High)",
      executor: "Gemini 4 Hydrogen (High)",
    });
    expect(orchEnriched.map((o) => o.id)).toEqual([
      "model",
      ORCH_PLANNER_CONFIG_ID,
      ORCH_EXECUTOR_CONFIG_ID,
      ORCH_PRESET_CONFIG_ID,
      "mode",
    ]);
    expect(orchEnriched.find((o) => o.id === ORCH_PRESET_CONFIG_ID)?.currentValue).toBe("neon-balanced");

    const modeOpt = orchEnriched.find((o) => o.id === "mode");
    expect(modeOpt?.currentValue).toBe("default");
    expect((modeOpt?.options as Array<{ value: string }>)?.map((o) => o.value)).toEqual([
      "default",
      "auto",
      "yolo",
    ]);
    // Input rawConfigOptions must never be mutated
    expect((baseOrch[1]?.options as Array<{ value: string }>)?.map((o) => o.value)).toEqual([
      "default",
      "auto",
    ]);

    const yoloEnriched = buildEnrichedConfigOptions(
      baseOrch,
      legacyModels,
      { planner: "Gemini 4 Neon (High)", executor: "Gemini 4 Hydrogen (High)" },
      true,
    );
    expect(yoloEnriched.find((o) => o.id === "mode")?.currentValue).toBe("yolo");

    const enrichedModes = buildEnrichedLegacyModes(
      {
        currentModeId: "auto",
        availableModes: [
          { id: "default", name: "Default" },
          { id: "auto", name: "Auto" },
        ],
      },
      true,
    );
    expect(enrichedModes?.currentModeId).toBe("yolo");
    expect(enrichedModes?.availableModes.map((m) => m.id)).toEqual(["default", "auto", "yolo"]);
  });

  test("transforms available_commands_update with deduplication, source tags, flag hints, and /orch + /skills", () => {
    const reg = new CommandRegistry();
    reg.setAcpCommands([
      { name: "usage", description: "Show usage" },
      { name: "ck:cook", description: "Implement features and fixes." },
      { name: "ck-cook", description: "Duplicate dash variant" },
      { name: "frontend-design", description: "Build great UIs" },
    ]);
    reg.setLocalSkills([
      {
        name: "local-audit",
        description: "Project audit checklist",
        skillPath: "D:/repo/.claude/skills/local-audit/SKILL.md",
        source: "project",
      },
    ]);

    const cmds = buildTernAvailableCommands(reg);
    const names = cmds.map((c) => c.name);
    expect(names[0]).toBe("orch");
    expect(names[1]).toBe("skills");
    expect(names[2]).toBe("usage");
    expect(names[3]).toBe("yolo");
    expect(names).toContain("ck:cook");
    expect(names).not.toContain("ck-cook");
    expect(names).toContain("local-audit");

    const cook = cmds.find((c) => c.name === "ck:cook");
    expect(cook?.description).toStartWith("[CK] ");
    expect(cook?.input?.hint).toContain("--interactive");
    expect(cook?.input?.hint).toContain("--tdd");

    const local = cmds.find((c) => c.name === "local-audit");
    expect(local?.description).toStartWith("[Project] ");
  });

  test("rewrites /skill:, /skill <name>, and intercepts /orch and /skills as local commands", () => {
    const reg = new CommandRegistry();
    reg.setAcpCommands([{ name: "ck:cook", description: "Implement features" }]);
    reg.setLocalSkills([
      {
        name: "omp-only",
        description: "OMP skill",
        skillPath: "/home/user/.omp/agent/skills/omp-only/SKILL.md",
        source: "omp",
      },
    ]);

    expect(rewritePromptBlocks([{ type: "text", text: "/orch worker hydrogen high" }], reg).localCommand).toEqual({
      cmd: "orch",
      arg: "worker hydrogen high",
    });

    expect(rewritePromptBlocks([{ type: "text", text: "/skills cook" }], reg).localCommand).toEqual({
      cmd: "skills",
      arg: "cook",
    });

    expect(rewritePromptBlocks([{ type: "text", text: "/usage" }], reg).localCommand).toEqual({
      cmd: "usage",
      arg: "",
    });
    expect(rewritePromptBlocks([{ type: "text", text: "/quota" }], reg).localCommand).toEqual({
      cmd: "usage",
      arg: "",
    });
    expect(rewritePromptBlocks([{ type: "text", text: "/yolo" }], reg).localCommand).toEqual({
      cmd: "yolo",
      arg: "",
    });
    expect(rewritePromptBlocks([{ type: "text", text: "/yolo on" }], reg).localCommand).toEqual({
      cmd: "yolo",
      arg: "on",
    });
    expect(rewritePromptBlocks([{ type: "text", text: "/yolo status" }], reg).localCommand).toEqual({
      cmd: "yolo",
      arg: "status",
    });

    const rw1 = rewritePromptBlocks([{ type: "text", text: "/skill:cook --tdd add tests" }], reg);
    expect(rw1.localCommand).toBeUndefined();
    expect(rw1.blocks[0]?.text).toBe("/ck:cook --tdd add tests");

    const rw2 = rewritePromptBlocks([{ type: "text", text: "/skill cook --fast fix bug" }], reg);
    expect(rw2.blocks[0]?.text).toBe("/ck:cook --fast fix bug");

    const rw3 = rewritePromptBlocks([{ type: "text", text: "/omp-only audit code" }], reg);
    expect(rw3.blocks[0]?.text).toContain("/home/user/.omp/agent/skills/omp-only/SKILL.md");

    expect(resolveCandidateModelName("hydrogen high", legacyModels)).toBe("Gemini 4 Hydrogen (High)");
    expect(resolveCandidateModelName("carbon high", legacyModels)).toBe("Gemini 4 Carbon (High)");
  });
});
