import { fileURLToPath } from 'node:url';

import { createServer, type ViteDevServer } from 'vite';

/**
 * Loads modules of the console for a render test the way the bundler would, without a browser or a server that
 * listens: `@swellwright/ui` is a build for the bundler (it imports `dayjs/locale/ru` without an extension and takes
 * the default of a CommonJS package), which Node's own loader cannot load. Nothing is bound to a port, nothing is
 * watched, and the configuration of the application is not read (its plugins are for the build and the dev server).
 */
export interface ConsoleModules {
  load: <T>(path: string) => Promise<T>;
  close: () => Promise<void>;
}

export async function startConsoleModules(): Promise<ConsoleModules> {
  // src/i18n.ts sets the language of the page when it is loaded; there is no page here, only the one property it writes.
  const hadDocument = 'document' in globalThis;
  if (!hadDocument) {
    Object.defineProperty(globalThis, 'document', {
      value: { documentElement: { lang: '' } },
      configurable: true,
    });
  }
  // test-dist/test/support/ -> apps/web
  const root = fileURLToPath(new URL('../../..', import.meta.url));
  const server: ViteDevServer = await createServer({
    root,
    configFile: false,
    logLevel: 'silent',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    // color-hash ships a CommonJS main and an ES module: the bundler takes the second, so this does too.
    ssr: { noExternal: [/^@swellwright\//u, 'color-hash'] },
  });
  return {
    load: <T>(path: string) => server.ssrLoadModule(path) as Promise<T>,
    close: async () => {
      await server.close();
      if (!hadDocument) {
        Reflect.deleteProperty(globalThis, 'document');
      }
    },
  };
}
