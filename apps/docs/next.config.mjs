import { createMDX } from "fumadocs-mdx/next";

export default createMDX()({
  output: "export",
  trailingSlash: true,
  devIndicators: false,
  agentRules: false,
  // Workspace sources use ESM .js specifiers for their compiled output.
  experimental: { extensionAlias: { ".js": [".js", ".ts", ".tsx"] } },
});
