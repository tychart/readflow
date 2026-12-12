/**
 * Which code is running.
 *
 * A PWA keeps its cached shell until the waiting worker is accepted, so "I still
 * see the same thing" is ambiguous: it can be an unfixed bug or an old bundle.
 * This value is inlined at build time (`__BUILD_ID__` in `vite.config.ts`) and
 * shown in the reader settings sheet and the diagnostics drawer.
 */
export const buildId = typeof __BUILD_ID__ === "string" ? __BUILD_ID__ : "dev";
