## Ceramic

### Shape and interaction

Measure elevation from the surrounding surface in CSS pixels. Positive values raise the face, zero sits flush and negative values form a recess. Scale corner radius with the control and subtract the inset for nested corners.

On a recessed surface, `insetWallWidth` sets the horizontal distance in CSS pixels from the opening to the flat floor. Deeper presses steepen the wall within that width. The wall is steepest at the opening and follows a rational curve into the flat floor. Set `pointerGlowStrength` to 0 to turn off all three moving reflections. Increasing recess depth changes the wall normals and lamp distance. The flat floor keeps its pigment color.

| Control | At rest | Hover or keyboard focus | Held down |
| --- | --- | --- | --- |
| Primary and Secondary Button | Raised | Lifts | Uses the pressed height |
| Ghost Button and unselected Side Nav item | Flush | Uses the hover height | Uses the pressed height |
| Selected Side Nav item | Raised Secondary or Primary face | Lifts | Uses the pressed height |

Show interaction through relief and light. Avoid painted borders, outlines and text underlines. A quick press should reach its pressed height before release.

### Finish and light

Set `--oyn-surface-color` in CSS for a pigmented Ceramic face. The engine supplies its resolved sRGB channels at binding and on theme changes.

- **Elevation brightness.** Set `elevationBrightness` to blend the whole Ceramic surface toward white above the page or black below it in light mode. In dark mode, only recesses brighten, in proportion to their depth. A value of `0.01` blends by 1% per pixel of elevation, up to 100%. Transparent recesses shade the background beneath them, so nested recesses compound. At zero elevation the color stays the same. Set the strength to `0` to turn it off.
- **Face shading.** Raised and recessed surfaces share a broad directional fill that follows the Key light. A raised face uses its gentle crown slope. A recess uses the wall normals and has a level floor. Its center retains the pigment color, and the curved sides lighten or darken as the pointer moves. This fill also shades transparent surfaces and stays visible on distant cards. Adjust `raisedDirectionalShading` and `recessedDirectionalShading` independently from 0 (off) to 4. Glaze reflections are controlled separately.
- **Edge reflections.** Increase `sideDiffuserRadius` to widen the Edge light so more distant shoulders catch it. Its radius and height (`sideLightHeight`) are measured in CSS pixels. A zero radius disables the Edge light.
- **Reflections.** The glaze reflects the Key light and Edge light. The Key light has a bright core and a dimmer surrounding diffuser. Both reflect in the same glaze and share a position, height and brightness. Set `hoverKeyLightScale` to dim both reflections while the pointer is over the surface or its children. For example, `0.15` keeps 15% of their intensity on hover. The default is `1`. A fully transparent surface suppresses both Key light reflections at every pointer position and still reflects the Edge light. Set their radii independently in CSS pixels with `coreRadius` and `mainDiffuserRadius`. Both lights follow the pointer and share `pointerGlowStrength`. The face, bevel, recessed wall and joined groove use their geometric normals and the same dielectric interface (index 1.5). At normal incidence a white slab transmits about 2.8% of the background and a black slab about 0.3%, using Beer–Lambert attenuation. `rim` sets the width of the rounded shoulder. Its cubic shoulder factor joins the gently crowned face with continuous curvature and reaches a vertical tangent at the CSS outline. All surfaces also reflect the Room light, a fixed environment brightest near the horizon. Set `roomLightStrength` to adjust that reflection. It defaults to 1 and turns off at 0.
- **Ground glow.** Hovering a raised surface adds a white glow in dark sections. Light sections show the cast and contact shadows alone. The surface follows the section’s CSS `color-scheme`.
- **Shadow.** `shadowDistanceLimit` sets the lateral Shadow light offset that the shadow projection approaches as the pointer moves away (default 640 CSS pixels). Lowering the Shadow light to the raised face fades out the cast shadow. Contact shadows stay close to the face. A zero distance limit keeps the cast shadow centered.
- **Loading.** On a recessed face, enable `wallLight` and drive `setWallLightPosition` from −1 (left) to 1 (right). Hold it at 0 for reduced motion.

### Joined edges

`ButtonGroup` places keys edge to edge. Each key forms half of the shared groove and moves independently. For custom groups, remove the gap, square the touching corners and set `--oyn-ceramic-join-start: 1` or `--oyn-ceramic-join-end: 1` on each joined side. Set `--oyn-ceramic-join-axis: y` for a column. Tabs use one raised indicator sliding inside a recessed track.

## Machined surfaces

Bind `machined` to a rounded DOM host. Set a uniform circular corner radius in CSS; the material reads it when the host is measured. The signed relief is relative to the shorter side. A negative value forms an inset edge. Use `satin` for a grained metal face, `polymer` for a matte cap, `polished` for reflective hardware, or `glass` for a dark glazed display. Glass shades its own face and rim; it does not refract content behind the host.

```ts
import { createEngine, createSurface } from "@oyn/core";
import { machined } from "@oyn/materials";

const engine = createEngine();
const surface = createSurface(engine, {
  material: machined,
  props: { finish: "satin", color: "#dadbdd", relief: 0.025 },
});
surface.bind(document.querySelector("button"));
engine.start();
```

For a curved cord, bind `filament` to its rectangular bounding element. Supply seven `[x, y]` points in host-relative coordinates: two cubic Bézier segments share point four. The tube radius is a fraction of the shorter side, greater than zero and at most 0.5. Leave room for the curve inside the host. Give each host native CSS for when WebGPU is unavailable.

### Shadows between adjacent parts

Bind `keybed` to the surface below a group of raised parts. Give it their rounded footprints in the receiver’s CSS-pixel coordinates: `{ x, y, width, height, radius, rise }`. Measure those footprints again when the layout changes. The receiver estimates how much of the overhead light and sky the surrounding parts block, including at junctions. It supports up to 32 axis-aligned parts with uniform corner radii.

When a machined part casts onto this receiver, use `castShadow: false` on that part. Its top and bevel still render. Use the same rise for both surfaces: a machined face's relative relief is `rise / Math.min(width, height)`.

Use `section: "barrel"` on an upright cylindrical part such as a cable plug. Its face curves across the host width; the CSS outline still sets the silhouette. Omit it for the default plate section.
