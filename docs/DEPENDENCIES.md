# Runtime dependencies

Relaybook reads your session history and copies parts of it into a local index, so every package that runs in that process can see what it sees. We keep the list short, pin exact versions, and give each package a paragraph here explaining why it's there. Everything else, including SQLite, argument parsing, hashing and file locking, comes from Node's standard library.

Dev dependencies (TypeScript, ESLint, Prettier, Vitest, fast-check) aren't covered here, apart from the bundler described at the end. They never ship in the published package.

The npm package, `relaybook`, holds this repository's own code, bundled, and depends on `@modelcontextprotocol/server` and `zod`, which bring `@modelcontextprotocol/core` with them. `scripts/pack-release.ts` builds it and fails if any other package's code would end up in the bundle, so the package ships no third-party code of its own. The workspace packages under `packages/` aren't published.

## @modelcontextprotocol/server 2.4.0

- **Used by:** `@relaybook/mcp`, for `relaybook mcp`.
- **Licence:** Apache-2.0.
- **Install scripts:** none.

This is the official TypeScript server for the Model Context Protocol. Relaybook uses it to serve six tools over stdio: `relay_search`, `relay_read`, `relay_file`, `relay_handoff`, `relay_review_status` and `relay_review_submit`. It handles the protocol: the initialize handshake, version negotiation, tool listing, input validation and error replies. Writing that ourselves would be a few hundred lines, but then every protocol revision would be ours to follow, and the clients we target already test against this package.

We use the split v2 server package rather than the older all-in-one `@modelcontextprotocol/sdk`. The SDK (1.32.2 when we checked) depends on 17 packages, including Express, Hono, CORS, JOSE and an EventSource client, for HTTP transports and OAuth. A stdio server needs none of that. The server package brings in only `@modelcontextprotocol/core` and `zod`.

**Limits:** it's a 2.x package and the protocol is still moving. We pin the exact version and upgrade on purpose, with the MCP tests run against the new version.

## @modelcontextprotocol/core 2.4.0

- **Used by:** `@modelcontextprotocol/server` (not imported by Relaybook directly).
- **Licence:** Apache-2.0.
- **Install scripts:** none.

This holds the protocol types, the JSON-RPC message schemas and the transport interface that the server package builds on. It comes with the server package at the same version, and its only dependency is `zod`.

## zod 4.6.7

- **Used by:** `@relaybook/mcp`, and by both MCP packages above.
- **Licence:** MIT.
- **Install scripts:** none. No dependencies of its own.

The MCP server package takes each tool's input schema as a zod schema, and it uses zod to check every message it receives. Relaybook declares it directly, pinned to the exact version, so the schemas we write and the ones the server checks come from the same copy. That also keeps the version fixed even though the MCP packages accept any `^4.2.0`.

## esbuild 0.28.2 (development only)

- **Used by:** `scripts/bundle-hook.ts`, run by `npm run build`, and `scripts/pack-release.ts`, which builds the npm package.
- **Licence:** MIT.
- **Install scripts:** one `postinstall` that checks the platform binary is in place. It builds nothing, and the package works with scripts turned off.
- **Ships:** no. It's a dev dependency of the repository root and is not in the package's dependency list.

A coding tool starts the hook as a new Node process each time a session begins, and a large part of that start was Node opening many small files (core, the adapters and the hook). Bundling them cut the median session start by about 40 ms on a Windows laptop, where opening a file is slow. The build puts them into a handful of files, `dist/hooks/` in the package and `packages/hooks/dist/bundle/` in a built checkout, and that is what `connect` points a tool at. esbuild does this in under a second (0.4 s here), ships its own platform binary (no compiler is run on install), and is a single self-contained tool. The bundle holds only this repository's own code: `node:` modules stay external and the script fails if anything from `node_modules` would be bundled. The output is plain ESM and unminified, so it can be read and reviewed next to the source.

**Limits:** it's a pre-1.0 package whose minor versions can change output, so the version is pinned and the bundle's tests (`scripts/bundle-hook.test.ts`) run on every upgrade. The bundles are built when the package is packed, not committed. The package bundles the command line the same way, into `dist/bin.js` and chunks that load on demand, so `relaybook mcp` is the only command that loads the MCP packages.

## Checking the list

`npm ls --omit=dev --all` prints the runtime tree. Apart from this repository's own workspaces, it shows only `@modelcontextprotocol/server`, `@modelcontextprotocol/core` and `zod`. On 2026-12-04 `npm audit --omit=dev` reported no known vulnerabilities, and neither did `npm audit` over the development tools too.
