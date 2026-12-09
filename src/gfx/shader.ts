/**
 * Shader-side helpers for the city's day/night lighting.
 *
 * Windows and neon are driven purely by uniforms and scalar material properties on
 * already-compiled materials, so advancing the clock never rebuilds geometry, regenerates
 * textures or recompiles a program. A hundred laps of the cycle allocate exactly what the
 * first one did.
 */
import type { MeshStandardMaterial } from 'three';

/** GLSL-compatible smoothstep on the CPU (clamped Hermite ramp). */
export function smoothstep(x: number, min: number, max: number): number {
  if (max === min) return x < min ? 0 : 1;
  const t = Math.min(1, Math.max(0, (x - min) / (max - min)));
  return t * t * (3 - 2 * t);
}

/**
 * Quintic ease-in/out across [0, 1]: zero slope at both ends, so driving a brightness
 * curve through it never produces a visible step where the ramp starts or stops.
 */
export function smootherstep(x: number): number {
  const t = Math.min(1, Math.max(0, x));
  return t * t * t * (t * (t * 6 - 15) + 10);
}

/** The uniform shared by every window material in the city. */
export interface NightUniforms {
  /** 0 = daylight, 1 = fully lit. Written once per frame from `DayNight.night01`. */
  uNight: { value: number };
}

/**
 * Patches a `MeshStandardMaterial` that draws the window atlas so each window cell turns
 * on at its own point in the dusk ramp:
 *
 *  - `emissiveMap` masks which cells *can* be lit (baked into the texture, never rebuilt).
 *  - a per-cell hash gives every window a deterministic key in [0, 1].
 *  - a cell is lit once `uNight` passes its key, so the *fraction* of lit windows rises
 *    from 0 at dusk to every masked window at `uNight = 1`.
 *  - brightness eases up with the same ramp and is clamped at `uNight = 1`, so deep night
 *    is the brightest it gets and never keeps climbing.
 *
 * `uNight` derives only from the current clock value, so rewinding the clock lights exactly
 * the windows a forward pass lit at that hour, and no per-window state is ever stored.
 */
export function applyWindowNightShader(material: MeshStandardMaterial): NightUniforms {
  const night: NightUniforms = { uNight: { value: 0 } };
  material.userData.night = night;
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uNight = night.uNight;
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <emissivemap_pars_fragment>',
        `#include <emissivemap_pars_fragment>
uniform float uNight;
// One 4x4 grid of windows per texture repeat (see windowTextures): hash the cell.
float windowKey( vec2 cell ) {
  return fract( sin( dot( cell, vec2( 12.9898, 78.233 ) ) ) * 43758.5453 );
}`,
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#ifdef USE_EMISSIVEMAP
	vec4 emissiveColor = texture2D( emissiveMap, vEmissiveMapUv );
	vec2 nightCell = floor( vEmissiveMapUv * 4.0 );
	// Staggered turn-on: an earlier window key means the window lights up sooner.
	float nightKey = windowKey( nightCell ) * 0.85;
	float nightOn = smoothstep( nightKey, nightKey + 0.15, uNight );
	// Roof and parapet caps reuse the wall UVs; keep them from glowing like windows.
	#ifndef FLAT_SHADED
	nightOn *= 1.0 - smoothstep( 0.55, 0.85, abs( vNormal.y ) );
	#endif
	totalEmissiveRadiance *= emissiveColor.rgb * nightOn;
#endif`,
      );
  };
  // Pin the program cache key: every window material shares this exact source, so the
  // renderer compiles one program instead of one per material instance.
  material.customProgramCacheKey = () => 'city-window-night-v1';
  return night;
}
