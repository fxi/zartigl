#!/usr/bin/env python3
# /// script
# requires-python = ">=3.12"
# dependencies = [
#   "boto3>=1.35",
#   "dask[array]>=2025.1",
#   "fsspec>=2025.3",
#   "numcodecs>=0.15",
#   "numpy>=2.0",
#   "requests>=2.32",
#   "s3fs>=2025.3",
#   "scipy>=1.14",
#   "xarray>=2025.1",
#   "zarr>=3",
# ]
# ///
"""SPEI-3 and SPEI-12 from CHIRPS v3.0 precipitation and ERA5-Land reference evapotranspiration
→ Zarr on the zartigl bucket.

Reads `precipitation` (0.05°, mm/month) from `zarr/chc/chirps-v3/v3.0/timeChunked.zarr` and
`et0` (0.1°, mm/month, FAO-56 Penman-Monteith) from `zarr/ecmwf/era5-land-monthly/v3/timeChunked.zarr`,
bilinearly interpolates `et0` onto the 0.05° CHIRPS grid, and computes `spei3` and `spei12`
using a 3-parameter log-logistic distribution fitted per calendar month on the 1981–2000
baseline via Probability-Weighted Moments (Vicente-Serrano et al. 2010). Hyper-arid cells
(precipitation below 5 % of the reference evapotranspiration over the baseline) are fill.

The evapotranspiration must be a reference evapotranspiration: the ERA5-Land `pev`, an open-water
evaporation, is several times larger and drifts, and made the first version of these stores
unusable (see METHODOLOGY.md, "Withdrawn version").

Usage:
  uv run scripts/to_zarr/derived/spei_chirps_era5/convert.py calibrate [--local DIR] [--force]
  uv run scripts/to_zarr/derived/spei_chirps_era5/convert.py plan [--local DIR]
  uv run scripts/to_zarr/derived/spei_chirps_era5/convert.py run [--budget 90m] [--local DIR]
  uv run scripts/to_zarr/derived/spei_chirps_era5/convert.py sync-geo   # no-op: run writes geoChunked too
"""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
import math
from pathlib import Path
import sys
import time
from typing import Any
import warnings

import numpy as np
from scipy.special import ndtri
import xarray as xr

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
import common  # noqa: E402
import contract  # noqa: E402

CONFIG_PATH = Path(__file__).resolve().parent / "config.json"
FILL = -32768
SCALE = 0.001
CDF_EPS = 1e-6
# Latitude rows computed at a time. The calibration holds the 240 baseline months of a band in
# several float64 copies: about 7 GB per 100 rows of the 7200 column grid, so 600 rows do not fit.
ROWS = 100
PET_VARIABLE = "et0"
# Aridity index P / ET0 below which a cell is hyper-arid (UNEP 1992): its water balance is the
# evapotranspiration alone and the index means nothing.
HYPER_ARID = 0.05
# A year of months needs far less: bands of the height of a timeChunked chunk read each chunk once.
MONTH_ROWS = 600
LICENSE = (
    "Derived by UNEP/GRID-Geneva from CHIRPS v3.0 (Climate Hazards Center, UC Santa Barbara) "
    "and ERA5-Land monthly averaged data (Copernicus Climate Change Service / ECMWF). "
    "Method: Vicente-Serrano et al. (2010), https://doi.org/10.1175/2009JCLI2909.1."
)


def load_config(path: Path = CONFIG_PATH) -> dict[str, Any]:
    return json.loads(path.read_text())


def params_name(config: dict[str, Any]) -> str:
    first, last = config["baseline"]
    return f"params_{first}_{last}"


def baseline_end(config: dict[str, Any]) -> np.datetime64:
    """The last month of the baseline: calibration needs the inputs up to it."""
    return np.datetime64(f"{config['baseline'][1]:04d}-12-01", "ns")


def calendar_months(times: np.ndarray) -> np.ndarray:
    return times.astype("datetime64[M]").astype(int) % 12


def rolling_sum_complete(values: np.ndarray, scale: int) -> np.ndarray:
    """Rolling sum along axis 0; NaN unless all `scale` months in the window are finite."""
    if scale < 1:
        raise ValueError("scale must be >= 1")
    finite = np.isfinite(values)
    zeros_shape = (1, *values.shape[1:])
    csum = np.concatenate([np.zeros(zeros_shape, dtype=np.float64),
                           np.cumsum(np.where(finite, values, 0.0), axis=0, dtype=np.float64)], axis=0)
    ccnt = np.concatenate([np.zeros(zeros_shape, dtype=np.int32),
                           np.cumsum(finite.astype(np.int32), axis=0)], axis=0)
    out = np.full(values.shape, np.nan, dtype=np.float64)
    if values.shape[0] < scale:
        return out
    totals = csum[scale:] - csum[:-scale]
    counts = ccnt[scale:] - ccnt[:-scale]
    out[scale - 1:] = np.where(counts == scale, totals, np.nan)
    return out


def fit_loglogistic_lmoments(samples: np.ndarray, min_samples: int) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Vectorized Generalized Logistic (3-parameter log-logistic) PWM/L-moments fit along axis 0.

    Uses Hosking's (1990) Generalized Logistic (GLO) parameterization (xi, alpha, kappa), matching
    the official R `SPEI` package (Vicente-Serrano et al. 2010 / Begueria et al. 2014): identical to
    the 3-parameter log-logistic for right-skewed samples (kappa < 0, beta = -1/kappa) and smooth
    without NaN holes for symmetric (kappa = 0) or left-skewed (kappa > 0) pixels.

    The probability-weighted moments w_s = E[X (1 - F)^s] are the unbiased estimators,
    w_s = 1/n sum_i C(n - i, s) / C(n - 1, s) x_(i), which Begueria et al. (2014) found to give
    better fits than the plotting-position estimator of the original formulation.
    """
    n_max = samples.shape[0]
    spatial = samples.shape[1:]
    flat = samples.reshape(n_max, -1).astype(np.float64)
    valid = np.isfinite(flat)
    count = valid.sum(axis=0)

    ordered = np.sort(np.where(valid, flat, np.inf), axis=0)
    idx = np.arange(1, n_max + 1, dtype=np.float64)[:, None]
    mask = idx <= count[None, :]
    n = np.maximum(count, 3)[None, :].astype(np.float64)
    above = np.where(mask, n - idx, 0.0)
    vals = np.where(mask, ordered, 0.0)

    w0 = vals.sum(axis=0) / n[0]
    w1 = (vals * above / (n - 1.0)).sum(axis=0) / n[0]
    w2 = (vals * above * (above - 1.0) / ((n - 1.0) * (n - 2.0))).sum(axis=0) / n[0]

    l1 = w0
    l2 = w0 - 2.0 * w1
    l3 = w0 - 6.0 * w1 + 6.0 * w2

    with np.errstate(invalid="ignore", divide="ignore"):
        kappa = np.where(l2 > 1e-12, -l3 / l2, np.nan)
        small = np.abs(kappa) < 1e-6
        safe_k = np.where(small, 1.0, kappa)
        g = np.where(small, 1.0, (np.pi * safe_k) / np.sin(np.pi * safe_k))
        alpha = l2 / g
        xi = np.where(small, l1, l1 - alpha * (1.0 - g) / safe_k)

    ok = (count >= max(min_samples, 3)) & np.isfinite(xi) & np.isfinite(alpha) & np.isfinite(kappa)
    ok &= (l2 > 1e-12) & (alpha > 0.0) & (np.abs(kappa) < 0.99)
    xi = np.where(ok, xi, np.nan).astype(np.float32).reshape(spatial)
    alpha = np.where(ok, alpha, np.nan).astype(np.float32).reshape(spatial)
    kappa = np.where(ok, kappa, np.nan).astype(np.float32).reshape(spatial)
    return xi, alpha, kappa


def loglogistic_to_spei(values: np.ndarray, xi: np.ndarray, alpha: np.ndarray,
                        kappa: np.ndarray) -> np.ndarray:
    """Evaluates Generalized Logistic (GLO) CDF and maps to standard normal SPEI."""
    x = values.astype(np.float64)
    loc = xi.astype(np.float64)
    scale = alpha.astype(np.float64)
    k = kappa.astype(np.float64)
    valid = np.isfinite(x) & np.isfinite(loc) & np.isfinite(scale) & np.isfinite(k) & (scale > 0)
    small = np.abs(k) < 1e-6
    safe_k = np.where(small, 1.0, k)
    with np.errstate(invalid="ignore", divide="ignore", over="ignore"):
        z = (x - loc) / scale
        u = 1.0 - safe_k * z
        y = np.where(small, z, np.where(u > 0.0, -np.log(np.where(u > 0.0, u, 1.0)) / safe_k, np.nan))
        cdf = 1.0 / (1.0 + np.exp(-y))
        out_of_bounds = (~small) & (u <= 0.0)
        cdf = np.where(out_of_bounds, np.where(k < 0.0, 0.0, 1.0), cdf)
    cdf = np.clip(cdf, CDF_EPS, 1.0 - CDF_EPS)
    spei = ndtri(cdf)
    return np.where(valid, spei, np.nan).astype(np.float32)


def interpolate_pet_to_chirps(pet: xr.DataArray, lat: np.ndarray, lon: np.ndarray) -> np.ndarray:
    """Bilinearly interpolates the ERA5-Land evapotranspiration (time, lat, lon) onto the 0.05° CHIRPS grid."""
    return pet.interp(latitude=lat, longitude=lon, method="linear").values.astype(np.float32)


def common_times(chirps_ds: xr.Dataset, era5_ds: xr.Dataset, first_year: int) -> np.ndarray:
    """Contiguous monthly timestamps from `first_year-01` present in both input stores."""
    c_times = chirps_ds["time"].values.astype("datetime64[M]")
    e_times = era5_ds["time"].values.astype("datetime64[M]")
    shared = np.intersect1d(c_times, e_times)
    start = np.datetime64(f"{first_year:04d}-01", "M")
    shared = shared[shared >= start]
    return shared.astype("datetime64[ns]")


def calibrate(config: dict[str, Any], target: common.Target, chirps_ds: xr.Dataset, era5_ds: xr.Dataset,
              *, rows: int = ROWS, force: bool = False) -> xr.Dataset:
    """Fits log-logistic (alpha, beta, gamma) per scale and calendar month on the baseline only."""
    if any(common.stored_times(target, name).size for name in common.STORE_NAMES):
        raise RuntimeError(f"{config['prefix']} already holds SPEI; a new calibration needs a new version")
    if not force and params_exists(config, target):
        raise RuntimeError(f"{params_name(config)}.zarr exists; pass --force to recompute it")

    first, last = config["baseline"]
    scales = [int(s) for s in config["scales"]]
    lat = chirps_ds["latitude"].values
    lon = chirps_ds["longitude"].values
    all_times = common_times(chirps_ds, era5_ds, config["firstYear"])
    base_start = np.datetime64(f"{first:04d}-01-01", "ns")
    base_end = np.datetime64(f"{last:04d}-12-01", "ns")
    # Include up to max(scales)-1 months before base_start if available (for CHIRPS 1981 start, none exist).
    load_times = all_times[all_times <= base_end]
    if load_times.size == 0 or load_times[-1] < base_end:
        raise RuntimeError(f"Inputs do not cover the full baseline {first}–{last}")
    months = calendar_months(load_times)
    in_base = (load_times >= base_start) & (load_times <= base_end)
    min_samples = math.ceil((last - first + 1) * 2 / 3)

    shape = (len(scales), 12, lat.size, lon.size)
    xi_all = np.full(shape, np.nan, dtype=np.float32)
    alpha_all = np.full(shape, np.nan, dtype=np.float32)
    kappa_all = np.full(shape, np.nan, dtype=np.float32)
    aridity = np.full((lat.size, lon.size), np.nan, dtype=np.float32)

    for r0 in range(0, lat.size, rows):
        r1 = min(r0 + rows, lat.size)
        band_lat = lat[r0:r1]
        p_band = chirps_ds["precipitation"].sel(time=load_times).isel(latitude=slice(r0, r1)).values.astype(np.float32)
        lat_pad = 0.2
        e_sub = era5_ds[PET_VARIABLE].sel(
            time=load_times,
            latitude=slice(float(band_lat[0]) - lat_pad, float(band_lat[-1]) + lat_pad),
        ).load()
        pet_band = interpolate_pet_to_chirps(e_sub, band_lat, lon)
        balance = (p_band - pet_band).astype(np.float32)
        with warnings.catch_warnings(), np.errstate(invalid="ignore", divide="ignore"):
            warnings.simplefilter("ignore", RuntimeWarning)   # all-fill cells: the sea
            aridity[r0:r1] = np.nanmean(p_band[in_base], axis=0) / np.nanmean(pet_band[in_base], axis=0)
        for s_idx, scale in enumerate(scales):
            rolled = rolling_sum_complete(balance, scale)
            for m in range(12):
                slots = np.flatnonzero((months == m) & in_base)
                xi, a, k = fit_loglogistic_lmoments(rolled[slots], min_samples)
                xi_all[s_idx, m, r0:r1] = xi
                alpha_all[s_idx, m, r0:r1] = a
                kappa_all[s_idx, m, r0:r1] = k
        print(f"calibrated rows {r0}–{r1} of {lat.size}", flush=True)

    hyper_arid = ~(aridity >= HYPER_ARID)
    for values in (xi_all, alpha_all, kappa_all):
        values[:, :, hyper_arid] = np.nan
    result = xr.Dataset(
        {
            "xi": (("scale", "month", "latitude", "longitude"), xi_all),
            "alpha": (("scale", "month", "latitude", "longitude"), alpha_all),
            "kappa": (("scale", "month", "latitude", "longitude"), kappa_all),
            "aridity": (("latitude", "longitude"), aridity, {
                "long_name": f"Aridity index P / ET0 over {first}–{last}",
                "comment": f"No parameters, so no SPEI, below {HYPER_ARID} (hyper-arid, UNEP 1992)"}),
        },
        coords={"scale": scales, "month": np.arange(1, 13), "latitude": lat, "longitude": lon},
        attrs={
            "title": f"SPEI Generalized Logistic L-moments parameters ({first}–{last})",
            "baseline": [first, last],
            "scales": scales,
            "method": "Generalized Logistic (GLO / 3-parameter log-logistic) PWM/L-moments (Vicente-Serrano et al. 2010)",
        },
    )
    result.to_zarr(target.store(params_name(config)), mode="w" if force else "w-",
                   consolidated=True, zarr_format=2)
    return result


def open_params(config: dict[str, Any], target: common.Target) -> xr.Dataset:
    return xr.open_zarr(target.store(params_name(config)), consolidated=True, zarr_format=2)


def params_exists(config: dict[str, Any], target: common.Target) -> bool:
    try:
        open_params(config, target)
    except (FileNotFoundError, KeyError, ValueError):
        return False
    return True


def encodings(scales: list[int]) -> dict[str, dict[str, Any]]:
    from numcodecs import Blosc

    compressor = Blosc(cname="lz4", clevel=5, shuffle=Blosc.SHUFFLE)
    result: dict[str, dict[str, Any]] = {
        "time": {"units": "hours since 1980-01-01 00:00:00", "calendar": "standard", "dtype": "int32"},
    }
    for s in scales:
        result[f"spei{s}"] = {"dtype": "int16", "_FillValue": FILL, "scale_factor": SCALE,
                              "compressors": (compressor,)}
    return result


def history_line(times: np.ndarray, baseline: list[int]) -> str:
    stamp = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    first, last = (str(value)[:7] for value in (times[0], times[-1]))
    return (f"{stamp}: months {first} to {last}; P (CHIRPS v3.0 0.05 deg) - ET0 (FAO-56 Penman-Monteith, ERA5-Land 0.1 deg "
            f"bilinearly interpolated to 0.05 deg); log-logistic L-moments fit per calendar month "
            f"on {baseline[0]}–{baseline[1]}; by zartigl scripts/to_zarr/derived/spei_chirps_era5")


def build_month_dataset(config: dict[str, Any], times_to_write: np.ndarray,
                        all_common: np.ndarray, chirps_ds: xr.Dataset, era5_ds: xr.Dataset,
                        params: xr.Dataset, *, rows: int = MONTH_ROWS) -> xr.Dataset:
    """Computes `spei3` and `spei12` for `times_to_write` in latitude bands."""
    scales = [int(s) for s in config["scales"]]
    max_scale = max(scales)
    lat = chirps_ds["latitude"].values
    lon = chirps_ds["longitude"].values

    first_idx = int(np.searchsorted(all_common, times_to_write[0]))
    last_idx = int(np.searchsorted(all_common, times_to_write[-1]))
    ctx_start = max(0, first_idx - (max_scale - 1))
    ctx_times = all_common[ctx_start:last_idx + 1]
    offset = first_idx - ctx_start
    out_months = calendar_months(times_to_write)

    arrays = {f"spei{s}": np.full((times_to_write.size, lat.size, lon.size), np.nan, dtype=np.float32)
              for s in scales}
    for r0 in range(0, lat.size, rows):
        r1 = min(r0 + rows, lat.size)
        band_lat = lat[r0:r1]
        p_band = chirps_ds["precipitation"].sel(time=ctx_times).isel(latitude=slice(r0, r1)).values.astype(np.float32)
        lat_pad = 0.2
        e_sub = era5_ds[PET_VARIABLE].sel(
            time=ctx_times,
            latitude=slice(float(band_lat[0]) - lat_pad, float(band_lat[-1]) + lat_pad),
        ).load()
        pet_band = interpolate_pet_to_chirps(e_sub, band_lat, lon)
        balance = (p_band - pet_band).astype(np.float32)
        for s_idx, scale in enumerate(scales):
            rolled = rolling_sum_complete(balance, scale)[offset:]
            xi_band = params["xi"].isel(scale=s_idx, latitude=slice(r0, r1)).values
            a_band = params["alpha"].isel(scale=s_idx, latitude=slice(r0, r1)).values
            k_band = params["kappa"].isel(scale=s_idx, latitude=slice(r0, r1)).values
            arrays[f"spei{scale}"][:, r0:r1] = loglogistic_to_spei(
                rolled, xi_band[out_months], a_band[out_months], k_band[out_months]
            )

    baseline = config["baseline"]
    variables = {
        f"spei{s}": (contract.DIMS, arrays[f"spei{s}"], {
            "long_name": f"{s}-month Standardized Precipitation-Evapotranspiration Index (CHIRPS v3.0 - ERA5-Land)",
            "units": "1",
            "comment": f"3-parameter log-logistic L-moments fit per calendar month on {baseline[0]}–{baseline[1]}; "
                       "P (CHIRPS 0.05 deg) minus the FAO-56 reference evapotranspiration (ERA5-Land, interpolated to 0.05 deg). "
                       "Fill in hyper-arid cells. Not a water table.",
        })
        for s in scales
    }
    ds = xr.Dataset(variables, coords={"time": times_to_write, "latitude": lat, "longitude": lon})
    ds["latitude"].attrs = {"standard_name": "latitude", "units": "degrees_north"}
    ds["longitude"].attrs = {"standard_name": "longitude", "units": "degrees_east"}
    ds.attrs = {
        "title": "SPEI-3 and SPEI-12 from CHIRPS v3.0 precipitation and ERA5-Land reference evapotranspiration (0.05 deg)",
        "source": f"Derived from {config['chirpsPrefix']} (CHIRPS v3.0) and {config['era5Prefix']} (ERA5-Land)",
        "license": LICENSE,
        "history": history_line(times_to_write, baseline),
        "references": "https://doi.org/10.1175/2009JCLI2909.1",
    }
    return ds


def input_targets(config: dict[str, Any], chirps_local: str | None = None,
                  era5_local: str | None = None) -> dict[str, common.Target]:
    """The CHIRPS and ERA5-Land stores, by the name to report them under."""
    return {
        chirps_local or config["chirpsPrefix"]:
            common.local_target(Path(chirps_local)) if chirps_local else common.bucket_target(config["chirpsPrefix"]),
        era5_local or config["era5Prefix"]:
            common.local_target(Path(era5_local)) if era5_local else common.bucket_target(config["era5Prefix"]),
    }


def missing_inputs(targets: dict[str, common.Target]) -> list[str]:
    """Inputs with no month stored yet: their first build has not started."""
    return [name for name, target in targets.items() if not common.stored_times(target, "timeChunked").size]


def open_inputs(config: dict[str, Any], chirps_local: str | None = None,
                era5_local: str | None = None) -> tuple[xr.Dataset, xr.Dataset]:
    c_target, e_target = input_targets(config, chirps_local, era5_local).values()
    return common.open_store(c_target, "timeChunked"), common.open_store(e_target, "timeChunked")


def plan(config: dict[str, Any], target: common.Target, chirps_ds: xr.Dataset, era5_ds: xr.Dataset) -> str:
    shared = common_times(chirps_ds, era5_ds, config["firstYear"])
    parts = []
    for name in common.STORE_NAMES:
        stored = common.stored_times(target, name)
        parts.append(f"{name} until {str(stored[-1])[:7]}" if stored.size else f"{name} missing")
    cal = f"{params_name(config)} {'ready' if params_exists(config, target) else 'missing'}"
    avail = f"{str(shared[0])[:7]}–{str(shared[-1])[:7]}" if shared.size else "none"
    return f"{config['prefix']}: {', '.join(parts)}; {cal}; inputs {avail}"


def run(config: dict[str, Any], target: common.Target, chirps_ds: xr.Dataset, era5_ds: xr.Dataset,
        *, budget: float = float("inf"), rows: int = ROWS, max_years: int | None = None) -> None:
    deadline = time.monotonic() + budget
    shared = common_times(chirps_ds, era5_ds, config["firstYear"])
    if params_exists(config, target):
        params = open_params(config, target)
    elif any(common.stored_times(target, name).size for name in common.STORE_NAMES):
        raise RuntimeError(f"{params_name(config)}.zarr is missing but stores exist; a new version is needed")
    elif not shared.size or shared[-1] < baseline_end(config):
        # The inputs are still being built: nothing is fitted on a partial baseline.
        print(f"Waiting for inputs until {str(baseline_end(config))[:7]}; "
              f"common months so far: {str(shared[-1])[:7] if shared.size else 'none'}", flush=True)
        return
    else:
        print(f"{params_name(config)}.zarr missing: calibrating first", flush=True)
        params = calibrate(config, target, chirps_ds, era5_ds, rows=rows)

    if not shared.size:
        print("No common months in CHIRPS and ERA5-Land yet", flush=True)
        return

    # Process year by year so memory and budgets stay bounded.
    years = sorted({int(str(t)[:4]) for t in shared})
    processed_years = 0
    for year in years:
        if max_years is not None and processed_years >= max_years:
            break
        if time.monotonic() > deadline:
            print(f"Budget reached before {year}", flush=True)
            break
        year_times = shared[np.array([int(str(t)[:4]) == year for t in shared])]
        wrote_any = False
        # Both stores usually wait for the same months: those are computed once.
        computed: tuple[bytes, xr.Dataset] | None = None
        for store, chunks in config["stores"].items():
            existing = common.stored_times(target, store)
            if existing.size:
                nxt = (existing[-1].astype("datetime64[M]") + np.timedelta64(1, "M")).astype("datetime64[ns]")
                todo = year_times[year_times >= nxt]
            else:
                todo = year_times
            if not todo.size:
                continue
            if computed is None or computed[0] != todo.tobytes():
                computed = (todo.tobytes(), build_month_dataset(config, todo, shared, chirps_ds, era5_ds, params))
            part = computed[1]
            if existing.size:
                part.attrs["history"] = history_line(np.concatenate([existing[:1], todo[-1:]]), config["baseline"])
            specs = encodings([int(s) for s in config["scales"]])
            sizes = {dim: chunks[dim] for dim in ("latitude", "longitude")}
            steps = common.append_chunks(existing.size, part.sizes["time"], chunks["time"])
            common.write(part.chunk({"time": steps, **sizes}), target, store, chunks, specs, append=bool(existing.size))
            wrote_any = True
            print(f"{year} {store}: {str(todo[0])[:7]} to {str(todo[-1])[:7]}", flush=True)
        if wrote_any:
            processed_years += 1


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    for name, text in (("calibrate", "fit the 1981-2000 log-logistic parameters"),
                       ("plan", "show stored months and common input range"),
                       ("run", "append new SPEI months to both stores"),
                       ("sync-geo", "nothing to do: run writes both stores")):
        command = commands.add_parser(name, help=text)
        command.add_argument("--local", help="use this directory instead of the bucket")
        command.add_argument("--chirps-local", help="local directory of CHIRPS stores (for dry runs)")
        command.add_argument("--era5-local", help="local directory of ERA5-Land stores (for dry runs)")
        command.add_argument("--budget", type=common.parse_budget, default="5h")
        command.add_argument("--force", action="store_true")
        command.add_argument("--rows", type=int, default=ROWS,
                             help="latitude rows computed at a time; memory grows with it")
        if name == "run":
            command.add_argument("--max-years", type=int)
    args = parser.parse_args()
    config = load_config()
    if args.command == "sync-geo":
        print("geoChunked.zarr is written by run", flush=True)
        return
    target = common.target_from_args(args, config["prefix"])
    missing = missing_inputs(input_targets(config, args.chirps_local, args.era5_local))
    if missing and args.command != "calibrate":
        print(f"{config['prefix']}: inputs not published yet: {', '.join(missing)}", flush=True)
        return
    chirps_ds, era5_ds = open_inputs(config, args.chirps_local, args.era5_local)
    if args.command == "calibrate":
        calibrate(config, target, chirps_ds, era5_ds, rows=args.rows, force=args.force)
        print(f"{params_name(config)}.zarr written", flush=True)
    elif args.command == "plan":
        print(plan(config, target, chirps_ds, era5_ds), flush=True)
    else:
        run(config, target, chirps_ds, era5_ds, budget=args.budget, rows=args.rows, max_years=args.max_years)


if __name__ == "__main__":
    main()
