"""Tests for the derived SPEI-3 / SPEI-12 pipeline, including L-moments vs log-logistic accuracy."""

from __future__ import annotations

import itertools
from pathlib import Path
import sys
import tempfile
import unittest

import numpy as np
from scipy import stats
import xarray as xr

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
import common  # noqa: E402
import contract  # noqa: E402
import convert  # noqa: E402

CONFIG = {
    "chirpsPrefix": "unused",
    "era5Prefix": "unused",
    "firstYear": 1981,
    "baseline": [1981, 1985],
    "scales": [3, 12],
    "prefix": "zarr/test/spei/v1",
    "stores": {
        "timeChunked": {"time": 1, "latitude": 3, "longitude": 4},
        "geoChunked": {"time": 12, "latitude": 2, "longitude": 2},
    },
}


def make_inputs() -> tuple[xr.Dataset, xr.Dataset]:
    times = np.arange("1981-01", "1987-01", dtype="datetime64[M]").astype("datetime64[ns]")
    rng = np.random.default_rng(42)
    c_lat = np.array([-0.05, 0.0, 0.05], np.float64)
    c_lon = np.array([17.95, 18.0, 18.05, 18.1], np.float64)
    e_lat = np.array([-0.1, 0.0, 0.1], np.float64)
    e_lon = np.array([17.9, 18.0, 18.1, 18.2], np.float64)
    months = np.arange(times.size) % 12
    precip = (150.0 + 40.0 * np.sin(2 * np.pi * months / 12.0))[:, None, None] + rng.normal(
        0, 15.0, size=(times.size, c_lat.size, c_lon.size)
    )
    precip = np.clip(precip, 0.0, None).astype(np.float32)
    precip[:, 2, 3] = np.nan  # ocean
    precip[:, 1, 2] = 2.0  # desert: 2 mm of rain for 110 mm of evapotranspiration
    pev = np.full((times.size, e_lat.size, e_lon.size), 110.0, dtype=np.float32) + rng.normal(
        0, 5.0, size=(times.size, e_lat.size, e_lon.size)
    ).astype(np.float32)
    chirps_ds = xr.Dataset(
        {"precipitation": (("time", "latitude", "longitude"), precip)},
        coords={"time": times, "latitude": c_lat, "longitude": c_lon},
    )
    era5_ds = xr.Dataset(
        {"et0": (("time", "latitude", "longitude"), pev)},
        coords={"time": times, "latitude": e_lat, "longitude": e_lon},
    )
    return chirps_ds, era5_ds


class SpeiTest(unittest.TestCase):
    def test_lmoments_recovers_loglogistic_parameters(self) -> None:
        rng = np.random.default_rng(7)
        # Draw a large sample from scipy.stats.fisk (3-parameter log-logistic: c=beta=5, loc=-100, scale=150).
        # In GLO parameterization: kappa = -1/beta = -0.2, xi = loc + scale = 50, alpha_glo = scale / beta = 30.
        sample = stats.fisk.rvs(c=5.0, loc=-100.0, scale=150.0, size=(5000, 1), random_state=rng)
        xi, alpha, kappa = convert.fit_loglogistic_lmoments(sample, min_samples=10)
        self.assertAlmostEqual(float(kappa[0]), -0.2, delta=0.015)
        self.assertAlmostEqual(float(xi[0]), 50.0, delta=3.0)
        self.assertAlmostEqual(float(alpha[0]), 30.0, delta=2.0)

    def test_fit_uses_unbiased_sample_l_moments(self) -> None:
        # Sample L-moments of Hosking (1990, eq. 2.1): means over all subsamples of the order statistics.
        sample = np.random.default_rng(3).gamma(2.0, 40.0, size=20) - 60.0
        subsets = lambda size: [sorted(c) for c in itertools.combinations(sample, size)]  # noqa: E731
        l2 = np.mean([c[1] - c[0] for c in subsets(2)]) / 2
        l3 = np.mean([c[2] - 2 * c[1] + c[0] for c in subsets(3)]) / 3
        xi, alpha, kappa = convert.fit_loglogistic_lmoments(sample[:, None], min_samples=14)
        self.assertAlmostEqual(float(kappa[0]), -l3 / l2, places=5)
        g = np.pi * kappa[0] / np.sin(np.pi * kappa[0])
        self.assertAlmostEqual(float(alpha[0]), l2 / g, places=3)
        self.assertAlmostEqual(float(xi[0]), sample.mean() - alpha[0] * (1 - g) / kappa[0], places=3)

    def test_inputs_without_a_store_are_named(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            targets = convert.input_targets(CONFIG, f"{directory}/chirps", f"{directory}/era5")
            self.assertEqual(convert.missing_inputs(targets), [f"{directory}/chirps", f"{directory}/era5"])

    def test_run_waits_for_the_whole_baseline(self) -> None:
        chirps_ds, era5_ds = make_inputs()
        with tempfile.TemporaryDirectory() as directory:
            target = common.local_target(Path(directory))
            # CHIRPS still being built: 1981–1984 of a 1981–1985 baseline.
            convert.run(CONFIG, target, chirps_ds.isel(time=slice(0, 48)), era5_ds, rows=2)
            self.assertFalse(convert.params_exists(CONFIG, target))
            self.assertEqual(common.stored_times(target, "timeChunked").size, 0)

    def test_end_to_end_calibration_and_contract(self) -> None:
        chirps_ds, era5_ds = make_inputs()
        with tempfile.TemporaryDirectory() as directory:
            target = common.local_target(Path(directory))
            convert.run(CONFIG, target, chirps_ds, era5_ds, rows=2)
            for name in common.STORE_NAMES:
                store = xr.open_zarr(target.store(name), consolidated=True, zarr_format=2)
                self.assertEqual(contract.problems(store), [])
                self.assertEqual(store.sizes["time"], 72)
                # First 2 months missing for spei3; first 11 months missing for spei12.
                self.assertTrue(np.isnan(store["spei3"].isel(time=1, latitude=0, longitude=0).values))
                self.assertTrue(np.isfinite(store["spei3"].isel(time=2, latitude=0, longitude=0).values))
                self.assertTrue(np.isnan(store["spei12"].isel(time=10, latitude=0, longitude=0).values))
                self.assertTrue(np.isfinite(store["spei12"].isel(time=11, latitude=0, longitude=0).values))
                # A hyper-arid cell has no index.
                self.assertTrue(np.isnan(store["spei3"].isel(latitude=1, longitude=2).values).all())
                # Ocean cell stays NaN.
                self.assertTrue(np.isnan(store["spei12"].isel(time=24, latitude=2, longitude=3).values))
                # Baseline SPEI mean should be near 0.
                mean_spei3 = float(np.nanmean(store["spei3"].isel(time=slice(12, 60), latitude=0, longitude=0).values))
                self.assertLess(abs(mean_spei3), 0.3)


if __name__ == "__main__":
    unittest.main()
