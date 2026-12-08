const std = @import("std");

/// Hard TigerStyle upper bound for augmented IRT dimension (d + 1).
/// Covers default d = 16 (d1 = 17) up to d = 32 (d1 = 33) with stack buffers only.
pub const MAX_DIM1: usize = 33;
pub const MAX_UPPER_LEN: usize = (MAX_DIM1 * (MAX_DIM1 + 1)) / 2;
pub const PI_OVER_8: f64 = std.math.pi / 8.0;

pub const MathError = error{
    InvalidDimension,
    NonFiniteInput,
    NotPositiveDefinite,
};

pub inline fn upperLen(n: usize) usize {
    return (n * (n + 1)) / 2;
}

/// Packed row-major upper-triangular index for (row <= col) in an n x n symmetric matrix.
pub inline fn upperIndex(n: usize, row: usize, col: usize) usize {
    const r: usize = @min(row, col);
    const c: usize = @max(row, col);
    if (r == 0) return c;
    return r * n - (r * (r - 1)) / 2 + (c - r);
}

pub fn sigmoid(z: f64) f64 {
    if (!std.math.isFinite(z)) {
        if (std.math.isNan(z)) return 0.5;
        return if (z > 0.0) 1.0 else 0.0;
    }
    if (z >= 35.0) return 1.0;
    if (z <= -35.0) return 0.0;
    if (z >= 0.0) {
        const ez = @exp(-z);
        return 1.0 / (1.0 + ez);
    } else {
        const ez = @exp(z);
        return ez / (1.0 + ez);
    }
}

/// MacKay probit approximation to \int sigmoid(z) N(z | mean, variance) dz.
pub fn probitMarginal(z_mean: f64, variance: f64) f64 {
    const v = if (std.math.isFinite(variance) and variance > 0.0) variance else 0.0;
    const denom = @sqrt(1.0 + PI_OVER_8 * v);
    return sigmoid(z_mean / denom);
}

pub fn clampFinite(v: f64, lo: f64, hi: f64) f64 {
    if (!std.math.isFinite(v)) return lo;
    return @min(hi, @max(lo, v));
}

pub fn allFinite(xs: []const f64) bool {
    for (xs) |v| {
        if (!std.math.isFinite(v)) return false;
    }
    return true;
}

pub fn dot(a: []const f64, b: []const f64) f64 {
    std.debug.assert(a.len == b.len);
    var acc: f64 = 0.0;
    for (a, b) |x, y| {
        acc += x * y;
    }
    return acc;
}

/// Computes y = A * x where A is symmetric n x n stored in packed upper-triangular form.
pub fn symMatVec(n: usize, a_upper: []const f64, x: []const f64, y_out: []f64) MathError!void {
    if (n == 0 or n > MAX_DIM1) return error.InvalidDimension;
    if (a_upper.len != upperLen(n) or x.len != n or y_out.len != n) return error.InvalidDimension;

    for (0..n) |i| y_out[i] = 0.0;
    var idx: usize = 0;
    for (0..n) |r| {
        const diag = a_upper[idx];
        idx += 1;
        y_out[r] += diag * x[r];
        for (r + 1..n) |c| {
            const val = a_upper[idx];
            idx += 1;
            y_out[r] += val * x[c];
            y_out[c] += val * x[r];
        }
    }
}

/// Computes x^T * A * x for symmetric n x n packed upper-triangular A (clamped >= 0 for covariance).
pub fn symQuadForm(n: usize, a_upper: []const f64, x: []const f64) MathError!f64 {
    if (n == 0 or n > MAX_DIM1) return error.InvalidDimension;
    if (a_upper.len != upperLen(n) or x.len != n) return error.InvalidDimension;

    var acc: f64 = 0.0;
    var idx: usize = 0;
    for (0..n) |r| {
        const xr = x[r];
        acc += a_upper[idx] * xr * xr;
        idx += 1;
        for (r + 1..n) |c| {
            acc += 2.0 * a_upper[idx] * xr * x[c];
            idx += 1;
        }
    }
    if (!std.math.isFinite(acc)) return error.NonFiniteInput;
    return acc;
}

/// Computes lower-triangular Cholesky factor L (row-major dense n x n) such that A = L * L^T.
pub fn choleskyDecompose(n: usize, a_upper: []const f64, l_out: []f64) MathError!void {
    if (n == 0 or n > MAX_DIM1) return error.InvalidDimension;
    if (a_upper.len != upperLen(n) or l_out.len != n * n) return error.InvalidDimension;

    @memset(l_out, 0.0);
    for (0..n) |i| {
        for (0..i + 1) |j| {
            var sum = a_upper[upperIndex(n, j, i)];
            if (!std.math.isFinite(sum)) return error.NonFiniteInput;
            for (0..j) |k| {
                sum -= l_out[i * n + k] * l_out[j * n + k];
            }
            if (i == j) {
                if (sum <= 1e-12) return error.NotPositiveDefinite;
                l_out[i * n + j] = @sqrt(sum);
            } else {
                const denom = l_out[j * n + j];
                if (denom <= 1e-12) return error.NotPositiveDefinite;
                l_out[i * n + j] = sum / denom;
            }
        }
    }
}

/// Solves (L * L^T) * x = b given Cholesky factor L (n x n row-major).
pub fn choleskySolve(n: usize, l: []const f64, b: []const f64, x_out: []f64) MathError!void {
    if (n == 0 or n > MAX_DIM1) return error.InvalidDimension;
    if (l.len != n * n or b.len != n or x_out.len != n) return error.InvalidDimension;

    var y: [MAX_DIM1]f64 = @splat(0.0);
    // Forward substitution: L * y = b
    for (0..n) |i| {
        var sum = b[i];
        for (0..i) |k| {
            sum -= l[i * n + k] * y[k];
        }
        const diag = l[i * n + i];
        if (!std.math.isFinite(diag) or diag <= 1e-12) return error.NotPositiveDefinite;
        y[i] = sum / diag;
    }
    // Backward substitution: L^T * x = y
    var rev: usize = n;
    while (rev > 0) {
        rev -= 1;
        var sum = y[rev];
        for (rev + 1..n) |k| {
            sum -= l[k * n + rev] * x_out[k];
        }
        const diag = l[rev * n + rev];
        if (!std.math.isFinite(diag) or diag <= 1e-12) return error.NotPositiveDefinite;
        x_out[rev] = sum / diag;
    }
}

/// Computes symmetric inverse A^{-1} (packed upper-triangular) from SPD packed upper-triangular A.
pub fn choleskyInvert(n: usize, a_upper: []const f64, inv_upper_out: []f64) MathError!void {
    if (n == 0 or n > MAX_DIM1) return error.InvalidDimension;
    if (a_upper.len != upperLen(n) or inv_upper_out.len != upperLen(n)) return error.InvalidDimension;

    var l_buf: [MAX_DIM1 * MAX_DIM1]f64 = undefined;
    const l = l_buf[0 .. n * n];
    try choleskyDecompose(n, a_upper, l);

    var e_col: [MAX_DIM1]f64 = @splat(0.0);
    var sol: [MAX_DIM1]f64 = @splat(0.0);
    for (0..n) |col| {
        @memset(e_col[0..n], 0.0);
        e_col[col] = 1.0;
        try choleskySolve(n, l, e_col[0..n], sol[0..n]);
        for (0..col + 1) |row| {
            inv_upper_out[upperIndex(n, row, col)] = sol[row];
        }
    }
}

/// Enforces bounded variance floor/ceiling and positive-definiteness via gentle diagonal jitter.
pub fn sanitizeCovariance(n: usize, cov_upper: []f64, min_var: f64, max_var: f64) MathError!void {
    if (n == 0 or n > MAX_DIM1) return error.InvalidDimension;
    if (cov_upper.len != upperLen(n)) return error.InvalidDimension;
    if (!(min_var > 0.0) or !(max_var >= min_var)) return error.InvalidDimension;

    // First pass: clamp diagonals and ensure off-diagonals respect Cauchy-Schwarz.
    for (0..n) |i| {
        const di = upperIndex(n, i, i);
        cov_upper[di] = clampFinite(cov_upper[di], min_var, max_var);
    }
    for (0..n) |r| {
        const vr = cov_upper[upperIndex(n, r, r)];
        for (r + 1..n) |c| {
            const vc = cov_upper[upperIndex(n, c, c)];
            const max_abs = 0.99 * @sqrt(vr * vc);
            const idx = upperIndex(n, r, c);
            cov_upper[idx] = clampFinite(cov_upper[idx], -max_abs, max_abs);
        }
    }

    // Verify SPD via Cholesky; if borderline due to rounding, shrink off-diagonals toward diagonal.
    var l_buf: [MAX_DIM1 * MAX_DIM1]f64 = undefined;
    var attempts: usize = 0;
    while (attempts < 8) : (attempts += 1) {
        if (choleskyDecompose(n, cov_upper, l_buf[0 .. n * n])) |_| {
            return;
        } else |_| {
            for (0..n) |r| {
                for (r + 1..n) |c| {
                    cov_upper[upperIndex(n, r, c)] *= 0.5;
                }
            }
        }
    }
    // Final guaranteed SPD fallback: keep clamped diagonal only.
    for (0..n) |r| {
        for (r + 1..n) |c| {
            cov_upper[upperIndex(n, r, c)] = 0.0;
        }
    }
}

test "cholesky invert recovers identity for 4x4 SPD matrix" {
    const n: usize = 4;
    // Construct SPD A = B * B^T + I
    const a_upper = [_]f64{
        4.0, 1.0, 0.5, -0.2,
        3.0, 0.8, 0.3,
        2.5, -0.4,
        2.0,
    };
    var inv: [upperLen(n)]f64 = undefined;
    try choleskyInvert(n, &a_upper, &inv);

    // Check A * A^{-1} == I
    for (0..n) |i| {
        for (0..n) |j| {
            var s: f64 = 0.0;
            for (0..n) |k| {
                s += a_upper[upperIndex(n, i, k)] * inv[upperIndex(n, k, j)];
            }
            const expected: f64 = if (i == j) 1.0 else 0.0;
            try std.testing.expectApproxEqAbs(expected, s, 1e-11);
        }
    }
}

test "sigmoid and probitMarginal invariants" {
    try std.testing.expectApproxEqAbs(0.5, sigmoid(0.0), 1e-12);
    try std.testing.expectApproxEqAbs(1.0, sigmoid(100.0), 1e-12);
    try std.testing.expectApproxEqAbs(0.0, sigmoid(-100.0), 1e-12);
    // Larger variance pulls probit marginal closer to 0.5
    const p_tight = probitMarginal(2.0, 0.01);
    const p_wide = probitMarginal(2.0, 4.0);
    try std.testing.expect(p_tight > p_wide);
    try std.testing.expect(p_wide > 0.5);
}
