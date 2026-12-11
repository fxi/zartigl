"""Tests for the NEX-GDDP-CMIP6 pipeline on synthetic daily files and multi-model ensembles."""

from __future__ import annotations

from pathlib import Path
import sys
import tempfile
import unittest

import numpy as np
import xarray as xr

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
import common  # noqa: E402
import contract  # noqa: E402
import convert  # noqa: E402

CONFIG = {
    "bucketUrl": "unused",
    "s3Prefix": "NEX-GDDP-CMIP6",
    "scenarios": ["ssp245", "ssp585"],
    "variables": ["pr", "tas"],
    "baseline": [2013, 2014],
    "horizons": [[2031, 2031], [2071, 2071]],
    "prefix": "zarr/test/cmip6/v1",
    "stores": {
        "timeChunked": {"time": 1, "latitude": 2, "longitude": 3},
        "geoChunked": {"time": 12, "latitude": 2, "longitude": 3},
    },
}


class Cmip6Test(unittest.TestCase):
    def test_pick_latest_version_by_year(self) -> None:
        keys = [
            "a/tas_day_M_ssp245_r1_gn_2031.nc",
            "a/tas_day_M_ssp245_r1_gn_2031_v1.1.nc",
            "a/tas_day_M_ssp245_r1_gn_2031_v2.0.nc",
            "a/tas_day_M_ssp245_r1_gn_2032_v1.1.nc",
        ]
        picked = convert.pick_latest_by_year(keys)
        self.assertEqual(picked[2031], "a/tas_day_M_ssp245_r1_gn_2031_v2.0.nc")
        self.assertEqual(picked[2032], "a/tas_day_M_ssp245_r1_gn_2032_v1.1.nc")

    def test_daily_to_monthly_units(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            days = np.arange("2031-01-01", "2032-01-01", dtype="datetime64[D]").astype("datetime64[ns]")
            lat = np.array([-0.5, 0.5], np.float64)
            lon = np.array([0.5, 180.5, 359.5], np.float64)
            # 1 mm/day = 1/86400 kg m-2 s-1 -> January (31 days) = 31 mm; Feb (28 days) = 28 mm.
            pr = np.full((days.size, 2, 3), 1.0 / 86400.0, dtype=np.float32)
            tas = np.full((days.size, 2, 3), 298.15, dtype=np.float32)  # 25 degC
            p_path = Path(directory) / "pr.nc"
            t_path = Path(directory) / "tas.nc"
            xr.Dataset({"pr": (("time", "lat", "lon"), pr)}, coords={"time": days, "lat": lat, "lon": lon}).to_netcdf(p_path)
            xr.Dataset({"tas": (("time", "lat", "lon"), tas)}, coords={"time": days, "lat": lat, "lon": lon}).to_netcdf(t_path)
            pr_m = convert.read_daily_to_monthly(p_path, "pr", 2031)
            tas_m = convert.read_daily_to_monthly(t_path, "tas", 2031)
            np.testing.assert_allclose(pr_m.isel(time=0).values, 31.0, atol=0.05)
            np.testing.assert_allclose(pr_m.isel(time=1).values, 28.0, atol=0.05)
            np.testing.assert_allclose(tas_m.values, 25.0, atol=0.01)
            self.assertEqual(pr_m["longitude"].values.tolist(), [-179.5, -0.5, 0.5])

    def test_ensemble_median_iqr_and_contract(self) -> None:
        lat = np.array([-0.5, 0.5], np.float64)
        lon = np.array([17.5, 18.0, 18.5], np.float64)
        offsets = {"M1": 1.0, "M2": 2.0, "M3": 3.0}

        def fake_loader(model: str, scenario: str, var: str, year: int) -> xr.DataArray:
            times = np.array([np.datetime64(f"{year:04d}-{m:02d}-01", "ns") for m in range(1, 13)])
            base = 100.0 if var == "pr" else 25.0
            delta = 0.0 if scenario == "historical" else (offsets[model] * (2.0 if scenario == "ssp585" else 1.0))
            vals = np.full((12, 2, 3), base + delta, dtype=np.float32)
            return xr.DataArray(vals, coords={"time": times, "latitude": lat, "longitude": lon},
                                dims=("time", "latitude", "longitude"), name=var)

        with tempfile.TemporaryDirectory() as directory:
            target = common.local_target(Path(directory))
            convert.run(CONFIG, target, models=["M1", "M2", "M3"], loader=fake_loader)
            self.assertIn("nothing to do", convert.plan(CONFIG, target))
            for name in common.STORE_NAMES:
                store = xr.open_zarr(target.store(name), consolidated=True, zarr_format=2)
                self.assertEqual(contract.problems(store), [])
                self.assertEqual(store.sizes["time"], 24)
                # Models deltas for ssp245: [1, 2, 3] -> median=2, IQR=p75(2.5)-p25(1.5)=1.0
                np.testing.assert_allclose(store["tas_anom_ssp245_median"].isel(time=0, latitude=0, longitude=0).values, 2.0, atol=0.02)
                np.testing.assert_allclose(store["tas_anom_ssp245_iqr"].isel(time=0, latitude=0, longitude=0).values, 1.0, atol=0.02)
                # ssp585: [2, 4, 6] -> median=4, IQR=2.0
                np.testing.assert_allclose(store["tas_anom_ssp585_median"].isel(time=0, latitude=0, longitude=0).values, 4.0, atol=0.02)
                np.testing.assert_allclose(store["tas_anom_ssp585_iqr"].isel(time=0, latitude=0, longitude=0).values, 2.0, atol=0.02)

    def test_interrupted_build_resumes_without_reading_again(self) -> None:
        lat = np.array([-0.5, 0.5], np.float64)
        lon = np.array([17.5, 18.0, 18.5], np.float64)
        calls: list[tuple[str, str, str, int]] = []
        broken = {2071}

        def loader(model: str, scenario: str, var: str, year: int) -> xr.DataArray:
            if year in broken:
                raise OSError("connection lost")
            calls.append((model, scenario, var, year))
            times = np.array([np.datetime64(f"{year:04d}-{m:02d}-01", "ns") for m in range(1, 13)])
            vals = np.full((12, 2, 3), 0.0 if scenario == "historical" else float(year - 2000), dtype=np.float32)
            return xr.DataArray(vals, coords={"time": times, "latitude": lat, "longitude": lon},
                                dims=("time", "latitude", "longitude"), name=var)

        with tempfile.TemporaryDirectory() as directory:
            target = common.local_target(Path(directory))
            self.assertIn("missing", convert.plan(CONFIG, target))
            self.assertFalse(convert.run(CONFIG, target, models=["M1", "M2"], loader=loader, budget=-1.0))
            self.assertEqual(calls, [])
            with self.assertRaises(OSError):
                convert.run(CONFIG, target, models=["M1", "M2"], loader=loader)
            self.assertIn("1/2 years written for 2 models; run resumes it", convert.plan(CONFIG, target))
            calls.clear()
            broken.clear()
            self.assertTrue(convert.run(CONFIG, target, models=["M1", "M2"], loader=loader))
            self.assertEqual({call[3] for call in calls}, {2071})
            self.assertIn("nothing to do", convert.plan(CONFIG, target))
            store = xr.open_zarr(target.store("geoChunked"), consolidated=True, zarr_format=2)
            np.testing.assert_allclose(store["tas_anom_ssp245_median"].isel(latitude=0, longitude=0).values,
                                       [31.0] * 12 + [71.0] * 12, atol=0.02)

    def test_ensemble_statistics_of_cells_some_models_miss(self) -> None:
        stack = np.array([1.0, 2.0, 3.0, 4.0, 5.0], np.float32)[:, None, None] * np.ones((5, 1, 3), np.float32)
        stack[:, 0, 1] = np.nan
        stack[0, 0, 2] = np.nan
        median, iqr = convert.ensemble_stats(stack)
        np.testing.assert_allclose(median[0], [3.0, np.nan, 3.5])
        np.testing.assert_allclose(iqr[0], [2.0, np.nan, 1.5])


if __name__ == "__main__":
    unittest.main()
