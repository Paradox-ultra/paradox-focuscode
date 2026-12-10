# Third-party notices

The compiled `paradox-focuscode.exe` bundles the following third-party software.

| Component | Version | License | Source |
|---|---|---|---|
| zod | 4.6.7 | MIT | https://github.com/colinhacks/zod |
| Bun runtime (embedded by `bun build --compile`) | 1.4.x | MIT | https://github.com/oven-sh/bun |
| JavaScriptCore / WebKit (part of the Bun runtime) | — | LGPL-2.0 (portions BSD) | https://github.com/oven-sh/WebKit |

Bun's licensing, including the statically linked JavaScriptCore under LGPL-2.0 and the location of its
corresponding source, is described at https://bun.sh/docs/project/licensing. Recipients may obtain that
source from the repository above.

Development-only tools (not shipped): TypeScript (Apache-2.0), Biome (MIT OR Apache-2.0), @types/bun (MIT).

OpenCode is **not** bundled; it is installed separately by the user under its own license.
