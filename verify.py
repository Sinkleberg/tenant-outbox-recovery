"""Independent literal oracle for the fictional exercise and its two SQLite databases."""
import argparse
import hashlib
import json
from contextlib import closing
from pathlib import Path
import sqlite3


SKU = "00417"
HARBOR_7 = ("harbor", "evt-0007", 7)
HARBOR_8 = ("harbor", "evt-0008", -2)
RIDGE_7 = ("ridge", "evt-0007", 11)
RIDGE_9 = ("ridge", "evt-0009", 4)
ALL_EVENTS = (HARBOR_7, HARBOR_8, RIDGE_7, RIDGE_9)
DELIVERY_ORDER = (
    (HARBOR_7, "committed_response_lost"),
    (HARBOR_8, "applied"),
    (RIDGE_7, "rejected"),
    (RIDGE_9, "applied"),
    (HARBOR_7, "duplicate"),
)
EXPECTED_CONTROLS = {
    "ingressResponse": "ECONNRESET",
    "ingressExitCode": 73,
    "pendingAfterCrash": 1,
    "retryStatus": 200,
    "conflictStatus": 409,
    "noRewriteOnRetryOrConflict": True,
    "invalidSkuStatus": 400,
    "unknownTenantStatus": 404,
    "atomicWriteFailureStatus": 500,
    "duplicateSubmitStatuses": [200, 201],
    "expiredLeaseSettleStatus": 409,
    "crossTenantSettleStatus": 409,
    "sinkResponse": "ECONNRESET",
    "ridgeRejectStatus": 503,
    "queued": 1,
    "repeatedRedriveQueued": 0,
    "simultaneousClaimStatuses": [200, 204],
}


def inbox(event):
    tenant, event_id, delta = event
    fingerprint = hashlib.sha256(f"{SKU}\n{delta}".encode("ascii")).hexdigest().upper()
    return {"tenant": tenant, "event_id": event_id, "fingerprint": fingerprint,
            "receipt": f"{tenant}/{event_id}"}


def effect(event):
    tenant, event_id, delta = event
    return {"tenant": tenant, "event_id": event_id, "sku": SKU, "delta": delta}


def outgoing(event, state, claims, redrives=0):
    return {**effect(event), "state": state, "claims": claims, "redrives": redrives}


def deliveries():
    return [{**effect(event), "sequence": sequence, "outcome": outcome}
            for sequence, (event, outcome) in enumerate(DELIVERY_ORDER, 1)]


def expected():
    final = {
        "inbox": [inbox(event) for event in ALL_EVENTS],
        "outbox": [
            outgoing(HARBOR_7, "sent", 3, 1),
            outgoing(HARBOR_8, "sent", 1),
            outgoing(RIDGE_7, "blocked", 1),
            outgoing(RIDGE_9, "sent", 1),
        ],
        "effects": [effect(event) for event in (HARBOR_7, HARBOR_8, RIDGE_9)],
        "inventory": [{"tenant": "harbor", "sku": SKU, "units": 5},
                      {"tenant": "ridge", "sku": SKU, "units": 4}],
        "deliveries": deliveries(),
    }
    before_redrive = {
        **final,
        "outbox": [outgoing(HARBOR_7, "blocked", 2), *final["outbox"][1:]],
        "deliveries": final["deliveries"][:-1],
    }
    ridge = {table: [row for row in rows if row["tenant"] == "ridge"]
             for table, rows in before_redrive.items()}
    after_crash = {
        "inbox": [inbox(HARBOR_7)],
        "outbox": [outgoing(HARBOR_7, "pending", 0)],
        "effects": [],
        "inventory": [],
        "deliveries": [],
    }
    return {
        "fixture": "tenant-outbox-recovery-v1",
        "controls": EXPECTED_CONTROLS,
        "checkpoint": {
            "afterCrash": after_crash,
            "beforeRedrive": before_redrive,
            "otherTenantBefore": ridge,
            "otherTenantAfter": ridge,
        },
        "final": final,
    }


def equal(label, actual, wanted):
    # Stable JSON serialization also distinguishes a boolean from integer 0 or 1.
    if json.dumps(actual, sort_keys=True) != json.dumps(wanted, sort_keys=True):
        raise AssertionError(f"{label}: expected {wanted!r}, observed {actual!r}")


def verify_evidence(evidence):
    oracle = expected()
    equal("top-level keys", sorted(evidence), sorted(oracle))
    equal("fixture", evidence["fixture"], oracle["fixture"])
    equal("controls", evidence["controls"], oracle["controls"])
    equal("checkpoint names", sorted(evidence["checkpoint"]), sorted(oracle["checkpoint"]))
    for point, wanted in oracle["checkpoint"].items():
        equal(point, evidence["checkpoint"][point], wanted)
    equal("final table names", sorted(evidence["final"]), sorted(oracle["final"]))
    for table, wanted in oracle["final"].items():
        equal(f"final.{table}", evidence["final"][table], wanted)


def verify_databases(ledger_file, receiver_file, evidence):
    def open_readonly(path):
        connection = sqlite3.connect(path.resolve(strict=True).as_uri() + "?mode=ro", uri=True)
        connection.row_factory = sqlite3.Row
        return connection

    with closing(open_readonly(ledger_file)) as ledger, closing(open_readonly(receiver_file)) as receiver:
        for source in (ledger, receiver):
            equal("SQLite integrity", [row[0] for row in source.execute("PRAGMA integrity_check")], ["ok"])
            equal("foreign key integrity", list(source.execute("PRAGMA foreign_key_check")), [])
        queries = {
            "inbox": (ledger, "SELECT * FROM inbox ORDER BY tenant,event_id"),
            "outbox": (ledger, """
                SELECT tenant,event_id,sku,delta,state,claims,redrives
                FROM outbox ORDER BY tenant,event_id"""),
            "effects": (receiver, "SELECT * FROM effects ORDER BY tenant,event_id"),
            "inventory": (receiver, "SELECT * FROM inventory ORDER BY tenant,sku"),
            "deliveries": (receiver, "SELECT * FROM deliveries ORDER BY sequence"),
        }
        for table, (db, statement) in queries.items():
            rows = [dict(row) for row in db.execute(statement)]
            equal(f"actual database {table}", rows, expected()["final"][table])
            equal(f"exported {table}", rows, evidence["final"][table])
        equal("unsettled lease tokens", ledger.execute(
            "SELECT count(*) FROM outbox WHERE lease IS NOT NULL OR expires_ms IS NOT NULL"
        ).fetchone()[0], 0)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("evidence", type=Path)
    parser.add_argument("--db-dir", type=Path, help="read the two actual databases as well")
    parser.add_argument("--browser-data", type=Path, help="write data for the offline file:// report")
    args = parser.parse_args()
    evidence = json.loads(args.evidence.read_text(encoding="utf-8"))
    verify_evidence(evidence)
    if args.db_dir:
        verify_databases(args.db_dir / "ledger.db", args.db_dir / "receiver.db", evidence)
    if args.browser_data:
        args.browser_data.write_text("window.outboxEvidence = " + json.dumps(evidence, ensure_ascii=True)
                                     + ";\n", encoding="utf-8", newline="\n")
    print("PASS: exact keyed fixture controls" + (" and both SQLite databases" if args.db_dir else ""))


if __name__ == "__main__":
    main()
