import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:https';
import type { TLSSocket } from 'node:tls';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInfrastructure, buildPersistentVolume } from '../src/infrastructure.js';
import type { AliyunWorkspaceConfig } from '../src/config.js';

test('Kubernetes mTLS verifies peer, sends no Bearer token and frames DELETE before re-projection', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kube-mtls-'));
  const cert = join(dir, 'cert.pem'), key = join(dir, 'key.pem');
  let server: ReturnType<typeof createServer> | undefined;
  try {
    // Use a config instead of -addext for compatibility with macOS LibreSSL.
    const openssl = join(dir, 'openssl.cnf');
    await writeFile(openssl, '[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=server\n[dn]\nCN=localhost\n[server]\nsubjectAltName=IP:127.0.0.1\n');
    execFileSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-keyout', key,
      '-out', cert, '-days', '1', '-config', openssl], { stdio: 'ignore' });
    const pem = await readFile(cert);
    const domain = 'ap-test.fs-unit-cn.test.nas.aliyuncs.com';
    const pv = buildPersistentVolume('alice', domain, 50 * 1024 ** 3);
    let present = false;
    const calls: string[] = [], deleteBodies: unknown[] = [];
    server = createServer({ cert: pem, key: await readFile(key), ca: pem, requestCert: true, rejectUnauthorized: true }, (req, res) => {
      assert.equal((req.socket as TLSSocket).authorized, true);
      assert.equal(req.headers.authorization, undefined);
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        calls.push(req.method!);
        const body = Buffer.concat(chunks).toString();
        if (req.method === 'POST') {
          assert.equal(Number(req.headers['content-length']), Buffer.byteLength(body));
          assert.equal(JSON.parse(body).metadata.name, 'afs-user-alice');
          res.statusCode = present ? 409 : 201; present = true;
        } else if (req.method === 'DELETE') {
          assert.equal(Number(req.headers['content-length']), Buffer.byteLength(body));
          deleteBodies.push(JSON.parse(body)); present = false;
        } else if (!present) res.statusCode = 404;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ...pv, metadata: { ...pv.metadata, uid: 'test-volume-uid' } }));
      });
    });
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    const address = server.address(); assert.ok(address && typeof address !== 'string');
    const config = { k8sApiUrl: `https://127.0.0.1:${address.port}`, k8sClientCertFile: cert, k8sClientKeyFile: key,
      k8sCaFile: cert, k8sServiceToken: 'must-not-be-sent', workloadTokenFile: '/nonexistent-token' } as AliyunWorkspaceConfig;
    const infra = createInfrastructure(config);
    await infra.ensureK8sPersistentVolume('alice', domain, 50 * 1024 ** 3);
    await infra.ensureK8sPersistentVolume('alice', domain, 50 * 1024 ** 3);
    await infra.deleteK8sPersistentVolume('alice');
    await infra.ensureK8sPersistentVolume('alice', domain, 50 * 1024 ** 3);
    assert.deepEqual(calls, ['POST', 'POST', 'GET', 'GET', 'DELETE', 'POST']);
    assert.deepEqual(deleteBodies, [{ apiVersion: 'v1', kind: 'DeleteOptions', preconditions: { uid: 'test-volume-uid' } }]);
    // Credential files are reread, rather than cached beyond external rotation.
    await writeFile(cert, 'invalid certificate');
    await assert.rejects(infra.ensureK8sPersistentVolume('alice', domain, 50 * 1024 ** 3));
  } finally {
    if (server) { server.closeAllConnections(); await new Promise<void>(resolve => server!.close(() => resolve())); }
    await rm(dir, { recursive: true, force: true });
  }
});

test('Kubernetes explicit Bearer token is independent of NAS workload OIDC', async () => {
  const infra = createInfrastructure({ k8sApiUrl: 'https://kube.test', k8sServiceToken: 'kube-only', workloadTokenFile: '/nonexistent-token' } as AliyunWorkspaceConfig,
    async (_url, options) => {
      assert.equal((options!.headers as Record<string, string>).Authorization, 'Bearer kube-only');
      return new Response('{}', { status: 201 });
    });
  await infra.ensureK8sPersistentVolume('alice', 'ap.fs.nas.aliyuncs.com', 1024);
});
