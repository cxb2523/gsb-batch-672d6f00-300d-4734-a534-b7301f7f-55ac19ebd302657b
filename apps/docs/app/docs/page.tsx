import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { TimeRangeTabs } from "../../quick-start";
import { InstallCommand } from "../../component-example";
import { HighlightedCode } from "../../highlighted-code";
import { RecessedCode } from "../../code-block";
import { Article } from "../../article";
import { pageMeta } from "../../meta";
export const metadata = pageMeta(
  "Getting started · oyn Docs",
  "Build a three-option time range picker with Ceramic Tabs and React.",
  "/docs/",
);
export default async function Docs() {
  const example = await readFile(resolve(process.cwd(), "quick-start.tsx"), "utf8");
  return (
    <Article>
      <h1>Getting started</h1>
      <p>Choose a time range. Click an option or focus the tabs and use the left and right arrow keys.</p>
      <div className="docs-demo"><TimeRangeTabs /></div>
      <h2>1. Install Tabs</h2>
      <p>In your React 19 project, add Ceramic Tabs with the shadcn CLI.</p>
      <InstallCommand item="tabs" />
      <h2>2. Render the picker</h2>
      <p>Place the picker inside an <code>OynProvider</code>. Set <code>defaultValue</code> to the option you want selected first.</p>
      <RecessedCode><HighlightedCode lang="tsx">{example.trimEnd()}</HighlightedCode></RecessedCode>
      <p className="docs-links">
        <a href="/components/">Explore components →</a>
        <a href="/about/">About <span className="brand-name">oyn</span></a>
      </p>
    </Article>
  );
}
