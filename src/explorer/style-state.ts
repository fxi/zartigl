import {
  diffStyle,
  mergeStyles,
  resolveEntryStyle,
  styleForKind,
  type BackdropSource,
  type BackdropStyle,
  type CatalogEntry,
  type LayerStyle,
  type LayerStyleInput,
  type StyledEntry,
} from "../catalog";
import type { RenderMode } from "../lib";

/** Tweakpane fields showing a layer style. */
export interface StyleParams {
  palette: string;
  reversePalette: boolean;
  renderMode: RenderMode;
  particleDensity: number;
  speed: number;
  fade: number;
  /** Vibrant particle grade; a tuned grade shows as on. */
  vibrant: boolean;
  backdropEnabled: boolean;
  backdropSource: BackdropSource;
  backdropColor: string;
  backdropOpacity: number;
  glow: number;
  opacity: number;
  logScale: boolean;
  alphaFadeLow: number;
  alphaFadeHigh: number;
  vibrance: number;
  colorDomain: [number, number] | null;
  colorDomainMin: number;
  colorDomainMax: number;
}

/** The Tweakpane fields of a resolved style. */
export function styleParams(style: LayerStyle): StyleParams {
  const { particles, raster } = style;
  return {
    palette: style.palette ?? "rdylbu",
    reversePalette: style.reversePalette,
    renderMode: style.renderMode,
    particleDensity: particles.density,
    speed: particles.speed,
    fade: particles.fade,
    vibrant: particles.grade !== "off",
    backdropEnabled: particles.backdrop.enabled,
    backdropSource: particles.backdrop.source,
    backdropColor: particles.backdrop.color,
    backdropOpacity: particles.backdrop.opacity,
    glow: particles.glow,
    opacity: raster.opacity,
    logScale: raster.logScale,
    alphaFadeLow: raster.alphaFadeLow,
    alphaFadeHigh: raster.alphaFadeHigh,
    vibrance: raster.vibrance,
    colorDomain: raster.colorDomain,
    colorDomainMin: raster.colorDomain?.[0] ?? 0,
    colorDomainMax: raster.colorDomain?.[1] ?? 1,
  };
}

/** The whole backdrop the pane shows: it is replaced, not merged. */
export function backdropOf(params: StyleParams): BackdropStyle {
  return {
    enabled: params.backdropEnabled,
    source: params.backdropSource,
    color: params.backdropColor,
    opacity: params.backdropOpacity,
  };
}

/** Style keys of a share link: `st`, else the first format's flat keys. */
export interface HashStyle {
  st?: LayerStyleInput;
  p?: string;
  pd?: number;
  sp?: number;
  f?: number;
  rm?: RenderMode;
  op?: number;
  ls?: boolean;
  vb?: number;
  cd?: [number, number] | null;
}

/** The style override a share link holds, for a layer of `kind`. */
export function hashStyle(
  hash: HashStyle,
  kind: CatalogEntry["kind"],
): LayerStyleInput {
  const style =
    hash.st ??
    mergeStyles({
      palette: hash.p,
      renderMode: hash.rm,
      particles: { density: hash.pd, speed: hash.sp, fade: hash.f },
      raster: {
        opacity: hash.op,
        logScale: hash.ls,
        vibrance: hash.vb,
        colorDomain: hash.cd,
      },
    });
  return styleForKind(style, kind);
}

/**
 * The override with a control's patch, or undefined when the patch changes
 * nothing the layer draws, as when a pane refresh echoes shown values.
 */
export function patchedStyle(
  override: LayerStyleInput,
  patch: LayerStyleInput,
  entry: StyledEntry,
): LayerStyleInput | undefined {
  const change = diffStyle(
    styleForKind(patch, entry.kind),
    resolveEntryStyle(entry, override),
  );
  return Object.keys(change).length ? mergeStyles(override, change) : undefined;
}
