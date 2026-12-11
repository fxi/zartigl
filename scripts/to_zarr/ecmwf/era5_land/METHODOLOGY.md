# ERA5-Land Monthly Means & Anomalies (Global, 0.1°)

## Source

- **Product:** Copernicus Climate Change Service (C3S) ERA5-Land monthly averaged data (`reanalysis-era5-land-monthly-means`, `monthly_averaged_reanalysis`, 1980–present).
- **Portal:** [cds.climate.copernicus.eu/datasets/reanalysis-era5-land-monthly-means](https://cds.climate.copernicus.eu/datasets/reanalysis-era5-land-monthly-means).

## Processing & Unit/Sign Conventions

1. Annual batches are downloaded from the CDS API on the native `0.1°` global land grid (`1801 × 3600`), rolled from `0..360°` to `-180..180°` longitude, and sorted with strictly ascending `latitude` and `longitude`.
2. Months are stamped at the first day of the calendar month (`YYYY-MM-01T00:00:00Z`), encoded as integer `hours since 1980-01-01 00:00:00` in a single chunk.
3. Explicit unit and sign conversions applied before storage:
   - `tas` (from `2m_temperature`, `t2m` in `K`): `degC = K - 273.15` (`int16`, scale `0.01`).
   - `ssrd` (from `surface_solar_radiation_downwards`, `ssrd` in `J m-2` daily-mean accumulation): `W m-2 = ssrd / 86400` (`int16`, scale `0.05`). Days-in-month is **not** multiplied because ERA5-Land monthly means store the average daily accumulation.
   - `pev` (from `potential_evaporation`, `pev` in `m` daily-mean water equivalent, negative upward in ECMWF convention): `mm = -1000 * pev * days_in_month` (`int16`, scale `0.2`). Positive values denote upward atmospheric water demand (monthly total in `mm/month`), directly comparable to CHIRPS monthly precipitation for `P - PET`.
   - `swvl1` (from `volumetric_soil_water_layer_1`, `swvl1` in `m3 m-3`): stored directly (`int16`, scale `0.0001`).
4. The accumulated fields (`ssrd`, `pev`) of September 2022 to February 2024 are wrong in the monthly means (about 0.56 of the daily total), a [known issue](https://confluence.ecmwf.int/display/CKB/ERA5-Land:+data+documentation) that ECMWF does not correct in place. For these months they are read from the monthly means by hour of day at 00:00, which hold the daily totals, as ECMWF advises.
5. A `1981–2000` calendar-month climatology (`climatology_1981_2000.zarr`, matching the joint CHIRPS/SPEI baseline) is computed once over the 20 baseline years. Monthly departures (`tas_anom`, `ssrd_anom`, `pev_anom`, `swvl1_anom`) are stored alongside the absolute fields.
6. Ocean cells are fill (`-32768`, decoded as `NaN`); all-fill chunks are omitted. Dual consolidated Zarr v2 stores (`timeChunked.zarr`, `geoChunked.zarr`) are compressed with `blosc/lz4`.

## Variables

- `tas` (`degC`), `tas_anom` (`degC`): 2 m air temperature and `1981–2000` anomaly.
- `ssrd` (`W m-2`), `ssrd_anom` (`W m-2`): surface solar radiation downwards (mean flux) and `1981–2000` anomaly.
- `pev` (`mm`), `pev_anom` (`mm`): monthly total potential evaporation (positive upward) and `1981–2000` anomaly.
- `swvl1` (`m3 m-3`), `swvl1_anom` (`m3 m-3`): volumetric soil water in layer 1 (0–7 cm) and `1981–2000` anomaly.

## Limitations

- `swvl1` represents top-layer (0–7 cm) soil moisture, not a peatland water-table depth.
- ERA5-Land `pev` is an atmospheric potential evaporation estimate; small negative values (condensation/dew) can occur in humid regions.

## Licence & Credit

Generated using Copernicus Climate Change Service information (ERA5-Land monthly averaged data). Neither the European Commission nor ECMWF is responsible for any use that may be made of the Copernicus information or data it contains.
Cite: Muñoz Sabater, J. (2019), *ERA5-Land monthly averaged data from 1950 to present*, Copernicus Climate Change Service (C3S) Climate Data Store (CDS). https://doi.org/10.24381/cds.68d2bb30
Re-packaged by UNEP/GRID-Geneva.
