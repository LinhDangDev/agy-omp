import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ensureYoloInSelectOptions,
  pickAutoApproveOption,
  readOmpSettings,
  readSavedMode,
  resolveCanonicalModeId,
  resolveOmpSettingsPath,
  resolveYoloBackingMode,
  saveDefaultMode,
  updateOmpSettings,
  YOLO_MODE_ID,
} from "../src/acp/omp-settings.ts";
import type { AcpConfigOption, AcpConfigSelectOption, AcpPermissionOption } from "../src/acp/types.ts";

const tempDirs: string[] = [];

function makeTempOmpSettings(initial?: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "agy-omp-mode-settings-"));
  tempDirs.push(dir);
  const file = join(dir, "settings.json");
  if (initial !== undefined) {
    writeFileSync(file, JSON.stringify(initial, null, 2), "utf8");
  }
  return file;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("omp-settings & virtual YOLO helpers", () => {
  test("atomically persists defaultMode while preserving unrelated UI preferences", () => {
    const file = makeTempOmpSettings({
      diffMode: "split",
      showUsage: false,
      recentCommands: ["ck:cook"],
    });

    expect(readSavedMode(file)).toBeUndefined();

    const saved = saveDefaultMode("yolo", file);
    expect(saved.ok).toBe(true);
    expect(readSavedMode(file)).toBe("yolo");

    const disk = JSON.parse(readFileSync(file, "utf8"));
    expect(disk.diffMode).toBe("split");
    expect(disk.showUsage).toBe(false);
    expect(disk.recentCommands).toEqual(["ck:cook"]);
    expect(disk.defaultMode).toBe("yolo");

    // Merging another UI preference with undefined optional keys must not erase defaultMode
    const uiSave = updateOmpSettings({ foldThinking: true, defaultMode: undefined }, file);
    expect(uiSave.ok).toBe(true);
    expect(readOmpSettings(file).foldThinking).toBe(true);
    expect(readSavedMode(file)).toBe("yolo");
  });

  test("resolves XDG_CONFIG_HOME path and migrates legacy settings non-destructively", () => {
    expect(
      resolveOmpSettingsPath({ XDG_CONFIG_HOME: "/custom/xdg" }, "/home/tester"),
    ).toBe(join("/custom/xdg", "agy-omp", "settings.json"));
    expect(
      resolveOmpSettingsPath({ XDG_CONFIG_HOME: "   " }, "/home/tester"),
    ).toBe(join("/home/tester", ".config", "agy-omp", "settings.json"));
    expect(
      resolveOmpSettingsPath({}, "/home/tester"),
    ).toBe(join("/home/tester", ".config", "agy-omp", "settings.json"));

    const dir = mkdtempSync(join(tmpdir(), "agy-omp-xdg-"));
    tempDirs.push(dir);
    const xdgTarget = join(dir, "xdg", "agy-omp", "settings.json");
    const legacyFile = join(dir, ".agy-omp-settings.json");

    writeFileSync(
      legacyFile,
      JSON.stringify({ diffMode: "split", defaultMode: "auto" }, null, 2),
      "utf8",
    );

    // Before target exists, reads fall back to legacy file
    expect(readOmpSettings(xdgTarget, legacyFile).diffMode).toBe("split");
    expect(readSavedMode(xdgTarget, legacyFile)).toBe("auto");

    // First write creates parent dirs, migrates legacy keys into XDG target, and leaves legacy intact
    const writeRes = saveDefaultMode("yolo", xdgTarget, legacyFile);
    expect(writeRes.ok).toBe(true);
    expect(existsSync(xdgTarget)).toBe(true);
    expect(JSON.parse(readFileSync(xdgTarget, "utf8"))).toEqual({
      diffMode: "split",
      defaultMode: "yolo",
    });
    expect(JSON.parse(readFileSync(legacyFile, "utf8")).defaultMode).toBe("auto");

    // Subsequent reads use XDG target rather than legacy
    expect(readSavedMode(xdgTarget, legacyFile)).toBe("yolo");
  });

  test("resolveYoloBackingMode prefers auto > accept-edits > default and skips plan", () => {
    const makeModeConfig = (values: string[]): AcpConfigOption[] => [
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        type: "select",
        currentValue: "default",
        options: values.map((v) => ({ value: v, name: v })),
      },
    ];

    expect(resolveYoloBackingMode(makeModeConfig(["default", "accept-edits", "auto", "plan"]))).toBe(
      "auto",
    );
    expect(resolveYoloBackingMode(makeModeConfig(["default", "accept-edits", "plan"]))).toBe(
      "accept-edits",
    );
    expect(resolveYoloBackingMode(makeModeConfig(["plan", "default"]))).toBe("default");
    expect(resolveYoloBackingMode(makeModeConfig(["plan"]))).toBeNull();

    // Falls back to legacy availableModes when configOptions has no options
    expect(
      resolveYoloBackingMode(
        [{ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "plan", options: [] }],
        [
          { id: "plan", name: "Plan" },
          { id: "accept-edits", name: "Accept edits" },
        ],
      ),
    ).toBe("accept-edits");

    expect(
      resolveCanonicalModeId("YOLO", makeModeConfig(["default", "auto"])),
    ).toBe(YOLO_MODE_ID);
    expect(
      resolveCanonicalModeId("Accept Edits", [], [{ id: "accept-edits", name: "Accept Edits" }]),
    ).toBe("accept-edits");
  });

  test("pickAutoApproveOption prefers allow_once over allow_always and ignores rejects", () => {
    const options: AcpPermissionOption[] = [
      { optionId: "deny", name: "Deny", kind: "reject_once" },
      { optionId: "always", name: "Always allow", kind: "allow_always" },
      { optionId: "once", name: "Allow once", kind: "allow_once" },
    ];
    expect(pickAutoApproveOption(options)?.optionId).toBe("once");

    expect(
      pickAutoApproveOption([
        { optionId: "deny", name: "Deny", kind: "reject_once" },
        { optionId: "always", name: "Always allow", kind: "allow_always" },
      ])?.optionId,
    ).toBe("always");

    expect(
      pickAutoApproveOption([
        { optionId: "deny", name: "Deny once", kind: "reject_once" },
        { optionId: "deny-all", name: "Deny always", kind: "reject_always" },
      ]),
    ).toBeUndefined();
  });

  test("ensureYoloInSelectOptions returns a fresh array without duplicates or mutation", () => {
    const original: AcpConfigSelectOption[] = [
      { value: "default", name: "Default" },
      { value: "auto", name: "Auto" },
    ];

    const withYolo = ensureYoloInSelectOptions(original);
    expect(original.length).toBe(2);
    expect(withYolo.map((o) => ("value" in o ? o.value : o.group))).toEqual([
      "default",
      "auto",
      "yolo",
    ]);

    const deduped = ensureYoloInSelectOptions(withYolo);
    expect(deduped.length).toBe(3);
  });
});
