import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';
import tailwindcss from '@tailwindcss/vite';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

function loadBackendTargetFromConfig(): string {
  // Priority 1: Environment variable
  if (process.env.KORYPHAIOS_PORT) {
    return `http://127.0.0.1:${process.env.KORYPHAIOS_PORT}`;
  }

  // Priority 2: Active port file (backend writes this when using dynamic port)
  const activePortPaths = [
    resolve(process.cwd(), '.koryphaios', '.active-port.json'),
    resolve(process.cwd(), '..', '.koryphaios', '.active-port.json'),
  ];

  for (const path of activePortPaths) {
    if (!existsSync(path)) continue;
    try {
      const raw = readFileSync(path, 'utf-8');
      const parsed = JSON.parse(raw) as {
        url?: string;
        port?: number;
        host?: string;
        timestamp?: number;
      };
      // Ignore stale files older than 5 minutes
      if (parsed.timestamp && Date.now() - parsed.timestamp > 5 * 60 * 1000) continue;
      if (parsed.url) return parsed.url;
      if (parsed.port) {
        const host = parsed.host?.trim() || '127.0.0.1';
        return `http://${host}:${parsed.port}`;
      }
    } catch {
      // Ignore invalid active-port file and fall back.
    }
  }

  // Priority 3: Config files
  const configPaths = [
    resolve(process.cwd(), 'koryphaios.json'),
    resolve(process.cwd(), '..', 'koryphaios.json'),
  ];

  for (const path of configPaths) {
    if (!existsSync(path)) continue;
    try {
      const raw = readFileSync(path, 'utf-8');
      const parsed = JSON.parse(raw) as { server?: { host?: string; port?: number } };
      const host = parsed.server?.host?.trim() || '127.0.0.1';
      const port = parsed.server?.port || 3001;
      return `http://${host}:${port}`;
    } catch {
      // Ignore invalid local config and fall back.
    }
  }

  return 'http://127.0.0.1:3001';
}

const target = loadBackendTargetFromConfig();
const wsBase = target.replace(/^http/, 'ws');
const wsTarget = wsBase.endsWith('/ws') ? wsBase : `${wsBase}/ws`;

// Static (packaged/Tauri) builds must not bake the dev backend target into the
// bundle — the app would send its bearer token to whatever listens on that
// port. Resolve backend URLs at runtime there instead.
const isStaticBuild =
  process.env.BUILD_MODE === 'static' || Boolean(process.env.TAURI_ENV_PLATFORM);

// ─── Build-time frontend identity (compat contract with backend) ───────────
// `__KORYPHAIOS_FRONTEND_VERSION__` mirrors the frontend package version; the
// backend-health sentinel compares it against the backend's `minFrontend`
// to decide whether this build may operate against the running backend.
//
// `__KORYPHAIOS_FRONTEND_BUNDLE_HASH__` is a strong-coupling hash sourced from
// `compat-hash.json` (written by `scripts/write-compat-hash.ts`). In dev, where
// the file is absent, both backend and frontend resolve to 'dev' and the
// strong-coupling comparator is skipped. In release both pin to the same value
// and a mismatch halts the frontend via the BackendDownOverlay.

function readFrontendVersion(): string {
  const candidates = [resolve(process.cwd(), 'package.json')];
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf-8')) as { version?: string };
      if (parsed.version) return parsed.version;
    } catch {
      /* ignore */
    }
  }
  return '0.0.0';
}

function readFrontendBundleHash(): string {
  // Browser tests run a source backend, which is never pinned. A compat-hash.json
  // left over from a local build must not pin their dev server. Builds ignore this.
  if (process.env.KORYPHAIOS_E2E_DEV === '1' && !process.argv.includes('build')) return 'dev';
  // A dev server (anything that is not `vite build`) always runs against a
  // source backend, which is never pinned. Reading a leftover compat-hash.json
  // from an earlier desktop build made `tauri dev` report a bundle-hash
  // mismatch on every launch.
  if (!process.argv.includes('build')) return 'dev';
  // Walk up from cwd (Vite runs in frontend/) to find the project-root
  // compat-hash.json. Absent in dev — fall back to 'dev' so the comparator
  // skips the strong check.
  const candidatePaths = [
    resolve(process.cwd(), 'compat-hash.json'),
    resolve(process.cwd(), '..', 'compat-hash.json'),
  ];
  for (const path of candidatePaths) {
    if (!existsSync(path)) continue;
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf-8')) as { hash?: string };
      const h = parsed.hash?.trim();
      if (h) return h;
    } catch {
      /* ignore */
    }
  }
  return 'dev';
}

const frontendVersion = readFrontendVersion();
const frontendBundleHash = readFrontendBundleHash();

// Every Vite dev server rooted at this workspace owns one `node_modules/.vite`
// dependency cache, and each process rewrites that cache with its own
// `browserHash`. A process that did not write it keeps injecting
// `?v=<its-own-stale-hash>` into the module specifiers it serves, so the WebView
// evaluates a second `svelte/internal/client` whose `next_sibling_getter` is
// never initialized — the lazily `import()`ed Notes views then throw
// "undefined is not an object (evaluating 'next_sibling_getter.call')".
// Scope the cache directory by port so two concurrent servers can never share
// it, which is what makes the desktop launcher's alternate-port fallback safe.
const cacheScopePort =
  process.env.KORYPHAIOS_FRONTEND_PORT ||
  /--port[=\s]+(\d{1,5})/.exec(process.argv.join(' '))?.[1] ||
  'default';

// Svelte virtual imports can race an in-progress optimizer crawl on a cold
// server. The first browser consumes a provisional URL and the next gets
// "504 Outdated Optimize Dep" for a sidebar icon. Predeclare exactly the
// icons the app imports so both clients use the same dependency generation.
function usedIconImports(): string[] {
  const root = resolve(process.cwd(), 'src');
  const icons = new Set<string>();
  if (!existsSync(root)) return [];
  for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    if (!/\.(?:svelte|ts|js)$/.test(file) || file.endsWith('.test.ts')) continue;
    const source = readFileSync(resolve(root, file), 'utf-8');
    for (const match of source.matchAll(/['"](lucide-svelte\/icons\/[a-z0-9-]+)['"]/g))
      icons.add(match[1]);
  }
  return [...icons].sort();
}

export default defineConfig({
  plugins: [tailwindcss(), sveltekit()],
  cacheDir: `node_modules/.vite-${cacheScopePort}`,
  // Tauri's WebKit shell loads several native-only modules lazily. If Vite
  // discovers one of them only after the first WebView request, it reloads
  // the module graph while the shell is mounting and WebKit can report a
  // fatal "Importing a module script failed" before Svelte recovers. Keep
  // every native entry in the initial dependency optimization set so the
  // launcher can hand Tauri a stable graph on a cold start.
  optimizeDeps: {
    // SvelteKit loads routes as client-side dynamic imports, so the default
    // entry scan only reaches the initially-rendered route. The 152
    // `lucide-svelte/icons/*` subpaths and the native modules below live in
    // components that mount later, so Vite used to discover them *after* the
    // WebView had already resolved the shared `icons` chunk name. That
    // mid-session re-optimization rewrites the chunk under the mounted app and
    // WebKit reports "Importing a module script failed" with no Svelte error
    // boundary able to recover. Scanning every source file up front makes the
    // optimized dep set complete and stable before the first WebView request.
    entries: ['src/**/*.{svelte,ts,js}'],
    include: [
      ...(process.env.KORYPHAIOS_E2E_DEV === '1' ? usedIconImports() : []),
      // Link device loads this on demand. Keep its URL stable on the first pairing.
      'qrcode',
      '@tauri-apps/api/app',
      '@tauri-apps/api/core',
      '@tauri-apps/api/event',
      '@tauri-apps/api/window',
      '@tauri-apps/api/webview',
      '@tauri-apps/plugin-clipboard-manager',
      '@tauri-apps/plugin-notification',
      '@tauri-apps/plugin-process',
      '@tauri-apps/plugin-shell',
    ],
  },
  server: {
    // Tests exercise reconnect explicitly. A framework plugin may register
    // its own watcher even with watch:null. Disable HMR delivery as well so
    // unrelated edits cannot remount the composer or close an open dialog.
    ...(process.env.KORYPHAIOS_E2E_DEV === '1' ? { watch: null, hmr: false } : {}),
    host: '0.0.0.0',
    fs: {
      // Allow serving files from the shared workspace
      allow: ['..', '../..'],
    },
    proxy: {
      '/api': { target, changeOrigin: true },
      '/ws': { target: wsBase, ws: true, changeOrigin: true },
    },
  },
  define: {
    'import.meta.env.VITE_BACKEND_URL': JSON.stringify(isStaticBuild ? '' : target),
    'import.meta.env.VITE_BACKEND_WS_URL': JSON.stringify(isStaticBuild ? '' : wsTarget),
    __KORYPHAIOS_FRONTEND_VERSION__: JSON.stringify(frontendVersion),
    __KORYPHAIOS_FRONTEND_BUNDLE_HASH__: JSON.stringify(frontendBundleHash),
  },
  // Build settings - use ES2020 for Svelte 5 runes support
  build: {
    target: 'es2020',
    minify: true,
    sourcemap: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return;
          if (id.includes('@tauri-apps')) return 'tauri';
          if (id.includes('lucide-svelte')) return 'icons';
          if (
            id.includes('marked') ||
            id.includes('highlight.js') ||
            id.includes('diff-match-patch')
          ) {
            return 'text-tools';
          }
        },
      },
    },
  },
  esbuild: {
    target: 'es2020',
  },
});
