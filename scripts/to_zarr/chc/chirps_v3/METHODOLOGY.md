# CHIRPS v3.0 Monthly Global Precipitation & Anomalies

## Source

- **Product:** Climate Hazards Group InfraRed Precipitation with Station data (CHIRPS) version 3.0, monthly global `0.05°` NetCDF files (`chirps-v3.0.<year>.monthly.nc`, 1981–present).
- **Provider:** Climate Hazards Center, UC Santa Barbara ([chc.ucsb.edu/data/chirps3](https://www.chc.ucsb.edu/data/chirps3)).
- **Archive:** `https://data.chc.ucsb.edu/products/CHIRPS/v3.0/monthly/global/netcdf/by_year/`.

## Processing

1. Annual files are read on their native `0.05°` quasi-global land grid (`60° S–60° N`, `180° W–180° E`), sorted with strictly ascending `latitude` and `longitude`.
2. Months are stamped at the first day of the calendar month (`YYYY-MM-01T00:00:00Z`), encoded as integer `hours since 1980-01-01 00:00:00` in a single chunk.
3. A `1981–2000` calendar-month climatology (`climatology_1981_2000.zarr`, strictly starting in 1981 — no 1980 fabricated) is computed once over the 20 baseline years (fill where fewer than two-thirds of the baseline years are valid).
4. Monthly departures (`precipitation_anom`) are computed as each month minus its `1981–2000` calendar-month mean.
5. Both variables are stored as `int16` (`scale_factor = 0.2`, `_FillValue = -32768`, `blosc/lz4`) in dual consolidated Zarr v2 stores (`timeChunked.zarr` and `geoChunked.zarr`), with all-fill ocean chunks omitted. Values beyond ±6553.2 mm, the limit of this packing, are stored as that limit: the source holds a few such cells (August 1998 over the Falkland Islands, up to 7676 mm in the month).

## Variables

- `precipitation` (`mm`): monthly total precipitation (`mm/month`).
- `precipitation_anom` (`mm`): monthly precipitation departure from the `1981–2000` calendar-month mean (`mm/month`).

## Limitations

- CHIRPS v3.0 covers land between `60° S` and `60° N` only; ocean cells are fill (`NaN`).
- Starts in January 1981; 1980 is not available and is never fabricated.
- The most recent month(s) published by CHC may be preliminary until finalized; stored months are not rewritten in place.

## Licence & Credit

Data provided by the Climate Hazards Center, UC Santa Barbara (CHIRPS v3.0).
Cite: Funk, C. et al. (2015), *The climate hazards infrared precipitation with stations — a new environmental record for monitoring extremes*, Scientific Data 2, 150066. https://doi.org/10.1038/sdata.2015.66
Re-packaged by UNEP/GRID-Geneva.
