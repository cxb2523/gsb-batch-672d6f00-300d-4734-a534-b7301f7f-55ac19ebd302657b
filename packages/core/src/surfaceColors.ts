import type { SurfaceColors } from "./types/material.js";

const registered = new WeakSet<Document>();
const normalizers = new WeakMap<Document, HTMLSpanElement>();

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

/** One persistent srgb normalizer per document; lives outside observed subtrees. */
function normalizer(document: Document) {
  let probe = normalizers.get(document);
  if (!probe?.isConnected) {
    probe = document.createElement("span");
    probe.dataset.oynProbe = "";
    probe.setAttribute("aria-hidden", "true");
    probe.style.cssText = "display:none!important";
    document.documentElement.append(probe);
    normalizers.set(document, probe);
  }
  return probe;
}

function parseChannels(color: string): SurfaceColors["rgba"] {
  const channels = /^color\(srgb (.+)\)$/
    .exec(color)?.[1]
    .split(/[\s/]+/)
    .map((channel) => Math.max(0, Math.min(1, Number(channel) || 0)));
  return channels
    ? [channels[0], channels[1], channels[2], channels[3] ?? 1]
    : [0, 0, 0, 0];
}

export function readSurfaceColors(
  element: HTMLElement,
  systemDark: boolean,
): SurfaceColors {
  registerSurfaceColor(element.ownerDocument);
  const style = getComputedStyle(element);
  const scheme = style.colorScheme.split(/\s+/);
  const light = scheme.includes("light");
  const dark = scheme.includes("dark");
  const raw = style.getPropertyValue("--oyn-surface-color").trim();
  let color: string;
  if (raw && !/var\(|light-dark\(|currentcolor/i.test(raw)) {
    // The registered token is fully resolved on the element; normalize it
    // without touching the element's subtree.
    const probe = normalizer(element.ownerDocument);
    probe.style.color = "";
    probe.style.color = `color(from ${raw} srgb r g b / alpha)`;
    color = getComputedStyle(probe).color;
    probe.style.color = "";
  } else {
    // Unresolved references (an unregistered or foreign token) need the
    // element's own context; sample with a transient probe.
    const probe = element.ownerDocument.createElement("span");
    probe.dataset.oynProbe = "";
    probe.style.cssText =
      "all:inherit!important;display:none!important;--oyn-surface-color:inherit!important;color:color(from var(--oyn-surface-color) srgb r g b / alpha)!important";
    element.append(probe);
    try {
      color = getComputedStyle(probe).color;
    } finally {
      probe.remove();
    }
  }
  return {
    scheme: (light !== dark ? dark : systemDark) ? "dark" : "light",
    rgba: parseChannels(color),
  };
}
