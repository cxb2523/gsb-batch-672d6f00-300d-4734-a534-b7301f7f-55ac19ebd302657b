"use client";

import {
  Children,
  createContext,
  isValidElement,
  useCallback,
  useContext,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type MouseEvent,
  type ReactNode,
} from "react";
import { useButtonSurface } from "./button";
import "./side-nav.css";

type Navigation = {
  currentHref?: string;
  pendingHref?: string;
  navigate: (event: MouseEvent<HTMLAnchorElement>, href: string) => void;
};

const NavigationContext = createContext<Navigation | null>(null);

type ItemProps = ComponentProps<"a"> & { href: string; icon: ReactNode };

export function SideNavItem({
  href,
  icon,
  children,
  onClick,
  ref,
  ...props
}: ItemProps) {
  const nav = useContext(NavigationContext);
  if (!nav) throw new Error("SideNavItem requires a SideNav.");
  const current = href === nav.currentHref;
  const pending = href === nav.pendingHref;
  const face = useButtonSurface("ghost", ref, { loading: pending });
  return (
    <a
      {...props}
      {...(current ? { ref } : face)}
      href={href}
      onClick={(event) => {
        onClick?.(event);
        nav.navigate(event, href);
      }}
      data-oyn-nav-link=""
      aria-current={current ? "page" : undefined}
      aria-busy={pending || undefined}
    >
      <span data-oyn-nav-icon="" aria-hidden="true">
        {icon}
      </span>
      <span data-oyn-nav-label="">{children}</span>
    </a>
  );
}

export function SideNav({
  currentHref: controlledHref,
  defaultHref,
  selectionVariant = "secondary",
  onNavigate,
  children,
  ...props
}: ComponentProps<"nav"> & {
  currentHref?: string;
  defaultHref?: string;
  selectionVariant?: "secondary" | "primary";
  onNavigate?: (href: string) => void | Promise<void>;
}) {
  const [selected, setSelected] = useState(defaultHref);
  const [pendingHref, setPendingHref] = useState<string>();
  const latest = useRef(0);
  const currentHref = controlledHref ?? selected;
  const interactionTarget = useCallback(
    (host: HTMLElement) =>
      host.parentElement!.querySelector<HTMLElement>(
        ':scope > a[aria-current="page"]',
      ) ?? host,
    // The material attaches its gesture listeners to the current link.
    [currentHref],
  );
  const surface = useButtonSurface(selectionVariant, undefined, {
    interactionTarget,
    loading: pendingHref !== undefined && pendingHref === currentHref,
  });
  const index = Children.toArray(children).findIndex(
    (child) =>
      isValidElement<ItemProps>(child) && child.props.href === currentHref,
  );

  async function navigate(event: MouseEvent<HTMLAnchorElement>, href: string) {
    const link = event.currentTarget;
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      link.hasAttribute("download") ||
      (link.target && link.target !== "_self")
    )
      return;
    if (onNavigate) event.preventDefault();
    const completion = onNavigate?.(href);
    const request = ++latest.current;
    if (completion) {
      setPendingHref(href);
      try {
        await completion;
      } catch {
        // A rejected navigation leaves the current page selected.
        return;
      } finally {
        if (request === latest.current) setPendingHref(undefined);
      }
    } else {
      setPendingHref(undefined);
    }
    if (request === latest.current && controlledHref === undefined)
      setSelected(href);
  }

  return (
    <NavigationContext.Provider value={{ currentHref, pendingHref, navigate }}>
      <nav {...props} data-oyn-side-nav="">
        {index >= 0 && (
          <span
            {...surface}
            aria-hidden="true"
            data-oyn-button={selectionVariant}
            data-oyn-nav-indicator=""
            style={{ "--oyn-nav-index": index } as CSSProperties}
          />
        )}
        {children}
      </nav>
    </NavigationContext.Provider>
  );
}
