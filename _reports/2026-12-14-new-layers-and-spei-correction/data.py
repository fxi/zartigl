# /// script
# requires-python = ">=3.12"
# dependencies = ["numpy>=2.0", "xarray>=2025.1", "zarr>=3", "fsspec>=2025.3", "aiohttp", "requests>=2.32", "dask[array]>=2025.1", "scipy>=1.14"]
# ///
"""Data behind the figures of the report: Africa on a 0.25° sample of the CHIRPS grid, 1981–2025.

The v1 SPEI store was deleted, so SPEI-12 v1 is recomputed here with the fitting functions of the
withdrawn pipeline (commit c76870d, unchanged) on CHIRPS precipitation minus ERA5-Land `pev`.
SPEI-12 v2 is read from the published store. Usage: uv run data.py  (writes data.npz next to it)
"""
import ast, math, subprocess, sys
from pathlib import Path
import numpy as np
from scipy.special import ndtri

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from arco_zarr import open_arco_zarr  # noqa: E402

BASE = "https://sos-ch-gva-2.exo.io/mapx-zartigl/zarr"
V1_COMMIT = "c76870d"
BOX = dict(south=-35.0, north=37.5, west=-18.0, east=52.0)
CONGO = dict(south=-5.0, north=5.0, west=15.0, east=28.0)
STRIDE = 5
FIRST, LAST = "1981-01-01", "2025-12-01"
BASELINE = (1981, 2000)

def withdrawn_functions() -> dict:
    source = subprocess.run(["git", "show", f"{V1_COMMIT}:scripts/to_zarr/derived/spei_chirps_era5/convert.py"],
                            cwd=ROOT, check=True, capture_output=True, text=True).stdout
    keep = {"calendar_months", "rolling_sum_complete", "fit_loglogistic_lmoments", "loglogistic_to_spei"}
    tree = ast.parse(source)
    tree.body = [node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name in keep]
    scope = {"np": np, "ndtri": ndtri, "CDF_EPS": 1e-6}
    exec(compile(tree, "spei_v1", "exec"), scope)
    return scope

def main() -> None:
    v1 = withdrawn_functions()
    chirps = open_arco_zarr(f"{BASE}/chc/chirps-v3/v3.0/geoChunked.zarr", chunks={})
    era5 = open_arco_zarr(f"{BASE}/ecmwf/era5-land-monthly/v3/geoChunked.zarr", chunks={})
    grid = chirps["precipitation"].sel(time=slice(FIRST, LAST), latitude=slice(BOX["south"], BOX["north"]),
                                       longitude=slice(BOX["west"], BOX["east"]))
    grid = grid.isel(latitude=slice(None, None, STRIDE), longitude=slice(None, None, STRIDE))
    lat, lon, times = grid.latitude.values, grid.longitude.values, grid.time.values
    print("grid", lat.size, lon.size, times.size, flush=True)
    p = grid.astype("float32").load().values
    print("precipitation read", flush=True)
    fields = {}
    for name in ("pev", "et0"):
        fields[name] = era5[name].sel(time=times).sel(latitude=lat, longitude=lon, method="nearest").astype("float32").load().values
        print(name, "read", flush=True)
    pev, et0 = fields["pev"], fields["et0"]

    years = times.astype("datetime64[Y]").astype(int) + 1970
    year_list = np.unique(years)
    def annual(a):
        return np.stack([a[years == y].sum(axis=0) for y in year_list])
    ap, apev, aet0 = annual(p), annual(pev), annual(et0)
    base = (year_list >= BASELINE[0]) & (year_list <= BASELINE[1])
    in_congo = np.outer((lat >= CONGO["south"]) & (lat <= CONGO["north"]), (lon >= CONGO["west"]) & (lon <= CONGO["east"]))
    def congo_mean(a):
        return np.array([np.nanmean(layer[in_congo]) for layer in a])

    # SPEI-12 v1: the withdrawn functions on P − pev.
    months = v1["calendar_months"](times)
    in_base = (years >= BASELINE[0]) & (years <= BASELINE[1])
    min_samples = math.ceil((BASELINE[1] - BASELINE[0] + 1) * 2 / 3)
    rolled = v1["rolling_sum_complete"]((p - pev).astype(np.float32), 12)
    spei_v1 = np.full(rolled.shape, np.nan, dtype=np.float32)
    for m in range(12):
        xi, alpha, kappa = v1["fit_loglogistic_lmoments"](rolled[(months == m) & in_base], min_samples)
        spei_v1[months == m] = v1["loglogistic_to_spei"](rolled[months == m], xi, alpha, kappa)
    print("SPEI-12 v1 recomputed", flush=True)

    spei = open_arco_zarr(f"{BASE}/derived/spei-chirps-era5/v2/geoChunked.zarr", chunks={})
    spei_v2 = spei["spei12"].sel(time=times).sel(latitude=lat, longitude=lon, method="nearest").astype("float32").load().values
    print("SPEI-12 v2 read", flush=True)

    def shares(a, mask):
        below, limit = [], []
        for layer in a:
            v = layer[mask]; v = v[np.isfinite(v)]
            below.append(np.nan if v.size == 0 else (v < -2).mean())
            limit.append(np.nan if v.size == 0 else (v <= -4.7).mean())
        return np.array(below), np.array(limit)
    land = np.isfinite(p).any(axis=0)
    out = dict(lat=lat, lon=lon, times=times.astype("datetime64[M]").astype(str), years=year_list,
               clim_p=ap[base].mean(axis=0), clim_pev=apev[base].mean(axis=0), clim_et0=aet0[base].mean(axis=0),
               congo_p=congo_mean(ap), congo_pev=congo_mean(apev), congo_et0=congo_mean(aet0))
    for tag, a in (("v1", spei_v1), ("v2", spei_v2)):
        for region, mask in (("congo", in_congo), ("africa", land)):
            below, limit = shares(a, mask)
            out[f"{tag}_{region}_below2"], out[f"{tag}_{region}_limit"] = below, limit
        for month in ("1990-12", "2005-12", "2018-12", "2025-12"):
            out[f"{tag}_map_{month}"] = a[list(out["times"]).index(month)]
    np.savez_compressed(HERE / "data.npz", **out)
    i = list(out["times"]).index("2025-12")
    print("Congo annual P/pev/et0 1981, 2000, 2025:", [(int(y), round(float(a), 0), round(float(b), 0), round(float(c), 0)) for y, a, b, c in zip(year_list, out["congo_p"], out["congo_pev"], out["congo_et0"]) if y in (1981, 2000, 2025)])
    for tag in ("v1", "v2"):
        print(tag, "Congo 2025-12: below -2 %.0f%%, at limit %.0f%%; Africa at limit %.0f%%" % (100 * out[f"{tag}_congo_below2"][i], 100 * out[f"{tag}_congo_limit"][i], 100 * out[f"{tag}_africa_limit"][i]))

if __name__ == "__main__":
    main()
