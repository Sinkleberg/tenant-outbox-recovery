import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { startReceiver } from './receiver.mts';

type Reply = { status: number; body: any };
type Exit = { code: number | null; signal: NodeJS.Signals | null };
type Lease = { eventId: string; sku: string; delta: number; claims: number; token: string };

async function deadline<T>(work: Promise<T>, milliseconds: number, label: string): Promise<T> {
  const controller = new AbortController();
  try {
    return await Promise.race([
      work,
      wait(milliseconds, null, { signal: controller.signal }).then(() => {
        throw new Error(label + ' timed out');
      }),
    ]);
  } finally {
    controller.abort();
  }
}

function createApi(dotnet: string, dll: string, path: string, crash = false) {
  const child = spawn(dotnet, [dll, path, ...(crash ? ['--crash-harbor-0007'] : [])], {
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  const lines = createInterface({ input: child.stdout });
  let diagnostic = '';
  child.stderr.setEncoding('utf8').on('data', data => {
    diagnostic = (diagnostic + data).slice(-2048);
  });
  const exited = new Promise<Exit>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  const ready = deadline(Promise.race([
    new Promise<string>(resolve => {
      lines.on('line', line => {
        if (/^READY http:\/\/127\.0\.0\.1:[0-9]+$/.test(line)) resolve(line.slice(6));
      });
    }),
    exited.then(result => { throw new Error(`API stopped before readiness (${result.code}): ${diagnostic}`); }),
  ]), 8000, 'API startup');
  return {
    ready,
    exited,
    close: async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await deadline(exited, 5000, 'API teardown');
    },
  };
}

function post(origin: string, path: string, body?: unknown): Promise<Reply> {
  const url = new URL(path, origin);
  if (url.hostname !== '127.0.0.1' || url.protocol !== 'http:' || url.origin !== origin)
    throw new Error('Only the selected loopback origin is permitted');
  const data = body === undefined ? '' : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method: 'POST', agent: false, timeout: 7000,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) },
    }, res => {
      let response = '';
      res.setEncoding('utf8').on('data', chunk => {
        response += chunk;
        if (response.length > 8192) req.destroy(new Error('Response too large'));
      });
      res.once('error', reject);
      res.once('end', () => {
        try {
          resolve({ status: res.statusCode!, body: response && JSON.parse(response) });
        } catch (error) {
          reject(error);
        }
      });
    });
    req.once('timeout', () => req.destroy(new Error('Request timed out')));
    req.once('error', reject);
    req.end(data);
  });
}

function snapshot(ledger: string, receiver: string, tenant?: string) {
  const sender = new DatabaseSync(ledger, { readOnly: true });
  try {
    const sink = new DatabaseSync(receiver, { readOnly: true });
    try {
      const where = tenant ? 'WHERE tenant=?' : '';
      const args = tenant ? [tenant] : [];
      return {
        inbox: sender.prepare(`SELECT * FROM inbox ${where} ORDER BY tenant,event_id`).all(...args),
        outbox: sender.prepare(`SELECT tenant,event_id,sku,delta,state,claims,redrives
          FROM outbox ${where} ORDER BY tenant,event_id`).all(...args),
        effects: sink.prepare(`SELECT * FROM effects ${where} ORDER BY tenant,event_id`).all(...args),
        inventory: sink.prepare(`SELECT * FROM inventory ${where} ORDER BY tenant,sku`).all(...args),
        deliveries: sink.prepare(`SELECT * FROM deliveries ${where} ORDER BY sequence`).all(...args),
      };
    } finally {
      sink.close();
    }
  } finally {
    sender.close();
  }
}

async function exercise(dotnet: string, dll: string, scratch: string) {
  const directory = mkdtempSync(join(scratch, 'outbox-'));
  const ledger = join(directory, 'ledger.db');
  const receiverDb = join(directory, 'receiver.db');
  const receiver = await startReceiver(receiverDb);
  let api: ReturnType<typeof createApi> | undefined;
  const sku = '00417';
  const event = (tenant: string, id: string) => `/tenants/${tenant}/events/${id}`;
  const stock = (delta: number) => ({ sku, delta });
  try {
    api = createApi(dotnet, dll, ledger, true);
    const crashOrigin = await api.ready;
    await assert.rejects(post(crashOrigin, event('harbor', 'evt-0007'), stock(7)), { code: 'ECONNRESET' });
    const crash = await deadline(api.exited, 5000, 'Injected process exit');
    assert.equal(crash.code, 73);
    const committed = snapshot(ledger, receiverDb);
    assert.deepEqual(committed.inbox.map(row => row.receipt), ['harbor/evt-0007']);
    assert.deepEqual(committed.outbox.map(row => row.state), ['pending']);
    assert.equal(committed.effects.length, 0);
    api = createApi(dotnet, dll, ledger);
    const origin = await api.ready;

    const retry = await post(origin, event('harbor', 'evt-0007'), { delta: 7, sku });
    assert.deepEqual(retry, { status: 200, body: { receipt: 'harbor/evt-0007' } });
    const conflict = await post(origin, event('harbor', 'evt-0007'), stock(8));
    assert.equal(conflict.status, 409);
    assert.deepEqual(snapshot(ledger, receiverDb), committed);
    const malformed = await post(origin, event('harbor', 'evt-0010'), { sku: 417, delta: 6 });
    const unknown = await post(origin, event('unknown', 'evt-0007'), stock(7));
    assert.equal(malformed.status, 400);
    assert.equal(unknown.status, 404);
    assert.deepEqual(snapshot(ledger, receiverDb), committed);

    const submit = (tenant: string, id: string, delta: number) => post(origin, event(tenant, id), stock(delta));
    // Fault the second statement of acceptance with a temporary trigger in the fixture DB.
    const fault = new DatabaseSync(ledger);
    try {
      fault.exec(`
        CREATE TRIGGER fixture_abort_outbox BEFORE INSERT ON outbox
        WHEN NEW.tenant='harbor' AND NEW.event_id='evt-0099'
        BEGIN SELECT RAISE(ABORT, 'fixture outbox write rejected'); END;
      `);
      const writeFailure = await submit('harbor', 'evt-0099', 5);
      assert.equal(writeFailure.status, 500);
      assert.deepEqual(snapshot(ledger, receiverDb), committed);
    } finally {
      fault.exec('DROP TRIGGER IF EXISTS fixture_abort_outbox');
      fault.close();
    }
    const otherTenant = await submit('ridge', 'evt-0007', 11);
    assert.deepEqual(otherTenant, { status: 201, body: { receipt: 'ridge/evt-0007' } });
    assert.equal((await submit('ridge', 'evt-0009', 4)).status, 201);
    const concurrentAccept = await Promise.all([
      submit('harbor', 'evt-0008', -2), submit('harbor', 'evt-0008', -2),
    ]);
    const acceptStatuses = concurrentAccept.map(result => result.status).sort();
    assert.deepEqual(acceptStatuses, [200, 201]);
    assert.ok(concurrentAccept.every(result => result.body.receipt === 'harbor/evt-0008'));

    const outbox = (tenant: string, action: string, body?: unknown) =>
      post(origin, `/tenants/${tenant}/outbox/${action}`, body);
    const claim = async (tenant: string, id: string): Promise<Lease> => {
      const reply = await outbox(tenant, 'claim');
      assert.equal(reply.status, 200);
      assert.equal(reply.body.eventId, id);
      return reply.body;
    };
    const settle = (tenant: string, lease: Lease, state: string) =>
      outbox(tenant, lease.eventId + '/settle', { state, token: lease.token });
    const deliver = (tenant: string, lease: Lease) =>
      post(receiver.origin, '/adjustments', { tenant, eventId: lease.eventId, sku: lease.sku, delta: lease.delta });

    // Expire an abandoned lease without sending anything downstream.
    const abandoned = await claim('harbor', 'evt-0007');
    assert.equal(abandoned.claims, 1);
    await wait(2140);
    const recovered = await claim('harbor', 'evt-0007');
    assert.equal(recovered.claims, 2);
    const stale = await settle('harbor', abandoned, 'sent');
    assert.equal(stale.status, 409);
    const crossTenant = await settle('ridge', recovered, 'sent');
    assert.equal(crossTenant.status, 409);
    await assert.rejects(deliver('harbor', recovered), { code: 'ECONNRESET' });
    assert.equal(snapshot(ledger, receiverDb).effects.length, 1);
    assert.equal((await settle('harbor', recovered, 'blocked')).status, 200);
    const harborSecond = await claim('harbor', 'evt-0008');
    assert.equal((await deliver('harbor', harborSecond)).status, 200);
    assert.equal((await settle('harbor', harborSecond, 'sent')).status, 200);

    const ridgeRejected = await claim('ridge', 'evt-0007');
    const rejected = await deliver('ridge', ridgeRejected);
    assert.equal(rejected.status, 503);
    assert.equal((await settle('ridge', ridgeRejected, 'blocked')).status, 200);
    const ridgeSecond = await claim('ridge', 'evt-0009');
    assert.equal((await deliver('ridge', ridgeSecond)).status, 200);
    assert.equal((await settle('ridge', ridgeSecond, 'sent')).status, 200);

    const beforeRedrive = snapshot(ledger, receiverDb);
    const ridgeBefore = snapshot(ledger, receiverDb, 'ridge');
    const queued = await outbox('harbor', 'redrive');
    assert.deepEqual(queued, { status: 200, body: { queued: 1 } });
    const repeatedQueue = await outbox('harbor', 'redrive');
    assert.deepEqual(repeatedQueue, { status: 200, body: { queued: 0 } });
    const competing = await Promise.all([outbox('harbor', 'claim'), outbox('harbor', 'claim')]);
    const claimStatuses = competing.map(result => result.status).sort();
    assert.deepEqual(claimStatuses, [200, 204]);
    const retryLease = competing.find(result => result.status === 200)!.body as Lease;
    assert.equal(retryLease.eventId, 'evt-0007');
    assert.equal((await deliver('harbor', retryLease)).status, 200);
    assert.equal((await settle('harbor', retryLease, 'sent')).status, 200);

    const ridgeAfter = snapshot(ledger, receiverDb, 'ridge');
    assert.deepEqual(ridgeAfter, ridgeBefore);
    const final = snapshot(ledger, receiverDb);
    assert.deepEqual(final.effects, beforeRedrive.effects);
    assert.deepEqual(final.inventory, beforeRedrive.inventory);
    assert.deepEqual(receiver.failures, []);
    return { directory, evidence: {
      fixture: 'tenant-outbox-recovery-v1',
      controls: {
        ingressResponse: 'ECONNRESET', ingressExitCode: crash.code, pendingAfterCrash: committed.outbox.length,
        retryStatus: retry.status, conflictStatus: conflict.status, noRewriteOnRetryOrConflict: true,
        invalidSkuStatus: malformed.status, unknownTenantStatus: unknown.status, atomicWriteFailureStatus: 500,
        duplicateSubmitStatuses: acceptStatuses, expiredLeaseSettleStatus: stale.status,
        crossTenantSettleStatus: crossTenant.status, sinkResponse: 'ECONNRESET', ridgeRejectStatus: rejected.status,
        queued: queued.body.queued, repeatedRedriveQueued: repeatedQueue.body.queued,
        simultaneousClaimStatuses: claimStatuses,
      },
      checkpoint: {
        afterCrash: committed,
        beforeRedrive,
        otherTenantBefore: ridgeBefore,
        otherTenantAfter: ridgeAfter,
      },
      final,
    }};
  } finally {
    try {
      await api?.close();
    } finally {
      await receiver.close();
    }
  }
}

const [dotnet, dll, scratch, output] = process.argv.slice(2);
if (process.argv.length !== 6 || !dotnet || !dll || !scratch || !output) {
  throw new Error('Usage: node exercise.mts <dotnet executable> <built DLL> <existing scratch directory> <evidence output>');
}
const { directory, evidence } = await exercise(dotnet, dll, scratch);
writeFileSync(output, JSON.stringify(evidence, null, 2) + '\n');
console.log(JSON.stringify({ directory, exit: evidence.controls.ingressExitCode,
  deliveries: evidence.final.deliveries.length, effects: evidence.final.effects.length }));
