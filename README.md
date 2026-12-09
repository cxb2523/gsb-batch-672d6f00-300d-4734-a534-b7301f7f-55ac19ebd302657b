# [![oyn wordmark above a raised Ceramic tab in a recessed track](assets/oyn-ceramic.png)](https://oyn.dev/)

**UI you can feel**

OYN is a WebGPU UI library for React and native HTML. Its Ceramic Button lifts on hover and sinks on press. Ceramic Tabs move a raised indicator along a recessed track. Both use native CSS when WebGPU is unavailable.

## Try the components

Add [Button](https://oyn.dev/components/button) or [Tabs](https://oyn.dev/components/tabs) to a React 19 project with the shadcn CLI. Each guide includes a live preview, the installation command and the provider setup.

To apply a material to an existing element, use [the React bindings or the plain DOM API](packages/react/README.md).

## Architecture

- **Your app** owns semantics, layout, interaction and animation.
- **Material** defines how a surface looks.
- **Core** binds materials to DOM elements and renders them with WebGPU.

## Develop

```sh
npm install
npm run dev
```

## Website

The [oyn website](https://oyn.dev/) lives in `apps/docs/`. Its Next.js App Router
pages use the public oyn packages. Run `npm run build:site` to export the homepage,
guides and component examples to `apps/docs/out/` for Vercel.

Run `npm run dev:lab` in a second terminal to open the internal [Surface Lab](http://127.0.0.1:7457/) in `apps/lab/`. Use [Component Lab](http://127.0.0.1:7457/component-lab/) to tune Button variants and preview Card at two sizes. **Save as defaults** writes the selected component’s settings to the registry. Surface Lab saves the shared button heights, material and palette. The registry reads its button heights from `registry/ceramic/button-overrides.json`. Commit the changes and deploy the website to publish them.
