import { describe, expect, it } from "vitest";
import { fitButtonText, BUTTON_TEXT_LIMIT } from "@/lib/instagram/button-text";
import { fillUsername } from "@/lib/tracking/message";

describe("fillUsername", () => {
  it("fills the name when there is one", () => {
    expect(fillUsername("oi, {username}! aqui", "ana")).toBe("oi, ana! aqui");
  });
  it("drops the token and its comma when there is no name", () => {
    expect(fillUsername("oi, {username}! aqui é do app", null)).toBe("oi! aqui é do app");
    expect(fillUsername("Hey {username}! Here", undefined)).toBe("Hey! Here");
    expect(fillUsername("{username}, olha isso", "")).toBe("olha isso");
  });
});

describe("fitButtonText", () => {
  it("keeps short text untouched", () => {
    expect(fitButtonText("curto")).toBe("curto");
  });
  it("cuts long text at a line break, never mid-word", () => {
    const line = "palavra ".repeat(9).trim(); // 71 chars
    const text = Array.from({ length: 12 }, () => line).join("\n");
    const out = fitButtonText(text);
    expect(out.length).toBeLessThanOrEqual(BUTTON_TEXT_LIMIT);
    expect(out.endsWith("palavra…")).toBe(true);
    expect(out.split("\n").at(-1)).toBe(line.replace(/$/, "…"));
  });
  it("never splits an emoji", () => {
    const text = "a".repeat(BUTTON_TEXT_LIMIT - 2) + "🤍🤍🤍";
    const out = fitButtonText(text);
    expect(out.length).toBeLessThanOrEqual(BUTTON_TEXT_LIMIT);
    expect(/[\uD800-\uDBFF]…$/.test(out)).toBe(false);
  });
});
