// Loads the WebAssembly image processing before the tests run (npm test builds it first).
// @ts-expect-error node builtin; this project has no @types/node
import { readFileSync } from 'node:fs';
import { loadVisionWasm } from '../src/core/visionWasm';

await loadVisionWasm(readFileSync(new URL('../src/core/gen/vision.wasm', import.meta.url)));
