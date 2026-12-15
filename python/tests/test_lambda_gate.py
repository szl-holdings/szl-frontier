from __future__ import annotations

import random
import json
import math
import unittest
from pathlib import Path
from datetime import datetime, timedelta, timezone

from szl_frontier.lambda_gate import (
    AxisEvidence,
    GateError,
    evaluate_lambda_gate,
    scores_match,
    weighted_arithmetic_mean,
    weighted_geometric_mean,
)


FROZEN = datetime(2026, 9, 20, tzinfo=timezone.utc)


class StandaloneArithmeticCompatibility(unittest.TestCase):
    def test_mixed_magnitudes_retain_representable_products(self) -> None:
        for values, weights, expected in [
            ([1e-308, 1e308], [1e308, 1e-308], 2e-308),
            ([1e308, 1e-308], [1e-308, 1e308], 2e-308),
            ([-1e-308, -1e308], [1e308, 1e-308], -2e-308),
        ]:
            with self.subTest(values=values):
                self.assertEqual(weighted_arithmetic_mean(values, weights), expected)

    def test_ordinary_rounding_is_unchanged(self) -> None:
        self.assertEqual(
            weighted_arithmetic_mean([0.1, 0.2, 0.3], [1.0, 2.0, 3.0]),
            0.2333333333333333,
        )


class WeightScaleRegression(unittest.TestCase):
    def test_shared_finite_weight_vectors_and_receipt_roundtrip(self) -> None:
        from szl_frontier.receipts import EvidenceReceipt, ReceiptFactory, canonical_json

        fixtures = Path(__file__).resolve().parents[2] / "tests/fixtures/lambda-weight-scaling.json"
        for row in json.loads(fixtures.read_text()):
            with self.subTest(case=row["id"]):
                axes = [AxisEvidence(name=f"axis-{i}", value=float(value), status="MEASURED", weight=weight)
                        for i, (value, weight) in enumerate(zip(row["values"], row["weights"]))]
                result = evaluate_lambda_gate(axes, threshold=row["threshold"], now=FROZEN)
                self.assertEqual(result.verdict, row["verdict"])
                for actual, expected in [(result.lambda_score, row["geometric"]),
                                         (result.arithmetic_score, row["arithmetic"])]:
                    if actual is None:
                        self.fail("Expected a finite score, got None")
                    self.assertTrue(math.isfinite(actual))
                    self.assertAlmostEqual(actual, expected, delta=1e-14)
                self.assertEqual(result.arithmetic_would_allow, row["arithmetic"] >= row["threshold"])
                self.assertFalse(result.as_mapping()["shadowExecutable"])
                payload = {"axes": [a.as_mapping() for a in axes], "result": result.as_mapping()}
                receipt = ReceiptFactory().create(release_id="weight-scale-test", subject="lambda", payload=payload)
                persisted = json.loads(canonical_json(receipt.as_mapping()))
                loaded = EvidenceReceipt.from_mapping(persisted)
                loaded.verify()
                self.assertEqual(loaded.digest, receipt.digest)
                self.assertEqual(loaded.payload, payload)


def axis(name: str, value: float | None, status: str = "MEASURED", **kwargs) -> AxisEvidence:
    now = kwargs.pop("now", FROZEN)
    expiry = kwargs.pop("expiry_at", (now + timedelta(days=1)).isoformat())
    return AxisEvidence(
        name=name,
        value=value,
        status=status,
        observed_at=now.isoformat(),
        expiry_at=expiry,
        **kwargs,
    )


class GeometricMeanContractCodes(unittest.TestCase):
    """Refusals carry szl.lambda/v1 codes; invalid input is never read as a veto."""

    def _code(self, values, weights) -> str | None:
        with self.assertRaises(GateError) as ctx:
            weighted_geometric_mean(values, weights)
        return ctx.exception.code

    def test_codes_in_contract_precedence(self) -> None:
        self.assertEqual(self._code([], []), "LAMBDA_EMPTY")
        self.assertEqual(self._code([0.5, 0.5], [1.0]), "LAMBDA_LENGTH_MISMATCH")
        self.assertEqual(self._code([True, 0.5], [1.0, 1.0]), "LAMBDA_TYPE_INVALID")
        self.assertEqual(self._code([0.5, "0.5"], [1.0, 1.0]), "LAMBDA_TYPE_INVALID")
        self.assertEqual(self._code([float("nan"), 0.5], [1.0, 1.0]), "LAMBDA_NONFINITE_AXIS")
        self.assertEqual(self._code([-0.1, 0.5], [1.0, 1.0]), "LAMBDA_AXIS_OUT_OF_RANGE")
        self.assertEqual(self._code([0.5, 0.5], [float("inf"), 1.0]), "LAMBDA_NONFINITE_WEIGHT")
        self.assertEqual(self._code([0.5, 0.5], [0.0, 1.0]), "LAMBDA_WEIGHT_NONPOSITIVE")

    def test_zero_does_not_mask_invalid(self) -> None:
        # A zero axis beside an invalid one must report the invalid one, not veto.
        self.assertEqual(self._code([0.0, float("nan")], [1.0, 1.0]), "LAMBDA_NONFINITE_AXIS")
        self.assertEqual(self._code([0.0, True], [1.0, 1.0]), "LAMBDA_TYPE_INVALID")
        self.assertEqual(self._code([0.0, -1.0], [1.0, 1.0]), "LAMBDA_AXIS_OUT_OF_RANGE")

    def test_bool_is_not_one(self) -> None:
        # Before: True counted as 1.0 and silently passed. Now it is rejected.
        with self.assertRaises(GateError):
            weighted_geometric_mean([True, True], [1.0, 1.0])

    def test_gate_path_matches_v1_reference_nominal_vector(self) -> None:
        # szl.lambda/v1 golden vector "nominal": axes [0.95, 0.92, 0.88, 0.9],
        # equal weights, expected value_f64 3fed3035e27f23fe (value_tol 1e-12
        # for non-reference implementations). The gate normalises weights by
        # their sum, so [1,1,1,1] is the contract's [0.25]*4.
        import struct

        expected = struct.unpack(">d", bytes.fromhex("3fed3035e27f23fe"))[0]
        got = weighted_geometric_mean([0.95, 0.92, 0.88, 0.9], [1.0, 1.0, 1.0, 1.0])
        self.assertLessEqual(abs(got - expected), 1e-12)
        axes = [axis("a", 0.95), axis("b", 0.92), axis("c", 0.88), axis("d", 0.9)]
        result = evaluate_lambda_gate(axes, threshold=0.8, now=FROZEN)
        self.assertLessEqual(abs(result.lambda_score - expected), 1e-12)


class GeometricMeanProperties(unittest.TestCase):
    def test_zero_veto(self) -> None:
        self.assertEqual(
            weighted_geometric_mean([0.95, 0.95, 0.0], [1, 1, 1]),
            0.0,
        )

    def test_diagonal_exactness(self) -> None:
        for n in range(1, 14):
            values = [0.7] * n
            weights = [1.0] * n
            self.assertAlmostEqual(
                weighted_geometric_mean(values, weights), 0.7, places=12
            )

    def test_homogeneity(self) -> None:
        values = [0.2, 0.4, 0.8]
        weights = [0.2, 0.3, 0.5]
        base = weighted_geometric_mean(values, weights)
        scaled = weighted_geometric_mean([2.0 * v for v in values], weights)
        self.assertAlmostEqual(scaled, 2.0 * base, places=12)

    def test_unnormalized_weights_match_normalized(self) -> None:
        values = [0.3, 0.6, 0.9]
        weights = [2.0, 3.0, 5.0]
        total = sum(weights)
        self.assertAlmostEqual(
            weighted_geometric_mean(values, weights),
            weighted_geometric_mean(values, [w / total for w in weights]),
            places=12,
        )

    def test_bounded_by_min_and_max(self) -> None:
        rng = random.Random(7)
        for _ in range(200):
            n = rng.randint(2, 13)
            values = [rng.uniform(0.01, 1.0) for _ in range(n)]
            weights = [rng.uniform(0.1, 4.0) for _ in range(n)]
            geo = weighted_geometric_mean(values, weights)
            self.assertGreaterEqual(geo, min(values) - 1e-12)
            self.assertLessEqual(geo, max(values) + 1e-12)

    def test_monotonicity(self) -> None:
        rng = random.Random(11)
        for _ in range(200):
            n = rng.randint(2, 13)
            xs = [rng.uniform(0.01, 0.9) for _ in range(n)]
            ys = [min(1.0, x + rng.uniform(0.0, 0.1)) for x in xs]
            weights = [1.0] * n
            self.assertLessEqual(
                weighted_geometric_mean(xs, weights),
                weighted_geometric_mean(ys, weights) + 1e-12,
            )

    def test_rejects_negative_and_mismatched(self) -> None:
        with self.assertRaises(GateError):
            weighted_geometric_mean([0.1, -0.1], [1, 1])
        with self.assertRaises(GateError):
            weighted_geometric_mean([0.1], [1, 1])
        with self.assertRaises(GateError):
            weighted_arithmetic_mean([], [])


class FailClosedGate(unittest.TestCase):
    def test_allow_when_all_required_axes_are_high(self) -> None:
        axes = [axis(f"a{i}", 0.9) for i in range(5)]
        gate = evaluate_lambda_gate(axes, threshold=0.7, now=FROZEN)
        self.assertEqual(gate.verdict, "ALLOW")
        self.assertTrue(scores_match(gate.lambda_score, 0.9))
        self.assertFalse(gate.divergent)

    def test_missing_required_axis_is_hard_deny(self) -> None:
        axes = [
            axis("ok", 0.9),
            axis("human_approval", None, status="BLOCKED"),
        ]
        gate = evaluate_lambda_gate(axes, now=FROZEN)
        self.assertEqual(gate.verdict, "HARD_DENY")
        self.assertIsNone(gate.lambda_score)
        self.assertIn("MISSING_AXIS:human_approval", gate.reason_codes)

    def test_stale_axis_is_deny_default(self) -> None:
        stale = datetime(2020, 1, 1, tzinfo=timezone.utc)
        axes = [
            AxisEvidence(
                name="freshness",
                value=0.9,
                status="MEASURED",
                observed_at=stale.isoformat(),
                expiry_at=stale.isoformat(),
            )
        ]
        gate = evaluate_lambda_gate(axes, now=datetime(2026, 9, 20, tzinfo=timezone.utc))
        self.assertEqual(gate.verdict, "DENY_DEFAULT")
        self.assertIn("STALE_AXIS:freshness", gate.reason_codes)

    def test_zero_axis_vetoes_even_when_arithmetic_would_allow(self) -> None:
        axes = [
            axis("a", 0.95),
            axis("b", 0.95),
            axis("c", 0.95),
            axis("d", 0.95),
            axis("provenance_integrity", 0.0),
        ]
        gate = evaluate_lambda_gate(axes, threshold=0.7, now=FROZEN)
        self.assertEqual(gate.verdict, "LAMBDA_VETO")
        self.assertEqual(gate.lambda_score, 0.0)
        self.assertGreater(gate.arithmetic_score or 0.0, 0.7)
        self.assertTrue(gate.arithmetic_would_allow)
        self.assertTrue(gate.divergent)

    def test_optional_unavailable_axis_does_not_block(self) -> None:
        axes = [
            axis("required", 0.9),
            axis("human_approval", None, status="UNAVAILABLE", required=False),
        ]
        gate = evaluate_lambda_gate(axes, now=FROZEN)
        self.assertEqual(gate.verdict, "ALLOW")

    def test_expiry_boundary_remains_fail_closed(self) -> None:
        expiry = FROZEN + timedelta(days=1)
        axes = [axis("freshness", 0.9, expiry_at=expiry.isoformat())]
        before = evaluate_lambda_gate(axes, now=expiry - timedelta(microseconds=1))
        self.assertEqual(before.verdict, "ALLOW")
        for clock in (expiry, expiry + timedelta(microseconds=1)):
            with self.subTest(now=clock):
                gate = evaluate_lambda_gate(axes, now=clock)
                self.assertEqual(gate.verdict, "DENY_DEFAULT")
                self.assertIn("STALE_AXIS:freshness", gate.reason_codes)
