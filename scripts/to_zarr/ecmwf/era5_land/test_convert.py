"""Tests for the ERA5-Land monthly pipeline, on synthetic NetCDF files shaped like CDS outputs."""

from __future__ import annotations

from datetime import date
from pathlib import Path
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

LAT = np.array([1.0, 0.0, -1.0], np.float32)  # descending as in ERA5-Land
LON = np.array([0.0, 18.0, 180.0, 359.9], np.float32)  # 0..360 as in ERA5-Land
CONFIG = {
    "dataset": "reanalysis-era5-land-monthly-means",
    "firstYear": 1980,
    "baseline": [1981, 1983],
    "prefix": "zarr/test/era5-land/v1",
    "stores": {
        "timeChunked": {"time": 1, "latitude": 3, "longitude": 4},
        "geoChunked": {"time": 6, "latitude": 2, "longitude": 2},
    },
}


def write_year(directory: Path, year: int, months: list[int], temp_shift: float = 0.0) -> Path:
    n = len(months)
    t2m = np.full((n, LAT.size, LON.size), 298.15 + temp_shift, dtype=np.float32)  # 25 degC
    ssrd = np.full((n, LAT.size, LON.size), 86400.0 * 200.0, dtype=np.float32)  # 200 W m-2
    pev = np.full((n, LAT.size, LON.size), -0.005, dtype=np.float32)  # 5 mm/day upward
    swvl1 = np.full((n, LAT.size, LON.size), 0.35, dtype=np.float32)
    t2m[:, 0, 0] = np.nan  # ocean cell
    ssrd[:, 0, 0] = np.nan
    pev[:, 0, 0] = np.nan
    swvl1[:, 0, 0] = np.nan
    times = np.array([np.datetime64(f"{year}-{m:02d}-01", "ns") for m in months])
    source = xr.Dataset(
        {
            "t2m": (("valid_time", "latitude", "longitude"), t2m),
            "ssrd": (("valid_time", "latitude", "longitude"), ssrd),
            "pev": (("valid_time", "latitude", "longitude"), pev),
            "swvl1": (("valid_time", "latitude", "longitude"), swvl1),
            # Inputs of the reference evapotranspiration: dewpoint 20 degC, 101.3 kPa, 20–30 degC, 2 m s-1 at 10 m.
            "d2m": (("valid_time", "latitude", "longitude"), np.where(np.isnan(t2m), np.nan, 293.15).astype(np.float32)),
            "sp": (("valid_time", "latitude", "longitude"), np.where(np.isnan(t2m), np.nan, 101300.0).astype(np.float32)),
            "t2m_max": (("valid_time", "latitude", "longitude"), t2m + 5.0),
            "t2m_min": (("valid_time", "latitude", "longitude"), t2m - 5.0),
            "si10": (("valid_time", "latitude", "longitude"), np.where(np.isnan(t2m), np.nan, 2.0).astype(np.float32)),
        },
        coords={"valid_time": times, "latitude": LAT, "longitude": LON},
    )
    path = directory / f"era5-land-{year}.nc"
    source.to_netcdf(path)
    return path


class Era5LandTest(unittest.TestCase):
    def test_faulty_accumulations_come_from_the_means_by_hour_of_day(self) -> None:
        self.assertEqual(convert.faulty_months(2022, list(range(1, 13))), [9, 10, 11, 12])
        self.assertEqual(convert.faulty_months(2024, list(range(1, 13))), [1, 2])
        self.assertEqual(convert.faulty_months(2021, list(range(1, 13))), [])
        requests = []

        def retrieve(_config, request, directory, name, dataset_id=None):
            requests.append({**request, "dataset": dataset_id})
            months = [int(month) for month in request["month"]]
            times = np.array([np.datetime64(f"2022-{m:02d}-01", "ns") for m in months])
            shape = (LAT.size, LON.size)
            if name.endswith("-diurnal"):
                # 20 degC at night, 30 degC in the afternoon, for each month.
                stamps = np.array([t + np.timedelta64(int(h[:2]), "h") for t in times for h in request["time"]])
                cycle = np.tile(np.linspace(293.15, 303.15, len(request["time"])), len(months))
                values = np.broadcast_to(cycle[:, None, None], (stamps.size, *shape)).astype(np.float32)
                path = directory / f"{name}.nc"
                xr.Dataset({"t2m": (("valid_time", "latitude", "longitude"), values)},
                           coords={"valid_time": stamps, "latitude": LAT, "longitude": LON}).to_netcdf(path)
                return path
            if name.endswith("-wind"):
                lat, lon = np.arange(90.0, -90.25, -45.0), np.arange(0.0, 360.0, 90.0)
                path = directory / f"{name}.nc"
                xr.Dataset({"si10": (("valid_time", "latitude", "longitude"),
                                     np.full((times.size, lat.size, lon.size), 3.0, np.float32))},
                           coords={"valid_time": times, "latitude": lat, "longitude": lon}).to_netcdf(path)
                return path
            path = write_year(directory, 2022, months)
            with xr.open_dataset(path) as source:
                data = source.load().drop_vars(["t2m_max", "t2m_min", "si10"])
            if "accumulations" not in name:
                # The faulty monthly means hold about half of the daily totals from September.
                late = data["valid_time"].dt.month.values >= 9
                for name_ in ("ssrd", "pev"):
                    data[name_].values[late] *= 0.56
            path = directory / f"{name}-source.nc"
            data.to_netcdf(path)
            return path

        with tempfile.TemporaryDirectory() as directory, mock.patch.object(convert, "retrieve", retrieve):
            path = convert.fetch_year(CONFIG, 2022, Path(directory), list(range(1, 13)))
            year = convert.read_year(path)
        self.assertEqual(requests[1]["product_type"], ["monthly_averaged_reanalysis_by_hour_of_day"])
        self.assertEqual(requests[1]["month"], ["09", "10", "11", "12"])
        self.assertEqual(requests[1]["variable"], ["surface_solar_radiation_downwards", "potential_evaporation"])
        np.testing.assert_allclose(year["ssrd"].values[:, 1, 1], 200.0, rtol=1e-5)
        np.testing.assert_allclose(year["pev"].values[8:, 1, 1] / [30, 31, 30, 31], 5.0, rtol=1e-5)
        self.assertEqual(year.sizes["time"], 12)
        self.assertEqual(requests[2]["time"], list(convert.DIURNAL_HOURS))
        self.assertEqual(requests[3]["dataset"], convert.WIND_DATASET)
        with tempfile.TemporaryDirectory() as directory, mock.patch.object(convert, "retrieve", retrieve):
            with xr.open_dataset(convert.fetch_year(CONFIG, 2022, Path(directory), [1, 2])) as inputs:
                np.testing.assert_allclose(inputs["t2m_max"].values, 303.15, rtol=1e-6)
                np.testing.assert_allclose(inputs["t2m_min"].values, 293.15, rtol=1e-6)
                np.testing.assert_allclose(inputs["si10"].values, 3.0, rtol=1e-6)   # also at 359.9 E

    def test_reference_evapotranspiration_matches_fao56_example_17(self) -> None:
        # Allen et al. (1998), example 17: Bangkok, April, monthly means. ET0 = 5.72 mm day-1.
        def cell(value: float) -> np.ndarray:
            return np.full((1, 1, 1), value)

        dewpoint = 237.3 * np.log(2.85 / 0.6108) / (17.27 - np.log(2.85 / 0.6108))   # ea = 2.85 kPa
        et0 = convert.reference_evapotranspiration(
            tmax=cell(34.8), tmin=cell(25.6), tdew=cell(dewpoint), wind10=cell(2.0 / 0.748),
            solar=cell(22.65), pressure=cell(101.3), soil_heat=cell(0.14),
            latitude=np.array([13.73]), day_of_year=np.array([105.0]))
        self.assertAlmostEqual(float(et0[0, 0, 0]), 5.72, delta=0.05)
        np.testing.assert_allclose(convert.extraterrestrial_radiation(np.array([13.73]), np.array([105.0])),
                                   38.06, atol=0.05)
        self.assertEqual(convert.mid_month_day(np.array(["2022-04-01"], "datetime64[ns]")).tolist(), [106.0])

    def test_unit_sign_conversions_and_contract(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            files = {
                1980: write_year(Path(directory), 1980, list(range(1, 13)), temp_shift=-1.0),
                1981: write_year(Path(directory), 1981, list(range(1, 13)), temp_shift=-0.5),
                1982: write_year(Path(directory), 1982, list(range(1, 13)), temp_shift=0.0),
                1983: write_year(Path(directory), 1983, list(range(1, 13)), temp_shift=0.5),
                1984: write_year(Path(directory), 1984, [1, 2], temp_shift=1.5),
            }
            target = common.local_target(Path(directory) / "stores")
            convert.run(CONFIG, target, end_date=date(1984, 2, 1),
                        fetch=lambda _c, y, _d, _m: files.get(y))
            for name in common.STORE_NAMES:
                store = xr.open_zarr(target.store(name), consolidated=True, zarr_format=2)
                self.assertEqual(contract.problems(store), [])
                self.assertEqual(store.sizes["time"], 50)
                # Longitude rolled to [-180, 180) and sorted ascending: [-180, -0.1, 0.0, 18.0]
                self.assertEqual(store["longitude"].values.tolist(), [-180.0, -0.1, 0.0, 18.0])
                # January 1984 (31 days): tas=26.5 C, anom=+1.5 C, ssrd=200 W m-2, pev=5*31=155 mm
                jan84 = store.sel(time="1984-01-01", latitude=0.0, longitude=18.0)
                np.testing.assert_allclose(jan84["tas"].values, 26.5, atol=0.02)
                np.testing.assert_allclose(jan84["tas_anom"].values, 1.5, atol=0.01)
                np.testing.assert_allclose(jan84["ssrd"].values, 200.0, atol=0.1)
                np.testing.assert_allclose(jan84["pev"].values, 155.0, atol=0.3)
                np.testing.assert_allclose(jan84["swvl1"].values, 0.35, atol=0.001)
                # Reference evapotranspiration of a warm, sunny month: a few mm per day, far below pev.
                self.assertTrue(90.0 < float(jan84["et0"].values) < 155.0)
                self.assertEqual(store["et0"].attrs["units"], "mm")
                # February 1984 (leap year, 29 days): pev = 5 * 29 = 145 mm
                feb84 = store.sel(time="1984-02-01", latitude=0.0, longitude=18.0)
                np.testing.assert_allclose(feb84["pev"].values, 145.0, atol=0.3)


if __name__ == "__main__":
    unittest.main()
