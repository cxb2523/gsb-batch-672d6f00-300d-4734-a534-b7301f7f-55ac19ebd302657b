"use client";
import { useState, type ReactNode } from "react";
import { Tabs, TabsPanel, TabsTab, TabsList } from "@/components/ui/oyn/tabs";
import { CodeBlock, RecessedCode } from "./code-block";
import { Recess } from "./recess";

export function ExampleTabs({
  label,
  title,
  source,
  code,
  children,
}: {
  label: string;
  title?: string;
  source: string;
  code: ReactNode;
  children: ReactNode;
}) {
  const [copyLabel, setCopyLabel] = useState("Copy code");
  async function copy() {
    try {
      await navigator.clipboard.writeText(source);
      setCopyLabel("Copied");
    } catch {
      setCopyLabel("Select code to copy");
    }
  }
  return (
    <Tabs defaultValue="preview">
      <div className="example-heading">
        {title && (
          <h2
            id={title.toLowerCase().replaceAll(" ", "-")}
            className="example-title"
          >
            {title}
          </h2>
        )}
        <TabsList aria-label={label} className="example-tabs">
          <TabsTab value="preview">Preview</TabsTab>
          <TabsTab value="code">Code</TabsTab>
        </TabsList>
      </div>
      <Recess className={title ? "compact-example-frame" : "example-frame"}>
        <TabsPanel value="preview" className="preview-panel" keepMounted>
          <div className="preview-content">{children}</div>
        </TabsPanel>
        <TabsPanel value="code" className="source-panel">
          <button
            className="example-copy"
            type="button"
            onClick={copy}
            onBlur={() => setCopyLabel("Copy code")}
            aria-live="polite"
          >
            {copyLabel}
          </button>
          <CodeBlock className="source-code">{code}</CodeBlock>
        </TabsPanel>
      </Recess>
    </Tabs>
  );
}

export function InstallCommandPicker({
  commands,
}: {
  commands: { name: string; code: ReactNode }[];
}) {
  const [index, setIndex] = useState(0);
  return (
    <div>
      <select
        className="package-manager"
        aria-label="Package manager"
        value={commands[index].name}
        onChange={(event) => setIndex(event.currentTarget.selectedIndex)}
      >
        {commands.map(({ name }) => (
          <option key={name}>{name}</option>
        ))}
      </select>
      <RecessedCode>{commands[index].code}</RecessedCode>
    </div>
  );
}
