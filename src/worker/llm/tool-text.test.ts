import { describe, expect, it } from "vitest";
import { fillText, TOOL_TEXT } from "./tool-text";

describe("TOOL_TEXT and fillText (#13)", () => {
  it("fills each placeholder", () => {
    expect(fillText(TOOL_TEXT.set_severity.changed, { from: "SEV1", severity: "SEV2" })).toBe("Severity changed from SEV1 to SEV2.");
  });

  it("throws on a placeholder with no value", () => {
    expect(() => fillText(TOOL_TEXT.set_severity.otherLevel, { stated: "SEV1" })).toThrow("{severity}");
  });

  it("is plain JSON", () => {
    expect(JSON.parse(JSON.stringify(TOOL_TEXT))).toEqual(TOOL_TEXT);
  });
});
