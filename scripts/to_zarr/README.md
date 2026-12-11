# Files → Zarr

Some reference products exist only as files (netCDF over HTTP, Atmosphere Data
Store downloads). These pipelines convert them into Zarr stores on the zartigl
bucket (`mapx-zartigl`) that look like Copernicus Marine ARCO, so the catalog,
the browser runtime and the GeoVideo archive read them like any other Zarr
source.

Layout: one directory per product, `scripts/to_zarr/<org>/<product>/`,
publishing to `zarr/<org>/<product>/<version>/` in the bucket:

```
mapx-zartigl/zarr/
  noaa/crw-dhw/v3.1/{timeChunked,geoChunked}.zarr
  noaa/godas/v2/{timeChunked,geoChunked}.zarr
  cams/global-forecast/v1/{timeChunked,geoChunked}.zarr
  cams/gfas/v1.4.2/{timeChunked,geoChunked}.zarr
```

- `<org>/<product>` mirrors the script directory, with hyphens.
- `<version>` is the upstream product version when there is one (CRW `v3.1`,
  GFAS `v1.4.2`). Otherwise it is our own layout version (`v1`), bumped only on
  a breaking store change (grid, encoding, variable names). A new version is a
  new store, never a rewrite in place.
- One store per product, holding only variables that share a grid and time axis.
- The store attributes carry the provider, source, request and licence.

`common.py` holds the shared store, append and budget helpers and the day
driver (`plan`, `run`, `sync-geo`) that each product's `convert.py` plugs into.
A day is appended whole, whatever its number of steps (`stepsPerDay`). S3
settings come from `scripts/s3_bucket.py` (`.env.demo`, `.env`, then the
environment).

```bash
npm run test:to-zarr
```

## Store contract

`contract.py` holds the rules marked ✓ as code. `common.write` refuses any
write that breaks them, before touching the store, and the workflow checks
each published store after its nightly update.

- Two consolidated Zarr v2 stores: `timeChunked.zarr` (one time step per chunk,
  for maps and GeoVideo) and `geoChunked.zarr` (long time chunks over small
  tiles, for point series). ✓ `geoChunked` holds a prefix of the same time axis.
- ✓ Dimensions `time, latitude, longitude`, or `time, depth, latitude,
  longitude` for variables with levels; latitude strictly ascending in
  −90…90, longitude strictly ascending in −180…180, with `degrees_north` and
  `degrees_east` units; depth strictly ascending from 0, in `m` with
  `positive: down`. Variables with and without levels can share a store: the
  browser offers the depth axis only for the variables that have it.
- ✓ Time is an integer in `hours since …`: the browser decodes integer arrays
  through float32, so seconds since 1981 would be off by a minute.
- ✓ The time coordinate is a single chunk, which the browser reads whole.
- ✓ Values are int16 with CF `scale_factor` and a fill value, or float32 with
  NaN for fields spanning orders of magnitude; compressed with blosc/lz4. The
  browser reads `f4`, `f8`, `i2`, `i4` and `i8`, but not `u1`.
- ✓ Each variable describes itself with `long_name` and `units` (required) and
  at most `valid_min`, `valid_max`, `flag_values`, `flag_meanings` and
  `comment`, in the units the store holds. Provider attributes never pass
  through: no `GRIB_*`, no provider `standard_name` (it names the provider's
  units, not ours). Set the attributes, never extend the provider's: xarray
  keeps a variable's attributes through arithmetic.
- ✓ The store attributes include `title`, `source`, `license` and `history`.
- Chunks that are all fill are not written; the browser treats 403/404 as
  missing.
- Objects are `public-read`, and the bucket CORS must allow Range reads.

Readers see a new day only once the consolidated metadata, written last,
lists it. Each run resumes after the last stored day.

```bash
uv run scripts/to_zarr/contract.py              # check every published product
uv run scripts/to_zarr/contract.py cams/gfas    # one product
```

## Adding a product

1. Check that no public, browser-readable Zarr already exists (Copernicus
   Marine ARCO first, see `scripts/catalog_builder/DEVELOPERS.md`).
2. Pick the bucket path before writing anything: `zarr/<org>/<product>/<version>/`,
   with the upstream version, or `v1` when the provider has none. Starting from
   a version boundary (GFAS v1.2 → v1.4.2 on 2026-01-01) keeps one version per store.
3. Download one or two real days first and look at them: dimension and
   variable names, time stamps (a daily mean may be stamped at the end of its
   window), latitude order, longitude range, units and value ranges. Check that
   int16 at the chosen scale holds the observed extremes.
4. Add `scripts/to_zarr/<org>/<product>/` with `config.json` (`prefix`,
   `start`, `stepsPerDay`, `publicationDelayDays`, store chunks), a
   `convert.py` built on `common.main` (or only a `config.json` for a CAMS
   dataset, see below), and tests that run on fixtures shaped like the real
   files. Netcdf fixtures are written before a run starts, never in worker
   threads: HDF5 is not thread-safe.
5. Run `convert.py run --local <dir> --max-days 2`, then check the local stores
   with xarray: orientation against known geography, units, timestamps.
6. Add the product to the matrix of `.github/workflows/to-zarr.yml` and any
   provider key as a repository secret. Backfill by dispatching the workflow
   with a long budget and `force-geo`, then run `contract.py` on the product.
7. Only then propose catalog entries (`scripts/catalog_builder/DEVELOPERS.md`).
8. Write `METHODOLOGY.md` next to `convert.py` (sources, processing,
   variables, limits, licence and credit) and register it in
   `scripts/catalog_builder/docs.json`: it is published as the entry's
   `documentation` ("Layer documentation" in `DEVELOPERS.md`).

Changing a store in place is limited to its metadata. Anything else (grid,
encoding, variable set, adding a variable) means a new store version, or a
deleted and rebuilt store when nothing reads it yet.

## NOAA Coral Reef Watch heat stress (`noaa/crw_dhw`)

The CRW Daily Global 5 km v3.1 products, from 2023-01-01 on: `degree_heating_week`,
`bleaching_alert_area`, `sea_surface_temperature_anomaly` and `hotspot`, in a
global grid of 7200 × 3600 cells. That is about 38 MB per day per store.

```bash
uv run scripts/to_zarr/noaa/crw_dhw/convert.py plan
uv run scripts/to_zarr/noaa/crw_dhw/convert.py run --budget 90m
uv run scripts/to_zarr/noaa/crw_dhw/convert.py sync-geo --budget 90m
# Local dry run, no credentials needed:
uv run scripts/to_zarr/noaa/crw_dhw/convert.py run --local /tmp/crw --max-days 3
npm run test:to-zarr
```

`run` stops at the first day CRW has not published yet. A day missing that is
older than `publicationDelayDays` is an error, because the time axis has no holes.
`sync-geo` appends to `geoChunked.zarr` only once it lags by
`geoSyncMinLagDays` (7), because every append rewrites all tiles of the open
time chunk. Point series can therefore trail the maps by up to a week.

The first backfill (about 1000 days) does not fit in the daily 90-minute budget.
Dispatch `.github/workflows/to-zarr.yml` (input `product: noaa/crw_dhw`) manually with a budget of `10h` (each of the two steps gets that budget, within the 24 h job limit)
and `force-geo`, and repeat until `plan` shows no pending days.

CRW data are free to use with credit: cite NOAA Coral Reef Watch
(https://coralreefwatch.noaa.gov/satellite/docs/recommendations_crw_citation.php).
The licence text travels in the store attributes.

## NCEP GODAS ocean temperature (`noaa/godas`)

The monthly GODAS potential temperature from NOAA PSL (`pottmp.<year>.nc`,
the bias-corrected files), from 1980 on: 40 levels from 5 m to 4478 m, 1° in
longitude by 1/3° in latitude, 74.5° S to 64.5° N. One store holds:
- `pottmp` (time, depth, latitude, longitude), in degC: the source is in
  Kelvin, and longitudes are rolled from 0…360 to −180…180;
- two fields derived for the upper-ocean heat content, both
  (time, latitude, longitude):
  - `t300`, the thickness-weighted mean temperature of the upper 300 m (fill
    where the water column is shallower);
  - `d20`, the depth of the 20 °C isotherm, interpolated between level
    centres.

- `pottmp_anom`, `t300_anom` and `d20_anom`, the departures of the three
  fields from their monthly climatology over the `baseline` of the config
  (1991–2020, the WMO normal CPC uses for the ONI). There is a single
  baseline: another one would only shift each calendar month by a fixed field.

The absolute fields are int16 at 0.002 °C and 0.1 m, the anomalies at
0.001 °C and 0.1 m. Months are stamped at their first day, as in the source.
These are custom GODAS departures, not the CPC pentad equatorial Pacific
departures.

The climatology (`climatology_<first>_<last>.zarr` next to the stores) is the
mean of each calendar month over the baseline years, with fill where fewer
than two thirds of them are valid. For d20 it averages the years with a
20 °C crossing only, so at the edge of the warm pool it leans toward warm
years. It is a pipeline input, outside the store contract and the catalog.
It is computed once, reading 30 year files (about 3 GB) one at a time: by
`run` before the first month of a new version (so a CI dispatch builds the
version alone), or locally with `climatology`. Once the stores exist, neither
recomputes it: a new reference needs a new store version.

PSL rewrites the file of the current year when it adds a month, about two
weeks after the month ends. `run` reads the year files from the year of the
last stored month on and appends the months each store lacks, to both stores
(`sync-geo` is a no-op). A stored month is never rewritten, so a PSL revision
of past months needs a new store version. Missing files for the current year
are expected in January; for an earlier year they are an error. A year takes
about 25 s and adds about 70 MB per store. The 1980–2026 backfill fits in a
few daily budgets, or in one dispatch with a budget of `2h`.

```bash
uv run scripts/to_zarr/noaa/godas/convert.py climatology --local /tmp/godas
uv run scripts/to_zarr/noaa/godas/convert.py plan
uv run scripts/to_zarr/noaa/godas/convert.py run --local /tmp/godas --max-years 1
```

GODAS data are in the public domain; acknowledge "GODAS data provided by the
NOAA PSL, Boulder, Colorado, USA, from their website at https://psl.noaa.gov".

## Alplakes Lake Geneva model (`eawag/alplakes_geneva`)

This is the reference for a curvilinear model grid with currents. It takes
the Delft3D-Flow model of Lake Geneva run by Eawag
([Alplakes](https://www.alplakes.eawag.ch)) every 3 hours from 2018-12-30
(`stepsPerDay: 8`). One store holds `temperature` (degC) and the currents
`u`/`v` (m/s, east and north). All three are (time, depth, latitude,
longitude) on 97 levels from 0.17 m to 299.74 m, on a regular grid of about
390 m. The method is in `METHODOLOGY.md`, next to `convert.py`.

The source is the raw weekly output of the Alplakes API, one NetCDF4 file of
about 1.9 GB per week starting on Sunday. The pipeline never downloads it
whole:
- it reads the HDF5 header once per week, in a few range requests of
  `headerBlockBytes`;
- it reads the raw (uncompressed) blocks of `R1`, `U1` and `V1` for the 8
  steps of a day, about 62 MB in 3 requests;
- the velocities are averaged from the cell faces to the centres and rotated
  by `ALFAS`, the same operations as the Alplakes API (they match its
  `layer` endpoint to its rounding);
- the curvilinear grid is resampled by nearest neighbour.

A grid that differs from the first week read stops the pipeline, because it
needs a new store version.

The API is rate limited, so the pipeline treats it with care:
- every request goes through one session with the descriptive `userAgent` of
  the config;
- requests are spaced by `requestIntervalSeconds`;
- on 429 or 5xx it waits for `Retry-After`, or backs off exponentially;
- the workflow runs it with `--jobs 1`.

A day is stored once it is `settleDays` old, so no forecast step enters the
store. A stored step is never rewritten.

A day adds about 10 MB to each store. The backfill (about 2900 days, about
180 GB read, 6 to 8 h at the polite pace) needs a few manual dispatches of
`.github/workflows/to-zarr.yml` (input `product: eawag/alplakes_geneva`)
with a budget of `10h` and `force-geo`.

```bash
uv run scripts/to_zarr/eawag/alplakes_geneva/convert.py plan
uv run scripts/to_zarr/eawag/alplakes_geneva/convert.py run --local /tmp/leman --max-days 2 --jobs 1
uv run scripts/to_zarr/eawag/alplakes_geneva/convert.py sync-geo --local /tmp/leman --force
```

Alplakes data are CC BY 4.0. Credit "Data: Alplakes, Eawag (CC BY 4.0)" and
cite Baracchini et al. (2020), doi:10.1016/j.watres.2020.115529.

## CAMS (Copernicus Atmosphere Data Store)

`cams/ads.py` converts any CAMS dataset from its `config.json`. The config holds
the ADS dataset and base request, and for each variable the ADS name, its
netCDF short name, a unit factor, and either an int16 `scaleFactor` or
`dtype: float32`. It also sets the fixed store `grid`, the `start` date and
`requestDays` (days per ADS request, since data older than 30 days is on tape).
Each day is snapped onto the store grid, or interpolated if the provider
changes resolution (the history attribute says so). Days after the end date
of the public ADS catalogue are never requested, and a day missing from a
download counts as not published yet: the catalogue lists GFAS's hourly data
for today before the daily mean is out.

| Product | ADS dataset | Grid, steps | Variables |
|---|---|---|---|
| `cams/global_forecast` → `cams/global-forecast/v1` | `cams-global-atmospheric-composition-forecasts` | 0.4°, 00 UTC run, lead times 0–21 h every 3 h | PM2.5 (µg m⁻³), total column ozone (DU), total and organic-matter AOD at 550 nm, CO column (10¹⁸ molec cm⁻²), 2 m air temperature (°C) |
| `cams/gfas` → `cams/gfas/v1.4.2` | `cams-global-fire-emissions-gfas` | 0.1°, daily | FRP, fraction of area observed, combustion rate, burnt carbon, CO₂/CH₄/N₂O/CO/NOₓ/SO₂/NH₃/PM2.5/BC/OC/TPM fluxes, plume top/bottom, injection heights |

Both start on 2026-01-01. GFAS switched from v1.2 to v1.4.2 on that day, and
the two are not directly comparable, so the store holds only v1.4.2. GFAS
fluxes are float32, because they span orders of magnitude. Zeros (no fire, no
plume) are stored as zeros: point series read 0, and GeoVideo, whose validity
mask is the intersection over a chunk's frames, keeps a full mask. The catalog
styles make them transparent with `raster.alphaFadeLow` (curve `exp`).

```bash
uv run scripts/to_zarr/cams/gfas/convert.py plan
uv run scripts/to_zarr/cams/gfas/convert.py run --local /tmp/gfas --max-days 2
uv run scripts/to_zarr/cams/global_forecast/convert.py run --budget 90m
```

They need an ADS key (`ADS_KEY` in the environment or `.env`, or
`~/.cdsapirc`). The account must have accepted the ADS terms of use, the
privacy statement and the CAMS licence of each dataset. On bigproc the key is
the `ADS_KEY` repository secret.

Licence: "Generated using Copernicus Atmosphere Monitoring Service information
<year>"; the full text travels in the store attributes.

## Yearly products

Two products have one value per year and are written whole rather than day by
day. They keep the `plan`, `run` and `sync-geo` commands, so the nightly
workflow runs them like the others: `plan` says what is missing, `run` writes
it, and both do nothing on the other days. `sync-geo` is a no-op, because
`run` writes `geoChunked.zarr` together with `timeChunked.zarr`. `--budget`
and `--force` are accepted and ignored. `run --rebuild` deletes the stores
and builds them again; use it only on a store nothing reads yet, otherwise
bump the version. Time stamps are the last day of each year (the state at
the end of the year). Neither product needs a provider key.

### JRC Tropical Moist Forests, Africa (`jrc/tmf`)

From the JRC maps of the year of first degradation and of first
deforestation (`DegradationYear`, `DeforestationYear`, v1.2025, 30 m), read
from the COG mirror on source.coop at overview 0 (60 m, `nearest`, so pixel
counts are an unbiased sample). Two variables, `degraded` and `deforested`:
the cumulative share of each 0.005° cell first degraded (or deforested)
between 1990 and the year, 0–1, int16 at 1e-4. Box 20° W–52° E, 27° S–18° N
(all 20 African TMF tiles including Madagascar), 36 years (`zarr/jrc/tmf-africa/v1.2025`).

`run` builds the stores once; it marks them `completed` last, so an
interrupted build is redone by the next run. A new JRC release is a new
store: change `prefix` and `lastYear` in `config.json`.

```bash
uv run scripts/to_zarr/jrc/tmf/convert.py plan
uv run scripts/to_zarr/jrc/tmf/convert.py run --local /tmp/tmf
```

Licence: Copernicus / JRC open data, free of charge without restriction of
use. Name the JRC as the source ("Source: EC JRC") and cite Vancutsem et al.
(2021), Science Advances 7(10), eabe1603.

### Landsat land and water, Malé atoll (`usgs/landsat_mndwi`)

Every Landsat 5, 7, 8 and 9 Collection 2 Level-2 scene of the area (Microsoft
Planetary Computer STAC, no key), warped onto a 0.00027° grid (about 30 m),
keeping clear pixels (QA_PIXEL) with a positive surface reflectance. Per
year: the median SWIR1 surface reflectance (`swir1`: land, sand and buildings
are bright, water is dark), the median MNDWI (`mndwi`, kept for comparison:
haze and glint bias it towards land over deep water in Landsat 8 and 9) and
the number of clear observations (`observed`). Until 2012 (Landsat 7 only,
1–6 scenes a year), each frame pools its year and the two before. A pixel
without a clear observation keeps the value of the previous year; `observed`
is 0 there.

`run` builds the stores from 2001 to the last complete year, then appends one
year each January.

```bash
uv run scripts/to_zarr/usgs/landsat_mndwi/convert.py plan
uv run scripts/to_zarr/usgs/landsat_mndwi/convert.py run --local /tmp/male
```

Licence: Landsat data are in the public domain; credit "Landsat imagery
courtesy of the U.S. Geological Survey".

## CHIRPS v3.0 monthly precipitation (`chc/chirps_v3`)

Monthly global 0.05° precipitation (`60° S–60° N`, `1981`–present) from CHC /
UCSB (`chirps-v3.0.<year>.monthly.nc`), with departures from the `1981–2000`
calendar-month climatology (`climatology_1981_2000.zarr`, strictly no 1980).
Variables: `precipitation` and `precipitation_anom` (mm, int16 at 0.2 mm).
Publishes to `zarr/chc/chirps-v3/v3.0/{timeChunked,geoChunked}.zarr` (`sync-geo`
is a no-op).

## ERA5-Land monthly means (`ecmwf/era5_land`)

Monthly global 0.1° land reanalysis from C3S CDS
(`reanalysis-era5-land-monthly-means`, `1980`–present), authenticated via
`CDS_KEY` (env / `.env`) or `~/.cdsapirc`, with `1981–2000` anomalies.
Variables: `tas` (°C), `ssrd` (W m⁻²), `pev` (mm/month, positive upward, an
open-water evaporation), `swvl1` (m³ m⁻³) and `et0` (mm/month), the FAO-56
Penman-Monteith reference evapotranspiration computed here from the
temperature by hour of day, the dewpoint, the pressure, the radiation and the
ERA5 10 m wind speed, plus `*_anom`. Publishes to
`zarr/ecmwf/era5-land-monthly/v3/{timeChunked,geoChunked}.zarr`.

## Derived SPEI-3 & SPEI-12 (`derived/spei_chirps_era5`)

Reads `precipitation` (0.05°) from `chc/chirps_v3` and `et0` (0.1°, bilinearly
interpolated to 0.05°) from `ecmwf/era5_land`, computes `D = P − ET0` and
complete 3- and 12-month rolling sums, and fits 3-parameter log-logistic
distributions per calendar month over `1981–2000` by unbiased
probability-weighted moments (Vicente-Serrano et al. 2010; Beguería et al.
2014; saved in `params_1981_2000.zarr`). Hyper-arid cells (`P / ET0 < 0.05`)
are fill. Its `METHODOLOGY.md` explains why the first version, on `pev`, was
withdrawn. Runs in the `derived` job, after its inputs. Variables:
`spei3` and `spei12` (unitless, int16 at 0.001). Publishes to
`zarr/derived/spei-chirps-era5/v2/{timeChunked,geoChunked}.zarr`.

## NASA NEX-GDDP-CMIP6 future anomalies (`nasa/nex_gddp_cmip6`)

Frozen one-shot build from the public AWS S3 bucket `s3://nex-gddp-cmip6/`
(no credentials). Aggregates daily `pr` (mm/month) and `tas` (°C) to monthly
per model, subtracts each model's `1985–2014` historical calendar-month mean,
and stores the multi-model ensemble median and interquartile range (`IQR = p75 − p25`)
for `ssp245` and `ssp585` over `2031–2060` and `2071–2100`. Publishes to
`zarr/nasa/nex-gddp-cmip6/v1/{timeChunked,geoChunked}.zarr`. The build reads
about 10 000 files of 250 MB, eight at a time (`--jobs`), and resumes after its
budget or an interruption: each model's baseline is kept under `baselines/`
and the years written are listed in the attributes of `timeChunked.zarr`.
