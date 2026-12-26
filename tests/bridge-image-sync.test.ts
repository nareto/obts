import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { ObtsPluginClient } from '../src/client/core.js';
import { createObtsServer, type ObtsServer } from '../src/server/app.js';

const roots: string[] = [];
const servers: ObtsServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.app.close()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })));
});

// Two real 1x1 PNGs. The PNG signature alone carries non-UTF-8 (0x89) and CRLF bytes.
const DIAGRAM_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
const REPLACEMENT_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

async function settle(plugin: ObtsPluginClient, maxCycles = 6): Promise<string> {
  let status = '';
  for (let cycle = 0; cycle < maxCycles && status !== 'Synced'; cycle += 1) {
    status = (await plugin.syncOnce()).status;
  }
  return status;
}

async function syncDevices(bridge: ObtsPluginClient, peer: ObtsPluginClient): Promise<void> {
  expect(await settle(bridge)).toBe('Synced');
  expect(await settle(peer)).toBe('Synced');
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'obts-bridge-image-'));
  roots.push(root);
  const server = await createObtsServer(
    { dataDir: join(root, 'data'), sessionSecret: 'bridge-image-sync-secret' },
    { readiness: { autoStart: false } }
  );
  servers.push(server);
  const url = await server.app.listen({ port: 0, host: '127.0.0.1' });
  const setup = await server.app.inject({
    method: 'POST',
    url: '/api/v1/setup',
    payload: { username: 'owner', password: 'bridge-image-password-1234' }
  });
  expect(setup.statusCode).toBe(201);
  const headers = { cookie: setup.headers['set-cookie'], 'x-obts-csrf': setup.json().csrf_token };
  const vault = await server.app.inject({
    method: 'POST',
    url: '/api/v1/vaults',
    headers,
    payload: { display_name: 'Bridge images' }
  });
  expect(vault.statusCode).toBe(201);
  const vaultId = vault.json().vault_id as string;
  const pair = async (dir: string, deviceName: string) => {
    await mkdir(dir, { recursive: true });
    const plugin = new ObtsPluginClient(dir, { serverUrl: url, deviceName });
    const connection = await plugin.startOnboarding('Bridge images');
    const approval = await server.app.inject({
      method: 'POST',
      url: `/api/v1/connections/${connection.connection_id}/approve`,
      headers,
      payload: { selection: 'existing_vault', vault_id: vaultId }
    });
    expect(approval.statusCode).toBe(200);
    const analysis = await plugin.analyzeOnboarding(connection.connection_id, connection.connection_secret);
    await plugin.finishOnboarding({
      connectionId: connection.connection_id,
      secret: connection.connection_secret,
      analysis,
      mode: 'use_server'
    });
    return plugin;
  };
  const bridgeDir = join(root, 'bridge');
  const peerDir = join(root, 'peer');
  const bridge = await pair(bridgeDir, 'bridge-device');
  const peer = await pair(peerDir, 'peer-device');
  expect(await settle(bridge)).toBe('Synced');
  expect(await settle(peer)).toBe('Synced');
  return { bridge, peer, bridgeDir, peerDir };
}

describe('bridge image sync', () => {
  it('syncs a created binary image and the canvas referencing it byte for byte', async () => {
    const { bridge, peer, bridgeDir, peerDir } = await fixture();
    const imagePath = 'Attachments/Diagram.png';
    await mkdir(join(bridgeDir, 'Attachments'), { recursive: true });
    await writeFile(join(bridgeDir, imagePath), DIAGRAM_PNG);
    await writeFile(join(bridgeDir, 'Board.canvas'), JSON.stringify({
      nodes: [
        { id: 'image', type: 'file', file: imagePath, x: 0, y: 0, width: 400, height: 400 },
        { id: 'note', type: 'text', text: `![[${imagePath}]]`, x: 400, y: 0, width: 400, height: 400 }
      ],
      edges: []
    }));
    await bridge.recordLocalChangeHint([imagePath]);

    await syncDevices(bridge, peer);

    const peerBytes = await readFile(join(peerDir, imagePath));
    expect(peerBytes.equals(DIAGRAM_PNG)).toBe(true);
    const canvas = JSON.parse(await readFile(join(peerDir, 'Board.canvas'), 'utf8')) as {
      nodes: Array<Record<string, unknown>>;
    };
    const fileNode = canvas.nodes.find((node) => node.type === 'file');
    const embed = /!\[\[([^\]]+)\]\]/u.exec(
      String(canvas.nodes.find((node) => typeof node.text === 'string')?.text ?? '')
    );
    expect(fileNode?.file).toBe(imagePath);
    expect(embed?.[1]).toBe(imagePath);
    for (const namedPath of [String(fileNode?.file), embed?.[1] ?? '']) {
      expect((await stat(join(peerDir, namedPath))).isFile()).toBe(true);
    }
  });

  it('syncs replacement bytes at the same image path byte for byte', async () => {
    const { bridge, peer, bridgeDir, peerDir } = await fixture();
    const imagePath = 'Attachments/Diagram.png';
    await mkdir(join(bridgeDir, 'Attachments'), { recursive: true });
    await writeFile(join(bridgeDir, imagePath), DIAGRAM_PNG);
    await bridge.recordLocalChangeHint([imagePath]);
    await syncDevices(bridge, peer);
    expect((await readFile(join(peerDir, imagePath))).equals(DIAGRAM_PNG)).toBe(true);

    expect(REPLACEMENT_PNG.equals(DIAGRAM_PNG)).toBe(false);
    await writeFile(join(bridgeDir, imagePath), REPLACEMENT_PNG);
    await bridge.recordLocalChangeHint([imagePath]);
    await syncDevices(bridge, peer);
    expect((await readFile(join(peerDir, imagePath))).equals(REPLACEMENT_PNG)).toBe(true);
  });

  it('syncs a move with a rename pair and removes the old path on the peer', async () => {
    const { bridge, peer, bridgeDir, peerDir } = await fixture();
    const sourcePath = 'Attachments/Diagram.png';
    const destinationPath = 'Projects/Diagram.png';
    await mkdir(join(bridgeDir, 'Attachments'), { recursive: true });
    await writeFile(join(bridgeDir, sourcePath), DIAGRAM_PNG);
    await bridge.recordLocalChangeHint([sourcePath]);
    await syncDevices(bridge, peer);

    await mkdir(join(bridgeDir, 'Projects'), { recursive: true });
    await rename(join(bridgeDir, sourcePath), join(bridgeDir, destinationPath));
    const queued = await bridge.queueLocalChanges({
      paths: [sourcePath, destinationPath],
      rename_pairs: [{ source_path: sourcePath, destination_path: destinationPath }]
    });
    expect(queued.status).toBe('queued_local');

    await syncDevices(bridge, peer);
    expect((await readFile(join(peerDir, destinationPath))).equals(DIAGRAM_PNG)).toBe(true);
    expect(await fileExists(join(peerDir, sourcePath))).toBe(false);
  });

  it('syncs a delete and removes the image from the peer', async () => {
    const { bridge, peer, bridgeDir, peerDir } = await fixture();
    const imagePath = 'Attachments/Diagram.png';
    await mkdir(join(bridgeDir, 'Attachments'), { recursive: true });
    await writeFile(join(bridgeDir, imagePath), DIAGRAM_PNG);
    await bridge.recordLocalChangeHint([imagePath]);
    await syncDevices(bridge, peer);
    expect(await fileExists(join(peerDir, imagePath))).toBe(true);

    await rm(join(bridgeDir, imagePath));
    const queued = await bridge.queueLocalChanges({ paths: [imagePath] });
    expect(queued.status).toBe('queued_local');

    await syncDevices(bridge, peer);
    expect(await fileExists(join(peerDir, imagePath))).toBe(false);
  });
});
