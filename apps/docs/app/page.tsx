import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { HighlightedCode } from "../highlighted-code";
import { ComponentSamples } from "../component-samples";
import { profiles } from "../project-profiles";
import { Recorder } from "../recorder";
import { pageMeta } from "../meta";
export const metadata = pageMeta(
  "oyn — Native HTML UI with GPU-rendered materials",
  "oyn brings WebGPU materials to native HTML elements. The DOM handles layout and interaction while WebGPU renders the surfaces.",
  "/",
);
export default async function Home() {
  const markup = await readFile(resolve(process.cwd(), "recorder/instrument.html"), "utf8");
  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: JSON.stringify({
            "@context": "https://schema.org",
            "@type": "SoftwareSourceCode",
            name: "oyn",
            url: "https://oyn.dev/",
            description: metadata.description,
            codeRepository: "https://github.com/govizlora/oyn",
            programmingLanguage: "TypeScript",
            runtimePlatform: "Web browser",
            image: "https://oyn.dev/oyn-preview.png?v=reflections",
          }),
        }}
      />
      <main className="home-page">
        <h1 className="home-wordmark">
          <span className="visually-hidden">oyn</span>
        </h1>
        <p className="home-tagline">
          UI you can feel.
        </p>
        <p className="home-prose home-intro">
          This is a working recorder. Your UI can look like this, too.
        </p>
        <Recorder markup={markup} />
        <p className="home-prose">
          It works with any project. To use it, just remove the element’s{" "}
          <del className="css-property">background</del> and{" "}
          <del className="css-property">border</del>, add any <span className="brand-name">oyn</span> material, and see the magic.
        </p>
        <ComponentSamples code={<HighlightedCode lang="bash">{'echo "Hello, world!"'}</HighlightedCode>} />
        <footer className="home-footer">
          <div className="sample-ending">
            <p className="footer-message">More coming.</p>
            <p className="footer-follow">Follow us <span aria-hidden="true">↓</span></p>
          </div>
          <nav aria-label="Follow oyn" className="follow-links">
            {profiles.map(({ name, href, label, path }) => (
              <a key={name} href={href} aria-label={label} className="follow-link">
                <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className="follow-icon"><path d={path} /></svg>
              </a>
            ))}
          </nav>
        </footer>
      </main>
    </>
  );
}
