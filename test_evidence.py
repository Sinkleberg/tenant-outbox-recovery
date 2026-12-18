"""Deterministic tests of the captured result and deliberately damaged variants."""
import copy
import json
from pathlib import Path
import unittest

from verify import verify_evidence


class OracleTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        path = Path(__file__).with_name("evidence") / "result.json"
        cls.verified = json.loads(path.read_text(encoding="utf-8"))

    def setUp(self):
        self.result = copy.deepcopy(self.verified)

    def test_exact_result(self):
        verify_evidence(self.result)

    def test_report_data_matches_capture(self):
        browser = Path(__file__).with_name("evidence") / "report-data.js"
        contents = browser.read_text(encoding="utf-8")
        prefix = "window.outboxEvidence = "
        self.assertTrue(contents.startswith(prefix) and contents.endswith(";\n"))
        self.assertEqual(json.loads(contents[len(prefix):-2]), self.result)

    def test_same_total_wrong_tenant_rejected(self):
        rows = self.result["final"]["inventory"]
        rows[0]["units"], rows[1]["units"] = rows[1]["units"], rows[0]["units"]
        self.assertEqual(sum(row["units"] for row in rows), 9)
        with self.assertRaisesRegex(AssertionError, "final.inventory"):
            verify_evidence(self.result)

    def test_wrong_event_effect_with_matching_inventory_rejected(self):
        self.result["final"]["effects"][0]["event_id"] = "evt-0010"
        with self.assertRaisesRegex(AssertionError, "final.effects"):
            verify_evidence(self.result)

    def test_duplicate_effect_rejected(self):
        effects = self.result["final"]["effects"]
        effects.append(copy.deepcopy(effects[0]))
        with self.assertRaisesRegex(AssertionError, "final.effects"):
            verify_evidence(self.result)

    def test_suppressed_duplicate_delivery_rejected(self):
        self.result["final"]["deliveries"].pop()
        with self.assertRaisesRegex(AssertionError, "final.deliveries"):
            verify_evidence(self.result)

    def test_neighbor_stray_redrive_rejected(self):
        self.result["checkpoint"]["otherTenantAfter"]["outbox"][0]["redrives"] = 1
        with self.assertRaisesRegex(AssertionError, "otherTenantAfter"):
            verify_evidence(self.result)

    def test_state_did_not_recover_rejected(self):
        self.result["final"]["outbox"][0]["state"] = "blocked"
        with self.assertRaisesRegex(AssertionError, "final.outbox"):
            verify_evidence(self.result)

    def test_acknowledging_stale_lease_rejected(self):
        self.result["controls"]["expiredLeaseSettleStatus"] = 200
        with self.assertRaisesRegex(AssertionError, "controls"):
            verify_evidence(self.result)

    def test_damaged_ingress_checkpoint_rejected(self):
        self.result["checkpoint"]["afterCrash"]["outbox"].clear()
        with self.assertRaisesRegex(AssertionError, "afterCrash"):
            verify_evidence(self.result)


if __name__ == "__main__":
    unittest.main()
