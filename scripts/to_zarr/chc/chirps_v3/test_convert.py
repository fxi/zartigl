"""Tests for the CHIRPS v3.0 pipeline, on synthetic year files shaped like chirps-v3.0.<year>.monthly.nc."""

from __future__ import annotations

from datetime import date
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
from unittest import mock

import numpy as np
import xarray as xr

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
import common  # noqa: E402
import contract  # noqa: E402
import convert  # noqa: E402

LAT = np.array([-0.025, 0.025, 0.075], np.float32)
LON = np.array([17.975, 18.025, 18.075, 18.125], np.float32)
CONFIG = {
    "sourceUrl": "unused/{year}",
    "firstYear": 1981,
    "baseline": [1981, 1983],
    "prefix": "zarr/test/chirps-v3/v3.0",
    "stores": {
        "timeChunked": {"time": 1, "latitude": 3, "longitude": 4},
        "geoChunked": {"time": 6, "latitude": 2, "longitude": 2},
    },
}


def write_year(directory: Path, year: int, months: int, shift: float = 0.0) -> Path:
    values = np.empty((months, LAT.size, LON.size), np.float32)
    for month in range(months):
        values[month] = 120.0 + 10.0 * month + shift + np.arange(LON.size)[None, :]
    values[:, 2, 3] = np.nan  # ocean cell
    times = np.array([np.datetime64(f"{year}-{m + 1:02d}-01", "ns") for m in range(months)])
    source = xr.Dataset(
        {"precip": (("time", "latitude", "longitude"), values, {"units": "mm/month"})},
        coords={"time": times, "latitude": LAT, "longitude": LON},
    )
    path = directory / f"chirps-v3.0.{year}.monthly.nc"
    source.to_netcdf(path)
    return path


def baseline_files(directory: Path) -> dict[int, Path]:
    return {year: write_year(directory, year, 12, shift=10.0 * (year - 1982)) for year in (1981, 1982, 1983)}


class ChirpsTest(unittest.TestCase):
    def test_climatology_and_anomalies_meet_contract(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            files = baseline_files(Path(directory))
            files[1984] = write_year(Path(directory), 1984, 4, shift=25.0)
            target = common.local_target(Path(directory) / "stores")
            self.assertIn("climatology_1981_1983 missing", convert.plan(CONFIG, target, today=date(1984, 6, 1)))
            convert.run(CONFIG, target, today=date(1984, 6, 1), fetch=lambda _c, y, _d: files.get(y))
            self.assertIn("climatology_1981_1983 ready", convert.plan(CONFIG, target, today=date(1984, 6, 1)))
            for name in common.STORE_NAMES:
                store = xr.open_zarr(target.store(name), consolidated=True, zarr_format=2)
                self.assertEqual(contract.problems(store), [])
                self.assertEqual(store.sizes["time"], 40)
                # 1982 is the middle year of 1981-1983, so its anomaly is 0; 1984 has +25 mm anomaly.
                np.testing.assert_allclose(store["precipitation_anom"].isel(time=12, latitude=0, longitude=0).values,
                                           0.0, atol=0.25)
                np.testing.assert_allclose(store["precipitation_anom"].isel(time=36, latitude=0, longitude=0).values,
                                           25.0, atol=0.25)
                self.assertTrue(np.isnan(store["precipitation"].isel(time=0, latitude=2, longitude=3).values))

    def test_values_beyond_the_packing_are_stored_at_its_limit(self) -> None:
        values = np.full((1, LAT.size, LON.size), 100.0, np.float32)
        values[0, 0, 0] = 7676.0
        coords = {"latitude": LAT.astype(np.float64), "longitude": LON.astype(np.float64)}
        precip = xr.DataArray(values, dims=contract.DIMS, name="precipitation",
                              coords={"time": [np.datetime64("1998-08-01", "ns")], **coords})
        normals = xr.Dataset(
            {"precipitation": (("month", "latitude", "longitude"), np.full((12, LAT.size, LON.size), 100.0, np.float32))},
            coords=coords, attrs={"baseline": [1981, 2000]})
        result = convert.dataset(precip, normals)
        limit = 32766 * convert.SCALES["precipitation"]
        self.assertAlmostEqual(float(result["precipitation"][0, 0, 0]), limit, places=2)
        self.assertAlmostEqual(float(result["precipitation_anom"][0, 0, 0]), limit, places=2)
        self.assertEqual(float(result["precipitation"][0, 1, 1]), 100.0)

    def test_download_waits_and_tries_again_when_rate_limited(self) -> None:
        def response(status: int, headers: dict[str, str] | None = None) -> mock.MagicMock:
            answer = mock.MagicMock(status_code=status, headers=headers or {})
            answer.__enter__.return_value = answer
            answer.iter_content.return_value = [b"data"]
            return answer

        answers = [response(429, {"Retry-After": "7"}), response(503), response(200)]
        with tempfile.TemporaryDirectory() as directory, \
                mock.patch("requests.get", side_effect=answers), \
                mock.patch("time.sleep") as sleep:
            path = convert.download("https://example.org/year.nc", Path(directory) / "year.nc")
            self.assertEqual(path.read_bytes(), b"data")
        self.assertEqual([call.args[0] for call in sleep.call_args_list], [7.0, 60.0])

    def test_missing_climatology_after_stores_exist_raises(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            files = baseline_files(Path(directory))
            target = common.local_target(Path(directory) / "stores")
            convert.run(CONFIG, target, today=date(1983, 12, 31), fetch=lambda _c, y, _d: files.get(y))
            shutil.rmtree(Path(directory) / "stores" / "climatology_1981_1983.zarr")
            with self.assertRaisesRegex(RuntimeError, "new store version"):
                convert.run(CONFIG, target, today=date(1984, 3, 1), fetch=lambda _c, y, _d: files.get(y))


if __name__ == "__main__":
    unittest.main()
