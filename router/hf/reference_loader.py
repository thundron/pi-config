#!/usr/bin/env python3
"""Zero-dependency Python reference loader for the Bayesian MIRT Decision Router.

Reads `router-encoder.json` and `router-arms.json` directly using only the
Python standard library and matches `router-core.wasm` outputs within 1e-6.
Works identically outside Pi for standalone scripts, evals, or future personal
assistant packs.
"""

from __future__ import annotations

import base64
import json
import math
import struct
import sys
from pathlib import Path
from typing import Any

FNV_OFFSET_32 = 2166136261
FNV_PRIME_32 = 16777619
MAX_BRIEF_BYTES = 65_536
MAX_TOKENS = 4_096
MAX_TOKEN_LEN = 48


def fnv1a32(data: bytes, h: int = FNV_OFFSET_32) -> int:
    for b in data:
        h ^= b
        h = (h * FNV_PRIME_32) & 0xFFFFFFFF
    return h


def _is_token_char(c: int) -> bool:
    return (
        (97 <= c <= 122)
        or (65 <= c <= 90)
        or (48 <= c <= 57)
        or c == 95
        or c == 45
    )


def hash_brief_text(text: str, n_buckets: int = 2048) -> list[float]:
    raw = text.encode("utf-8")[:MAX_BRIEF_BYTES]
    buckets = [0.0] * n_buckets
    mask = n_buckets - 1
    pow2 = (n_buckets & mask) == 0

    def accum(h: int, weight: float) -> None:
        idx = (h & mask) if pow2 else (h % n_buckets)
        sign = -1.0 if (h & 0x80000000) else 1.0
        buckets[idx] += sign * weight

    prev: bytes = b""
    emitted = 0
    pos = 0
    n = len(raw)

    while pos < n and emitted < MAX_TOKENS:
        while pos < n and not _is_token_char(raw[pos]):
            pos += 1
        if pos >= n:
            break
        buf = bytearray()
        while pos < n and _is_token_char(raw[pos]):
            c = raw[pos]
            if len(buf) < MAX_TOKEN_LEN:
                buf.append(c + 32 if 65 <= c <= 90 else c)
            pos += 1
        if len(buf) < 2:
            prev = b""
            continue
        word = bytes(buf)
        accum(fnv1a32(word, fnv1a32(b"w:")), 1.0)
        emitted += 1
        if prev and emitted < MAX_TOKENS:
            h_bi = fnv1a32(prev, fnv1a32(b"b:"))
            h_bi = fnv1a32(b" ", h_bi)
            h_bi = fnv1a32(word, h_bi)
            accum(h_bi, 0.75)
            emitted += 1
        if len(word) >= 4:
            for s in range(min(len(word) - 3, 12)):
                if emitted >= MAX_TOKENS:
                    break
                accum(fnv1a32(word[s : s + 4], fnv1a32(b"c:")), 0.35)
                emitted += 1
        prev = word

    # Mirror float32 L2 normalization in router/src/hash.zig
    f32_buckets = [struct.unpack("<f", struct.pack("<f", v))[0] for v in buckets]
    norm_sq = sum(v * v for v in f32_buckets)
    if norm_sq > 1e-12:
        inv_norm = struct.unpack("<f", struct.pack("<f", 1.0 / math.sqrt(norm_sq)))[0]
        return [struct.unpack("<f", struct.pack("<f", v * inv_norm))[0] for v in f32_buckets]
    return f32_buckets


def sigmoid(z: float) -> float:
    if z >= 0.0:
        return 1.0 / (1.0 + math.exp(-min(z, 60.0)))
    e = math.exp(max(z, -60.0))
    return e / (1.0 + e)


def decode_i8_b64(b64: str, expected_len: int) -> bytes:
    if not b64:
        return bytes(expected_len)
    raw = base64.b64decode(b64)
    return raw if len(raw) == expected_len else bytes(expected_len)


class BayesianIrtRouter:
    """Pure-Python reference evaluator for router-encoder.json + router-arms.json."""

    def __init__(self, encoder: dict[str, Any], arms_doc: dict[str, Any] | None = None) -> None:
        self.encoder = encoder
        self.arms: dict[str, Any] = dict((arms_doc or {}).get("arms", {}))
        dims = encoder["dimensions"]
        self.d: int = dims["d"]
        self.d_silent: int = dims["dSilent"]
        self.n_struct: int = dims["structuredCount"]
        self.n_buckets: int = dims["hashBuckets"]
        self._w_text = memoryview(
            decode_i8_b64(encoder["phiTextInt8"]["dataBase64"], self.d * self.n_buckets)
        ).cast("b")
        self._b_text = memoryview(
            decode_i8_b64(encoder["difficulty"]["textInt8"]["dataBase64"], self.n_buckets)
        ).cast("b")

    @classmethod
    def from_files(cls, encoder_path: str | Path, arms_path: str | Path | None = None) -> "BayesianIrtRouter":
        enc = json.loads(Path(encoder_path).read_text(encoding="utf-8"))
        arms = json.loads(Path(arms_path).read_text(encoding="utf-8")) if arms_path else None
        return cls(enc, arms)

    def encode(self, brief: str, structured: list[float] | None = None) -> tuple[list[float], float]:
        raw_s = structured if structured is not None else [0.0] * self.n_struct
        means = self.encoder["structuredNorm"]["mean"]
        stds = self.encoder["structuredNorm"]["std"]
        std_vec = [
            max(-5.0, min(5.0, ((raw_s[i] if i < len(raw_s) else 0.0) - means[i]) / stds[i]))
            for i in range(self.n_struct)
        ]
        buckets = hash_brief_text(brief, self.n_buckets)
        w_struct = self.encoder["phiStructured"]["values"]
        scales = self.encoder["phiTextInt8"]["scales"]

        phi: list[float] = []
        for axis in range(self.d):
            s_off = axis * self.n_struct
            acc = sum(std_vec[j] * w_struct[s_off + j] for j in range(self.n_struct))
            sc = scales[axis]
            if sc != 0.0:
                t_off = axis * self.n_buckets
                acc += sc * sum(buckets[b] * self._w_text[t_off + b] for b in range(self.n_buckets) if buckets[b] != 0.0)
            phi.append(max(-4.0, min(4.0, acc)))

        diff_spec = self.encoder["difficulty"]
        b_val = float(diff_spec.get("bias", 0.0))
        b_val += sum(diff_spec["wPhi"][k] * phi[k] for k in range(self.d))
        b_val += sum(diff_spec["wStruct"][j] * std_vec[j] for j in range(self.n_struct))
        b_scale = float(diff_spec["textInt8"].get("scale", 0.0))
        if b_scale != 0.0:
            b_val += b_scale * sum(buckets[b] * self._b_text[b] for b in range(self.n_buckets) if buckets[b] != 0.0)
        return phi, max(-6.0, min(6.0, b_val))

    @staticmethod
    def score_arm(
        phi: list[float],
        difficulty: float,
        mean: list[float],
        cov_upper: list[float],
        beta_lcb: float = 1.75,
        gamma_ucb: float = 1.0,
    ) -> dict[str, float]:
        x = [1.0, *phi]
        d1 = len(x)
        z_mean = sum(x[i] * mean[i] for i in range(d1)) - difficulty
        quad = 0.0
        idx = 0
        for r in range(d1):
            quad += x[r] * x[r] * cov_upper[idx]
            idx += 1
            for c in range(r + 1, d1):
                quad += 2.0 * x[r] * x[c] * cov_upper[idx]
                idx += 1
        var = max(0.0, quad)
        sigma = math.sqrt(var)
        denom = math.sqrt(1.0 + (math.pi / 8.0) * var)
        return {
            "zMean": z_mean,
            "sigma": sigma,
            "pPred": sigmoid(z_mean / denom),
            "pLcb": sigmoid(z_mean - beta_lcb * sigma),
            "pUcb": sigmoid(z_mean + gamma_ucb * sigma),
        }

    def rank_arms(self, brief: str, structured: list[float] | None = None, beta_lcb: float = 1.75) -> list[dict[str, Any]]:
        phi, diff = self.encode(brief, structured)
        rows = []
        for arm_key, arm in self.arms.items():
            sc = self.score_arm(phi, diff, arm["cleanMean"], arm["cleanCovUpper"], beta_lcb=beta_lcb)
            rows.append({"arm": arm_key, "verifiedCount": arm.get("verifiedCount", 0), **sc})
        rows.sort(key=lambda r: r["pLcb"], reverse=True)
        return rows


if __name__ == "__main__":
    if len(sys.argv) < 3:
        print("Usage: reference_loader.py <router-encoder.json> <router-arms.json> [brief]")
        sys.exit(2)
    r = BayesianIrtRouter.from_files(sys.argv[1], sys.argv[2])
    brief = " ".join(sys.argv[3:]) if len(sys.argv) > 3 else "Fix unsafe raw pointer aliasing bug in src/ring.rs"
    ranked = r.rank_arms(brief)
    print(f"Top arms for brief: {brief!r}")
    for row in ranked[:8]:
        print(
            f"  {row['arm']:<36} pPred={100*row['pPred']:5.1f}%  pLCB={100*row['pLcb']:5.1f}%  sigma={row['sigma']:.3f}  n={row['verifiedCount']}"
        )
