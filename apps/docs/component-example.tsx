import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { origin } from "./meta";
import { HighlightedCode } from "./highlighted-code";
import { ExampleTabs, InstallCommandPicker } from "./example-controls";

export async function ComponentExample({
  name,
  title,
}: {
  name: string;
  title?: string;
}) {
  const [{ default: Demo }, text] = await Promise.all([
    import(`./examples/${name}.tsx`),
    readFile(join(process.cwd(), "examples", name + ".tsx"), "utf8"),
  ]);
  const source = text.trimEnd();
  return (
    <ExampleTabs
      label={name.replaceAll("-", " ") + " example"}
      title={title}
      source={source}
      code={<HighlightedCode lang="tsx">{source}</HighlightedCode>}
    >
      <Demo />
    </ExampleTabs>
  );
}

export function InstallCommand({ item }: { item: "button" | "button-group" | "tabs" | "side-nav" }) {
  const runners = {
    npm: "npx",
    pnpm: "pnpm dlx",
    yarn: "yarn dlx",
    bun: "bunx",
  };
  const commands = Object.entries(runners).map(([name, runner]) => ({
    name,
    code: (
      <HighlightedCode lang="bash">{`${runner} shadcn@latest add ${origin}/r/${item}.json`}</HighlightedCode>
    ),
  }));
  return <InstallCommandPicker commands={commands} />;
}
