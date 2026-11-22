# zartigl

Cloud-native ocean and climate data on a MapLibre map: a browser runtime, a
curated catalog, and a pipeline that pre-renders long timelines as streamable
video.

[![Demo](https://img.shields.io/badge/demo-live-blue)](https://fxi.io/zartigl/)
[![Story](https://img.shields.io/badge/story-explore-8b5cf6)](https://fxi.io/zartigl/story/)

Zartigl started as a MapLibre plugin that renders scalar rasters and vector
particle fields straight from multidimensional Zarr stores, without a tile
server. It now also maintains the data side that makes those layers fast and
reproducible: a provider-neutral catalog of Copernicus Marine products, and
GeoVideo archives that turn years of daily or hourly fields into chunked H.264
videos played back continuously in the browser. It is aimed at expert
workflows where time, depth or pressure level, point inspection, and
reproducible map state matter as much as the visual layer, and it powers the
ARCO layers of [MapX](https://app.mapx.org).

## What Is In This Repository

| Part | Location | Role |
| --- | --- | --- |
| Runtime library | `src/lib/` | `@fxi/zartigl`: the `Zartigl` facade, Zarr/WMTS/GeoVideo layers, shaders, particle simulation, point queries |
| Catalog | `src/catalog/`, `scripts/catalog_builder/` | `@fxi/zartigl/catalog` presets and the tools that discover, describe, and validate entries |
| GeoVideo pipeline | `scripts/geovideo/`, `.github/workflows/geovideo.yml` | Single renders and incremental archives published to S3, rendered daily on a self-hosted runner |
| Demos | `src/explorer/`, `src/demo-story/`, `src/cube/` | Catalog explorer, narrative story and the GODAS thermocline data-cube, deployed to GitHub Pages |
| MapX integration | `src/mapx/` | Widget and standalone snippet generation for reproducible MapX views |

## Features

- Browser-side Zarr v2 access with chunk-aware loading and LRU caching
- Scalar raster rendering with palettes, opacity, log scale, and value inspection
- Vector rendering with GPU particle advection and optional raster magnitude display
- Time and vertical-dimension controls for depth, elevation, level, or pressure-like axes
- Point queries for time series and vertical profiles when a point-series store is available
- UUID-addressed catalog entries with independently selectable Zarr, WMTS, and GeoVideo sources
- MapLibre custom layer integration, including Mercator and globe rendering paths
- Pre-rendered scalar and vector GeoVideo with true polar globe draping and portable masks
- GeoVideo archives split into calendar chunks, with the next chunk preloaded so
  playback runs across the whole record without gaps
- No server component required for public CORS-enabled stores

## Quick Start

```bash
npm install @fxi/zartigl maplibre-gl
```

Its dependencies `numcodecs` and `pako` stay imports for the host's bundler.
A bundler that ignores package `exports`, such as webpack 4, aliases
`numcodecs/blosc$` to `numcodecs/dist/blosc.js` (as MapX does).

```ts
import maplibregl from "maplibre-gl";
import { Zartigl } from "@fxi/zartigl";
import { catalog, searchCatalog } from "@fxi/zartigl/catalog";

const map = new maplibregl.Map({
  container: "map",
  style: "https://demotiles.maplibre.org/style.json",
  center: [0, 20],
  zoom: 2,
});

const currents = searchCatalog("ocean-current-velocity")[0];
const z = new Zartigl({
  id: "zarr-layer",
  map,
  catalog,
  layer: currents.id,
  source: "auto",
  // Optional: expose only the month ending at the latest available timestamp.
  timeRange: { trailing: "P1M" },
  time: new Date("2025-01-01T00:00:00Z"),
  depth: 0,
  style: { palette: "rdylbu", raster: { opacity: 0.9 } },
  geoVideo: { autoplay: false, loop: true, stepsPerSecond: 4 },
});

z.on("status", (status) => console.log(status.phase));
await z.init();
```

Use `await z.update({ ... })` to change any subset of the active configuration.
Pass `layer` and `source` together when both should switch atomically.

`source` takes a source id or a preference:

- `"geovideo"`: fast; its archive's whole timeline, at the surface and at the
  depth levels the archive publishes (about ten, dense near the surface).
- `"zarr"`: all native dates and depths; heavier on the client, for analysis.
- `"auto"`: the entry's default mode, GeoVideo when it has one. No date or
  depth ever switches sources: a date outside the archive snaps to its nearest
  sample, a depth to the nearest published level. A field whose depths are not
  published yet shows its surface, with `getDepthMeta().locked`. WMTS only
  when the entry has neither.
- `"wmts"`: rendered by the server, palette and legend included; no
  particles, and the layer style has no effect.

`init()` and layer/source updates resolve after consolidated metadata and coordinate axes have loaded. Metadata getters are therefore authoritative afterward, including exact values for irregular time axes.

The root import does not bundle the catalog presets. Import catalog data from `@fxi/zartigl/catalog` only when you want the built-in catalog.

## Layer style

A layer style has the same shape everywhere: catalog `defaults`, the
`Zartigl` `style` option and `update({ style })`, story views, projversor,
the MapX `ArcoMapLegend` and the snippets the demo exports.

```jsonc
{
  "palette": "thermal",
  "reversePalette": false,
  "renderMode": "particles", // or "raster", "raster+particles"
  "particles": {
    "density": 0.03,
    "speed": 1,
    "fade": 0.7,
    "grade": "vibrant",
    "backdrop": { "enabled": true, "color": "#000000", "opacity": 0.3 }
  },
  "raster": {
    "opacity": 0.9, "logScale": false, "vibrance": 0.2, "colorDomain": null,
    "alphaFadeLow": 0, "alphaFadeHigh": 0, "alphaFadeCurve": "linear"
  }
}
```

`reversePalette` runs the palette from its last color to its first, for the
raster and the particles.

`raster.alphaFadeLow` and `alphaFadeHigh` make the ends of the color range
transparent, with any palette. Each is a fraction of the range as displayed
(the color domain, after log scale): `alphaFadeLow: 0.25` fades the lowest
quarter in from transparent, `alphaFadeHigh: 0.5` fades the upper half out,
and values beyond the domain take its transparent ends. A field that is
mostly zero, such as fire radiative power or coral heat stress, then shows
only where something happens. `alphaFadeCurve` shapes both fades, with the
curves of `logScale`: `"linear"`, `"log"` (`log10(1 + 9x)`, rises fast) or
`"exp"` (its inverse, stays faint longer, which also hides codec noise at the
ends of a GeoVideo). The fade is part of the color ramp
(`resolveColorRamp(palette, { reverse, alphaFade })`), so Zarr, GeoVideo,
projversor and legends show the same transparency. Neither key changes how
GeoVideo archives are encoded, so restyling never re-renders them.

`heat-alert`, which faded low values in through transparent palette stops, is
deprecated: `migrateLegacyStyle` reads it as `heat` with `alphaFadeLow: 0.25`
(the closest fit of its alpha), wherever a style enters, so old catalogs,
share links and story views keep working. `getPalettes()` leaves deprecated
palettes out of pickers.

`particles.grade` is `"off"`, `"vibrant"`, or a tuned vibrant grade
`{ exposure, contrast, saturation, highlights }`; it is replaced as a whole.

`particles.backdrop` paints a flat color under the particle trails, on the
valid cells of the field only (the ocean, not the land), so particles stay
readable over a light basemap. It is off by default; an object is on unless
`enabled` is false, and its keys left out take the defaults (`color:
"#000000"`, `#rgb` or `#rrggbb`; `opacity: 0.5`). Like the grade, it is
replaced as a whole. `source: "field"` fills those cells with the field's own
colors through the palette instead of `color`, so the trails float over a
faint map of it (a renderer coloring particles by another field, as
projversor's tint, draws that one).

`particles.speedShade` (0–1, default 0.7) is how much slow particles darken
when they are colored by another field than their speed: 0 keeps every trail
at full brightness. Colored by speed, as zartigl draws them, it is ignored.

`ocean-pastel` is a hand-tuned rainbow of nearly even lightness, mid blue to
salmon through mint and pale yellow, for particles colored by temperature.

Keys merge one by one: engine defaults (`LAYER_STYLE_DEFAULTS`), then the
catalog entry `defaults`, then the engine's own layer style, then the view.
From `@fxi/zartigl/catalog`: `resolveEntryStyle(entry, ...styles)` gives the
style a layer is drawn with, `mergeStyles` patches an override,
`diffStyle` keeps what differs from a resolved style, and `parseLayerStyle`
validates, with the path of the offending key. `z.getStyle()` returns the
style drawn, `z.getStyleOverride()` the override.

The view style is an override that replaces the previous one:
`update({ style })` and projversor `apply({ style })` return every style key
to the layer's own, then apply it (`{}` clears it). Without `style`, the
override stays, across layers too. Scalar layers take no `particles` and only
the `"raster"` render mode.

`particles.speed` is always the particle speed; playback speed lives
elsewhere (`geoVideo.stepsPerSecond`, or a projversor view `playback.speed`).
In projversor, playback also scales the particles by `particleSpeedFactor`:
0.325 at 1×, 1 at 5×.

`settings` carries engine tuning only (`particleState`,
`rgba8MaxParticleZoom`). Flat style keys in it (`particleDensity`,
`opacity`, `colorGrade`…) are deprecated until 1.0: they patch the style
override, `style` winning, with one warning per key
(`splitLegacySettings`, `LEGACY_STYLE_SETTINGS`). A custom palette ramp
stays a setting.

### Palettes

zartigl owns the named palettes (`src/lib/palettes.json`); MapX, projversor
and other apps list and draw them through the engine instead of keeping
their own copies:

- `getPalettes({ tags, excludeTags, includeDeprecated })` lists them for a
  picker. Tags give the kind (`sequential`, `diverging`, `cyclic`,
  `rainbow`, `isoluminant`, `monochrome`), the family (`cet`) and uses
  (`temperature`, `direction`…).
- `resolveColorRamp(palette, { reverse, alphaFade })` gives the stops,
  `rampBytes(palette, { size, reverse, alphaFade })` the RGBA bytes the WebGL
  texture uses (no DOM needed), and `rampCss(palette, { direction })` a CSS
  gradient for legends.

Palette ids are stable: saved styles, share links and story views store
them. Retire a palette with the `deprecated` tag, which keeps it resolvable
but out of pickers.

Hand-written palettes (cmocean, ColorBrewer, viridis…) are edited in place.
Generated ones, the [colorcet](https://colorcet.com) maps (`cet-*`, CC BY 4.0,
Peter Kovesi) and turbo (Google, Apache 2.0), are listed in
`scripts/palettes/manifest.json` and carry a `source`. `npm run
palettes:build` reduces each map to the fewest evenly spaced stops that stay
within ΔE2000 ≤ 1 of its 256 source colors, and `npm run palettes:check`
fails when `palettes.json` is out of date.

## Demo

The production demo is the default Vite app and is published at
[`fxi.io/zartigl`](https://fxi.io/zartigl/).

The narrative story combines Arctic sea ice, ENSO, and Cyclone Chido in a
scene-based experience at [`fxi.io/zartigl/story`](https://fxi.io/zartigl/story/).
It is built from the same repository so that its catalog, runtime, and Zartigl
version remain synchronized with the technical demo.

```bash
npm install
npm run dev
```

Build the same app that the public demo publishes:

```bash
npm run build:prod
```

Run or build the story locally:

```bash
npm run dev:story
npm run build:story
```

The Pacific Thermocline Data-Cube (`src/cube/`) explores the monthly GODAS
ocean temperature of the equatorial Pacific (120° E–80° W, 14.5° S–15° N,
0–300 m) since 1980 as an interactive cube, at
[`fxi.io/zartigl/cube`](https://fxi.io/zartigl/cube/). It provides:
- slice planes and 2D sections;
- the 20 °C isotherm;
- a Niño 3.4 timeline.

It reads five-year blocks of the catalog entry's point-series store, about
42 MB each. `#t=YYYY-MM` opens a month.

```bash
npm run dev:cube
npm run build:cube
```

The demos read the built-in catalog, which points to public browser-accessible Zarr, WMTS, and GeoVideo sources. No local data download is needed; data is fetched directly from the selected source.

## Public API

The main entry point is the catalog-backed `Zartigl` facade:

```ts
const time = z.getTimeMeta();
const depth = z.getDepthMeta();
const legend = z.getLegend();

z.on("loaded", (meta) => {
  console.log(meta.min, meta.max, meta.unit);
});

z.on("status", (status) => {
  // metadata → fetching → rendering → ready, or blocked/error
  console.log(status.phase);
});

// GeoVideo uses native media playback and reports scientific time updates.
z.on("timeChange", (time) => console.log(new Date(time)));
z.on("playbackChange", (playing) => console.log({ playing }));
// Speed in time steps per second means the same on every artifact.
await z.update({ geoVideo: { stepsPerSecond: 16, loop: false } });

// Embedding applications can stop rendering and abort field requests while
// retaining the latest requested time/depth for one reload on resume.
z.suspend();
await z.update({ time: new Date("2025-02-01T00:00:00Z") });
z.resume();

const series = await z.queryTimeSeries({
  longitude: 7.4,
  latitude: 46.9,
  depth: 0,
  maxPoints: 256,
});
```

New layers initially select the latest advertised timestamp that is not in the
future. Forecast timestamps remain available through `getTimeMeta().values`.
Missing remote chunks are interpreted as Zarr fill data. A wholly unavailable
frame is not cached, so selecting it again can recover after an upstream store
finishes publishing it; a renderable sparse frame is cached normally.

`VectorLayer`, `ScalarLayer`, `GeoVideoLayer`, and `ZarrSource` remain exported for advanced use cases that need direct control over renderer internals. Ordinary MapLibre integrations should prefer `Zartigl`.

### Entries without MapLibre

Three entries need no MapLibre (`maplibre-gl` is an optional peer):

- `@fxi/zartigl/engine`: GeoVideo manifests, indexes, decoders and archive
  timelines, palettes and color ramps, color grade, backdrop and trail fade,
  WebGL helpers and the shared GLSL chunks as strings (`VIBRANCE_GLSL`,
  `COLOR_GRADE_GLSL`, `RANDOM_GLSL`).
- `@fxi/zartigl/catalog`: the built-in catalog, named palettes and styles.

The story runtime moved to its own package,
[`@fxi/story`](https://github.com/fxi/story): `@fxi/zartigl/story` is gone.
The story demo below is built on it, with a MapLibre adapter.

[projversor](https://github.com/fxi/projversor) (`@fxi/projversor`), the
renderer of GeoVideo archives on a sphere that morphs between world
projections, is built on these entries in its own repository, with its demos.
zartigl never imports it. It replaces the former `@fxi/zartigl/projversor`
entry: the same names are exported by `@fxi/projversor/zartigl`.

## Alternatives And Project Fit

Zartigl overlaps with several useful projects. The goal is not to replace them, but to cover a specific cloud-native geoscience workflow: public Zarr stores and compatible WMTS/GeoVideo sources, MapLibre integration, animated vector particles, scalar rasters, time/depth controls, point inspection, and reproducible widget configuration without a dedicated tile server.

The table below is a fit matrix based on documented project scope. "Not specified" means the feature is not a stated focus in the referenced project, not that it is impossible.

| Project | Best fit | Zarr raster | Vector particles | Time/depth UI | Query API | Polar/globe rendering | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| zartigl | MapX-ready cloud geoscience layers | Yes, Zarr v2 | Yes | Built in | Time series and vertical profiles when a point-series store is available | MapLibre globe/ECEF path for lon/lat scalar and vector layers, including over-pole views | Provider-neutral catalog, selectable sources, MapX snippet generation |
| [Copernicus Marine MyOcean Pro](https://data.marine.copernicus.eu/viewer/expert) | Copernicus end-user exploration | Service-managed | Product-dependent | Application UI | Product UI, not a reusable library API | Service-managed | Reference viewer, not a MapLibre/WebGL library to embed in MapX |
| [@carbonplan/zarr-layer](https://github.com/carbonplan/zarr-layer) | General Zarr raster layers for MapLibre/Mapbox | Yes, Zarr v2/v3 | No, raster-focused | Selector API | GeoJSON queries | Full polar coverage documented for MapLibre with suitable untiled datasets | Strong closest alternative for raster Zarr; supports custom stores, CRS reprojection, custom fragment shaders |
| [@carbonplan/maps](https://github.com/carbonplan/maps) | React maps for prepared multidimensional rasters | Yes, prepared Zarr pyramids | No | React selector workflow | Not its main focus | Web Mercator-focused | Higher-level React framework; its core MapLibre path is documented as Web Mercator-only |
| [zarr-gl](https://github.com/carderne/zarr-gl) | Lightweight Zarr layer for Mapbox/MapLibre | Yes | No | Limited | Not specified | Not specified | The README now recommends using `@carbonplan/zarr-layer` instead |
| [maplibre-gl-wind](https://github.com/geoql/maplibre-gl-wind) | Wind particle layer for deck.gl/MapLibre | No | Yes | No | No | Not specified | Takes wind textures or point data, not Zarr metadata/chunks |

The closest general alternative is `@carbonplan/zarr-layer`. It has a broader documented scope for raster Zarr rendering: Zarr v2/v3, custom stores, CRS reprojection, custom fragment shaders, GeoJSON queries, and full polar coverage in MapLibre for suitable untiled datasets. If the requirement were only "draw a multidimensional Zarr raster on a MapLibre map", using or contributing to `@carbonplan/zarr-layer` would be a strong option.

Zartigl remains useful because it combines pieces that are not currently covered together by those projects:

- Provider-neutral catalog entries with native dataset/variable provenance and source-specific defaults.
- U/V vector products rendered as animated particles, with optional raster magnitude in the same layer.
- Time and vertical-axis metadata exposed as application controls.
- Depth/elevation labeling, ordering, and point inspection tuned for ocean products.
- MapLibre globe rendering for both scalar and vector fields, including polar scenes beyond the usual Web Mercator `85.0511°` latitude limit.
- GPU particle-state fallbacks for browser and hardware differences, including float, half-float, and `RGBA8` compatibility mode.
- A facade API that can generate MapX widget snippets and keep widget state reproducible.

deck.gl, Three.js, or `@carbonplan/zarr-layer` could still be useful integration targets. They would not remove the catalog identity/provenance model, time/depth metadata, vector particle simulation, point-query workflow, or MapX widget-state work that zartigl currently owns.

## Catalog Metadata

To validate the built-in catalog:

```bash
npm run catalog:validate
```

To add or update catalog entries:

```bash
uv run scripts/catalog_builder/skills/list_layers.py
uv run scripts/catalog_builder/skills/search_products.py wave
uv run scripts/catalog_builder/skills/query_dataset.py <dataset_id> --variable <scalar_id>
uv run scripts/catalog_builder/skills/validate_catalog.py
uv run scripts/catalog_builder/skills/validate_remote.py --entry <uuid-or-alias>
```

Copernicus scalar defaults are derived from the provider's WMTS JSON legend.
Use the maintained `analyze_variable.py` fallback only when upstream
visualization statistics are unavailable.

This requires Python >= 3.12, [uv](https://docs.astral.sh/uv/), and a free [Copernicus Marine](https://data.marine.copernicus.eu/register) account.

## GeoVideo

GeoVideo pre-renders an expensive scalar Zarr timeline into a short, streamable
H.264 MP4 while retaining spatial bounds, scientific dates, provenance, units,
palette, and color domain in a sidecar manifest. Version 3 transports quantized
scalar values in luminance and a static lossless mask as a separate PNG, so the
browser can apply palette and scalar styling in WebGL. It is a visualization
render source only: point queries use a separately configured Zarr point-series source when the entry provides one.

Unlike MapLibre's native four-corner video source, `GeoVideoLayer` maps an
equirectangular scalar-luma texture through zartigl's subdivided lon/lat mesh.
Globe mode therefore reaches both poles. A separate lossless image supplies the
static validity mask without doubling the video width.

### Displaying a GeoVideo

The built-in catalog includes an Arctic sea-ice thickness animation. Select the
GeoVideo source explicitly and enable autoplay when creating the `Zartigl`
instance:

```ts
import maplibregl from "maplibre-gl";
import { Zartigl } from "@fxi/zartigl";
import { catalog, searchCatalog } from "@fxi/zartigl/catalog";

const map = new maplibregl.Map({
  container: "map",
  style: "https://demotiles.maplibre.org/style.json",
  center: [-132.454826, 85.051129],
  zoom: 0.511,
});

map.setProjection({ type: "globe" });

const ice = searchCatalog("sea-ice-thickness")[0];
const video = ice.sources.find((source) => source.type === "geovideo")!;
const z = new Zartigl({
  map,
  catalog,
  layer: ice.id,
  source: video.id,
  geoVideo: {
    autoplay: true,
    loop: true,
    stepsPerSecond: 8,
  },
});

await z.init();
```

The source UUID selects the entry's published GeoVideo. Globe projection
demonstrates its polar coverage. `loop` and `stepsPerSecond` are optional
playback settings. Browsers may restrict autoplay, so embedding applications
should provide a user-gesture fallback when necessary.

### Archives

Most catalog entries carry a GeoVideo archive source: an `indexUrl` pointing to
an `index.json` that lists immutable calendar chunks (monthly, yearly, or per
decade, depending on cadence). zartigl reads the index at runtime, revalidates
it every few minutes, and expands it into one source per chunk, so newly
published chunks appear without a catalog release. Times outside the published
chunks, deeper levels, and point queries fall back to Zarr.

During playback the next chunk's manifest, media, and mask load while the
current one plays; at its end the layer swaps media in place and keeps playing,
so a whole archive plays as one continuous timeline.

Archives are produced by `scripts/geovideo/archive.py` from the policies in
[`scripts/geovideo/archive.json`](scripts/geovideo/archive.json). Every product
is archived over its full upstream time axis; only event scenes, such as the
regional Cyclone Chido archive, keep a fixed window. The
[`GeoVideo archive`](.github/workflows/geovideo.yml) workflow renders pending
chunks daily, and on demand with a longer budget, on the self-hosted `bigproc`
runner. Published chunks are never dropped from an index, so an archive keeps
periods that upstream later removes.

Follow progress against the published indexes. The command reads the upstream
time axes and the indexes with the S3 credentials in `.env`, writes nothing,
and can run while the workflow renders:

```bash
npm run geovideo:progress
#   80/500   Mediterranean Significant Wave Height
# Total 971/5347 chunks (18.2%); 32/61 archives complete
```

`npm run geovideo:plan` prints the same plan as JSON, chunk by chunk.

### Single Renders

```bash
uv run scripts/geovideo/render.py scripts/geovideo/examples/sst-anomaly.json --dry-run
uv run scripts/geovideo/render.py scripts/geovideo/examples/sst-anomaly.json
uv run scripts/geovideo/render.py scripts/geovideo/examples/sst-anomaly.json --upload
```

`render.py` (scalar) and `render_vector.py` (vector) produce one standalone
artifact from a configuration in `scripts/geovideo/examples/`, such as the
hourly Cyclone Chido wind scene used by the story. The Arctic sea-ice example is
available at
[`scripts/geovideo/examples/sea-ice-thickness-arctic.json`](scripts/geovideo/examples/sea-ice-thickness-arctic.json).

For exact scientific timelines, GeoVideo also supports discrete sample
sequences. The Baltic bottom-oxygen example shows every real monthly mean from
September 1993 through September 2025 without interpolating values; it is available
at [`scripts/geovideo/examples/baltic-bottom-oxygen-monthly.json`](scripts/geovideo/examples/baltic-bottom-oxygen-monthly.json).

Generation requires FFmpeg. Upload credentials remain in `.env`; no private
key is bundled into the demo or written to a manifest. See
[`scripts/geovideo/README.md`](scripts/geovideo/README.md) for the configuration
and smoke-test workflow.

## Dataset Scope

The built-in catalog currently focuses on Copernicus Marine products, but catalog v2 treats Zarr, WMTS, and GeoVideo as independent provider-neutral sources. Public cloud-native Zarr v2 stores can be used when their URLs and variables match the runtime contract; standalone WMTS sources load dimensions from GetCapabilities, and standalone GeoVideo sources load their manifest metadata. Live source metadata remains authoritative.

Good fits include:

- Ocean currents, Stokes drift, and wave fields
- Sea-ice drift and ice-related scalar products
- Atmospheric wind or pressure-level products
- Climate model outputs with time and vertical dimensions
- Hydrodynamic model rasters or vectors

Vector layers need either U/V component variables or a catalog derivation from direction and magnitude. Scalar layers need one numeric variable and enough coordinate metadata to locate chunks by longitude, latitude, time, and optional vertical dimension.

Catalog validation checks the JSON contract, not remote service behavior. For built-in catalog additions, use the ARCO-oriented discovery scripts first. WMTS sources must expose a compatible Web Mercator tile matrix; for polar products, prefer Zarr unless WMTS coverage is verified to reach the poles.

## How It Works

### 1. Zarr Is A Multidimensional Raster Cube

Think of a Cloud Optimized GeoTIFF extended into longitude, latitude, time, and depth or pressure. The data is split into chunks. Zartigl requests only the chunks that intersect the current viewport at the selected time and vertical coordinate, similar to a COG tile request.

### 2. Chunks Become GPU Textures

Scalar chunks are normalized into a raster texture and colorized by the selected palette. By default the color domain follows the loaded frame; scalar layers can instead set `colorDomain: [min, max]` to keep colors comparable across viewports and dates. Vector chunks are converted into a two-channel field texture, with validity carried as a mask.

For vector U/V data:

```txt
R = eastward component
G = northward component
A = valid data mask
```

### 3. Particles Are Virtual Drifters

For vector particle rendering, thousands of virtual drifters are seeded across the viewport. Every frame, the GPU samples the vector texture, moves each particle, and respawns particles that leave the valid domain.

Particle state lives in GPU textures using a ping-pong framebuffer pattern, so positions do not need to round-trip through CPU arrays each frame. Positions are stored at full float precision where the GPU supports it (falling back to 16-bit packing), which keeps trails crisp when zoomed in. Motion is zoom-compensated so a single `speed` setting yields roughly constant *visual* speed from low to high zoom.

Trail history currently remains a screen-space texture. During camera movement it is faded aggressively rather than cleared every frame, which avoids flicker while limiting displaced trail artifacts on both Mercator and globe projections. A world-aligned or reprojected trail buffer is a possible experimental direction, but globe reprojection and polar continuity require additional work.

### 4. Queries Use The Same Source Logic

Point inspection, time-series sampling, and vertical-profile sampling reuse the same Zarr metadata, coordinate lookup, chunk decoding, and cache machinery as the renderer. The query API is intentionally separate from the visual interaction layer, so applications can build their own analysis UI.

## Build And Release Checks

```bash
npm test
npm run build:prod
npm run build:lib
npm run catalog:validate
npm run test:geovideo
```

`npm run release:check` runs the main validation path before publishing.

## License

MIT. The generated `cet-*` palettes come from colorcet (Peter Kovesi, CC BY
4.0) and turbo from Google (Apache 2.0); see "Palettes".
