import { defineConfig } from 'vite';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';

const sourceFiles = ['package.json', 'package-lock.json', 'vite.config.js', 'index.html', ...readdirSync(new URL('./src', import.meta.url)).sort().map(name => 'src/' + name)];
const sourceHash = createHash('sha256');
for (const name of sourceFiles) sourceHash.update(name + '\0').update(readFileSync(new URL(name, import.meta.url)));

export default defineConfig({
  base: './',
  define: { __BROWSER_SOURCE_SHA__: JSON.stringify(sourceHash.digest('hex')) },
  optimizeDeps: { exclude: ['@electric-sql/pglite', '@electric-sql/pglite-tools'] },
  worker: { format: 'es' },
  plugins: [{
    name: 'offline-browser-lab',
    apply: 'build',
    enforce: 'post',
    generateBundle(_, bundle) {
      for (const packageName of ['pglite', 'pglite-tools']) this.emitFile({ type: 'asset', fileName: `licenses/${packageName}.txt`, source: readFileSync(new URL(`./node_modules/@electric-sql/${packageName}/LICENSE`, import.meta.url), 'utf8') });
      this.emitFile({ type: 'asset', fileName: 'licenses/NOTICE.txt', source: readFileSync(new URL('./THIRD_PARTY_NOTICES.txt', import.meta.url), 'utf8') });
      const assets = ['./', './index.html', ...Object.keys(bundle).filter(name => name !== 'index.html').map(name => './' + name)];
      const version = createHash('sha256').update(JSON.stringify(assets)).update(readFileSync(new URL('./index.html', import.meta.url))).digest('hex').slice(0, 16);
      this.emitFile({ type: 'asset', fileName: 'sw.js', source: `
const CACHE='incident-browser-${version}';
const ASSETS=${JSON.stringify(assets)};
self.addEventListener('install', event => event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(ASSETS)).then(() => self.skipWaiting())));
self.addEventListener('activate', event => event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key.startsWith('incident-browser-') && key!==CACHE).map(key => caches.delete(key)))).then(() => self.clients.claim())));
self.addEventListener('fetch', event => {
  if(event.request.method!=='GET' || !event.request.url.startsWith(self.registration.scope)) return;
  event.respondWith(caches.match(event.request).then(cached => cached || fetch(event.request)));
});
` });
    },
  }],
  build: { target: 'es2022', outDir: '../build/site/lab', emptyOutDir: true, chunkSizeWarningLimit: 1500 },
});
