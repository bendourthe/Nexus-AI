# Shared Styles

`desktop/src/styles/tokens.css` owns the canonical CSS variables. Tailwind v4 runs through `@tailwindcss/vite` in the desktop build and `@tailwindcss/postcss` in the extension generator. `desktop/src/styles/tailwind.css` references those tokens and scans desktop sources and the extension webview. It excludes its generated output and imports utilities without Preflight or a default color palette, preserving the existing resets and editor theme.

The Styleguide uses `text-fg-muted`, compiled to the existing `--fg-muted` variable. The extension session title uses `min-w-[0px]`, preserving its previous zero minimum width. Existing component CSS remains in place. Motion token values are unchanged; the separate conditional motion proposal DF-1 is not accepted or closed by this wiring.

The extension embeds generated utilities in its existing nonce-protected style element. `scripts/build-shared-styles.mjs` projects canonical custom properties without desktop body styles or `color-scheme`, then compiles the same utility entry into `src/panels/webview/sharedUtilities.generated.ts`. No external stylesheet or runtime compiler is needed. Commit the generated TypeScript alongside its inputs so direct `tsc -b` builds work. The normal npm build regenerates it before TypeScript compilation.

From the repository root in PowerShell, check freshness with `node scripts/build-shared-styles.mjs --check`. Expected result: exit 0 with no output. To regenerate after changing utility consumers or tokens, run `node scripts/build-shared-styles.mjs`. Missing inputs or stale checked output fail with a concrete path or regeneration instruction; the check never overwrites output.

Build dependencies are pinned to Tailwind and its integration plugins 4.3.4, with PostCSS 8.5.29 in the root generator. The builds use the [official Vite integration](https://tailwindcss.com/docs/installation/using-vite), [PostCSS integration](https://tailwindcss.com/docs/installation/using-postcss), and [inline theme aliases](https://tailwindcss.com/docs/theme).

T017's release evidence records source hashes, both production builds, focused controls, and real Chromium rendering. Scoped rendering compares the actual Styleguide component and extension scaffold with their pre-change versions at six widths. It uses an explicit editor-host messaging/theme adapter, not an installed VS Code session. The webview geometry detector reports the same 24 existing small-font findings before and after; those remain open for UI review.
