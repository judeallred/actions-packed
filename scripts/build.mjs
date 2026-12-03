// Bundles each sub-action into a single ESM file that the runner can execute without node_modules.
import { build } from 'esbuild';

const entries = [
  { entry: 'src/plan-main.ts', out: 'plan/dist/index.mjs' },
  { entry: 'src/run-main.ts', out: 'run/dist/index.mjs' },
];

for (const { entry, out } of entries) {
  await build({
    entryPoints: [entry],
    outfile: out,
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'esm',
    minify: false,
    sourcemap: false,
    legalComments: 'eof',
    // Some transitive dependencies are CommonJS and call require() at runtime.
    banner: {
      js: "import { createRequire as __carpoolCreateRequire } from 'node:module'; const require = __carpoolCreateRequire(import.meta.url);",
    },
    logLevel: 'info',
  });
}
