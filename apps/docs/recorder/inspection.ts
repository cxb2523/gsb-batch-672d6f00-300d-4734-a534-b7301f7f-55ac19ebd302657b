export function createInspection(root: HTMLElement, signal: AbortSignal) {
  type Entry = { show: (visible: boolean) => void; target?: HTMLElement; caption?: [string, string] };
  const entries: Entry[] = [];
  const mode = root.querySelector<HTMLInputElement>(".mode input")!;
  const note = root.querySelector<HTMLElement>(".annotation")!;
  const path = root.querySelector<SVGPathElement>(".leader path")!;
  const housing = root.querySelector<HTMLElement>(".housing")!;
  let selected: Entry | undefined,
    inspecting = false;
  function drawLeader() {
    if (!selected?.target) return;
    const a = selected.target.getBoundingClientRect();
    const b = note.getBoundingClientRect();
    const origin = path.ownerSVGElement!.getBoundingClientRect();
    const x = a.left + a.width / 2 - origin.left;
    const y = a.top + a.height / 2 - origin.top;
    const end = b.left - origin.left - 4;
    const bottom = b.top + b.height / 2 - origin.top;
    const bend = Math.min(24, Math.abs(bottom - y));
    const elbow = end > x ? end - bend : end + bend;
    path.setAttribute("d", `M${x} ${y} L${elbow} ${bottom} H${end}`);
  }
  function refresh(target: EventTarget | null) {
    const next =
      !mode.checked ?
      entries.find(
        (e) => e.target && target instanceof Element && e.target === target.closest("[data-inspect-part]"),
      ) : undefined;
    if (selected === next && inspecting === !mode.checked) return;
    inspecting = !mode.checked;
    selected = next;
    root.toggleAttribute("data-wire", inspecting);
    for (const entry of entries) {
      entry.show(mode.checked || entry === selected);
    }
    note.replaceChildren();
    if (selected?.caption) {
      const finish = document.createElement("strong");
      const tag = document.createElement("code");
      [finish.textContent, tag.textContent] = selected.caption;
      note.append(finish, tag);
      drawLeader();
      if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
        note.animate([{ opacity: 0, translate: "0 4px" }, { opacity: 1, translate: "0" }], { duration: 180 });
        path.animate([{ strokeDashoffset: 1 }, { strokeDashoffset: 0 }], {
          duration: 280,
        });
      }
    } else path.removeAttribute("d");
  }
  mode.addEventListener("change", () => refresh(null), { signal });
  for (const event of ["pointerover", "focusin", "pointerdown"])
    housing.addEventListener(
      event,
      (e) => {
        if (!mode.checked) refresh(e.target);
      },
      { signal },
    );
  housing.addEventListener(
    "pointerleave",
    () => {
      if (!mode.checked) refresh(null);
    },
    { signal },
  );
  housing.addEventListener(
    "focusout",
    (e) => {
      if (!mode.checked) refresh(e.relatedTarget);
    },
    { signal },
  );
  window.addEventListener("resize", drawLeader, { signal });
  return (show: Entry["show"], target?: HTMLElement, caption?: [string, string]) => {
    if (target) target.dataset.inspectPart = "";
    entries.push({ show, target, caption });
    show(true);
  };
}
