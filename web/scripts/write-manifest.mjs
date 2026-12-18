// Packages ESP-IDF builds as release files plus the manifest for the browser installer (ESP Web Tools):
//   node scripts/write-manifest.mjs <builds dir> <output dir>
// <builds dir> has one folder per chip (firmware-esp32, firmware-esp32c3, ...), each holding an ESP-IDF build's
// flash_args, the files it lists and, optionally, merged-binary.bin. <output dir> gets a flat set of files:
//   xyzled-<chip>.bin              the app, also the file for updates over Wi-Fi
//   xyzled-<chip>-<part>.bin       bootloader, partition table and OTA data, flashed with the app by the installer
//   xyzled-<chip>-full.bin         everything in one image at offset 0, for esptool and other flashers
//   manifest.json                  the installer's manifest, with paths relative to itself
// The installer writes the parts separately rather than the full image, so the settings partition is left alone and
// reinstalling without erasing keeps Wi-Fi and LED settings.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const [src, out] = process.argv.slice(2);
if (!src || !out) throw new Error('usage: write-manifest.mjs <builds dir> <output dir>');
const families = { esp32: 'ESP32', esp32s2: 'ESP32-S2', esp32s3: 'ESP32-S3', esp32c3: 'ESP32-C3', esp32c6: 'ESP32-C6' };
const config = readFileSync(new URL('../../firmware/main/config.h', import.meta.url), 'utf8');
const version = /FW_VERSION "([^"]+)"/.exec(config)[1];

mkdirSync(out, { recursive: true });
const builds = [];
for (const dir of readdirSync(src).sort()) {
  const chip = dir.replace(/^firmware-/, '');
  const args = join(src, dir, 'flash_args');
  if (!families[chip] || !existsSync(args)) continue;
  const parts = [];
  for (const line of readFileSync(args, 'utf8').split('\n')) {
    const m = /^(0x[0-9a-f]+)\s+(\S+)$/i.exec(line.trim());
    if (!m) continue;
    const file = basename(m[2]);
    const name = file === 'xyzled.bin' ? `xyzled-${chip}.bin` : `xyzled-${chip}-${file}`;
    copyFileSync(join(src, dir, m[2]), join(out, name));
    parts.push({ path: name, offset: parseInt(m[1], 16) });
  }
  if (!parts.some((p) => p.path === `xyzled-${chip}.bin`)) throw new Error(`${dir}: no xyzled.bin in flash_args`);
  const merged = join(src, dir, 'merged-binary.bin');
  if (existsSync(merged)) copyFileSync(merged, join(out, `xyzled-${chip}-full.bin`));
  builds.push({ chipFamily: families[chip], parts });
}
if (!builds.length) throw new Error(`no firmware builds in ${src}`);
const manifest = { name: 'xyzLED', version, new_install_prompt_erase: true, builds };
writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2));
console.log(`manifest.json: ${version}, ${builds.map((b) => `${b.chipFamily} (${b.parts.length} parts)`).join(', ')}`);
