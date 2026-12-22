// Vite's import.meta.glob, used by test/slackManifest.test.ts to read source
// files as text (the Workers test pool has no filesystem). Only the shape we use.
interface ImportMeta {
  glob(pattern: string, options: { query: "?raw"; import: "default"; eager: true }): Record<string, unknown>;
}
