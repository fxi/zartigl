# SPEI-3 & SPEI-12 (CHIRPS v3.0 − ERA5-Land, 0.05°)

## Inputs

- **Precipitation (`P`):** `zarr/chc/chirps-v3/v3.0/timeChunked.zarr` (`precipitation`, `mm/month`, `0.05°`, `60° S–60° N`, 1981–present).
- **Potential Evapotranspiration (`PET`):** `zarr/ecmwf/era5-land-monthly/v2/timeChunked.zarr` (`pev`, `mm/month`, positive upward, `0.1°`, 1980–present).

## Processing & Recipe

1. **Common grid (`0.05°` CHIRPS):** ERA5-Land `pev` (`0.1°`) is bilinearly interpolated onto the native `0.05°` CHIRPS grid (`latitude`, `longitude`). CHIRPS is never upsampled to `0.1°`.
2. **Monthly water balance:** `D = P - PET` (`mm/month`).
3. **Rolling accumulations:** Complete rolling sums `D_3` (3 months) and `D_12` (12 months). Any window containing a missing month produces fill (`NaN`).
4. **Log-logistic calibration (`1981–2000` only):** For each scale (`3`, `12`) and each calendar month (`1..12`), a **Generalized Logistic (GLO)** distribution `(xi, alpha, kappa)` — the exact Hosking (1990) parameterization used by the official R `SPEI` package (Vicente-Serrano et al. 2010; Beguería et al. 2014) — is fitted on the `1981–2000` baseline only via **Probability-Weighted Moments (L-moments)**. For right-skewed samples (`kappa < 0`), this is mathematically identical to the 3-parameter log-logistic (`beta = -1/kappa`), while remaining smooth without NaN holes for symmetric (`kappa = 0`) or left-skewed (`kappa > 0`) pixels. Parameters are saved once in `params_1981_2000.zarr` next to the stores and never refitted on post-2000 months.
5. **Standardization:** For every month (baseline and subsequent), evaluate the log-logistic CDF `F(x) = [1 + (alpha / (x - gamma))^beta]^(-1)` (0 for `x <= gamma`), clip to `[1e-6, 1 - 1e-6]`, and apply the standard normal quantile `Phi^(-1)(F(x))`. This is true log-logistic SPEI, **not** a Gaussian z-score of `P - PET`.
6. **Storage:** `spei3` and `spei12` (`units: "1"`, `int16`, `scale_factor = 0.001`, `_FillValue = -32768`, `blosc/lz4`) in dual consolidated Zarr v2 stores (`timeChunked.zarr` and `geoChunked.zarr`), ocean chunks omitted.

## Variables

- `spei3` (`1`): 3-month Standardized Precipitation-Evapotranspiration Index (1981–2000 log-logistic baseline).
- `spei12` (`1`): 12-month Standardized Precipitation-Evapotranspiration Index (1981–2000 log-logistic baseline).

## Limitations

- SPEI is a meteorological/climatic water-balance drought index, not a peatland water-table measurement.
- The first 2 months (`1981-01`, `1981-02`) are fill for `spei3`, and the first 11 months (`1981-01`..`1981-11`) are fill for `spei12` (complete windows only; 1980 is not fabricated for CHIRPS).

## Licence & Credit

Derived by UNEP/GRID-Geneva from CHIRPS v3.0 (CHC / UCSB) and ERA5-Land monthly averaged data (Copernicus Climate Change Service / ECMWF).
Method reference: Vicente-Serrano, S. M., Beguería, S., & López-Moreno, J. I. (2010), *A Multiscalar Drought Index Sensitive to Global Warming: The Standardized Precipitation Evapotranspiration Index*, Journal of Climate 23(7), 1696–1718. https://doi.org/10.1175/2009JCLI2909.1
