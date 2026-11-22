import { describe, expect, it } from "vitest";
import { BACKDROP_OFF, backdropVec4, resolveBackdrop } from "./backdrop";

describe("backdrop", () => {
  it("is off without input", () => {
    expect(resolveBackdrop()).toEqual(BACKDROP_OFF);
    expect(BACKDROP_OFF.enabled).toBe(false);
  });

  it("is on for any input, unless disabled", () => {
    expect(resolveBackdrop({}).enabled).toBe(true);
    expect(resolveBackdrop({ opacity: 0.2 })).toEqual({
      enabled: true,
      source: "color",
      color: "#000000",
      opacity: 0.2,
    });
    expect(resolveBackdrop({ enabled: false }).enabled).toBe(false);
  });

  it("keeps defaults for invalid values and clamps opacity", () => {
    expect(
      resolveBackdrop({
        enabled: true,
        source: "map" as "color",
        color: "red",
        opacity: 3,
      }),
    ).toEqual({
      enabled: true,
      source: "color",
      color: "#000000",
      opacity: 1,
    });
    expect(resolveBackdrop({ opacity: Number.NaN }).opacity).toBe(0.5);
  });

  it("is a straight RGB color with zero alpha when off", () => {
    expect(
      backdropVec4({
        enabled: true,
        source: "color",
        color: "#ff8000",
        opacity: 0.25,
      }),
    ).toEqual([1, 128 / 255, 0, 0.25]);
    expect(
      backdropVec4({
        enabled: true,
        source: "color",
        color: "#f80",
        opacity: 0.25,
      }),
    ).toEqual([1, 136 / 255, 0, 0.25]);
    expect(backdropVec4({ ...BACKDROP_OFF, opacity: 1 })[3]).toBe(0);
  });

  it("draws the field colors from a field source", () => {
    expect(resolveBackdrop({ source: "field" })).toEqual({
      ...BACKDROP_OFF,
      enabled: true,
      source: "field",
    });
  });
});
