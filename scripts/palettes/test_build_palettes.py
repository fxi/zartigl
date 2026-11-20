"""Tests of build_palettes.py: color difference, downsampling, merging."""

from __future__ import annotations

import unittest

import build_palettes as bp


class DeltaE2000(unittest.TestCase):
    def test_sharma_reference_pairs(self):
        # Sharma, Wu, Dalal (2005), table 1, pairs 1, 7 and 17.
        cases = [
            ((50.0, 2.6772, -79.7751), (50.0, 0.0, -82.7485), 2.0425),
            ((50.0, 0.0, 0.0), (50.0, -1.0, 2.0), 2.3669),
            ((50.0, 2.5, 0.0), (73.0, 25.0, -18.0), 27.1492),
        ]
        for lab1, lab2, expected in cases:
            self.assertAlmostEqual(bp.delta_e2000(lab1, lab2), expected, places=4)

    def test_identical_colors(self):
        lab = bp.rgb_to_lab((12, 200, 99))
        self.assertEqual(bp.delta_e2000(lab, lab), 0)


class Downsample(unittest.TestCase):
    def test_linear_ramp_needs_two_stops(self):
        source = [(i, i, i) for i in range(256)]
        colors, error = bp.downsample(source)
        self.assertEqual(colors, ["#000000", "#ffffff"])
        self.assertLess(error, bp.MAX_DELTA_E)

    def test_bent_ramp_keeps_the_bend(self):
        source = [(min(i, 255 - i) * 2, 0, 0) for i in range(256)]
        colors, error = bp.downsample(source)
        self.assertGreater(len(colors), 2)
        self.assertLessEqual(error, bp.MAX_DELTA_E)


class Build(unittest.TestCase):
    def test_keeps_hand_written_palettes_and_drops_stale_generated_ones(self):
        manifest = {
            "palettes": [
                {"id": "turbo", "label": "Turbo", "tags": ["rainbow"], "from": "turbo"}
            ]
        }
        existing = {
            "thermal": {"label": "Thermal", "tags": [], "colors": ["#000", "#fff"]},
            "old": {"label": "Old", "tags": [], "source": "x", "colors": ["#000", "#fff"]},
        }
        result, _ = bp.build(manifest, existing)
        self.assertEqual(list(result), ["thermal", "turbo"])
        self.assertEqual(result["thermal"], existing["thermal"])
        self.assertEqual(result["turbo"]["source"], "turbo (Google, Apache-2.0)")

    def test_rejects_unknown_sources(self):
        with self.assertRaises(ValueError):
            bp.source_ramp("matplotlib:viridis")


if __name__ == "__main__":
    unittest.main()
