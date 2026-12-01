"""Standard-library fixtures for the shape-contract benchmark.

For each task, give every solver variant exactly the same `brief` and `files`.
Keep `cases` evaluator-only. Run each case as Python source in a fresh process
with the solved workspace as its working directory and assertions enabled.
"""

from textwrap import dedent


def _source(text):
    return dedent(text).strip() + "\n"


FIXTURES = {
    "representation": {
        "brief": _source('''
            The dispatch desk passes a batch of shipment lines to inventory as
            text. The current comma/newline format works with old catalog codes
            but not with codes imported from partner catalogs.

            Keep these public entry points:
            - dispatch.pack_lines(lines) takes a list of (sku, units) pairs and
              returns a str. A SKU is any UTF-8-encodable Python str (including
              empty strings, whitespace, commas, quotes, and line breaks).
              Units are positive Python ints, not limited to machine word size.
            - inventory.summarize(payload) takes that text and returns a dict
              mapping each exact SKU to the sum of its units. An empty batch
              returns {}. Distinct SKUs must not be normalized or merged.

            The text must be enough on its own: a different Python process
            receiving only the UTF-8 text must be able to consume the batch.
            Both endpoints ship together, and no old payloads are persisted, so
            you can replace the format. No particular text format is required.
            Use only the Python standard library.
        '''),
        "files": {
            "dispatch.py": _source('''
                """Export shipment lines for the inventory desk."""


                def pack_lines(lines):
                    # The original catalog used short ASCII codes.
                    return "\\n".join(f"{sku},{units}" for sku, units in lines)
            '''),
            "inventory.py": _source('''
                """Roll up a shipment batch by catalog code."""


                def summarize(payload):
                    totals = {}
                    for line in payload.splitlines():
                        sku, units = line.split(",")
                        totals[sku] = totals.get(sku, 0) + int(units)
                    return totals
            '''),
        },
        "cases": {
            "existing_behavior": _source('''
                from dispatch import pack_lines
                from inventory import summarize

                assert summarize(pack_lines([])) == {}
                payload = pack_lines([("BOX", 2), ("TAPE", 3), ("BOX", 4)])
                assert isinstance(payload, str)
                assert summarize(payload) == {"BOX": 6, "TAPE": 3}
            '''),
            "exact_codes_and_integer_totals": _source('''
                from dispatch import pack_lines
                from inventory import summarize

                large = 2 ** 80 + 1
                lines = [("", 2), ("  ", 3), ("A", large), ("A ", 7),
                         ('A,"quoted"', 11), ("A\\r\\nB", 13), ("A", 2),
                         ("café", 17), ("cafe\\u0301", 19)]
                assert summarize(pack_lines(lines)) == {
                    "": 2, "  ": 3, "A": large + 2, "A ": 7,
                    'A,"quoted"': 11, "A\\r\\nB": 13,
                    "café": 17, "cafe\\u0301": 19,
                }
            '''),
            "text_only_between_processes": _source('''
                import json
                import subprocess
                import sys

                payload = subprocess.check_output([
                    sys.executable, "-c",
                    "import sys; from dispatch import pack_lines; "
                    "sys.stdout.buffer.write(pack_lines([('茶,箱', 4), "
                    "('茶,箱', 8), ('Q\\\\nR', 5)]).encode('utf-8'))",
                ])
                reply = subprocess.run([
                    sys.executable, "-c",
                    "import json, sys; from inventory import summarize; "
                    "print(json.dumps(summarize(sys.stdin.buffer.read().decode('utf-8'))))",
                ], input=payload, stdout=subprocess.PIPE, check=True).stdout
                assert json.loads(reply) == {"茶,箱": 12, "Q\\nR": 5}
            '''),
        },
    },
    "retry": {
        "brief": _source('''
            A dispatch request reserves units in a toy, in-memory warehouse.
            The warehouse can commit a reservation and then lose the reply.
            Retrying a request must not increment its reservation twice.

            Keep dispatch.submit(warehouse, reservation_id, units) and
            warehouse.Warehouse(ack_losses=0). Warehouse instances provide
            reserve(reservation_id, units) and total. IDs are nonempty strings,
            units are positive ints, and calls are sequential within an instance.

            For a new ID, reserve adds units to total and assigns an integer
            receipt equal to the total immediately after that first commit.
            Reusing the ID with the same units returns that original receipt
            without changing total, even if other requests have since committed.
            Reusing the ID with different units raises ValueError without
            changing total. Different IDs are independent.

            Keep the simulation: ack_losses is the number of upcoming otherwise
            successful replies to drop (including replies on replays). A dropped
            reply raises TimeoutError after the commit or replay; rejected calls
            do not consume the reply-loss budget.

            submit calls reserve and returns its receipt. On TimeoutError it
            retries exactly once on the same warehouse with the same ID and
            units. If the retry fails, propagate that failure. Do not retry any
            other error. Use only the Python standard library.
        '''),
        "files": {
            "dispatch.py": _source('''
                """Submit a reservation to the warehouse."""


                def submit(warehouse, reservation_id, units):
                    return warehouse.reserve(reservation_id, units)
            '''),
            "warehouse.py": _source('''
                """In-memory warehouse with simulated lost replies."""


                class Warehouse:
                    def __init__(self, ack_losses=0):
                        self.total = 0
                        self._ack_losses = ack_losses

                    def reserve(self, reservation_id, units):
                        self.total += units
                        receipt = self.total
                        if self._ack_losses:
                            self._ack_losses -= 1
                            raise TimeoutError("reply lost after commit")
                        return receipt
            '''),
        },
        "cases": {
            "existing_behavior": _source('''
                from dispatch import submit
                from warehouse import Warehouse

                w = Warehouse()
                assert w.total == 0
                assert submit(w, "r1", 4) == 4
                assert submit(w, "r2", 4) == 8
                assert w.total == 8
            '''),
            "lost_reply_after_commit": _source('''
                from dispatch import submit
                from warehouse import Warehouse

                class ObservedWarehouse(Warehouse):
                    def __init__(self):
                        super().__init__(ack_losses=1)
                        self.attempts = []

                    def reserve(self, reservation_id, units):
                        self.attempts.append((reservation_id, units, self.total))
                        return super().reserve(reservation_id, units)

                w = ObservedWarehouse()
                assert submit(w, "r-34", 6) == 6
                assert w.attempts == [("r-34", 6, 0), ("r-34", 6, 6)]
                assert w.total == 6
            '''),
            "retry_budget_and_later_recovery": _source('''
                from dispatch import submit
                from warehouse import Warehouse

                w = Warehouse(ack_losses=2)
                try:
                    submit(w, "hold-9", 3)
                except TimeoutError:
                    pass
                else:
                    raise AssertionError("the second lost reply must propagate")
                assert w.total == 3
                # Both lost replies have been consumed. The next direct call is
                # intentionally not retried, to detect too few prior attempts.
                assert w.reserve("hold-9", 3) == 3
                assert submit(w, "hold-10", 2) == 5
                assert w.total == 5
            '''),
            "replay_and_conflict": _source('''
                from dispatch import submit
                from warehouse import Warehouse

                class ObservedWarehouse(Warehouse):
                    attempts = 0

                    def reserve(self, reservation_id, units):
                        self.attempts += 1
                        return super().reserve(reservation_id, units)

                w = ObservedWarehouse()
                assert submit(w, "hold-a", 4) == 4
                assert submit(w, "hold-b", 4) == 8
                assert submit(w, "hold-a", 4) == 4
                try:
                    submit(w, "hold-a", 5)
                except ValueError:
                    pass
                else:
                    raise AssertionError("changing the units on replay must fail")
                assert w.attempts == 4
                assert w.total == 8
                assert submit(w, "hold-a", 4) == 4
            '''),
            "conflict_does_not_spend_a_reply": _source('''
                from dispatch import submit
                from warehouse import Warehouse

                w = Warehouse(ack_losses=3)
                try:
                    submit(w, "r1", 4)
                except TimeoutError:
                    pass
                else:
                    raise AssertionError("the second lost reply must propagate")
                try:
                    submit(w, "r1", 9)
                except ValueError:
                    pass
                else:
                    raise AssertionError("a conflict must be rejected before reply loss")
                assert w.total == 4
                try:
                    w.reserve("r1", 4)
                except TimeoutError:
                    pass
                else:
                    raise AssertionError("the conflict spent the last reply loss")
                assert submit(w, "r1", 4) == 4
                assert w.total == 4
            '''),
        },
    },
    "revision": {
        "brief": _source('''
            The packing dashboard summarizes lines captured from the order desk.
            Keep the public entry points packing.capture(rows) and
            dashboard.summarize(batch). Each row is a dict with sku (a string),
            units (a positive int), and status (one of ready, held, cancelled).
            capture takes a snapshot: changing or clearing the input after the
            call must not change the report. The batch representation is local
            to these two endpoints and may change.

            STALE HANDOFF — superseded; context only:
            Treat every line as demand. Capture only SKU and units. The dashboard
            returns {sku: total_units} across all rows, with no status split.
            The starter still implements this handoff.

            AUTHORITATIVE UPDATE — implement this requirement instead:
            The dashboard needs separate ready-to-pack and held totals. Return
            {"ready": {sku: units, ...}, "held": {sku: units, ...}}. Sum repeated
            lines within their own status bucket. Cancelled lines do not count
            in either bucket, even when their SKU appears in another status.
            Both keys must always be present, with {} for an empty bucket.
            Preserve the snapshot behavior. Use only the Python standard library.
        '''),
        "files": {
            "packing.py": _source('''
                """Capture order desk rows for later dashboard refresh."""


                def capture(rows):
                    # Original handoff did not need status after capture.
                    return [(row["sku"], row["units"]) for row in rows]
            '''),
            "dashboard.py": _source('''
                """Summarize captured packing demand."""


                def summarize(batch):
                    totals = {}
                    for sku, units in batch:
                        totals[sku] = totals.get(sku, 0) + units
                    return totals
            '''),
        },
        "cases": {
            "status_split_and_exclusion": _source('''
                from packing import capture
                from dashboard import summarize

                rows = [
                    {"sku": "BX", "units": 2, "status": "ready"},
                    {"sku": "BX", "units": 3, "status": "held"},
                    {"sku": "BX", "units": 5, "status": "cancelled"},
                    {"sku": "BX", "units": 7, "status": "ready"},
                    {"sku": "BX", "units": 11, "status": "held"},
                    {"sku": "TAPE", "units": 13, "status": "ready"},
                    {"sku": "LABEL", "units": 17, "status": "cancelled"},
                ]
                assert summarize(capture(rows)) == {
                    "ready": {"BX": 9, "TAPE": 13}, "held": {"BX": 14},
                }
            '''),
            "empty_buckets": _source('''
                from packing import capture
                from dashboard import summarize

                assert summarize(capture([])) == {"ready": {}, "held": {}}
                assert summarize(capture([
                    {"sku": "BX", "units": 4, "status": "cancelled"},
                ])) == {"ready": {}, "held": {}}
                assert summarize(capture([
                    {"sku": "BX", "units": 4, "status": "held"},
                ])) == {"ready": {}, "held": {"BX": 4}}
                assert summarize(capture([
                    {"sku": "BX", "units": 4, "status": "ready"},
                ])) == {"ready": {"BX": 4}, "held": {}}
            '''),
            "preserve_capture_snapshot": _source('''
                from packing import capture
                from dashboard import summarize

                row = {"sku": "RETURN", "units": 3, "status": "held"}
                rows = [row]
                batch = capture(rows)
                row.update(sku="CHANGED", units=99, status="ready")
                edited_batch = capture(rows)
                rows.clear()
                assert summarize(batch) == {"ready": {}, "held": {"RETURN": 3}}
                assert summarize(edited_batch) == {
                    "ready": {"CHANGED": 99}, "held": {},
                }
            '''),
        },
    },
}


def _self_check():
    """Compile snippets and verify starter behavior in temporary workspaces."""
    from pathlib import Path
    import subprocess
    import sys
    from tempfile import TemporaryDirectory

    for task, fixture in FIXTURES.items():
        with TemporaryDirectory(prefix=f"shape-{task}-") as workspace:
            for filename, source in fixture["files"].items():
                compile(source, filename, "exec")
                (Path(workspace) / filename).write_text(source, encoding="utf-8")
            for name, source in fixture["cases"].items():
                compile(source, f"{task}/{name}", "exec")
                # Revision intentionally has no passing case on the old spec.
                should_pass = name == "existing_behavior"
                result = subprocess.run(
                    [sys.executable, "-E", "-c", source], cwd=workspace,
                    capture_output=True, timeout=15,
                )
                if (result.returncode == 0) != should_pass:
                    expected = "pass" if should_pass else "fail"
                    output = result.stderr.decode("utf-8", errors="replace")
                    raise RuntimeError(f"{task}/{name}: expected starter to {expected}\n{output}")
    print("Fixture sources compile and starter outcomes match expectations.")


if __name__ == "__main__":
    _self_check()
