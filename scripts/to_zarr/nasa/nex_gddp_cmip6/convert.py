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

Static/frozen archive: `run` builds both stores once and marks `completed` last.

Usage:
  uv run scripts/to_zarr/nasa/nex_gddp_cmip6/convert.py plan [--local DIR]
  uv run scripts/to_zarr/nasa/nex_gddp_cmip6/convert.py run [--rebuild] [--max-models N] [--local DIR]
  uv run scripts/to_zarr/nasa/nex_gddp_cmip6/convert.py sync-geo   # no-op: run writes both stores
"""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
from pathlib import Path
import re
import shutil
import sys
import tempfile
from typing import Any, Callable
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
        da = ds[var].load()
    renames = {}
    if "lat" in da.dims:
        renames["lat"] = "latitude"
    if "lon" in da.dims:
        renames["lon"] = "longitude"
    if renames:
        da = da.rename(renames)
    lon = da["longitude"].values.astype(np.float64)
    lon = np.where(lon >= 180.0, lon - 360.0, lon)
    da = da.assign_coords(
        latitude=np.round(da["latitude"].values.astype(np.float64), 4),
        longitude=np.round(lon, 4),
    ).sortby(["latitude", "longitude"])

    # Group by calendar month (handles standard, noleap, and 360_day CMIP6 calendars).
    month_nums = np.array([int(t.month) for t in da["time"].values]) if da["time"].dtype == object else (
        da["time"].values.astype("datetime64[M]").astype(int) % 12 + 1
    )
    out = np.full((12, da.sizes["latitude"], da.sizes["longitude"]), np.nan, dtype=np.float32)
    vals = da.transpose("time", "latitude", "longitude").values.astype(np.float64)
    for m in range(1, 13):
        sel = vals[month_nums == m]
        if sel.shape[0] == 0:
            continue
        if var == "pr":
            # kg m-2 s-1 == mm s-1 -> sum over days * 86400 -> mm/month
            valid_any = np.isfinite(sel).any(axis=0)
            out[m - 1] = np.where(valid_any, np.nansum(sel, axis=0) * SECONDS_PER_DAY, np.nan).astype(np.float32)
        else:
            with np.errstate(invalid="ignore"):
                out[m - 1] = (np.nanmean(sel, axis=0) - KELVIN).astype(np.float32)
    times = np.array([np.datetime64(f"{year:04d}-{m:02d}-01", "ns") for m in range(1, 13)])
    return xr.DataArray(
        out,
        coords={"time": times, "latitude": da["latitude"].values, "longitude": da["longitude"].values},
        dims=("time", "latitude", "longitude"),
        name=var,
    )


def make_s3_loader(config: dict[str, Any], catalog: dict[str, dict[tuple[str, str], dict[int, str]]]) -> MonthlyLoader:
    import requests

    bucket = config["bucketUrl"].rstrip("/")

    def load(model: str, scenario: str, var: str, year: int) -> xr.DataArray:
        key = catalog[model][(scenario, var)][year]
        url = f"{bucket}/{key}"
        workdir = Path(tempfile.mkdtemp(prefix=f"cmip6-{model}-{year}-"))
        try:
            dest = workdir / Path(key).name
            with requests.get(url, stream=True, timeout=180) as resp:
                resp.raise_for_status()
                with dest.open("wb") as f:
                    for chunk in resp.iter_content(1 << 20):
                        f.write(chunk)
            return read_daily_to_monthly(dest, var, year)
        finally:
            shutil.rmtree(workdir, ignore_errors=True)

    return load


def ensemble_stats(stack: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Returns (median, IQR = p75 - p25) along axis 0 (models), ignoring NaNs."""
    with np.errstate(all="ignore"):
        q25, q50, q75 = np.nanpercentile(stack, [25.0, 50.0, 75.0], axis=0)
    return q50.astype(np.float32), (q75 - q25).astype(np.float32)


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


def build(config: dict[str, Any], target: common.Target, *, models: list[str] | None = None,
          loader: MonthlyLoader | None = None, max_models: int | None = None,
          overwrite: bool = False) -> None:
    if loader is None:
        cat = discover_catalog(config, max_models=max_models)
        if not cat:
            raise RuntimeError("No complete NEX-GDDP-CMIP6 models found")
        models = sorted(cat)
        loader = make_s3_loader(config, cat)
    if not models:
        raise RuntimeError("No models provided")

    base_years = list(range(config["baseline"][0], config["baseline"][1] + 1))
    fut_years = horizon_years(config)
    all_times = np.array(
        [np.datetime64(f"{y:04d}-{m:02d}-01", "ns") for y in fut_years for m in range(1, 13)]
    )

    # 1. Compute per-model historical climatologies (12, lat, lon) in memory.
    climatologies: dict[tuple[str, str], np.ndarray] = {}
    lat: np.ndarray | None = None
    lon: np.ndarray | None = None
    for model in models:
        for var in config["variables"]:
            acc: np.ndarray | None = None
            cnt: np.ndarray | None = None
            for y in base_years:
                da = loader(model, "historical", var, y)
                if lat is None:
                    lat, lon = da["latitude"].values, da["longitude"].values
                vals = da.values
                if acc is None:
                    acc = np.zeros_like(vals, dtype=np.float64)
                    cnt = np.zeros_like(vals, dtype=np.int16)
                valid = np.isfinite(vals)
                acc += np.where(valid, vals, 0.0)
                cnt += valid
            assert acc is not None and cnt is not None
            climatologies[(model, var)] = np.where(cnt > 0, acc / np.maximum(cnt, 1), np.nan).astype(np.float32)
        print(f"baseline ready: {model}", flush=True)

    assert lat is not None and lon is not None
    specs = encodings(config)
    names = variable_names(config)
    template = build_dataset(
        config, all_times, lat, lon,
        {name: np.full((all_times.size, lat.size, lon.size), np.nan, dtype=np.float32) for name in names},
        models,
    )
    contract.require(template, specs)
    for store, chunks in config["stores"].items():
        enc = {name: {**specs[name], "chunks": (chunks["time"], chunks["latitude"], chunks["longitude"])}
               for name in names}
        enc["time"] = {**specs["time"], "chunks": (common.TIME_COORDINATE_CHUNK,)}
        template.chunk(chunks).to_zarr(
            target.store(store), mode="w" if overwrite else "w-", compute=False,
            consolidated=True, zarr_format=2, encoding=enc, write_empty_chunks=False,
        )

    # 2. Stream future years (12 months at a time) across all models and write region slices.
    for y_idx, year in enumerate(fut_years):
        t0, t1 = y_idx * 12, (y_idx + 1) * 12
        year_arrays: dict[str, np.ndarray] = {}
        for var in config["variables"]:
            for scen in config["scenarios"]:
                stack = np.empty((len(models), 12, lat.size, lon.size), dtype=np.float32)
                for m_idx, model in enumerate(models):
                    da = loader(model, scen, var, year)
                    stack[m_idx] = da.values - climatologies[(model, var)]
                med, iqr = ensemble_stats(stack)
                year_arrays[f"{var}_anom_{scen}_median"] = med
                year_arrays[f"{var}_anom_{scen}_iqr"] = iqr
        part = build_dataset(config, all_times[t0:t1], lat, lon, year_arrays, models)
        part = part.drop_vars(["time", "latitude", "longitude"])
        for store in config["stores"]:
            part.to_zarr(target.store(store), region={"time": slice(t0, t1)},
                         zarr_format=2, write_empty_chunks=False)
        print(f"year {year} written ({y_idx + 1}/{len(fut_years)})", flush=True)
    mark_completed(target, datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"))


def plan(config: dict[str, Any], target: common.Target) -> str:
    done = completed(target)
    if len(done) == len(common.STORE_NAMES):
        return f"{config['prefix']}: complete; nothing to do"
    if done or common.stored_times(target, "timeChunked").size:
        return f"{config['prefix']}: unfinished build; run rebuilds it"
    return f"{config['prefix']}: missing; run builds {config['scenarios']} {config['horizons']}"


def run(config: dict[str, Any], target: common.Target, *, rebuild: bool = False,
        max_models: int | None = None, models: list[str] | None = None,
        loader: MonthlyLoader | None = None) -> None:
    done = completed(target)
    if not rebuild and len(done) == len(common.STORE_NAMES):
        print(plan(config, target), flush=True)
        return
    exists = bool(done) or common.stored_times(target, "timeChunked").size > 0
    build(config, target, models=models, loader=loader, max_models=max_models, overwrite=rebuild or exists)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    for name, text in (("plan", "say whether the stores need a build"),
                       ("run", "build the stores when missing or unfinished"),
                       ("sync-geo", "nothing to do: run writes both stores")):
        command = commands.add_parser(name, help=text)
        command.add_argument("--local", help="use this directory instead of the bucket")
        command.add_argument("--budget", type=common.parse_budget, default="24h")
        command.add_argument("--force", action="store_true")
        if name == "run":
            command.add_argument("--rebuild", action="store_true")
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
        run(config, target, rebuild=args.rebuild, max_models=args.max_models)


if __name__ == "__main__":
    main()
