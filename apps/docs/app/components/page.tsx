import { Article } from "../../article";
import { catalog } from "../../catalog";
import { pageMeta } from "../../meta";
export const metadata = pageMeta(
  "Components · oyn",
  "Browse working Ceramic controls and their integration examples.",
  "/components/",
);
const componentOrder = ["button", "button-group", "select", "tabs", "side-nav"];

export default function Components() {
  const rank = (slug: string) => {
    const index = componentOrder.indexOf(slug);
    return index < 0 ? componentOrder.length : index;
  };
  const pages = [...catalog.getPages()].sort((a, b) => rank(a.slugs[0]) - rank(b.slugs[0]));
  return (
    <Article>
      <h1>Components</h1>
      <ul className="component-list">
        {pages.map((page) => (
          <li
            key={page.url}
            className="component-entry"
          >
            <a
              className="component-link"
              href={page.url + "/"}
            >
              {page.data.title}
            </a>
            <p className="component-description">{page.data.description}</p>
          </li>
        ))}
      </ul>
    </Article>
  );
}
