# ERA5-Land Monthly Means & Anomalies (Global, 0.1°)

## Source

- **Product:** Copernicus Climate Change Service (C3S) ERA5-Land monthly averaged data (`reanalysis-era5-land-monthly-means`, `monthly_averaged_reanalysis`, 1980–present).
- **Portal:** [cds.climate.copernicus.eu/datasets/reanalysis-era5-land-monthly-means](https://cds.climate.copernicus.eu/datasets/reanalysis-era5-land-monthly-means).
- **For the reference evapotranspiration only:** the 2 m temperature by hour of day (`monthly_averaged_reanalysis_by_hour_of_day`, every 3 hours), the 2 m dewpoint temperature and the surface pressure of the same product, and the 10 m wind speed of ERA5 monthly averaged data on single levels (`reanalysis-era5-single-levels-monthly-means`, 0.25°): the mean of the speed, which the monthly mean wind components of ERA5-Land cannot give.

## Processing & Unit/Sign Conventions

1. Annual batches are downloaded from the CDS API on the native `0.1°` global land grid (`1801 × 3600`), rolled from `0..360°` to `-180..180°` longitude, and sorted with strictly ascending `latitude` and `longitude`.
2. Months are stamped at the first day of the calendar month (`YYYY-MM-01T00:00:00Z`), encoded as integer `hours since 1980-01-01 00:00:00` in a single chunk.
3. Explicit unit and sign conversions applied before storage:
   - `tas` (from `2m_temperature`, `t2m` in `K`): `degC = K - 273.15` (`int16`, scale `0.01`).
   - `ssrd` (from `surface_solar_radiation_downwards`, `ssrd` in `J m-2` daily-mean accumulation): `W m-2 = ssrd / 86400` (`int16`, scale `0.05`). Days-in-month is **not** multiplied because ERA5-Land monthly means store the average daily accumulation.
   - `pev` (from `potential_evaporation`, `pev` in `m` daily-mean water equivalent, negative upward in ECMWF convention): `mm = -1000 * pev * days_in_month` (`int16`, scale `0.2`). Positive values denote upward atmospheric water demand (monthly total in `mm/month`), directly comparable to CHIRPS monthly precipitation for `P - PET`.
   - `swvl1` (from `volumetric_soil_water_layer_1`, `swvl1` in `m3 m-3`): stored directly (`int16`, scale `0.0001`).
4. The accumulated fields (`ssrd`, `pev`) of September 2022 to February 2024 are wrong in the monthly means (about 0.56 of the daily total), a [known issue](https://confluence.ecmwf.int/display/CKB/ERA5-Land:+data+documentation) that ECMWF does not correct in place. For these months they are read from the monthly means by hour of day at 00:00, which hold the daily totals, as ECMWF advises.
5. `et0` is the FAO-56 Penman-Monteith reference evapotranspiration (Allen et al. 1998, eq. 6) of the mean day of the month, multiplied by the days of the month (`int16`, scale `0.05`):
   - maximum and minimum temperature: the highest and lowest of the eight monthly means by hour of day; mean saturation vapour pressure from both (eq. 12), actual vapour pressure from the dewpoint (eq. 14);
   - wind at 2 m from the 10 m speed (eq. 47), bilinearly interpolated from 0.25°;
   - net shortwave radiation from `ssrd` with the albedo 0.23 of the reference crop (eq. 38); net longwave radiation (eq. 39) with the clear-sky radiation of eq. 37, the elevation being that of the surface pressure (eq. 7 inverted), and a relative shortwave radiation kept within 0.3–1 (ASCE-EWRI 2005), 0.7 where the sun does not rise;
   - soil heat flux `0.14 (T_month − T_previous month)` (eq. 44);
   - negative values (polar night) are 0.
   The calculation reproduces Example 17 of FAO-56 (Bangkok, April: 5.72 mm/day) in the tests.
6. A `1981–2000` calendar-month climatology (`climatology_1981_2000.zarr`, matching the joint CHIRPS/SPEI baseline) is computed once over the 20 baseline years. Monthly departures (`tas_anom`, `ssrd_anom`, `pev_anom`, `swvl1_anom`, `et0_anom`) are stored alongside the absolute fields.
7. Ocean cells are fill (`-32768`, decoded as `NaN`); all-fill chunks are omitted. Dual consolidated Zarr v2 stores (`timeChunked.zarr`, `geoChunked.zarr`) are compressed with `blosc/lz4`.

## Variables

- `tas` (`degC`), `tas_anom` (`degC`): 2 m air temperature and `1981–2000` anomaly.
- `ssrd` (`W m-2`), `ssrd_anom` (`W m-2`): surface solar radiation downwards (mean flux) and `1981–2000` anomaly.
- `pev` (`mm`), `pev_anom` (`mm`): monthly total potential evaporation of ERA5-Land (positive upward) and `1981–2000` anomaly. An open-water evaporation: see Limitations.
- `et0` (`mm`), `et0_anom` (`mm`): monthly total FAO-56 reference evapotranspiration and `1981–2000` anomaly. The evapotranspiration to use in a water balance.
- `swvl1` (`m3 m-3`), `swvl1_anom` (`m3 m-3`): volumetric soil water in layer 1 (0–7 cm) and `1981–2000` anomaly.

## Limitations

- `swvl1` represents top-layer (0–7 cm) soil moisture, not a peatland water-table depth.
- ERA5-Land `pev` is computed as an open-water (pan) evaporation, assuming the atmosphere is not affected by that surface (ECMWF, ERA5-Land data documentation). It is not a reference evapotranspiration: over the Congo Basin (4° S–4° N, 16–27° E) it amounts to 4350–5200 mm/year in 1983–1998 for 1750–1880 mm of rain, and rises to 7100 mm in 2025. Do not use it in `P − PET`; use `et0`. Small negative values (condensation) can occur in humid regions.
- `et0` is computed from monthly means, which FAO-56 allows (its chapter 4, monthly time step) but which smooths the diurnal range of temperature (mean day of the month, sampled every 3 hours) and ignores the covariance of wind and vapour deficit within the month. The wind comes from a 0.25° grid.

## Licence & Credit

Generated using Copernicus Climate Change Service information (ERA5-Land monthly averaged data). Neither the European Commission nor ECMWF is responsible for any use that may be made of the Copernicus information or data it contains.
Cite: Muñoz Sabater, J. (2019), *ERA5-Land monthly averaged data from 1950 to present*, Copernicus Climate Change Service (C3S) Climate Data Store (CDS). https://doi.org/10.24381/cds.68d2bb30
Wind speed: Hersbach, H., et al. (2023), *ERA5 monthly averaged data on single levels from 1940 to present*, C3S CDS. https://doi.org/10.24381/cds.f17050d7
Re-packaged, with `et0` derived, by UNEP/GRID-Geneva.

## References

- Allen, R. G., Pereira, L. S., Raes, D., & Smith, M. (1998). *Crop evapotranspiration: guidelines for computing crop water requirements.* FAO Irrigation and Drainage Paper 56. https://www.fao.org/4/x0490e/x0490e00.htm
- ASCE-EWRI (2005). *The ASCE standardized reference evapotranspiration equation.* American Society of Civil Engineers.
- ECMWF. *ERA5-Land: data documentation.* https://confluence.ecmwf.int/display/CKB/ERA5-Land:+data+documentation
