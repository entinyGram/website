<p align="center">
  <img src="assets/banner.svg" width="100%" alt="entinyGram website" />
</p>

# website

the website of entinyGram: features, downloads, changelog and plugin docs.

[download](https://github.com/entinyGram/android/releases) · [website](https://entaytion.is-a.dev/entinygram) · [channel](https://t.me/entinyGram) · [donate](https://entaytion.is-a.dev/donate)

## what is inside

| path | contents |
| --- | --- |
| `src/pages/` | astro routes |
| `src/content/` | build guide and plugin docs |
| `src/components/`, `src/layouts/` | header, footer and page layout |
| `src/lib/` | changelog, docs and release loaders |
| `public/` | branding, translations and scripts |

built with [astro](https://astro.build/) in ssr mode and tailwind css, deployed on [vercel](https://vercel.com/).

## quick start

```sh
git clone https://github.com/entinyGram/website.git
cd website
bun install
bun run dev
```

copy `.env.example` to `.env` to set the site url and the database. `bun run build` makes a production build.

## credits

parts of the plugin docs come from [inugram](https://github.com/teidesu/inugram) by [@teidesu](https://github.com/teidesu).

## license

[MIT](LICENSE).
