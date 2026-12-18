using System.Security.Cryptography;
using System.Text;

sealed class Ledger(string path)
{
    internal void Initialize()
    {
        using var db = new Sqlite(path);
        db.Exec("""
            CREATE TABLE IF NOT EXISTS inbox(
                tenant TEXT NOT NULL,
                event_id TEXT NOT NULL,
                fingerprint TEXT NOT NULL,
                receipt TEXT NOT NULL,
                PRIMARY KEY(tenant,event_id)
            );
            CREATE TABLE IF NOT EXISTS outbox(
                tenant TEXT NOT NULL,
                event_id TEXT NOT NULL,
                sku TEXT NOT NULL,
                delta INTEGER NOT NULL,
                state TEXT NOT NULL CHECK(state IN ('pending','leased','blocked','sent')),
                claims INTEGER NOT NULL DEFAULT 0,
                redrives INTEGER NOT NULL DEFAULT 0,
                lease TEXT,
                expires_ms INTEGER,
                PRIMARY KEY(tenant,event_id),
                FOREIGN KEY(tenant,event_id) REFERENCES inbox(tenant,event_id),
                CHECK((state='leased' AND lease IS NOT NULL AND expires_ms IS NOT NULL) OR
                      (state<>'leased' AND lease IS NULL AND expires_ms IS NULL))
            );
            """);
    }

    internal (int Status, string Receipt) Accept(string tenant, string id, string sku, int delta)
    {
        // Both allowed fields have an unambiguous newline-delimited representation.
        var fingerprint = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(
            FormattableString.Invariant($"{sku}\n{delta}"))));
        using var db = new Sqlite(path);
        return db.Write(() =>
        {
            var prior = db.Query("SELECT fingerprint,receipt FROM inbox WHERE tenant=? AND event_id=?", tenant, id)
                .SingleOrDefault();
            if (prior is not null)
                return ((string)prior[0]! == fingerprint ? 200 : 409, (string)prior[1]!);

            var receipt = $"{tenant}/{id}";
            db.Query("INSERT INTO inbox VALUES(?,?,?,?)", tenant, id, fingerprint, receipt);
            db.Query("""
                INSERT INTO outbox(tenant,event_id,sku,delta,state) VALUES(?,?,?,?,'pending')
                """, tenant, id, sku, delta);
            return (201, receipt);
        });
    }

    internal Lease? Claim(string tenant)
    {
        using var db = new Sqlite(path);
        return db.Write(() =>
        {
            var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            var row = db.Query("""
                SELECT event_id,sku,delta,claims FROM outbox
                WHERE tenant=? AND (state='pending' OR (state='leased' AND expires_ms<=?))
                ORDER BY event_id LIMIT 1
                """, tenant, now).SingleOrDefault();
            if (row is null)
                return null;

            var token = Guid.NewGuid().ToString("N");
            var eventId = (string)row[0]!;
            db.Query("""
                UPDATE outbox SET state='leased',claims=claims+1,lease=?,expires_ms=?
                WHERE tenant=? AND event_id=?
                """, token, now + 2000, tenant, eventId);
            return new Lease(eventId, (string)row[1]!, (long)row[2]!, (long)row[3]! + 1, token);
        });
    }

    internal bool Settle(string tenant, string id, string token, string state)
    {
        using var db = new Sqlite(path);
        return db.Write(() =>
        {
            var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            db.Query("""
                UPDATE outbox SET state=?,lease=NULL,expires_ms=NULL
                WHERE tenant=? AND event_id=? AND state='leased' AND lease=? AND expires_ms>?
                """, state, tenant, id, token, now);
            return (long)db.Query("SELECT changes()").Single()[0]! == 1;
        });
    }

    internal long Redrive(string tenant)
    {
        using var db = new Sqlite(path);
        return db.Write(() =>
        {
            db.Query("""
                UPDATE outbox SET state='pending',redrives=redrives+1
                WHERE tenant=? AND state='blocked'
                """, tenant);
            return (long)db.Query("SELECT changes()").Single()[0]!;
        });
    }
}

sealed record Lease(string EventId, string Sku, long Delta, long Claims, string Token);
