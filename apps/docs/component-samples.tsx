"use client";

import { Button } from "@/components/ui/oyn/button";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@/components/ui/oyn/tabs";
import { StarIcon } from "@phosphor-icons/react";
import { useState, type ReactNode } from "react";
import { ceramic, useMaterial } from "@oyn/react";
import { RecessedCode } from "./code-block";
import { ThemeSwitch } from "../theme-switch";

const numbers = ["01", "02", "03"];

function Card({ title, children }: { title: string; children: ReactNode }) {
  const ref = useMaterial({ material: ceramic });
  return (
    <article ref={ref} className="sample-card">
      <h2 className="sample-title">{title}</h2>
      <p className="sample-description">{children}</p>
    </article>
  );
}

function FavoriteButton() {
  const [favorite, setFavorite] = useState(false);
  return (
    <Button
      className="favorite-button"
      aria-label="Favorite"
      aria-pressed={favorite}
      onClick={() => setFavorite(value => !value)}
    >
      <StarIcon weight={favorite ? "fill" : "regular"} />
    </Button>
  );
}

export function ComponentSamples({ code }: { code: ReactNode }) {
  return (
    <section aria-label="Component samples" className="sample-gallery">
      <div className="sample-theme"><ThemeSwitch /></div>
      <div className="sample-grid">
        <figure className="sample">
          <Button>Button</Button>
          <figcaption>Button · Ceramic</figcaption>
        </figure>
        <figure className="sample">
          <FavoriteButton />
          <figcaption>Icon button · Ceramic</figcaption>
        </figure>
        <figure className="sample">
          <Tabs defaultValue="01" className="sample-tabs">
            <TabsList aria-label="Samples">
              {numbers.map(n => <TabsTab key={n} value={n} className="sample-tab">{n}</TabsTab>)}
            </TabsList>
            {numbers.map(n => <TabsPanel key={n} className="sample-panel" value={n}>Sample {n}</TabsPanel>)}
          </Tabs>
          <figcaption>Tabs · Ceramic</figcaption>
        </figure>
        <figure className="sample">
          <Card title="Field notes">Soft light on ceramic.</Card>
          <figcaption>Card · Ceramic</figcaption>
        </figure>
        <figure className="sample">
          <RecessedCode className="sample-code">{code}</RecessedCode>
          <figcaption>Recess · Ceramic</figcaption>
        </figure>
        <div className="sample-placeholder" aria-hidden="true">···</div>
      </div>
    </section>
  );
}
