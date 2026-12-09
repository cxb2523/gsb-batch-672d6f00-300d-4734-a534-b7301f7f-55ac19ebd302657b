import { Color, DoubleSide, FrontSide, MeshBasicMaterial, MeshStandardMaterial, type Texture } from 'three';
import { applyWindowNightShader, smootherstep, type NightUniforms } from './shader';
import {
  concreteTexture,
  grassTexture,
  plankTexture,
  roadTexture,
  sandTexture,
  windowTextures,
  type SignAtlas,
  type WindowTextures,
} from './Textures';

/** Peak emissive intensity per facade style at full night. */
const WINDOW_GAIN = { walls: 1.4, deco: 1.6, glass: 1.1 } as const;

/**
 * Shared materials for the static city. Everything uses vertex colors so one material
 * covers a whole chunk; `setNight(n)` ramps window emissive and neon brightness.
 */
export class CityMaterials {
  readonly concreteWindows: WindowTextures;
  readonly decoWindows: WindowTextures;
  readonly glassWindows: WindowTextures;

  readonly walls: MeshStandardMaterial;
  readonly deco: MeshStandardMaterial;
  readonly glass: MeshStandardMaterial;
  readonly flat: MeshStandardMaterial;
  readonly concrete: MeshStandardMaterial;
  readonly grass: MeshStandardMaterial;
  readonly sand: MeshStandardMaterial;
  readonly planks: MeshStandardMaterial;
  readonly neon: MeshBasicMaterial;
  readonly lampGlow: MeshBasicMaterial;
  /** Instance-colored traffic signal lamps (no vertex colors). */
  readonly signal: MeshBasicMaterial;
  readonly roads: Record<'street' | 'avenue' | 'highway' | 'dirt' | 'bridge' | 'asphalt', MeshStandardMaterial>;
  readonly signs: MeshBasicMaterial;
  private readonly neonColor = new Color(1, 1, 1);
  /** Window materials, in one array so the per-frame update allocates nothing. */
  private readonly windowMaterials: MeshStandardMaterial[];

  constructor(seed: string, signAtlasTexture: SignAtlas['texture']) {
    this.concreteWindows = windowTextures(seed, 'concrete');
    this.decoWindows = windowTextures(seed, 'deco');
    this.glassWindows = windowTextures(seed, 'glass');

    const windowMat = (t: WindowTextures, roughness: number, metalness: number): MeshStandardMaterial => {
      const m = new MeshStandardMaterial({
        map: t.map,
        emissiveMap: t.emissiveMap,
        emissive: new Color(1, 1, 1),
        emissiveIntensity: 0,
        vertexColors: true,
        roughness,
        metalness,
        side: FrontSide,
      });
      // Per-window dusk ramp, driven by a uniform on the shared compiled program.
      applyWindowNightShader(m);
      return m;
    };
    this.walls = windowMat(this.concreteWindows, 0.9, 0.0);
    this.deco = windowMat(this.decoWindows, 0.85, 0.0);
    this.glass = windowMat(this.glassWindows, 0.35, 0.6);
    this.windowMaterials = [this.walls, this.deco, this.glass];

    this.flat = new MeshStandardMaterial({ vertexColors: true, roughness: 0.92, metalness: 0.0 });
    this.concrete = textured(concreteTexture(), 0.95);
    // Lot slabs sit 4 cm above the ground plane; offset them so distant slabs never z-fight.
    this.concrete.polygonOffset = true;
    this.concrete.polygonOffsetFactor = -1;
    this.concrete.polygonOffsetUnits = -1;
    this.grass = textured(grassTexture(), 1.0);
    this.sand = textured(sandTexture(), 1.0);
    this.planks = textured(plankTexture(), 0.9);
    this.neon = new MeshBasicMaterial({ vertexColors: true, color: this.neonColor, side: DoubleSide, toneMapped: false });
    this.lampGlow = new MeshBasicMaterial({ color: 0xfff1c0, toneMapped: false });
    this.signal = new MeshBasicMaterial({ color: 0xffffff, toneMapped: false });
    this.signs = new MeshBasicMaterial({ map: signAtlasTexture, side: DoubleSide, toneMapped: false, transparent: false });

    const road = (kind: 'street' | 'avenue' | 'highway' | 'dirt' | 'bridge' | 'asphalt'): MeshStandardMaterial =>
      new MeshStandardMaterial({
        map: roadTexture(kind),
        roughness: 0.95,
        metalness: 0.0,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -2,
      });
    this.roads = {
      street: road('street'),
      avenue: road('avenue'),
      highway: road('highway'),
      dirt: road('dirt'),
      bridge: road('bridge'),
      asphalt: road('asphalt'),
    };
    this.setNight(0);
  }

  /** 0 = day (windows dark, neon dim), 1 = night (windows lit, neon full). */
  setNight(night01: number): void {
    // Defensive against NaN / out-of-range input: every value below is clamped and the
    // result is a pure function of the argument, so repeats and rewinds are exact.
    const n = Number.isFinite(night01) ? Math.max(0, Math.min(1, night01)) : 0;
    // Window shaders read one uniform; peak glow is a scalar so nothing recompiles.
    for (const m of this.windowMaterials) {
      const night = m.userData.night as NightUniforms | undefined;
      if (night) night.uNight.value = n;
    }
    // Dusk ramp: windows are dark in daylight and ease in together with neon/lamps.
    // Smootherstep rather than smoothstep so the slope at both ends is zero and the
    // brightest single-frame change over a whole cycle stays small (no "pop" at dusk).
    const ramp = smootherstep(n);
    this.walls.emissiveIntensity = ramp * WINDOW_GAIN.walls;
    this.deco.emissiveIntensity = ramp * WINDOW_GAIN.deco;
    this.glass.emissiveIntensity = ramp * WINDOW_GAIN.glass;
    // Neon reads as "off" plastic tubes by day and bright saturated light at night.
    this.neon.color.setScalar(0.18 + 0.82 * ramp).multiplyScalar(1.6);
    // Lamp housings: one brightness curve in the same ramp (no product of two ramps,
    // which would make the mid-dusk slope the steepest part of the cycle).
    const lamp = 0.2 + 0.8 * ramp;
    this.lampGlow.color.setRGB(lamp, lamp * 0.96, lamp * 0.82);
    this.signs.color.setScalar(0.35 + 0.65 * ramp);
  }

  dispose(): void {
    for (const t of [this.concreteWindows, this.decoWindows, this.glassWindows]) {
      t.map.dispose();
      t.emissiveMap.dispose();
    }
    for (const m of [this.walls, this.deco, this.glass, this.flat, this.concrete, this.grass, this.sand, this.planks, this.neon, this.lampGlow, this.signal, this.signs]) {
      m.dispose();
    }
    for (const m of Object.values(this.roads)) {
      m.map?.dispose();
      m.dispose();
    }
  }
}

function textured(map: Texture, roughness: number): MeshStandardMaterial {
  return new MeshStandardMaterial({ map, vertexColors: true, roughness, metalness: 0 });
}
