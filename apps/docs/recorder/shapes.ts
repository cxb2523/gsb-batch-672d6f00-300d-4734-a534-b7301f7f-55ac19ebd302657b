// Dimensions are in one local coordinate system. No lights, colors or DOM roles.
export function bakeShape({ size, corner = 0, lip = 1, section, dish }: { size: number[]; corner?: number; lip?: number; section?: number[][]; dish?: { opening: number; radius: number; barrel: number } }) {
  const [w, h, thickness] = size;
  if (
    size.length !== 3 ||
    !size.every((v) => Number.isFinite(v) && v > 0) ||
    !Number.isFinite(corner) ||
    corner < 0 ||
    corner > Math.min(w, h) / 2 ||
    !Number.isFinite(lip) ||
    lip <= 0 ||
    lip > Math.min(w / 2, h / 2, thickness)
  )
    throw Error("Invalid plate dimensions");
  // Optional measured meridian: 65 [drop, normal angle] samples at 1/8 unit.
  let edge: number[] = [];
  if (section) {
    if (
      section.length !== 65 ||
      !section.every(
        (v, i) =>
          v.length === 2 &&
          v.every(Number.isFinite) &&
          v[0] >= 0 &&
          v[1] >= 0 &&
          v[1] <= Math.PI / 2 &&
          (!i || v[0] <= section[i - 1][0]),
      ) ||
      section[0][0] <= 0 ||
      section[section.length - 1][0] !== 0
    )
      throw Error("Invalid edge section");
    const inverse = Array.from({ length: 257 }, (_, i) => {
      const depth = section[0][0] * (i / 256) ** 2;
      const j = section.findIndex(([drop]) => drop <= depth);
      if (j <= 0) return 0;
      const a = section[j - 1][0],
        b = section[j][0];
      return (j - 1 + (a - depth) / (a - b)) / 8;
    });
    edge = [...section.flat(), ...inverse];
  }
  const { opening = 0, radius = 1, barrel = 0 } = dish ?? {};
  if (
    ![opening, radius, barrel].every(Number.isFinite) ||
    opening < 0 ||
    barrel < 0 ||
    opening >= radius ||
    opening + lip > w / 2 ||
    barrel + opening + lip > h / 2 ||
    radius - Math.sqrt(radius * radius - opening * opening) >= thickness
  )
    throw Error("Dish must fit within the plate");
  // One radial section serves both a spherical cut and the ends of a capsule.
  const slope = Array.from({ length: 129 }, (_, i) => {
    const t = ((opening + 0.55) * i) / 128;
    return t / Math.sqrt(Math.max(1, radius * radius - t * t));
  });
  return Object.freeze({
    size: Object.freeze([...size]),
    corner,
    lip,
    edge: Object.freeze(edge),
    opening,
    barrel,
    slope: Object.freeze(slope),
  });
}
