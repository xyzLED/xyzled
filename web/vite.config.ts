import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';

// The site has three pages: index.html (home), mapper/ (the phone app) and demo/ (the
// controller's own web page, firmware/.../www/index.html, running against a pretend controller).
const controllerPage = new URL('../firmware/main/www/index.html', import.meta.url);
const demoPage = new URL('./demo/index.html', import.meta.url);
process.env.VITE_REPO_URL ??= process.env.GITHUB_REPOSITORY ? `https://github.com/${process.env.GITHUB_REPOSITORY}` : 'https://github.com/xyzLED/xyzled';

// demo/index.html = the controller page with fetch('/api/...') answered by src/demo/controller.ts.
// The shim queues requests until the module (which loads the effects) is ready.
function writeDemoPage() {
  const shim =
    "<script>{const ready=new Promise((r)=>(window.__demoResolve=r));const f=window.fetch.bind(window);" +
    "window.fetch=(u,o)=>/[/](api|json)[/]/.test(new URL(String(u),location.href).pathname)?ready.then((h)=>h(String(u),o)):f(u,o);}</script>\n" +
    '<script type="module" src="../src/demo/controller.ts"></script>\n';
  let html = readFileSync(controllerPage, 'utf8');
  html = html.replace(/<title>[^<]*<\/title>/, '<title>Controller demo</title>\n<link rel="icon" href="../icon.svg">');
  const at = html.indexOf('<script>');
  if (at < 0) throw new Error('controller page: no <script> found');
  html = html.slice(0, at) + shim + html.slice(at);
  mkdirSync(dirname(fileURLToPath(demoPage)), { recursive: true });
  if (!existsSync(demoPage) || readFileSync(demoPage, 'utf8') !== html) writeFileSync(demoPage, html);
}

function demoPagePlugin(): Plugin {
  return {
    name: 'demo-page',
    config() {
      writeDemoPage();
    },
    configureServer(server) {
      const file = fileURLToPath(controllerPage);
      server.watcher.add(file);
      server.watcher.on('change', (f) => {
        if (f.replaceAll('\\', '/') === file.replaceAll('\\', '/')) writeDemoPage();
      });
    },
  };
}

// HTTPS for testing on a phone: `bash scripts/dev-cert.sh <PC IP>` creates .cert/.
// The phone installs the CA from https://<PC IP>:5173/xyzled-ca.crt once.
const cert = (f: string) => new URL(`./.cert/${f}`, import.meta.url);
const https = existsSync(cert('server.crt'))
  ? { key: readFileSync(cert('server.key')), cert: readFileSync(cert('server.crt')) }
  : undefined;

function serveCa(): Plugin {
  return {
    name: 'dev-endpoints',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/xyzled-ca.crt', (_req, res) => {
        const ca = ['xyzled-ca.crt', 'ledmapper-ca.crt'].find((f) => existsSync(cert(f))); // the CA's earlier name
        if (!ca) return void res.writeHead(404).end();
        res.setHeader('Content-Type', 'application/x-x509-ca-cert');
        res.end(readFileSync(cert(ca)));
      });
      // Diagnostics upload from the phone: POST /api/diag/<session>/<view>/<file>
      // is stored as web/diagnostics/<session>/<view>/<file>.
      server.middlewares.use('/api/diag/', (req, res) => {
        // allow uploads from the app served elsewhere (the diagnostics address is configurable)
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
        res.setHeader('Access-Control-Allow-Private-Network', 'true');
        if (req.method === 'OPTIONS') return void res.writeHead(204).end();
        const parts = (req.url ?? '').split('?')[0].split('/').filter(Boolean).map(decodeURIComponent);
        const ok = req.method === 'POST' && parts.length >= 2 && parts.length <= 3 && parts.every((p) => /^[A-Za-z0-9_.-]{1,80}$/.test(p) && !p.startsWith('.'));
        if (!ok) return void res.writeHead(400).end('bad path');
        const chunks: Buffer[] = [];
        let size = 0;
        req.on('data', (c: Buffer) => {
          size += c.length;
          if (size > 30e6) req.destroy();
          else chunks.push(c);
        });
        req.on('end', () => {
          const file = fileURLToPath(new URL(`./diagnostics/${parts.join('/')}`, import.meta.url));
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, Buffer.concat(chunks));
          res.writeHead(204).end();
        });
      });
    },
  };
}

// `vite build --mode single` inlines the JS and CSS into the HTML, giving one
// self-contained file: dist-single/xyzled-mapper.html. The solver worker is already
// inlined via `?worker&inline`.
function singleFile(): Plugin {
  const tagFor = (src: string, file: string) => {
    // the <script ... src="./file"></script> or <link ... href="./file"> tag
    const at = src.indexOf(`"./${file}"`);
    if (at < 0) return null;
    const start = src.lastIndexOf('<', at);
    let end = src.indexOf('>', at) + 1;
    if (src.startsWith('</script>', end)) end += '</script>'.length;
    return [start, end] as const;
  };
  return {
    name: 'single-file',
    apply: 'build',
    enforce: 'post',
    generateBundle(_opts, bundle) {
      const html = Object.values(bundle).find((f) => f.fileName.endsWith('.html'));
      if (!html || html.type !== 'asset') return;
      let src = String(html.source);
      for (const [name, f] of Object.entries(bundle)) {
        const tag = tagFor(src, name);
        if (!tag) continue;
        let inline: string;
        if (f.type === 'chunk') inline = `<script type="module">${f.code.replace(/<\/script/gi, '<\\/script')}</script>`;
        else if (name.endsWith('.css')) inline = `<style>${f.source}</style>`;
        else continue;
        src = src.slice(0, tag[0]) + inline + src.slice(tag[1]);
        delete bundle[name];
      }
      html.source = src;
      html.fileName = 'xyzled-mapper.html';
    },
  };
}

export default defineConfig(({ mode }) => ({
  base: './', // so the build works from any sub-path (e.g. GitHub Pages)
  worker: { format: 'es' },
  server: { port: 5173, https },
  plugins: mode === 'single' ? [singleFile()] : [serveCa(), demoPagePlugin()],
  build: {
    target: 'es2022', // top-level await in the demo
    chunkSizeWarningLimit: 800, // three.js in the mapper
    rollupOptions: {
      input: {
        home: fileURLToPath(new URL('./index.html', import.meta.url)),
        mapper: fileURLToPath(new URL('./mapper/index.html', import.meta.url)),
        demo: fileURLToPath(demoPage),
      },
    },
  },
  ...(mode === 'single' && {
    build: {
      outDir: 'dist-single',
      assetsInlineLimit: Number.MAX_SAFE_INTEGER,
      cssCodeSplit: false,
      modulePreload: false,
      rollupOptions: { input: fileURLToPath(new URL('./mapper/index.html', import.meta.url)), output: { inlineDynamicImports: true } },
    },
  }),
}));
