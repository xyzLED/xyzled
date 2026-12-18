// Compiles the firmware's effects (firmware/main/effects.c) to WebAssembly for the
// controller demo, and extracts the supported LED types from ledtypes.c.
// Output: src/demo/gen/effects.wasm and src/demo/gen/fw.json. Needs no system compiler: it uses
// Clang compiled to WebAssembly (@yowasp/clang, downloaded on first use).
import { mkdirSync, readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const web = new URL('../', import.meta.url);
const fw = new URL('../firmware/main/', web);
const wasmDir = new URL('src/demo/wasm/', web);
const outDir = new URL('src/demo/gen/', web);
const read = (u) => readFileSync(u, 'utf8');
const inputs = ['effects.c', 'effects.h', 'config.h', 'ledmap.h'].map((f) => new URL(f, fw));
const extra = ['api.c', 'shim/cJSON.h', 'shim/esp_random.h', 'shim/freertos/FreeRTOS.h', 'shim/freertos/semphr.h'].map((f) => new URL(f, wasmDir));
const wasmOut = new URL('effects.wasm', outDir), jsonOut = new URL('fw.json', outDir);

mkdirSync(outDir, { recursive: true });

// LED types: rows like {"ws2812", "WS2812B, ...", LK_ONEWIRE, HDR_NONE, "GRB", 8, false, ...}
const kinds = { LK_ONEWIRE: 'onewire', LK_CLOCKED: 'clocked', LK_NET: 'net' };
const types = [];
for (const m of read(new URL('ledtypes.c', fw)).matchAll(/^\s*\{(\w+|"[^"]*"),\s*"([^"]*)",\s*(LK_\w+),\s*\w+,\s*"([A-Z]+)",\s*(\d+),\s*(true|false)/gm)) {
  const id = m[1] === 'LEDTYPE_CUSTOM_ID' ? 'custom' : m[1].replaceAll('"', '');
  types.push({ id, label: m[2], kind: kinds[m[3]], order: m[4], bits: +m[5], varChannels: m[6] === 'true' });
}
if (types.length < 10) throw new Error('could not parse ledtypes.c');
const version = /FW_VERSION "([^"]+)"/.exec(read(new URL('config.h', fw)))[1];
writeFileSync(jsonOut, JSON.stringify({ version, types }, null, 1));

// skip the compile when the wasm is newer than every input
const newest = Math.max(...[...inputs, ...extra].map((u) => statSync(u).mtimeMs));
if (existsSync(wasmOut) && statSync(wasmOut).mtimeMs > newest && !process.argv.includes('--force')) {
  console.log('effects.wasm is up to date');
  process.exit(0);
}
const { runClang } = await import('@yowasp/clang');
const files = { fw: {}, shim: { freertos: {} }, 'api.c': read(extra[0]) };
for (const u of inputs) files.fw[fileURLToPath(u).split(/[\\/]/).pop()] = read(u);
files.shim['cJSON.h'] = read(extra[1]);
files.shim['esp_random.h'] = read(extra[2]);
files.shim.freertos['FreeRTOS.h'] = read(extra[3]);
files.shim.freertos['semphr.h'] = read(extra[4]);
const out = await runClang(
  ['clang', '-O2', '-Ifw', '-Ishim', '-nostartfiles', '-Wl,--no-entry', '-Wall', '-Wno-unused-function', '-o', 'effects.wasm', 'api.c', 'fw/effects.c'],
  files,
);
const wasm = out['effects.wasm'];
const imports = WebAssembly.Module.imports(await WebAssembly.compile(wasm));
if (imports.length) throw new Error('effects.wasm has unexpected imports: ' + imports.map((i) => i.module + '.' + i.name).join(', '));
writeFileSync(wasmOut, wasm);
console.log(`effects.wasm: ${wasm.length} bytes, ${types.length} LED types`);
