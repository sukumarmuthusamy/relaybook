# Runtime dependencies

Relaybook reads your session history and copies parts of it into a local index, so every package that runs in that process can see what it sees. We keep the list short, pin exact versions, and give each package a paragraph here explaining why it's there. Everything else, including SQLite, argument parsing, hashing and file locking, comes from Node's standard library.

Dev dependencies (TypeScript, ESLint, Prettier, Vitest, fast-check) aren't covered here. They never ship in the published packages.

## @modelcontextprotocol/server 2.4.0

- **Used by:** `@relaybook/mcp`, for `relaybook mcp`.
- **Licence:** Apache-2.0.
- **Install scripts:** none.

This is the official TypeScript server for the Model Context Protocol. Relaybook uses it to serve `relay_search`, `relay_read` and `relay_file` over stdio. It handles the protocol: the initialize handshake, version negotiation, tool listing, input validation and error replies. Writing that ourselves would be a few hundred lines, but then every protocol revision would be ours to follow, and the clients we target already test against this package.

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

## Checking the list

`npm ls --omit=dev --all` prints the runtime tree. For the packages above it should show only these three names. `npm audit --omit=dev` reported no known vulnerabilities on 2026-11-17.
