//! Freestanding WebAssembly / C-ABI entrypoint for the universal router core.
//! Zero WASI, zero JS host imports, zero dynamic heap allocation: callers write
//! inputs into the exported static scratch arena and read results back directly.

const core = @import("router_core");
const math = core.math;
const hash = core.hash;
const irt = core.irt;

pub const ABI_VERSION: u32 = 1;
/// 256 KB static linear-memory scratch arena (holds 64 KB brief + int8 weights + vectors).
pub const SCRATCH_BYTES: usize = 256 * 1024;

var scratch_mem: [SCRATCH_BYTES]u8 align(16) = @splat(0);

pub export fn router_abi_version() u32 {
    return ABI_VERSION;
}

pub export fn router_scratch_ptr() [*]u8 {
    return &scratch_mem;
}

pub export fn router_scratch_len() usize {
    return SCRATCH_BYTES;
}

pub export fn router_upper_len(n: u32) u32 {
    return @intCast(math.upperLen(@as(usize, n)));
}

pub export fn router_hash_brief(
    text_ptr: [*]const u8,
    text_len: usize,
    buckets_ptr: [*]f32,
    num_buckets: usize,
) u32 {
    if (num_buckets == 0 or num_buckets > hash.MAX_BUCKETS) return 0;
    return hash.hashBriefText(text_ptr[0..text_len], buckets_ptr[0..num_buckets]);
}

pub export fn router_project_phi(
    struct_ptr: [*]const f64,
    struct_len: usize,
    w_struct_ptr: [*]const f64,
    hash_ptr: [*]const f32,
    hash_len: usize,
    w_text_i8_ptr: [*]const i8,
    scales_ptr: [*]const f64,
    d: usize,
    phi_out_ptr: [*]f64,
) i32 {
    if (d == 0 or d + 1 > math.MAX_DIM1) return -1;
    const ok = hash.projectPhi(
        struct_ptr[0..struct_len],
        w_struct_ptr[0 .. d * struct_len],
        hash_ptr[0..hash_len],
        w_text_i8_ptr[0 .. d * hash_len],
        scales_ptr[0..d],
        phi_out_ptr[0..d],
    );
    return if (ok) 0 else -2;
}

/// Writes [z_mean, sigma, p_pred, p_lcb, p_ucb] into out5_ptr[0..5].
pub export fn router_score_arm(
    phi_ptr: [*]const f64,
    d: usize,
    difficulty: f64,
    mean_ptr: [*]const f64,
    cov_upper_ptr: [*]const f64,
    beta_lcb: f64,
    gamma_ucb: f64,
    out5_ptr: [*]f64,
) i32 {
    const d1 = d + 1;
    if (d1 > math.MAX_DIM1) return -1;
    const ulen = math.upperLen(d1);
    const res = irt.scoreArm(
        phi_ptr[0..d],
        difficulty,
        mean_ptr[0..d1],
        cov_upper_ptr[0..ulen],
        beta_lcb,
        gamma_ucb,
    ) catch return -2;

    out5_ptr[0] = res.z_mean;
    out5_ptr[1] = res.sigma;
    out5_ptr[2] = res.p_pred;
    out5_ptr[3] = res.p_lcb;
    out5_ptr[4] = res.p_ucb;
    return 0;
}

pub export fn router_cat_fisher_gain(
    phi_ptr: [*]const f64,
    d: usize,
    difficulty: f64,
    mean_ptr: [*]const f64,
    cov_upper_ptr: [*]const f64,
) f64 {
    const d1 = d + 1;
    if (d1 > math.MAX_DIM1) return -1.0;
    const ulen = math.upperLen(d1);
    return irt.catFisherGain(
        phi_ptr[0..d],
        difficulty,
        mean_ptr[0..d1],
        cov_upper_ptr[0..ulen],
    ) catch -1.0;
}

pub export fn router_laplace_update(
    phi_ptr: [*]const f64,
    d: usize,
    difficulty: f64,
    outcome_y: f64,
    mean_inout_ptr: [*]f64,
    cov_upper_inout_ptr: [*]f64,
    min_var: f64,
    max_var: f64,
) i32 {
    const d1 = d + 1;
    if (d1 > math.MAX_DIM1) return -1;
    const ulen = math.upperLen(d1);
    irt.laplaceOnlineUpdate(
        phi_ptr[0..d],
        difficulty,
        outcome_y,
        mean_inout_ptr[0..d1],
        cov_upper_inout_ptr[0..ulen],
        min_var,
        max_var,
    ) catch return -2;
    return 0;
}

pub export fn router_fit_arm_map(
    phis_flat_ptr: [*]const f64,
    diffs_ptr: [*]const f64,
    outcomes_ptr: [*]const f64,
    n_obs: usize,
    d: usize,
    prior_mean_ptr: [*]const f64,
    prior_cov_upper_ptr: [*]const f64,
    mean_out_ptr: [*]f64,
    cov_upper_out_ptr: [*]f64,
    min_var: f64,
    max_var: f64,
) i32 {
    const d1 = d + 1;
    if (d1 > math.MAX_DIM1 or n_obs > irt.MAX_CALIBRATION_OBS) return -1;
    const ulen = math.upperLen(d1);
    irt.fitArmMapLaplace(
        phis_flat_ptr[0 .. n_obs * d],
        diffs_ptr[0..n_obs],
        outcomes_ptr[0..n_obs],
        d,
        prior_mean_ptr[0..d1],
        prior_cov_upper_ptr[0..ulen],
        mean_out_ptr[0..d1],
        cov_upper_out_ptr[0..ulen],
        min_var,
        max_var,
    ) catch return -2;
    return 0;
}
