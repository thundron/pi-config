const std = @import("std");
const math = @import("math.zig");

pub const MAX_NEWTON_ITERS: usize = 25;
pub const MAX_CALIBRATION_OBS: usize = 256;

pub const ArmScore = struct {
    z_mean: f64,
    sigma: f64,
    p_pred: f64,
    p_lcb: f64,
    p_ucb: f64,
};

fn buildPhi1(phi: []const f64, out: *[math.MAX_DIM1]f64) math.MathError![]const f64 {
    const d1 = phi.len + 1;
    if (d1 == 0 or d1 > math.MAX_DIM1) return error.InvalidDimension;
    out[0] = 1.0;
    for (phi, 0..) |v, i| {
        if (!std.math.isFinite(v)) return error.NonFiniteInput;
        out[i + 1] = v;
    }
    return out[0..d1];
}

/// Evaluates factored IRT score for a single arm:
///   z = [1, phi]^T * mean - difficulty
///   sigma = sqrt([1, phi]^T * cov * [1, phi])
pub fn scoreArm(
    phi: []const f64,
    difficulty: f64,
    mean: []const f64,
    cov_upper: []const f64,
    beta_lcb: f64,
    gamma_ucb: f64,
) math.MathError!ArmScore {
    const d1 = phi.len + 1;
    if (d1 > math.MAX_DIM1) return error.InvalidDimension;
    if (mean.len != d1 or cov_upper.len != math.upperLen(d1)) return error.InvalidDimension;
    if (!std.math.isFinite(difficulty) or !std.math.isFinite(beta_lcb) or !std.math.isFinite(gamma_ucb)) {
        return error.NonFiniteInput;
    }
    if (!math.allFinite(mean) or !math.allFinite(cov_upper)) return error.NonFiniteInput;

    var phi1_buf: [math.MAX_DIM1]f64 = undefined;
    const phi1 = try buildPhi1(phi, &phi1_buf);

    const z_mean = math.dot(phi1, mean) - difficulty;
    const raw_var = try math.symQuadForm(d1, cov_upper, phi1);
    const variance = @max(0.0, raw_var);
    const sigma = @sqrt(variance);

    const beta = @max(0.0, beta_lcb);
    const gamma = @max(0.0, gamma_ucb);

    return .{
        .z_mean = z_mean,
        .sigma = sigma,
        .p_pred = math.probitMarginal(z_mean, variance),
        .p_lcb = math.sigmoid(z_mean - beta * sigma),
        .p_ucb = math.sigmoid(z_mean + gamma * sigma),
    };
}

/// Exact D-optimal expected Fisher information gain via the rank-1 determinant lemma:
///   log det(Sigma^{-1} + w * phi1 * phi1^T) - log det(Sigma^{-1}) = log(1 + w * phi1^T Sigma phi1)
pub fn catFisherGain(
    phi: []const f64,
    difficulty: f64,
    mean: []const f64,
    cov_upper: []const f64,
) math.MathError!f64 {
    const s = try scoreArm(phi, difficulty, mean, cov_upper, 0.0, 0.0);
    const w = s.p_pred * (1.0 - s.p_pred);
    const gain = @log(1.0 + w * s.sigma * s.sigma);
    return if (std.math.isFinite(gain)) gain else 0.0;
}

/// Stage-3 online 1-step Bayesian Laplace/EKF logistic update in-place.
/// outcome_y must be in [0.0, 1.0] (typically 0.0 or 1.0).
pub fn laplaceOnlineUpdate(
    phi: []const f64,
    difficulty: f64,
    outcome_y: f64,
    mean_inout: []f64,
    cov_upper_inout: []f64,
    min_var: f64,
    max_var: f64,
) math.MathError!void {
    const d1 = phi.len + 1;
    if (d1 > math.MAX_DIM1) return error.InvalidDimension;
    if (mean_inout.len != d1 or cov_upper_inout.len != math.upperLen(d1)) return error.InvalidDimension;
    if (!std.math.isFinite(outcome_y) or outcome_y < 0.0 or outcome_y > 1.0) return error.NonFiniteInput;
    if (!std.math.isFinite(difficulty)) return error.NonFiniteInput;

    var phi1_buf: [math.MAX_DIM1]f64 = undefined;
    const phi1 = try buildPhi1(phi, &phi1_buf);

    const z = math.dot(phi1, mean_inout) - difficulty;
    const p = math.sigmoid(z);
    const w = @max(1e-6, p * (1.0 - p));

    var s_phi: [math.MAX_DIM1]f64 = undefined;
    try math.symMatVec(d1, cov_upper_inout, phi1, s_phi[0..d1]);

    const q = @max(0.0, math.dot(phi1, s_phi[0..d1]));
    const denom = 1.0 + w * q;
    const err = outcome_y - p;

    // Mean update: mu <- mu + (err / denom) * (Sigma * phi1)
    const mean_step = err / denom;
    for (0..d1) |i| {
        mean_inout[i] = math.clampFinite(mean_inout[i] + mean_step * s_phi[i], -12.0, 12.0);
    }

    // Covariance update: Sigma <- Sigma - (w / denom) * (Sigma * phi1)(Sigma * phi1)^T
    const cov_step = w / denom;
    var idx: usize = 0;
    for (0..d1) |r| {
        for (r..d1) |c| {
            cov_upper_inout[idx] -= cov_step * s_phi[r] * s_phi[c];
            idx += 1;
        }
    }

    try math.sanitizeCovariance(d1, cov_upper_inout, min_var, max_var);
}

/// Stage-2 CAT batch MAP + Laplace covariance fit via damped Newton-Raphson
/// against frozen encoder phi(x) vectors and Gaussian prior (prior_mean, prior_cov_upper).
pub fn fitArmMapLaplace(
    phis_flat: []const f64, // shape [n_obs * d]
    difficulties: []const f64, // shape [n_obs]
    outcomes: []const f64, // shape [n_obs], each in [0, 1]
    d: usize,
    prior_mean: []const f64, // shape [d + 1]
    prior_cov_upper: []const f64, // shape [upperLen(d + 1)]
    mean_out: []f64, // shape [d + 1]
    cov_upper_out: []f64, // shape [upperLen(d + 1)]
    min_var: f64,
    max_var: f64,
) math.MathError!void {
    const n_obs = difficulties.len;
    const d1 = d + 1;
    if (d1 > math.MAX_DIM1 or n_obs > MAX_CALIBRATION_OBS) return error.InvalidDimension;
    if (phis_flat.len != n_obs * d or outcomes.len != n_obs) return error.InvalidDimension;
    if (prior_mean.len != d1 or mean_out.len != d1) return error.InvalidDimension;
    const ulen = math.upperLen(d1);
    if (prior_cov_upper.len != ulen or cov_upper_out.len != ulen) return error.InvalidDimension;
    if (!math.allFinite(prior_mean) or !math.allFinite(prior_cov_upper)) return error.NonFiniteInput;

    // 0 observations => copy prior directly.
    if (n_obs == 0) {
        @memcpy(mean_out, prior_mean);
        @memcpy(cov_upper_out, prior_cov_upper);
        try math.sanitizeCovariance(d1, cov_upper_out, min_var, max_var);
        return;
    }

    // Prior precision P0 = Sigma_0^{-1}
    var p0_buf: [math.MAX_UPPER_LEN]f64 = undefined;
    const p0 = p0_buf[0..ulen];
    try math.choleskyInvert(d1, prior_cov_upper, p0);

    var theta: [math.MAX_DIM1]f64 = undefined;
    @memcpy(theta[0..d1], prior_mean);

    var grad: [math.MAX_DIM1]f64 = undefined;
    var diff_vec: [math.MAX_DIM1]f64 = undefined;
    var p0_diff: [math.MAX_DIM1]f64 = undefined;
    var step: [math.MAX_DIM1]f64 = undefined;
    var hess_buf: [math.MAX_UPPER_LEN]f64 = undefined;
    var chol_buf: [math.MAX_DIM1 * math.MAX_DIM1]f64 = undefined;
    var phi1_buf: [math.MAX_DIM1]f64 = undefined;

    const hess = hess_buf[0..ulen];
    const chol = chol_buf[0 .. d1 * d1];

    for (0..MAX_NEWTON_ITERS) |_| {
        // Prior contribution: grad = P0 * (theta - mu0), H = P0
        for (0..d1) |i| diff_vec[i] = theta[i] - prior_mean[i];
        try math.symMatVec(d1, p0, diff_vec[0..d1], p0_diff[0..d1]);
        @memcpy(grad[0..d1], p0_diff[0..d1]);
        @memcpy(hess, p0);

        // Likelihood contribution over observations
        for (0..n_obs) |obs| {
            const y = outcomes[obs];
            const b = difficulties[obs];
            if (!std.math.isFinite(y) or !std.math.isFinite(b)) return error.NonFiniteInput;
            const phi_slice = phis_flat[obs * d .. (obs + 1) * d];
            const phi1 = try buildPhi1(phi_slice, &phi1_buf);
            const z = math.dot(phi1, theta[0..d1]) - b;
            const p = math.sigmoid(z);
            const r = p - y;
            const w = @max(1e-6, p * (1.0 - p));

            for (0..d1) |i| grad[i] += r * phi1[i];
            var idx: usize = 0;
            for (0..d1) |row| {
                const wr = w * phi1[row];
                for (row..d1) |col| {
                    hess[idx] += wr * phi1[col];
                    idx += 1;
                }
            }
        }

        // Solve H * step = grad, update theta <- theta - damp * step
        try math.choleskyDecompose(d1, hess, chol);
        try math.choleskySolve(d1, chol, grad[0..d1], step[0..d1]);

        var max_step: f64 = 0.0;
        for (0..d1) |i| max_step = @max(max_step, @abs(step[i]));
        const damp: f64 = if (max_step > 2.0) 2.0 / max_step else 1.0;

        for (0..d1) |i| {
            theta[i] = math.clampFinite(theta[i] - damp * step[i], -12.0, 12.0);
        }
        if (max_step < 1e-7) break;
    }

    // Recompute Hessian at converged theta and invert for Laplace covariance.
    @memcpy(hess, p0);
    for (0..n_obs) |obs| {
        const b = difficulties[obs];
        const phi_slice = phis_flat[obs * d .. (obs + 1) * d];
        const phi1 = try buildPhi1(phi_slice, &phi1_buf);
        const p = math.sigmoid(math.dot(phi1, theta[0..d1]) - b);
        const w = @max(1e-6, p * (1.0 - p));
        var idx: usize = 0;
        for (0..d1) |row| {
            const wr = w * phi1[row];
            for (row..d1) |col| {
                hess[idx] += wr * phi1[col];
                idx += 1;
            }
        }
    }

    @memcpy(mean_out, theta[0..d1]);
    try math.choleskyInvert(d1, hess, cov_upper_out);
    try math.sanitizeCovariance(d1, cov_upper_out, min_var, max_var);
}

test "dark horse vs overpriced lemon recovery via fitArmMapLaplace" {
    const d: usize = 2;
    const d1: usize = d + 1;
    const ulen = math.upperLen(d1);

    // Identical neutral weak prior (price-blind, lab-blind!)
    const prior_mean = [_]f64{ 0.0, 0.0, 0.0 };
    var prior_cov: [ulen]f64 = @splat(0.0);
    for (0..d1) |i| prior_cov[math.upperIndex(d1, i, i)] = 2.25;

    // 12 diverse anchor probes spanning both axes (easy -> hard)
    const phis = [_]f64{
        -1.0,  0.2,
        -0.5, -0.8,
         0.0,  1.0,
         0.4, -0.4,
         0.8,  0.9,
         1.0, -0.2,
         1.2,  1.1,
         1.4,  0.3,
         1.6,  1.4,
         1.8,  0.6,
         2.0,  1.5,
         2.4,  1.8,
    };
    const diffs = [_]f64{ -1.5, -1.2, -0.6, -0.4, 0.0, 0.2, 0.5, 0.7, 1.0, 1.2, 1.6, 2.2 };
    const dark_horse_y = [_]f64{ 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0 };
    const lemon_y = [_]f64{ 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0 };

    var dh_mean: [d1]f64 = undefined;
    var dh_cov: [ulen]f64 = undefined;
    var lm_mean: [d1]f64 = undefined;
    var lm_cov: [ulen]f64 = undefined;

    try fitArmMapLaplace(&phis, &diffs, &dark_horse_y, d, &prior_mean, &prior_cov, &dh_mean, &dh_cov, 0.02, 4.0);
    try fitArmMapLaplace(&phis, &diffs, &lemon_y, d, &prior_mean, &prior_cov, &lm_mean, &lm_cov, 0.02, 4.0);

    // Evaluate on a tough core-systems task: dark horse LCB >> lemon LCB
    const hard_phi = [_]f64{ 1.2, 1.0 };
    const s_dh = try scoreArm(&hard_phi, 0.8, &dh_mean, &dh_cov, 1.5, 1.0);
    const s_lm = try scoreArm(&hard_phi, 0.8, &lm_mean, &lm_cov, 1.5, 1.0);
    try std.testing.expect(s_dh.p_pred > 0.75);
    try std.testing.expect(s_dh.p_lcb > 0.55);
    try std.testing.expect(s_lm.p_pred < 0.25);
    try std.testing.expect(s_dh.sigma < @sqrt(2.25));
}

test "online Laplace update increases belief on verified pass and shrinks uncertainty" {
    const d: usize = 2;
    const d1: usize = d + 1;
    const ulen = math.upperLen(d1);

    var mean = [_]f64{ 0.0, 0.0, 0.0 };
    var cov: [ulen]f64 = @splat(0.0);
    for (0..d1) |i| cov[math.upperIndex(d1, i, i)] = 2.0;

    const phi = [_]f64{ 1.0, 0.5 };
    const before = try scoreArm(&phi, 0.0, &mean, &cov, 1.5, 1.0);
    try laplaceOnlineUpdate(&phi, 0.0, 1.0, &mean, &cov, 0.02, 4.0);
    const after = try scoreArm(&phi, 0.0, &mean, &cov, 1.5, 1.0);

    try std.testing.expect(after.p_pred > before.p_pred);
    try std.testing.expect(after.sigma < before.sigma);
}

test "catFisherGain favors probes near 50% uncertainty boundary" {
    const d1: usize = 2;
    const ulen = math.upperLen(d1);
    const mean = [_]f64{ 0.0, 1.0 };
    var cov: [ulen]f64 = @splat(0.0);
    cov[math.upperIndex(d1, 0, 0)] = 1.0;
    cov[math.upperIndex(d1, 1, 1)] = 1.0;

    const phi = [_]f64{ 0.0 };
    const g_mid = try catFisherGain(&phi, 0.0, &mean, &cov); // p = 0.5
    const g_easy = try catFisherGain(&phi, -5.0, &mean, &cov); // p ~= 0.99
    try std.testing.expect(g_mid > g_easy * 5.0);
}
