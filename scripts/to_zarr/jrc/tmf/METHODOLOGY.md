# JRC Tropical Moist Forests (Africa, v1.2025)

## Source

- **Product:** EC Joint Research Centre (JRC) Tropical Moist Forests (TMF), version `v1.2025` (`DegradationYear` and `DeforestationYear`, 30 m Landsat-derived annual maps, 1990–2025).
- **Mirror:** Cloud-Optimized GeoTIFFs hosted on [source.coop/epoch/jrc-tmf](https://source.coop/epoch/jrc-tmf) (all 20 tiles covering Africa and Madagascar).
- **Portal:** [forobs.jrc.ec.europa.eu/TMF](https://forobs.jrc.ec.europa.eu/TMF)

## Processing

1. Each 10° × 10° COG tile is read at overview level `0` (60 m, resampled with `nearest`, so pixel counts are an unbiased sample of the native 30 m grid).
2. Pixels are aggregated onto a regular `0.005°` (~550 m at the equator) WGS84 grid spanning `20° W–52° E`, `27° S–18° N`.
3. For each year `y` from `1990` to `2025`, the pipeline computes the cumulative share (`0` to `1`) of sampled pixels in each cell whose first degradation (or deforestation) year falls in `1990..y`.
4. Cells with no sampled pixels (ocean or outside TMF tiles) are stored as fill (`-32768`, decoded as `NaN`); all-fill chunks are omitted.
5. Values are packed as `int16` with `scale_factor = 1e-4` and `blosc/lz4` compression into dual consolidated Zarr v2 stores (`timeChunked.zarr` and `geoChunked.zarr`). Each year is stamped at `YYYY-12-31T00:00:00Z`.

## Variables

- `degraded` (`1`, `0..1`): cumulative share of each `0.005°` cell first degraded since 1990.
- `deforested` (`1`, `0..1`): cumulative share of each `0.005°` cell first deforested since 1990.

## Limitations

- Canopy disturbance (degradation/deforestation) is not a direct measurement of peat drainage or below-ground peat carbon loss.
- Regrowth is not subtracted from the cumulative first-event share.

## Licence & Credit

Copernicus / EC JRC open data, free of charge and without restriction of use.
Source: EC JRC, Tropical Moist Forests v1.2025, re-packaged and aggregated by UNEP/GRID-Geneva.
Cite: Vancutsem, C. et al. (2021), *Long-term (1990–2019) monitoring of forest cover changes in the humid tropics*, Science Advances 7(10), eabe1603. https://doi.org/10.1126/sciadv.abe1603
