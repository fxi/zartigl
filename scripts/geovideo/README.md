# GeoVideo renderer

GeoVideo turns a scalar catalog layer into an equirectangular, streamable MP4
plus a spatial/temporal JSON manifest. GeoVideo stores quantized values in H.264
luminance and keeps a static validity mask in a separate lossless PNG. The
browser applies palette and scalar styling in WebGL.

GeoVideo configurations do not duplicate scalar style. Palette, color domain,
log scale, and vibrance resolve from the catalog entry; units resolve from the
underlying Zarr variable. For Copernicus entries those catalog defaults come
from the provider's default WMTS JSON legend. `--dry-run` prints the resolved
style.

Published manifests use GeoVideo schema version 3. Their provenance records the
catalog entry UUID, the input source UUID, provider/native identifiers, source
variable IDs, and generation timestamp. Catalog aliases and translated labels
are intentionally absent from artifact identity.

```bash
uv run scripts/geovideo/render.py scripts/geovideo/examples/sst-anomaly.json --dry-run
uv run scripts/geovideo/render.py scripts/geovideo/examples/sst-anomaly.json
uv run scripts/geovideo/render.py scripts/geovideo/examples/sst-anomaly.json --upload
uv run scripts/geovideo/render.py scripts/geovideo/examples/sst-anomaly.json --upload-only
```

The Arctic sea-ice example covers the full currently available daily timeline
(`2022-06-01` through `2026-08-27`) in an 80-second polar animation:

```bash
uv run scripts/geovideo/render.py scripts/geovideo/examples/sea-ice-thickness-arctic.json --dry-run
uv run scripts/geovideo/render.py scripts/geovideo/examples/sea-ice-thickness-arctic.json --upload
```

The Baltic bottom-oxygen example selects every exact monthly mean from September
1993 through September 2025 and records those timestamps as a discrete
`sample-sequence` timeline:

```bash
uv run scripts/geovideo/render.py scripts/geovideo/examples/baltic-bottom-oxygen-monthly.json --dry-run
uv run scripts/geovideo/render.py scripts/geovideo/examples/baltic-bottom-oxygen-monthly.json --upload
```

Its `sampling.kind: "monthly"` configuration requires `dateStart`, `dateEnd`,
and a positive integer `framesPerSample`. This profile repeats each real monthly
field for two frames at 24 fps: 12 months per second and about 32 seconds total.
Missing or duplicate months abort the render instead of inventing dates or
interpolating values. The reusable `annual-month` mode remains available for
one exact calendar month per year.

`ffmpeg` must be available in `PATH`. Upload reads S3 credentials from `.env`;
credentials are never written to the artifact. Public endpoint and bucket
defaults come from `.env.demo`. Override `upload.publicBaseUrl` for a CDN or a
virtual-hosted bucket URL.

GeoVideo duration is not limited to 30 seconds. Longer videos increase render
time and artifact size linearly; the current Arctic profile produces 1,920
frames at 24 fps and may reach roughly 160 MB at the 16 Mbit/s bitrate ceiling.
The renderer keeps one static validity mask for the whole animation, so pixels
whose validity changes over time are conservatively excluded.

The production scalar profile defaults to CRF 12 and a 16 Mbit/s ceiling. Both
are part of the immutable artifact configuration; generated media is decoded
and sampled against the input codes, and publication is refused unless its
recorded field-error budget passes (p99 at most eight codes and maximum at most
16). This field budget is separate from the stricter two-code browser criterion
for stable ramps.

The VBV buffer is one second at `output.maxBitrate`: a larger one would raise
the declared H.264 level (48M stays at 4.1, 96M at 5.0), and published media
must be High profile at level 5.0 at most. When a render fails the
field-error budget, it is re-encoded from the frames already computed (the
source is not read again, but `frames.rgb` holds every raw frame meanwhile)
along a fixed ladder: the configured encoding, its ceiling doubled up to 96M,
then CRF lowered by two and four at that ceiling, and last CRF 1, never
lossless CRF 0. The last step costs nothing to chunks that pass before it.

A field noisy enough to keep isolated spikes whatever the encoding may loosen
its maximum (never the p99) in `archive.json` with
`"validation": {"maxAbsoluteCodeError": 48}` (at most 64). The budget only
decides publication, so it stays out of the chunk key; `report.json` records
the limits a chunk was validated against. Upward velocity at 266 m and 1942 m
is the case: p99 4–8 and mean below 2, but a maximum of 18–40 even at CRF 1
at the 96M ceiling, which CRF 1 (about 130 Mbit/s asked) exceeds, so the
outcome varied between machines.
Headroom comes before a lower CRF, which asks for more bits than a ceiling
allows and can starve the encoder on a hard frame. `report.json` records the
encoding used and the failed attempts under `encoding`; the ladder does not
change the chunk key.

Set `output.tune: "psnr"` for archives: it disables x264's psychovisual
tuning, which trades numeric fidelity for perceived quality. Exact daily SST
anomaly fields failed the budget (max 17–20) at CRF 10–12 whatever the
ceiling, because the former fixed 16M VBV buffer starved low CRF; CRF 8 with a 48M ceiling
and `tune: psnr` passes with margin (max ≈ 11) at about 6 MB per month.
Mixed layer depth and primary swell period are busier still: at 48M they fail
(max 18–28) whatever the CRF, and pass with a 96M ceiling (max ≈ 10, about
12 MB per month of daily frames). That ceiling raises the declared H.264 level
from 4.1 to 5.0, which current phones and desktops decode in hardware.

`report.json` also records source extrema and counts outside the provider
display domain. Those values follow the provider's declared clamp semantics;
GeoVideo reports them without inventing a scientific correction.

Single artifacts referenced by `manifestUrl` are not checked against later
catalog changes: after changing `defaults.raster.colorDomain` for such an
entry, re-render, re-upload, and update `manifestUrl` by hand. Archive sources
(below) detect and repair this drift themselves.

For a cheap end-to-end check, copy the example, lower its resolution/duration,
and pass `--max-frames 2`. `--max-frames` is intentionally a smoke-test option:
the resulting shortened media retains the requested timeline in its manifest
and must not be published as a production artifact.

## Scalar-luma calibration

`calibrate.py` generates a deterministic scalar value video, round-trips it
through the production H.264 settings, and reports code stability and error:

```bash
npm run geovideo:calibrate
```

Outputs are written below `artifacts/geovideo-calibration/` and are ignored by
Git. These statistics cover FFmpeg decoding; browser canvas/WebGL calibration is
still required before adopting scalar-encoded video as a public format.

Browsers with WebCodecs decode scalar artifacts in decode order
(`GeoVideoCodecScalarSource`): playback feeds one sample per step instead of
seeking, which redecodes from the previous keyframe each time. Others seek a
video element. Both give the same pixels.

GeoVideo is a visualization transport. Point clicks, time series, and depth
profiles always query the catalog's authoritative Zarr store; decoded video
values are never exposed as scientific samples. Vector layers remain Zarr-only.
The lossless static mask is the intersection of validity over all encoded
frames. Pixels whose validity changes are conservatively hidden for the whole
animation, and their count is recorded as `maskValidation.varyingPixelsExcluded`
in `report.json`.

Use `--crf`, `--max-bitrate`, `--frames`, `--width`, and `--height` to compare
profiles. The defaults exercise the current production dimensions and codec
settings; for example:

```bash
uv run scripts/geovideo/calibrate.py --frames 12 --crf 12 --max-bitrate 16M
```

Then exercise the production video → WebGL path through readback:

```bash
uv run scripts/geovideo/browser_calibrate.py
```

The harness checks at least 128 stable ramp levels, a maximum stable-ramp error
of two codes, no temporal flicker, and an exact canvas/WebGL upload round trip.
Run the HTML harness manually against the same artifact in Safari and Firefox
before publishing a scalar-luma catalog artifact.

## Vector-luma GeoVideo

`render_vector.py` turns a vector catalog entry (u/v or direction/magnitude)
into a `vector-luma` artifact. Each native time step becomes one H.264 frame
(High profile, level 4.1, decodable in hardware on desktop, iOS Safari and
Android). u and v are block-averaged (`output.factor`), mapped with a sqrt
transfer to limited-range codes 16–235 and written straight into luma, u rows
above v rows. The browser decodes one frame per time step through
`GeoVideoVectorSource` (no continuous playback) and feeds the regular particle
renderer with a fixed `valueDomain`.

```bash
uv run scripts/geovideo/render_vector.py scripts/geovideo/examples/swell-2026-08-09.json --dry-run
uv run scripts/geovideo/render_vector.py scripts/geovideo/examples/swell-2026-08-09.json --upload
```

Configuration (see `examples/*-2026-08-09.json`):

- `dateStart`/`dateEnd`: fixed period; `step` (`PTnH`/`PnD`) subsamples the
  native cadence.
- `output.factor` (block size), `crf` (14), `gop` (12), `fps` (4), `transfer`
  (`sqrt`).
- `output.domainPercentile` (99.9 by default): percentile of |u|,|v| used as
  `valueDomain`. Use 100 when rare extremes are the subject, such as a cyclone
  eye (`examples/surface-wind-chido-2024-12.json`).
- `bounds` (optional): regional crop `[west, south, east, north]`, read at
  native resolution with `factor: 1`.

Rendering validates decoded codes against the expected ones (p99 error budget)
before writing the manifest; `--upload` requires the bucket CORS rule to exist
and never rewrites it.

A catalog entry may list several GeoVideo sources, each with
`temporal.mode: "fixed"` and its `start`/`end`. An archive (`source:
"geovideo"`, `"auto"`, or its id) spans every sample of its chunks, listed by
the index (`times`): a date shows the chunk holding it, and a date between or
beyond chunks snaps to the nearest sample. No date switches to Zarr. A
regional artifact shows only when referenced by source id, as the story does
for Chido. Point queries always use Zarr.

`vector_lab.py` measures codec losses and exports the side-by-side browser lab
(`npm run dev:geovideo-vector`).

## Incremental archive

`archive.py` maintains GeoVideo for whole time windows as immutable,
calendar-aligned chunks plus one mutable index per archive source. It reuses
both renderers and their validation; nothing is published unless it passes.

```bash
npm run geovideo:plan                       # required, present, and pending chunks
npm run geovideo:progress                   # published/required chunks per incomplete archive
npm run geovideo:run -- --budget 90m        # render, publish, and index pending chunks
npm run geovideo:run -- --jobs 4 --budget 20h     # parallel workers share the CPUs
npm run geovideo:run -- --source <uuid> --max-chunks 1
uv run scripts/geovideo/archive.py domain --source <uuid>   # suggest a vector valueDomain
npm run test:geovideo
```

Policies live in `archive.json`, keyed by an archive `sourceId`:

- `windows`: any of `{ "full": true }`, `{ "rolling": "P60D" }`,
  `{ "start": … }` (up to now), or `{ "start": …, "end": … }`. A window
  selects every calendar chunk it touches, and a chunk holds all source
  timestamps of its period up to now, so "ten days in March 2025" publishes
  March 2025. Forecast steps are excluded, except on a source whose
  `temporal.mode` is `fixed`: its record is complete, so future dates (climate
  projections) are archived and never re-encoded as provisional. Timestamps before the start a
  Copernicus producer declares (STAC `validStartDate`) are dropped first: a
  store axis can precede its data, such as the NRT wind product, empty before
  2024-06-13. An unreadable STAC fails the archive instead.
- `chunk`: optional; by default live sources use monthly chunks (a growing
  chunk is re-rendered at each new timestamp) and final historical data uses
  monthly (hourly), yearly (daily), or decade (monthly) chunks.
- `output.threads`: optional x264 threads; by default `run --jobs N` gives each
  worker `cpu_count / N`. Threads never change a chunk key.
- `step` (`PTnH`/`PnD`, anchored to the epoch), `bounds`, `output`, and
  scalar `framesPerSample`. Scalar size defaults to the native grid within
  2048×1024. Vector archives pin `output.valueDomain` so particle speeds and
  colors stay continuous across chunks.
- `revisionHorizon`: defaults to `P10D` for non-historical sources. Chunks
  whose last sample is that recent carry a daily stamp and are re-rendered until
  they settle.
- `depths`: levels rendered besides the surface, as `archive.py depths
  --source <uuid>` prints them: the vertical coordinate's `name`, `units`,
  CF `positive`, the exact native `surface` level, and the exact native
  `values` below it. `depth_levels` picks up to ten
  levels, the surface then geometrically deeper to the deepest one (dense near
  the surface). Each level is a sub-archive with its own schema-1 index and
  chunks under `<prefix>/depths/<id>/`, `id` a hash of the coordinate identity
  and value; the level enters only that sub-archive's chunk key, so surface
  keys never change. The surface index lists the levels with a playable chunk
  under `depths`, and the surface level itself as `surface` (older runtimes
  ignore both): zartigl offers these levels as the GeoVideo depth axis, a
  requested depth showing the nearest one and playing on, each level with
  its own timeline (`axesChange` tells the host); with `surface` but no
  depths yet, the surface level is shown locked (`getDepthMeta().locked`).
  A run renders surface chunks
  first; a depth that fails pauses only its own queue. A store whose
  coordinate no longer holds a recorded value fails rather than render another
  level under the same key.

A chunk key hashes the encoding profile (store URL including the dataset
version, variables, color domain or vector settings, bounds, output) and the
exact timestamps. Palette, its reversal, vibrance and alpha fades are excluded
because the browser applies them; zartigl takes the palette from catalog
defaults. `logScale` is not a pure style for scalars: a log-scaled entry is
encoded with the `log10-1p9` transfer (codes at `log10(1 + 9t)`, the curve
the display applies), which gives its low end, where such fields keep most of
their values, far more codes. The transfer enters the key only when it is not
linear, so linear archives keep their keys. A key already in the
index is never rendered again; a changed key re-renders its period, which also
repairs drift after a catalog or upstream change.

Objects live under `geovideo/<entryId>/<sourceId>/<key>/` with
`geovideo/<entryId>/<sourceId>/index.json` beside them. Chunks are uploaded
before the index (short cache lifetime) is rewritten; a replaced chunk is
deleted one day later so cached indexes stay valid. Each index chunk lists
its encoded samples (`times`), from which the browser builds the archive's
timeline; a run first fills them for chunks indexed before, from their
manifests, even when the upstream store cannot be read. Runs are round-robin
across archives, newest chunk first, and stop starting chunks when the budget
is spent; the next run resumes. With `--jobs`, workers render and upload in
parallel while the main process alone rewrites each index. A dropped
connection to a store or the bucket retries the chunk after 30 s, then 60 s.
A chunk that still fails is counted (`network`, `no-data`, `budget`, `other`)
and its queue goes on with the next chunk; three failures in a row pause that
queue for the run. The run ends with a table per queue (published, failed,
pending, first error), also written to the GitHub job summary, and fails only
when an archive could not be prepared or when failed chunks exceed both
`--max-failures` (3) and `--max-failure-rate` (5 %) of those attempted.
`archive.py depths` leaves out levels without data (a store's deepest native
level can be empty, such as currents at 5728 m).

To serve an archive, add a GeoVideo source with `indexUrl` (and no
`manifestUrl`) to the catalog entry once its index exists. zartigl expands it
to one fixed-period source per chunk; times between or outside chunks, depths
below the surface, and point queries use Zarr. `validate_catalog.py` requires
every catalog `indexUrl` source to have an `archive.json` policy.

`.github/workflows/geovideo.yml` runs the archive daily and on demand on the
`[self-hosted, bigproc]` runner (ffmpeg with libx264, uv, Node). It needs the
`S3_KEY` and `S3_SECRET` repository secrets; endpoint and bucket come from
`.env.demo`.
