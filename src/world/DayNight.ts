import { Color, DirectionalLight, Fog, HemisphereLight, MathUtils, Vector3 } from 'three';
import { Sky } from 'three/addons/objects/Sky.js';
import { Config } from '../core/Config';
import type { Game } from '../core/Game';
import { smoothstep } from '../gfx/shader';

const DN = Config.dayNight;

interface ColorKey {
  e: number;
  c: [number, number, number];
}

const HORIZON_KEYS: ColorKey[] = [
  { e: -0.5, c: [0.015, 0.02, 0.05] },
  { e: -0.12, c: [0.08, 0.05, 0.14] },
  { e: -0.03, c: [0.42, 0.2, 0.38] },
  { e: 0.04, c: [0.98, 0.5, 0.28] },
  { e: 0.14, c: [0.98, 0.72, 0.5] },
  { e: 0.35, c: [0.86, 0.84, 0.82] },
  { e: 0.7, c: [0.68, 0.8, 0.94] },
];

const SUN_KEYS: ColorKey[] = [
  { e: -0.05, c: [1.0, 0.35, 0.18] },
  { e: 0.05, c: [1.0, 0.55, 0.28] },
  { e: 0.18, c: [1.0, 0.8, 0.55] },
  { e: 0.45, c: [1.0, 0.97, 0.9] },
];

/** Peak depth of the sun's elevation below the horizon in the middle of the night. */
const NIGHT_DIP = 0.75;

/**
 * Sun/moon, sky dome, fog and ambient light driven by the game clock. Exposes
 * `night01` (0 = lamps off, 1 = lamps on) that the world uses for windows, lamps and neon.
 *
 * Every value here is a pure function of `time.hour` (no fade state, no integrator), so
 * fast-forwarding, rewinding or jumping the clock lands on the same lighting as playing
 * through it, with no accumulated offset or leftover state from a previous lap.
 */
export class DayNight {
  readonly sun: DirectionalLight;
  readonly hemi: HemisphereLight;
  readonly sky: Sky;
  readonly fog: Fog;
  readonly sunDirection = new Vector3(0, 1, 0);
  /** Sine of the sun elevation (negative below the horizon). */
  sunElevation = 0;
  night01 = 0;
  readonly horizonColor = new Color();
  private readonly sunColor = new Color();
  private readonly moonColor = new Color(0.55, 0.65, 1.0);
  private readonly tmpColor = new Color();
  /** Deep night dome colour and how much of it replaces the physical sky (uniforms). */
  private readonly nightSkyColor = { value: new Color(0.035, 0.055, 0.115) };
  private readonly nightSkyMix = { value: 0 };

  constructor(private readonly game: Game) {
    this.sun = new DirectionalLight(0xffffff, DN.sunIntensityDay);
    this.sun.castShadow = Config.render.shadows;
    const sh = this.sun.shadow;
    sh.mapSize.set(Config.render.shadowMapSize, Config.render.shadowMapSize);
    sh.camera.near = 1;
    sh.camera.far = 500;
    sh.camera.left = -Config.render.shadowHalfExtent;
    sh.camera.right = Config.render.shadowHalfExtent;
    sh.camera.top = Config.render.shadowHalfExtent;
    sh.camera.bottom = -Config.render.shadowHalfExtent;
    sh.camera.updateProjectionMatrix();
    sh.bias = -0.0006;
    sh.normalBias = 0.03;
    game.scene.add(this.sun, this.sun.target);

    this.hemi = new HemisphereLight(0xbfd8ff, 0x4a4030, DN.hemiIntensityDay);
    game.scene.add(this.hemi);

    this.sky = new Sky();
    this.sky.scale.setScalar(20000);
    this.sky.name = 'sky';
    // Night sky tint: the Preetham model alone goes black once the sun is below the
    // horizon, which reads as a hard black lid over the hazy dusk horizon. Mix in a deep
    // blue dome colour by *sun elevation* (a continuous value), so the sky darkens
    // smoothly from day through dusk into night with no visible edge at any hour.
    this.sky.material.onBeforeCompile = (shader) => {
      shader.uniforms.uNightSky = this.nightSkyColor;
      shader.uniforms.uNightSkyMix = this.nightSkyMix;
      shader.fragmentShader = shader.fragmentShader
        .replace(
          'void main() {',
          `uniform vec3 uNightSky;
uniform float uNightSkyMix;
void main() {`,
        )
        .replace(
          'gl_FragColor = vec4( texColor, 1.0 );',
          `// Night dome: brighter overhead-to-horizon gradient, blended by sun elevation.
	vec3 nightDome = uNightSky * ( 1.0 + 1.2 * pow( 1.0 - clamp( abs( direction.y ), 0.0, 1.0 ), 2.0 ) );
	texColor = mix( texColor, nightDome, uNightSkyMix );
	gl_FragColor = vec4( texColor, 1.0 );`,
        );
    };
    this.sky.material.customProgramCacheKey = () => 'city-sky-night-v1';
    game.scene.add(this.sky);

    this.fog = new Fog(0xffffff, DN.fogNear, DN.fogFar);
    game.scene.fog = this.fog;
    this.update(0, null);
  }

  /**
   * Sun/moon path as one continuous function of the hour.
    *
   * `bodyElevation` positions the directional light: the sun rises at `sunriseHour`,
   * peaks at solar noon and touches the horizon exactly at `sunsetHour`; the moon then
   * rises over the same seam, peaks at midnight and touches the horizon again at
   * `sunriseHour`. Both halves meet at elevation 0, so the light never flips sides or
   * pops in a single frame, and neither body ever shines from below the ground.
   *
   * `sunElevation` is the sun's own height for the atmosphere: it equals the body by day
   * and continues below the horizon through the night, so the sky, fog and window ramp
   * darken through a continuous curve instead of a midnight-like number appearing at dusk.
   */
  private orbit(hour: number): { bodyElevation: number; sunElevation: number; azimuth: number } {
    const h = ((hour % 24) + 24) % 24;
    const dayLen = DN.sunsetHour - DN.sunriseHour;
    const nightLen = 24 - dayLen;
    // Azimuth advances a full turn over 24 h; zero at sunrise (east), π at sunset (west).
    const azimuth = (2 * Math.PI * ((h - DN.sunriseHour + 24) % 24)) / 24;
    if (h >= DN.sunriseHour && h <= DN.sunsetHour) {
      const elev = Math.sin((Math.PI * (h - DN.sunriseHour)) / dayLen) * 1.15;
      return { bodyElevation: elev, sunElevation: elev, azimuth };
    }
    const g = h > DN.sunsetHour ? (h - DN.sunsetHour) / nightLen : (h + 24 - DN.sunsetHour) / nightLen;
    const arc = Math.sin(Math.PI * g);
    return { bodyElevation: arc * 0.9, sunElevation: -arc * NIGHT_DIP, azimuth };
  }

  update(_dt: number, focus: Vector3 | null): void {
    const { bodyElevation, sunElevation, azimuth } = this.orbit(this.game.time.hour);
    const bodySin = Math.sin(bodyElevation);
    const cosE = Math.cos(bodyElevation);
    this.sunDirection.set(Math.cos(azimuth) * cosE, bodySin, 0.45 * Math.sin(azimuth) * cosE).normalize();
    // Atmosphere / lamps / windows keyed to the sun's own height (negative at night).
    const e = (this.sunElevation = Math.sin(sunElevation));

    // Windows, neon, lamps and signs all ramp on this single number, so every district
    // lights up together at the same time of day.
    this.night01 = 1 - smoothstep(e, DN.lampsOnElevation, DN.lampsOffElevation);

    // One directional light serves as both sun and moon. The cross-fade keys on the sun's
    // own elevation: it is positive all day, passes through 0 exactly at the seam and is
    // negative all night, so the handoff is continuous and the moon holds the light for
    // the whole night (only a narrow band around the seam is mixed).
    const moon = smoothstep(e, 0.05, -0.05);
    sampleKeys(SUN_KEYS, e, this.sunColor);
    this.sun.color.copy(this.sunColor).lerp(this.moonColor, moon);
    // The sun fades out (and reddens) in its last degrees; the moon keeps steady light.
    const sunAmount = MathUtils.clamp(0.45 + e / 0.2, 0.2, 1) * (1 - moon);
    const moonAmount = MathUtils.clamp(0.55 + 0.45 * Math.max(0, bodySin / 0.9), 0.55, 1) * moon;
    this.sun.intensity = DN.sunIntensityDay * sunAmount + DN.moonIntensity * moonAmount;

    const target = focus ?? this.sun.target.position;
    this.sun.target.position.copy(target);
    this.sun.position.copy(target).addScaledVector(this.sunDirection, 160);

    // Sky dome and fog, blended by sun elevation only (no day/night branch to switch on).
    const u = this.sky.material.uniforms;
    (u.sunPosition.value as Vector3).copy(this.sunDirection);
    const duskness = 1 - smoothstep(e, 0.0, 0.3);
    u.turbidity.value = 3 + 5 * duskness;
    u.rayleigh.value = 1.2 + 2.3 * duskness;
    u.mieCoefficient.value = 0.004 + 0.02 * duskness;
    u.mieDirectionalG.value = 0.8 + 0.13 * duskness;
    // Blend the deep-blue night dome in as the sun drops; tied to elevation, so it fades
    // through dusk and dawn instead of switching off.
    this.nightSkyMix.value = 1 - smoothstep(e, -0.3, 0.12);
    // The Sky model already hides the disc below the horizon; keep it on so the sun
    // visibly sets and rises instead of popping in.
    u.showSunDisc.value = 1;

    sampleKeys(HORIZON_KEYS, e, this.horizonColor);
    this.fog.color.copy(this.horizonColor);
    this.fog.near = DN.fogNear;
    // Dusk shortens the visible range; the fog distance follows night01 so it never steps.
    this.fog.far = DN.fogFar * (1 - 0.25 * this.night01);

    // Hemisphere: sky tint above, warm ground bounce below; deep blue at night.
    const dayAmount = smoothstep(e, -0.12, 0.2);
    this.hemi.intensity = MathUtils.lerp(DN.hemiIntensityNight, DN.hemiIntensityDay, dayAmount);
    this.tmpColor.setRGB(0.3, 0.38, 0.65).lerp(this.horizonColor, 0.3 + 0.35 * dayAmount);
    this.hemi.color.copy(this.tmpColor);
    this.hemi.groundColor.setRGB(0.12, 0.1, 0.14).lerp(this.tmpColor.setRGB(0.55, 0.45, 0.35), dayAmount);
  }

  dispose(): void {
    this.game.scene.remove(this.sun, this.sun.target, this.hemi, this.sky);
    this.sky.material.dispose();
    this.sky.geometry.dispose();
    this.sun.dispose();
    this.hemi.dispose();
    this.game.scene.fog = null;
  }
}

function sampleKeys(keys: ColorKey[], e: number, out: Color): Color {
  if (e <= keys[0].e) return out.setRGB(...keys[0].c);
  for (let i = 0; i + 1 < keys.length; i++) {
    if (e <= keys[i + 1].e) {
      const t = smoothstep(e, keys[i].e, keys[i + 1].e);
      const a = keys[i].c;
      const b = keys[i + 1].c;
      return out.setRGB(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t);
    }
  }
  const last = keys[keys.length - 1].c;
  return out.setRGB(...last);
}
