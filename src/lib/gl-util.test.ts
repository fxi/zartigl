import { describe, expect, it, vi } from "vitest";
import {
  alphaFadeAt,
  createColorRampTexture,
  createTexture,
  detectStateTextureFormat,
  getPalettes,
  getWebGLRendererInfo,
  rampBytes,
  rampCss,
  resolveColorRamp,
} from "./gl-util";

const KNOWN_TAGS = [
  // kind
  "sequential",
  "diverging",
  "cyclic",
  "rainbow",
  "isoluminant",
  "monochrome",
  "perceptual",
  "colorblind",
  "alpha",
  // family
  "cet",
  // use
  "temperature",
  "salinity",
  "irradiance",
  "depth",
  "biology",
  "hypoxia",
  "velocity",
  "direction",
  "particles",
  "log",
  "deprecated",
];

const STABLE_IDS = [
  "thermal",
  "thermal-alt",
  "haline",
  "viridis",
  "rdylbu",
  "balance",
  "heat",
  "heat-alert",
  "cyclic",
  "mono-black",
  "turbo",
  "cet-fire",
  "cet-coolwarm",
  "cet-rainbow",
];

/** Google's Turbo polynomial, the source the generated ramp approximates. */
function turboPolynomial(x: number): number[] {
  const poly = (c: number[]) =>
    Math.round(
      Math.min(
        1,
        Math.max(
          0,
          c.reduceRight((v, k) => v * x + k, 0),
        ),
      ) * 255,
    );
  return [
    poly([
      0.13572138, 4.6153926, -42.66032258, 132.13108234, -152.94239396,
      59.28637943,
    ]),
    poly([
      0.09140261, 2.19418839, 4.84296658, -14.18503333, 4.27729857, 2.82956604,
    ]),
    poly([
      0.1066733, 12.64194608, -60.58204836, 110.36276771, -89.90310912,
      27.34824973,
    ]),
  ];
}

type FakeGlOptions = {
  extensions?: string[];
  framebufferStatus?: number;
};

function makeFakeGl(options: FakeGlOptions = {}) {
  const extensions = new Set(options.extensions ?? []);
  const debugInfo = {
    UNMASKED_VENDOR_WEBGL: 0x9245,
    UNMASKED_RENDERER_WEBGL: 0x9246,
  };
  return {
    RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401,
    FLOAT: 0x1406,
    HALF_FLOAT: 0x140b,
    RGBA32F: 0x8814,
    RGBA16F: 0x881a,
    NEAREST: 0x2600,
    TEXTURE_2D: 0x0de1,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    CLAMP_TO_EDGE: 0x812f,
    FRAMEBUFFER: 0x8d40,
    COLOR_ATTACHMENT0: 0x8ce0,
    FRAMEBUFFER_COMPLETE: 0x8cd5,
    TEXTURE_BINDING_2D: 0x8069,
    FRAMEBUFFER_BINDING: 0x8ca6,
    VENDOR: 0x1f00,
    RENDERER: 0x1f01,
    VERSION: 0x1f02,
    createTexture: vi.fn(() => ({ kind: "texture" })),
    bindTexture: vi.fn(),
    texParameteri: vi.fn(),
    texImage2D: vi.fn(),
    createFramebuffer: vi.fn(() => ({ kind: "framebuffer" })),
    bindFramebuffer: vi.fn(),
    framebufferTexture2D: vi.fn(),
    checkFramebufferStatus: vi.fn(() => options.framebufferStatus ?? 0x8cd5),
    deleteFramebuffer: vi.fn(),
    deleteTexture: vi.fn(),
    getExtension: vi.fn((name: string) => {
      if (name === "WEBGL_debug_renderer_info") {
        return debugInfo;
      }
      return extensions.has(name) ? {} : null;
    }),
    getParameter: vi.fn((key: number) => {
      if (key === 0x1f00) {
        return "Google Inc.";
      }
      if (key === 0x1f01) {
        return "WebKit WebGL";
      }
      if (key === 0x1f02) {
        return "WebGL 2.0";
      }
      if (key === debugInfo.UNMASKED_VENDOR_WEBGL) {
        return "Google Inc. (Intel)";
      }
      if (key === debugInfo.UNMASKED_RENDERER_WEBGL) {
        return "ANGLE (Intel, D3D11)";
      }
      return null;
    }),
  };
}

describe("WebGL utility helpers", () => {
  it("creates RGBA8/UNSIGNED_BYTE textures", () => {
    const gl = makeFakeGl();
    const data = new Uint8Array(16);

    createTexture(
      gl as unknown as WebGL2RenderingContext,
      gl.NEAREST,
      data,
      2,
      2,
    );

    expect(gl.texImage2D).toHaveBeenCalledWith(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      2,
      2,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      data,
    );
  });

  it("reports masked and unmasked renderer information when available", () => {
    const gl = makeFakeGl();

    expect(
      getWebGLRendererInfo(gl as unknown as WebGL2RenderingContext),
    ).toEqual({
      vendor: "Google Inc.",
      renderer: "WebKit WebGL",
      unmaskedVendor: "Google Inc. (Intel)",
      unmaskedRenderer: "ANGLE (Intel, D3D11)",
      version: "WebGL 2.0",
    });
  });

  it("reports fragment shader precision, which mobile GPUs lower for mediump", () => {
    const gl = Object.assign(makeFakeGl(), {
      FRAGMENT_SHADER: 0x8b30,
      MEDIUM_FLOAT: 0x8df1,
      HIGH_FLOAT: 0x8df2,
      MEDIUM_INT: 0x8df4,
      HIGH_INT: 0x8df5,
      // Mali-G715 values: fp16 mantissa, 16-bit ints.
      getShaderPrecisionFormat: vi.fn(
        (_shader: number, type: number) =>
          ({
            0x8df1: { rangeMin: 15, rangeMax: 15, precision: 10 },
            0x8df2: { rangeMin: 127, rangeMax: 127, precision: 23 },
            0x8df4: { rangeMin: 15, rangeMax: 15, precision: 0 },
            0x8df5: { rangeMin: 31, rangeMax: 30, precision: 0 },
          })[type] ?? null,
      ),
    });

    expect(
      getWebGLRendererInfo(gl as unknown as WebGL2RenderingContext)
        .fragmentPrecision,
    ).toEqual({
      mediumpFloat: 10,
      mediumpInt: 15,
      highpFloat: 23,
      highpInt: 30,
    });
  });

  it("uses RGBA8 packed state when float render extensions are missing", () => {
    const gl = makeFakeGl();

    expect(
      detectStateTextureFormat(gl as unknown as WebGL2RenderingContext),
    ).toEqual({
      kind: "rgba8-packed",
      internalFormat: gl.RGBA,
      type: gl.UNSIGNED_BYTE,
    });
    expect(gl.checkFramebufferStatus).not.toHaveBeenCalled();
  });

  it("uses float32 state when float rendering is framebuffer-complete", () => {
    const gl = makeFakeGl({ extensions: ["EXT_color_buffer_float"] });

    expect(
      detectStateTextureFormat(gl as unknown as WebGL2RenderingContext),
    ).toEqual({
      kind: "float32",
      internalFormat: gl.RGBA32F,
      type: gl.FLOAT,
    });
    expect(gl.checkFramebufferStatus).toHaveBeenCalledWith(gl.FRAMEBUFFER);
  });

  it("uses half-float state when only half-float rendering is available", () => {
    const gl = makeFakeGl({ extensions: ["EXT_color_buffer_half_float"] });

    expect(
      detectStateTextureFormat(gl as unknown as WebGL2RenderingContext),
    ).toEqual({
      kind: "float16",
      internalFormat: gl.RGBA16F,
      type: gl.HALF_FLOAT,
    });
    expect(gl.checkFramebufferStatus).toHaveBeenCalledWith(gl.FRAMEBUFFER);
  });

  it("falls back to RGBA8 when advertised float rendering is framebuffer-incomplete", () => {
    const gl = makeFakeGl({
      extensions: ["EXT_color_buffer_float"],
      framebufferStatus: 0x8cd6,
    });

    expect(
      detectStateTextureFormat(gl as unknown as WebGL2RenderingContext),
    ).toEqual({
      kind: "rgba8-packed",
      internalFormat: gl.RGBA,
      type: gl.UNSIGNED_BYTE,
    });
    expect(gl.checkFramebufferStatus).toHaveBeenCalledWith(gl.FRAMEBUFFER);
  });

  it("exposes monochrome palettes for particle-only visibility", () => {
    const palettes = getPalettes();

    expect(palettes.map((palette) => palette.id)).toEqual(
      expect.arrayContaining(["mono-black", "mono-white", "mono-pink"]),
    );
    expect(resolveColorRamp("mono-black")).toEqual({
      0: "#000000",
      1: "#000000",
    });
    expect(resolveColorRamp("mono-white")).toEqual({
      0: "#ffffff",
      1: "#ffffff",
    });
    expect(resolveColorRamp("mono-pink")).toEqual({
      0: "#ff2aa1",
      1: "#ff2aa1",
    });
  });

  it("keeps transparent stops of alpha palettes", () => {
    const ramp = resolveColorRamp("heat-alert");
    expect(ramp[0]).toBe("#fde72500");
    expect(ramp[1]).toBe("#3a0007");
  });

  it("hides deprecated palettes from pickers but still resolves them", () => {
    const ids = getPalettes().map((palette) => palette.id);
    expect(ids).toContain("heat");
    expect(ids).not.toContain("heat-alert");
    expect(
      getPalettes({ includeDeprecated: true }).map((palette) => palette.id),
    ).toContain("heat-alert");
  });

  it("fades the ends of a ramp with the chosen curve", () => {
    const fade = { low: 0.5, high: 0.25 };
    expect(alphaFadeAt(0, fade)).toBe(0);
    expect(alphaFadeAt(0.25, fade)).toBeCloseTo(0.5);
    expect(alphaFadeAt(0.6, fade)).toBe(1);
    expect(alphaFadeAt(0.875, fade)).toBeCloseTo(0.5);
    expect(alphaFadeAt(1, fade)).toBe(0);
    // log rises fast, exp stays faint longer, both inverse of each other.
    expect(alphaFadeAt(0.25, { ...fade, curve: "log" })).toBeCloseTo(
      Math.log10(5.5),
    );
    expect(alphaFadeAt(0.25, { ...fade, curve: "exp" })).toBeCloseTo(
      (10 ** 0.5 - 1) / 9,
    );
    // Overlapping fades: the stricter end wins.
    expect(alphaFadeAt(0.5, { low: 1, high: 1 })).toBeCloseTo(0.5);
  });

  it("multiplies the fade into the ramp alpha, after reversing", () => {
    const ramp = resolveColorRamp(["#000000", "#ffffff"], {
      reverse: true,
      alphaFade: { low: 0.5 },
    });
    expect(ramp[0]).toBe("#ffffff00");
    expect(ramp[0.25]).toBe("#bfbfbf80");
    expect(ramp[1]).toBe("#000000ff");
    // Existing palette alpha is kept and multiplied.
    expect(
      resolveColorRamp(["#ff000080", "#ff000080"], {
        alphaFade: { high: 1 },
      })[0],
    ).toBe("#ff000080");
    // No fade, no resampling.
    expect(resolveColorRamp("heat", { alphaFade: { low: 0 } })).toEqual(
      resolveColorRamp("heat"),
    );
  });

  it("keeps every palette well formed, tagged and under a stable id", () => {
    const palettes = getPalettes({ includeDeprecated: true });
    for (const palette of palettes) {
      expect(palette.colors.length, palette.id).toBeGreaterThanOrEqual(2);
      for (const color of palette.colors) {
        expect(color, palette.id).toMatch(/^#([0-9a-f]{6}|[0-9a-f]{8})$/i);
      }
      for (const tag of palette.tags) {
        expect(KNOWN_TAGS, `${palette.id}: ${tag}`).toContain(tag);
      }
    }
    // Saved styles, share links and story views reference these ids.
    expect(palettes.map((palette) => palette.id)).toEqual(
      expect.arrayContaining(STABLE_IDS),
    );
  });

  it("filters palettes on tags", () => {
    const diverging = getPalettes({ tags: ["diverging", "cet"] });
    expect(diverging.length).toBeGreaterThan(0);
    expect(
      diverging.every(
        (p) => p.tags.includes("diverging") && p.tags.includes("cet"),
      ),
    ).toBe(true);
    const ids = getPalettes({ excludeTags: ["cyclic", "monochrome"] }).map(
      (p) => p.id,
    );
    expect(ids).toContain("turbo");
    expect(ids).not.toContain("cyclic");
    expect(ids).not.toContain("mono-black");
    expect(ids).not.toContain("heat-alert");
    expect(getPalettes({ tags: ["cet"] })[0].source).toMatch(/colorcet/);
  });

  it("bakes ramp bytes as the color ramp texture draws them", () => {
    const bytes = rampBytes(["#000000", "#ff000080"], { size: 3 });
    expect([...bytes]).toEqual([0, 0, 0, 255, 128, 0, 0, 192, 255, 0, 0, 128]);
    expect([
      ...rampBytes(["#000", "#fff"], { reverse: true, size: 2 }),
    ]).toEqual([255, 255, 255, 255, 0, 0, 0, 255]);
    // Unsorted stop maps are sorted before interpolating.
    expect([...rampBytes({ 1: "#ffffff", 0: "#000000" }, { size: 3 })]).toEqual(
      [0, 0, 0, 255, 128, 128, 128, 255, 255, 255, 255, 255],
    );
    expect(rampBytes("thermal")).toHaveLength(256 * 4);
  });

  it("reproduces turbo from its polynomial", () => {
    const bytes = rampBytes("turbo");
    for (const t of [0, 0.1, 0.33, 0.5, 0.77, 1]) {
      const i = Math.round(t * 255);
      const expected = turboPolynomial(i / 255);
      for (let c = 0; c < 3; c++) {
        expect(Math.abs(bytes[i * 4 + c] - expected[c])).toBeLessThanOrEqual(4);
      }
    }
  });

  it("writes a ramp as a css gradient with sorted stops", () => {
    expect(rampCss({ 1: "#fff", 0: "#000", 0.5: "#888" })).toBe(
      "linear-gradient(to right, #000 0%, #888 50%, #fff 100%)",
    );
    expect(
      rampCss(["#000", "#fff"], { reverse: true, direction: "to top" }),
    ).toBe("linear-gradient(to top, #fff 0%, #000 100%)");
  });

  it("uploads the baked ramp as a 256 × 1 texture", () => {
    const gl = makeFakeGl();
    createColorRampTexture(gl as unknown as WebGL2RenderingContext, "heat");
    const call = gl.texImage2D.mock.calls[0];
    expect(call.slice(3, 6)).toEqual([256, 1, 0]);
    expect(call[8]).toEqual(rampBytes("heat"));
  });

  it("reverses palettes, hex lists and stop maps alike", () => {
    expect(resolveColorRamp("heat", { reverse: true })[0]).toBe("#3a0007");
    expect(resolveColorRamp(["#000", "#fff"], { reverse: true })).toEqual({
      0: "#fff",
      1: "#000",
    });
    expect(
      resolveColorRamp(
        { 0: "#000", 0.25: "#888", 1: "#fff" },
        { reverse: true },
      ),
    ).toEqual({ 1: "#000", 0.75: "#888", 0: "#fff" });
  });
});
