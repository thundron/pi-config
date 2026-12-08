---
license: mit
tags:
  - routing
  - bayesian-irt
  - llm-router
  - agent-routing
  - zig
  - wasm
  - calibration
---

# Universal Bayesian Multidimensional IRT Decision Router (`coding-agent-v1`)

A **~15 KB WebAssembly + ~150 KB JSON** Bayesian Multidimensional Item Response Theory (MIRT) decision router for coding agents and future general-purpose assistants.

Unlike fixed-label classifiers that only rank a closed set of models seen at training time, this router separates **task demand** from **model capability**:

$$\mathrm{logit}\,P(\text{clean\_pass} \mid x, a) = \alpha_a + \theta_a^\top \phi(x) - b(x)$$

with full Laplace uncertainty $\Sigma_a$, a conditional **3-class `silent_flaw` risk head** (`clean_pass` / `honest_fail` / `silent_flaw`), hard safety vetoes, abstention (`abstain_or_split`), verified two-stage cascades, and **8–15 probe D-optimal Computerized Adaptive Testing (CAT)** for onboarding brand-new models from previously unseen labs in minutes.

## Architecture & Standalone Boundary

This core (`router/`) has **zero dependency on Pi** or any specific agent harness:

- **`router-core.wasm`** (~14.5 KB, `wasm32-freestanding`, **0 host/WASI imports**): compiled from Zig 0.17.1; runs synchronously in Node.js, browsers, Cloudflare Workers, Wasmtime, or embedded runtimes (`~4.5 µs` brief hashing, `~0.44 µs` per arm score).
- **`librouter_core`** (native C-ABI static library): embed directly in Python (`ctypes`/`cffi`), Rust, C/C++, or Go.
- **`router-encoder.json`** (`packId: "coding-agent-v1"`): 16 interpretable demand axes + `int8`-quantized FNV-1a signed feature hash (`2048` buckets), difficulty head $b(x)$, conditional `silent_flaw` head, and price-blind / lab-blind hierarchical neutral prior (`var(alpha) = 2.25`, `var(theta) = 0.12`).
- **`router-arms.json`**: open public-benchmark arm posteriors across 10 labs (`anthropic`, `bytedance`, `deepseek`, `google`, `meta`, `minimax`, `moonshot`, `openai`, `qwen`, `zhipu`).
- **`reference_loader.py`**: zero-dependency pure-Python stdlib reference evaluator matching `router-core.wasm` outputs within `1e-6`.

> Future non-coding assistant domains (email, calendar, finance, home/physical actions) publish as separate `packId` JSON artifacts targeting the exact same `router-core.wasm` engine and ABI without diluting `coding-agent-v1`.

## 4-Channel Unlimited-Context Digest

To avoid the transformer router context wall ($O(L^2)$ attention truncating large repositories or long sessions), feature extraction runs in linear time ($O(L)$) across four bounded channels:

1. **Task & Risk Contract** — action reversibility (`read_only` / `reversible_write` / `irreversible_or_shell`), verifier strength, brief structure, and signed FNV-1a unigram/bigram/4-char-subword hash (`<=64 KB` in `4.5 µs`).
2. **Codebase Structural Digest** — bounded static scan (`<=64` stat calls, `<=32` files, `<=512 KB`, zero subprocesses) of target files named in the brief.
3. **Streaming Session Trajectory Digest** — $O(1)$ per-turn counters (`ctxFillRatio`, tool/test error streaks, file-edit thrashing, guardian blocks) supporting 1M-token sessions without truncation.
4. **Two-Phase `recon_then_reroute`** — ambiguous write briefs naming zero target files recommend a cheap read-only recon pass first instead of guessing blindly.

## Data Provenance & Privacy Guarantee

All published weights (`router-encoder.json` and `router-arms.json`) are trained **100% exclusively on public, citable benchmarks** (22,667 verified outcomes across 1,630 tasks and 10 labs):

- `SWE-bench/SWE-bench_Verified` + `SWE-bench_Multilingual` + `SWE-bench/experiments` (mini-SWE-agent v2)
- `harborframework/terminal-bench-2-leaderboard` (Terminus2 / Mux / Forge, real 3-class outcomes)
- `ByteDance-Seed/Multi-SWE-bench` + `multi-swe-bench/experiments` (Rust, C, C++, TS, JS, Go, Java, real 3-class outcomes)

**Zero private, personal, or proprietary data** is used in training or included in any artifact. Local runtime personalization writes exclusively to user-local files outside the repo.

## Verified Phase 1 Benchmarks (Zig 0.17.1 Trainer, Unseen Repos/Tasks)

| Metric | Result |
| --- | --- |
| `int8` quantization AUC delta vs `f64` | `0.0000` (lossless) |
| Terminal-Bench 2.0 unseen-task generalization | `PassAUC = 0.6949`, `DiffAUC = 0.6392`, `ECE = 0.0441` |
| Real 3-class `SilentFlaw \| Fail` (unseen repos) | `AUC = 0.6525`, `ECE = 0.0502` |
| 10-Lab Leave-One-Lab-Out CAT calibration (12 probes) | `24.2% -> 6.8%` calibration error |
| Adversarial unknown-lab dark horse (`$0.05`) vs lemon (`$3.00`) | Dark horse `100%` promoted; lemon `0%` admitted |

## Quickstart

### Python (Zero Dependencies)

```python
from reference_loader import BayesianIrtRouter

router = BayesianIrtRouter.from_files("router-encoder.json", "router-arms.json")
ranked = router.rank_arms("Fix unsafe raw pointer aliasing bug in src/ring.rs")
for row in ranked[:5]:
    print(row["arm"], f"pPred={row['pPred']:.2f}", f"pLCB={row['pLcb']:.2f}")
```

### JavaScript / Node.js (WASM Core)

```js
const fs = require("node:fs");
const mod = new WebAssembly.Module(fs.readFileSync("router-core.wasm"));
const wasm = new WebAssembly.Instance(mod, {}).exports; // zero host imports
console.log("ABI version:", wasm.router_abi_version());
```

### Build from Source (Zig 0.17.1)

```bash
cd router
zig build test
zig build wasm
zig build lib
node train/fetch-public.mjs
zig build run-export -Doptimize=ReleaseFast -- --out-dir ./dist
```

## License

MIT
