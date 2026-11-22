import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { CatalogRenderLayer } from "./CatalogRenderLayer";
import { Zartigl, splitLegacySettings } from "./Zartigl";
import type { ZartiglOptions } from "./Zartigl";
import { ZarrSource } from "./ZarrSource";
import type { Catalog, CatalogEntry } from "../catalog/types";

const GEO_ENTRY_ID = "5e94f1b2-1342-4a1f-936e-09170d7d4db8";
const GEO_ZARR_ID = "9be43e20-eb9e-44e3-bc8b-a733f7a7eda0";
const GEO_VIDEO_ID = "e260c26f-8374-4c65-a076-5cd181ed5091";

class FakeMap {
  ready = true;
  layers = new Map<string, unknown>();
  sources = new Map<string, unknown>();
  listeners = new Map<string, Set<() => void>>();
  addLayerCalls: Array<{ id: string; before?: string }> = [];
  order: string[] = [];

  on(event: string, handler: () => void): void {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, new Set());
    }
    this.listeners.get(event)!.add(handler);
  }

  off(event: string, handler: () => void): void {
    this.listeners.get(event)?.delete(handler);
  }

  emit(event: string): void {
    this.listeners.get(event)?.forEach((handler) => handler());
  }

  isStyleLoaded(): boolean {
    return this.ready;
  }

  addLayer(layer: { id: string }, before?: string): void {
    this.addLayerCalls.push({ id: layer.id, before });
    this.layers.set(layer.id, layer);
    const index = before ? this.order.indexOf(before) : -1;
    this.order.splice(index < 0 ? this.order.length : index, 0, layer.id);
  }

  removeLayer(id: string): void {
    this.layers.delete(id);
    this.order = this.order.filter((other) => other !== id);
  }

  getLayersOrder(): string[] {
    return [...this.order];
  }

  /** Return layers wrapped, as MapLibre does for custom layers. */
  wrap = false;

  getLayer(id: string): unknown {
    const layer = this.layers.get(id);
    return this.wrap && layer ? { id, implementation: layer } : layer;
  }

  addSource(id: string, source: unknown): void {
    this.sources.set(id, source);
  }

  removeSource(id: string): void {
    this.sources.delete(id);
  }

  getSource(id: string): unknown {
    return this.sources.get(id);
  }
}

function vectorManifest(id: string, values: string[]) {
  return {
    schemaVersion: 3,
    id,
    type: "geovideo",
    projection: "equirectangular",
    bounds: [-180, -80, 180, 90],
    media: {
      url: "video.mp4",
      mimeType: "video/mp4",
      width: 16,
      height: 16,
      fps: 4,
      durationSeconds: 0.5,
      codec: "h264",
    },
    encoding: {
      kind: "vector-luma",
      bits: 8,
      codeMin: 16,
      codeMax: 235,
      valueDomain: 2,
      transfer: "sqrt",
      layout: "stacked-uv",
      colorSpace: "bt709",
      colorRange: "limited",
    },
    mask: {
      kind: "static-validity",
      url: "mask.png",
      mimeType: "image/png",
      width: 16,
      height: 8,
      threshold: 0.5,
    },
    timeline: { kind: "sample-sequence", values },
    provenance: {
      catalogEntryId: GEO_ENTRY_ID,
      inputSourceId: GEO_ZARR_ID,
      variables: ["u", "v"],
      generatedAt: "2026-10-07T00:00:00Z",
    },
    style: { palette: "viridis", colorDomain: [0, 2.83], unit: "m s-1" },
  };
}

function scalarLayer(extra: Record<string, any> = {}): CatalogEntry {
  const zarr = {
    id: extra.zarrId ?? "zarr",
    type: "zarr" as const,
    title: { en: "Zarr" },
    endpoints: {
      field: extra.stores?.field?.url ?? "https://example.test/field.zarr",
      pointSeries:
        extra.stores?.pointSeries?.url ?? "https://example.test/points.zarr",
    },
    variables: extra.variables ?? {
      kind: "scalar" as const,
      value: "temperature",
    },
    ...(extra.zarrTemporal ? { temporal: extra.zarrTemporal } : {}),
  };
  const wmts = {
    id: "wmts",
    type: "wmts" as const,
    title: { en: "WMTS" },
    capabilitiesUrl:
      "https://example.test/wmts?service=WMTS&request=GetCapabilities",
    baseUrl: "https://example.test/wmts",
    layer: "PRODUCT/DATASET/scalar",
    tileMatrixSet: "EPSG:3857",
    format: "image/png",
  };
  const videos = (extra.derived?.geoVideos ?? []).map(
    (video: { id?: string; manifestUrl: string }, index: number) => ({
      id: video.id ?? `video-${index}`,
      type: "geovideo" as const,
      title: { en: "Video" },
      manifestUrl: video.manifestUrl,
    }),
  );
  const requestedDefault = extra.defaults?.sourceId ?? zarr.id;
  const defaultOverrides = extra.defaults ?? {};
  return {
    id: extra.id ?? "scalar",
    title: { en: extra.label ?? "Scalar" },
    category: "test",
    kind: "scalar",
    sources: [
      zarr,
      ...(extra.stores?.wmts === undefined && extra.stores ? [] : [wmts]),
      ...videos,
    ],
    defaults: {
      sourceId: requestedDefault,
      querySourceId: zarr.id,
      ...defaultOverrides,
    },
  };
}

function vectorLayer(extra: Record<string, any> = {}): CatalogEntry {
  const source = {
    id: "vector-zarr",
    type: "zarr" as const,
    title: { en: "Zarr" },
    endpoints: { field: "https://example.test/vector.zarr" },
    variables: extra.variables ?? { kind: "vector" as const, u: "u", v: "v" },
  };
  return {
    id: extra.id ?? "vector",
    title: { en: "Vector" },
    category: "test",
    kind: "vector",
    sources: [source],
    defaults: { sourceId: source.id, ...(extra.defaults ?? {}) },
  };
}

function catalog(layer: CatalogEntry = scalarLayer()): Catalog {
  return {
    schemaVersion: 2,
    defaultLocale: "en",
    layers: [layer],
  };
}

async function createZartigl(
  options: Omit<ZartiglOptions, "layer">,
  layer: string,
): Promise<Zartigl> {
  const zartigl = new Zartigl({ ...options, layer });
  await zartigl.init();
  return zartigl;
}

beforeEach(() => {
  vi.spyOn(ZarrSource.prototype, "init").mockResolvedValue();
  vi.spyOn(ZarrSource.prototype, "hasVariable").mockReturnValue(true);
  vi.spyOn(ZarrSource.prototype, "getVariableAttrs").mockReturnValue({
    units: "degC",
    standard_name: "sea_water_temperature",
  });
  vi.spyOn(ZarrSource.prototype, "getTimeDimension").mockReturnValue({
    min: 0,
    max: 9_000,
    step: 1_000,
    size: 10,
    units: "milliseconds since 1970-01-01T00:00:00Z",
    values: Array.from({ length: 10 }, (_, index) => index * 1_000),
  });
  vi.spyOn(ZarrSource.prototype, "getVerticalDimension").mockReturnValue({
    name: "depth",
    label: "depth",
    units: "m",
    values: [0, 10, 20, 30],
  });
});

describe("Zartigl facade", () => {
  it("requires one explicit initialization before accepting updates", async () => {
    const z = new Zartigl({
      map: new FakeMap() as never,
      catalog: catalog(),
      layer: "scalar",
      source: "zarr",
    });

    await expect(z.update({ time: 1_000 })).rejects.toThrow(
      "Call init() before update()",
    );
    await z.init();
    await expect(z.init()).rejects.toThrow("already been initialized");
  });

  it("applies declarative time, depth, settings, and visibility during init", async () => {
    const map = new FakeMap();
    const z = new Zartigl({
      map: map as never,
      catalog: catalog(),
      layer: "scalar",
      source: "zarr",
      time: 4_400,
      depth: 18,
      settings: { opacity: 0.4, colorDomain: [-2, 2] },
      visible: false,
    });

    await z.init();

    expect(z.getTimeMeta().current).toBe(4_000);
    expect(z.getDepthMeta().current).toBe(20);
    expect(z.getDebugInfo()).toMatchObject({
      visible: false,
      settings: { opacity: 0.4, colorDomain: [-2, 2] },
    });
    expect(map.getLayer("zartigl")).toBeUndefined();
  });

  it("loads an explicit GeoVideo backend without initializing the field Zarr store", async () => {
    const layer = scalarLayer({
      id: GEO_ENTRY_ID,
      zarrId: GEO_ZARR_ID,
      derived: {
        geoVideos: [
          {
            id: GEO_VIDEO_ID,
            manifestUrl: "https://example.test/manifest.json",
          },
        ],
      },
    });
    const manifest = {
      schemaVersion: 3,
      id: GEO_VIDEO_ID,
      type: "geovideo",
      projection: "equirectangular",
      bounds: [-180, -90, 180, 90],
      media: {
        url: "video.mp4",
        mimeType: "video/mp4",
        width: 16,
        height: 8,
        fps: 2,
        durationSeconds: 2,
        codec: "h264",
      },
      encoding: {
        kind: "scalar-luma",
        bits: 8,
        codeMin: 8,
        codeMax: 247,
        valueMin: -3,
        valueMax: 3,
        transfer: "linear",
        colorSpace: "bt709",
        colorRange: "limited",
      },
      mask: {
        kind: "static-validity",
        url: "mask.png",
        mimeType: "image/png",
        width: 16,
        height: 8,
        threshold: 0.5,
      },
      timeline: {
        kind: "range",
        dateStart: "2026-01-01T00:00:00Z",
        dateEnd: "2026-01-02T00:00:00Z",
        interpolation: "linear",
      },
      provenance: {
        catalogEntryId: GEO_ENTRY_ID,
        inputSourceId: GEO_ZARR_ID,
        identifiers: { dataset: "dataset" },
        variables: ["temperature"],
        generatedAt: "2026-01-03T00:00:00Z",
      },
      style: { palette: "balance", colorDomain: [-3, 3], unit: "degC" },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: true, json: async () => manifest }),
    );
    vi.mocked(ZarrSource.prototype.init).mockClear();
    const map = new FakeMap();
    const z = await createZartigl(
      { map: map as never, catalog: catalog(layer), source: "geovideo" },
      GEO_ENTRY_ID,
    );

    expect(ZarrSource.prototype.init).not.toHaveBeenCalled();
    expect(z.getSource()?.type).toBe("geovideo");
    expect(z.supportsDynamicStyle()).toBe(true);
    expect(z.getLegend()).toMatchObject({ min: -3, max: 3, unit: "°C" });
    await z.update({ settings: { palette: "ice", colorDomain: [0, 5] } });
    expect(z.getLegend()).toMatchObject({ palette: "ice", min: 0, max: 5 });
    expect(z.getTimeMeta()).toMatchObject({ size: 4 });
    const querySpy = vi
      .spyOn(ZarrSource.prototype, "sampleTimeSeries")
      .mockResolvedValue({ longitude: 0, latitude: 0, points: [] });
    await z.queryTimeSeries({ longitude: 1, latitude: 2 });
    expect(ZarrSource.prototype.init).toHaveBeenCalledOnce();
    expect(querySpy).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });

  it("defaults a vector entry to its vector-luma GeoVideo and keeps Zarr for queries", async () => {
    const base = vectorLayer({ id: GEO_ENTRY_ID });
    const zarr = { ...base.sources[0], id: GEO_ZARR_ID };
    const layer: CatalogEntry = {
      ...base,
      sources: [
        zarr,
        {
          id: GEO_VIDEO_ID,
          type: "geovideo",
          title: { en: "Video" },
          manifestUrl: "https://example.test/vector/manifest.json",
        },
      ],
      defaults: { sourceId: GEO_ZARR_ID },
    };
    const manifest = {
      schemaVersion: 3,
      id: GEO_VIDEO_ID,
      type: "geovideo",
      projection: "equirectangular",
      bounds: [-180, -80, 180, 90],
      media: {
        url: "video.mp4",
        mimeType: "video/mp4",
        width: 16,
        height: 16,
        fps: 4,
        durationSeconds: 0.75,
        codec: "h264",
      },
      encoding: {
        kind: "vector-luma",
        bits: 8,
        codeMin: 16,
        codeMax: 235,
        valueDomain: 2,
        transfer: "sqrt",
        layout: "stacked-uv",
        colorSpace: "bt709",
        colorRange: "limited",
      },
      mask: {
        kind: "static-validity",
        url: "mask.png",
        mimeType: "image/png",
        width: 16,
        height: 8,
        threshold: 0.5,
      },
      timeline: {
        kind: "sample-sequence",
        values: [
          "2026-08-01T00:00:00Z",
          "2026-08-01T03:00:00Z",
          "2026-08-01T06:00:00Z",
        ],
      },
      provenance: {
        catalogEntryId: GEO_ENTRY_ID,
        inputSourceId: GEO_ZARR_ID,
        variables: ["u", "v"],
        generatedAt: "2026-10-07T00:00:00Z",
      },
      style: { palette: "viridis", colorDomain: [0, 2.83], unit: "m s-1" },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: true, json: async () => manifest }),
    );
    vi.mocked(ZarrSource.prototype.init).mockClear();
    const map = new FakeMap();
    const z = await createZartigl(
      { map: map as never, catalog: catalog(layer) },
      GEO_ENTRY_ID,
    );

    expect(z.getSource()).toEqual({ id: GEO_VIDEO_ID, type: "geovideo" });
    // GeoVideo reads no Zarr: its time control is the artifact's own timeline.
    expect(ZarrSource.prototype.init).not.toHaveBeenCalled();
    const timeMeta = z.getTimeMeta();
    expect(timeMeta.timelineKind).toBe("sample-sequence");
    expect(timeMeta.values).toEqual(manifest.timeline.values.map(Date.parse));
    expect(timeMeta.current).toBe(Date.parse("2026-08-01T00:00:00Z"));
    expect(z.getDepthMeta().values).toEqual([]);
    expect(z.getLegend()).toMatchObject({ min: 0, max: 2.83, unit: "m/s" });
    const rendered = map.layers.get(z.getDebugInfo().id) as CatalogRenderLayer;
    expect(rendered.getBackend()).toBe("vector-geovideo");
    vi.unstubAllGlobals();
  });

  it("keeps Zarr for auto when the requested window is outside the GeoVideo period", async () => {
    // The mocked Zarr axis spans 0–9 s since epoch, far before the GeoVideo period.
    const base = vectorLayer({ id: GEO_ENTRY_ID });
    const layer: CatalogEntry = {
      ...base,
      sources: [
        base.sources[0],
        {
          id: GEO_VIDEO_ID,
          type: "geovideo",
          title: { en: "Video" },
          manifestUrl: "https://example.test/vector/manifest.json",
          temporal: {
            mode: "fixed",
            start: "2026-08-01T00:00:00Z",
            end: "2026-09-30T21:00:00Z",
          },
        },
      ],
    };
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const map = new FakeMap();
    const chido = await createZartigl(
      {
        map: map as never,
        catalog: catalog(layer),
        timeRange: { start: 1_000, end: 5_000 },
      },
      GEO_ENTRY_ID,
    );
    expect(chido.getSource()?.type).toBe("zarr");
    const pinned = await createZartigl(
      {
        map: map as never,
        catalog: catalog(layer),
        time: 3_000,
      },
      GEO_ENTRY_ID,
    );
    expect(pinned.getSource()?.type).toBe("zarr");
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  describe("GeoVideo source fallback", () => {
    const OLD_VIDEO_ID = "0c6f4a2e-5d0b-4a43-9a0c-2b1f7c4e9d11";
    const period = {
      [GEO_VIDEO_ID]: ["2026-08-01T00:00:00Z", "2026-08-01T03:00:00Z"],
      [OLD_VIDEO_ID]: ["2024-12-14T00:00:00Z", "2024-12-14T03:00:00Z"],
    };
    const inPeriod = Date.parse("2026-08-01T03:00:00Z");

    function videoSource(id: keyof typeof period) {
      return {
        id,
        type: "geovideo" as const,
        title: { en: "Video" },
        manifestUrl: `https://example.test/${id}.json`,
        temporal: {
          mode: "fixed" as const,
          start: period[id][0],
          end: period[id][1],
        },
      };
    }

    function manifest(id: keyof typeof period) {
      return vectorManifest(id, period[id]);
    }

    function geoCatalog(): Catalog {
      const base = vectorLayer({ id: GEO_ENTRY_ID });
      return {
        schemaVersion: 2,
        defaultLocale: "en",
        layers: [
          scalarLayer(),
          {
            ...base,
            sources: [
              { ...base.sources[0], id: GEO_ZARR_ID },
              videoSource(GEO_VIDEO_ID),
              videoSource(OLD_VIDEO_ID),
            ],
            defaults: { sourceId: GEO_ZARR_ID },
          },
        ],
      };
    }

    beforeEach(() => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => ({
          ok: true,
          json: async () =>
            manifest(url.includes(OLD_VIDEO_ID) ? OLD_VIDEO_ID : GEO_VIDEO_ID),
        })),
      );
      return () => vi.unstubAllGlobals();
    });

    it("keeps GeoVideo for a time outside its period, on its nearest sample", async () => {
      const z = await createZartigl(
        { map: new FakeMap() as never, catalog: geoCatalog() },
        GEO_ENTRY_ID,
      );
      expect(z.getSource()?.id).toBe(GEO_VIDEO_ID);

      // No time switches sources: Zarr is an explicit choice.
      await z.update({ time: 3_000 });
      expect(z.getSource()?.id).toBe(GEO_VIDEO_ID);
      expect(z.getTimeMeta().current).toBe(z.getTimeMeta().values[0]);
    });

    it("honors the time of a layer switch when selecting its source", async () => {
      const z = await createZartigl(
        {
          map: new FakeMap() as never,
          catalog: geoCatalog(),
          source: "zarr",
        },
        "scalar",
      );
      await z.update({ layer: GEO_ENTRY_ID, time: 3_000 });
      expect(z.getSource()?.type).toBe("zarr");
      expect(z.getTimeMeta().current).toBe(3_000);
    });

    it("keeps GeoVideo for any depth", async () => {
      const z = await createZartigl(
        { map: new FakeMap() as never, catalog: geoCatalog(), time: inPeriod },
        GEO_ENTRY_ID,
      );
      await z.update({ depth: 18 });
      expect(z.getSource()?.id).toBe(GEO_VIDEO_ID);
      // An artifact without depths offers no depth control.
      expect(z.getDepthMeta().values).toEqual([]);
    });

    it("keeps GeoVideo at init for a non-surface depth", async () => {
      const z = await createZartigl(
        { map: new FakeMap() as never, catalog: geoCatalog(), depth: 30 },
        GEO_ENTRY_ID,
      );
      expect(z.getSource()?.id).toBe(GEO_VIDEO_ID);
    });

    it("picks the covering artifact for a type-level GeoVideo request", async () => {
      const z = await createZartigl(
        {
          map: new FakeMap() as never,
          catalog: geoCatalog(),
          source: "geovideo",
          time: "2024-12-14T03:00:00Z",
        },
        GEO_ENTRY_ID,
      );
      expect(z.getSource()?.id).toBe(OLD_VIDEO_ID);

      // Once shown, an artifact keeps its own timeline.
      await z.update({ time: inPeriod });
      expect(z.getSource()?.id).toBe(OLD_VIDEO_ID);
    });

    it("keeps a pinned GeoVideo source for any time or depth", async () => {
      const z = await createZartigl(
        {
          map: new FakeMap() as never,
          catalog: geoCatalog(),
          source: GEO_VIDEO_ID,
        },
        GEO_ENTRY_ID,
      );
      await z.update({ time: 3_000, depth: 20 });
      expect(z.getSource()?.id).toBe(GEO_VIDEO_ID);
      expect(z.getTimeMeta().current).toBe(Date.parse("2026-08-01T00:00:00Z"));
    });

    /** Zarr time axis that also spans the current artifact, hourly. */
    function zarrCoversPeriod() {
      const values = [0, 1, 2, 3].map(
        (hour) => Date.parse(period[GEO_VIDEO_ID][0]) + hour * 3_600_000,
      );
      vi.mocked(ZarrSource.prototype.getTimeDimension).mockReturnValue({
        min: values[0],
        max: values[3],
        step: 3_600_000,
        size: values.length,
        units: "milliseconds since 1970-01-01T00:00:00Z",
        values,
      });
    }

    function watch(z: Zartigl) {
      const playback: boolean[] = [];
      const sources: string[] = [];
      z.on("playbackChange", (playing) => playback.push(playing));
      z.on("sourceChange", (source) => sources.push(source.type));
      return { playback, sources };
    }

    it("plays on through a depth request, and only on GeoVideo", async () => {
      const z = await createZartigl(
        { map: new FakeMap() as never, catalog: geoCatalog(), time: inPeriod },
        GEO_ENTRY_ID,
      );
      const events = watch(z);
      expect(z.getCapabilities().playback).toBe(true);

      await z.play();
      await z.update({ depth: 18 });
      expect(z.getSource()?.id).toBe(GEO_VIDEO_ID);
      expect(z.getPlaybackState().playing).toBe(true);
      expect(events.playback).toEqual([true]);

      // Zarr is an explicit choice, without playback.
      await z.update({ source: "zarr" });
      expect(z.getCapabilities()).toMatchObject({
        playback: false,
        depth: true,
      });
      await z.play();
      expect(z.getPlaybackState()).toMatchObject({
        available: false,
        playing: false,
      });
    });

    it("keeps an explicit Zarr choice and its depth for any date", async () => {
      const z = await createZartigl(
        {
          map: new FakeMap() as never,
          catalog: geoCatalog(),
          source: "zarr",
          depth: 20,
        },
        GEO_ENTRY_ID,
      );
      await z.update({ time: inPeriod });
      await z.update({ depth: 0 });
      expect(z.getSource()?.type).toBe("zarr");
      expect(z.getDepthMeta().current).toBe(0);
    });

    it("stops playback on a date change or a step", async () => {
      zarrCoversPeriod();
      const z = await createZartigl(
        { map: new FakeMap() as never, catalog: geoCatalog(), time: inPeriod },
        GEO_ENTRY_ID,
      );
      const events = watch(z);

      await z.play();
      await z.update({ time: Date.parse("2026-08-01T01:00:00Z") });
      expect(z.getSource()?.id).toBe(GEO_VIDEO_ID);
      expect(events.playback).toEqual([true, false]);

      await z.play();
      await z.stepTime(1);
      expect(events.playback).toEqual([true, false, true, false]);
      // Steps follow the artifact's samples, not the hourly Zarr axis.
      expect(z.getTimeMeta().current).toBe(Date.parse("2026-08-01T03:00:00Z"));
    });

    it("stops playback started by an earlier queued request once navigation applies", async () => {
      zarrCoversPeriod();
      const z = await createZartigl(
        { map: new FakeMap() as never, catalog: geoCatalog(), time: inPeriod },
        GEO_ENTRY_ID,
      );
      const start = Date.parse(period[GEO_VIDEO_ID][0]);

      await Promise.all([
        z.update({ geoVideo: { autoplay: true } }),
        z.update({ time: start }),
      ]);
      expect(z.getPlaybackState().playing).toBe(false);

      // A play() made after a queued step keeps playing.
      const step = z.update({ time: inPeriod });
      await z.play();
      await step;
      expect(z.getPlaybackState().playing).toBe(true);
    });

    it("offers no playback for a time range holding one artifact step", async () => {
      zarrCoversPeriod();
      const z = await createZartigl(
        {
          map: new FakeMap() as never,
          catalog: geoCatalog(),
          timeRange: { start: inPeriod, end: inPeriod },
        },
        GEO_ENTRY_ID,
      );
      expect(z.getSource()?.id).toBe(GEO_VIDEO_ID);
      expect(z.getCapabilities().playback).toBe(false);

      await z.play();
      expect(z.getPlaybackState().playing).toBe(false);

      await z.update({ timeRange: null });
      expect(z.getCapabilities().playback).toBe(true);
    });

    it("keeps the selected depth across a source change", async () => {
      const z = await createZartigl(
        { map: new FakeMap() as never, catalog: geoCatalog(), depth: 20 },
        GEO_ENTRY_ID,
      );
      expect(z.getSource()?.type).toBe("geovideo");

      await z.update({ source: GEO_ZARR_ID });
      expect(z.getDepthMeta().current).toBe(20);
      await z.update({ time: 2_000 });
      expect(z.getDepthMeta().current).toBe(20);
    });

    it("starts another layer at its surface instead of the previous depth", async () => {
      const z = await createZartigl(
        {
          map: new FakeMap() as never,
          catalog: geoCatalog(),
          source: "zarr",
          depth: 20,
        },
        "scalar",
      );
      expect(z.getDepthMeta().current).toBe(20);

      await z.update({ layer: GEO_ENTRY_ID, source: "auto", time: inPeriod });
      expect(z.getSource()?.id).toBe(GEO_VIDEO_ID);
      await z.update({ source: "zarr" });
      expect(z.getDepthMeta().current).toBe(0);
    });

    it("keeps vector GeoVideo speeds within the stepped range", async () => {
      const z = await createZartigl(
        {
          map: new FakeMap() as never,
          catalog: geoCatalog(),
          time: inPeriod,
          geoVideo: { stepsPerSecond: 16 },
        },
        GEO_ENTRY_ID,
      );
      expect(z.getPlaybackState()).toMatchObject({
        speeds: [0.25, 0.5, 1, 2],
        stepsPerSecond: 2,
      });
      const steps = vi.spyOn(CatalogRenderLayer.prototype, "setStepsPerSecond");
      await z.update({ geoVideo: { stepsPerSecond: 0.5 } });
      expect(steps).toHaveBeenLastCalledWith(0.5);
      steps.mockRestore();
    });

    it("falls back to Zarr, paused, when an auto GeoVideo cannot load", async () => {
      zarrCoversPeriod();
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) })),
      );
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const z = await createZartigl(
        {
          map: new FakeMap() as never,
          catalog: geoCatalog(),
          time: inPeriod,
          geoVideo: { autoplay: true },
        },
        GEO_ENTRY_ID,
      );
      expect(z.getSource()?.type).toBe("zarr");
      expect(z.getTimeMeta().current).toBe(inPeriod);
      expect(z.getPlaybackState()).toMatchObject({
        available: false,
        playing: false,
      });

      // A pinned GeoVideo reports the failure instead.
      await expect(
        createZartigl(
          {
            map: new FakeMap() as never,
            catalog: geoCatalog(),
            source: GEO_VIDEO_ID,
          },
          GEO_ENTRY_ID,
        ),
      ).rejects.toThrow();
      warn.mockRestore();
    });

    it("reports a GeoVideo that fails while rendering, without switching", async () => {
      const map = new FakeMap();
      const z = await createZartigl(
        { map: map as never, catalog: geoCatalog(), time: inPeriod },
        GEO_ENTRY_ID,
      );
      const errors: Error[] = [];
      z.on("error", (error) => errors.push(error));
      const layer = map.getLayer(z.getDebugInfo().id) as unknown as {
        emit: (event: "error", error: Error) => void;
      };
      layer.emit("error", new Error("media decode"));
      expect(errors.map((error) => error.message)).toEqual(["media decode"]);
      expect(z.getSource()?.id).toBe(GEO_VIDEO_ID);
    });
  });

  it("falls back to Zarr rather than WMTS when a scalar GeoVideo fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) })),
    );
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const layer = scalarLayer({
      derived: {
        geoVideos: [{ manifestUrl: "https://example.test/video.json" }],
      },
    });

    const z = await createZartigl(
      { map: new FakeMap() as never, catalog: catalog(layer) },
      "scalar",
    );

    expect(z.getSource()?.type).toBe("zarr");
  });

  it("steps through Zarr time steps and stops at the bounds", async () => {
    const z = await createZartigl(
      { map: new FakeMap() as never, catalog: catalog(), source: "zarr" },
      "scalar",
    );
    expect(z.getTimeMeta().current).toBe(9_000);
    expect(z.getCapabilities().playback).toBe(false);

    expect(await z.stepTime(1)).toBe(false);
    expect(z.getTimeMeta().current).toBe(9_000);
    expect(await z.stepTime(-1)).toBe(true);
    expect(z.getTimeMeta().current).toBe(8_000);

    await z.update({ time: 0 });
    expect(await z.stepTime(-1)).toBe(false);
    expect(z.getTimeMeta().current).toBe(0);

    // Quick successive steps add up before their updates apply.
    const first = z.stepTime(1);
    const second = z.stepTime(1);
    expect(z.getSteppedTime(1)).toBe(3_000);
    await Promise.all([first, second]);
    expect(z.getTimeMeta().current).toBe(2_000);
    expect(z.getSteppedTime(-1)).toBe(1_000);
  });

  it("steps from the time of another layer after a layer change", async () => {
    const layers = catalog();
    layers.layers.push(scalarLayer({ id: "other" }));
    const z = await createZartigl(
      { map: new FakeMap() as never, catalog: layers, source: "zarr" },
      "scalar",
    );
    await z.update({ time: 2_000 });

    await z.update({ layer: "other", source: "zarr" });
    expect(z.getTimeMeta().current).toBe(9_000);
    expect(z.getSteppedTime(-1)).toBe(8_000);
    expect(z.getSteppedTime(1)).toBeUndefined();
  });

  describe("GeoVideo archive", () => {
    const ARCHIVE_ID = "3f0e9a52-8c1d-4b7e-9f6a-2d4c8b1e7a90";
    const INDEX_URL = "https://example.test/archive/index.json";
    const chunks = {
      august: ["2026-08-01T00:00:00Z", "2026-08-31T21:00:00Z"],
      september: ["2026-09-01T00:00:00Z", "2026-09-30T21:00:00Z"],
    };
    const index = {
      schemaVersion: 1,
      type: "geovideo-index",
      catalogEntryId: GEO_ENTRY_ID,
      sourceId: ARCHIVE_ID,
      updatedAt: "2026-10-08T00:00:00Z",
      chunks: Object.entries(chunks).map(([key, [start, end]]) => ({
        period: { start, end },
        start,
        end,
        samples: 2,
        times: [start, end],
        key,
        manifestUrl: `${key}/manifest.json`,
      })),
    };
    let fetchSpy: ReturnType<typeof vi.fn>;

    function archiveCatalog(kind: CatalogEntry["kind"] = "vector"): Catalog {
      const base = vectorLayer({ id: GEO_ENTRY_ID });
      return {
        schemaVersion: 2,
        defaultLocale: "en",
        layers: [
          {
            ...base,
            kind,
            sources: [
              { ...base.sources[0], id: GEO_ZARR_ID },
              {
                id: ARCHIVE_ID,
                type: "geovideo",
                title: { en: "Archive" },
                temporal: { mode: "analysis-forecast", cadence: "PT3H" },
                indexUrl: INDEX_URL,
              },
            ],
            defaults: { sourceId: GEO_ZARR_ID, palette: "rdylbu" },
          },
        ],
      };
    }

    function stubFetch(indexResponse: { ok: boolean; body?: unknown }) {
      fetchSpy = vi.fn(async (url: string) => {
        if (url === INDEX_URL) {
          return {
            ok: indexResponse.ok,
            status: indexResponse.ok ? 200 : 404,
            json: async () => indexResponse.body,
          };
        }
        const key = url.includes("august") ? "august" : "september";
        return {
          ok: true,
          json: async () => vectorManifest(ARCHIVE_ID, chunks[key]),
        };
      });
      vi.stubGlobal("fetch", fetchSpy);
    }

    function manifestRequests(): string[] {
      return fetchSpy.mock.calls
        .map(([url]) => String(url))
        .filter((url) => url !== INDEX_URL);
    }

    beforeEach(() => {
      stubFetch({ ok: true, body: index });
      return () => vi.unstubAllGlobals();
    });

    it("loads the chunk covering the requested time and the catalog palette", async () => {
      const z = await createZartigl(
        {
          map: new FakeMap() as never,
          catalog: archiveCatalog(),
          time: "2026-08-10T00:00:00Z",
        },
        GEO_ENTRY_ID,
      );
      expect(z.getSource()).toEqual({ id: ARCHIVE_ID, type: "geovideo" });
      expect(manifestRequests()).toEqual([
        "https://example.test/archive/august/manifest.json",
      ]);
      expect(z.getLegend()).toMatchObject({ palette: "rdylbu" });
    });

    it("moves between chunks and keeps a time outside the archive on it", async () => {
      const z = await createZartigl(
        {
          map: new FakeMap() as never,
          catalog: archiveCatalog(),
          time: "2026-08-10T00:00:00Z",
        },
        GEO_ENTRY_ID,
      );
      await z.update({ time: "2026-09-10T00:00:00Z" });
      expect(z.getSource()).toEqual({ id: ARCHIVE_ID, type: "geovideo" });
      expect(manifestRequests().slice(-1)[0]).toBe(
        "https://example.test/archive/september/manifest.json",
      );
      expect(z.getTimeMeta().current).toBe(Date.parse("2026-09-01T00:00:00Z"));

      // Outside the archive, the time snaps to its nearest sample: no Zarr.
      await z.update({ time: 3_000 });
      expect(z.getSource()).toEqual({ id: ARCHIVE_ID, type: "geovideo" });
      expect(manifestRequests().slice(-1)[0]).toBe(
        "https://example.test/archive/august/manifest.json",
      );
      expect(z.getTimeMeta().current).toBe(Date.parse(chunks.august[0]));
      expect(
        fetchSpy.mock.calls.filter(([url]) => url === INDEX_URL),
      ).toHaveLength(1);
    });

    it("keeps moving between chunks when the archive is pinned", async () => {
      const z = await createZartigl(
        {
          map: new FakeMap() as never,
          catalog: archiveCatalog(),
          source: ARCHIVE_ID,
          time: "2026-08-10T00:00:00Z",
        },
        GEO_ENTRY_ID,
      );
      await z.update({ time: "2026-09-10T00:00:00Z" });
      expect(manifestRequests().slice(-1)[0]).toBe(
        "https://example.test/archive/september/manifest.json",
      );

      // Between two chunks (after August's last sample): the nearest one.
      await z.update({ time: "2026-08-31T22:00:00Z" });
      expect(z.getSource()).toEqual({ id: ARCHIVE_ID, type: "geovideo" });
      expect(manifestRequests().slice(-1)[0]).toBe(
        "https://example.test/archive/august/manifest.json",
      );
      expect(z.getTimeMeta().current).toBe(Date.parse(chunks.august[1]));
    });

    it("rejects a time range outside the archive and keeps its state", async () => {
      const z = await createZartigl(
        {
          map: new FakeMap() as never,
          catalog: archiveCatalog(),
          time: "2026-08-10T00:00:00Z",
        },
        GEO_ENTRY_ID,
      );
      await expect(
        z.update({
          timeRange: {
            start: "2027-01-01T00:00:00Z",
            end: "2027-02-01T00:00:00Z",
          },
        }),
      ).rejects.toThrow("Time range does not contain any available timestamps");
      // A request error, not a broken artifact: no fallback to Zarr.
      expect(z.getSource()).toEqual({ id: ARCHIVE_ID, type: "geovideo" });
      expect(z.getTimeMeta().size).toBe(4);
    });

    it("reads the samples of chunks indexed before the index listed them", async () => {
      stubFetch({
        ok: true,
        body: {
          ...index,
          chunks: index.chunks.map(({ times: _times, ...chunk }) => chunk),
        },
      });
      const z = await createZartigl(
        {
          map: new FakeMap() as never,
          catalog: archiveCatalog(),
          time: "2026-08-10T00:00:00Z",
        },
        GEO_ENTRY_ID,
      );
      expect(z.getTimeMeta().values).toEqual(
        [...chunks.august, ...chunks.september].map(Date.parse),
      );
      expect(manifestRequests()).toEqual(
        expect.arrayContaining([
          "https://example.test/archive/august/manifest.json",
          "https://example.test/archive/september/manifest.json",
        ]),
      );
      // Samples are read once: moving between chunks reads their media only.
      const before = manifestRequests().length;
      await z.update({ time: "2026-09-10T00:00:00Z" });
      await z.update({ time: "2026-08-10T00:00:00Z" });
      expect(manifestRequests().length).toBe(before + 2);
    });

    it("counts a trailing window back from the archive's last sample", async () => {
      const z = await createZartigl(
        {
          map: new FakeMap() as never,
          catalog: archiveCatalog(),
          timeRange: { trailing: "P10D" },
        },
        GEO_ENTRY_ID,
      );
      expect(z.getSource()).toEqual({ id: ARCHIVE_ID, type: "geovideo" });
      expect(manifestRequests().slice(-1)[0]).toBe(
        "https://example.test/archive/september/manifest.json",
      );
      expect(z.getTimeMeta().values).toEqual([Date.parse(chunks.september[1])]);
    });

    it("shows the earlier sample, and its chunk, halfway between two chunks", async () => {
      const z = await createZartigl(
        {
          map: new FakeMap() as never,
          catalog: archiveCatalog(),
          time: "2026-09-10T00:00:00Z",
        },
        GEO_ENTRY_ID,
      );
      await z.update({ time: "2026-08-31T22:30:00Z" });
      expect(manifestRequests().slice(-1)[0]).toBe(
        "https://example.test/archive/august/manifest.json",
      );
      expect(z.getTimeMeta().current).toBe(Date.parse(chunks.august[1]));
    });

    it("never replaces a chunk that failed by another period", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      onTestFinished(() => warn.mockRestore());
      const fetchOk = fetchSpy as unknown as (url: string) => Promise<unknown>;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) =>
          url.includes("september")
            ? { ok: false, status: 500, json: async () => ({}) }
            : fetchOk(url),
        ),
      );
      const options = {
        map: new FakeMap() as never,
        catalog: archiveCatalog(),
        time: "2026-09-10T00:00:00Z",
      };
      // "auto" shows Zarr, not August...
      const z = await createZartigl(options, GEO_ENTRY_ID);
      expect(z.getSource()?.type).toBe("zarr");
      // ...and a pinned archive reports the failure.
      await expect(
        createZartigl({ ...options, source: ARCHIVE_ID }, GEO_ENTRY_ID),
      ).rejects.toThrow();
    });

    describe("at depth", () => {
      const coordinate = { name: "elevation", units: "m", positive: "up" };
      const DEPTH_URL = "https://example.test/archive/depths/d100/index.json";
      const layered = {
        ...index,
        surface: { ...coordinate, value: -0.5 },
        depths: [
          { ...coordinate, value: -100, indexUrl: "depths/d100/index.json" },
        ],
      };
      // Rolling out: the level below holds September only.
      const deep = {
        ...index,
        vertical: { ...coordinate, value: -100 },
        chunks: index.chunks.filter((chunk) => chunk.key === "september"),
      };

      beforeEach(() => {
        fetchSpy = vi.fn(async (url: string) => {
          const body =
            url === INDEX_URL
              ? layered
              : url === DEPTH_URL
                ? deep
                : {
                    ...vectorManifest(
                      ARCHIVE_ID,
                      chunks[url.includes("august") ? "august" : "september"],
                    ),
                    ...(url.includes("/depths/")
                      ? { vertical: { ...coordinate, value: -100 } }
                      : {}),
                  };
          return { ok: true, status: 200, json: async () => body };
        });
        vi.stubGlobal("fetch", fetchSpy);
      });

      it("offers the published levels and moves to one at the nearest sample", async () => {
        const z = await createZartigl(
          {
            map: new FakeMap() as never,
            catalog: archiveCatalog(),
            time: "2026-08-10T00:00:00Z",
          },
          GEO_ENTRY_ID,
        );
        expect(z.getDepthMeta()).toMatchObject({
          values: [-0.5, -100],
          current: -0.5,
          label: "elevation",
        });
        const axes = vi.fn();
        z.on("axesChange", axes);

        // "auto" stays on GeoVideo for a published depth.
        await z.update({ depth: -90 });
        expect(z.getSource()).toEqual({ id: ARCHIVE_ID, type: "geovideo" });
        expect(manifestRequests().slice(-1)[0]).toBe(
          "https://example.test/archive/depths/d100/september/manifest.json",
        );
        expect(z.getDepthMeta().current).toBe(-100);
        // The level's own timeline: August is not published there yet.
        expect(z.getTimeMeta().values).toEqual(
          chunks.september.map(Date.parse),
        );
        expect(z.getTimeMeta().current).toBe(Date.parse(chunks.september[0]));
        expect(axes).toHaveBeenCalled();

        // Time navigation keeps the level; the surface comes back on request.
        await z.update({ time: "2026-09-30T21:00:00Z" });
        expect(z.getDepthMeta().current).toBe(-100);
        await z.update({ depth: 0 });
        expect(z.getDepthMeta().current).toBe(-0.5);
        expect(manifestRequests().slice(-1)[0]).toBe(
          "https://example.test/archive/september/manifest.json",
        );
      });

      it("refuses a depth artifact recording another level, and keeps the one shown", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        onTestFinished(() => warn.mockRestore());
        const respond = fetchSpy;
        vi.stubGlobal(
          "fetch",
          vi.fn(async (url: string) => {
            const response = (await (
              respond as unknown as (url: string) => Promise<{
                json: () => Promise<Record<string, unknown>>;
              }>
            )(url)) as { json: () => Promise<Record<string, unknown>> };
            if (!url.includes("/depths/d100/september")) {
              return response;
            }
            const { vertical: _vertical, ...manifest } = await response.json();
            return { ok: true, status: 200, json: async () => manifest };
          }),
        );
        const z = await createZartigl(
          {
            map: new FakeMap() as never,
            catalog: archiveCatalog(),
            source: "geovideo",
            time: "2026-09-10T00:00:00Z",
          },
          GEO_ENTRY_ID,
        );
        await expect(z.update({ depth: -100 })).rejects.toThrow(
          "GeoVideo manifest level does not match its index",
        );
        expect(z.getDepthMeta().current).toBe(-0.5);
        // The refused depth does not come back with the next navigation.
        await z.update({ time: "2026-08-10T00:00:00Z" });
        expect(z.getDepthMeta().current).toBe(-0.5);
        const calls = vi.mocked(globalThis.fetch).mock.calls;
        expect(String(calls[calls.length - 1][0])).toBe(
          "https://example.test/archive/august/manifest.json",
        );
      });

      it("ignores a depth index that records another level", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        onTestFinished(() => warn.mockRestore());
        deep.vertical = { ...coordinate, value: -50 };
        onTestFinished(() => {
          deep.vertical = { ...coordinate, value: -100 };
        });
        const z = await createZartigl(
          {
            map: new FakeMap() as never,
            catalog: archiveCatalog(),
            time: "2026-09-10T00:00:00Z",
          },
          GEO_ENTRY_ID,
        );
        // The level cannot be shown: refused, the surface stays, on GeoVideo.
        await expect(z.update({ depth: -100 })).rejects.toThrow(
          "GeoVideo archive level unavailable",
        );
        expect(z.getSource()).toEqual({ id: ARCHIVE_ID, type: "geovideo" });
        expect(z.getDepthMeta().current).toBe(-0.5);
      });

      it("keeps the level shown when another level's artifact cannot load in auto", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        onTestFinished(() => warn.mockRestore());
        const respond = fetchSpy as unknown as (
          url: string,
        ) => Promise<unknown>;
        vi.stubGlobal(
          "fetch",
          vi.fn(async (url: string) =>
            url.includes("/depths/d100/september")
              ? { ok: false, status: 500, json: async () => ({}) }
              : respond(url),
          ),
        );
        const z = await createZartigl(
          {
            map: new FakeMap() as never,
            catalog: archiveCatalog(),
            time: "2026-09-10T00:00:00Z",
          },
          GEO_ENTRY_ID,
        );
        await expect(z.update({ depth: -100 })).rejects.toThrow();
        expect(z.getSource()).toEqual({ id: ARCHIVE_ID, type: "geovideo" });
        expect(z.getDepthMeta().current).toBe(-0.5);
      });

      it("plays on at another depth, swapped in like the next chunk", async () => {
        const z = await createZartigl(
          {
            map: new FakeMap() as never,
            catalog: archiveCatalog(),
            time: "2026-09-10T00:00:00Z",
          },
          GEO_ENTRY_ID,
        );
        await z.play();
        await z.update({ depth: -100 });
        expect(z.getDepthMeta().current).toBe(-100);
        expect(z.getPlaybackState().playing).toBe(true);
      });

      it("locks the depth of a field whose depths are not published yet", async () => {
        const { depths: _depths, ...pending } = layered;
        const pendingFetch = fetchSpy;
        vi.stubGlobal(
          "fetch",
          vi.fn(async (url: string) =>
            url === INDEX_URL
              ? { ok: true, status: 200, json: async () => pending }
              : (pendingFetch as unknown as (url: string) => Promise<unknown>)(
                  url,
                ),
          ),
        );
        const z = await createZartigl(
          {
            map: new FakeMap() as never,
            catalog: archiveCatalog(),
            time: "2026-09-10T00:00:00Z",
          },
          GEO_ENTRY_ID,
        );
        expect(z.getDepthMeta()).toMatchObject({
          values: [-0.5],
          current: -0.5,
          locked: true,
        });
        await z.update({ depth: -100 });
        expect(z.getSource()).toEqual({ id: ARCHIVE_ID, type: "geovideo" });
        expect(z.getDepthMeta().current).toBe(-0.5);
      });
    });

    it("fails a pinned archive whose index cannot be read", async () => {
      stubFetch({ ok: false });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      onTestFinished(() => warn.mockRestore());
      await expect(
        createZartigl(
          {
            map: new FakeMap() as never,
            catalog: archiveCatalog(),
            source: ARCHIVE_ID,
          },
          GEO_ENTRY_ID,
        ),
      ).rejects.toThrow("GeoVideo archive unavailable");
    });

    it("revalidates the index and retries failures", async () => {
      const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
      onTestFinished(() => now.mockRestore());
      stubFetch({ ok: false });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      onTestFinished(() => warn.mockRestore());
      const z = await createZartigl(
        {
          map: new FakeMap() as never,
          catalog: archiveCatalog(),
        },
        GEO_ENTRY_ID,
      );
      // "auto" shows Zarr while the archive cannot be read...
      expect(z.getSource()?.type).toBe("zarr");

      // ...and its GeoVideo once asked again after the retry delay.
      stubFetch({ ok: true, body: index });
      now.mockReturnValue(1_000_000 + 61_000);
      await z.update({ source: "auto", time: "2026-09-10T00:00:00Z" });
      expect(z.getSource()).toEqual({ id: ARCHIVE_ID, type: "geovideo" });

      const indexRequests = () =>
        fetchSpy.mock.calls.filter(([url]) => url === INDEX_URL).length;
      await z.update({ time: "2026-08-10T00:00:00Z" });
      expect(indexRequests()).toBe(1);
      now.mockReturnValue(1_000_000 + 61_000 + 5 * 60_000 + 1);
      await z.update({ time: "2026-09-10T00:00:00Z" });
      expect(indexRequests()).toBe(2);
    });

    it("spans the archive's samples while a chunk is shown", async () => {
      const z = await createZartigl(
        {
          map: new FakeMap() as never,
          catalog: archiveCatalog(),
          time: "2026-08-10T00:00:00Z",
        },
        GEO_ENTRY_ID,
      );
      const timeMeta = z.getTimeMeta();
      expect(timeMeta.values).toEqual(
        [...chunks.august, ...chunks.september].map(Date.parse),
      );
      expect(timeMeta.current).toBe(Date.parse(chunks.august[0]));
      // An archive without depths: no depth control, and no Zarr either.
      expect(z.getDepthMeta().values).toEqual([]);
      await z.update({ depth: 20 });
      expect(z.getSource()).toEqual({ id: ARCHIVE_ID, type: "geovideo" });
    });

    it("plays on into the next chunk, then loops to the first", async () => {
      const z = await createZartigl(
        {
          map: new FakeMap() as never,
          catalog: archiveCatalog(),
          time: "2026-08-10T00:00:00Z",
        },
        GEO_ENTRY_ID,
      );
      const play = vi.spyOn(z, "play").mockResolvedValue();
      const continuePlayback = () =>
        (
          z as unknown as { continueArchivePlayback: () => Promise<void> }
        ).continueArchivePlayback();

      await continuePlayback();
      expect(manifestRequests().slice(-1)[0]).toBe(
        "https://example.test/archive/september/manifest.json",
      );
      expect(play).toHaveBeenCalledOnce();

      await continuePlayback();
      expect(manifestRequests().slice(-1)[0]).toBe(
        "https://example.test/archive/august/manifest.json",
      );
      expect(play).toHaveBeenCalledTimes(2);

      await z.update({ geoVideo: { loop: false } });
      await z.update({ time: "2026-09-10T00:00:00Z" });
      const requests = manifestRequests().length;
      await continuePlayback();
      expect(manifestRequests()).toHaveLength(requests);
      expect(play).toHaveBeenCalledTimes(2);
    });

    it("swaps a scalar chunk into the attached layer instead of rebuilding it", async () => {
      const map = new FakeMap();
      const z = await createZartigl(
        {
          map: map as never,
          catalog: archiveCatalog("scalar"),
          time: "2026-08-10T00:00:00Z",
        },
        GEO_ENTRY_ID,
      );
      vi.spyOn(z, "play").mockResolvedValue();
      const replace = vi
        .spyOn(CatalogRenderLayer.prototype, "replaceGeoVideoManifest")
        .mockReturnValue(true);
      onTestFinished(() => replace.mockRestore());
      const id = z.getDebugInfo().id;
      const attached = map.layers.get(id);
      const continuePlayback = () =>
        (
          z as unknown as { continueArchivePlayback: () => Promise<void> }
        ).continueArchivePlayback();

      await continuePlayback();
      expect(replace).toHaveBeenCalledWith(
        expect.objectContaining({
          timeline: expect.objectContaining({ values: chunks.september }),
        }),
        expect.objectContaining({
          time: Date.parse(chunks.september[0]),
          loop: false,
        }),
      );
      expect(map.layers.get(id)).toBe(attached);
      expect(map.addLayerCalls).toHaveLength(1);

      // A layer that cannot swap, such as one not initialised yet, is rebuilt.
      replace.mockReturnValue(false);
      await continuePlayback();
      expect(map.addLayerCalls).toHaveLength(2);
      expect(map.layers.get(id)).not.toBe(attached);
    });

    it.each(["scalar", "vector"] as const)(
      "preloads the next %s chunk while playing and swaps it in without a new request",
      async (kind) => {
        const map = new FakeMap();
        const z = await createZartigl(
          {
            map: map as never,
            catalog: archiveCatalog(kind),
            time: "2026-08-10T00:00:00Z",
          },
          GEO_ENTRY_ID,
        );
        vi.spyOn(z, "play").mockResolvedValue();
        const preload = vi
          .spyOn(CatalogRenderLayer.prototype, "preloadGeoVideoManifest")
          .mockReturnValue(true);
        const replace = vi
          .spyOn(CatalogRenderLayer.prototype, "replaceGeoVideoManifest")
          .mockReturnValue(true);
        onTestFinished(() => {
          preload.mockRestore();
          replace.mockRestore();
        });
        const layer = map.layers.get(z.getDebugInfo().id) as unknown as {
          emit: (event: "playbackChange", playing: boolean) => void;
        };
        const septemberRequests = () =>
          manifestRequests().filter((url) => url.includes("september")).length;

        layer.emit("playbackChange", true);
        await vi.waitFor(() => expect(preload).toHaveBeenCalledOnce());
        const [preloaded, options] = preload.mock.calls[0];
        expect(preloaded.timeline).toMatchObject({ values: chunks.september });
        expect(options.time).toBe(Date.parse(chunks.september[0]));
        expect(septemberRequests()).toBe(1);

        await (
          z as unknown as { continueArchivePlayback: () => Promise<void> }
        ).continueArchivePlayback();
        expect(replace).toHaveBeenCalledWith(preloaded, expect.anything());
        expect(septemberRequests()).toBe(1);
      },
    );

    it("keeps a time requested while a chunk handoff resolves", async () => {
      const map = new FakeMap();
      const z = await createZartigl(
        {
          map: map as never,
          catalog: archiveCatalog("scalar"),
          time: "2026-08-10T00:00:00Z",
        },
        GEO_ENTRY_ID,
      );
      const play = vi.spyOn(z, "play").mockResolvedValue();
      const requested = Date.parse(
        chunks.september[chunks.september.length - 1],
      );

      const handoff = (
        z as unknown as { continueArchivePlayback: () => Promise<void> }
      ).continueArchivePlayback();
      z.pause();
      await z.update({ time: requested });
      await handoff;

      expect(z.getTimeMeta().current).toBe(requested);
      expect(play).not.toHaveBeenCalled();
    });

    it("pauses a layer waiting at the end when no chunk follows", async () => {
      const map = new FakeMap();
      const z = await createZartigl(
        {
          map: map as never,
          catalog: archiveCatalog("scalar"),
          time: "2026-09-10T00:00:00Z",
          geoVideo: { loop: false },
        },
        GEO_ENTRY_ID,
      );
      const pause = vi.spyOn(CatalogRenderLayer.prototype, "pause");
      onTestFinished(() => pause.mockRestore());

      await (
        z as unknown as { continueArchivePlayback: () => Promise<void> }
      ).continueArchivePlayback();
      expect(pause).toHaveBeenCalledOnce();
    });

    it("maps steps per second to the chunk's media rate", async () => {
      const z = await createZartigl(
        {
          map: new FakeMap() as never,
          catalog: archiveCatalog(),
          time: "2026-08-10T00:00:00Z",
          geoVideo: { stepsPerSecond: 2 },
        },
        GEO_ENTRY_ID,
      );
      // Two samples over 0.5 s of media: four native steps per second.
      expect(z.getDebugInfo().geoVideo).toMatchObject({
        stepsPerSecond: 2,
        playbackRate: 0.5,
      });
      await z.update({ geoVideo: { playbackRate: 3 } });
      expect(z.getDebugInfo().geoVideo).toMatchObject({
        stepsPerSecond: null,
        playbackRate: 3,
      });
      await expect(
        z.update({ geoVideo: { stepsPerSecond: 0 } }),
      ).rejects.toThrow("Steps per second must be positive");
    });

    it("falls back to Zarr when the index is unavailable", async () => {
      stubFetch({ ok: false });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const z = await createZartigl(
        { map: new FakeMap() as never, catalog: archiveCatalog() },
        GEO_ENTRY_ID,
      );
      expect(z.getSource()?.type).toBe("zarr");
      expect(warn).toHaveBeenCalledOnce();
      warn.mockRestore();
    });
  });

  it("still renders a vector entry from Zarr when it has no GeoVideo source", async () => {
    const map = new FakeMap();
    const z = await createZartigl(
      { map: map as never, catalog: catalog(vectorLayer()) },
      "vector",
    );
    expect(z.getSource()?.type).toBe("zarr");
    const rendered = map.layers.get(z.getDebugInfo().id) as CatalogRenderLayer;
    expect(rendered.getBackend()).toBe("vector-zarr");
  });

  it("keeps a caller-requested palette for a GeoVideo layer instead of the manifest default", async () => {
    const layer = scalarLayer({
      id: GEO_ENTRY_ID,
      zarrId: GEO_ZARR_ID,
      derived: {
        geoVideos: [
          {
            id: GEO_VIDEO_ID,
            manifestUrl: "https://example.test/manifest.json",
          },
        ],
      },
    });
    const manifest = {
      schemaVersion: 3,
      id: GEO_VIDEO_ID,
      type: "geovideo",
      projection: "equirectangular",
      bounds: [-180, -90, 180, 90],
      media: {
        url: "video.mp4",
        mimeType: "video/mp4",
        width: 16,
        height: 8,
        fps: 2,
        durationSeconds: 2,
        codec: "h264",
      },
      encoding: {
        kind: "scalar-luma",
        bits: 8,
        codeMin: 8,
        codeMax: 247,
        valueMin: -3,
        valueMax: 3,
        transfer: "linear",
        colorSpace: "bt709",
        colorRange: "limited",
      },
      mask: {
        kind: "static-validity",
        url: "mask.png",
        mimeType: "image/png",
        width: 16,
        height: 8,
        threshold: 0.5,
      },
      timeline: {
        kind: "range",
        dateStart: "2026-01-01T00:00:00Z",
        dateEnd: "2026-01-02T00:00:00Z",
        interpolation: "linear",
      },
      provenance: {
        catalogEntryId: GEO_ENTRY_ID,
        inputSourceId: GEO_ZARR_ID,
        identifiers: { dataset: "dataset" },
        variables: ["temperature"],
        generatedAt: "2026-01-03T00:00:00Z",
      },
      style: { palette: "balance", colorDomain: [-3, 3], unit: "degC" },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: true, json: async () => manifest }),
    );
    const map = new FakeMap();
    const z = await createZartigl(
      {
        map: map as never,
        catalog: catalog(layer),
        source: "geovideo",
        settings: { palette: "oxygen" },
      },
      GEO_ENTRY_ID,
    );

    expect(z.getLegend()).toMatchObject({ palette: "oxygen" });
    vi.unstubAllGlobals();
  });

  it("defaults to the latest advertised time that is not in the future", async () => {
    const now = Date.UTC(2026, 7, 5, 9);
    const values = [now - 6 * 3600_000, now, now + 6 * 3600_000];
    vi.spyOn(Date, "now").mockReturnValue(now + 3600_000);
    vi.mocked(ZarrSource.prototype.getTimeDimension).mockReturnValueOnce({
      min: values[0],
      max: values[2],
      step: 6 * 3600_000,
      size: values.length,
      units: "milliseconds since 1970-01-01T00:00:00Z",
      values,
    });
    const map = new FakeMap();
    const z = await createZartigl(
      { source: "zarr", map: map as never, catalog: catalog() },
      "scalar",
    );

    expect(z.getTimeMeta()).toMatchObject({
      min: values[0],
      max: values[2],
      current: now,
      values,
    });
    vi.mocked(Date.now).mockRestore();
  });

  it("offers no time before the start a Zarr source declares", async () => {
    // The store axis runs 0–9 s; its data begins at 4 s.
    const layer = scalarLayer({
      zarrTemporal: {
        mode: "near-real-time",
        start: new Date(4_000).toISOString(),
      },
    });
    const z = await createZartigl(
      { source: "zarr", map: new FakeMap() as never, catalog: catalog(layer) },
      "scalar",
    );
    expect(z.getTimeMeta()).toMatchObject({ min: 4_000, max: 9_000 });
    expect(z.getTimeMeta().values[0]).toBe(4_000);

    // Point series index the raw store axis, from the declared start.
    const series = vi
      .spyOn(ZarrSource.prototype, "sampleTimeSeries")
      .mockResolvedValue({ longitude: 0, latitude: 0, points: [] });
    await z.queryTimeSeries({ longitude: 1, latitude: 2 });
    expect(series).toHaveBeenCalledWith(
      expect.objectContaining({ timeStartIndex: 4, timeEndIndex: 9 }),
    );
  });

  it("reports metadata loading and metadata failures through status events", async () => {
    const map = new FakeMap();
    const z = new Zartigl({
      source: "zarr",
      map: map as never,
      catalog: catalog(),
      layer: "scalar",
    });
    const statuses: Array<{ phase: string }> = [];
    z.on("status", (status) => statuses.push(status));

    vi.mocked(ZarrSource.prototype.init).mockRejectedValueOnce(
      new Error("offline"),
    );
    await expect(z.init()).rejects.toThrow("offline");
    expect(statuses[0]).toEqual({ phase: "metadata" });
    expect(statuses[statuses.length - 1]).toMatchObject({ phase: "error" });
  });

  it("uses catalog render mode unless an explicit setting overrides it", async () => {
    const catalogLayer = vectorLayer({
      defaults: { renderMode: "raster+particles" },
    });
    const catalogValue = catalog(catalogLayer);

    const catalogMap = new FakeMap();
    const fromCatalog = new Zartigl({
      source: "zarr",
      map: catalogMap as never,
      catalog: catalogValue,
      layer: "vector",
    });
    await fromCatalog.init();
    expect(
      (
        catalogMap.getLayer("zartigl") as unknown as {
          options: { renderMode: string };
        }
      ).options.renderMode,
    ).toBe("raster+particles");

    const explicitMap = new FakeMap();
    const explicit = new Zartigl({
      source: "zarr",
      map: explicitMap as never,
      catalog: catalogValue,
      layer: "vector",
      settings: { renderMode: "raster" },
    });
    await explicit.init();
    expect(
      (
        explicitMap.getLayer("zartigl") as unknown as {
          options: { renderMode: string };
        }
      ).options.renderMode,
    ).toBe("raster");
  });

  it("defaults scalar layers to raster and vector layers to particles", async () => {
    for (const [layer, expected] of [
      [scalarLayer(), "raster"],
      [vectorLayer(), "particles"],
    ] as const) {
      const map = new FakeMap();
      const z = await createZartigl(
        { source: "zarr", map: map as never, catalog: catalog(layer) },
        layer.id,
      );

      expect(
        (
          map.getLayer("zartigl") as unknown as {
            options: { renderMode: string };
          }
        ).options.renderMode,
      ).toBe(expected);
    }
  });

  it("propagates runtime render mode updates", async () => {
    const map = new FakeMap();
    const z = await createZartigl(
      { source: "zarr", map: map as never, catalog: catalog(vectorLayer()) },
      "vector",
    );
    const renderLayer = map.getLayer("zartigl") as CatalogRenderLayer;
    const spy = vi.spyOn(renderLayer, "setRenderMode");

    await z.update({ settings: { renderMode: "raster+particles" } });

    expect(spy).toHaveBeenCalledWith("raster+particles");
  });

  it("applies a layer style over flat settings and catalog defaults", async () => {
    const map = new FakeMap();
    const z = await createZartigl(
      {
        source: "zarr",
        map: map as never,
        catalog: catalog(vectorLayer()),
        settings: { particleDensity: 0.1, fade: 0.2 },
        style: {
          particles: { density: 0.03, speed: 2, grade: "vibrant" },
          raster: { opacity: 0.5 },
        },
      },
      "vector",
    );
    const renderLayer = map.getLayer("zartigl") as CatalogRenderLayer;
    expect(
      (renderLayer as unknown as { options: Record<string, unknown> }).options,
    ).toMatchObject({
      particleDensity: 0.03,
      speed: 2,
      fade: 0.2,
      opacity: 0.5,
      colorGrade: { enabled: true },
    });
    const density = vi.spyOn(renderLayer, "setParticleDensity");
    const speed = vi.spyOn(renderLayer, "setSpeed");

    await z.update({ style: { particles: { density: 0.06, speed: 4 } } });

    expect(density).toHaveBeenCalledWith(0.06);
    expect(speed).toHaveBeenCalledWith(4);
  });

  it("replaces the style override on the same layer", async () => {
    const map = new FakeMap();
    const z = await createZartigl(
      {
        source: "zarr",
        map: map as never,
        catalog: catalog(
          vectorLayer({ defaults: { particles: { density: 0.02 } } }),
        ),
        style: { particles: { density: 0.1 }, raster: { opacity: 0.5 } },
      },
      "vector",
    );
    const renderLayer = map.getLayer("zartigl") as CatalogRenderLayer;
    const density = vi.spyOn(renderLayer, "setParticleDensity");
    const opacity = vi.spyOn(renderLayer, "setOpacity");

    await z.update({ style: { particles: { speed: 2 } } });

    // Keys the new style leaves out return to the layer's own.
    expect(density).toHaveBeenLastCalledWith(0.02);
    expect(opacity).toHaveBeenLastCalledWith(1);
    await z.update({ style: {} });
    expect(z.getDebugInfo().settings).toMatchObject({
      particleDensity: 0.02,
      speed: 1,
      opacity: 1,
    });
  });

  it("splits flat settings into a style and engine tuning", () => {
    expect(
      splitLegacySettings({
        palette: "thermal",
        particleDensity: 0.1,
        colorGrade: { enabled: false },
        colorDomain: null,
        particleState: "rgba8",
      }),
    ).toEqual({
      style: {
        palette: "thermal",
        particles: { density: 0.1, grade: "off" },
        raster: { colorDomain: null },
      },
      settings: { particleState: "rgba8" },
      legacyKeys: ["palette", "particleDensity", "colorGrade", "colorDomain"],
    });
    // A custom ramp is not a palette id: it stays a setting.
    const ramp = ["#000", "#fff"];
    expect(splitLegacySettings({ palette: ramp })).toMatchObject({
      style: {},
      settings: { palette: ramp },
    });
  });

  it("warns once per deprecated flat style setting", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const map = new FakeMap();
    const z = await createZartigl(
      {
        source: "zarr",
        map: map as never,
        catalog: catalog(vectorLayer()),
        settings: { vibrance: 0.2 },
      },
      "vector",
    );
    await z.update({ settings: { vibrance: 0.3, fade: 0.4 } });
    const messages = warn.mock.calls
      .map(([message]) => String(message))
      .filter((message) => message.includes("deprecated"));
    expect(messages.filter((m) => m.includes("settings.vibrance"))).toEqual([
      "[zartigl] settings.vibrance is deprecated: use style.raster.vibrance",
    ]);
    // Flat keys patch the override.
    expect(z.getStyleOverride()).toEqual({
      particles: { fade: 0.4 },
      raster: { vibrance: 0.3 },
    });
  });

  it("keeps a custom palette ramp through a style without a palette", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const map = new FakeMap();
    const ramp = ["#000000", "#ffffff"];
    const z = await createZartigl(
      {
        source: "zarr",
        map: map as never,
        catalog: catalog(vectorLayer({ defaults: { palette: "thermal" } })),
        settings: { palette: ramp },
      },
      "vector",
    );
    const renderLayer = map.getLayer("zartigl") as CatalogRenderLayer;

    await z.update({ style: { raster: { opacity: 0.5 } } });

    expect(z.getDebugInfo().settings.palette).toEqual(ramp);
    expect(map.getLayer("zartigl")).toBe(renderLayer);
  });

  it("lets a custom ramp replace a migrated palette", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const map = new FakeMap();
    const ramp = ["#000000", "#ffffff"];
    const z = await createZartigl(
      {
        source: "zarr",
        map: map as never,
        catalog: catalog(vectorLayer()),
        settings: { palette: "viridis" },
      },
      "vector",
    );

    await z.update({ settings: { palette: ramp } });
    expect(z.getDebugInfo().settings.palette).toEqual(ramp);
    expect(z.getStyleOverride().palette).toBeUndefined();
    await z.update({ settings: { opacity: 0.4 } });
    expect(z.getDebugInfo().settings.palette).toEqual(ramp);
  });

  it("applies only the style settings that change", async () => {
    const map = new FakeMap();
    const z = await createZartigl(
      {
        source: "zarr",
        map: map as never,
        catalog: catalog(
          scalarLayer({ defaults: { raster: { colorDomain: [-3, 3] } } }),
        ),
      },
      "scalar",
    );
    const renderLayer = map.getLayer("zartigl") as CatalogRenderLayer;
    const domain = vi.spyOn(renderLayer, "setColorDomain");
    const opacity = vi.spyOn(renderLayer, "setOpacity");

    await z.update({ style: { raster: { opacity: 0.5 } } });

    expect(opacity).toHaveBeenCalledWith(0.5);
    expect(domain).not.toHaveBeenCalled();
  });

  it("keeps flat settings given with a replaced style", async () => {
    const map = new FakeMap();
    const z = await createZartigl(
      {
        source: "zarr",
        map: map as never,
        catalog: catalog(vectorLayer()),
        style: { raster: { opacity: 0.5 } },
      },
      "vector",
    );

    await z.update({ settings: { opacity: 0.25, fade: 0.3 }, style: {} });
    expect(z.getDebugInfo().settings).toMatchObject({
      opacity: 0.25,
      fade: 0.3,
    });
    await z.update({
      settings: { opacity: 0.25 },
      style: { raster: { opacity: 0.8 } },
    });
    expect(z.getDebugInfo().settings.opacity).toBe(0.8);
  });

  it("checks a queued style against the layer it applies to", async () => {
    const map = new FakeMap();
    const z = await createZartigl(
      {
        source: "zarr",
        map: map as never,
        catalog: {
          ...catalog(),
          layers: [scalarLayer(), vectorLayer()],
        },
      },
      "scalar",
    );

    const switched = z.update({ layer: "vector", source: "zarr" });
    const styled = z.update({ style: { particles: { density: 0.1 } } });
    await Promise.all([switched, styled]);
    expect(z.getDebugInfo().settings.particleDensity).toBe(0.1);
  });

  it("keeps only the style a new layer kind draws", async () => {
    const map = new FakeMap();
    const z = await createZartigl(
      {
        source: "zarr",
        map: map as never,
        catalog: { ...catalog(), layers: [vectorLayer(), scalarLayer()] },
        style: { particles: { density: 0.1 } },
      },
      "vector",
    );

    await z.update({ layer: "scalar", source: "zarr" });
    expect(z.getStyleOverride()).toEqual({});
    expect(z.getStyle().renderMode).toBe("raster");
    // A new style is still checked strictly.
    await expect(
      z.update({ style: { particles: { density: 0.1 } } }),
    ).rejects.toThrow("style.particles needs a vector layer");
  });

  it("drops the style of a layer switch that fails", async () => {
    const map = new FakeMap();
    const z = await createZartigl(
      {
        source: "zarr",
        map: map as never,
        catalog: {
          ...catalog(),
          layers: [vectorLayer(), vectorLayer({ id: "other" })],
        },
      },
      "vector",
    );

    await expect(
      z.update({ layer: "missing", style: { palette: "thermal" } }),
    ).rejects.toThrow("Unknown zartigl catalog entry");
    await z.update({ layer: "other", source: "zarr" });
    expect(z.getDebugInfo().settings.palette).toBe("rdylbu");
  });

  it("validates a style against the layer kind", async () => {
    const map = new FakeMap();
    const options = { map: map as never, catalog: catalog(), layer: "scalar" };
    expect(
      () => new Zartigl({ ...options, style: { particles: { density: 0.1 } } }),
    ).toThrow("style.particles needs a vector layer");
    expect(
      () => new Zartigl({ ...options, style: { renderMode: "particles" } }),
    ).toThrow('style.renderMode must be "raster" on a scalar layer');
    const z = await createZartigl(
      { source: "zarr", map: map as never, catalog: catalog() },
      "scalar",
    );
    await expect(
      z.update({ style: { raster: { opacity: 2 } } }),
    ).rejects.toThrow("style.raster.opacity must be");
  });

  it("passes particle state settings to the render layer", async () => {
    const map = new FakeMap();
    const z = await createZartigl(
      {
        source: "zarr",
        map: map as never,
        catalog: catalog(vectorLayer()),
        settings: { particleState: "rgba8", rgba8MaxParticleZoom: 3 },
      },
      "vector",
    );

    expect(
      (
        map.getLayer("zartigl") as unknown as {
          options: { particleState: string; rgba8MaxParticleZoom: number };
        }
      ).options,
    ).toMatchObject({
      particleState: "rgba8",
      rgba8MaxParticleZoom: 3,
    });
  });

  it("recreates the render layer when particle state mode changes", async () => {
    const map = new FakeMap();
    const z = await createZartigl(
      { source: "zarr", map: map as never, catalog: catalog(vectorLayer()) },
      "vector",
    );
    const firstLayer = map.getLayer("zartigl");

    await z.update({ settings: { particleState: "rgba8" } });

    expect(map.getLayer("zartigl")).toBeDefined();
    expect(map.getLayer("zartigl")).not.toBe(firstLayer);
    expect(
      map.addLayerCalls.filter((call) => call.id === "zartigl"),
    ).toHaveLength(2);
  });

  describe("map layer ownership", () => {
    const create = (map: FakeMap, options: Partial<ZartiglOptions> = {}) =>
      createZartigl(
        {
          source: "zarr",
          map: map as never,
          catalog: catalog(vectorLayer()),
          ...options,
        },
        "vector",
      );

    it("does not add back a layer the host removed", async () => {
      const map = new FakeMap();
      await create(map);

      map.removeLayer("zartigl");
      map.emit("idle");
      map.emit("styledata");

      expect(map.getLayer("zartigl")).toBeUndefined();
      expect(map.addLayerCalls).toHaveLength(1);
    });

    it("reports, but does not replace, a layer id used by another layer", async () => {
      const map = new FakeMap();
      const first = await create(map);
      const firstLayer = map.getLayer("zartigl");
      const onError = vi.fn();
      const second = new Zartigl({
        source: "zarr",
        map: map as never,
        catalog: catalog(vectorLayer()),
        layer: "vector",
      });
      second.on("error", onError);

      await second.init();
      second.destroy();

      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining("zartigl"),
        }),
      );
      expect(map.getLayer("zartigl")).toBe(firstLayer);
      first.destroy();
      expect(map.getLayer("zartigl")).toBeUndefined();
    });

    it("recreates and removes its own layer when MapLibre wraps it", async () => {
      const map = new FakeMap();
      map.wrap = true;
      const z = await create(map);

      await z.update({ settings: { particleState: "rgba8" } });
      expect(map.getLayersOrder()).toEqual(["zartigl"]);
      expect(map.addLayerCalls).toHaveLength(2);

      z.destroy();
      expect(map.getLayersOrder()).toEqual([]);
    });

    it("stays at the top when recreated there", async () => {
      const map = new FakeMap();
      map.addLayer({ id: "host" });
      const z = await create(map, { before: "host" });
      map.order = ["host", "zartigl"];

      await z.update({ settings: { particleState: "rgba8" } });

      expect(map.getLayersOrder()).toEqual(["host", "zartigl"]);
    });

    it("keeps its place among host layers when recreated", async () => {
      const map = new FakeMap();
      for (const id of ["below", "middle", "above"]) {
        map.addLayer({ id });
      }
      const z = await create(map, { before: "above" });
      const onAttach = vi.fn();
      z.on("layerAttach", onAttach);
      // The host moves zartigl under "middle".
      map.order = ["below", "zartigl", "middle", "above"];

      await z.update({ settings: { particleState: "rgba8" } });

      expect(onAttach).toHaveBeenCalledWith("zartigl");
      expect(map.addLayerCalls[map.addLayerCalls.length - 1]).toEqual({
        id: "zartigl",
        before: "middle",
      });
      expect(map.getLayersOrder()).toEqual([
        "below",
        "zartigl",
        "middle",
        "above",
      ]);
    });
  });

  it("updates RGBA8 max zoom without recreating the render layer", async () => {
    const map = new FakeMap();
    const z = await createZartigl(
      { source: "zarr", map: map as never, catalog: catalog(vectorLayer()) },
      "vector",
    );
    const renderLayer = map.getLayer("zartigl") as CatalogRenderLayer;
    const spy = vi.spyOn(renderLayer, "setRgba8MaxParticleZoom");

    await z.update({ settings: { rgba8MaxParticleZoom: 2 } });

    expect(spy).toHaveBeenCalledWith(2);
    expect(
      map.addLayerCalls.filter((call) => call.id === "zartigl"),
    ).toHaveLength(1);
  });

  it("keeps the particle color grade off by default and updates it in place", async () => {
    const map = new FakeMap();
    const z = await createZartigl(
      { source: "zarr", map: map as never, catalog: catalog(vectorLayer()) },
      "vector",
    );
    const renderLayer = map.getLayer("zartigl") as CatalogRenderLayer;
    expect(
      (renderLayer as unknown as { options: { colorGrade: unknown } }).options
        .colorGrade,
    ).toMatchObject({ enabled: false });
    const spy = vi.spyOn(renderLayer, "setColorGrade");

    await z.update({ settings: { colorGrade: { contrast: 0.2 } } });

    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({ enabled: true, contrast: 0.2 }),
    );
    expect(z.getStyle().particles.grade).toMatchObject({ contrast: 0.2 });
    expect(
      map.addLayerCalls.filter((call) => call.id === "zartigl"),
    ).toHaveLength(1);
  });

  it("keeps the particle backdrop off by default and sets it from the style", async () => {
    const map = new FakeMap();
    const z = await createZartigl(
      { source: "zarr", map: map as never, catalog: catalog(vectorLayer()) },
      "vector",
    );
    const renderLayer = map.getLayer("zartigl") as CatalogRenderLayer;
    expect(
      (renderLayer as unknown as { options: { backdrop: unknown } }).options
        .backdrop,
    ).toMatchObject({ enabled: false });
    const spy = vi.spyOn(renderLayer, "setBackdrop");

    await z.update({
      style: {
        particles: {
          backdrop: { enabled: true, color: "#123456", opacity: 0.2 },
        },
      },
    });

    expect(spy).toHaveBeenCalledWith({
      enabled: true,
      color: "#123456",
      opacity: 0.2,
    });
    expect(z.getStyle().particles.backdrop).toEqual({
      enabled: true,
      source: "color",
      color: "#123456",
      opacity: 0.2,
    });
    expect(z.getStyleOverride()).toEqual({
      particles: {
        backdrop: { enabled: true, color: "#123456", opacity: 0.2 },
      },
    });
    expect(
      map.addLayerCalls.filter((call) => call.id === "zartigl"),
    ).toHaveLength(1);
  });

  it("passes palette settings to the render layer", async () => {
    const map = new FakeMap();
    const z = await createZartigl(
      {
        source: "zarr",
        map: map as never,
        catalog: catalog(vectorLayer()),
        settings: { palette: "mono-black" },
      },
      "vector",
    );

    expect(
      (
        map.getLayer("zartigl") as unknown as {
          options: { colorRamp: string };
        }
      ).options,
    ).toMatchObject({
      colorRamp: "mono-black",
    });
  });

  it("uses a catalog scalar color domain for rendering and the legend", async () => {
    const map = new FakeMap();
    const layer = scalarLayer({
      defaults: {
        palette: "balance",
        raster: { colorDomain: [-3, 3] },
      },
    });
    const z = await createZartigl(
      { source: "zarr", map: map as never, catalog: catalog(layer) },
      "scalar",
    );

    expect(
      (
        map.getLayer("zartigl") as unknown as {
          options: { colorDomain: [number, number] };
        }
      ).options.colorDomain,
    ).toEqual([-3, 3]);
    expect(z.getLegend()).toMatchObject({
      type: "gradient",
      palette: "balance",
      min: -3,
      max: 3,
    });
  });

  it("draws a palette of a newer version with the fallback, warning once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const map = new FakeMap();
    const layer = scalarLayer({
      defaults: {
        palette: "palette-of-the-future",
        raster: { colorDomain: [0, 1] },
      },
    });
    const z = await createZartigl(
      { source: "zarr", map: map as never, catalog: catalog(layer) },
      "scalar",
    );

    expect(
      (map.getLayer("zartigl") as unknown as { options: { colorRamp: string } })
        .options.colorRamp,
    ).toBe("rdylbu");
    expect(z.getLegend()).toMatchObject({ palette: "rdylbu" });
    expect(
      warn.mock.calls.filter(([message]) =>
        String(message).includes("palette-of-the-future"),
      ),
    ).toHaveLength(1);
    warn.mockRestore();
  });

  it("updates and clears a scalar color domain without recreating the layer", async () => {
    const map = new FakeMap();
    const z = await createZartigl(
      { source: "zarr", map: map as never, catalog: catalog(scalarLayer()) },
      "scalar",
    );
    const renderLayer = map.getLayer("zartigl") as CatalogRenderLayer;
    const spy = vi.spyOn(renderLayer, "setColorDomain");

    await z.update({ settings: { colorDomain: [-2, 2] } });
    await z.update({ settings: { colorDomain: null } });

    expect(spy).toHaveBeenNthCalledWith(1, [-2, 2]);
    expect(spy).toHaveBeenNthCalledWith(2, null);
    expect(
      map.addLayerCalls.filter((call) => call.id === "zartigl"),
    ).toHaveLength(1);
  });

  it("rejects an invalid runtime domain without changing facade or layer state", async () => {
    const map = new FakeMap();
    const first = scalarLayer({
      defaults: { raster: { colorDomain: [-3, 3] } },
    });
    const second = scalarLayer({
      id: "second",
      defaults: { raster: { colorDomain: [-1, 1] } },
    });
    const z = await createZartigl(
      {
        source: "zarr",
        map: map as never,
        catalog: {
          schemaVersion: 2,
          defaultLocale: "en",
          layers: [first, second],
        },
      },
      "scalar",
    );
    const renderLayer = map.getLayer("zartigl") as CatalogRenderLayer;
    const spy = vi.spyOn(renderLayer, "setColorDomain");

    await expect(
      z.update({ settings: { colorDomain: [3, -3] } }),
    ).rejects.toThrow("style.raster.colorDomain must be");

    expect(spy).not.toHaveBeenCalled();
    expect(z.getLegend()).toMatchObject({ min: -3, max: 3 });
    expect(z.getDebugInfo().settings.colorDomain).toEqual([-3, 3]);

    await z.update({ layer: "second", source: "zarr" });
    expect(z.getLegend()).toMatchObject({ min: -1, max: 1 });
  });

  it("rejects invalid constructor settings before registering map listeners", () => {
    const map = new FakeMap();

    expect(
      () =>
        new Zartigl({
          source: "zarr",
          map: map as never,
          catalog: catalog(),
          layer: "scalar",
          settings: { colorDomain: [Number.NaN, 3] },
        }),
    ).toThrow("style.raster.colorDomain must be");

    expect(map.listeners.size).toBe(0);
  });

  it("rejects an invalid catalog domain without replacing the active layer", async () => {
    const map = new FakeMap();
    const valid = scalarLayer({
      defaults: { raster: { colorDomain: [-3, 3] } },
    });
    const invalid = scalarLayer({
      id: "invalid",
      defaults: { raster: { colorDomain: [2, 2] } },
    });
    const z = await createZartigl(
      {
        source: "zarr",
        map: map as never,
        catalog: {
          schemaVersion: 2,
          defaultLocale: "en",
          layers: [valid, invalid],
        },
      },
      "scalar",
    );
    const activeLayer = map.getLayer("zartigl");

    await expect(z.update({ layer: "invalid" })).rejects.toThrow(
      /finite, increasing/,
    );

    expect(map.getLayer("zartigl")).toBe(activeLayer);
    expect(z.getLegend()).toMatchObject({ min: -3, max: 3 });
  });

  it("does not leak a catalog color domain to the next layer", async () => {
    const map = new FakeMap();
    const anomaly = scalarLayer({
      defaults: { raster: { colorDomain: [-3, 3] } },
    });
    const regular = scalarLayer({ id: "regular", defaults: {} });
    const z = await createZartigl(
      {
        source: "zarr",
        map: map as never,
        catalog: {
          schemaVersion: 2,
          defaultLocale: "en",
          layers: [anomaly, regular],
        },
      },
      "scalar",
    );
    await z.update({ layer: "regular", source: "zarr" });

    expect(
      (
        map.getLayer("zartigl") as unknown as {
          options: { colorDomain: [number, number] | null };
        }
      ).options.colorDomain,
    ).toBeNull();
  });

  it("recreates the render layer when palette changes", async () => {
    const map = new FakeMap();
    const z = await createZartigl(
      { source: "zarr", map: map as never, catalog: catalog(vectorLayer()) },
      "vector",
    );
    const firstLayer = map.getLayer("zartigl");

    await z.update({ settings: { palette: "mono-white" } });

    expect(map.getLayer("zartigl")).toBeDefined();
    expect(map.getLayer("zartigl")).not.toBe(firstLayer);
    expect(
      map.addLayerCalls.filter((call) => call.id === "zartigl"),
    ).toHaveLength(2);
  });

  it("queues setLayer until the map style is ready", async () => {
    const map = new FakeMap();
    map.ready = false;
    const z = await createZartigl(
      { source: "zarr", map: map as never, catalog: catalog() },
      "scalar",
    );

    expect(map.getLayer("zartigl")).toBeUndefined();
    map.ready = true;
    map.emit("load");
    expect(map.getLayer("zartigl")).toBeDefined();
  });

  it("retries a queued layer on idle without attaching it twice", async () => {
    const map = new FakeMap();
    map.ready = false;
    const z = await createZartigl(
      { source: "zarr", map: map as never, catalog: catalog() },
      "scalar",
    );
    expect(map.getLayer("zartigl")).toBeUndefined();

    map.ready = true;
    map.emit("idle");
    map.emit("idle");

    expect(map.getLayer("zartigl")).toBeDefined();
    expect(
      map.addLayerCalls.filter((call) => call.id === "zartigl"),
    ).toHaveLength(1);
  });

  it("removes readiness listeners when destroyed", async () => {
    const map = new FakeMap();
    map.ready = false;
    const z = await createZartigl(
      { source: "zarr", map: map as never, catalog: catalog() },
      "scalar",
    );
    z.destroy();
    map.ready = true;
    map.emit("idle");

    expect(map.getLayer("zartigl")).toBeUndefined();
    expect(map.listeners.get("idle")?.size ?? 0).toBe(0);
  });

  it("uses the configured id namespace and supports hide/show", async () => {
    const map = new FakeMap();
    const z = await createZartigl(
      { source: "zarr", id: "surface", map: map as never, catalog: catalog() },
      "scalar",
    );
    expect(map.getLayer("surface")).toBeDefined();

    await z.update({ visible: false });
    expect(map.getLayer("surface")).toBeUndefined();

    await z.update({ visible: true });
    expect(map.getLayer("surface")).toBeDefined();
  });

  it("defers attachment while suspended and resumes with the selected layer", async () => {
    const map = new FakeMap();
    const z = new Zartigl({
      source: "zarr",
      map: map as never,
      catalog: catalog(),
      layer: "scalar",
    });

    z.suspend();
    await z.init();
    expect(map.getLayer("zartigl")).toBeUndefined();
    expect(z.getDebugInfo().suspended).toBe(true);

    z.resume();
    expect(map.getLayer("zartigl")).toBeDefined();
    expect(z.getDebugInfo().suspended).toBe(false);
  });

  it("forwards suspension to an attached render layer", async () => {
    const suspend = vi.spyOn(CatalogRenderLayer.prototype, "suspend");
    const resume = vi.spyOn(CatalogRenderLayer.prototype, "resume");
    const map = new FakeMap();
    const z = await createZartigl(
      { source: "zarr", map: map as never, catalog: catalog() },
      "scalar",
    );

    z.suspend();
    z.suspend();
    z.resume();
    z.resume();

    expect(suspend).toHaveBeenCalledOnce();
    expect(resume).toHaveBeenCalledOnce();
  });

  it("loads the latest requested state when suspension ends", async () => {
    const map = new FakeMap();
    const z = await createZartigl(
      { source: "zarr", map: map as never, catalog: catalog() },
      "scalar",
    );

    z.suspend();
    await z.update({ time: 4_000, depth: 20 });
    z.resume();

    const debug = z.getDebugInfo();
    expect(debug.layer?.delegate).toMatchObject({ time: 4_000, depth: 20 });
  });

  it("passes optional metadata to the render layer", async () => {
    const map = new FakeMap();
    const metadata = { idView: "mx-view", type: "arco" };
    const z = await createZartigl(
      {
        source: "zarr",
        id: "MX-mx-view",
        map: map as never,
        catalog: catalog(),
        metadata,
      },
      "scalar",
    );
    metadata.type = "mutated";

    expect(map.getLayer("MX-mx-view")).toMatchObject({
      metadata: { idView: "mx-view", type: "arco" },
    });
  });

  it("adds the render layer before the configured anchor when available", async () => {
    const map = new FakeMap();
    map.addLayer({ id: "mxlayers" });
    const z = await createZartigl(
      {
        source: "zarr",
        id: "MX-layer",
        map: map as never,
        catalog: catalog(),
        before: "mxlayers",
      },
      "scalar",
    );

    expect(map.addLayerCalls).toContainEqual({
      id: "MX-layer",
      before: "mxlayers",
    });
  });

  it("falls back to normal layer insertion when the configured anchor is unavailable", async () => {
    const map = new FakeMap();
    const z = await createZartigl(
      {
        source: "zarr",
        id: "MX-layer",
        map: map as never,
        catalog: catalog(),
        before: "missing-anchor",
      },
      "scalar",
    );

    expect(map.addLayerCalls).toContainEqual({
      id: "MX-layer",
      before: undefined,
    });
  });

  it("keeps a client-styled Zarr source over WMTS in auto", async () => {
    const map = new FakeMap();
    const z = await createZartigl(
      {
        map: map as never,
        catalog: catalog(scalarLayer()),
        source: "auto",
        style: { palette: "ice" },
      },
      "scalar",
    );

    const renderLayer = map.getLayer("zartigl") as { getBackend(): string };
    expect(renderLayer.getBackend()).toBe("scalar-zarr");
    expect(z.supportsDynamicStyle()).toBe(true);
    expect(z.getLegend()).toMatchObject({ type: "gradient", palette: "ice" });
  });

  it("uses scalar WMTS when asked for it", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        text: async () => `
      <Capabilities><Contents><Layer><Identifier>PRODUCT/DATASET/scalar</Identifier>
      <Format>image/png</Format><TileMatrixSetLink><TileMatrixSet>EPSG:3857</TileMatrixSet></TileMatrixSetLink>
      <Dimension><Identifier>time</Identifier><Value>2026-01-01T00:00:00Z</Value></Dimension>
      </Layer></Contents></Capabilities>`,
      }),
    );
    const map = new FakeMap();
    const z = await createZartigl(
      { map: map as never, catalog: catalog(scalarLayer()), source: "wmts" },
      "scalar",
    );

    const renderLayer = map.getLayer("zartigl") as { getBackend(): string };
    expect(renderLayer.getBackend()).toBe("scalar-wmts");
    expect(z.getSource()?.type).toBe("wmts");
    expect(z.supportsDynamicStyle()).toBe(false);
    vi.unstubAllGlobals();
  });

  it("passes metadata and insertion anchor to WMTS raster sublayers", () => {
    const map = new FakeMap();
    map.addLayer({ id: "mxlayers" });
    const layer = new CatalogRenderLayer({
      id: "MX-raster",
      entry: scalarLayer(),
      sourceConfig: scalarLayer().sources.find(
        (source) => source.type === "wmts",
      )!,
      metadata: { idView: "raster-view", type: "arco" },
      before: "mxlayers",
    });

    layer.onAdd(map as never, {} as never);

    expect(map.getLayer("MX-raster-wmts")).toMatchObject({
      metadata: { idView: "raster-view", type: "arco" },
    });
    expect(map.addLayerCalls).toContainEqual({
      id: "MX-raster-wmts",
      before: "mxlayers",
    });
  });

  it("returns depth metadata surface-nearest first", async () => {
    const map = new FakeMap();
    vi.mocked(ZarrSource.prototype.getVerticalDimension).mockReturnValue({
      name: "depth",
      label: "depth",
      units: "m",
      values: [100, 0.5, 10],
    });
    const layer = scalarLayer();
    const z = await createZartigl(
      { source: "zarr", map: map as never, catalog: catalog(layer) },
      "scalar",
    );

    expect(z.getDepthMeta().values).toEqual([0.5, 10, 100]);
    expect(z.getDepthMeta().current).toBe(0.5);
  });

  it("returns negative vertical values closest to zero first", async () => {
    const map = new FakeMap();
    vi.mocked(ZarrSource.prototype.getVerticalDimension).mockReturnValue({
      name: "depth",
      label: "depth",
      units: "m",
      values: [-100, -0.5, -10],
    });
    const layer = scalarLayer();
    const z = await createZartigl(
      { source: "zarr", map: map as never, catalog: catalog(layer) },
      "scalar",
    );

    expect(z.getDepthMeta().values).toEqual([-0.5, -10, -100]);
    expect(z.getDepthMeta().current).toBe(-0.5);
  });

  it("requests vertical metadata for the active variable and hides absent dimensions", async () => {
    const vertical = vi.mocked(ZarrSource.prototype.getVerticalDimension);
    vertical.mockReturnValue(undefined);
    const map = new FakeMap();
    const z = await createZartigl(
      { source: "zarr", map: map as never, catalog: catalog(scalarLayer()) },
      "scalar",
    );

    expect(vertical).toHaveBeenCalledWith("temperature");
    expect(z.getDepthMeta().values).toEqual([]);
    expect(z.getDepthMeta().current).toBeUndefined();
  });

  it("forwards atomic time/depth changes to the active layer", async () => {
    const spy = vi.spyOn(CatalogRenderLayer.prototype, "setTimeAndDepth");
    const map = new FakeMap();
    const z = await createZartigl(
      { source: "zarr", map: map as never, catalog: catalog() },
      "scalar",
    );
    await z.update({ time: 4_000, depth: 20 });

    expect(z.getTimeMeta().current).toBe(4_000);
    expect(z.getDepthMeta().current).toBe(20);
    expect(spy).toHaveBeenCalledWith(4_000, 20);
  });

  it("limits time-series and depth-profile queries", async () => {
    const timeSpy = vi
      .spyOn(ZarrSource.prototype, "sampleTimeSeries")
      .mockResolvedValue({ longitude: 0, latitude: 0, points: [] });
    const depthSpy = vi
      .spyOn(ZarrSource.prototype, "sampleVerticalProfile")
      .mockResolvedValue({ longitude: 0, latitude: 0, points: [] });
    const map = new FakeMap();
    const z = await createZartigl(
      { source: "zarr", map: map as never, catalog: catalog() },
      "scalar",
    );
    await z.queryTimeSeries({ longitude: 1, latitude: 2, maxPoints: 3 });
    await z.queryDepthProfile({ longitude: 1, latitude: 2, maxDepths: 2 });

    expect(timeSpy).toHaveBeenCalledWith(
      expect.objectContaining({ stride: 4 }),
    );
    expect(depthSpy).toHaveBeenCalledWith(
      expect.objectContaining({ maxDepths: 2 }),
    );
  });

  it("filters absolute time ranges and constrains point-series queries", async () => {
    const timeSpy = vi
      .spyOn(ZarrSource.prototype, "sampleTimeSeries")
      .mockResolvedValue({ longitude: 0, latitude: 0, points: [] });
    const map = new FakeMap();
    const z = await createZartigl(
      {
        source: "zarr",
        map: map as never,
        catalog: catalog(),
        timeRange: { start: 2_500, end: 7_500 },
      },
      "scalar",
    );
    expect(z.getTimeMeta()).toMatchObject({
      min: 3_000,
      max: 7_000,
      size: 5,
      values: [3_000, 4_000, 5_000, 6_000, 7_000],
      granularity: "second",
    });

    await z.update({ time: 9_000 });
    expect(z.getTimeMeta().current).toBe(7_000);
    await z.queryTimeSeries({ longitude: 1, latitude: 2, maxPoints: 2 });
    expect(timeSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        timeStartIndex: 3,
        timeEndIndex: 7,
        stride: 3,
      }),
    );
  });

  it("applies, clears, and rolls back dynamic time ranges", async () => {
    const setRange = vi.spyOn(CatalogRenderLayer.prototype, "setTimeRange");
    const setTime = vi.spyOn(CatalogRenderLayer.prototype, "setTime");
    const z = await createZartigl(
      { source: "zarr", map: new FakeMap() as never, catalog: catalog() },
      "scalar",
    );
    await z.update({ time: 8_000 });

    await z.update({ timeRange: { start: 2_500, end: 6_500 } });
    expect(z.getTimeMeta()).toMatchObject({
      min: 3_000,
      max: 6_000,
      current: 6_000,
      values: [3_000, 4_000, 5_000, 6_000],
    });
    expect(z.getTimeMeta({ full: true })).toMatchObject({
      min: 0,
      max: 9_000,
      size: 10,
    });
    expect(setRange).toHaveBeenLastCalledWith([3_000, 6_000]);
    expect(setTime).toHaveBeenLastCalledWith(6_000);

    await expect(
      z.update({ timeRange: { start: 20_000, end: 30_000 } }),
    ).rejects.toThrow(/available timestamps/);
    expect(z.getTimeMeta()).toMatchObject({
      min: 3_000,
      max: 6_000,
      current: 6_000,
    });

    await z.update({ timeRange: null });
    expect(z.getTimeMeta()).toMatchObject({ min: 0, max: 9_000, size: 10 });
  });

  it("uses nested GeoVideo defaults and forwards runtime playback changes", async () => {
    const layer = scalarLayer({
      id: GEO_ENTRY_ID,
      zarrId: GEO_ZARR_ID,
      derived: {
        geoVideos: [
          {
            id: GEO_VIDEO_ID,
            manifestUrl: "https://example.test/manifest.json",
          },
        ],
      },
    });
    const manifest = {
      schemaVersion: 3,
      id: GEO_VIDEO_ID,
      type: "geovideo",
      projection: "equirectangular",
      bounds: [-180, -90, 180, 90],
      media: {
        url: "video.mp4",
        mimeType: "video/mp4",
        width: 16,
        height: 8,
        fps: 1,
        durationSeconds: 2,
        codec: "h264",
      },
      encoding: {
        kind: "scalar-luma",
        bits: 8,
        codeMin: 8,
        codeMax: 247,
        valueMin: 0,
        valueMax: 1,
        transfer: "linear",
        colorSpace: "bt709",
        colorRange: "limited",
      },
      mask: {
        kind: "static-validity",
        url: "mask.png",
        mimeType: "image/png",
        width: 16,
        height: 8,
        threshold: 0.5,
      },
      timeline: { kind: "snapshot-loop", date: "2026-01-01T00:00:00Z" },
      provenance: {
        catalogEntryId: GEO_ENTRY_ID,
        inputSourceId: GEO_ZARR_ID,
        variables: ["temperature"],
        generatedAt: "2026-01-01T00:00:00Z",
      },
      style: { palette: "balance", colorDomain: [0, 1], unit: "K" },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: true, json: async () => manifest }),
    );
    const map = new FakeMap();
    const z = await createZartigl(
      {
        map: map as never,
        catalog: catalog(layer),
        source: "geovideo",
        geoVideo: { autoplay: false, loop: false, playbackRate: 5 },
      },
      GEO_ENTRY_ID,
    );

    const arco = map.getLayer("zartigl") as unknown as {
      options: {
        geoVideoAutoplay: boolean;
        geoVideoLoop: boolean;
        geoVideoPlaybackRate: number;
      };
    };
    expect(arco.options).toMatchObject({
      geoVideoAutoplay: false,
      geoVideoLoop: false,
      geoVideoPlaybackRate: 5,
    });
    expect(z.getTimeMeta()).toMatchObject({
      timelineKind: "snapshot-loop",
      size: 1,
    });
    const loop = vi.spyOn(CatalogRenderLayer.prototype, "setLoop");
    const rate = vi.spyOn(CatalogRenderLayer.prototype, "setPlaybackRate");
    await z.update({ geoVideo: { loop: true } });
    await z.update({ geoVideo: { playbackRate: 2 } });
    expect(loop).toHaveBeenCalledWith(true);
    expect(rate).toHaveBeenCalledWith(2);
    vi.unstubAllGlobals();
  });

  it("retains a time requested while GeoVideo metadata is loading", async () => {
    const layer = scalarLayer({
      id: GEO_ENTRY_ID,
      zarrId: GEO_ZARR_ID,
      derived: {
        geoVideos: [
          {
            id: GEO_VIDEO_ID,
            manifestUrl: "https://example.test/manifest.json",
          },
        ],
      },
    });
    const start = Date.parse("2026-01-01T00:00:00Z");
    const end = Date.parse("2026-03-01T00:00:00Z");
    const requested = start + (end - start) / 2;
    const manifest = {
      schemaVersion: 3,
      id: GEO_VIDEO_ID,
      type: "geovideo",
      projection: "equirectangular",
      bounds: [-180, -90, 180, 90],
      media: {
        url: "video.mp4",
        mimeType: "video/mp4",
        width: 16,
        height: 8,
        fps: 1,
        durationSeconds: 3,
        codec: "h264",
      },
      encoding: {
        kind: "scalar-luma",
        bits: 8,
        codeMin: 8,
        codeMax: 247,
        valueMin: 0,
        valueMax: 1,
        transfer: "linear",
        colorSpace: "bt709",
        colorRange: "limited",
      },
      mask: {
        kind: "static-validity",
        url: "mask.png",
        mimeType: "image/png",
        width: 16,
        height: 8,
        threshold: 0.5,
      },
      timeline: {
        kind: "range",
        dateStart: new Date(start).toISOString(),
        dateEnd: new Date(end).toISOString(),
        interpolation: "linear",
      },
      provenance: {
        catalogEntryId: GEO_ENTRY_ID,
        inputSourceId: GEO_ZARR_ID,
        variables: ["temperature"],
        generatedAt: "2026-01-01T00:00:00Z",
      },
      style: { palette: "balance", colorDomain: [0, 1], unit: "K" },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => manifest,
      }),
    );
    const map = new FakeMap();
    map.ready = false;
    const z = new Zartigl({
      map: map as never,
      catalog: catalog(layer),
      layer: GEO_ENTRY_ID,
      source: "geovideo",
      time: requested,
    });
    await z.init();

    expect(z.getTimeMeta().current).toBe(requested);
    vi.unstubAllGlobals();
  });

  it("supports trailing calendar ranges and infers monthly precision", async () => {
    const values = [
      "2026-01-01T00:00:00Z",
      "2026-02-01T00:00:00Z",
      "2026-03-01T00:00:00Z",
      "2026-04-01T00:00:00Z",
    ].map((value) => new Date(value).getTime());
    vi.mocked(ZarrSource.prototype.getTimeDimension).mockReturnValue({
      min: values[0],
      max: values[values.length - 1],
      size: values.length,
      units: "milliseconds since 1970-01-01T00:00:00Z",
      values,
    });
    const z = await createZartigl(
      {
        source: "zarr",
        map: new FakeMap() as never,
        catalog: catalog(),
        timeRange: { trailing: "P1M" },
      },
      "scalar",
    );

    expect(z.getTimeMeta()).toMatchObject({
      values: values.slice(2),
      granularity: "month",
    });
  });

  it("rejects invalid and empty time ranges", async () => {
    const invalid = new Zartigl({
      source: "zarr",
      map: new FakeMap() as never,
      catalog: catalog(),
      layer: "scalar",
      timeRange: { trailing: "P0D" },
    });
    await expect(invalid.init()).rejects.toThrow(/positive/);

    const empty = new Zartigl({
      source: "zarr",
      map: new FakeMap() as never,
      catalog: catalog(),
      layer: "scalar",
      timeRange: { start: 20_000, end: 30_000 },
    });
    await expect(empty.init()).rejects.toThrow(/available timestamps/);
  });

  it("lets the latest concurrent layer update win without leaking staged state", async () => {
    const first = scalarLayer();
    const second = scalarLayer({ id: "second" });
    const third = scalarLayer({ id: "third" });
    const z = await createZartigl(
      {
        source: "zarr",
        map: new FakeMap() as never,
        catalog: {
          schemaVersion: 2,
          defaultLocale: "en",
          layers: [first, second, third],
        },
      },
      "scalar",
    );
    let releaseSecond!: () => void;
    vi.mocked(ZarrSource.prototype.init).mockClear();
    vi.mocked(ZarrSource.prototype.init)
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            releaseSecond = resolve;
          }),
      )
      .mockResolvedValueOnce();

    const superseded = z.update({
      layer: "second",
      source: "zarr",
      settings: { opacity: 0.2 },
    });
    await Promise.resolve();
    await z.update({
      layer: "third",
      source: "zarr",
      settings: { opacity: 0.8 },
    });
    releaseSecond();

    await expect(superseded).rejects.toMatchObject({ name: "AbortError" });
    expect(z.getDebugInfo()).toMatchObject({
      catalogEntry: { id: "third" },
      settings: { opacity: 0.8 },
    });
  });

  it("loads a replacement source with its replacement time range", async () => {
    const firstValues = [0, 1_000, 2_000];
    const secondValues = [10_000, 11_000, 12_000];
    const base = scalarLayer();
    const firstSource = base.sources.find((source) => source.type === "zarr")!;
    const secondSource = {
      ...firstSource,
      id: "second-zarr",
      endpoints: {
        ...firstSource.endpoints,
        field: "https://example.test/second.zarr",
      },
    };
    const layer = {
      ...base,
      sources: [firstSource, secondSource],
    } as CatalogEntry;
    vi.mocked(ZarrSource.prototype.getTimeDimension)
      .mockReturnValueOnce({
        min: firstValues[0],
        max: firstValues[2],
        size: firstValues.length,
        units: "milliseconds since 1970-01-01T00:00:00Z",
        values: firstValues,
      })
      .mockReturnValueOnce({
        min: secondValues[0],
        max: secondValues[2],
        size: secondValues.length,
        units: "milliseconds since 1970-01-01T00:00:00Z",
        values: secondValues,
      });
    const z = await createZartigl(
      {
        source: firstSource.id,
        map: new FakeMap() as never,
        catalog: catalog(layer),
        timeRange: { start: 0, end: 2_000 },
      },
      layer.id,
    );

    await z.update({
      source: secondSource.id,
      timeRange: { start: 10_000, end: 12_000 },
    });

    expect(z.getSource()?.id).toBe(secondSource.id);
    expect(z.getTimeMeta()).toMatchObject({
      min: 10_000,
      max: 12_000,
      values: secondValues,
    });
  });

  it("preserves mutations queued during a layer metadata load", async () => {
    const first = scalarLayer();
    const second = scalarLayer({
      id: "second",
      stores: { field: { url: "https://example.test/second.zarr" } },
    });
    const z = await createZartigl(
      {
        source: "zarr",
        map: new FakeMap() as never,
        catalog: {
          schemaVersion: 2,
          defaultLocale: "en",
          layers: [first, second],
        },
      },
      first.id,
    );
    let releaseMetadata!: () => void;
    vi.mocked(ZarrSource.prototype.init).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseMetadata = resolve;
        }),
    );

    const select = z.update({
      layer: second.id,
      source: "zarr",
      settings: { opacity: 0.2 },
    });
    await Promise.resolve();
    const settings = z.update({ settings: { opacity: 0.8 } });
    const time = z.update({ time: 4_000 });
    const depth = z.update({ depth: 20 });
    const visibility = z.update({ visible: false });
    releaseMetadata();
    await Promise.all([select, settings, time, depth, visibility]);

    expect(z.getDebugInfo()).toMatchObject({
      catalogEntry: { id: second.id },
      settings: { opacity: 0.8 },
      time: 4_000,
      depth: 20,
      visible: false,
    });
  });

  it("preserves the active layer when candidate metadata loading fails", async () => {
    const first = scalarLayer();
    const second = {
      ...scalarLayer(),
      id: "second",
      sources: scalarLayer().sources.map((source) =>
        source.type === "zarr"
          ? {
              ...source,
              endpoints: {
                ...source.endpoints,
                field: "https://example.test/second.zarr",
              },
            }
          : source,
      ),
    } as CatalogEntry;
    const map = new FakeMap();
    const z = new Zartigl({
      source: "zarr",
      map: map as never,
      catalog: {
        schemaVersion: 2,
        defaultLocale: "en",
        layers: [first, second],
      },
      layer: "scalar",
    });
    const errors: Error[] = [];
    z.on("error", (error) => errors.push(error));

    await z.init();
    const active = map.getLayer("zartigl");
    vi.mocked(ZarrSource.prototype.init).mockRejectedValueOnce(
      new Error("metadata unavailable"),
    );

    await expect(z.update({ layer: "second", source: "zarr" })).rejects.toThrow(
      "metadata unavailable",
    );
    expect(map.getLayer("zartigl")).toBe(active);
    expect(z.getTimeMeta().current).toBe(9_000);
    expect(errors[errors.length - 1]?.message).toBe("metadata unavailable");
  });
});
