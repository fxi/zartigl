# /// script
# requires-python = ">=3.12"
# dependencies = ["numpy>=2.0", "matplotlib>=3.9"]
# ///
"""Figures of the report from data.npz. Usage: uv run figures.py"""
from pathlib import Path
import numpy as np
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.patches import Rectangle

HERE = Path(__file__).resolve().parent
d = np.load(HERE / "data.npz")
INK, MUTED, GRID = "#191919", "#666666", "#e6e6e6"
BLUE, ORANGE, AQUA = "#257de0", "#f47230", "#00b894"
CONGO = (15.0, -5.0, 13.0, 10.0)
plt.rcParams.update({
    "font.size": 8, "axes.edgecolor": MUTED, "axes.labelcolor": MUTED, "xtick.color": MUTED, "ytick.color": MUTED,
    "axes.spines.top": False, "axes.spines.right": False, "axes.linewidth": 0.6, "axes.titlesize": 8.5,
    "axes.titleweight": "bold", "axes.titlecolor": INK, "axes.titlelocation": "left", "pdf.fonttype": 42,
})
lat, lon, years = d["lat"], d["lon"], d["years"]
extent = (lon[0] - 0.125, lon[-1] + 0.125, lat[0] - 0.125, lat[-1] + 0.125)

def panel_map(ax, field, title, cmap, vmin, vmax):
    """A field over Africa; land without a value is grey, sea white."""
    land = np.isfinite(d["clim_p"])
    ax.imshow(np.where(land, 1.0, np.nan), origin="lower", extent=extent, cmap="Greys", vmin=0, vmax=6, interpolation="nearest")
    cm = plt.get_cmap(cmap).copy()
    cm.set_bad((0, 0, 0, 0))
    image = ax.imshow(np.where(land, field, np.nan), origin="lower", extent=extent, cmap=cm, vmin=vmin, vmax=vmax, interpolation="nearest")
    ax.add_patch(Rectangle(CONGO[:2], CONGO[2], CONGO[3], fill=False, edgecolor="#ffffff", linewidth=1.8))
    ax.add_patch(Rectangle(CONGO[:2], CONGO[2], CONGO[3], fill=False, edgecolor=INK, linewidth=0.9))
    ax.set_title(title, loc="center", fontweight="normal", fontsize=8)
    ax.set_xticks([]); ax.set_yticks([])
    for side in ax.spines.values():
        side.set_visible(False)
    return image

def end_label(ax, x, y, text, dy=0.0):
    ax.annotate(text, (x, y), xytext=(5, dy), textcoords="offset points", va="center", ha="left", color=INK, fontsize=7.5)

def colorbar(fig, image, box, label):
    bar = fig.colorbar(image, cax=fig.add_axes(box), orientation="horizontal", extend="both")
    bar.set_label(label, fontsize=7.5)
    bar.ax.tick_params(labelsize=7, length=2)
    bar.ax.locator_params(nbins=5)
    if image.norm.vmax == 4.75:
        bar.set_ticks([-4.75, -2, 0, 2, 4.75])
    bar.outline.set_visible(False)

MAP_W, MAP_H, MAP_Y = 0.205, 0.60, 0.25

# Figure 1: the cause.
fig = plt.figure(figsize=(7.1, 2.9))
ax = fig.add_axes([0.085, 0.13, 0.27, 0.74])
for key, color, name, dy in (("congo_pev", ORANGE, "ERA5-Land pev (v1)", 0), ("congo_p", BLUE, "CHIRPS precipitation", 7),
                             ("congo_et0", AQUA, "FAO-56 ET0 (v2)", -7)):
    ax.plot(years, d[key], color=color, linewidth=1.6)
    end_label(ax, years[-1], d[key][-1], name, dy)
ax.set_ylim(0, 8200); ax.set_xlim(years[0], years[-1])
ax.set_ylabel("mm per year")
ax.yaxis.grid(True, color=GRID, linewidth=0.6); ax.set_axisbelow(True)
ax.set_title("a  Congo Basin: annual totals")
fig.text(0.555, 0.925, "b  Annual water balance, mean 1981–2000", fontsize=8.5, fontweight="bold", color=INK)
for slot, (key, title) in enumerate((("clim_pev", "precipitation − pev (v1)"), ("clim_et0", "precipitation − ET0 (v2)"))):
    image = panel_map(fig.add_axes([0.555 + slot * 0.225, MAP_Y, MAP_W, MAP_H]), d["clim_p"] - d[key], title, "BrBG", -3000, 3000)
colorbar(fig, image, [0.63, 0.15, 0.28, 0.028], "mm per year (scale ends at ±3,000)")
fig.savefig(HERE / "fig1_cause.pdf"); fig.savefig(HERE / "fig1_cause.png", dpi=200)
plt.close(fig)

# Figure 2: the effect.
fig = plt.figure(figsize=(7.1, 2.9))
fig.text(0.005, 0.925, "a  SPEI-12, December 2025", fontsize=8.5, fontweight="bold", color=INK)
for slot, (tag, title) in enumerate((("v1", "v1, recomputed"), ("v2", "v2, published"))):
    image = panel_map(fig.add_axes([0.005 + slot * 0.225, MAP_Y, MAP_W, MAP_H]), d[f"{tag}_map_2025-12"], title, "RdBu", -4.75, 4.75)
colorbar(fig, image, [0.08, 0.15, 0.28, 0.028], "SPEI (red: drier; grey: no value)")
times = d["times"].astype("datetime64[M]")
of_year = times.astype("datetime64[Y]").astype(int) + 1970
def yearly(series):
    return np.array([np.nanmean(series[of_year == year]) if np.isfinite(series[of_year == year]).any() else np.nan for year in years])
for slot, (region, title) in enumerate((("africa", "b  Africa box: cells at the lower limit"), ("congo", "c  Congo Basin box: cells at the lower limit"))):
    ax = fig.add_axes([0.545, 0.60 - slot * 0.47, 0.37, 0.27])
    for tag, color in (("v1", ORANGE), ("v2", BLUE)):
        series = 100 * yearly(d[f"{tag}_{region}_limit"])
        ax.plot(years, series, color=color, linewidth=1.6)
        end_label(ax, years[-1], series[-1], f"{tag}  {series[-1]:.0f} %")
    ax.set_xlim(1982, years[-1]); ax.set_ylim(0, 70)
    ax.set_xticks([1985, 1995, 2005, 2015, 2025])
    ax.yaxis.grid(True, color=GRID, linewidth=0.6); ax.set_axisbelow(True)
    ax.set_ylabel("% of cells")
    ax.set_title(title)
fig.savefig(HERE / "fig2_effect.pdf"); fig.savefig(HERE / "fig2_effect.png", dpi=200)
plt.close(fig)

i = list(d["times"]).index("2025-12")
for year in (1990, 2005, 2018, 2025):
    j = list(d["times"]).index(f"{year}-12")
    print(year, " ".join(f"{tag}/{region}: <-2 {100 * d[f'{tag}_{region}_below2'][j]:.0f}% limit {100 * d[f'{tag}_{region}_limit'][j]:.0f}%" for tag in ("v1", "v2") for region in ("congo", "africa")))
print("Congo annual", [(int(y), int(a), int(b), int(c)) for y, a, b, c in zip(years, d["congo_p"], d["congo_pev"], d["congo_et0"]) if y in (1981, 1990, 2000, 2010, 2020, 2025)])
print("Africa land mean annual 1981-2000: P %.0f pev %.0f et0 %.0f" % tuple(float(np.nanmean(d[k])) for k in ("clim_p", "clim_pev", "clim_et0")))
land = np.isfinite(d["clim_p"])
for tag in ("v1", "v2"):
    print(tag, "land cells without a value, Dec 2025: %.0f%%" % (100 * (land & ~np.isfinite(d[f"{tag}_map_2025-12"])).sum() / land.sum()))
for region in ("africa", "congo"):
    for tag in ("v1", "v2"):
        s = 100 * yearly(d[f"{tag}_{region}_limit"]); print(region, tag, "limit share, yearly mean:", {int(y): round(float(v), 1) for y, v in zip(years, s) if y in (1990, 2005, 2018, 2023, 2025)})
