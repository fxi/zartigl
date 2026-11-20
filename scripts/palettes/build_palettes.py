#!/usr/bin/env python3
# /// script
# requires-python = ">=3.10"
# dependencies = ["colorcet==3.1.0"]
# ///
"""
Generate the palettes listed in manifest.json into src/lib/palettes.json.

Usage:
    uv run scripts/palettes/build_palettes.py           # write
    uv run scripts/palettes/build_palettes.py --check   # fail if out of date

Each source ramp (256 colors) is reduced to the fewest evenly spaced stops
whose linear sRGB interpolation, as `resolveColorRamp` and a canvas gradient
draw it, stays within MAX_DELTA_E (CIEDE2000) of every source color. The
generator owns only the ids in the manifest; hand-written palettes keep their
place and content. Output is deterministic.
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
MANIFEST_PATH = HERE / "manifest.json"
PALETTES_PATH = HERE.parent.parent / "src" / "lib" / "palettes.json"

MAX_DELTA_E = 1.0
MAX_STOPS = 64
SOURCE_SIZE = 256

Rgb = tuple[float, float, float]


# --- color math -------------------------------------------------------------


def hex_to_rgb(color: str) -> Rgb:
    value = color.lstrip("#")
    return tuple(int(value[i : i + 2], 16) for i in (0, 2, 4))  # type: ignore[return-value]


def rgb_to_hex(rgb: Rgb) -> str:
    return "#" + "".join(f"{round(min(255, max(0, c))):02x}" for c in rgb)


def _linear(c: float) -> float:
    c /= 255
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def rgb_to_lab(rgb: Rgb) -> Rgb:
    r, g, b = (_linear(c) for c in rgb)
    x = (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047
    y = 0.2126729 * r + 0.7151522 * g + 0.0721750 * b
    z = (0.0193339 * r + 0.1191920 * g + 0.9503041 * b) / 1.08883

    def f(t: float) -> float:
        return t ** (1 / 3) if t > 216 / 24389 else (24389 / 27 * t + 16) / 116

    fx, fy, fz = f(x), f(y), f(z)
    return (116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz))


def delta_e2000(lab1: Rgb, lab2: Rgb) -> float:
    """CIEDE2000 color difference (Sharma, Wu, Dalal 2005)."""
    l1, a1, b1 = lab1
    l2, a2, b2 = lab2
    c1 = math.hypot(a1, b1)
    c2 = math.hypot(a2, b2)
    c_bar = (c1 + c2) / 2
    g = 0.5 * (1 - math.sqrt(c_bar**7 / (c_bar**7 + 25**7)))
    a1p, a2p = a1 * (1 + g), a2 * (1 + g)
    c1p, c2p = math.hypot(a1p, b1), math.hypot(a2p, b2)
    h1p = math.degrees(math.atan2(b1, a1p)) % 360
    h2p = math.degrees(math.atan2(b2, a2p)) % 360

    dlp = l2 - l1
    dcp = c2p - c1p
    if c1p * c2p == 0:
        dhp = 0.0
    elif abs(h2p - h1p) <= 180:
        dhp = h2p - h1p
    elif h2p - h1p > 180:
        dhp = h2p - h1p - 360
    else:
        dhp = h2p - h1p + 360
    dHp = 2 * math.sqrt(c1p * c2p) * math.sin(math.radians(dhp / 2))

    lp_bar = (l1 + l2) / 2
    cp_bar = (c1p + c2p) / 2
    if c1p * c2p == 0:
        hp_bar = h1p + h2p
    elif abs(h1p - h2p) <= 180:
        hp_bar = (h1p + h2p) / 2
    elif h1p + h2p < 360:
        hp_bar = (h1p + h2p + 360) / 2
    else:
        hp_bar = (h1p + h2p - 360) / 2

    t = (
        1
        - 0.17 * math.cos(math.radians(hp_bar - 30))
        + 0.24 * math.cos(math.radians(2 * hp_bar))
        + 0.32 * math.cos(math.radians(3 * hp_bar + 6))
        - 0.20 * math.cos(math.radians(4 * hp_bar - 63))
    )
    d_theta = 30 * math.exp(-(((hp_bar - 275) / 25) ** 2))
    rc = 2 * math.sqrt(cp_bar**7 / (cp_bar**7 + 25**7))
    sl = 1 + 0.015 * (lp_bar - 50) ** 2 / math.sqrt(20 + (lp_bar - 50) ** 2)
    sc = 1 + 0.045 * cp_bar
    sh = 1 + 0.015 * cp_bar * t
    rt = -math.sin(math.radians(2 * d_theta)) * rc
    return math.sqrt(
        (dlp / sl) ** 2
        + (dcp / sc) ** 2
        + (dHp / sh) ** 2
        + rt * (dcp / sc) * (dHp / sh)
    )


# --- ramps ------------------------------------------------------------------


def lerp_rgb(ramp: list[Rgb], t: float) -> Rgb:
    """Color of evenly spaced `ramp` at `t` in [0, 1], interpolated in sRGB."""
    x = min(1.0, max(0.0, t)) * (len(ramp) - 1)
    i = min(len(ramp) - 2, int(math.floor(x)))
    f = x - i
    a, b = ramp[i], ramp[i + 1]
    return tuple(a[c] + (b[c] - a[c]) * f for c in range(3))  # type: ignore[return-value]


def max_error(source: list[Rgb], stops: list[Rgb]) -> float:
    n = len(source)
    return max(
        delta_e2000(rgb_to_lab(source[i]), rgb_to_lab(lerp_rgb(stops, i / (n - 1))))
        for i in range(n)
    )


def downsample(source: list[Rgb]) -> tuple[list[str], float]:
    """Fewest evenly spaced hex stops reproducing `source` within MAX_DELTA_E."""
    best: tuple[list[str], float] | None = None
    for count in range(2, MAX_STOPS + 1):
        colors = [rgb_to_hex(lerp_rgb(source, k / (count - 1))) for k in range(count)]
        error = max_error(source, [hex_to_rgb(c) for c in colors])
        best = (colors, error)
        if error <= MAX_DELTA_E:
            break
    assert best is not None
    return best


def turbo(t: float) -> Rgb:
    """Google's Turbo, polynomial approximation (Apache 2.0)."""
    x = min(1.0, max(0.0, t))

    def poly(c: list[float]) -> float:
        v = 0.0
        for k in reversed(c):
            v = v * x + k
        return round(min(1.0, max(0.0, v)) * 255)

    return (
        poly([0.13572138, 4.6153926, -42.66032258, 132.13108234, -152.94239396, 59.28637943]),
        poly([0.09140261, 2.19418839, 4.84296658, -14.18503333, 4.27729857, 2.82956604]),
        poly([0.1066733, 12.64194608, -60.58204836, 110.36276771, -89.90310912, 27.34824973]),
    )


def source_ramp(spec: str) -> tuple[list[Rgb], str]:
    """256 source colors and the `source` attribution of a manifest `from`."""
    if spec == "turbo":
        ramp = [turbo(i / (SOURCE_SIZE - 1)) for i in range(SOURCE_SIZE)]
        return ramp, "turbo (Google, Apache-2.0)"
    kind, _, name = spec.partition(":")
    if kind != "colorcet" or not name:
        raise ValueError(f"Unknown palette source: {spec!r}")
    import colorcet

    if name not in colorcet.palette:
        raise ValueError(f"colorcet {colorcet.__version__} has no palette {name!r}")
    ramp = [hex_to_rgb(c) for c in colorcet.palette[name]]
    full = next(
        (k for k, aliases in colorcet.aliases.items() if name in aliases), name
    )
    return ramp, f"colorcet {full} (CC-BY-4.0, Peter Kovesi)"


# --- palettes.json ------------------------------------------------------------


def build(manifest: dict, existing: dict) -> tuple[dict, list[str]]:
    generated: dict[str, dict] = {}
    report = []
    for entry in manifest["palettes"]:
        ramp, source = source_ramp(entry["from"])
        colors, error = downsample(ramp)
        generated[entry["id"]] = {
            "label": entry["label"],
            "tags": entry["tags"],
            "source": source,
            "colors": colors,
        }
        report.append(f"{entry['id']:<16} {len(colors):>3} stops  max ΔE {error:.2f}")

    owned = set(generated)
    # Hand-written entries first, in their order; generated ones after.
    result = {k: v for k, v in existing.items() if k not in owned and "source" not in v}
    stale = [k for k, v in existing.items() if "source" in v and k not in owned]
    if stale:
        report.append(f"dropped generated ids no longer in the manifest: {stale}")
    result.update(generated)
    return result, report


def dump(palettes: dict) -> str:
    """JSON as prettier writes it: short arrays inline, colors one per line."""
    lines = ["{"]
    items = list(palettes.items())
    for i, (pid, entry) in enumerate(items):
        lines.append(f"  {json.dumps(pid)}: {{")
        fields = list(entry.items())
        for j, (key, value) in enumerate(fields):
            comma = "," if j < len(fields) - 1 else ""
            inline = json.dumps(value, ensure_ascii=False).replace('","', '", "')
            if isinstance(value, list) and len(f"    {json.dumps(key)}: {inline}{comma}") > 80:
                lines.append(f"    {json.dumps(key)}: [")
                lines += [
                    f"      {json.dumps(v)}{',' if k < len(value) - 1 else ''}"
                    for k, v in enumerate(value)
                ]
                lines.append(f"    ]{comma}")
            else:
                lines.append(f"    {json.dumps(key)}: {inline}{comma}")
        lines.append("  }" + ("," if i < len(items) - 1 else ""))
    lines.append("}")
    return "\n".join(lines) + "\n"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[1])
    parser.add_argument("--check", action="store_true", help="fail if palettes.json is out of date")
    args = parser.parse_args()

    manifest = json.loads(MANIFEST_PATH.read_text())
    current = PALETTES_PATH.read_text()
    palettes, report = build(manifest, json.loads(current))
    text = dump(palettes)
    print("\n".join(report))

    if args.check:
        if text != current:
            print(f"{PALETTES_PATH} is out of date: run build_palettes.py", file=sys.stderr)
            return 1
        print("palettes.json is up to date")
        return 0
    PALETTES_PATH.write_text(text)
    print(f"wrote {len(palettes)} palettes to {PALETTES_PATH}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
