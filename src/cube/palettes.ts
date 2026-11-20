/**
 * Color ramps of the cube, baked by the engine from zartigl's palettes:
 * turbo (a perceptually smoothed rainbow), thermal (cmocean) for the
 * temperature, balance (diverging) for the anomaly.
 */

import { rampBytes as bakeRamp } from "../lib/gl-util";

export type PaletteName = "turbo" | "thermal" | "balance";

export const PALETTE_LABELS: Record<PaletteName, string> = {
  turbo: "Turbo",
  thermal: "Thermal",
  balance: "Balance",
};

const SIZE = 256;

/** RGBA bytes of a ramp, 256 × 1. */
export function rampBytes(name: PaletteName): Uint8Array {
  return bakeRamp(name, { size: SIZE });
}

/** CSS color of a ramp position, for the 2D panels and the legend. */
export function rampColor(
  bytes: Uint8Array,
  t: number,
): [number, number, number] {
  const i = Math.round(Math.min(1, Math.max(0, t)) * (SIZE - 1)) * 4;
  return [bytes[i], bytes[i + 1], bytes[i + 2]];
}
