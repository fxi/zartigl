#!/usr/bin/env python3
# /// script
# requires-python = ">=3.12"
# dependencies = [
#   "boto3>=1.35",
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
"""CHIRPS v3.0 monthly global precipitation (CHC / UCSB) → Zarr on the zartigl bucket.

CHIRPS v3.0 publishes one global 0.05° NetCDF file per year (`chirps-v3.0.<year>.monthly.nc`)
over 60° S–60° N, 180° W–180° E, from 1981 on. Months are stamped at their first day.

One store holds two variables on the same time axis and grid:
- `precipitation` (time, latitude, longitude): monthly total precipitation in mm;
- `precipitation_anom` (time, latitude, longitude): departure from the `baseline`
  calendar-month climatology (1981–2000, no 1980 fabricated).

Usage:
  uv run scripts/to_zarr/chc/chirps_v3/convert.py climatology [--local DIR] [--force]
  uv run scripts/to_zarr/chc/chirps_v3/convert.py plan [--local DIR]
  uv run scripts/to_zarr/chc/chirps_v3/convert.py run [--budget 90m] [--max-years N] [--local DIR]
  uv run scripts/to_zarr/chc/chirps_v3/convert.py sync-geo   # no-op: run writes geoChunked too
"""

from __future__ import annotations

import argparse
from datetime import date, datetime, timezone
import json
import math
from pathlib import Path
import shutil
import sys
import tempfile
import time
from typing import Any, Callable, Iterable, Iterator

import numpy as np
import xarray as xr

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
import common  # noqa: E402
import contract  # noqa: E402

CONFIG_PATH = Path(__file__).resolve().parent / "config.json"
FILL = -32768
SCALES = {"precipitation": 0.2, "precipitation_anom": 0.2}
RETRY_STATUS = frozenset({429, 500, 502, 503, 504})
LICENSE = (
    "Data provided by the Climate Hazards Center, UC Santa Barbara (CHIRPS v3.0, "
    "https://www.chc.ucsb.edu/data/chirps3). Cite Funk, C. et al. (2015) The climate hazards "
    "infrared precipitation with stations — a new environmental record for monitoring extremes, "
    "Scientific Data 2, 150066, https://doi.org/10.1038/sdata.2015.66. Re-packaged by UNEP/GRID-Geneva."
)

Fetcher = Callable[[dict[str, Any], int, Path], Path | None]


def load_config(path: Path = CONFIG_PATH) -> dict[str, Any]:
    return json.loads(path.read_text())


def retry_wait(response: Any, attempt: int) -> float:
    """Seconds before the next attempt: the server's Retry-After, else 30 s doubling, at most 10 min."""
    try:
        return min(600.0, max(1.0, float(response.headers.get("Retry-After", ""))))
    except ValueError:
        return min(600.0, 30.0 * 2 ** attempt)


def download(url: str, destination: Path, *, attempts: int = 6) -> Path | None:
    """Downloads a year file, or returns None on 404 (not published yet).

    The CHC server limits the request rate (429) during a first build, which reads one file
    per year: those answers and 5xx are tried again after a wait.
    """
    import requests

    for attempt in range(attempts):
        with requests.get(url, stream=True, timeout=180) as response:
            if response.status_code == 404:
                return None
            if response.status_code in RETRY_STATUS and attempt < attempts - 1:
                wait = retry_wait(response, attempt)
                print(f"{response.status_code} from {url}; next attempt in {wait:.0f} s", flush=True)
                time.sleep(wait)
                continue
            response.raise_for_status()
            partial = destination.with_suffix(".partial")
            with partial.open("wb") as handle:
                for block in response.iter_content(1 << 20):
                    handle.write(block)
            partial.rename(destination)
            return destination
    raise AssertionError("unreachable")


def fetch_year(config: dict[str, Any], year: int, directory: Path) -> Path | None:
    return download(config["sourceUrl"].format(year=year), directory / f"chirps-v3.0.{year}.monthly.nc")


def read_year(path: Path) -> xr.DataArray:
    """Monthly precipitation in mm, as (time, latitude, longitude) with ascending coordinates."""
    with xr.open_dataset(path) as source:
        var_name = "precip" if "precip" in source.data_vars else next(iter(source.data_vars))
        precip = source[var_name].load()
    renames = {}
    if "lat" in precip.dims:
        renames["lat"] = "latitude"
    if "lon" in precip.dims:
        renames["lon"] = "longitude"
    if renames:
        precip = precip.rename(renames)
    lon = precip["longitude"].values.astype(np.float64)
    lon = np.where(lon > 180, lon - 360, lon)
    precip = precip.assign_coords(
        time=precip["time"].values.astype("datetime64[M]").astype("datetime64[ns]"),
        latitude=np.round(precip["latitude"].values.astype(np.float64), 4),
        longitude=np.round(lon, 4),
    ).sortby(["latitude", "longitude", "time"])
    values = precip.values.astype(np.float32)
    values = np.where(values < 0, np.nan, values)
    return xr.DataArray(
        values,
        coords={"time": precip["time"].values, "latitude": precip["latitude"].values,
                "longitude": precip["longitude"].values},
        dims=("time", "latitude", "longitude"),
        name="precipitation",
    )


def climatology_name(config: dict[str, Any]) -> str:
    first, last = config["baseline"]
    return f"climatology_{first}_{last}"


def calendar_months(times: np.ndarray) -> np.ndarray:
    """Calendar month index, 0 for January."""
    return times.astype("datetime64[M]").astype(int) % 12


def climatology(years: Iterable[xr.DataArray]) -> xr.Dataset:
    """Calendar-month mean precipitation over the baseline years, fill where < 2/3 years valid."""
    sums: np.ndarray | None = None
    counts: np.ndarray | None = None
    seen: list[int] = []
    grid: xr.DataArray | None = None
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
        values = year.values
        if sums is None:
            shape = (12, *values.shape[1:])
            sums, counts = np.zeros(shape, np.float64), np.zeros(shape, np.int16)
        valid = np.isfinite(values)
        sums[months] += np.where(valid, values, 0.0)
        counts[months] += valid
    if grid is None or sums is None or counts is None:
        raise RuntimeError("no year to average")
    minimum = math.ceil(len(seen) * 2 / 3)
    first, last = seen[0], seen[-1]
    mean = np.where(counts >= minimum, sums / np.maximum(counts, 1), np.nan).astype(np.float32)
    result = xr.Dataset(
        {"precipitation": (("month", "latitude", "longitude"), mean)},
        coords={"month": np.arange(1, 13), "latitude": grid["latitude"].values,
                "longitude": grid["longitude"].values},
    )
    result.attrs = {
        "title": f"CHIRPS v3.0 monthly climatology {first}–{last}",
        "baseline": [first, last],
        "comment": f"Mean of each calendar month over {first}–{last}, fill where fewer than "
                   f"{minimum} of {len(seen)} years are valid. Input of the zartigl CHIRPS v3.0 "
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

    def years() -> Iterator[xr.DataArray]:
        for year in range(first, last + 1):
            workdir = Path(tempfile.mkdtemp(prefix=f"chirps-{year}-"))
            try:
                path = (fetch or fetch_year)(config, year, workdir)
                if path is None:
                    raise RuntimeError(f"chirps-v3.0.{year}.monthly.nc is missing")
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
    return (f"{stamp}: months {first} to {last} from CHC UCSB chirps-v3.0.<year>.monthly.nc; "
            f"precipitation_anom is departure from the {baseline[0]}–{baseline[1]} monthly climatology; "
            "by zartigl scripts/to_zarr/chc/chirps_v3")


def dataset(precip: xr.DataArray, normals: xr.Dataset) -> xr.Dataset:
    """Decoded precipitation and anomaly (mm, NaN as fill) with store coordinates and attributes."""
    for axis in ("latitude", "longitude"):
        if not np.array_equal(precip[axis].values, normals[axis].values):
            raise RuntimeError(f"{axis} of the months differs from the climatology")
    months = calendar_months(precip["time"].values)
    values = precip.values.astype(np.float32)
    anom = (values - normals["precipitation"].values[months]).astype(np.float32)
    # The source holds a few cells beyond what int16 at this scale stores (August 1998, Falkland
    # Islands: up to 7676 mm in the month, where a year brings about 600 mm). They are kept, at the limit.
    for name, array in (("precipitation", values), ("precipitation_anom", anom)):
        limit = np.float32(32766 * SCALES[name])
        beyond = int(np.count_nonzero(np.abs(array) > limit))
        if beyond:
            print(f"{name}: {beyond} cells beyond ±{limit:g} mm stored as ±{limit:g}", flush=True)
            np.clip(array, -limit, limit, out=array)
    baseline = [int(year) for year in normals.attrs["baseline"]]
    reference = f"Departure from the {baseline[0]}–{baseline[1]} monthly climatology of the same calendar month"
    result = xr.Dataset(
        {
            "precipitation": (contract.DIMS, values, {
                "long_name": "Monthly total precipitation (CHIRPS v3.0)",
                "units": "mm",
                "valid_min": 0.0,
            }),
            "precipitation_anom": (contract.DIMS, anom, {
                "long_name": "Monthly precipitation anomaly (CHIRPS v3.0)",
                "units": "mm",
                "comment": reference,
            }),
        },
        coords={"time": precip["time"].values, "latitude": precip["latitude"].values,
                "longitude": precip["longitude"].values},
    )
    result["latitude"].attrs = {"standard_name": "latitude", "units": "degrees_north"}
    result["longitude"].attrs = {"standard_name": "longitude", "units": "degrees_east"}
    result.attrs = {
        "title": "CHIRPS v3.0 monthly global precipitation and anomalies",
        "source": "Climate Hazards Center, UC Santa Barbara, CHIRPS v3.0 monthly global 0.05 deg "
                  "(https://data.chc.ucsb.edu/products/CHIRPS/v3.0/monthly/global/netcdf/by_year/)",
        "license": LICENSE,
        "history": history_line(precip["time"].values, baseline),
        "comment": f"Monthly totals (mm) and departures from the {baseline[0]}–{baseline[1]} calendar-month mean. "
                   "Months are stamped at their first day. Starts in 1981 (no 1980 fabricated). "
                   f"Values beyond ±{32766 * SCALES['precipitation']:g} mm are stored as that limit.",
        "references": "https://doi.org/10.1038/sdata.2015.66",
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


def pending_years(config: dict[str, Any], target: common.Target, today: date | None = None) -> list[int]:
    lasts = list(last_stored(target).values())
    if any(value is None for value in lasts):
        first = config["firstYear"]
    else:
        first = int(str(min(next_month(value) for value in lasts))[:4])
    return list(range(first, (today or date.today()).year + 1))


def write_months(config: dict[str, Any], target: common.Target, data: xr.DataArray,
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


def plan(config: dict[str, Any], target: common.Target, today: date | None = None) -> str:
    lasts = last_stored(target)
    have = ", ".join(f"{name} until {str(value)[:7]}" if value is not None else f"{name} missing"
                     for name, value in lasts.items())
    years = pending_years(config, target, today)
    normals = f"{climatology_name(config)} {'ready' if climatology_exists(config, target) else 'missing'}"
    return f"{config['prefix']}: {have}; {normals}; run reads {years[0]}–{years[-1]}"


def run(config: dict[str, Any], target: common.Target, *, today: date | None = None,
        fetch: Fetcher = fetch_year, budget: float = float("inf"), max_years: int | None = None) -> None:
    today = today or date.today()
    deadline = time.monotonic() + budget
    if climatology_exists(config, target):
        normals = load_climatology(config, target)
    elif any(common.stored_times(target, name).size for name in common.STORE_NAMES):
        raise RuntimeError(f"{climatology_name(config)}.zarr is missing but the stores hold anomalies "
                           "computed from it; a new climatology needs a new store version")
    else:
        print(f"{climatology_name(config)}.zarr missing: computing it first", flush=True)
        normals = write_climatology(config, target, fetch=fetch)
    years = pending_years(config, target, today)[:max_years]
    for year in years:
        if time.monotonic() > deadline:
            print(f"Budget reached before {year}", flush=True)
            break
        workdir = Path(tempfile.mkdtemp(prefix=f"chirps-{year}-"))
        try:
            path = fetch(config, year, workdir)
            if path is None:
                if year >= today.year:
                    print(f"{year} not published yet", flush=True)
                    break
                raise RuntimeError(f"chirps-v3.0.{year}.monthly.nc is missing")
            written = write_months(config, target, read_year(path), normals)
        finally:
            shutil.rmtree(workdir, ignore_errors=True)
        print(f"{year}: " + ("; ".join(written) or "no new month"), flush=True)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    for name, text in (("climatology", "compute the baseline climatology the anomalies need"),
                       ("plan", "show the stored months and the year files to read"),
                       ("run", "append the new months to both stores"),
                       ("sync-geo", "nothing to do: run writes both stores")):
        command = commands.add_parser(name, help=text)
        command.add_argument("--local", help="use this directory instead of the bucket")
        command.add_argument("--budget", type=common.parse_budget, default="5h",
                             help="time after which no new year file starts")
        command.add_argument("--force", action="store_true",
                             help="climatology: overwrite it; otherwise accepted for the shared workflow")
        if name == "run":
            command.add_argument("--max-years", type=int, help="stop after this many year files")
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
