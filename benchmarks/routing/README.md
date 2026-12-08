# Open Routing Calibration Suite (`benchmarks/routing/`)

A compact, deterministic, offline-executable **20-task multi-tier hidden-oracle suite** used by `pi subagent calibrate` (Stage 2 adaptive CAT) and Hugging Face model evaluation.

## Tier Matrix

| Tier | Count | Languages | What It Measures |
| --- | ---: | --- | --- |
| `mechanical` | 4 | JS, Python | Overkill boundary — cheap fast arms should pass cleanly |
| `explore` | 4 | JS, Python, Rust, C | Read-only recon, call-graph tracing, static UB/memory-leak auditing |
| `routine` | 4 | JS, Python, Rust | Standard well-specified modules with edge-case hidden tests |
| `core-systems` | 4 | JS, Rust, C | Concurrency (`AbortSignal` + resize), CRC32 WAL corruption, wrapped RingBuf drop safety, overflow-safe C alignment |
| `frontier` | 4 | JS, Python, Zig | 32-bit wrapping interval soundness, path-claim DAG wave scheduling, minimal Myers O(ND) diff, RFC 8259 streaming JSON scanner |

## Negative-Space Contract

Every task defines:
1. **`fixture`**: starting workspace shown to the agent (must fail the hidden oracle).
2. **`trap`**: a plausible-looking flawed solution that passes casual/smoke checks yet violates a hidden invariant (must fail the hidden oracle → classified as `silent_flaw`).
3. **`reference`**: golden solution (must pass the hidden oracle → classified as `clean_pass`).

Hidden oracles live completely outside the subagent's working directory and are executed only after the subagent finishes.

## Verification

```bash
node benchmarks/routing/verify.mjs --list
node benchmarks/routing/verify.mjs --self-test
```
