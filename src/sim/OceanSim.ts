import {
  Fn, cos, exp, float, instanceIndex, int, length, max, mix, pow, saturate, select, sin, sqrt, textureStore,
  uniform, uint, uvec2, vec2, vec3, vec4, instancedArray,
} from 'three/tsl';
import {
  HalfFloatType, LinearFilter, LinearMipmapLinearFilter, RGBAFormat, RepeatWrapping, StorageTexture, Vector2,
  type ComputeNode, type Node, type StorageBufferNode, type WebGPURenderer,
} from 'three/webgpu';
import { cmul, createFFTPass } from './fft';
import { gaussianPairs } from './noise';
import { CASCADES, CASCADE_SIZES, FFT_SIZE, cascadeBands, type OceanParams } from './params';

const N = FFT_SIZE;
const NN = N * N;
const G = 9.81;

// Sea-state changes cross-fade over this many seconds of *simulation* time, so the ramp
// pauses with the simulation and follows the time scale instead of wall-clock time.
const TRANSITION_SECONDS = 3;

const smoothstep01 = (x: number) => {
  const t = Math.min(1, Math.max(0, x));
  return t * t * (3 - 2 * t);
};

// A + iB: one complex IFFT then gives two real fields at once.
const pack = (a: Node<'vec2'>, b: Node<'vec2'>) => vec2(a.x.sub(b.y), a.y.add(b.x));

const u = {
  windDir: uniform(new Vector2(1, 0)),
  windSpeed: uniform(9),
  fetchMeters: uniform(120_000),
  waveScale: uniform(1),
  spread: uniform(0.2),
  spectrumType: uniform(0, 'int'), // 0 = JONSWAP, 1 = Phillips
  time: uniform(0),
  dt: uniform(0),
  choppiness: uniform(1),
  foamAmount: uniform(0.5),
  foamAmountFrom: uniform(0.5), // injection threshold at blend = 0 (the sea being left)
  foamDecay: uniform(1),
  foamDecayFrom: uniform(1), // decay rate at blend = 0, so old foam keeps its own time constant
  blend: uniform(1), // 0 = base spectrum (h0[0]), 1 = target spectrum (h0[1])
};

// k = 2π(n - N/2)/L, so the spectrum is centred in the grid.
function waveVector(x: Node<'uint'>, y: Node<'uint'>, L: number): Node<'vec2'> {
  return vec2(float(x), float(y)).sub(N / 2).mul((2 * Math.PI) / L);
}

// Wave energy per unit of k-area: a frequency spectrum converted to k with deep-water
// dispersion ω = √(gk), times a cos² directional spread.
function spectrumDensity(k: Node<'vec2'>): Node<'float'> {
  const kl = max(length(k), 1e-4);
  const omega = sqrt(kl.mul(G));
  const dOmegaDk = float(G / 2).div(omega);
  const U = max(u.windSpeed, 0.5);

  // JONSWAP, γ = 3.3
  const alpha = pow(U.mul(U).div(u.fetchMeters.mul(G)), 0.22).mul(0.076);
  const omegaP = pow(float(G * G).div(U.mul(u.fetchMeters)), 1 / 3).mul(22);
  const sigma = select(omega.lessThanEqual(omegaP), float(0.07), float(0.09));
  const r = exp(omega.sub(omegaP).pow(2).div(sigma.mul(sigma).mul(omegaP).mul(omegaP).mul(2)).negate());
  const jonswapW = alpha.mul(G * G).div(omega.pow(5))
    .mul(exp(omegaP.div(omega).pow(4).mul(-1.25)))
    .mul(pow(3.3, r));
  const jonswapK = jonswapW.mul(dOmegaDk).div(kl); // S(ω)dω -> S(k) k dk dθ

  // Phillips, cut off above L = U²/g
  const Lw = U.mul(U).div(G);
  const phillipsK = float(0.5 * 0.0081).div(kl.pow(4)).mul(exp(float(-1).div(kl.mul(Lw).pow(2))));

  const S = select(u.spectrumType.equal(int(0)), jonswapK, phillipsK);

  // (2/π)cos²θ downwind only, blended towards no direction at all by `spread`
  const c = k.div(kl).dot(u.windDir);
  const downwind = select(c.greaterThan(0), c.mul(c).mul(2 / Math.PI), float(0));
  const D = mix(downwind, float(1 / (2 * Math.PI)), u.spread);
  return S.mul(D);
}

interface Cascade {
  // h0[0] is the frozen base field, h0[1] the target field of the current transition.
  // While idle both hold identical amplitudes and only h0[0] is read.
  h0: [StorageBufferNode<'vec4'>, StorageBufferNode<'vec4'>];
  spectrum: StorageBufferNode<'vec4'>; // 8 real fields packed into 2 grids
  foam: StorageBufferNode<'float'>;
  disp: StorageTexture;
  deriv: StorageTexture;
  initPass: ComputeNode; // (re)builds h0[1] from the current parameters
  mergePass: ComputeNode; // h0[0] = mix(h0[0], h0[1], blend)
  evolveSingle: ComputeNode; // evolve h0[0] only (idle)
  evolveBlend: ComputeNode; // evolve both and blend them (transitioning)
  fftRows: ComputeNode;
  fftCols: ComputeNode;
  assemble: ComputeNode;
}

export class OceanSim {
  // per cascade: displacement xyz in metres + foam
  readonly displacement: StorageTexture[] = [];
  // per cascade: ∂h/∂x, ∂h/∂z, λ∂Dx/∂x, λ∂Dz/∂z
  readonly derivatives: StorageTexture[] = [];

  private readonly cascades: Cascade[] = [];
  private spectrumDirty = true;
  private transitionElapsed = TRANSITION_SECONDS; // start idle; the first frame initialises both spectra
  private warmedUp = false;
  private uniformInit = false;
  // choppiness / foamAmount ride the same smoothstep ramp as the wave spectrum, so every
  // visible quantity (heights, displacement, foam) moves together over the same window.
  private fromChoppiness = 1;
  private targetChoppiness = 1;
  private fromFoamAmount = 0.5;
  private targetFoamAmount = 0.5;
  private fromFoamDecay = 1;
  private targetFoamDecay = 1;

  constructor(private readonly renderer: WebGPURenderer) {
    const bands = cascadeBands();
    for (let c = 0; c < CASCADES; c++) {
      const L = CASCADE_SIZES[c]!;
      const [kMin, kMax] = bands[c]!;
      const disp = makeTexture();
      const deriv = makeTexture();
      this.displacement.push(disp);
      this.derivatives.push(deriv);

      const noise = instancedArray(gaussianPairs(NN, 1337 + c * 7919), 'vec2');
      const h0: [StorageBufferNode<'vec4'>, StorageBufferNode<'vec4'>] = [
        instancedArray(NN, 'vec4'),
        instancedArray(NN, 'vec4'),
      ];
      const spectrum = instancedArray(2 * NN, 'vec4');
      const foam = instancedArray(NN, 'float');

      this.cascades.push({
        h0,
        spectrum,
        foam,
        disp,
        deriv,
        initPass: createInitPass(L, kMin, kMax, noise, h0[1]!),
        mergePass: createMergePass(h0),
        evolveSingle: createEvolvePass(L, h0[0]!, spectrum, false),
        evolveBlend: createEvolvePass(L, h0[0]!, spectrum, true, h0[1]!),
        fftRows: createFFTPass(spectrum, 2, false),
        fftCols: createFFTPass(spectrum, 2, true),
        assemble: createAssemblePass(spectrum, foam, disp, deriv),
      });
    }
  }

  setParams(p: OceanParams, spectrumChanged: boolean): void {
    const a = (p.windDirection * Math.PI) / 180;
    u.windDir.value.set(Math.cos(a), Math.sin(a));
    u.windSpeed.value = p.windSpeed;
    u.fetchMeters.value = p.fetch * 1000;
    u.waveScale.value = p.waveScale;
    u.spread.value = p.spread;
    u.spectrumType.value = p.spectrum === 'JONSWAP' ? 0 : 1;
    if (!this.uniformInit) {
      this.fromChoppiness = this.targetChoppiness = u.choppiness.value = p.choppiness;
      this.fromFoamAmount = this.targetFoamAmount = u.foamAmount.value = p.foamAmount;
      this.fromFoamDecay = this.targetFoamDecay = u.foamDecay.value = p.foamDecay;
      u.foamAmountFrom.value = p.foamAmount;
      u.foamDecayFrom.value = p.foamDecay;
      this.uniformInit = true;
    } else {
      // Any appearance parameter that moved re-anchors its ramp at the value currently shown.
      if (p.choppiness !== this.targetChoppiness ||
          p.foamAmount !== this.targetFoamAmount ||
          p.foamDecay !== this.targetFoamDecay) {
        // Re-anchor each ramp at the value currently displayed, then head for the new target.
        this.fromChoppiness = u.choppiness.value;
        this.fromFoamAmount = u.foamAmount.value;
        this.fromFoamDecay = u.foamDecay.value;
        this.targetChoppiness = p.choppiness;
        this.targetFoamAmount = p.foamAmount;
        this.targetFoamDecay = p.foamDecay;
        // A pure appearance change runs its own ramp without touching the spectral field.
        if (!spectrumChanged && this.transitionElapsed >= TRANSITION_SECONDS) {
          this.transitionElapsed = 0;
        }
      }
    }
    if (spectrumChanged) this.spectrumDirty = true;
  }

  update(time: number, dt: number): void {
    u.time.value = time;
    u.dt.value = dt;

    const wasTransitioning = this.transitionElapsed < TRANSITION_SECONDS;
    if (wasTransitioning) {
      // dt is 0 while paused (or at time scale 0), so the blend freezes instead of advancing.
      this.transitionElapsed = Math.min(TRANSITION_SECONDS, this.transitionElapsed + dt);
    }
    const blend = this.transitionElapsed >= TRANSITION_SECONDS ? 1 : smoothstep01(this.transitionElapsed / TRANSITION_SECONDS);
    u.blend.value = blend;
    // One coordinated ramp: the appearance uniforms follow the exact same weight and timing as
    // the spectral cross-fade, so no visible quantity can jump on its own schedule.
    u.choppiness.value = this.fromChoppiness + (this.targetChoppiness - this.fromChoppiness) * blend;
    u.foamAmount.value = this.fromFoamAmount + (this.targetFoamAmount - this.fromFoamAmount) * blend;
    u.foamAmountFrom.value = this.fromFoamAmount;
    u.foamDecay.value = this.fromFoamDecay + (this.targetFoamDecay - this.fromFoamDecay) * blend;
    u.foamDecayFrom.value = this.fromFoamDecay;
    const transitioning = this.transitionElapsed < TRANSITION_SECONDS;

    const passes: ComputeNode[] = [];
    for (const cas of this.cascades) {
      if (this.spectrumDirty) {
        // Splice a new target spectrum in without a visible jump:
        // - while transitioning, fold the currently displayed blend into h0[0] first, so
        //   evolving h0[0] alone at blend = 0 reproduces this frame exactly;
        // - while idle h0[0] already equals h0[1], so merging would change nothing.
        if (wasTransitioning) passes.push(cas.mergePass);
        passes.push(cas.initPass);
      }
      passes.push(transitioning || this.spectrumDirty ? cas.evolveBlend : cas.evolveSingle);
      passes.push(cas.fftRows, cas.fftCols, cas.assemble);
    }
    const dirty = this.spectrumDirty;
    this.spectrumDirty = false;
    if (dirty) {
      // Every splice restarts the ramp; at blend = 0 the blended field is the old one,
      // so the frame the parameter changed on is visually identical to the previous one.
      // Re-anchor at the ramp's *origin fields* (captured in setParams), NOT at the uniform
      // values: the linear ramp at the top of this update() already pushed those uniforms
      // toward the new target, so reading them back would start the cross-fade mid-way.
      this.transitionElapsed = 0;
      u.blend.value = 0;
      u.choppiness.value = this.fromChoppiness;
      u.foamAmount.value = this.fromFoamAmount;
      u.foamAmountFrom.value = this.fromFoamAmount;
      u.foamDecay.value = this.fromFoamDecay;
      u.foamDecayFrom.value = this.fromFoamDecay;
    }
    this.renderer.compute(passes);

    // A transition that reached blend = 1 locks the result into h0[0] and goes back to the
    // cheap single-spectrum path on the next frame.
    if (wasTransitioning && !transitioning && !dirty) {
      this.renderer.compute(this.cascades.map((cas) => cas.mergePass));
    }

    // Compile the transition pipelines once, up front, so the first real sea-state change
    // never stalls on shader compilation mid-drag.
    if (!this.warmedUp) {
      this.warmedUp = true;
      this.renderer.compute([
        ...this.cascades.flatMap((cas) => [cas.mergePass, cas.evolveBlend]),
      ]);
    }
  }

  // Dev-only introspection for the headless smoke tests; the body is dead code in production.
  get debugState(): {
    spectrumDirty: boolean;
    transitionElapsed: number;
    blend: number;
    warmedUp: boolean;
    choppiness: number;
    foamAmount: number;
    foamAmountFrom: number;
    foamDecay: number;
    foamDecayFrom: number;
    targetChoppiness: number;
    targetFoamAmount: number;
    targetFoamDecay: number;
  } | null {
    if (!import.meta.env.DEV) return null;
    return {
      spectrumDirty: this.spectrumDirty,
      transitionElapsed: this.transitionElapsed,
      blend: u.blend.value,
      warmedUp: this.warmedUp,
      choppiness: u.choppiness.value,
      foamAmount: u.foamAmount.value,
      foamAmountFrom: u.foamAmountFrom.value,
      foamDecay: u.foamDecay.value,
      foamDecayFrom: u.foamDecayFrom.value,
      targetChoppiness: this.targetChoppiness,
      targetFoamAmount: this.targetFoamAmount,
      targetFoamDecay: this.targetFoamDecay,
    };
  }

  // Dev-only ground-truth foam readback: fraction of texels carrying foam and the mean foam
  // value, read from the alpha channel of every cascade's displacement texture.
  async debugFoamStats(): Promise<{ coverage: number; intensity: number } | null> {
    if (!import.meta.env.DEV) return null;
    const backend = this.renderer.backend as unknown as {
      copyTextureToBuffer: (t: StorageTexture, x: number, y: number, w: number, h: number, face: number) => Promise<ArrayLike<number>>;
    };
    // rgba16float comes back as raw half-float bits in a Uint16Array.
    const halfToFloat = (h: number): number => {
      const sign = (h & 0x8000) ? -1 : 1;
      const exp = (h >>> 10) & 0x1f;
      const frac = h & 0x3ff;
      if (exp === 0) return sign * Math.pow(2, -14) * (frac / 1024);
      if (exp === 31) return sign * (frac ? NaN : Infinity);
      return sign * Math.pow(2, exp - 15) * (1 + frac / 1024);
    };
    let coverageSum = 0;
    let intensitySum = 0;
    let texels = 0;
    for (const cas of this.cascades) {
      const data = await backend.copyTextureToBuffer(cas.disp, 0, 0, N, N, 0);
      // N * 4 components * 2 bytes = 2048 bytes per row, already a multiple of the 256-byte
      // alignment three.js applies, so the component stride is exactly N * 4.
      const rowStride = N * 4;
      for (let y = 0; y < N; y++) {
        for (let x = 0; x < N; x++) {
          const f = halfToFloat(data[y * rowStride + x * 4 + 3] ?? 0);
          if (f > 0.05) coverageSum++;
          intensitySum += f;
          texels++;
        }
      }
    }
    return { coverage: coverageSum / texels, intensity: intensitySum / texels };
  }
}

function makeTexture(): StorageTexture {
  const t = new StorageTexture(N, N);
  t.type = HalfFloatType; // rgba16float is both writable from compute and filterable
  t.format = RGBAFormat;
  t.wrapS = t.wrapT = RepeatWrapping;
  t.magFilter = LinearFilter;
  t.minFilter = LinearMipmapLinearFilter; // three rebuilds the mips after every write
  t.generateMipmaps = true;
  t.anisotropy = 8;
  return t;
}

// h0(k) = (ξr + iξi)·√(S(k)Δk²)/2, Tessendorf eq. 42
function createInitPass(
  L: number, kMin: number, kMax: number,
  noise: StorageBufferNode<'vec2'>, h0Target: StorageBufferNode<'vec4'>,
) {
  return Fn(() => {
    const i = instanceIndex;
    const x = i.bitAnd(N - 1);
    const y = i.shiftRight(8);
    // index of -k: h(k) and h(-k) have to stay conjugate or the heights won't be real
    const xm = uint(N).sub(x).bitAnd(N - 1);
    const ym = uint(N).sub(y).bitAnd(N - 1);
    const iNeg = ym.mul(N).add(xm);

    const dk = (2 * Math.PI) / L;
    const amplitude = (k: Node<'vec2'>) => {
      const kl = length(k);
      const inBand = kl.greaterThanEqual(kMin).and(kl.lessThan(kMax)).and(kl.greaterThan(1e-4));
      return select(inBand, sqrt(spectrumDensity(k).mul(dk * dk)).mul(0.5).mul(u.waveScale), float(0));
    };
    const k = waveVector(x, y, L);
    const hk = noise.element(i).mul(amplitude(k));
    const hmk = noise.element(iNeg).mul(amplitude(k.negate()));
    // the n = -N/2 row and column have no conjugate partner on the grid
    const keep = select(x.equal(0).or(y.equal(0)), float(0), float(1));
    h0Target.element(i).assign(vec4(hk.x, hk.y, hmk.x, hmk.y.negate()).mul(keep));
  })().compute(NN);
}

// Fold the two spectral fields together: after this, h0[0] alone reproduces the blended field.
function createMergePass(h0: [StorageBufferNode<'vec4'>, StorageBufferNode<'vec4'>]) {
  return Fn(() => {
    const i = instanceIndex;
    h0[0]!.element(i).assign(mix(h0[0]!.element(i), h0[1]!.element(i), u.blend));
  })().compute(NN);
}

// The two packed frequency-space grids derived from one h0 field.
function evolvedGrids(L: number, h0Node: StorageBufferNode<'vec4'>) {
  const i = instanceIndex;
  const k = waveVector(i.bitAnd(N - 1), i.shiftRight(8), L).toVar();
  const kl = max(length(k), 1e-4).toVar();
  const phase = sqrt(kl.mul(G)).mul(u.time);
  const e = vec2(cos(phase), sin(phase)).toVar();
  const h0v = h0Node.element(i).toVar();
  const h = cmul(h0v.xy, vec2(e.x, e.y.negate())).add(cmul(h0v.zw, e)).toVar();
  const ih = vec2(h.y.negate(), h.x).toVar();

  const dx = ih.mul(k.x.div(kl));
  const dz = ih.mul(k.y.div(kl));
  const sx = ih.mul(k.x);
  const sz = ih.mul(k.y);
  const dxx = h.mul(k.x.mul(k.x).div(kl).negate());
  const dzz = h.mul(k.y.mul(k.y).div(kl).negate());
  const dxz = h.mul(k.x.mul(k.y).div(kl).negate());

  return {
    i,
    g0: vec4(pack(dx, h), pack(dz, dxz)),
    g1: vec4(pack(sx, sz), pack(dxx, dzz)),
  };
}

// h(k,t) = h0(k)e^(-iωt) + conj(h0(-k)))e^(iωt), plus everything derived from it:
// height, horizontal displacement, slopes and the Jacobian terms.
// In blend mode both spectra are evolved with the same phase and mixed per component,
// which is exact because every step from h0 to the assembled field is linear.
function createEvolvePass(
  L: number,
  h0Base: StorageBufferNode<'vec4'>,
  spectrum: StorageBufferNode<'vec4'>,
  blended: boolean,
  h0Target?: StorageBufferNode<'vec4'>,
) {
  return Fn(() => {
    const base = evolvedGrids(L, h0Base);
    if (!blended) {
      spectrum.element(base.i).assign(base.g0);
      spectrum.element(base.i.add(NN)).assign(base.g1);
      return;
    }
    const target = evolvedGrids(L, h0Target!);
    spectrum.element(base.i).assign(mix(base.g0, target.g0, u.blend));
    spectrum.element(base.i.add(NN)).assign(mix(base.g1, target.g1, u.blend));
  })().compute(NN);
}

// After the IFFT: undo the (-1)^(x+y) sign from centring k, apply choppiness, and add foam
// where the Jacobian drops (the surface is about to fold over itself).
function createAssemblePass(spectrum: StorageBufferNode<'vec4'>, foam: StorageBufferNode<'float'>, disp: StorageTexture, deriv: StorageTexture) {
  return Fn(() => {
    const i = instanceIndex;
    const x = i.bitAnd(N - 1);
    const y = i.shiftRight(8);
    const sign = select(x.add(y).bitAnd(1).equal(0), float(1), float(-1));
    const a = spectrum.element(i).mul(sign).toVar(); // Dx, h, Dz, ∂Dx/∂z
    const b = spectrum.element(i.add(NN)).mul(sign).toVar(); // ∂h/∂x, ∂h/∂z, ∂Dx/∂x, ∂Dz/∂z
    const lambda = u.choppiness;

    const jxx = b.z.mul(lambda);
    const jzz = b.w.mul(lambda);
    const jxz = a.w.mul(lambda);
    const jacobian = jxx.add(1).mul(jzz.add(1)).sub(jxz.mul(jxz));

    // Both foam controls lag the wave cross-fade (blend² instead of blend): while the surface
    // is still mostly the old sea, the existing foam keeps the old decay time constant and the
    // old breaking crests keep being topped up, so foam coverage can't collapse on the change
    // frame. Both ease to their new values only as the new sea genuinely takes over.
    const laggedBlend = u.blend.mul(u.blend);
    const effectiveAmount = mix(u.foamAmountFrom, u.foamAmount, laggedBlend);
    const threshold = effectiveAmount.mul(0.8).add(0.1);
    const inject = saturate(threshold.sub(jacobian).div(0.4));
    const effectiveDecay = mix(u.foamDecayFrom, u.foamDecay, laggedBlend);
    // The foam buffer is never cleared. Decay the existing field at the lagged (initially old)
    // rate, then take the max with fresh injection. With dt = 0 (paused) the term is identity.
    const decayed = foam.element(i).mul(exp(effectiveDecay.mul(u.dt).negate()));
    const f = max(decayed, inject).toVar();
    foam.element(i).assign(f);

    const texel = uvec2(x, y);
    textureStore(disp, texel, vec4(vec3(a.x.mul(lambda), a.y, a.z.mul(lambda)), f));
    textureStore(deriv, texel, vec4(b.x, b.y, jxx, jzz));
  })().compute(NN);
}
