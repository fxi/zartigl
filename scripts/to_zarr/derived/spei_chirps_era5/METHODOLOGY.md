# SPEI-3 & SPEI-12 (CHIRPS v3.0 − FAO-56 reference evapotranspiration, 0.05°)

The Standardized Precipitation-Evapotranspiration Index (Vicente-Serrano et al. 2010) expresses the climatic water balance of the last 3 or 12 months as a standard normal deviate of its distribution over 1981–2000, for the same calendar month.

## Inputs

- **Precipitation (`P`):** `zarr/chc/chirps-v3/v3.0/timeChunked.zarr` (`precipitation`, mm/month, 0.05°, 60° S–60° N, 1981–present).
- **Reference evapotranspiration (`ET0`):** `zarr/ecmwf/era5-land-monthly/v3/timeChunked.zarr` (`et0`, mm/month, 0.1°, 1980–present): FAO-56 Penman-Monteith (Allen et al. 1998) computed from ERA5-Land, described in `scripts/to_zarr/ecmwf/era5_land/METHODOLOGY.md`.

Penman-Monteith is the evapotranspiration the authors of the index recommend where its inputs exist (Beguería et al. 2014). Precipitation from CHIRPS with a Penman-Monteith evapotranspiration from ERA5-Land is also the combination of the 5 km global drought indices of Gebrechorkos et al. (2023), who take the evapotranspiration from hPET (Singer et al. 2021).

## Processing

1. **Common grid (0.05°, CHIRPS):** `et0` is bilinearly interpolated from 0.1° onto the CHIRPS grid. CHIRPS is never resampled.
2. **Monthly water balance:** `D = P − ET0` (mm/month).
3. **Accumulation:** rolling sums `D_3` and `D_12`. A window with a missing month is fill.
4. **Hyper-arid mask:** cells whose aridity index `P / ET0` over 1981–2000 is below 0.05 (hyper-arid, UNEP 1992) are fill. There `D` is the evapotranspiration alone, its year-to-year variance is not that of a water supply, and the index is not interpretable.
5. **Calibration (1981–2000 only):** for each scale and calendar month, a Generalized Logistic distribution `(ξ, α, κ)`, Hosking's (1990) form of the 3-parameter log-logistic of Vicente-Serrano et al. (2010), is fitted by unbiased probability-weighted moments, the estimator Beguería et al. (2014) retain over the plotting-position formula of the original paper, and the default of their R package `SPEI`. A fit needs 14 of the 20 values. Parameters are stored in `params_1981_2000.zarr` with the aridity index, and never refitted.
6. **Standardization:** `y = −ln(1 − κ (x − ξ) / α) / κ` (`y = (x − ξ) / α` for `κ = 0`), `F = 1 / (1 + e^(−y))`, `SPEI = Φ⁻¹(F)`. `F` is limited to `[10⁻⁶, 1 − 10⁻⁶]`, so the index stays within ±4.75; a value beyond the bound of the fitted distribution takes that limit.
7. **Storage:** `spei3`, `spei12` (`units: "1"`, `int16`, `scale_factor = 0.001`, `_FillValue = −32768`, `blosc/lz4`), in the two consolidated Zarr v2 stores.

## Variables

- `spei3`: 3-month index, seasonal water balance (crops, pastures). Fill before 1981-03.
- `spei12`: 12-month index, long deficits (rivers, reservoirs, ground water). Fill before 1981-12.

Reading: 0 is the 1981–2000 median of the calendar month; −1, −1.5 and −2 are the usual thresholds of moderate, severe and extreme drought (non-exceedance 16 %, 7 % and 2 % over the baseline).

## Limits

- **Twenty calibration values per calendar month.** Tail estimates beyond about ±2 are uncertain, and a month outside the range sampled in 1981–2000 can fall beyond the bound of the fitted distribution and take ±4.75. Thirty years or more are usual; 1981–2000 is kept so that the index reads as a departure from the same period as the CHIRPS and ERA5-Land anomalies.
- **A fixed, early baseline.** Where evapotranspiration rises with temperature, the index drifts negative after 2000 by construction: this is the signal, not a bias, but values are not centred on recent decades.
- **Central Africa after 2020.** The ERA5-Land reference evapotranspiration of the Congo Basin (4° S–4° N, 16–27° E) rises from 1290 mm in 1980 to 1550 mm in 2025 (+20 %), for 1700–1950 mm of rain: the annual balance falls from about 470 mm to 150 mm. SPEI-12 there has a median of −1.2 in 2018 and −3.7 in 2025, with 39 % of the cells at the lower limit (4 % in 2005, 2 % in 2018). The reanalysis assimilates few observations over this region and part of its drying trend may not be real: read the index there as a ranking against 1981–2000, not as a measured intensity.
- **Monthly inputs for ET0.** The diurnal range of temperature is that of the mean day of the month, and the wind is the ERA5 monthly mean speed (0.25°).
- A meteorological drought index: not soil moisture, river flow or a water table.

## Withdrawn version (v1, 11 December 2026)

`zarr/derived/spei-chirps-era5/v1` was published for a few hours and removed from the catalog. It used the ERA5-Land `pev` as evapotranspiration, which is not a reference evapotranspiration.

- **What `pev` is.** In ERA5-Land it is an open-water (pan) evaporation computed as if the atmosphere were unaffected by that surface (ECMWF, ERA5-Land data documentation). Over the Congo Basin (4° S–4° N, 16–27° E, every third year) it amounts to 4350–5200 mm/year in 1983–1998, against 1750–1880 mm of CHIRPS precipitation.
- **It drifts.** Same box: 5031 mm in 1983, 5963 in 2013, 7132 in 2025 (+42 %), while precipitation stays between 1690 and 1965 mm. With `ET0` about three times `P`, `D` is governed by that drift.
- **Effect on the index.** Share of the cells of SPEI-12 at the lower limit (−4.75), January and July, one cell in four each way: Congo Basin (5° S–5° N, 15–28° E) 0 % in 1990, 35 % in 2005, 68 % in 2025 (median −4.75); Sahara (18–28° N, 0–25° E) 21 % in 1990, 79 % in 2005; Europe (43–52° N, 0–20° E) 0–1 % throughout. Over all land, 2015–2019, the 5th percentile was −4.75 and the median −0.88 (SPEI-12).
- **A second fault, in the source.** The monthly means of the accumulated ERA5-Land fields (radiation, evaporation) from September 2022 to February 2024 are about 0.56 of their value, a known issue that ECMWF does not correct in place. `pev` of those months was halved, which pushed the index wet until January 2025 (12-month window). Version 3 of the ERA5-Land store reads these months from the means by hour of day at 00:00, as ECMWF advises.

**Version 2, for comparison.** Over 1985–1995 the index has a mean of 0.01 and a standard deviation of 0.94, with 16.1 % of the values below −1 (15.9 % expected). In 2019 and 2024, over all land, the 5th percentile is −2.58, the median −0.60, and 1.0 % of the cells are at the lower limit.

The calculation itself was not at fault: within 1981–2000 the index was centred where `pev` was stable (Congo Basin median −0.29 in 1990, no cell at a limit).

## Licence & Credit

Derived by UNEP/GRID-Geneva from CHIRPS v3.0 (Climate Hazards Center, UC Santa Barbara) and ERA5-Land and ERA5 monthly averaged data (Copernicus Climate Change Service / ECMWF).

## References

- Allen, R. G., Pereira, L. S., Raes, D., & Smith, M. (1998). *Crop evapotranspiration: guidelines for computing crop water requirements.* FAO Irrigation and Drainage Paper 56. https://www.fao.org/4/x0490e/x0490e00.htm
- Beguería, S., Vicente-Serrano, S. M., Reig, F., & Latorre, B. (2014). Standardized precipitation evapotranspiration index (SPEI) revisited: parameter fitting, evapotranspiration models, tools, datasets and drought monitoring. *International Journal of Climatology* 34(10), 3001–3023. https://doi.org/10.1002/joc.3887
- ECMWF. *ERA5-Land: data documentation* (definition of potential evaporation; known issues). https://confluence.ecmwf.int/display/CKB/ERA5-Land:+data+documentation
- Gebrechorkos, S. H., et al. (2023). Global high-resolution drought indices for 1981–2022. *Earth System Science Data* 15, 5449–5466. https://doi.org/10.5194/essd-15-5449-2023
- Hosking, J. R. M. (1990). L-moments: analysis and estimation of distributions using linear combinations of order statistics. *Journal of the Royal Statistical Society B* 52(1), 105–124.
- Singer, M. B., et al. (2021). Hourly potential evapotranspiration at 0.1° resolution for the global land surface from 1981–present. *Scientific Data* 8, 224. https://doi.org/10.1038/s41597-021-01003-9
- UNEP (1992). *World Atlas of Desertification.* Edward Arnold, London.
- Vicente-Serrano, S. M., Beguería, S., & López-Moreno, J. I. (2010). A multiscalar drought index sensitive to global warming: the Standardized Precipitation Evapotranspiration Index. *Journal of Climate* 23(7), 1696–1718. https://doi.org/10.1175/2009JCLI2909.1
