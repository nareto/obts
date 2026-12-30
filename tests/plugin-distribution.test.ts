import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createObtsServer, type ObtsServer } from '../src/server/app.js';

const PLUGIN_FILES = ['main.js', 'manifest.json', 'styles.css'];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function tempDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'obts-distribution-'));
  cleanups.push(async () => await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return root;
}

async function serve(publicBaseUrl = 'https://obts.example.com/base'): Promise<ObtsServer> {
  const server = await createObtsServer(
    { dataDir: join(await tempDir(), 'data'), publicBaseUrl, sessionSecret: 'plugin-distribution-signing-key' },
    { readiness: { autoStart: false } }
  );
  cleanups.push(async () => await server.app.close());
  return server;
}

/** A listening server whose public origin is the address it listens on, so the served script reaches it. */
async function listen(): Promise<{ server: ObtsServer; origin: string }> {
  const server = await serve();
  const origin = await server.app.listen({ host: '127.0.0.1', port: 0 });
  server.config.publicBaseUrl = origin;
  return { server, origin };
}

async function install(origin: string, args: string[]): Promise<{ code: number | null; output: string }> {
  const script = await (await fetch(`${origin}/install.sh`)).text();
  return await new Promise((resolve, reject) => {
    const child = spawn('bash', ['-s', '--', ...args], { env: { ...process.env, NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' } });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, output }));
    child.stdin.end(script);
  });
}

async function expectInstalled(vault: string): Promise<void> {
  for (const file of PLUGIN_FILES) {
    expect(await readFile(join(vault, '.obsidian/plugins/obts', file))).toEqual(await readFile(join('obsidian-plugin', file)));
  }
  expect(await readdir(join(vault, '.obsidian/plugins'))).toEqual(['obts']);
}

describe('plugin distribution routes', () => {
  it('serves the page, the script and the plugin files without authentication and uncached', async () => {
    const server = await serve();
    const routes: Array<[string, string, string | null]> = [
      ['/install', 'text/html; charset=utf-8', 'install.html'],
      ['/install.sh', 'text/x-shellscript; charset=utf-8', null],
      ['/plugin/main.js', 'text/javascript; charset=utf-8', 'main.js'],
      ['/plugin/manifest.json', 'application/json; charset=utf-8', 'manifest.json'],
      ['/plugin/styles.css', 'text/css; charset=utf-8', 'styles.css'],
      ['/plugin/SHA256SUMS', 'text/plain; charset=utf-8', null]
    ];
    for (const [url, contentType, file] of routes) {
      const response = await server.app.inject({ method: 'GET', url });
      expect(response.statusCode, url).toBe(200);
      expect(response.headers['content-type'], url).toBe(contentType);
      expect(response.headers['cache-control'], url).toBe('no-store');
      if (file) expect(response.rawPayload, url).toEqual(await readFile(join('obsidian-plugin', file)));
    }
  });

  it('lists a checksum for exactly the served plugin bytes', async () => {
    const server = await serve();
    const expected: string[] = [];
    for (const file of PLUGIN_FILES) {
      const served = (await server.app.inject({ method: 'GET', url: `/plugin/${file}` })).rawPayload;
      expected.push(`${createHash('sha256').update(served).digest('hex')}  ${file}`);
    }
    const sums = (await server.app.inject({ method: 'GET', url: '/plugin/SHA256SUMS' })).body;
    expect(sums.trimEnd().split('\n').sort()).toEqual(expected.sort());
    expect(sums.endsWith('\n')).toBe(true);
  });

  it('answers any other plugin name with the static 404', async () => {
    const server = await serve();
    for (const url of ['/plugin/data.json', '/plugin/install.sh', '/plugin/src/main.cjs', '/plugin/..%2Fpackage.json', '/plugin/']) {
      const response = await server.app.inject({ method: 'GET', url });
      expect(response.statusCode, url).toBe(404);
      expect(response.json().error.code, url).toBe('not_found');
      expect(response.headers['cache-control'], url).toBe('no-store');
    }
  });

  it('writes the configured public origin into the shell script', async () => {
    const server = await serve();
    const script = (await server.app.inject({ method: 'GET', url: '/install.sh' })).body;
    expect(script).toContain("server='https://obts.example.com'");
    expect(script).not.toContain('__OBTS_SERVER_URL__');
    expect(script).not.toContain('obts.example.com/base');
  });
});

describe('served install.sh', () => {
  it('installs into a new empty folder', async () => {
    const { origin } = await listen();
    const vault = join(await tempDir(), 'My Vault');
    await mkdir(vault);
    const result = await install(origin, [vault]);
    expect(result.code, result.output).toBe(0);
    await expectInstalled(vault);
    expect(JSON.parse(await readFile(join(vault, '.obsidian/plugins/obts/data.json'), 'utf8'))).toEqual({ serverUrl: origin });
    expect(JSON.parse(await readFile(join(vault, '.obsidian/community-plugins.json'), 'utf8'))).toEqual(['obts']);
  });

  it('keeps the settings and plugin list of an existing vault byte-identical', async () => {
    const { origin } = await listen();
    const vault = await tempDir();
    await mkdir(join(vault, '.obsidian/plugins/obts'), { recursive: true });
    const settings = '{ "serverUrl": "https://obts.example.com",\n  "deviceName": "Desk" }';
    const plugins = '[ "other-plugin" ]';
    await writeFile(join(vault, '.obsidian/plugins/obts/data.json'), settings);
    await writeFile(join(vault, '.obsidian/community-plugins.json'), plugins);
    const result = await install(origin, [vault]);
    expect(result.code, result.output).toBe(0);
    await expectInstalled(vault);
    expect(await readFile(join(vault, '.obsidian/plugins/obts/data.json'), 'utf8')).toBe(settings);
    expect(await readFile(join(vault, '.obsidian/community-plugins.json'), 'utf8')).toBe(plugins);
    expect(result.output).toContain('Enable "Obsidian True Sync" in Obsidian');
  });

  it('only asks for a restart when the plugin was already installed', async () => {
    const { origin } = await listen();
    const vault = await tempDir();
    await install(origin, [vault]);
    const again = await install(origin, [vault]);
    expect(again.code, again.output).toBe(0);
    expect(again.output).toContain('Restart Obsidian');
    expect(again.output).not.toContain('Set up sync');
  });

  it('fails without a folder argument or with a missing folder and creates nothing', async () => {
    const { origin } = await listen();
    const parent = await tempDir();
    const missing = await install(origin, [join(parent, 'typo')]);
    expect(missing.code).not.toBe(0);
    expect(missing.output).toContain('does not exist');
    expect(await readdir(parent)).toEqual([]);
    const unnamed = await install(origin, []);
    expect(unnamed.code).not.toBe(0);
    expect(unnamed.output).toContain('<vault folder>');
  });

  it('leaves an installed version unchanged when a checksum is wrong', async () => {
    const { server, origin } = await listen();
    const proxy: Server = createServer((request, response) => {
      void fetch(`${origin}${request.url}`).then(async (upstream) => {
        const body = Buffer.from(await upstream.arrayBuffer());
        response.writeHead(upstream.status).end(request.url === '/plugin/main.js' ? Buffer.concat([body, Buffer.from(' ')]) : body);
      });
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    cleanups.push(async () => await new Promise<void>((resolve) => { proxy.close(() => resolve()); proxy.closeAllConnections(); }));
    const damaged = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    server.config.publicBaseUrl = damaged;

    const vault = await tempDir();
    await mkdir(join(vault, '.obsidian/plugins/obts'), { recursive: true });
    for (const file of PLUGIN_FILES) await writeFile(join(vault, '.obsidian/plugins/obts', file), `installed ${file}`);
    const result = await install(damaged, [vault]);
    expect(result.code, result.output).not.toBe(0);
    expect(result.output).toContain('checksum');
    for (const file of PLUGIN_FILES) {
      expect(await readFile(join(vault, '.obsidian/plugins/obts', file), 'utf8')).toBe(`installed ${file}`);
    }
    expect((await readdir(join(vault, '.obsidian/plugins/obts'))).sort()).toEqual([...PLUGIN_FILES].sort());
    expect(await readdir(join(vault, '.obsidian/plugins'))).toEqual(['obts']);
    expect(await readdir(join(vault, '.obsidian'))).toEqual(['plugins']);
  });
});
