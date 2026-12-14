---
title: "zartigl catalog: layers added 10–14 December 2026, and the SPEI correction"
author: "UNEP/GRID-Geneva"
date: "14 December 2026"
geometry: "a4paper, margin=1.9cm"
fontsize: 10pt
colorlinks: true
---

# Summary

- **22 layers were added** to the zartigl catalog (83 to 105), from four products: CHIRPS precipitation, ERA5-Land, a drought index (SPEI) derived from both, and NASA CMIP6 projections. Two forest layers were extended from the Congo Basin to Africa.
- Every added layer has a Zarr source (map and time series at a point), a video archive for MapX, a methodology page, and a pipeline that runs each night.
- **SPEI-3 and SPEI-12 were first published with a wrong evaporation term**, withdrawn three hours later, and republished the next day with a corrected method (v2). Section 2 explains the fault with figures. One limit remains over Central Africa after 2020.

# 1. Layers added

| Product (provider) | Layers | Grid and extent | Period |
|:---------------------|:------------------------------------------|:---------------------|:------------------|
| **CHIRPS v3.0** (Climate Hazards Center) | Monthly precipitation; anomaly | 0.05°, land 60° S–60° N | Jan 1981 – Oct 2026 |
| **ERA5-Land** monthly (Copernicus Climate Change Service) | Air temperature, reference evapotranspiration (FAO-56 ET0), topsoil moisture, solar radiation, potential evaporation; an anomaly for each (10 layers) | 0.1°, global land | Jan 1980 – Nov 2026 |
| **SPEI** (UNEP/GRID-Geneva, from CHIRPS and ERA5-Land) | Drought index over 3 and 12 months | 0.05°, land 60° S–60° N, hyper-arid areas masked | Mar 1981 (SPEI-3), Dec 1981 (SPEI-12) – Oct 2026 |
| **NEX-GDDP-CMIP6** (NASA) | Projected change of temperature and of precipitation, for SSP2-4.5 and SSP5-8.5: median of 33 models and spread between models (8 layers) | 0.25°, land 60° S–90° N | 2031–2060 and 2071–2100 |
| *Extended:* **Tropical Moist Forest** (EC JRC) | Deforested and degraded forest share, from the Congo Basin to Africa | 0.005°, 27° S–18° N | 1990–2025, yearly |

Anomalies and SPEI are relative to 1981–2000; CMIP6 changes are relative to each model's 1985–2014. ET0 is computed in the ERA5-Land pipeline (Allen et al. 1998) and published as a layer because SPEI depends on it.

# 2. What went wrong with the first SPEI

SPEI standardises the monthly water balance, precipitation minus evaporative demand, against its own 1981–2000 distribution: 0 is normal, −2 very dry, and the index is bounded at ±4.75. The first version (v1, 11 December) took the demand from the ERA5-Land variable `pev`.

**Cause 1: `pev` is not a reference evapotranspiration.** In ERA5-Land it is the evaporation of an open water surface, computed as if that water did not moisten the air above it (ECMWF documentation). Over the Congo rainforest it was 4,250 mm in 1981 and 6,900 mm in 2025, a rise of 62 %: about twice the rainfall at the start and four times at the end (Figure 1a). The water balance was therefore strongly negative over almost all of Africa, rainforest included (Figure 1b), and its changes followed the drift of `pev` more than the rain. A negative balance is not a fault in itself, since the index is standardised; its size, its drift and the fit below are.

![**The cause.** (a) Annual totals over the Congo Basin (box, 5° S–5° N, 15–28° E). (b) Mean annual water balance with each evaporation term. Box 35° S–37.5° N, 18° W–52° E (Africa, with Arabia and the south of Europe), one cell in five of the 0.05° grid each way.](fig1_cause.pdf){width=100%}

**Cause 2: the fit was sensitive to that offset.** v1 estimated the distribution with plotting-position moments. This estimator is not independent of the mean: its measure of spread is shifted by 0.3 × mean / n (n = 20 years). For a Saharan cell with a balance near −2,600 mm, the shift is −39 mm for a spread of about 30 mm: the spread comes out negative and the cell gets no value. With a smaller offset the spread is merely too narrow, which inflates the index.

**Effect.** Reconstructed with the withdrawn code, v1 puts 30 % of the cells of the Africa box at or near the lower limit (−4.7 or less) in 2025 and 62 % of the Congo Basin box; it has no value for 25 % of the land (Figure 2). At its limit the index no longer separates degrees of dryness, and in v1 the rise of `pev` hid the contribution of rainfall.

![**The effect.** (a) SPEI-12 in December 2025. (b, c) Yearly mean of the monthly share of cells at −4.7 or less, among the cells that have a value in each version (cell counts, not areas). v1 is an approximate reconstruction: the withdrawn fitting code (commit c76870d) on today's corrected ERA5-Land inputs, sampled at the nearest cell; its store was deleted, so it is not exactly what was online. v2 is the published store. Grey: no value (failed fit in v1, mostly the hyper-arid mask in v2).](fig2_effect.pdf){width=100%}

**What v2 changes.**

1. Demand is the FAO-56 Penman-Monteith reference evapotranspiration (Allen et al. 1998), computed from monthly ERA5-Land temperature, humidity and radiation and ERA5 wind: 1,310 mm in 1981 and 1,550 mm in 2025 over the Congo Basin box, below the rainfall in every year but 2024.
2. The fit uses unbiased probability-weighted moments (Beguería et al. 2014), which do not depend on the mean.
3. Hyper-arid cells (mean 1981–2000 precipitation below 5 % of ET0, UNEP 1992) are masked: with so little rain, the index would only describe ET0.
4. A known ERA5-Land fault is corrected at the source: monthly radiation and evaporation from September 2022 to February 2024 are about 0.56 of their value; our pipeline now reads them from the alternative fields that ECMWF advises.

**Checks on v2.** Over all land, 1985–1995, the index has a mean of 0.01 and a standard deviation of 0.94, with 16.1 % of values below −1 (15.9 % expected). In the Africa box, the yearly share of cells at the lower limit stays below 1.6 % through 2023, then reaches 3.0 % in 2024 and 3.3 % in 2025 (Figure 2b).

# 3. Open points

- **Central Africa after 2020.** v2 still puts 29 % of the Congo Basin box at the lower limit in 2025 (1 % in 2018). Both inputs move there: CHIRPS rainfall falls by 12 % between 2000 and 2025, and ET0 rises by 12 %. Neither trend has been checked against an independent source, and few rain gauges report from the region. The methodology page states this limit; masking the area or testing another evaporation product (hPET, GLEAM) is undecided. More generally, a 20-year reference makes the extreme values of the index uncertain.
- **Colours.** Until 14 December the red–blue ramp of four layers (SPEI-3, SPEI-12, precipitation anomaly, soil-moisture anomaly) was inverted, dry in blue. The data were unaffected.
- **Forest videos.** The Africa grid of the forest layers (9,000 × 14,400 cells) is reduced in the video archive; the Zarr source keeps full resolution. A tiled archive is planned.

**References.** Allen et al. 1998, FAO Irrigation and Drainage Paper 56. Beguería et al. 2014, *Int. J. Climatol.* 34. Hosking 1990, *J. R. Stat. Soc. B* 52. UNEP 1992, *World Atlas of Desertification*. Vicente-Serrano et al. 2010, *J. Climate* 23. Methodology pages are linked from each catalog entry. Figures: `data.py` and `figures.py` next to this report.
