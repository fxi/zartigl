#!/usr/bin/env python3
# /// script
# requires-python = ">=3.12"
# dependencies = [
#   "boto3>=1.35",
#   "cdsapi>=0.7",
#   "dask[array]>=2025.1",
#   "fsspec>=2025.3",
#   "netcdf4>=1.7",
#   "numcodecs>=0.15",
#   "numpy>=2.0",
#   "requests>=2.32",
#   "s3fs>=2025.3",
#   "xarray>=2025.1",
#   "zarr>=3",
# ]
# ///
"""ERA5-Land monthly means (C3S / CDS) → Zarr on the zartigl bucket.

Downloads annual NetCDF batches from the Copernicus Climate Data Store
(`reanalysis-era5-land-monthly-means`) on the native 0.1° global land grid,
applies explicit unit and sign conversions, and stores both absolute fields and
departures from the 1981–2000 calendar-month climatology:

- `tas` (degC): 2 m air temperature (`K - 273.15`)
- `ssrd` (W m-2): surface solar radiation downwards (`J m-2 / 86400`)
- `pev` (mm): monthly total potential evaporation (`-1000 * m * days_in_month`, positive upward)
- `swvl1` (m3 m-3): volumetric soil water layer 1 (0–7 cm)
- `tas_anom`, `ssrd_anom`, `pev_anom`, `swvl1_anom`: departures from 1981–2000 monthly climatology.

Authentication uses `CDS_KEY` (environment or `.env`) or `~/.cdsapirc`.

Usage:
  uv run scripts/to_zarr/ecmwf/era5_land/convert.py climatology [--local DIR] [--force]
  uv run scripts/to_zarr/ecmwf/era5_land/convert.py plan [--local DIR]
  uv run scripts/to_zarr/ecmwf/era5_land/convert.py run [--budget 90m] [--max-years N] [--local DIR]
  uv run scripts/to_zarr/ecmwf/era5_land/convert.py sync-geo   # no-op: run writes geoChunked too
"""

from __future__ import annotations

import argparse
import calendar
from datetime import date, datetime, timezone
import json
import math
import os
from pathlib import Path
import shutil
import sys
import tempfile
import time
from typing import Any, Callable, Iterable, Iterator
import zipfile

import numpy as np
import xarray as xr

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
import common  # noqa: E402
import contract  # noqa: E402

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from s3_bucket import ROOT, read_dotenv  # noqa: E402

CONFIG_PATH = Path(__file__).resolve().parent / "config.json"
CDS_URL = "https://cds.climate.copernicus.eu/api"
FILL = -32768
FIELDS = ("tas", "ssrd", "pev", "swvl1")
CDS_VARIABLES = [
    "2m_temperature",
    "surface_solar_radiation_downwards",
    "potential_evaporation",
    "volumetric_soil_water_layer_1",
]
SOURCE_NAMES = {"tas": "t2m", "ssrd": "ssrd", "pev": "pev", "swvl1": "swvl1"}
CDS_NAMES = {"ssrd": "surface_solar_radiation_downwards", "pev": "potential_evaporation"}
# Fields accumulated over the day. Their monthly means of September 2022 to February 2024 are wrong
# (about 0.56 of the daily total) in "monthly_averaged_reanalysis": known issue 7 of
# https://confluence.ecmwf.int/display/CKB/ERA5-Land:+data+documentation, which gives the means by
# hour of day at 00:00 as the correct values.
ACCUMULATED = ("ssrd", "pev")
FAULTY_ACCUMULATIONS = ((2022, 9), (2024, 2))
SCALES = {
    "tas": 0.01,
    "tas_anom": 0.005,
    "ssrd": 0.05,
    "ssrd_anom": 0.05,
    "pev": 0.2,
    "pev_anom": 0.2,
    "swvl1": 0.0001,
    "swvl1_anom": 0.0001,
}
KELVIN = 273.15
SECONDS_PER_DAY = 86400.0
LICENSE = (
    "Generated using Copernicus Climate Change Service information (ERA5-Land monthly averaged data). "
    "Neither the European Commission nor ECMWF is responsible for any use that may be made of the "
    "Copernicus information or data it contains. Cite Muñoz Sabater, J. (2019), "
    "https://doi.org/10.24381/cds.68d2bb30. Re-packaged by UNEP/GRID-Geneva."
)

Fetcher = Callable[[dict[str, Any], int, Path, list[int]], Path | None]


def load_config(path: Path = CONFIG_PATH) -> dict[str, Any]:
    return json.loads(path.read_text())


def cds_client() -> Any:
    import cdsapi

    key = os.environ.get("CDS_KEY") or read_dotenv(ROOT / ".env").get("CDS_KEY")
    if key:
        return cdsapi.Client(url=CDS_URL, key=key, quiet=True)
    return cdsapi.Client(url=CDS_URL, quiet=True)


def last_available(dataset_id: str) -> date:
    """End of the dataset's temporal extent in the public CDS catalogue."""
    import requests

    response = requests.get(f"{CDS_URL}/catalogue/v1/collections/{dataset_id}", timeout=60)
    response.raise_for_status()
    end = response.json()["extent"]["temporal"]["interval"][0][1]
    return date.fromisoformat(end[:10])


def retrieve(config: dict[str, Any], request: dict[str, Any], directory: Path, name: str) -> Path:
    """One CDS request as a single NetCDF file; a zip of several files is merged."""
    target = directory / f"{name}.nc"
    cds_client().retrieve(config["dataset"], request, str(target))
    if not zipfile.is_zipfile(target):
        return target
    extract = directory / f"{name}-unzip"
    extract.mkdir(exist_ok=True)
    with zipfile.ZipFile(target) as archive:
        archive.extractall(extract)
    nc_files = sorted(extract.glob("*.nc"))
    if not nc_files:
        raise RuntimeError(f"ERA5-Land {name}: zip contained no NetCDF files")
    if len(nc_files) == 1:
        return nc_files[0]
    merged = directory / f"{name}-merged.nc"
    datasets = [xr.open_dataset(path) for path in nc_files]
    try:
        xr.merge(datasets, compat="override").to_netcdf(merged)
    finally:
        for ds in datasets:
            ds.close()
    return merged


def faulty_months(year: int, months: list[int]) -> list[int]:
    """Months whose accumulated fields are wrong in the monthly means (FAULTY_ACCUMULATIONS)."""
    first, last = FAULTY_ACCUMULATIONS
    return [month for month in months if first <= (year, month) <= last]


def time_name(ds: xr.Dataset) -> str:
    return "valid_time" if "valid_time" in ds.dims or "valid_time" in ds.coords else "time"


def replace_accumulations(path: Path, fixed: Path, destination: Path) -> Path:
    """Copy of the monthly means `path` with the accumulated fields of the months in `fixed`."""
    with xr.open_dataset(path) as source, xr.open_dataset(fixed) as other:
        data, good = source.load(), other.load()
    months = data[time_name(data)].values.astype("datetime64[M]")
    replaced = np.isin(months, good[time_name(good)].values.astype("datetime64[M]"))
    if replaced.sum() != good.sizes[time_name(good)]:
        raise RuntimeError("the by-hour-of-day months are not all in the monthly means")
    for name in ACCUMULATED:
        variable = SOURCE_NAMES[name]
        values = data[variable].transpose(time_name(data), ...).values.copy()
        ratio = float(np.nanmean(good[variable].values) / np.nanmean(values[replaced]))
        values[replaced] = good[variable].transpose(time_name(good), ...).values
        data[variable] = (data[variable].transpose(time_name(data), ...).dims, values, data[variable].attrs)
        print(f"{variable}: {int(replaced.sum())} months from the by-hour-of-day means, "
              f"{ratio:.2f} times the faulty monthly means", flush=True)
    data.to_netcdf(destination)
    return destination


def fetch_year(config: dict[str, Any], year: int, directory: Path, months: list[int]) -> Path | None:
    """Downloads one year (or subset of months) of ERA5-Land monthly means from CDS.

    The accumulated fields of September 2022 to February 2024 are wrong in the monthly means, a
    known issue ECMWF does not correct: they are read from the means by hour of day, at 00:00.
    """
    if not months:
        return None
    request = {
        "product_type": ["monthly_averaged_reanalysis"],
        "variable": CDS_VARIABLES,
        "year": [f"{year:04d}"],
        "month": [f"{month:02d}" for month in months],
        "time": ["00:00"],
        "data_format": "netcdf",
        "download_format": "unarchived",
    }
    path = retrieve(config, request, directory, f"era5-land-{year}")
    faulty = faulty_months(year, months)
    if not faulty:
        return path
    fixed = retrieve(config, {
        **request,
        "product_type": ["monthly_averaged_reanalysis_by_hour_of_day"],
        "variable": [CDS_NAMES[name] for name in ACCUMULATED],
        "month": [f"{month:02d}" for month in faulty],
    }, directory, f"era5-land-{year}-accumulations")
    return replace_accumulations(path, fixed, directory / f"era5-land-{year}-corrected.nc")


def days_in_month_array(times: np.ndarray) -> np.ndarray:
    """Number of calendar days for each timestamp in `times`."""
    days = []
    for value in times:
        iso = str(value.astype("datetime64[D]"))
        year, month = int(iso[:4]), int(iso[5:7])
        days.append(calendar.monthrange(year, month)[1])
    return np.array(days, dtype=np.float32)


def read_year(path: Path) -> xr.Dataset:
    """Reads an ERA5-Land NetCDF file into converted (time, latitude, longitude) fields."""
    with xr.open_dataset(path) as source:
        ds = source.load()
    time_coord = "valid_time" if "valid_time" in ds.dims or "valid_time" in ds.coords else "time"
    renames = {}
    if time_coord != "time":
        renames[time_coord] = "time"
    if "lat" in ds.dims:
        renames["lat"] = "latitude"
    if "lon" in ds.dims:
        renames["lon"] = "longitude"
    if renames:
        ds = ds.rename(renames)
    if "time" not in ds.dims:
        ds = ds.expand_dims("time")
    lon = ds["longitude"].values.astype(np.float64)
    lon = np.where(lon >= 180.0, lon - 360.0, lon)
    times = ds["time"].values.astype("datetime64[M]").astype("datetime64[ns]")
    ds = ds.assign_coords(
        time=times,
        latitude=np.round(ds["latitude"].values.astype(np.float64), 4),
        longitude=np.round(lon, 4),
    ).sortby(["latitude", "longitude", "time"])

    n_days = days_in_month_array(ds["time"].values)[:, None, None]
    t2m = ds[SOURCE_NAMES["tas"]].transpose("time", "latitude", "longitude").values.astype(np.float32)
    ssrd = ds[SOURCE_NAMES["ssrd"]].transpose("time", "latitude", "longitude").values.astype(np.float32)
    pev = ds[SOURCE_NAMES["pev"]].transpose("time", "latitude", "longitude").values.astype(np.float32)
    swvl1 = ds[SOURCE_NAMES["swvl1"]].transpose("time", "latitude", "longitude").values.astype(np.float32)

    return xr.Dataset(
        {
            "tas": (contract.DIMS, (t2m - KELVIN).astype(np.float32)),
            "ssrd": (contract.DIMS, (ssrd / SECONDS_PER_DAY).astype(np.float32)),
            "pev": (contract.DIMS, (-1000.0 * pev * n_days).astype(np.float32)),
            "swvl1": (contract.DIMS, swvl1.astype(np.float32)),
        },
        coords={
            "time": ds["time"].values,
            "latitude": ds["latitude"].values,
            "longitude": ds["longitude"].values,
        },
    )


def climatology_name(config: dict[str, Any]) -> str:
    first, last = config["baseline"]
    return f"climatology_{first}_{last}"


def calendar_months(times: np.ndarray) -> np.ndarray:
    return times.astype("datetime64[M]").astype(int) % 12


def climatology(years: Iterable[xr.Dataset]) -> xr.Dataset:
    """Calendar-month mean of each field over the baseline years, fill where < 2/3 years valid."""
    sums: dict[str, np.ndarray] = {}
    counts: dict[str, np.ndarray] = {}
    seen: list[int] = []
    grid: xr.Dataset | None = None
    for year in years:
        if year.sizes["time"] != 12:
            raise RuntimeError(f"{str(year['time'].values[0])[:4]} has {year.sizes['time']} months, not 12")
        grid = grid if grid is not None else year.isel(time=0)
        for axis in ("latitude", "longitude"):
            if not np.array_equal(year[axis].values, grid[axis].values):
                raise RuntimeError(f"{str(year['time'].values[0])[:4]}: {axis} differs from the first year")
        seen.append(int(str(year["time"].values[0])[:4]))
        months = calendar_months(year["time"].values)
        if sorted(months.tolist()) != list(range(12)):
            raise RuntimeError(f"{seen[-1]}: months {months + 1} are not January to December")
        for name in FIELDS:
            values = year[name].values
            if name not in sums:
                shape = (12, *values.shape[1:])
                sums[name], counts[name] = np.zeros(shape, np.float64), np.zeros(shape, np.int16)
            valid = np.isfinite(values)
            sums[name][months] += np.where(valid, values, 0.0)
            counts[name][months] += valid
    if grid is None:
        raise RuntimeError("no year to average")
    minimum = math.ceil(len(seen) * 2 / 3)
    first, last = seen[0], seen[-1]
    result = xr.Dataset(
        {
            name: (("month", "latitude", "longitude"),
                   np.where(counts[name] >= minimum, sums[name] / np.maximum(counts[name], 1), np.nan)
                   .astype(np.float32))
            for name in FIELDS
        },
        coords={"month": np.arange(1, 13), "latitude": grid["latitude"].values,
                "longitude": grid["longitude"].values},
    )
    result.attrs = {
        "title": f"ERA5-Land monthly climatology {first}–{last}",
        "baseline": [first, last],
        "comment": f"Mean of each calendar month over {first}–{last}, fill where fewer than "
                   f"{minimum} of {len(seen)} years are valid. Input of the zartigl ERA5-Land "
                   "anomalies, not a published layer.",
    }
    return result


def write_climatology(config: dict[str, Any], target: common.Target, *, fetch: Fetcher | None = None,
                      force: bool = False) -> xr.Dataset:
    first, last = config["baseline"]
    if any(common.stored_times(target, name).size for name in common.STORE_NAMES):
        raise RuntimeError(f"{config['prefix']} already holds anomalies; a new climatology needs a new version")
    if not force and climatology_exists(config, target):
        raise RuntimeError(f"{climatology_name(config)}.zarr exists; pass --force to recompute it")

    def years() -> Iterator[xr.Dataset]:
        for year in range(first, last + 1):
            workdir = Path(tempfile.mkdtemp(prefix=f"era5-{year}-"))
            try:
                path = (fetch or fetch_year)(config, year, workdir, list(range(1, 13)))
                if path is None:
                    raise RuntimeError(f"ERA5-Land {year} is missing")
                data = read_year(path)
            finally:
                shutil.rmtree(workdir, ignore_errors=True)
            print(f"{year}: read", flush=True)
            yield data

    result = climatology(years())
    result.to_zarr(target.store(climatology_name(config)), mode="w" if force else "w-",
                   consolidated=True, zarr_format=2)
    return result


def open_climatology(config: dict[str, Any], target: common.Target) -> xr.Dataset:
    return xr.open_zarr(target.store(climatology_name(config)), consolidated=True, zarr_format=2)


def climatology_exists(config: dict[str, Any], target: common.Target) -> bool:
    try:
        open_climatology(config, target)
    except (FileNotFoundError, KeyError, ValueError):
        return False
    return True


def load_climatology(config: dict[str, Any], target: common.Target) -> xr.Dataset:
    if not climatology_exists(config, target):
        raise RuntimeError(f"{climatology_name(config)}.zarr is missing: run `convert.py climatology` first")
    return open_climatology(config, target).load()


def history_line(times: np.ndarray, baseline: list[int]) -> str:
    stamp = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    first, last = (str(value)[:7] for value in (times[0], times[-1]))
    return (f"{stamp}: months {first} to {last} from C3S CDS reanalysis-era5-land-monthly-means; "
            "tas = t2m - 273.15 (degC), ssrd = ssrd / 86400 (W m-2), "
            "pev = -1000 * pev * days_in_month (mm, positive upward), swvl1 (m3 m-3); "
            f"*_anom are departures from the {baseline[0]}–{baseline[1]} monthly climatology; "
            "by zartigl scripts/to_zarr/ecmwf/era5_land")


def dataset(data: xr.Dataset, normals: xr.Dataset) -> xr.Dataset:
    """Decoded ERA5-Land fields and anomalies with store coordinates and CF attributes."""
    for axis in ("latitude", "longitude"):
        if not np.array_equal(data[axis].values, normals[axis].values):
            raise RuntimeError(f"{axis} of the months differs from the climatology")
    months = calendar_months(data["time"].values)
    baseline = [int(year) for year in normals.attrs["baseline"]]
    reference = f"Departure from the {baseline[0]}–{baseline[1]} monthly climatology of the same calendar month"
    meta = {
        "tas": ("2 m air temperature (ERA5-Land monthly mean)", "degC", None),
        "ssrd": ("Surface solar radiation downwards (ERA5-Land monthly mean flux)", "W m-2",
                 "Daily-mean accumulation in J m-2 divided by 86400 s"),
        "pev": ("Monthly total potential evaporation (ERA5-Land)", "mm",
                "Positive upward (-1000 * m/day * days_in_month); comparable to monthly precipitation for P - PET"),
        "swvl1": ("Volumetric soil water layer 1, 0-7 cm (ERA5-Land monthly mean)", "m3 m-3",
                  "Top-layer soil moisture, not a water-table depth"),
    }
    variables: dict[str, Any] = {}
    for name in FIELDS:
        abs_vals = data[name].values.astype(np.float32)
        anom_vals = (abs_vals - normals[name].values[months]).astype(np.float32)
        for var_name, arr in ((name, abs_vals), (f"{name}_anom", anom_vals)):
            limit = 32767 * SCALES[var_name]
            if np.nanmax(np.abs(arr), initial=0) >= limit:
                raise RuntimeError(f"{var_name} beyond ±{limit:g}: the int16 packing would overflow")
        long_name, units, comment = meta[name]
        attrs: dict[str, Any] = {"long_name": long_name, "units": units}
        if comment:
            attrs["comment"] = comment
        variables[name] = (contract.DIMS, abs_vals, attrs)
        variables[f"{name}_anom"] = (contract.DIMS, anom_vals, {
            "long_name": f"{long_name} anomaly",
            "units": units,
            "comment": reference,
        })
    result = xr.Dataset(
        variables,
        coords={"time": data["time"].values, "latitude": data["latitude"].values,
                "longitude": data["longitude"].values},
    )
    result["latitude"].attrs = {"standard_name": "latitude", "units": "degrees_north"}
    result["longitude"].attrs = {"standard_name": "longitude", "units": "degrees_east"}
    result.attrs = {
        "title": "ERA5-Land monthly global climate variables and 1981-2000 anomalies",
        "source": "Copernicus Climate Change Service (C3S) ERA5-Land monthly averaged data "
                  "(https://cds.climate.copernicus.eu/datasets/reanalysis-era5-land-monthly-means)",
        "license": LICENSE,
        "history": history_line(data["time"].values, baseline),
        "comment": f"Monthly means/totals and departures from the {baseline[0]}–{baseline[1]} monthly climatology. "
                   "Months are stamped at their first day.",
        "references": "https://doi.org/10.24381/cds.68d2bb30",
    }
    return result


def encodings(names: list[str]) -> dict[str, dict[str, Any]]:
    from numcodecs import Blosc

    compressor = Blosc(cname="lz4", clevel=5, shuffle=Blosc.SHUFFLE)
    result: dict[str, dict[str, Any]] = {
        "time": {"units": "hours since 1980-01-01 00:00:00", "calendar": "standard", "dtype": "int32"},
    }
    for name in names:
        result[name] = {"dtype": "int16", "_FillValue": FILL, "scale_factor": SCALES[name],
                        "compressors": (compressor,)}
    return result


def last_stored(target: common.Target) -> dict[str, np.datetime64 | None]:
    result = {}
    for name in common.STORE_NAMES:
        times = common.stored_times(target, name)
        result[name] = times[-1] if times.size else None
    return result


def next_month(value: np.datetime64) -> np.datetime64:
    return (value.astype("datetime64[M]") + np.timedelta64(1, "M")).astype("datetime64[ns]")


def pending_year_months(config: dict[str, Any], target: common.Target, end_date: date) -> list[tuple[int, list[int]]]:
    """Years and available months to fetch, up to `end_date` (inclusive)."""
    lasts = list(last_stored(target).values())
    if any(value is None for value in lasts):
        start_year, start_month = config["firstYear"], 1
    else:
        nxt = str(min(next_month(value) for value in lasts))[:7]
        start_year, start_month = int(nxt[:4]), int(nxt[5:7])
    result: list[tuple[int, list[int]]] = []
    for year in range(start_year, end_date.year + 1):
        m_first = start_month if year == start_year else 1
        m_last = end_date.month if year == end_date.year else 12
        if m_first <= m_last:
            result.append((year, list(range(m_first, m_last + 1))))
    return result


def write_months(config: dict[str, Any], target: common.Target, data: xr.Dataset,
                 normals: xr.Dataset) -> list[str]:
    written = []
    for store, chunks in config["stores"].items():
        times = common.stored_times(target, store)
        start = next_month(times[-1]) if times.size else np.datetime64(f"{config['firstYear']}-01-01", "ns")
        months = data.isel(time=data["time"].values >= start)
        if not months.sizes["time"]:
            continue
        first = start.astype("datetime64[M]")
        expected = np.arange(first, first + np.timedelta64(months.sizes["time"], "M"))
        if not np.array_equal(months["time"].values.astype("datetime64[M]"), expected):
            raise RuntimeError(f"{store}: months {months['time'].values} do not follow {str(start)[:7]} without a hole")
        part = dataset(months, normals)
        if times.size:
            part.attrs["history"] = history_line(np.concatenate([times[:1], months["time"].values[-1:]]),
                                                 config["baseline"])
        specs = encodings(list(part.data_vars))
        sizes = {dim: chunks[dim] for dim in ("latitude", "longitude")}
        steps = common.append_chunks(times.size, part.sizes["time"], chunks["time"])
        common.write(part.chunk({"time": steps, **sizes}), target, store, chunks, specs, append=bool(times.size))
        written.append(f"{store}: {str(months['time'].values[0])[:7]} to {str(months['time'].values[-1])[:7]}")
    return written


def plan(config: dict[str, Any], target: common.Target, end_date: date | None = None) -> str:
    end = end_date or last_available(config["dataset"])
    lasts = last_stored(target)
    have = ", ".join(f"{name} until {str(value)[:7]}" if value is not None else f"{name} missing"
                     for name, value in lasts.items())
    pending = pending_year_months(config, target, end)
    normals = f"{climatology_name(config)} {'ready' if climatology_exists(config, target) else 'missing'}"
    span = f"{pending[0][0]}–{pending[-1][0]}" if pending else "nothing"
    return f"{config['prefix']}: {have}; {normals}; CDS until {end.isoformat()[:7]}; run reads {span}"


def run(config: dict[str, Any], target: common.Target, *, end_date: date | None = None,
        fetch: Fetcher = fetch_year, budget: float = float("inf"), max_years: int | None = None) -> None:
    end = end_date or last_available(config["dataset"])
    deadline = time.monotonic() + budget
    if climatology_exists(config, target):
        normals = load_climatology(config, target)
    elif any(common.stored_times(target, name).size for name in common.STORE_NAMES):
        raise RuntimeError(f"{climatology_name(config)}.zarr is missing but the stores hold anomalies "
                           "computed from it; a new climatology needs a new store version")
    else:
        print(f"{climatology_name(config)}.zarr missing: computing it first", flush=True)
        normals = write_climatology(config, target, fetch=fetch)
    pending = pending_year_months(config, target, end)[:max_years]
    for year, months in pending:
        if time.monotonic() > deadline:
            print(f"Budget reached before {year}", flush=True)
            break
        workdir = Path(tempfile.mkdtemp(prefix=f"era5-{year}-"))
        try:
            path = fetch(config, year, workdir, months)
            if path is None:
                print(f"{year}: no data returned", flush=True)
                break
            written = write_months(config, target, read_year(path), normals)
        finally:
            shutil.rmtree(workdir, ignore_errors=True)
        print(f"{year}: " + ("; ".join(written) or "no new month"), flush=True)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    for name, text in (("climatology", "compute the baseline climatology the anomalies need"),
                       ("plan", "show the stored months and the CDS years to read"),
                       ("run", "append the new months to both stores"),
                       ("sync-geo", "nothing to do: run writes both stores")):
        command = commands.add_parser(name, help=text)
        command.add_argument("--local", help="use this directory instead of the bucket")
        command.add_argument("--budget", type=common.parse_budget, default="5h",
                             help="time after which no new year starts")
        command.add_argument("--force", action="store_true",
                             help="climatology: overwrite it; otherwise accepted for the shared workflow")
        if name == "run":
            command.add_argument("--max-years", type=int, help="stop after this many years")
    args = parser.parse_args()
    config = load_config()
    if args.command == "sync-geo":
        print("geoChunked.zarr is written by run", flush=True)
        return
    target = common.target_from_args(args, config["prefix"])
    if args.command == "climatology":
        write_climatology(config, target, force=args.force)
        print(f"{climatology_name(config)}.zarr written", flush=True)
    elif args.command == "plan":
        print(plan(config, target), flush=True)
    else:
        run(config, target, budget=args.budget, max_years=args.max_years)


if __name__ == "__main__":
    main()
