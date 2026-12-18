import { createServer, type IncomingMessage } from 'node:http';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';

export type Adjustment = { tenant: string; eventId: string; sku: string; delta: number };

async function read(request: IncomingMessage): Promise<Adjustment> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    length += chunk.length;
    if (length > 4096) throw new Error('Body too large');
    chunks.push(chunk);
  }
  const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!['harbor', 'ridge'].includes(value?.tenant) ||
      typeof value.eventId !== 'string' || !/^evt-[0-9]{4}$/.test(value.eventId) ||
      typeof value.sku !== 'string' || !/^[0-9]{5}$/.test(value.sku) ||
      !Number.isSafeInteger(value.delta) || Math.abs(value.delta) > 1000 || value.delta === 0) {
    throw new Error('Invalid adjustment');
  }
  return value;
}

export async function startReceiver(path: string) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA synchronous=FULL;
    CREATE TABLE effects(
      tenant TEXT NOT NULL, event_id TEXT NOT NULL, sku TEXT NOT NULL, delta INTEGER NOT NULL,
      PRIMARY KEY(tenant,event_id)
    );
    CREATE TABLE inventory(
      tenant TEXT NOT NULL, sku TEXT NOT NULL, units INTEGER NOT NULL,
      PRIMARY KEY(tenant,sku)
    );
    CREATE TABLE deliveries(
      sequence INTEGER PRIMARY KEY, tenant TEXT NOT NULL, event_id TEXT NOT NULL,
      sku TEXT NOT NULL, delta INTEGER NOT NULL, outcome TEXT NOT NULL
    );
  `);
  const log = db.prepare('INSERT INTO deliveries(tenant,event_id,sku,delta,outcome) VALUES(?,?,?,?,?)');
  const failures: string[] = [];
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/adjustments') {
      response.writeHead(404).end();
      return;
    }
    let adjustment: Adjustment;
    try {
      adjustment = await read(request);
    } catch {
      response.writeHead(400).end();
      return;
    }
    const { tenant, eventId, sku, delta } = adjustment;
    let outcome: string;
    db.exec('BEGIN IMMEDIATE');
    try {
      const prior = db.prepare('SELECT sku,delta FROM effects WHERE tenant=? AND event_id=?').get(tenant, eventId);
      if (prior) {
        outcome = (prior.sku === sku && prior.delta === delta) ? 'duplicate' : 'conflict';
      } else if (tenant === 'ridge' && eventId === 'evt-0007') {
        outcome = 'rejected';
      } else {
        outcome = tenant === 'harbor' && eventId === 'evt-0007' ? 'committed_response_lost' : 'applied';
        db.prepare('INSERT INTO effects VALUES(?,?,?,?)').run(tenant, eventId, sku, delta);
        db.prepare(`
          INSERT INTO inventory VALUES(?,?,?)
          ON CONFLICT(tenant,sku) DO UPDATE SET units=units+excluded.units
        `).run(tenant, sku, delta);
      }
      log.run(tenant, eventId, sku, delta, outcome);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      failures.push(String(error));
      response.writeHead(500).end();
      return;
    }
    if (outcome === 'committed_response_lost') {
      response.destroy();
    } else {
      response.writeHead(outcome === 'rejected' ? 503 : outcome === 'conflict' ? 409 : 200).end();
    }
  });

  server.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
  } catch (error) {
    db.close();
    throw error;
  }
  const address = server.address();
  if (!address || typeof address === 'string' || address.address !== '127.0.0.1') {
    server.close();
    db.close();
    throw new Error('Receiver failed loopback binding');
  }
  return {
    origin: `http://127.0.0.1:${address.port}`,
    failures,
    close: async () => {
      try {
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      } finally {
        db.close();
      }
    },
  };
}
