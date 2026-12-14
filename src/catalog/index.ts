import catalogJson from "./catalog.json";
import type {
  Catalog,
  CatalogBounds,
  CatalogEntry,
  CatalogEntrySelector,
  CatalogGeoVideoArchiveSource,
  CatalogGeoVideoSource,
  CatalogSearchOptions,
  CatalogSource,
  LocalizedText,
} from "./types";

export type {
  Catalog,
  CatalogBounds,
  CatalogEntry,
  CatalogEntrySelector,
  CatalogGeoVideoSource,
  CatalogSearchOptions,
  CatalogSource,
  CatalogSourcePreference,
  CatalogSourceProvenance,
  CatalogSourceType,
  CatalogTemporalSummary,
  CatalogVariables,
  CatalogVectorDerivation,
  CatalogWmtsSource,
  CatalogZarrSource,
  LocalizedText,
} from "./types";

export {
  LAYER_STYLE_DEFAULTS,
  diffStyle,
  mergeStyles,
  migrateLegacyStyle,
  PARTICLE_STYLE_KEYS,
  RASTER_STYLE_KEYS,
  parseLayerStyle,
  resolveEntryStyle,
  resolveLayerStyle,
  styleForKind,
} from "./style";
export type {
  BackdropSource,
  BackdropStyle,
  GradeTuning,
  LayerStyle,
  LayerStyleInput,
  ParseLayerStyleOptions,
  ParticleGrade,
  ParticleStyle,
  ParticleStyleInput,
  AlphaFadeCurve,
  RasterStyle,
  StyleRenderMode,
  StyledEntry,
} from "./style";

export const catalog = catalogJson as Catalog;

export function resolveLocalizedText(
  value: LocalizedText | undefined,
  locale: string,
  defaultLocale = "en",
): string {
  if (!value) {
    return "";
  }
  const language = locale.toLowerCase().split("-")[0];
  return (
    value[locale] ??
    value[language] ??
    value[defaultLocale] ??
    Object.values(value)[0] ??
    ""
  );
}

/** Display names of the `provenance.provider` slugs. */
export const PROVIDER_LABELS: Record<string, string> = {
  "copernicus-marine": "Copernicus Marine Service",
  "copernicus-atmosphere": "Copernicus Atmosphere Monitoring Service",
  "copernicus-climate": "Copernicus Climate Change Service",
  "noaa-coral-reef-watch": "NOAA Coral Reef Watch",
  "noaa-psl": "NOAA PSL (NCEP GODAS)",
  "nasa-nex": "NASA Earth Exchange (NEX-GDDP-CMIP6)",
  "jrc-tmf": "EC JRC Tropical Moist Forests",
  "usgs-landsat": "USGS Landsat",
  eawag: "Eawag (Alplakes)",
  "unep-grid-geneva": "UNEP/GRID-Geneva",
  chc: "Climate Hazards Center, UC Santa Barbara",
};

/** A provider's display name; an unknown slug is returned as is. */
export function providerLabel(provider: string): string {
  return PROVIDER_LABELS[provider] ?? provider;
}

/** What a legend shows for a layer: its title, provider and description. */
export interface LegendHeader {
  title: LocalizedText;
  subtitle?: LocalizedText;
  description?: LocalizedText;
}

/**
 * The legend header of a layer: its title, the provider of the source
 * `sourceId` (else of the first source naming one) and its description.
 */
export function entryHeader(
  entry: CatalogEntry,
  sourceId: string = entry.defaults.sourceId,
  defaultLocale = catalog.defaultLocale,
): LegendHeader {
  const provider = (
    entry.sources.find((source) => source.id === sourceId)?.provenance ??
    entry.sources.find((source) => source.provenance)?.provenance
  )?.provider;
  return {
    title: entry.title,
    ...(provider
      ? { subtitle: { [defaultLocale]: providerLabel(provider) } }
      : {}),
    ...(entry.description ? { description: entry.description } : {}),
  };
}

export function getCatalogEntry(
  id: string,
  data: Catalog = catalog,
): CatalogEntry | undefined {
  return data.layers.find((entry) => entry.id === id);
}

export function requireCatalogEntry(
  id: string,
  data: Catalog = catalog,
): CatalogEntry {
  const entry = getCatalogEntry(id, data);
  if (!entry) {
    throw new Error(`Unknown zartigl catalog entry: ${id}`);
  }
  return entry;
}

/** The links a catalog entry can resolve to; see `catalogLink`. */
export type CatalogLinkKind =
  | "documentation"
  | "field"
  | "pointSeries"
  | "geovideo";

/**
 * A link of a catalog entry, found by UUID or alias: its methodology page
 * (`documentation`), its Zarr stores (`field`, `pointSeries`) or its GeoVideo
 * index or manifest (`geovideo`). Undefined when the entry or the link does
 * not exist. `pointSeries` comes from the entry's query source first, the
 * other links from its default source first; then any source of the kind.
 *
 * Pass the live catalog (`(await loadCatalog()).catalog`) rather than the
 * bundled one, so links follow the catalog when objects move.
 */
export function catalogLink(
  layer: string,
  kind: CatalogLinkKind,
  data: Catalog = catalog,
): string | undefined {
  const entry =
    getCatalogEntry(layer, data) ??
    data.layers.find((candidate) => candidate.aliases?.includes(layer));
  if (!entry) {
    return undefined;
  }
  if (kind === "documentation") {
    return entry.documentation;
  }
  // Point series come from the query source, as `Zartigl` queries them;
  // the other links from the displayed source.
  const order =
    kind === "pointSeries"
      ? [entry.defaults.querySourceId, entry.defaults.sourceId]
      : [entry.defaults.sourceId, entry.defaults.querySourceId];
  const rank = (source: CatalogSource) => {
    const index = order.indexOf(source.id);
    return index < 0 ? order.length : index;
  };
  const sources = [...entry.sources].sort((a, b) => rank(a) - rank(b));
  for (const source of sources) {
    if (kind === "geovideo" && source.type === "geovideo") {
      return source.indexUrl ?? source.manifestUrl;
    }
    if (
      source.type === "zarr" &&
      (kind === "field" || kind === "pointSeries")
    ) {
      const url = source.endpoints[kind];
      if (url) {
        return url;
      }
    }
  }
  return undefined;
}

// WMTS comes last: the server styles its tiles, so the layer style would not
// apply. "auto" stays on client-styled sources while one is available.
const SCALAR_SOURCE_PRIORITY: CatalogSource["type"][] = [
  "geovideo",
  "zarr",
  "wmts",
];

const VECTOR_SOURCE_PRIORITY: CatalogSource["type"][] = ["geovideo", "zarr"];

/** Requested instant and/or window, in epoch milliseconds. */
export interface SourceTimeRequest {
  time?: number;
  start?: number;
  end?: number;
}

/**
 * Whether a source can show the requested time. Fixed-period sources
 * (rendered artifacts such as GeoVideo) declare hard bounds, and the live
 * catalog declares where a store's data begins; other live sources are
 * assumed to cover any request and are bounded by their own metadata.
 */
export function sourceCoversTime(
  source: CatalogSource,
  request: SourceTimeRequest = {},
): boolean {
  const temporal = source.temporal;
  if (!temporal?.start && !temporal?.end) {
    return true;
  }
  const start = temporal.start ? Date.parse(temporal.start) : -Infinity;
  const end = temporal.end ? Date.parse(temporal.end) : Infinity;
  if (request.time != null && (request.time < start || request.time > end)) {
    return false;
  }
  return (
    (request.start ?? -Infinity) <= end && (request.end ?? Infinity) >= start
  );
}

/**
 * Preferred render source: GeoVideo, then Zarr, then WMTS (scalar), skipping
 * fixed-period sources that cannot show the requested time. Several GeoVideo
 * periods may coexist; the latest covering one wins. GeoVideo is a
 * lightweight display transport; Zarr stays the fallback and query source.
 */
export function pickPreferredSource(
  entry: CatalogEntry,
  request?: SourceTimeRequest,
): CatalogSource {
  return (
    pickSourceByPriority(
      entry,
      entry.kind === "vector" ? VECTOR_SOURCE_PRIORITY : SCALAR_SOURCE_PRIORITY,
      request,
    ) ?? entry.sources[0]
  );
}

/**
 * First source type in `priority` that the entry provides, preferring sources
 * covering the request, then the latest period. Undefined when no type matches.
 */
export function pickSourceByPriority(
  entry: CatalogEntry,
  priority: readonly CatalogSource["type"][],
  request?: SourceTimeRequest,
): CatalogSource | undefined {
  const covering = entry.sources.filter((source) =>
    sourceCoversTime(source, request),
  );
  for (const candidates of [covering, entry.sources]) {
    for (const type of priority) {
      const matches = candidates.filter((source) => source.type === type);
      if (matches.length) {
        return latestPeriod(matches);
      }
    }
  }
  return undefined;
}

/** Among same-type sources, the one whose fixed period ends last; open-ended sources win. */
function latestPeriod(sources: CatalogSource[]): CatalogSource {
  const end = (source: CatalogSource) =>
    source.temporal?.mode === "fixed" && source.temporal.end
      ? Date.parse(source.temporal.end)
      : Infinity;
  return sources.reduce((best, source) =>
    end(source) > end(best) ? source : best,
  );
}

function sourceVariables(source: CatalogSource): string[] {
  if (source.type !== "zarr") {
    return [];
  }
  if (source.variables.kind === "scalar") {
    return [source.variables.value];
  }
  if (source.variables.derivation) {
    return [
      source.variables.derivation.direction_variable,
      source.variables.derivation.magnitude_variable,
    ];
  }
  return [source.variables.u, source.variables.v].filter(
    (value): value is string => !!value,
  );
}

export function findCatalogEntries(
  selector: CatalogEntrySelector,
  data: Catalog = catalog,
): CatalogEntry[] {
  return data.layers.filter((entry) => {
    if (selector.category && entry.category !== selector.category) {
      return false;
    }
    return entry.sources.some((source) => {
      if (selector.sourceType && source.type !== selector.sourceType) {
        return false;
      }
      if (
        selector.provider &&
        source.provenance?.provider !== selector.provider
      ) {
        return false;
      }
      if (
        selector.variableId &&
        !sourceVariables(source).includes(selector.variableId)
      ) {
        return false;
      }
      return (
        !selector.identifiers ||
        Object.entries(selector.identifiers).every(
          ([key, value]) => source.provenance?.identifiers?.[key] === value,
        )
      );
    });
  });
}

function searchableText(
  entry: CatalogEntry,
  locale: string,
  defaultLocale: string,
): string {
  const sourceText = entry.sources.flatMap((source) => [
    source.id,
    source.type,
    resolveLocalizedText(source.title, locale, defaultLocale),
    source.provenance?.provider,
    ...Object.entries(source.provenance?.identifiers ?? {}).flat(),
    source.temporal?.cadence,
    source.temporal?.mode,
    ...(source.type === "zarr" ? sourceVariables(source) : []),
    ...(source.type === "wmts" ? [source.layer] : []),
  ]);
  return [
    entry.id,
    resolveLocalizedText(entry.title, locale, defaultLocale),
    resolveLocalizedText(entry.description, locale, defaultLocale),
    entry.category,
    ...(entry.aliases ?? []),
    ...(entry.tags ?? []),
    ...sourceText,
  ]
    .filter(Boolean)
    .join(" ")
    .toLocaleLowerCase(locale);
}

export function searchCatalog(
  query: string,
  options: CatalogSearchOptions = {},
  data: Catalog = catalog,
): CatalogEntry[] {
  const locale = options.locale ?? data.defaultLocale;
  const terms = query
    .trim()
    .toLocaleLowerCase(locale)
    .split(/\s+/)
    .filter(Boolean);
  return findCatalogEntries(options, data)
    .map((entry, index) => {
      const text = searchableText(entry, locale, data.defaultLocale);
      if (!terms.every((term) => text.includes(term))) {
        return null;
      }
      const title = resolveLocalizedText(
        entry.title,
        locale,
        data.defaultLocale,
      ).toLocaleLowerCase(locale);
      const aliases = (entry.aliases ?? []).map((alias) =>
        alias.toLocaleLowerCase(locale),
      );
      const score = terms.reduce(
        (total, term) =>
          total +
          (title === term
            ? 100
            : aliases.includes(term)
              ? 50
              : title.includes(term)
                ? 20
                : 1),
        0,
      );
      return { entry, score, index };
    })
    .filter(
      (item): item is { entry: CatalogEntry; score: number; index: number } =>
        !!item,
    )
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(({ entry }) => entry);
}

export function formatTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(
    d.getUTCDate(),
  )} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

export function formatVertical(
  v: number,
  label: string,
  units?: string,
): string {
  const unit = units?.trim();
  if (label === "pressure") {
    return `${Math.round(v)} ${unit || "hPa"}`;
  }
  if (unit && unit !== "m") {
    return `${Number(v.toPrecision(5))} ${unit}`;
  }
  if (v < 10) {
    return `${v.toFixed(2)} m`;
  }
  if (v < 100) {
    return `${v.toFixed(1)} m`;
  }
  return `${Math.round(v)} m`;
}

export { CATALOG_URL, compareVersions, loadCatalog } from "./remote";
export type {
  LoadCatalogOptions,
  LoadedCatalog,
  PublishedCatalog,
} from "./remote";

/**
 * Geographic extent of an entry: west, south, east, north, from its GeoVideo
 * archive, else from a single GeoVideo artifact (often a regional event).
 * Undefined when no GeoVideo source declares one.
 */
export function entryBounds(entry: CatalogEntry): CatalogBounds | undefined {
  const sources = entry.sources.filter(
    (source): source is CatalogGeoVideoSource | CatalogGeoVideoArchiveSource =>
      source.type === "geovideo" && !!source.bounds,
  );
  return (sources.find((s) => s.indexUrl) ?? sources[0])?.bounds;
}
