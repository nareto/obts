import { access, lstat, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createObtsServer, type ObtsServer } from '../src/server/app.js';
import { eventually } from './helpers/eventually.js';

type ResponseBody = Record<string, unknown>;

/** Waits until the background worker has recorded the residue verdict the case is about. */
async function waitForUnattributedResidue(server: ObtsServer, vaultId: string, cookie: string | string[] | undefined): Promise<ResponseBody> {
  return await eventually(async () => {
    const response = await server.app.inject({ method: 'GET', url: `/api/v1/vault-deletions/${vaultId}`, headers: { cookie } });
    expect(response.statusCode).toBe(200);
    const latest = response.json() as ResponseBody;
    return latest.error_code === 'unattributed_residue' ? latest : false;
  });
}

describe('server-owned vault deletion lifecycle', () => {
  let root: string | undefined;
  let server: ObtsServer | undefined;
  let heldAdmission: { release(): void } | undefined;

  afterEach(async () => {
    heldAdmission?.release();
    await server?.app.close();
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('requires the full target confirmation, does not require recent auth, and retains a redacted receipt', async () => {
    root = await mkdtemp(join(tmpdir(), 'obts-vault-delete-'));
    server = await createObtsServer({
      dataDir: join(root, 'server-data'),
      publicBaseUrl: 'http://127.0.0.1:0',
      sessionSecret: 'test-session-secret-with-enough-entropy'
    }, { readiness: { autoStart: false } });
    const setup = await server.app.inject({
      method: 'POST',
      url: '/api/v1/setup',
      payload: { username: 'owner', password: 'correct horse battery staple' }
    });
    const cookie = setup.headers['set-cookie'];
    const csrf = (setup.json() as { csrf_token: string }).csrf_token;
    const created = await server.app.inject({
      method: 'POST',
      url: '/api/v1/vaults',
      headers: { cookie, 'x-obts-csrf': csrf },
      payload: { display_name: 'Synthetic secret name' }
    });
    const vaultId = (created.json() as { vault_id: string }).vault_id;
    const otherCreated = await server.app.inject({
      method: 'POST',
      url: '/api/v1/vaults',
      headers: { cookie, 'x-obts-csrf': csrf },
      payload: { display_name: 'Other synthetic vault' }
    });
    const otherVaultId = (otherCreated.json() as { vault_id: string }).vault_id;
    await server.store.mutate((db) => {
      const session = db.sessions[0];
      if (session) session.recent_auth_at = new Date(0).toISOString();
    });

    const invalid = await server.app.inject({
      method: 'DELETE',
      url: `/api/v1/vaults/${vaultId}`,
      headers: { cookie, 'x-obts-csrf': csrf },
      payload: { confirmation: 'DELETE wrong' }
    });
    expect(invalid.statusCode).toBe(400);

    const accepted = await server.app.inject({
      method: 'DELETE',
      url: `/api/v1/vaults/${vaultId}`,
      headers: { cookie, 'x-obts-csrf': csrf },
      payload: { confirmation: `DELETE ${vaultId}` }
    });
    expect(accepted.statusCode).toBe(202);
    expect(accepted.json()).toMatchObject({ vault_id: vaultId, status: 'deleting', completed_at: null });

    const active = server;
    await eventually(async () => {
      const status = await active.app.inject({ method: 'GET', url: '/api/v1/vault-deletions', headers: { cookie } });
      const body = status.json() as { deletions: Array<ResponseBody> };
      return body.deletions[0]?.status === 'deleted';
    });
    const final = await server.app.inject({ method: 'GET', url: `/api/v1/vault-deletions/${vaultId}`, headers: { cookie } });
    expect(final.statusCode).toBe(200);
    const receipt = final.json() as ResponseBody;
    expect(receipt).toMatchObject({ vault_id: vaultId, status: 'deleted' });
    expect(JSON.stringify(receipt)).not.toContain('Synthetic secret name');
    expect(JSON.stringify(receipt)).not.toContain('server-data');
    const repeated = await server.app.inject({
      method: 'DELETE',
      url: `/api/v1/vaults/${vaultId}`,
      headers: { cookie, 'x-obts-csrf': csrf },
      payload: {}
    });
    expect(repeated.statusCode).toBe(200);
    expect((await server.store.snapshot()).vaults.some((vault) => vault.vault_id === vaultId)).toBe(false);
    expect((await server.store.snapshot()).vaults.some((vault) => vault.vault_id === otherVaultId)).toBe(true);
    await expect(access(join(root!, 'server-data', 'metadata', 'operation-history', vaultId))).rejects.toMatchObject({ code: 'ENOENT' });
    await access(join(root!, 'server-data', 'git', `${otherVaultId}.git`));
  });

  it('accepts deletion before a held admission drains and defers erasure until release', async () => {
    root = await mkdtemp(join(tmpdir(), 'obts-vault-delete-ordering-'));
    server = await createObtsServer({ dataDir: join(root, 'server-data'), sessionSecret: 'test-session-secret-with-enough-entropy' }, { readiness: { autoStart: false } });
    const setup = await server.app.inject({
      method: 'POST',
      url: '/api/v1/setup',
      payload: { username: 'owner', password: 'correct horse battery staple' }
    });
    const cookie = setup.headers['set-cookie'];
    const csrf = (setup.json() as { csrf_token: string }).csrf_token;
    const created = await server.app.inject({
      method: 'POST',
      url: '/api/v1/vaults',
      headers: { cookie, 'x-obts-csrf': csrf },
      payload: { display_name: 'Held synthetic vault' }
    });
    const vaultId = (created.json() as { vault_id: string }).vault_id;
    heldAdmission = await server.lifecycle.acquireAdmission(vaultId);

    const accepted = await server.app.inject({
      method: 'DELETE',
      url: `/api/v1/vaults/${vaultId}`,
      headers: { cookie, 'x-obts-csrf': csrf },
      payload: { confirmation: `DELETE ${vaultId}` }
    });
    expect(accepted.statusCode).toBe(202);
    expect(accepted.json()).toMatchObject({ vault_id: vaultId, status: 'deleting' });
    await access(join(root, 'server-data', 'git', `${vaultId}.git`));
    const beforeRelease = await server.store.snapshot();
    expect(beforeRelease.vaults.some((vault) => vault.vault_id === vaultId)).toBe(true);
    expect(beforeRelease.deletion_jobs.some((job) => job.vault_id === vaultId)).toBe(true);
    expect(beforeRelease.deletion_receipts.some((receipt) => receipt.vault_id === vaultId)).toBe(false);

    heldAdmission.release();
    heldAdmission = undefined;
    const active = server;
    await eventually(async () => {
      const status = await active.app.inject({ method: 'GET', url: `/api/v1/vault-deletions/${vaultId}`, headers: { cookie } });
      return status.statusCode === 200 && (status.json() as ResponseBody).status === 'deleted';
    });
    await expect(access(join(root, 'server-data', 'git', `${vaultId}.git`))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(access(join(root, 'server-data', 'metadata', 'operation-history', vaultId))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('resumes after Git erasure when later cleanup publication fails', async () => {
    root = await mkdtemp(join(tmpdir(), 'obts-vault-delete-resume-'));
    const dataDir = join(root, 'server-data');
    // The retry belongs to the worker; the case drives it instead of waiting out the production pause. The
    // injected cleanup failure happens once, so the retry succeeds immediately.
    server = await createObtsServer({ dataDir, sessionSecret: 'test-session-secret-with-enough-entropy' }, {
      readiness: { autoStart: false }, vaultLifecycle: { retryDelayMs: 0 }
    });
    const setup = await server.app.inject({
      method: 'POST',
      url: '/api/v1/setup',
      payload: { username: 'owner', password: 'correct horse battery staple' }
    });
    const cookie = setup.headers['set-cookie'];
    const csrf = (setup.json() as { csrf_token: string }).csrf_token;
    const created = await server.app.inject({
      method: 'POST',
      url: '/api/v1/vaults',
      headers: { cookie, 'x-obts-csrf': csrf },
      payload: { display_name: 'Resumable synthetic vault' }
    });
    const vaultId = (created.json() as { vault_id: string }).vault_id;
    const active = server;
    const repository = join(dataDir, 'git', `${vaultId}.git`);
    const originalCleanup = active.store.cleanupPersistenceTemps.bind(active.store);
    let injected = true;
    let phaseAtFailure: string | null = null;
    active.store.cleanupPersistenceTemps = async () => {
      if (injected) {
        injected = false;
        phaseAtFailure = (await active.store.snapshot()).deletion_jobs.find((candidate) => candidate.vault_id === vaultId)?.phase ?? null;
        throw new Error('synthetic cleanup failure after Git erasure');
      }
      await originalCleanup();
    };

    const accepted = await server.app.inject({
      method: 'DELETE',
      url: `/api/v1/vaults/${vaultId}`,
      headers: { cookie, 'x-obts-csrf': csrf },
      payload: { confirmation: `DELETE ${vaultId}` }
    });
    expect(accepted.statusCode).toBe(202);
    await eventually(() => !injected);
    expect(phaseAtFailure).toBe('erasing');
    await expect(lstat(repository)).rejects.toMatchObject({ code: 'ENOENT' });
    await eventually(async () => (await active.store.snapshot()).deletion_receipts.some((receipt) => receipt.vault_id === vaultId));
  });

  it('keeps a deletion pending when its Git target was initially missing', async () => {
    root = await mkdtemp(join(tmpdir(), 'obts-vault-delete-missing-target-'));
    const dataDir = join(root, 'server-data');
    server = await createObtsServer({ dataDir, sessionSecret: 'test-session-secret-with-enough-entropy' }, { readiness: { autoStart: false } });
    const setup = await server.app.inject({
      method: 'POST',
      url: '/api/v1/setup',
      payload: { username: 'owner', password: 'correct horse battery staple' }
    });
    const cookie = setup.headers['set-cookie'];
    const csrf = (setup.json() as { csrf_token: string }).csrf_token;
    const created = await server.app.inject({
      method: 'POST',
      url: '/api/v1/vaults',
      headers: { cookie, 'x-obts-csrf': csrf },
      payload: { display_name: 'Missing target synthetic vault' }
    });
    const vaultId = (created.json() as { vault_id: string }).vault_id;
    const repository = join(dataDir, 'git', `${vaultId}.git`);
    await rm(repository, { recursive: true, force: true });
    const accepted = await server.app.inject({
      method: 'DELETE',
      url: `/api/v1/vaults/${vaultId}`,
      headers: { cookie, 'x-obts-csrf': csrf },
      payload: { confirmation: `DELETE ${vaultId}` }
    });
    expect(accepted.statusCode).toBe(202);
    const active = server;
    const snapshot = await eventually(async () => {
      const latest = await active.store.snapshot();
      const job = latest.deletion_jobs.find((candidate) => candidate.vault_id === vaultId);
      return job?.error_code === 'storage_unavailable' ? latest : false;
    });
    expect(snapshot.deletion_jobs.find((job) => job.vault_id === vaultId)).toMatchObject({
      phase: 'draining',
      error_code: 'storage_unavailable'
    });
    expect(snapshot.deletion_receipts.some((receipt) => receipt.vault_id === vaultId)).toBe(false);
    await expect(lstat(repository)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects an admission whose durable check races barrier closure', async () => {
    root = await mkdtemp(join(tmpdir(), 'obts-vault-delete-admission-race-'));
    server = await createObtsServer({ dataDir: join(root, 'server-data'), sessionSecret: 'test-session-secret-with-enough-entropy' }, { readiness: { autoStart: false } });
    const setup = await server.app.inject({
      method: 'POST',
      url: '/api/v1/setup',
      payload: { username: 'owner', password: 'correct horse battery staple' }
    });
    const cookie = setup.headers['set-cookie'];
    const csrf = (setup.json() as { csrf_token: string }).csrf_token;
    const created = await server.app.inject({
      method: 'POST',
      url: '/api/v1/vaults',
      headers: { cookie, 'x-obts-csrf': csrf },
      payload: { display_name: 'Admission race synthetic vault' }
    });
    const vaultId = (created.json() as { vault_id: string }).vault_id;

    let releaseSnapshot!: () => void;
    let signalSnapshot!: () => void;
    const snapshotEntered = new Promise<void>((resolve) => { signalSnapshot = resolve; });
    const snapshotGate = new Promise<void>((resolve) => { releaseSnapshot = resolve; });
    const originalRead = server.store.read.bind(server.store);
    let firstSnapshot = true;
    const snapshotSpy = vi.spyOn(server.store, 'read').mockImplementation(async (select) => {
      if (firstSnapshot) {
        firstSnapshot = false;
        signalSnapshot();
        await snapshotGate;
      }
      return await originalRead(select);
    });
    const acquiring = server.lifecycle.acquireAdmission(vaultId);
    await snapshotEntered;
    const accepted = await server.app.inject({
      method: 'DELETE',
      url: `/api/v1/vaults/${vaultId}`,
      headers: { cookie, 'x-obts-csrf': csrf },
      payload: { confirmation: `DELETE ${vaultId}` }
    });
    expect(accepted.statusCode).toBe(202);
    releaseSnapshot();
    snapshotSpy.mockRestore();
    await expect(acquiring).rejects.toMatchObject({ code: 'vault_deleting', statusCode: 409 });
  });

  it('retains an unattributed transfer residue as pending across restart', async () => {
    root = await mkdtemp(join(tmpdir(), 'obts-vault-delete-restart-'));
    const dataDir = join(root, 'server-data');
    server = await createObtsServer({ dataDir, sessionSecret: 'test-session-secret-with-enough-entropy' }, { readiness: { autoStart: false } });
    const setup = await server.app.inject({
      method: 'POST',
      url: '/api/v1/setup',
      payload: { username: 'owner', password: 'correct horse battery staple' }
    });
    const cookie = setup.headers['set-cookie'];
    const csrf = (setup.json() as { csrf_token: string }).csrf_token;
    const created = await server.app.inject({
      method: 'POST',
      url: '/api/v1/vaults',
      headers: { cookie, 'x-obts-csrf': csrf },
      payload: { display_name: 'Pending synthetic vault' }
    });
    const vaultId = (created.json() as { vault_id: string }).vault_id;
    await mkdir(join(dataDir, 'transfers', 'trn_unattributed'), { recursive: true });
    const accepted = await server.app.inject({
      method: 'DELETE',
      url: `/api/v1/vaults/${vaultId}`,
      headers: { cookie, 'x-obts-csrf': csrf },
      payload: { confirmation: `DELETE ${vaultId}` }
    });
    expect(accepted.statusCode).toBe(202);
    const pending = await waitForUnattributedResidue(server, vaultId, cookie);
    expect(pending).toMatchObject({ status: 'deleting', error_code: 'unattributed_residue' });
    await server.app.close();
    server = await createObtsServer({ dataDir, sessionSecret: 'test-session-secret-with-enough-entropy' }, { readiness: { autoStart: false } });
    const restored = await server.app.inject({ method: 'GET', url: `/api/v1/vault-deletions/${vaultId}`, headers: { cookie } });
    expect(restored.statusCode).toBe(200);
    expect(restored.json()).toMatchObject({ status: 'deleting' });
  });

  it('keeps unknown targets indistinguishable before confirmation validation', async () => {
    root = await mkdtemp(join(tmpdir(), 'obts-vault-delete-scope-'));
    server = await createObtsServer({ dataDir: join(root, 'server-data'), sessionSecret: 'test-session-secret-with-enough-entropy' }, { readiness: { autoStart: false } });
    const setup = await server.app.inject({
      method: 'POST',
      url: '/api/v1/setup',
      payload: { username: 'owner', password: 'correct horse battery staple' }
    });
    const cookie = setup.headers['set-cookie'];
    const csrf = (setup.json() as { csrf_token: string }).csrf_token;
    const unknown = await server.app.inject({
      method: 'DELETE',
      url: '/api/v1/vaults/vlt_unknown',
      headers: { cookie, 'x-obts-csrf': csrf },
      payload: { confirmation: 'wrong' }
    });
    const missing = await server.app.inject({
      method: 'DELETE',
      url: '/api/v1/vaults/vlt_unknown',
      headers: { cookie, 'x-obts-csrf': csrf },
      payload: { confirmation: 'wrong' }
    });
    expect(unknown.statusCode).toBe(404);
    expect(missing.statusCode).toBe(404);
  });
});
