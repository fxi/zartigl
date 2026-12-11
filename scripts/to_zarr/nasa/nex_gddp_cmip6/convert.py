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
"""NASA NEX-GDDP-CMIP6 future monthly ensemble anomalies (SSP2-4.5 & SSP5-8.5) → Zarr on the zartigl bucket.

Reads daily 0.25° CMIP6 NetCDF files from the public AWS S3 bucket `s3://nex-gddp-cmip6`,
aggregates `pr` (mm/month) and `tas` (degC) to monthly steps per model, computes per-model
anomalies against each model's 1985–2014 historical calendar-month climatology, and stores
the multi-model ensemble median and interquartile range (IQR = p75 - p25) over 2031–2060
and 2071–2100.

Static/frozen archive: `run` builds both stores once and marks `completed` last. The build reads
about 10 000 files of 250 MB, `--jobs` at a time, and resumes: each model's baseline is kept under
`baselines/`, and the years already written are listed in the attributes of `timeChunked.zarr`.

Usage:
  uv run scripts/to_zarr/nasa/nex_gddp_cmip6/convert.py plan [--local DIR]
  uv run scripts/to_zarr/nasa/nex_gddp_cmip6/convert.py run [--budget 20h] [--jobs N] [--rebuild] [--max-models N] [--local DIR]
  uv run scripts/to_zarr/nasa/nex_gddp_cmip6/convert.py sync-geo   # no-op: run writes both stores
"""

from __future__ import annotations

import argparse
from concurrent.futures import ProcessPoolExecutor
from datetime import datetime, timezone
import json
from pathlib import Path
import re
import shutil
import sys
import tempfile
import time
from typing import Any, Callable, Iterable, Iterator
import xml.etree.ElementTree as ET

import numpy as np
import xarray as xr

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
import common  # noqa: E402
import contract  # noqa: E402

CONFIG_PATH = Path(__file__).resolve().parent / "config.json"
FILL = -32768
SCALES = {"pr": 0.2, "tas": 0.01}
KELVIN = 273.15
SECONDS_PER_DAY = 86400.0
YEAR_RE = re.compile(r"_(\d{4})(?:_v([\d.]+))?\.nc$")
LICENSE = (
    "NASA Earth Exchange Global Daily Downscaled Projections (NEX-GDDP-CMIP6). "
    "Cite Thrasher, B. et al. (2022), Scientific Data 9, 262, "
    "https://doi.org/10.1038/s41597-022-01393-4. Re-packaged by UNEP/GRID-Geneva."
)

# Loader signature: (model, scenario, var, year) -> xr.DataArray (12, lat, lon) monthly aggregated
MonthlyLoader = Callable[[str, str, str, int], xr.DataArray]
Task = tuple[str, str, str, int]
# Loads the months of several (model, scenario, var, year), in their order.
BatchLoader = Callable[[list[Task]], Iterable[xr.DataArray]]
# Files read at a time. One alone downloads at about 15 MB/s on the runner, eight at 70 MB/s together.
JOBS = 8


def load_config(path: Path = CONFIG_PATH) -> dict[str, Any]:
    return json.loads(path.read_text())


def _s3_list(bucket_url: str, prefix: str, delimiter: str = "") -> tuple[list[str], list[str]]:
    """Lists prefixes and keys from an anonymous public S3 bucket via HTTP XML."""
    import requests

    prefixes: list[str] = []
    keys: list[str] = []
    token: str | None = None
    while True:
        params: dict[str, str] = {"list-type": "2", "prefix": prefix}
        if delimiter:
            params["delimiter"] = delimiter
        if token:
            params["continuation-token"] = token
        resp = requests.get(bucket_url, params=params, timeout=60)
        resp.raise_for_status()
        root = ET.fromstring(resp.text)
        ns = {"s3": root.tag.split("}")[0].strip("{")} if "}" in root.tag else {}
        p = "s3:" if ns else ""
        for elem in root.findall(f"{p}CommonPrefixes/{p}Prefix", ns):
            if elem.text:
                prefixes.append(elem.text)
        for elem in root.findall(f"{p}Contents/{p}Key", ns):
            if elem.text:
                keys.append(elem.text)
        truncated = root.findtext(f"{p}IsTruncated", default="false", namespaces=ns)
        if truncated.lower() != "true":
            break
        token = root.findtext(f"{p}NextContinuationToken", namespaces=ns)
        if not token:
            break
    return prefixes, keys


def pick_latest_by_year(keys: list[str]) -> dict[int, str]:
    """Selects the highest `_vX.Y.nc` revision for each year present in `keys`."""
    best: dict[int, tuple[tuple[int, ...], str]] = {}
    for key in keys:
        match = YEAR_RE.search(key)
        if not match:
            continue
        year = int(match.group(1))
        ver = tuple(int(part) for part in match.group(2).split(".")) if match.group(2) else (0,)
        if year not in best or ver > best[year][0]:
            best[year] = (ver, key)
    return {year: pair[1] for year, pair in best.items()}


def horizon_years(config: dict[str, Any]) -> list[int]:
    years: list[int] = []
    for start, end in config["horizons"]:
        years.extend(range(int(start), int(end) + 1))
    return sorted(set(years))


def discover_catalog(config: dict[str, Any], *, max_models: int | None = None) -> dict[str, dict[tuple[str, str], dict[int, str]]]:
    """Finds all NEX-GDDP-CMIP6 models with complete baseline + future horizon coverage."""
    bucket = config["bucketUrl"]
    root_prefix = config["s3Prefix"].rstrip("/") + "/"
    base_years = set(range(config["baseline"][0], config["baseline"][1] + 1))
    fut_years = set(horizon_years(config))
    scenarios = list(config["scenarios"])
    variables = list(config["variables"])

    model_prefixes, _ = _s3_list(bucket, root_prefix, delimiter="/")
    catalog: dict[str, dict[tuple[str, str], dict[int, str]]] = {}
    for m_pref in sorted(model_prefixes):
        model = m_pref.rstrip("/").rsplit("/", 1)[-1]
        model_map: dict[tuple[str, str], dict[int, str]] = {}
        complete = True
        for scen in ("historical", *scenarios):
            need = base_years if scen == "historical" else fut_years
            members, _ = _s3_list(bucket, f"{m_pref}{scen}/", delimiter="/")
            if not members:
                complete = False
                break
            member_pref = sorted(members)[0]
            for var in variables:
                _, keys = _s3_list(bucket, f"{member_pref}{var}/")
                by_year = pick_latest_by_year(keys)
                if not need.issubset(by_year):
                    complete = False
                    break
                model_map[(scen, var)] = {y: by_year[y] for y in sorted(need)}
            if not complete:
                break
        if complete:
            catalog[model] = model_map
            if max_models is not None and len(catalog) >= max_models:
                break
    return catalog


def read_daily_to_monthly(path: Path, var: str, year: int) -> xr.DataArray:
    """Aggregates one daily NEX-GDDP-CMIP6 year file to 12 monthly steps (`mm` or `degC`)."""
    with xr.open_dataset(path) as ds:
        da = ds[var]
        renames = {}
        if "lat" in da.dims:
            renames["lat"] = "latitude"
        if "lon" in da.dims:
            renames["lon"] = "longitude"
        if renames:
            da = da.rename(renames)
        da = da.transpose("time", "latitude", "longitude")
        # Group by calendar month (handles standard, noleap, and 360_day CMIP6 calendars).
        month_nums = np.array([int(t.month) for t in da["time"].values]) if da["time"].dtype == object else (
            da["time"].values.astype("datetime64[M]").astype(int) % 12 + 1
        )
        out = np.full((12, da.sizes["latitude"], da.sizes["longitude"]), np.nan, dtype=np.float32)
        # A month of days at a time: the year in memory is 1.3 GB, and several files are read at once.
        for m in range(1, 13):
            days = np.flatnonzero(month_nums == m)
            if days.size == 0:
                continue
            sel = da.isel(time=days).values
            valid = np.isfinite(sel)
            count = valid.sum(axis=0)
            total = np.where(valid, sel, 0.0).sum(axis=0, dtype=np.float64)
            with np.errstate(invalid="ignore", divide="ignore"):
                if var == "pr":
                    # kg m-2 s-1 == mm s-1 -> sum over days * 86400 -> mm/month
                    out[m - 1] = np.where(count > 0, total * SECONDS_PER_DAY, np.nan)
                else:
                    out[m - 1] = np.where(count > 0, total / count - KELVIN, np.nan)
        latitude = np.round(da["latitude"].values.astype(np.float64), 4)
        lon = da["longitude"].values.astype(np.float64)
    times = np.array([np.datetime64(f"{year:04d}-{m:02d}-01", "ns") for m in range(1, 13)])
    return xr.DataArray(
        out,
        coords={"time": times, "latitude": latitude,
                "longitude": np.round(np.where(lon >= 180.0, lon - 360.0, lon), 4)},
        dims=("time", "latitude", "longitude"),
        name=var,
    ).sortby(["latitude", "longitude"])


def fetch_monthly(url: str, var: str, year: int, attempts: int = 5) -> xr.DataArray:
    """Downloads one daily year file and returns its 12 months. Runs in a worker process."""
    import requests

    for attempt in range(1, attempts + 1):
        workdir = Path(tempfile.mkdtemp(prefix=f"cmip6-{year}-"))
        try:
            dest = workdir / url.rsplit("/", 1)[-1]
            with requests.get(url, stream=True, timeout=180) as resp:
                resp.raise_for_status()
                with dest.open("wb") as f:
                    for chunk in resp.iter_content(1 << 20):
                        f.write(chunk)
            return read_daily_to_monthly(dest, var, year)
        except (requests.RequestException, OSError) as error:
            # A cut download also fails as an OSError, when the truncated file is opened.
            if attempt == attempts:
                raise
            print(f"{url.rsplit('/', 1)[-1]}: {error}; attempt {attempt + 1} of {attempts}", flush=True)
            time.sleep(20 * attempt)
        finally:
            shutil.rmtree(workdir, ignore_errors=True)
    raise AssertionError("unreachable")


def s3_batch_loader(config: dict[str, Any], catalog: dict[str, dict[tuple[str, str], dict[int, str]]],
                    jobs: int) -> BatchLoader:
    """Reads the files of a batch in `jobs` processes: the download and the decoding both run in parallel."""
    bucket = config["bucketUrl"].rstrip("/")
    pool = ProcessPoolExecutor(max_workers=jobs)

    def load(tasks: list[Task]) -> Iterator[xr.DataArray]:
        urls = [f"{bucket}/{catalog[model][(scenario, var)][year]}" for model, scenario, var, year in tasks]
        return pool.map(fetch_monthly, urls, [task[2] for task in tasks], [task[3] for task in tasks])

    return load


def serial_batch_loader(loader: MonthlyLoader) -> BatchLoader:
    return lambda tasks: (loader(*task) for task in tasks)


def ensemble_stats(stack: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Returns (median, IQR = p75 - p25) along axis 0 (models), ignoring NaNs.

    `np.nanpercentile` takes one cell at a time, minutes on a global grid: it is kept for the cells
    that only some models cover, and the others, all or none, go through `np.percentile` at once.
    """
    flat = stack.reshape(stack.shape[0], -1)
    count = np.isfinite(flat).sum(axis=0)
    quantiles = np.full((3, flat.shape[1]), np.nan, dtype=np.float32)
    full = count == flat.shape[0]
    if full.any():
        quantiles[:, full] = np.percentile(flat[:, full], [25.0, 50.0, 75.0], axis=0)
    partial = (count > 0) & ~full
    if partial.any():
        quantiles[:, partial] = np.nanpercentile(flat[:, partial], [25.0, 50.0, 75.0], axis=0)
    q25, q50, q75 = quantiles.reshape(3, *stack.shape[1:])
    return q50, q75 - q25


def variable_names(config: dict[str, Any]) -> list[str]:
    names = []
    for var in config["variables"]:
        for scen in config["scenarios"]:
            names.append(f"{var}_anom_{scen}_median")
            names.append(f"{var}_anom_{scen}_iqr")
    return names


def encodings(config: dict[str, Any]) -> dict[str, dict[str, Any]]:
    from numcodecs import Blosc

    compressor = Blosc(cname="lz4", clevel=5, shuffle=Blosc.SHUFFLE)
    result: dict[str, dict[str, Any]] = {
        "time": {"units": "hours since 1980-01-01 00:00:00", "calendar": "standard", "dtype": "int32"},
    }
    for name in variable_names(config):
        base = name.split("_", 1)[0]
        result[name] = {"dtype": "int16", "_FillValue": FILL, "scale_factor": SCALES[base],
                        "compressors": (compressor,)}
    return result


def build_dataset(config: dict[str, Any], times: np.ndarray, lat: np.ndarray, lon: np.ndarray,
                  arrays: dict[str, np.ndarray], models: list[str]) -> xr.Dataset:
    base0, base1 = config["baseline"]
    units_map = {"pr": "mm", "tas": "degC"}
    label_map = {"pr": "Monthly precipitation anomaly", "tas": "Monthly 2 m air temperature anomaly"}
    stat_map = {"median": "ensemble median", "iqr": "ensemble interquartile range (p75 - p25)"}
    variables: dict[str, Any] = {}
    for name, arr in arrays.items():
        base, _, scen, stat = name.split("_")
        variables[name] = (contract.DIMS, arr.astype(np.float32), {
            "long_name": f"{label_map[base]} ({scen.upper()}, {stat_map[stat]})",
            "units": units_map[base],
            "comment": f"Departure from {base0}–{base1} historical calendar-month mean across {len(models)} CMIP6 models",
        })
    ds = xr.Dataset(variables, coords={"time": times, "latitude": lat, "longitude": lon})
    ds["latitude"].attrs = {"standard_name": "latitude", "units": "degrees_north"}
    ds["longitude"].attrs = {"standard_name": "longitude", "units": "degrees_east"}
    stamp = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    ds.attrs = {
        "title": "NASA NEX-GDDP-CMIP6 monthly future climate anomalies (SSP2-4.5 & SSP5-8.5)",
        "source": f"NASA NEX-GDDP-CMIP6 ({config['bucketUrl']}/{config['s3Prefix']}); models: {', '.join(models)}",
        "license": LICENSE,
        "history": f"{stamp}: aggregated daily pr/tas to monthly, subtracted per-model {base0}–{base1} "
                   f"historical climatology, computed ensemble median and IQR across {len(models)} models; "
                   "by zartigl scripts/to_zarr/nasa/nex_gddp_cmip6",
        "references": "https://doi.org/10.1038/s41597-022-01393-4",
    }
    return ds


def completed(target: common.Target) -> list[str]:
    import zarr

    done = []
    for name in common.STORE_NAMES:
        try:
            group = zarr.open_consolidated(target.store(name), zarr_format=2, mode="r")
        except (FileNotFoundError, KeyError, ValueError):
            continue
        if "completed" in group.attrs:
            done.append(name)
    return done


def mark_completed(target: common.Target, stamp: str) -> None:
    import zarr

    for name in common.STORE_NAMES:
        group = zarr.open_group(target.store(name), zarr_format=2, mode="r+")
        group.attrs["completed"] = stamp
        zarr.consolidate_metadata(target.store(name), zarr_format=2)


def baseline_name(config: dict[str, Any], model: str) -> str:
    first, last = config["baseline"]
    return f"baselines/{first}_{last}/{model}"


def stored_baseline(config: dict[str, Any], target: common.Target, model: str) -> xr.Dataset | None:
    """The calendar-month means of a model over the baseline, when an earlier run stored them."""
    try:
        stored = xr.open_zarr(target.store(baseline_name(config, model)), consolidated=True, zarr_format=2)
    except (FileNotFoundError, KeyError, ValueError):
        return None
    with stored:
        return stored.load() if all(var in stored for var in config["variables"]) else None


def compute_baseline(config: dict[str, Any], batch: BatchLoader, model: str) -> xr.Dataset:
    first, last = config["baseline"]
    tasks = [(model, "historical", var, year) for var in config["variables"] for year in range(first, last + 1)]
    total: dict[str, np.ndarray] = {}
    count: dict[str, np.ndarray] = {}
    coords: dict[str, np.ndarray] = {}
    for (_, _, var, _), months in zip(tasks, batch(tasks)):
        values = months.values
        valid = np.isfinite(values)
        if var not in total:
            total[var] = np.zeros(values.shape, dtype=np.float64)
            count[var] = np.zeros(values.shape, dtype=np.int16)
            coords = {"latitude": months["latitude"].values, "longitude": months["longitude"].values}
        total[var] += np.where(valid, values, 0.0)
        count[var] += valid
    return xr.Dataset(
        {var: (("month", "latitude", "longitude"),
               np.where(count[var] > 0, total[var] / np.maximum(count[var], 1), np.nan).astype(np.float32))
         for var in config["variables"]},
        coords={"month": np.arange(1, 13), **coords},
        attrs={"comment": f"{model}, historical, {first}–{last} mean of each calendar month (mm/month, degC)"},
    )


def progress(target: common.Target) -> tuple[list[str], list[int]] | None:
    """Models and years of an unfinished build, read from the attributes and not the consolidated copy."""
    import zarr

    try:
        group = zarr.open_group(target.store("timeChunked"), zarr_format=2, mode="r", use_consolidated=False)
    except (FileNotFoundError, KeyError, ValueError):
        return None
    if "models" not in group.attrs:
        return None
    return list(group.attrs["models"]), [int(year) for year in group.attrs.get("years_written", [])]


def set_progress(target: common.Target, models: list[str], years: list[int]) -> None:
    import zarr

    group = zarr.open_group(target.store("timeChunked"), zarr_format=2, mode="r+", use_consolidated=False)
    group.attrs.update({"models": models, "years_written": years})


def build(config: dict[str, Any], target: common.Target, *, models: list[str] | None = None,
          loader: MonthlyLoader | None = None, max_models: int | None = None,
          overwrite: bool = False, budget: float = float("inf"), jobs: int = JOBS) -> bool:
    """Builds both stores, resuming what an earlier run left. False when the budget ended it first."""
    deadline = time.monotonic() + budget
    if loader is None:
        cat = discover_catalog(config, max_models=max_models)
        if not cat:
            raise RuntimeError("No complete NEX-GDDP-CMIP6 models found")
        models = sorted(cat)
        batch = s3_batch_loader(config, cat, jobs)
    else:
        batch = serial_batch_loader(loader)
    if not models:
        raise RuntimeError("No models provided")

    fut_years = horizon_years(config)
    all_times = np.array(
        [np.datetime64(f"{y:04d}-{m:02d}-01", "ns") for y in fut_years for m in range(1, 13)]
    )

    # 1. Per-model historical climatologies (12, lat, lon), stored so that a later run reads them back.
    climatologies: dict[tuple[str, str], np.ndarray] = {}
    lat: np.ndarray | None = None
    lon: np.ndarray | None = None
    for number, model in enumerate(models, 1):
        baseline = stored_baseline(config, target, model)
        if baseline is None:
            if time.monotonic() > deadline:
                print(f"Budget reached before the baseline of {model} ({number - 1}/{len(models)} stored)", flush=True)
                return False
            baseline = compute_baseline(config, batch, model)
            baseline.to_zarr(target.store(baseline_name(config, model)), mode="w", consolidated=True, zarr_format=2)
            print(f"baseline ready: {model} ({number}/{len(models)})", flush=True)
        if lat is None:
            lat, lon = baseline["latitude"].values, baseline["longitude"].values
        for var in config["variables"]:
            climatologies[(model, var)] = baseline[var].values

    assert lat is not None and lon is not None
    specs = encodings(config)
    names = variable_names(config)
    started = None if overwrite else progress(target)
    if started is not None and started[0] != models:
        print("the models differ from those of the unfinished build: starting again", flush=True)
        started = None
    if started is None:
        import dask.array

        shape = (all_times.size, lat.size, lon.size)
        template = build_dataset(
            config, all_times, lat, lon,
            {name: dask.array.full(shape, np.nan, dtype=np.float32, chunks=(12, lat.size, lon.size))
             for name in names},
            models,
        )
        contract.require(template, specs)
        for store, chunks in config["stores"].items():
            enc = {name: {**specs[name], "chunks": (chunks["time"], chunks["latitude"], chunks["longitude"])}
                   for name in names}
            enc["time"] = {**specs["time"], "chunks": (common.TIME_COORDINATE_CHUNK,)}
            template.chunk(chunks).to_zarr(
                target.store(store), mode="w", compute=False,
                consolidated=True, zarr_format=2, encoding=enc, write_empty_chunks=False,
            )
        set_progress(target, models, [])
    written = [] if started is None else started[1]

    # 2. Stream future years (12 months at a time) across all models and write region slices.
    for y_idx, year in enumerate(fut_years):
        if year in written:
            continue
        if time.monotonic() > deadline:
            print(f"Budget reached before {year} ({len(written)}/{len(fut_years)} years written)", flush=True)
            return False
        t0, t1 = y_idx * 12, (y_idx + 1) * 12
        year_arrays: dict[str, np.ndarray] = {}
        for var in config["variables"]:
            for scen in config["scenarios"]:
                stack = np.empty((len(models), 12, lat.size, lon.size), dtype=np.float32)
                tasks = [(model, scen, var, year) for model in models]
                for m_idx, months in enumerate(batch(tasks)):
                    stack[m_idx] = months.values - climatologies[(models[m_idx], var)]
                med, iqr = ensemble_stats(stack)
                year_arrays[f"{var}_anom_{scen}_median"] = med
                year_arrays[f"{var}_anom_{scen}_iqr"] = iqr
        part = build_dataset(config, all_times[t0:t1], lat, lon, year_arrays, models)
        part = part.drop_vars(["time", "latitude", "longitude"])
        for store in config["stores"]:
            part.to_zarr(target.store(store), region={"time": slice(t0, t1)},
                         zarr_format=2, write_empty_chunks=False)
        written = [*written, year]
        set_progress(target, models, written)
        print(f"year {year} written ({len(written)}/{len(fut_years)})", flush=True)
    mark_completed(target, datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"))
    return True


def plan(config: dict[str, Any], target: common.Target) -> str:
    done = completed(target)
    if len(done) == len(common.STORE_NAMES):
        return f"{config['prefix']}: complete; nothing to do"
    started = progress(target)
    if started is not None:
        return (f"{config['prefix']}: unfinished build, {len(started[1])}/{len(horizon_years(config))} years "
                f"written for {len(started[0])} models; run resumes it")
    return f"{config['prefix']}: missing; run builds {config['scenarios']} {config['horizons']}"


def run(config: dict[str, Any], target: common.Target, *, rebuild: bool = False,
        max_models: int | None = None, models: list[str] | None = None,
        loader: MonthlyLoader | None = None, budget: float = float("inf"), jobs: int = JOBS) -> bool:
    if not rebuild and len(completed(target)) == len(common.STORE_NAMES):
        print(plan(config, target), flush=True)
        return True
    return build(config, target, models=models, loader=loader, max_models=max_models, overwrite=rebuild,
                 budget=budget, jobs=jobs)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    for name, text in (("plan", "say whether the stores need a build"),
                       ("run", "build the stores when missing or unfinished"),
                       ("sync-geo", "nothing to do: run writes both stores")):
        command = commands.add_parser(name, help=text)
        command.add_argument("--local", help="use this directory instead of the bucket")
        command.add_argument("--budget", type=common.parse_budget, default="20h",
                             help="time after which no new model baseline or year starts")
        command.add_argument("--force", action="store_true")
        if name == "run":
            command.add_argument("--rebuild", action="store_true",
                                 help="start the stores again; the baselines are kept")
            command.add_argument("--jobs", type=int, default=JOBS, help="files read at a time")
            command.add_argument("--max-models", type=int, help="limit number of CMIP6 models (for dry runs)")
    args = parser.parse_args()
    config = load_config()
    if args.command == "sync-geo":
        print("geoChunked.zarr is written by run", flush=True)
        return
    target = common.target_from_args(args, config["prefix"])
    if args.command == "plan":
        print(plan(config, target), flush=True)
    else:
        run(config, target, rebuild=args.rebuild, max_models=args.max_models, budget=args.budget, jobs=args.jobs)


if __name__ == "__main__":
    main()
