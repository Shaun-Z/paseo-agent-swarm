import { describe, expect, it } from "vitest";
import { contrastRatio, hueDistance, isDarkColor, parseRgb, relativeLuminance, rgbHue, withAlpha } from "../shared/color";

describe("withAlpha", () => {
  it("converts short and long hex colors to rgba", () => {
    expect(withAlpha("#abc", 0.55)).toBe("rgba(170, 187, 204, 0.55)");
    expect(withAlpha("#AABBCC", 0.55)).toBe("rgba(170, 187, 204, 0.55)");
  });

  it("adds the alpha to an rgb color", () => {
    expect(withAlpha("rgb(10, 20, 30)", 0.5)).toBe("rgba(10, 20, 30, 0.5)");
  });

  it("multiplies an rgba color's own alpha", () => {
    expect(withAlpha("rgba(10, 20, 30, 0.5)", 0.5)).toBe("rgba(10, 20, 30, 0.25)");
  });

  it("clamps an alpha below 0 and above 1", () => {
    expect(withAlpha("#abc", -1)).toBe("rgba(170, 187, 204, 0)");
    expect(withAlpha("#abc", 2)).toBe("rgba(170, 187, 204, 1)");
    expect(withAlpha("rgb(10, 20, 30)", 5)).toBe("rgba(10, 20, 30, 1)");
  });

  it("returns the input for a NaN alpha", () => {
    expect(withAlpha("#abc", NaN)).toBe("#abc");
    expect(withAlpha("rgb(1, 2, 3)", NaN)).toBe("rgb(1, 2, 3)");
  });

  it("returns named and hsl colors unchanged", () => {
    expect(withAlpha("grey", 0.5)).toBe("grey");
    expect(withAlpha("hsl(120, 50%, 50%)", 0.5)).toBe("hsl(120, 50%, 50%)");
  });

  it("returns malformed colors unchanged", () => {
    for (const color of ["#abcd", "#ab", "#ggg", "rgb(300, 0, 0)", "rgba(1,2,3)", "rgb(1,2,3,0.5)", "rgba(1, 2, 3, 2)", "rgb(1, 2)", ""]) {
      expect(withAlpha(color, 0.5)).toBe(color);
    }
  });

  it("accepts surrounding whitespace", () => {
    expect(withAlpha("  #abc  ", 0.5)).toBe("rgba(170, 187, 204, 0.5)");
    expect(withAlpha(" rgb(10, 20, 30) ", 0.5)).toBe("rgba(10, 20, 30, 0.5)");
    expect(withAlpha("rgb( 10 ,20,  30 )", 0.5)).toBe("rgba(10, 20, 30, 0.5)");
  });
});

describe("WCAG luminance and contrast helpers", () => {
  it("parses hex and rgb formats and rejects malformed values", () => {
    expect(parseRgb("#fff")).toEqual([255, 255, 255]);
    expect(parseRgb("#18181B")).toEqual([24, 24, 27]);
    expect(parseRgb("rgba(12, 34, 56, 0.5)")).toEqual([12, 34, 56]);
    expect(parseRgb("hsl(0, 0%, 0%)")).toBeNull();
    expect(parseRgb("#12345")).toBeNull();
  });

  it("computes luminance, contrast ratio, and light/dark surface polarity", () => {
    expect(relativeLuminance("#000000")).toBe(0);
    expect(relativeLuminance("#ffffff")).toBe(1);
    expect(contrastRatio("#ffffff", "#000000")).toBe(21);
    expect(contrastRatio("#ffffff", "invalid")).toBeNull();
    expect(isDarkColor("#18181B")).toBe(true);
    expect(isDarkColor("#FFFFFF")).toBe(false);
    expect(isDarkColor("#F6F7F9")).toBe(false);
    expect(isDarkColor("unknown")).toBe(true);
  });

  it("extracts HSV hue and measures shortest circular hue distance for chromatic colors", () => {
    expect(rgbHue("#808080")).toBeNull();
    expect(rgbHue("#000000")).toBeNull();
    expect(rgbHue("invalid")).toBeNull();
    expect(rgbHue("#10B981")?.hue).toBeCloseTo(160, 0);

    // Circular wrap-around between 355° crimson and 5° red.
    expect(hueDistance("#FF0015", "#FF1500")).toBeCloseTo(10, 0);
    // Green accent vs blue indigo stays far apart; desaturated slate returns null.
    expect(hueDistance("#10B981", "#4361EE")!).toBeGreaterThan(60);
    expect(hueDistance("#10B981", "#475569")).toBeNull();
  });
});
