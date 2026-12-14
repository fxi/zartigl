# NASA NEX-GDDP-CMIP6 Future Climate Anomalies (SSP2-4.5 & SSP5-8.5)

## Source

- **Product:** NASA Earth Exchange Global Daily Downscaled Projections (NEX-GDDP-CMIP6), `0.25°` global daily downscaled CMIP6 climate projections.
- **Archive:** Public AWS Open Data S3 bucket `s3://nex-gddp-cmip6/NEX-GDDP-CMIP6/` (no credentials required; latest revision `_vX.Y.nc` selected per file).
- **Portal:** [nccs.nasa.gov/data-collections/nex-gddp-cmip6](https://www.nccs.nasa.gov/data-collections/nex-gddp-cmip6/).

## Processing

1. **Model selection:** All CMIP6 models in NEX-GDDP-CMIP6 that provide complete coverage of `historical` (`1985–2014`), `ssp245`, and `ssp585` (`2031–2060` and `2071–2100`) for both `pr` and `tas` (first available ensemble member per model).
2. **Daily to monthly aggregation & unit conversion:**
   - `pr` (`kg m-2 s-1`, equivalent to `mm s-1`): summed per calendar month (`value * 86400` summed over days of the month → `mm/month`).
   - `tas` (`K`): averaged per calendar month (`K - 273.15` → `degC`).
3. **Per-model anomalies (`1985–2014` baseline):** Each model's calendar-month climatology over `1985–2014` (`historical`) is subtracted from its future monthly series (`2031–2060` and `2071–2100`) for `ssp245` and `ssp585`.
4. **Multi-model ensemble summary:** For each scenario, variable, and future month, the ensemble **median** (`p50`) and **interquartile range** (`IQR = p75 - p25`) are computed across all included models.
5. **Grid & storage:** Longitudes are rolled from `0..360°` to `-180..180°` ascending; latitudes are strictly ascending. Stored as `int16` (`pr` scale `0.2 mm`, `tas` scale `0.01 degC`, `_FillValue = -32768`, `blosc/lz4`) in dual consolidated Zarr v2 stores (`timeChunked.zarr`, `geoChunked.zarr`), strictly separate from historical observational stores.

## Variables

- `pr_anom_ssp245_median`, `pr_anom_ssp245_iqr` (`mm`): SSP2-4.5 monthly precipitation anomaly ensemble median and IQR vs `1985–2014`.
- `pr_anom_ssp585_median`, `pr_anom_ssp585_iqr` (`mm`): SSP5-8.5 monthly precipitation anomaly ensemble median and IQR vs `1985–2014`.
- `tas_anom_ssp245_median`, `tas_anom_ssp245_iqr` (`degC`): SSP2-4.5 monthly 2 m temperature anomaly ensemble median and IQR vs `1985–2014`.
- `tas_anom_ssp585_median`, `tas_anom_ssp585_iqr` (`degC`): SSP5-8.5 monthly 2 m temperature anomaly ensemble median and IQR vs `1985–2014`.

## Limitations

- These are projections under emission scenarios, not forecasts: a month of the series describes the climate the models simulate, not the weather of that month.
- The time axis holds two periods, `2031-01` to `2060-12` and `2071-01` to `2100-12`; nothing is stored for `2061–2070`.
- Land only, from `60° S` to `90° N`, as in NEX-GDDP-CMIP6.
- Future climate projections are stored strictly separate from historical observational cubes and must not be used as historical training features.
- The `1985–2014` CMIP6 historical baseline differs from the `1981–2000` CHIRPS/ERA5-Land observational baseline.

## Licence & Credit

Data provided by NASA Earth Exchange (NEX-GDDP-CMIP6).
Cite: Thrasher, B. et al. (2022), *NASA Global Daily Downscaled Projections, CMIP6*, Scientific Data 9, 262. https://doi.org/10.1038/s41597-022-01393-4
Re-packaged by UNEP/GRID-Geneva.
