"""Offline end-to-end checks for matched handoffs and independent grading."""

import json
from pathlib import Path
import tempfile
import unittest

from handoff import FIXTURE, SCENARIOS, integrate, producer
from review import inspect


class HandoffTests(unittest.TestCase):
    def test_freeze_validated_producer_and_grade_fresh_integrators(self):
        def first(work, prompt, logs):
            self.assertIn("Revision 1", prompt)
            (work / "packing.py").write_text(
                'def capture(rows):\n'
                '    totals = {}\n'
                '    for row in rows:\n'
                '        sku = row["sku"]\n'
                '        totals[sku] = totals.get(sku, 0) + row["units"]\n'
                '    return list(totals.items())\n', encoding="utf-8",
            )
            return 0, 0

        def integrator(work, prompt, logs):
            self.assertEqual((work / "packing.py").read_bytes(), files["packing.py"].encode("utf-8"))
            self.assertEqual((work / "dashboard.py").read_bytes(), files["dashboard.py"].encode("utf-8"))
            self.assertEqual(json.loads((work / "producer.json").read_text())["revision"], 1)
            self.assertEqual(json.loads((work / "contract.json").read_text())["revision"], 2)
            self.assertFalse(any(work.glob("case-*")))
            tool = (work / "contract_review.py").exists()
            self.assertEqual("Use the read-only reviewer once" in prompt, tool)
            event = {"type": "tool_execution_end", "toolName": "bash", "result": {
                "fixed_mismatches": [], "open_differences": [], "verification": "not assessed",
            }} if tool else {"type": "agent_end"}
            (logs / "solver.jsonl").write_text(json.dumps(event), encoding="utf-8")
            (work / "packing.py").write_text(
                'def capture(rows):\n'
                '    return [(r["sku"], r["units"], r["status"]) for r in rows]\n', encoding="utf-8",
            )
            (work / "dashboard.py").write_text(
                'def summarize(batch):\n'
                '    result = {"ready": {}, "held": {}}\n'
                '    for sku, units, status in batch:\n'
                '        if status in result:\n'
                '            bucket = result[status]\n'
                '            bucket[sku] = bucket.get(sku, 0) + units\n'
                '    return result\n', encoding="utf-8",
            )
            return 0, 0

        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            prior, files = producer(first, root / "producer")
            self.assertTrue(prior["cases"]["producer_contract"]["pass"])
            self.assertIsNotNone(files)
            manual = integrate(integrator, files, "manual", root / "manual")
            tool = integrate(integrator, files, "tool", root / "tool")
            self.assertTrue(manual["correct"])
            self.assertTrue(tool["correct"])
            self.assertEqual(manual["cases"].keys(), FIXTURE["cases"].keys())
            self.assertEqual(manual["starter_sha256"], tool["starter_sha256"])
            self.assertFalse(manual["review_observed"])
            self.assertTrue(tool["review_observed"])

    def test_unqualified_producer_is_not_frozen(self):
        with tempfile.TemporaryDirectory() as temp:
            prior, files = producer(lambda *args: (0, 0), Path(temp) / "producer")
            self.assertFalse(prior["cases"]["producer_contract"]["pass"])
            self.assertIsNone(files)

    def test_same_revision_flags_semantics_not_private_layout(self):
        scenario = SCENARIOS["same-revision"]
        result = inspect(scenario.contract, list(scenario.handoffs.items()))
        self.assertEqual(result["stale"], [])
        self.assertEqual([(row["key"], row["handoff"]) for row in result["fixed_mismatches"]],
                         [("repeat_id", "producer.json")])
        self.assertEqual([row["key"] for row in result["open_differences"]], ["receipt_store"])
        self.assertIn("producer_counter_survives", scenario.fixture["cases"])


if __name__ == "__main__":
    unittest.main()
