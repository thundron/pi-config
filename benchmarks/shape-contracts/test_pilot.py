"""Offline checks; no Pi process, model credentials, or network needed."""

import json
from pathlib import Path
import sys
import tempfile
import unittest

from fixtures import FIXTURES
from review import inspect, load
from run import acceptance, fingerprint, prompt_for, trial


class ReviewTests(unittest.TestCase):
    def test_categories_do_not_imply_verification(self):
        brief = {"revision": 3, "fixed": {"retry": "at-most-once"}, "provisional": {"field": "open"}}
        result = inspect(brief, [
            ("old", {"revision": 2, "assumptions": {"retry": "incorrect"}}),
            ("a", {"revision": 3, "assumptions": {"retry": "repeat", "field": "zip", "extra": "yes"}}),
            ("b", {"revision": 3, "assumptions": {"retry": "at-most-once", "field": "postalCode"}}),
        ])
        self.assertEqual(result["stale"], ["old"])
        self.assertEqual([(row["key"], row["handoff"]) for row in result["fixed_mismatches"]], [("retry", "a")])
        self.assertEqual([row["key"] for row in result["open_differences"]], ["field"])
        self.assertEqual(result["undeclared"], [{"key": "extra", "handoff": "a"}])
        self.assertIn("not assessed", result["verification"])

    def test_rejects_bad_declarations(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "brief.json"
            for raw in ('{"revision": true}', '[]', '{'):
                path.write_text(raw, encoding="utf-8")
                with self.assertRaises(ValueError):
                    load(path)
            with self.assertRaises(ValueError):
                inspect({"revision": 1, "fixed": {"a": "x"}, "provisional": {"a": "y"}}, [])


class PilotTests(unittest.TestCase):
    def test_real_cases_reject_each_unmodified_starter(self):
        for name, fixture in FIXTURES.items():
            with self.subTest(fixture=name), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                workspace = root / "work"
                logs = root / "logs"
                workspace.mkdir()
                logs.mkdir()
                for filename, content in fixture["files"].items():
                    dest = workspace / filename
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    dest.write_text(content, encoding="utf-8")
                results = acceptance(fixture, workspace, logs)
                self.assertTrue(results)
                self.assertTrue(any(not row["pass"] for row in results.values()))
                self.assertTrue(all(isinstance(row["status"], int) for row in results.values()))

    def test_stub_solver_scores_output_and_starts_fresh(self):
        fixture = {
            "brief": "Make the widgets agree.", "files": {"app.py": "value = 1\n"},
            "cases": {"real output": "from app import value; assert value == 2"},
        }
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            solver = root / "solver.py"
            solver.write_text(
                "from pathlib import Path\nfrom sys import argv\n"
                "assert 'Make the widgets agree.' in argv[-1]\n"
                "assert not list(Path('.').glob('case-*'))\n"
                "assert Path('app.py').read_text() == 'value = 1\\n'\n"
                "assert Path('contract_review.py').exists() == ('optional read-only tool' in argv[-1])\n"
                "Path('app.py').write_text('value = 2\\n')\n", encoding="utf-8",
            )
            for variant in ("ordinary", "shape", "review", "template"):
                with self.subTest(variant=variant):
                    logs = root / variant
                    result = trial(fixture, variant, "blind", logs, [sys.executable, str(solver)], "fake/model", "medium", 5)
                    self.assertTrue(result["correct"])
                    self.assertEqual(result["starter_sha256"], fingerprint(fixture["files"]))
                    self.assertEqual(result["changed_starter_files"], ["app.py"])
                    self.assertIn("+value = 2", (logs / "implementation.diff").read_text())
        self.assertTrue(prompt_for(fixture["brief"], "review").startswith(prompt_for(fixture["brief"], "shape")))


if __name__ == "__main__":
    unittest.main()
