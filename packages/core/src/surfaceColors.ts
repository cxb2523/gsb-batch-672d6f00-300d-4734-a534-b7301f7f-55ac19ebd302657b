import type { SurfaceColors } from "./types/material.js";

const registered = new WeakSet<Document>();

function registerSurfaceColor(document: Document) {
  if (registered.has(document)) return;
  try {
    document.defaultView!.CSS.registerProperty({
      name: "--oyn-surface-color",
      syntax: "<color>",
      inherits: false,
      initialValue: "transparent",
    });
  } catch (error) {
    // Another copy of Core may already have registered the token.
    if ((error as DOMException).name !== "InvalidModificationError") throw error;
  }
  registered.add(document);
}

export function readSurfaceColors(
  element: HTMLElement,
  systemDark: boolean,
): SurfaceColors {
  registerSurfaceColor(element.ownerDocument);
  const probe = element.ownerDocument.createElement("span");
  probe.style.cssText =
    "all:inherit!important;display:none!important;--oyn-surface-color:inherit!important;color:color(from var(--oyn-surface-color) srgb r g b / alpha)!important";
  element.append(probe);
  try {
    const style = getComputedStyle(probe);
    const scheme = style.colorScheme.split(/\s+/);
    const light = scheme.includes("light");
    const dark = scheme.includes("dark");
    const channels = /^color\(srgb (.+)\)$/
      .exec(style.color)?.[1]
      .split(/[\s/]+/)
      .map((channel) => Math.max(0, Math.min(1, Number(channel) || 0)));
    return {
      scheme: (light !== dark ? dark : systemDark) ? "dark" : "light",
      rgba: channels
        ? [channels[0], channels[1], channels[2], channels[3] ?? 1]
        : [0, 0, 0, 0],
    };
  } finally {
    probe.remove();
  }
}
