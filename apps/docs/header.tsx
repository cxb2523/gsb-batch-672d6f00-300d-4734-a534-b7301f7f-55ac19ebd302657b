"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Button } from "@/components/ui/oyn/button";
import { ThemeSwitch } from "../theme-switch";

import { profiles } from "./project-profiles";

export function Header() {
  const path = usePathname();
  return (
    <header className="site-header">
      <nav
        aria-label="Main navigation"
        className="main-nav"
      >
        <Link
          href="/"
          aria-label="oyn home"
          className="header-wordmark"
        />
        {[
          ["Docs", "/docs/"],
          ["Components", "/components/"],
        ].map(([label, href]) => {
          const current =
            path === href
              ? "page"
              : path.startsWith(href)
                ? "location"
                : undefined;
          return (
            <Button
              key={href}
              variant="ghost"
              render={<Link href={href} />}
              aria-current={current}
              className="nav-link"
            >
              {label}
            </Button>
          );
        })}
      </nav>
      <div className="header-actions">
        {path !== "/" && <ThemeSwitch />}
        <nav aria-label="Project links" className="project-links">
          {profiles.map(({ name, label, href, path }) => (
            <Button
              key={name}
              variant="ghost"
              render={<a href={href} />}
              aria-label={label}
              className="project-link"
            >
              <svg viewBox="0 0 24 24" fill="currentColor" className="project-icon" aria-hidden="true">
                <path d={path} />
              </svg>
              <span className="project-name">{name}</span>
            </Button>
          ))}
        </nav>
      </div>
    </header>
  );
}
