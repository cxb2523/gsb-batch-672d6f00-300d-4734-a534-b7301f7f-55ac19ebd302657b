import { expect, test } from "bun:test";
import { generateCity, TOWN_CHARACTERS, RoadGeometry } from "../src/index";
import { trimmedSamples, sampleAt } from "../src/core/network";

/** Every painted vertex as [x, y, z]. */
function paintVertices(city: ReturnType<typeof generateCity>): number[] {
  return new RoadGeometry(city.terrain).buildArrays().paint!.position as unknown as number[];
}

function pointInPolygon(poly: readonly (readonly [number, number])[], x: number, z: number): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i]![0],
      zi = poly[i]![1],
      xj = poly[j]![0],
      zj = poly[j]![1];
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

test("a road's centre line is carried through every two-arm junction", () => {
  let junctions = 0;
  for (let seed = 1; seed <= 12; seed++) {
    for (const character of TOWN_CHARACTERS) {
      const city = generateCity({ seed, character });
      const verts = paintVertices(city);
      for (const junction of city.layout.junctions) {
        if (junction.arms.length !== 2 || junction.seam) continue;
        // Hairpins whose two arms leave the node the same way are not through roads.
        const [a, b] = junction.arms;
        if (a.dx * b.dx + a.dz * b.dz > 0.35) continue;
        if (a.section.centre === "none" || b.section.centre === "none") continue;
        if (a.section.inner !== 0 || b.section.inner !== 0) continue;
        junctions++;
        const painted = (() => {
          for (let o = 0; o < verts.length; o += 3) {
            const x = verts[o]!;
            const z = verts[o + 2]!;
            // A painted vertex on the junction's asphalt, off the node itself and away from an edge.
            if (pointInPolygon(junction.outline, x, z) && Math.hypot(x - junction.node.x, z - junction.node.z) > 0.4) return true;
          }
          return false;
        })();
        expect(painted).toBe(true);
      }
    }
  }
  expect(junctions).toBeGreaterThan(50);
});

test("through-junction paint meets each road's own line with no gap", () => {
  const city = generateCity({ seed: 2, character: "city" });
  const verts = paintVertices(city);
  const hasVertex = (x: number, y: number, z: number): boolean => {
    for (let o = 0; o < verts.length; o += 3)
      if (Math.abs(verts[o]! - x) < 1e-4 && Math.abs(verts[o + 1]! - y) < 1e-4 && Math.abs(verts[o + 2]! - z) < 1e-4) return true;
    return false;
  };
  const junction = city.layout.junctions.find((j) => j.node.id === 22)!;
  expect(junction.arms.length).toBe(2);
  for (const arm of junction.arms) {
    if (arm.section.centre !== "double") continue;
    const laid = city.layout.roads[arm.road]!;
    const samples = trimmedSamples(laid);
    const end = arm.end === 0 ? samples[0]! : samples[samples.length - 1]!;
    const s = arm.end === 1 ? end.s - 0.5 : end.s + 0.5;
    const sp = sampleAt(samples, Math.max(samples[0]!.s, Math.min(samples[samples.length - 1]!.s, s)));
    // The double yellow ends half a metre back from the trimmed end; its edge vertices must exist,
    // shared by the road's own paint and the ribbon carried through the junction.
    const y = sp.y + 0.02 + 0.008;
    for (const centre of [-0.1, 0.1])
      for (const half of [-0.055, 0.055]) {
        const d = centre + half;
        const x = sp.x - sp.dz * d;
        const z = sp.z + sp.dx * d;
        expect(hasVertex(x, y, z)).toBe(true);
      }
  }
});

test("through-junction paint is deterministic for a seed", () => {
  const a = paintVertices(generateCity({ seed: 42, character: "city" }));
  const b = paintVertices(generateCity({ seed: 42, character: "city" }));
  expect(a).toEqual(b);
});
