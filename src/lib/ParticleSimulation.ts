import {
  VELOCITY_PAIR_UNIFORMS,
  setVelocityPairUniforms,
  type VelocityTexturePair,
} from "./velocity-pair";
import {
  createProgram,
  createTexture,
  createTextureFormat,
  detectStateTextureFormat,
  createFramebuffer,
  createQuadBuffer,
  createColorRampTexture,
  bindTexture,
  getWebGLRendererInfo,
  rgba8StateTextureFormat,
  setGlobeTransition,
  FULL_GLOBE,
  type GlobeTransition,
  type StateTextureFormat,
  type WebGLRendererInfo,
} from "./gl-util";

import quadVert from "./shaders/quad.vert.glsl";
import updateFrag from "./shaders/update.frag.glsl";
import drawVert from "./shaders/draw.vert.glsl";
import drawFrag from "./shaders/draw.frag.glsl";
import fadeFrag from "./shaders/fade.frag.glsl";
import compositeFrag from "./shaders/composite.frag.glsl";
import glowFrag from "./shaders/glow.frag.glsl";
import gridMercatorVert from "./shaders/grid_mercator.vert.glsl";
import gridFrag from "./shaders/grid.frag.glsl";
import gridGlobeVert from "./shaders/grid_globe.vert.glsl";
import gridGlobeFrag from "./shaders/grid_globe.frag.glsl";
import { TrailFade } from "./trail-fade";
import {
  COLOR_GRADE_OFF,
  colorGradeVec4,
  resolveColorGrade,
  type ColorGrade,
} from "./color-grade";
import { BACKDROP_OFF, backdropVec4, resolveBackdrop } from "./backdrop";
import { GLOW_GAIN, GLOW_SCALE } from "./glsl-chunks";
import type { BackdropStyle } from "../catalog/style";

type Vec4 = [number, number, number, number];
/** `u_solid` of a grid draw that shows the field colors. */
const NO_SOLID: Vec4 = [0, 0, 0, 0];

export type RenderMode = "raster" | "particles" | "raster+particles";
export type ParticleStateMode = "auto" | "rgba8";
export type ParticleStateKind = StateTextureFormat["kind"];

export interface ParticleSimulationDebugInfo {
  particleState: ParticleStateKind;
  particleStateMode: ParticleStateMode;
  particleStateResolution: number;
  maxParticles: number;
  activeParticles: number;
  rgba8MaxParticleZoom: number;
  rgba8ParticlesSuppressed: boolean;
  screenSize: { width: number; height: number };
  renderMode: RenderMode;
  speed: number;
  fadeOpacity: number;
  particleDensity: number;
  opacity: number;
  logScale: boolean;
  vibrance: number;
  colorGrade: ColorGrade;
  backdrop: BackdropStyle;
  glow: number;
  scalarMode: boolean;
  devicePixelRatio?: number;
  webgl: WebGLRendererInfo | null;
}

/**
 * State texture is always allocated at this fixed resolution.
 * MAX_PARTICLES = 512 * 512 = 262144.
 * The active draw count varies with canvas size and density — no reallocation.
 */
const MAX_PARTICLE_STATE_RES = 512;
const MAX_PARTICLES = MAX_PARTICLE_STATE_RES * MAX_PARTICLE_STATE_RES;
const RASTER_GRID_LON_SEGMENTS = 128;
const RASTER_GRID_LAT_SEGMENTS = 64;

/**
 * Transient drop-rate boost that accelerates uniform respawn after a camera
 * change (zoom/pan), so the previous viewport's particle cluster disperses
 * smoothly instead of lingering ~2s. Driven by per-frame viewport-bounds change;
 * decays back to the configured dropRate once the camera settles.
 */
const REDISTRIB_GAIN = 1.0; // boost per unit per-frame bounds change
const REDISTRIB_DECAY = 0.92; // per-frame decay (boost outlives the gesture ~0.5–1s)
const REDISTRIB_MAX_DROP = 0.1; // ceiling on effective drop rate during the transition

// Particle velocity sampling stays bilinear for smooth motion, but the alpha
// mask marks valid data. Near hard no-data edges, bilinear alpha becomes
// fractional and can create visible fringe trails unless particles reject it.
const PARTICLE_VALID_THRESHOLD = 0.98;

function float32ToFloat16(value: number): number {
  if (Number.isNaN(value)) {
    return 0x7e00;
  }
  if (value === Infinity) {
    return 0x7c00;
  }
  if (value === -Infinity) {
    return 0xfc00;
  }

  const sign = value < 0 ? 0x8000 : 0;
  const abs = Math.abs(value);
  if (abs === 0) {
    return sign;
  }
  if (abs >= 65504) {
    return sign | 0x7bff;
  }
  if (abs < 0.00006103515625) {
    return sign | Math.round(abs / 0.000000059604644775390625);
  }

  const exponent = Math.floor(Math.log2(abs));
  const mantissa = abs / 2 ** exponent - 1;
  return sign | ((exponent + 15) << 10) | Math.round(mantissa * 1024);
}

export interface SimulationParams {
  /** Particles per screen pixel. Active count = clamp(w * h * density, 1, MAX). */
  particleDensity: number;
  /** Max pixels/frame for the fastest current. Constant visual speed at any zoom. */
  speed: number;
  fadeOpacity: number;
  dropRate: number;
  dropRateBump: number;
  colorRamp?: Record<number, string>;
  opacity: number;
  logScale: boolean;
  vibrance: number;
  /** Grade of the trail composite; off by default. */
  colorGrade: ColorGrade;
  /** Solid color under the trails, on valid cells; off by default. */
  backdrop: BackdropStyle;
  /** Halo of the trails' color, [0, 1]; 0 (default) skips its pass. */
  glow: number;
  scalarMode: boolean;
  particleState: ParticleStateMode;
  rgba8MaxParticleZoom: number;
}

const DEFAULTS: SimulationParams = {
  particleDensity: 0.05,
  speed: 1.0,
  fadeOpacity: 0.996,
  dropRate: 0.003,
  dropRateBump: 0.01,
  opacity: 1.0,
  logScale: false,
  vibrance: 0.0,
  colorGrade: COLOR_GRADE_OFF,
  backdrop: BACKDROP_OFF,
  glow: 0,
  scalarMode: false,
  particleState: "auto",
  rgba8MaxParticleZoom: 4,
};

export class ParticleSimulation {
  private gl!: WebGL2RenderingContext;
  private params: SimulationParams;

  // Programs
  private updateProgram!: WebGLProgram;
  private drawProgram!: WebGLProgram;
  private fadeProgram!: WebGLProgram;
  private compositeProgram!: WebGLProgram;
  private glowProgram!: WebGLProgram;
  private gridProgram!: WebGLProgram;
  private gridGlobeProgram!: WebGLProgram;

  // Particle state ping-pong — fixed MAX size, never reallocated
  private particleStateTextures!: [WebGLTexture, WebGLTexture];
  private particleFramebuffers!: [WebGLFramebuffer, WebGLFramebuffer];
  private particleIndexBuffer!: WebGLBuffer;
  private particleIsCurrBuffer!: WebGLBuffer;

  /** Active draw count — changes with canvas size / density, no realloc. */
  private numParticles = 0;

  // Smooth redistribution after camera changes (see REDISTRIB_* constants).
  private prevBounds: {
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
  } | null = null;
  private redistributionBoost = 0;
  /** Advection counter seeding the update shader random streams. */
  private frame = Math.floor(Math.random() * 2 ** 30);

  // Camera-aware trail retention, separate from the configured fade so
  // interaction never overwrites the user's setting.
  private readonly trailFade: TrailFade;

  private webglInfo: WebGLRendererInfo | null = null;
  private stateFormat!: StateTextureFormat;
  private lastRgba8ParticlesSuppressed = false;

  // Screen textures for trail rendering
  private screenTextures!: [WebGLTexture, WebGLTexture];
  private screenFramebuffers!: [WebGLFramebuffer, WebGLFramebuffer];
  private screenWidth = 0;
  private screenHeight = 0;
  // Glow texture, GLOW_SCALE× smaller than the trails; made on first use.
  private glowTexture: WebGLTexture | null = null;
  private glowFramebuffer: WebGLFramebuffer | null = null;

  // Shared geometry
  private quadBuffer!: WebGLBuffer;
  private rasterGridBuffer!: WebGLBuffer;
  private rasterGridIndexBuffer!: WebGLBuffer;
  private rasterGridIndexCount = 0;
  private colorRampTexture!: WebGLTexture;

  // Render mode
  renderMode: RenderMode = "raster+particles";

  // Uniform locations (cached)
  private updateLocs!: Record<string, WebGLUniformLocation | null>;
  private drawLocs!: Record<string, WebGLUniformLocation | null>;
  private fadeLocs!: Record<string, WebGLUniformLocation | null>;
  private compositeLocs!: Record<string, WebGLUniformLocation | null>;
  private glowLocs!: Record<string, WebGLUniformLocation | null>;
  private gridLocs!: Record<string, WebGLUniformLocation | null>;
  private gridGlobeLocs!: Record<string, WebGLUniformLocation | null>;

  constructor(params?: Partial<SimulationParams>) {
    this.params = { ...DEFAULTS, ...params };
    this.trailFade = new TrailFade(this.params.fadeOpacity);
  }

  init(gl: WebGL2RenderingContext): void {
    this.gl = gl;
    this.webglInfo = getWebGLRendererInfo(gl);
    this.stateFormat =
      this.params.particleState === "rgba8"
        ? rgba8StateTextureFormat(gl)
        : detectStateTextureFormat(gl);
    const stateDefine =
      this.stateFormat.kind !== "rgba8-packed"
        ? "#define USE_FLOAT_STATE 1\n"
        : "";

    // Compile programs
    // GLSL 300 es: defines go after the #version line.
    this.updateProgram = createProgram(
      gl,
      quadVert,
      updateFrag.replace(/^(#version[^\n]*\n)/, `$1${stateDefine}`),
    );
    this.drawProgram = createProgram(gl, stateDefine + drawVert, drawFrag);
    this.fadeProgram = createProgram(gl, quadVert, fadeFrag);
    this.compositeProgram = createProgram(gl, quadVert, compositeFrag);
    this.glowProgram = createProgram(gl, quadVert, glowFrag);
    this.gridProgram = createProgram(gl, gridMercatorVert, gridFrag);
    this.gridGlobeProgram = createProgram(gl, gridGlobeVert, gridGlobeFrag);

    // Cache uniform locations
    this.updateLocs = this.getUniforms(this.updateProgram, [
      "u_particles",
      ...VELOCITY_PAIR_UNIFORMS,
      "u_velocity",
      "u_velocity_min",
      "u_velocity_max",
      "u_speed",
      "u_world_size",
      "u_frame",
      "u_drop_rate",
      "u_drop_rate_bump",
      "u_bounds",
      "u_geo_bounds",
      "u_valid_threshold",
      "u_is_globe",
    ]);
    this.drawLocs = this.getUniforms(this.drawProgram, [
      "u_particles",
      "u_prev_particles",
      ...VELOCITY_PAIR_UNIFORMS,
      "u_velocity",
      "u_velocity_min",
      "u_velocity_max",
      "u_particles_res",
      "u_matrix",
      "u_world_size",
      "u_world_offset",
      "u_speed",
      "u_color_ramp",
      "u_geo_bounds",
      "u_particle_contrast",
      "u_opacity",
      "u_log_scale",
      "u_vibrance",
      "u_valid_threshold",
      "u_is_globe",
      "u_globe_center",
    ]);
    this.fadeLocs = this.getUniforms(this.fadeProgram, [
      "u_screen",
      "u_opacity",
    ]);
    this.compositeLocs = this.getUniforms(this.compositeProgram, [
      "u_screen",
      "u_glow_tex",
      "u_glow",
      "u_grade_on",
      "u_grade",
    ]);
    this.glowLocs = this.getUniforms(this.glowProgram, ["u_screen"]);
    this.gridLocs = this.getUniforms(this.gridProgram, [
      ...VELOCITY_PAIR_UNIFORMS,
      "u_field",
      "u_color_ramp",
      "u_matrix",
      "u_geo_bounds",
      "u_world_size",
      "u_world_offset",
      "u_field_min",
      "u_field_max",
      "u_u_min",
      "u_u_max",
      "u_v_min",
      "u_v_max",
      "u_opacity",
      "u_log_scale",
      "u_vibrance",
      "u_scalar_mode",
      "u_solid",
    ]);
    this.gridGlobeLocs = this.getUniforms(this.gridGlobeProgram, [
      ...VELOCITY_PAIR_UNIFORMS,
      "u_field",
      "u_color_ramp",
      "u_matrix",
      "u_geo_bounds",
      "u_clipping_plane",
      "u_projection_transition",
      "u_fallback_matrix",
      "u_field_min",
      "u_field_max",
      "u_u_min",
      "u_u_max",
      "u_v_min",
      "u_v_max",
      "u_opacity",
      "u_log_scale",
      "u_vibrance",
      "u_scalar_mode",
      "u_solid",
    ]);

    // Shared resources
    this.quadBuffer = createQuadBuffer(gl);
    this.initRasterGrid();
    this.colorRampTexture = createColorRampTexture(gl, this.params.colorRamp);

    // Allocate particle state at MAX size — never reallocated after this
    this.initParticleState();
  }

  private getUniforms(
    program: WebGLProgram,
    names: string[],
  ): Record<string, WebGLUniformLocation | null> {
    const result: Record<string, WebGLUniformLocation | null> = {};
    for (const name of names) {
      result[name] = this.gl.getUniformLocation(program, name);
    }
    return result;
  }

  /** Random initial particle positions, matching the active state format. */
  private makeStateData(): ArrayBufferView {
    const res = MAX_PARTICLE_STATE_RES;
    const n = res * res * 4;
    if (this.stateFormat?.kind === "float32") {
      const data = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        data[i] = Math.random();
      }
      return data;
    }
    if (this.stateFormat?.kind === "float16") {
      const data = new Uint16Array(n);
      for (let i = 0; i < n; i++) {
        data[i] = float32ToFloat16(Math.random());
      }
      return data;
    }
    const data = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      data[i] = Math.floor(Math.random() * 256);
    }
    return data;
  }

  private createStateTexture(data: ArrayBufferView): WebGLTexture {
    return createTextureFormat(
      this.gl,
      this.gl.NEAREST,
      data,
      MAX_PARTICLE_STATE_RES,
      MAX_PARTICLE_STATE_RES,
      this.stateFormat.internalFormat,
      this.stateFormat.type,
    );
  }

  private initParticleState(): void {
    const gl = this.gl;

    // Random initial positions across the full texture
    const stateData = this.makeStateData();

    const tex0 = this.createStateTexture(stateData);
    const tex1 = this.createStateTexture(stateData);
    const fb0 = createFramebuffer(gl, tex0);
    const fb1 = createFramebuffer(gl, tex1);

    this.particleStateTextures = [tex0, tex1];
    this.particleFramebuffers = [fb0, fb1];

    // Index + isCurr buffers at max capacity — draw call uses only numParticles * 2
    const indices = new Float32Array(MAX_PARTICLES * 2);
    const isCurr = new Float32Array(MAX_PARTICLES * 2);
    for (let i = 0; i < MAX_PARTICLES; i++) {
      indices[i * 2] = i;
      indices[i * 2 + 1] = i;
      isCurr[i * 2] = 0.0;
      isCurr[i * 2 + 1] = 1.0;
    }

    this.particleIndexBuffer = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.particleIndexBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, indices, gl.STATIC_DRAW);

    this.particleIsCurrBuffer = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.particleIsCurrBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, isCurr, gl.STATIC_DRAW);
  }

  private initRasterGrid(): void {
    const gl = this.gl;
    const vertices = new Float32Array(
      (RASTER_GRID_LON_SEGMENTS + 1) * (RASTER_GRID_LAT_SEGMENTS + 1) * 2,
    );
    let v = 0;
    for (let y = 0; y <= RASTER_GRID_LAT_SEGMENTS; y++) {
      for (let x = 0; x <= RASTER_GRID_LON_SEGMENTS; x++) {
        vertices[v++] = x / RASTER_GRID_LON_SEGMENTS;
        vertices[v++] = y / RASTER_GRID_LAT_SEGMENTS;
      }
    }

    const indices = new Uint16Array(
      RASTER_GRID_LON_SEGMENTS * RASTER_GRID_LAT_SEGMENTS * 6,
    );
    let i = 0;
    const rowStride = RASTER_GRID_LON_SEGMENTS + 1;
    for (let y = 0; y < RASTER_GRID_LAT_SEGMENTS; y++) {
      for (let x = 0; x < RASTER_GRID_LON_SEGMENTS; x++) {
        const a = y * rowStride + x;
        const b = a + 1;
        const c = a + rowStride;
        const d = c + 1;
        indices[i++] = a;
        indices[i++] = c;
        indices[i++] = b;
        indices[i++] = b;
        indices[i++] = c;
        indices[i++] = d;
      }
    }

    this.rasterGridBuffer = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.rasterGridBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);

    this.rasterGridIndexBuffer = gl.createBuffer()!;
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.rasterGridIndexBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
    this.rasterGridIndexCount = indices.length;
  }

  /**
   * Ensure screen textures match the current canvas size and recompute
   * the active particle count from density × canvas area.
   */
  resize(width: number, height: number): void {
    // Always recompute active count — density or canvas size may have changed
    this.numParticles = Math.max(
      1,
      Math.min(
        MAX_PARTICLES,
        Math.round(width * height * this.params.particleDensity),
      ),
    );

    if (width === this.screenWidth && height === this.screenHeight) {
      return;
    }

    const gl = this.gl;
    this.screenWidth = width;
    this.screenHeight = height;

    if (this.screenTextures) {
      gl.deleteTexture(this.screenTextures[0]);
      gl.deleteTexture(this.screenTextures[1]);
      gl.deleteFramebuffer(this.screenFramebuffers[0]);
      gl.deleteFramebuffer(this.screenFramebuffers[1]);
    }
    this.deleteGlowTarget();

    const emptyPixels = new Uint8Array(width * height * 4);
    const tex0 = createTexture(gl, gl.NEAREST, emptyPixels, width, height);
    const tex1 = createTexture(gl, gl.NEAREST, emptyPixels, width, height);
    const fb0 = createFramebuffer(gl, tex0);
    const fb1 = createFramebuffer(gl, tex1);

    this.screenTextures = [tex0, tex1];
    this.screenFramebuffers = [fb0, fb1];
  }

  /**
   * Run one simulation step: update positions, fade trails, draw particles.
   * Must be called within the MapLibre render callback.
   */
  render(
    velocityTexUnit: number,
    velocityMin: [number, number],
    velocityMax: [number, number],
    matrix: Iterable<number>,
    bounds: { minX: number; minY: number; maxX: number; maxY: number },
    worldSize: number,
    worldCopyOffsets: number[],
    geoBounds?: { west: number; south: number; east: number; north: number },
    isGlobe = false,
    globeCenter: [number, number, number] = [0, 0, 1],
    clippingPlane?: [number, number, number, number],
    velocityPair?: VelocityTexturePair,
  ): void {
    const first = { unit: velocityTexUnit, min: velocityMin, max: velocityMax };
    const pair = velocityPair ?? { a: first, b: first, mix: 0 };
    const gl = this.gl;

    if (this.screenWidth === 0 || this.screenHeight === 0) {
      return;
    }

    // Capture MapLibre's current framebuffer so we can restore it for the final blit
    const mapFramebuffer = gl.getParameter(
      gl.FRAMEBUFFER_BINDING,
    ) as WebGLFramebuffer | null;

    const suppressRgba8Particles = this.shouldSuppressRgba8Particles(worldSize);
    if (suppressRgba8Particles && !this.lastRgba8ParticlesSuppressed) {
      this.clearState();
    }
    this.lastRgba8ParticlesSuppressed = suppressRgba8Particles;

    const runParticles =
      !suppressRgba8Particles &&
      (this.renderMode === "particles" ||
        this.renderMode === "raster+particles");
    const runGrid =
      suppressRgba8Particles ||
      this.renderMode === "raster" ||
      this.renderMode === "raster+particles";
    let didParticleUpdate = false;

    // --- 1. Update pass: advance particle positions (always — keeps simulation live) ---
    // Blending MUST be off: the alpha channel encodes position data (lo byte of Y),
    // not transparency. If blend leaks in, particles snap to 1/255 grid lines.
    if (runParticles) {
      gl.disable(gl.BLEND);
      gl.useProgram(this.updateProgram);
      gl.viewport(0, 0, MAX_PARTICLE_STATE_RES, MAX_PARTICLE_STATE_RES);

      bindTexture(gl, this.particleStateTextures[0], 0);
      gl.uniform1i(this.updateLocs["u_particles"], 0);

      setVelocityPairUniforms(gl, this.updateLocs, pair);
      gl.uniform1i(this.updateLocs["u_velocity"], pair.a.unit);
      gl.uniform2f(this.updateLocs["u_velocity_min"], ...pair.a.min);
      gl.uniform2f(this.updateLocs["u_velocity_max"], ...pair.a.max);
      gl.uniform1f(this.updateLocs["u_speed"], this.params.speed);
      gl.uniform1f(this.updateLocs["u_world_size"], worldSize);
      gl.uniform1ui(this.updateLocs["u_frame"], this.frame);
      this.frame = (this.frame + 1) >>> 0;

      // Transient drop-rate boost: when the viewport changes (zoom/pan), accelerate
      // the existing uniform respawn so the old cluster disperses smoothly. Decays
      // back to the configured rate once the camera settles. No reset / no flash.
      const wNew = bounds.maxX - bounds.minX;
      if (this.prevBounds) {
        const wPrev = this.prevBounds.maxX - this.prevBounds.minX;
        const hPrev = this.prevBounds.maxY - this.prevBounds.minY;
        const eps = 1e-6;
        const cxNew = (bounds.minX + bounds.maxX) * 0.5;
        const cyNew = (bounds.minY + bounds.maxY) * 0.5;
        const cxPrev = (this.prevBounds.minX + this.prevBounds.maxX) * 0.5;
        const cyPrev = (this.prevBounds.minY + this.prevBounds.maxY) * 0.5;
        const sizeChange = Math.abs(wNew - wPrev) / Math.max(wPrev, eps);
        const panChange =
          Math.abs(cxNew - cxPrev) / Math.max(wPrev, eps) +
          Math.abs(cyNew - cyPrev) / Math.max(hPrev, eps);
        const delta = Math.min(1, sizeChange + panChange);
        this.redistributionBoost = Math.max(
          this.redistributionBoost * REDISTRIB_DECAY,
          delta * REDISTRIB_GAIN,
        );
      }
      this.prevBounds = {
        minX: bounds.minX,
        minY: bounds.minY,
        maxX: bounds.maxX,
        maxY: bounds.maxY,
      };
      const effectiveDrop = Math.min(
        this.params.dropRate + this.redistributionBoost,
        REDISTRIB_MAX_DROP,
      );

      gl.uniform1f(this.updateLocs["u_drop_rate"], effectiveDrop);
      gl.uniform1f(
        this.updateLocs["u_drop_rate_bump"],
        this.params.dropRateBump,
      );
      gl.uniform4f(
        this.updateLocs["u_bounds"],
        bounds.minX,
        bounds.minY,
        bounds.maxX,
        bounds.maxY,
      );
      gl.uniform1f(this.updateLocs["u_is_globe"], isGlobe ? 1.0 : 0.0);
      if (geoBounds) {
        gl.uniform4f(
          this.updateLocs["u_geo_bounds"],
          geoBounds.west,
          geoBounds.south,
          geoBounds.east,
          geoBounds.north,
        );
      }
      gl.uniform1f(
        this.updateLocs["u_valid_threshold"],
        PARTICLE_VALID_THRESHOLD,
      );

      gl.bindFramebuffer(gl.FRAMEBUFFER, this.particleFramebuffers[1]);
      this.drawQuad();
      didParticleUpdate = true;
    }

    // --- 2. Fade pass: write faded trails directly (no blending) ---
    gl.viewport(0, 0, this.screenWidth, this.screenHeight);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.screenFramebuffers[1]);
    gl.useProgram(this.fadeProgram);
    gl.disable(gl.BLEND);

    bindTexture(gl, this.screenTextures[0], 0);
    gl.uniform1i(this.fadeLocs["u_screen"], 0);
    gl.uniform1f(
      this.fadeLocs["u_opacity"],
      this.updateTrailFadeOpacity(performance.now()),
    );
    this.drawQuad();

    // --- 3. Grid pass: rasterize velocity field as a colormap overlay ---
    const drawGrid = (solid: Vec4, opacityScale = 1) => {
      if (!geoBounds) {
        return;
      }
      if (isGlobe && clippingPlane) {
        this.renderGridGlobe(
          velocityTexUnit,
          velocityMin,
          velocityMax,
          matrix,
          geoBounds,
          clippingPlane,
          opacityScale,
          solid,
          pair,
        );
      } else if (!isGlobe) {
        this.renderGrid(
          velocityTexUnit,
          velocityMin,
          velocityMax,
          matrix,
          worldSize,
          worldCopyOffsets,
          geoBounds,
          opacityScale,
          solid,
          pair,
        );
      }
    };
    if (runGrid) {
      drawGrid(NO_SOLID);
    }

    // --- 4. Draw pass: render particles on top of trails/grid ---
    if (runParticles) {
      gl.useProgram(this.drawProgram);
      gl.enable(gl.BLEND);
      // Straight color over the trails, with alpha accumulated as coverage
      // (see fade.frag.glsl).
      gl.blendFuncSeparate(
        gl.SRC_ALPHA,
        gl.ONE_MINUS_SRC_ALPHA,
        gl.ONE,
        gl.ONE_MINUS_SRC_ALPHA,
      );

      bindTexture(gl, this.particleStateTextures[1], 0);
      gl.uniform1i(this.drawLocs["u_particles"], 0);
      bindTexture(gl, this.particleStateTextures[0], 3);
      gl.uniform1i(this.drawLocs["u_prev_particles"], 3);

      setVelocityPairUniforms(gl, this.drawLocs, pair);
      gl.uniform1i(this.drawLocs["u_velocity"], pair.a.unit);
      gl.uniform2f(this.drawLocs["u_velocity_min"], ...pair.a.min);
      gl.uniform2f(this.drawLocs["u_velocity_max"], ...pair.a.max);
      if (geoBounds) {
        gl.uniform4f(
          this.drawLocs["u_geo_bounds"],
          geoBounds.west,
          geoBounds.south,
          geoBounds.east,
          geoBounds.north,
        );
      }

      gl.uniform1f(this.drawLocs["u_particles_res"], MAX_PARTICLE_STATE_RES);
      gl.uniform1f(this.drawLocs["u_world_size"], worldSize);
      gl.uniform1f(this.drawLocs["u_speed"], this.params.speed);

      bindTexture(gl, this.colorRampTexture, 2);
      gl.uniform1i(this.drawLocs["u_color_ramp"], 2);

      gl.uniform1f(
        this.drawLocs["u_particle_contrast"],
        this.renderMode === "raster+particles" ? 1.0 : 0.0,
      );

      gl.uniform1f(this.drawLocs["u_opacity"], this.params.opacity);
      gl.uniform1f(
        this.drawLocs["u_log_scale"],
        this.params.logScale ? 1.0 : 0.0,
      );
      gl.uniform1f(this.drawLocs["u_vibrance"], this.params.vibrance);
      gl.uniform1f(
        this.drawLocs["u_valid_threshold"],
        PARTICLE_VALID_THRESHOLD,
      );
      gl.uniform1f(this.drawLocs["u_is_globe"], isGlobe ? 1.0 : 0.0);
      gl.uniform3f(
        this.drawLocs["u_globe_center"],
        globeCenter[0],
        globeCenter[1],
        globeCenter[2],
      );

      gl.uniformMatrix4fv(
        this.drawLocs["u_matrix"],
        false,
        matrix instanceof Float32Array
          ? matrix
          : new Float32Array(Array.from(matrix)),
      );

      const aIndex = gl.getAttribLocation(this.drawProgram, "a_index");
      gl.bindBuffer(gl.ARRAY_BUFFER, this.particleIndexBuffer);
      gl.enableVertexAttribArray(aIndex);
      gl.vertexAttribPointer(aIndex, 1, gl.FLOAT, false, 0, 0);

      const aIsCurr = gl.getAttribLocation(this.drawProgram, "a_is_curr");
      gl.bindBuffer(gl.ARRAY_BUFFER, this.particleIsCurrBuffer);
      gl.enableVertexAttribArray(aIsCurr);
      gl.vertexAttribPointer(aIsCurr, 1, gl.FLOAT, false, 0, 0);

      // Draw active particles once per visible world copy
      for (const offset of worldCopyOffsets) {
        gl.uniform1f(this.drawLocs["u_world_offset"], offset);
        gl.drawArrays(gl.LINES, 0, this.numParticles * 2);
      }
      gl.disableVertexAttribArray(aIndex);
      gl.disableVertexAttribArray(aIsCurr);

      gl.disable(gl.BLEND);
    }

    // --- 5. Display: blit screen texture to MapLibre's framebuffer ---
    gl.bindFramebuffer(gl.FRAMEBUFFER, mapFramebuffer);
    gl.viewport(0, 0, this.screenWidth, this.screenHeight);
    // Backdrop straight on the map, under the trails: drawn into the trail
    // texture, the fade pass would smear it.
    const backdrop = backdropVec4(this.params.backdrop);
    if (backdrop[3] > 0) {
      // A field backdrop is the grid's own colors, faded to the opacity.
      if (this.params.backdrop.source === "field") {
        drawGrid(NO_SOLID, backdrop[3]);
      } else {
        drawGrid(backdrop);
      }
    }
    const glow = this.params.glow > 0 ? this.renderGlow(mapFramebuffer) : null;
    const grade = this.params.colorGrade;
    gl.useProgram(this.compositeProgram);
    bindTexture(gl, this.screenTextures[1], 0);
    gl.uniform1i(this.compositeLocs["u_screen"], 0);
    // Off, the sampler still needs a 2D float texture on its unit.
    bindTexture(gl, glow ?? this.screenTextures[1], 1);
    gl.uniform1i(this.compositeLocs["u_glow_tex"], 1);
    gl.uniform1f(
      this.compositeLocs["u_glow"],
      glow ? GLOW_GAIN * this.params.glow : 0,
    );
    gl.uniform1f(this.compositeLocs["u_grade_on"], grade.enabled ? 1 : 0);
    gl.uniform4f(this.compositeLocs["u_grade"], ...colorGradeVec4(grade));
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    this.drawQuad();
    gl.disable(gl.BLEND);

    // --- 6. Swap ping-pong buffers ---
    if (didParticleUpdate) {
      this.particleStateTextures.reverse();
      this.particleFramebuffers.reverse();
    }
    this.screenTextures.reverse();
    this.screenFramebuffers.reverse();
  }

  /**
   * Reduce the latest trails into the glow texture (glow.glsl), then rebind
   * `framebuffer` with the full viewport.
   */
  private renderGlow(framebuffer: WebGLFramebuffer | null): WebGLTexture {
    const gl = this.gl;
    const width = Math.ceil(this.screenWidth / GLOW_SCALE);
    const height = Math.ceil(this.screenHeight / GLOW_SCALE);
    if (!this.glowTexture) {
      this.glowTexture = createTexture(gl, gl.LINEAR, null, width, height);
      this.glowFramebuffer = createFramebuffer(gl, this.glowTexture);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.glowFramebuffer);
    gl.viewport(0, 0, width, height);
    gl.disable(gl.BLEND);
    gl.useProgram(this.glowProgram);
    bindTexture(gl, this.screenTextures[1], 0);
    gl.uniform1i(this.glowLocs["u_screen"], 0);
    this.drawQuad();
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.viewport(0, 0, this.screenWidth, this.screenHeight);
    return this.glowTexture;
  }

  private deleteGlowTarget(): void {
    if (this.glowTexture) {
      this.gl.deleteTexture(this.glowTexture);
      this.gl.deleteFramebuffer(this.glowFramebuffer);
      this.glowTexture = null;
      this.glowFramebuffer = null;
    }
  }

  renderGrid(
    velocityTexUnit: number,
    velocityMin: [number, number],
    velocityMax: [number, number],
    matrix: Iterable<number>,
    worldSize: number,
    worldCopyOffsets: number[],
    geoBounds: { west: number; south: number; east: number; north: number },
    opacityScale = 1,
    solid: Vec4 = NO_SOLID,
    velocityPair?: VelocityTexturePair,
  ): void {
    const gl = this.gl;
    gl.useProgram(this.gridProgram);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.STENCIL_TEST);
    gl.disable(gl.BLEND);

    this.setGridFieldUniforms(
      this.gridLocs,
      velocityTexUnit,
      velocityMin,
      velocityMax,
      opacityScale,
      solid,
      velocityPair,
    );
    gl.uniformMatrix4fv(
      this.gridLocs["u_matrix"],
      false,
      matrix instanceof Float32Array
        ? matrix
        : new Float32Array(Array.from(matrix)),
    );
    gl.uniform4f(
      this.gridLocs["u_geo_bounds"],
      geoBounds.west,
      geoBounds.south,
      geoBounds.east,
      geoBounds.north,
    );
    gl.uniform1f(this.gridLocs["u_world_size"], worldSize);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    this.bindRasterGrid(this.gridProgram);
    for (const offset of worldCopyOffsets) {
      gl.uniform1f(this.gridLocs["u_world_offset"], offset);
      gl.drawElements(
        gl.TRIANGLES,
        this.rasterGridIndexCount,
        gl.UNSIGNED_SHORT,
        0,
      );
    }
    this.unbindRasterGrid(this.gridProgram);
    gl.disable(gl.BLEND);
  }

  renderGridGlobe(
    velocityTexUnit: number,
    velocityMin: [number, number],
    velocityMax: [number, number],
    matrix: Iterable<number>,
    geoBounds: { west: number; south: number; east: number; north: number },
    clippingPlane: [number, number, number, number],
    opacityScale = 1,
    solid: Vec4 = NO_SOLID,
    velocityPair?: VelocityTexturePair,
    transition: GlobeTransition = FULL_GLOBE,
  ): void {
    const gl = this.gl;
    gl.useProgram(this.gridGlobeProgram);
    setGlobeTransition(gl, this.gridGlobeLocs, transition);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.STENCIL_TEST);
    gl.disable(gl.BLEND);

    this.setGridFieldUniforms(
      this.gridGlobeLocs,
      velocityTexUnit,
      velocityMin,
      velocityMax,
      opacityScale,
      solid,
      velocityPair,
    );
    gl.uniformMatrix4fv(
      this.gridGlobeLocs["u_matrix"],
      false,
      matrix instanceof Float32Array
        ? matrix
        : new Float32Array(Array.from(matrix)),
    );
    gl.uniform4f(
      this.gridGlobeLocs["u_geo_bounds"],
      geoBounds.west,
      geoBounds.south,
      geoBounds.east,
      geoBounds.north,
    );
    gl.uniform4f(
      this.gridGlobeLocs["u_clipping_plane"],
      clippingPlane[0],
      clippingPlane[1],
      clippingPlane[2],
      clippingPlane[3],
    );

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    this.bindRasterGrid(this.gridGlobeProgram);
    gl.drawElements(
      gl.TRIANGLES,
      this.rasterGridIndexCount,
      gl.UNSIGNED_SHORT,
      0,
    );
    this.unbindRasterGrid(this.gridGlobeProgram);
    gl.disable(gl.BLEND);
  }

  private setGridFieldUniforms(
    locs: Record<string, WebGLUniformLocation | null>,
    velocityTexUnit: number,
    velocityMin: [number, number],
    velocityMax: [number, number],
    opacityScale: number,
    solid: Vec4,
    velocityPair?: VelocityTexturePair,
  ): void {
    const gl = this.gl;
    const first = { unit: velocityTexUnit, min: velocityMin, max: velocityMax };
    const pair = velocityPair ?? { a: first, b: first, mix: 0 };
    setVelocityPairUniforms(gl, locs, pair);
    gl.uniform1i(locs["u_field"], pair.a.unit);
    gl.uniform4f(locs["u_solid"], ...solid);

    bindTexture(gl, this.colorRampTexture, 2);
    gl.uniform1i(locs["u_color_ramp"], 2);

    const maxSpeed = Math.sqrt(
      Math.max(Math.abs(velocityMin[0]), Math.abs(velocityMax[0])) ** 2 +
        Math.max(Math.abs(velocityMin[1]), Math.abs(velocityMax[1])) ** 2,
    );
    gl.uniform1f(locs["u_field_min"], 0.0);
    gl.uniform1f(locs["u_field_max"], maxSpeed > 0 ? maxSpeed : 1.0);
    gl.uniform1f(locs["u_u_min"], pair.a.min[0]);
    gl.uniform1f(locs["u_u_max"], pair.a.max[0]);
    gl.uniform1f(locs["u_v_min"], pair.a.min[1]);
    gl.uniform1f(locs["u_v_max"], pair.a.max[1]);
    gl.uniform1f(locs["u_opacity"], this.params.opacity * opacityScale);
    gl.uniform1f(locs["u_log_scale"], this.params.logScale ? 1.0 : 0.0);
    gl.uniform1f(locs["u_vibrance"], this.params.vibrance);
    gl.uniform1f(locs["u_scalar_mode"], this.params.scalarMode ? 1.0 : 0.0);
  }

  private bindRasterGrid(program: WebGLProgram): void {
    const gl = this.gl;
    const aGridUv = gl.getAttribLocation(program, "a_grid_uv");
    gl.bindBuffer(gl.ARRAY_BUFFER, this.rasterGridBuffer);
    gl.enableVertexAttribArray(aGridUv);
    gl.vertexAttribPointer(aGridUv, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.rasterGridIndexBuffer);
  }

  private unbindRasterGrid(program: WebGLProgram): void {
    const gl = this.gl;
    const aGridUv = gl.getAttribLocation(program, "a_grid_uv");
    gl.disableVertexAttribArray(aGridUv);
  }

  private drawQuad(): void {
    const gl = this.gl;
    const aPos = gl.getAttribLocation(
      gl.getParameter(gl.CURRENT_PROGRAM) as WebGLProgram,
      "a_position",
    );
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.disableVertexAttribArray(aPos);
  }

  setSpeed(v: number): void {
    this.params.speed = v;
  }

  setFadeOpacity(v: number): void {
    this.params.fadeOpacity = v;
    this.trailFade.setBase(v);
  }

  /** Smoothly switch between normal and camera-motion trail retention. */
  setCameraMoving(moving: boolean): void {
    this.trailFade.setMoving(moving, performance.now());
  }

  private updateTrailFadeOpacity(now: number): number {
    return this.trailFade.value(now);
  }

  private shouldSuppressRgba8Particles(worldSize: number): boolean {
    if (this.stateFormat?.kind !== "rgba8-packed") {
      return false;
    }
    const zoom = Math.log2(Math.max(worldSize, 1) / 512);
    return zoom > this.params.rgba8MaxParticleZoom;
  }

  setDropRate(v: number): void {
    this.params.dropRate = v;
  }

  setDropRateBump(v: number): void {
    this.params.dropRateBump = v;
  }

  setParticleDensity(density: number): void {
    this.params.particleDensity = density;
    // Recompute active count with current canvas dimensions
    this.numParticles = Math.max(
      1,
      Math.min(
        MAX_PARTICLES,
        Math.round(this.screenWidth * this.screenHeight * density),
      ),
    );
  }

  setColorRamp(ramp: Record<number, string>): void {
    const gl = this.gl;
    gl.deleteTexture(this.colorRampTexture);
    this.colorRampTexture = createColorRampTexture(gl, ramp);
    this.params.colorRamp = ramp;
  }

  setRenderMode(mode: RenderMode): void {
    this.renderMode = mode;
  }

  setOpacity(v: number): void {
    this.params.opacity = v;
  }

  setLogScale(v: boolean): void {
    this.params.logScale = v;
  }

  setVibrance(v: number): void {
    this.params.vibrance = v;
  }

  /** Partial values take the vibrant preset; see resolveColorGrade. */
  setColorGrade(grade: Partial<ColorGrade>): void {
    this.params.colorGrade = resolveColorGrade(grade);
  }

  /** Missing values take the defaults; see resolveBackdrop. */
  setBackdrop(backdrop: Partial<BackdropStyle>): void {
    this.params.backdrop = resolveBackdrop(backdrop);
  }

  /** Halo strength, clamped to [0, 1]; 0 frees the glow texture. */
  setGlow(v: number): void {
    this.params.glow = Math.min(1, Math.max(0, v));
    if (this.params.glow === 0 && this.gl) {
      this.deleteGlowTarget();
    }
  }

  setScalarMode(v: boolean): void {
    this.params.scalarMode = v;
  }

  setRgba8MaxParticleZoom(v: number): void {
    this.params.rgba8MaxParticleZoom = v;
  }

  /**
   * Reset all particles to random positions. Call after time/depth change
   * or map move. Randomises the full state texture and clears trail FBOs.
   */
  resetParticles(): void {
    const gl = this.gl;
    const res = MAX_PARTICLE_STATE_RES;
    const stateData = this.makeStateData();

    for (const tex of this.particleStateTextures) {
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        this.stateFormat.internalFormat,
        res,
        res,
        0,
        gl.RGBA,
        this.stateFormat.type,
        stateData,
      );
    }
    gl.bindTexture(gl.TEXTURE_2D, null);

    this.clearState();
  }

  /**
   * Clear screen framebuffers to transparent black.
   * Eliminates ghost trails when the viewport shifts.
   */
  clearState(): void {
    const gl = this.gl;
    if (!this.screenFramebuffers) {
      return;
    }
    for (let i = 0; i < 2; i++) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.screenFramebuffers[i]);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  getDebugInfo(): ParticleSimulationDebugInfo {
    return {
      particleState: this.stateFormat?.kind ?? "rgba8-packed",
      particleStateMode: this.params.particleState,
      particleStateResolution: MAX_PARTICLE_STATE_RES,
      maxParticles: MAX_PARTICLES,
      activeParticles: this.numParticles,
      rgba8MaxParticleZoom: this.params.rgba8MaxParticleZoom,
      rgba8ParticlesSuppressed: this.lastRgba8ParticlesSuppressed,
      screenSize: { width: this.screenWidth, height: this.screenHeight },
      renderMode: this.renderMode,
      speed: this.params.speed,
      fadeOpacity: this.params.fadeOpacity,
      particleDensity: this.params.particleDensity,
      opacity: this.params.opacity,
      logScale: this.params.logScale,
      vibrance: this.params.vibrance,
      colorGrade: { ...this.params.colorGrade },
      backdrop: { ...this.params.backdrop },
      glow: this.params.glow,
      scalarMode: this.params.scalarMode,
      devicePixelRatio:
        typeof window !== "undefined" ? window.devicePixelRatio : undefined,
      webgl: this.webglInfo,
    };
  }

  destroy(): void {
    const gl = this.gl;
    gl.deleteProgram(this.updateProgram);
    gl.deleteProgram(this.drawProgram);
    gl.deleteProgram(this.fadeProgram);
    gl.deleteProgram(this.compositeProgram);
    gl.deleteProgram(this.glowProgram);
    this.deleteGlowTarget();
    gl.deleteProgram(this.gridProgram);
    gl.deleteProgram(this.gridGlobeProgram);
    for (const t of this.particleStateTextures) {
      gl.deleteTexture(t);
    }
    for (const f of this.particleFramebuffers) {
      gl.deleteFramebuffer(f);
    }
    gl.deleteBuffer(this.rasterGridBuffer);
    gl.deleteBuffer(this.rasterGridIndexBuffer);
    if (this.screenTextures) {
      for (const t of this.screenTextures) {
        gl.deleteTexture(t);
      }
      for (const f of this.screenFramebuffers) {
        gl.deleteFramebuffer(f);
      }
    }
    gl.deleteBuffer(this.quadBuffer);
    gl.deleteBuffer(this.particleIndexBuffer);
    gl.deleteBuffer(this.particleIsCurrBuffer);
    gl.deleteTexture(this.colorRampTexture);
  }
}
