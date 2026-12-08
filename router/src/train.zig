//! Phase 1 expanded Zig 0.17.1 trainer & zero-leakage feasibility evaluator.
//! Evaluates the exact `router_core` (math, FNV-1a signed hashing, IRT, Laplace MAP,
//! D-optimal CAT) across three public multi-lab agent benchmarks (22,667 outcomes, 10 labs):
//!   1. SWE-bench (Multilingual + Verified, mini-SWE-agent v2, USD cost + turns)
//!   2. Terminal-Bench 2.0 (Terminus2/Mux/Forge, 3-class clean/honest/silent outcomes)
//!   3. Multi-SWE-bench (Rust/C/C++/TS/JS/Go/Java, MopenHands, 3-class outcomes + E/M/H tiers)

const std = @import("std");
const Io = std.Io;
const core = @import("router_core");
const math = core.math;
const hash = core.hash;
const irt = core.irt;

const N_STRUCT: usize = 25;
const N_BUCKETS: usize = 2048;
const LATENT_D: usize = 4;
const D1: usize = LATENT_D + 1;
const ULEN: usize = math.upperLen(D1);
const N_FOLDS: usize = 5;

const PRIOR_ALPHA_VAR: f64 = 2.25;
const PRIOR_AXIS_VAR: f64 = 0.12;

const TaskRow = struct {
    instance_id: []const u8,
    split: []const u8,
    repo: []const u8,
    language: []const u8,
    category: []const u8 = "",
    difficulty_label: []const u8 = "",
    problem_statement: []const u8,
};

const OutcomeRow = struct {
    instance_id: []const u8,
    split: []const u8,
    scaffold: []const u8 = "mini-swe-agent",
    lab: []const u8,
    model_id: []const u8,
    resolved: bool,
    outcome: []const u8 = "",
    api_calls: f64 = 0,
    cost_usd: f64 = 0,
};

const SparseEntry = struct {
    idx: u16,
    val: f32,
};

const Task = struct {
    id: []const u8,
    family: []const u8,
    family_idx: usize,
    repo: []const u8,
    lang: []const u8,
    diff_label: []const u8,
    fold: usize,
    raw_struct: [N_STRUCT]f64,
    buckets: [N_BUCKETS]f32,
    sparse: []const SparseEntry,
};

const ArmMeta = struct {
    key: []const u8,
    lab: []const u8,
    model_id: []const u8,
    scaffold: []const u8,
};

const OutcomeKind = enum {
    clean_pass,
    honest_fail,
    silent_flaw,
    unknown_fail,
};

const Obs = struct {
    task_idx: usize,
    arm_idx: usize,
    scaffold_idx: usize,
    resolved: f64,
    kind: OutcomeKind,
    cost_usd: f64,
    api_calls: f64,
};

fn containsAnyCi(haystack: []const u8, needles: []const []const u8) f64 {
    for (needles) |needle| {
        if (needle.len == 0 or needle.len > haystack.len) continue;
        var i: usize = 0;
        const limit = haystack.len - needle.len + 1;
        while (i < limit) : (i += 1) {
            var matched = true;
            for (0..needle.len) |j| {
                const c = haystack[i + j];
                const lc = if (c >= 'A' and c <= 'Z') c + 32 else c;
                if (lc != needle[j]) {
                    matched = false;
                    break;
                }
            }
            if (matched) return 1.0;
        }
    }
    return 0.0;
}

/// Strictly pre-launch features ONLY (never touches split/benchmark name, repo name, or solution).
fn extractStructuredFeatures(text: []const u8, lang: []const u8) [N_STRUCT]f64 {
    var f: [N_STRUCT]f64 = @splat(0.0);
    const capped = if (text.len > hash.MAX_BRIEF_BYTES) text[0..hash.MAX_BRIEF_BYTES] else text;

    var lines: usize = 1;
    var backticks: usize = 0;
    var path_tokens: usize = 0;
    var digit_tokens: usize = 0;
    var i: usize = 0;
    while (i < capped.len) : (i += 1) {
        const ch = capped[i];
        if (ch == '\n') lines += 1;
        if (ch >= '0' and ch <= '9') digit_tokens += 1;
        if (i + 2 < capped.len and ch == '`' and capped[i + 1] == '`' and capped[i + 2] == '`') {
            backticks += 1;
            i += 2;
        }
        if (ch == '/' and i > 0 and i + 1 < capped.len) {
            const prev = capped[i - 1];
            const next = capped[i + 1];
            if (((prev >= 'a' and prev <= 'z') or (prev >= 'A' and prev <= 'Z') or prev == '.' or prev == '_') and
                ((next >= 'a' and next <= 'z') or (next >= 'A' and next <= 'Z') or next == '_'))
            {
                path_tokens += 1;
            }
        }
    }

    f[0] = @log(1.0 + @as(f64, @floatFromInt(capped.len)));
    f[1] = @log(1.0 + @as(f64, @floatFromInt(lines)));
    f[2] = @log(1.0 + @as(f64, @floatFromInt(backticks / 2)));
    f[3] = @log(1.0 + @as(f64, @floatFromInt(@min(path_tokens, 64))));
    f[4] = @as(f64, @floatFromInt(digit_tokens)) / @max(1.0, @as(f64, @floatFromInt(capped.len)));
    f[5] = containsAnyCi(capped, &.{ "traceback", "exception", "panic", "segfault", "assertion", "error:" });
    f[6] = containsAnyCi(capped, &.{ "reproduce", "pytest", "cargo test", "unittest", "expected", "actual", "assert " });
    f[7] = containsAnyCi(capped, &.{ "docker", "bash", "shell", "chmod", "curl", "ssh", "nginx", "git ", "compile", "cmake", "makefile" });
    f[8] = containsAnyCi(capped, &.{ "unsafe", "memory", "pointer", "leak", "lifetime", "borrow", "alloc", "overflow", "buffer" });
    f[9] = containsAnyCi(capped, &.{ "thread", "async", "mutex", "lock", "deadlock", "race", "concurrent", "parallel", "timeout", "signal" });
    f[10] = containsAnyCi(capped, &.{ "parser", "parse", "ast", "generic", "template", "syntax", "compiler", "macro", "schema", "typeerror" });
    f[11] = containsAnyCi(capped, &.{ "performance", "slow", "quadratic", "algorithm", "complexity", "cache", "optimize", "benchmark", "eigen", "matrix", "torch", "tensor" });
    f[12] = containsAnyCi(capped, &.{ "unicode", "utf-8", "utf8", "regex", "escape", "encoding", "timezone", "locale" });
    f[13] = containsAnyCi(capped, &.{ "crypto", "cipher", "password", "vulnerability", "exploit", "sanitize", "inject", "auth", "certificate" });

    // Language one-hot (14..24)
    if (std.mem.eql(u8, lang, "rust")) f[14] = 1.0
    else if (std.mem.eql(u8, lang, "c")) f[15] = 1.0
    else if (std.mem.eql(u8, lang, "cpp")) f[16] = 1.0
    else if (std.mem.eql(u8, lang, "typescript")) f[17] = 1.0
    else if (std.mem.eql(u8, lang, "javascript")) f[18] = 1.0
    else if (std.mem.eql(u8, lang, "python")) f[19] = 1.0
    else if (std.mem.eql(u8, lang, "go")) f[20] = 1.0
    else if (std.mem.eql(u8, lang, "java")) f[21] = 1.0
    else if (std.mem.eql(u8, lang, "php")) f[22] = 1.0
    else if (std.mem.eql(u8, lang, "ruby")) f[23] = 1.0
    else if (std.mem.eql(u8, lang, "shell")) f[24] = 1.0;

    return f;
}

const Encoder = struct {
    struct_mean: [N_STRUCT]f64,
    struct_std: [N_STRUCT]f64,
    b_bias: f64,
    w_b_struct: [N_STRUCT]f64,
    w_b_text: [N_BUCKETS]f64,
    w_phi_struct: [LATENT_D * N_STRUCT]f64,
    w_phi_text: [LATENT_D * N_BUCKETS]f64,
    w_phi_text_i8: [LATENT_D * N_BUCKETS]i8,
    phi_text_scales: [LATENT_D]f64,
    w_b_text_i8: [N_BUCKETS]i8,
    b_text_scale: f64,

    fn initZero() Encoder {
        return .{
            .struct_mean = @splat(0.0),
            .struct_std = @splat(1.0),
            .b_bias = 0.0,
            .w_b_struct = @splat(0.0),
            .w_b_text = @splat(0.0),
            .w_phi_struct = @splat(0.0),
            .w_phi_text = @splat(0.0),
            .w_phi_text_i8 = @splat(0),
            .phi_text_scales = @splat(0.0),
            .w_b_text_i8 = @splat(0),
            .b_text_scale = 0.0,
        };
    }

    fn standardize(self: *const Encoder, raw: *const [N_STRUCT]f64) [N_STRUCT]f64 {
        var out: [N_STRUCT]f64 = undefined;
        for (0..N_STRUCT) |j| {
            out[j] = math.clampFinite((raw[j] - self.struct_mean[j]) / self.struct_std[j], -5.0, 5.0);
        }
        return out;
    }

    fn quantizeInt8(self: *Encoder) void {
        var max_b: f64 = 0.0;
        for (self.w_b_text) |v| max_b = @max(max_b, @abs(v));
        if (max_b > 1e-9) {
            self.b_text_scale = max_b / 127.0;
            for (0..N_BUCKETS) |b| {
                const q = @round(self.w_b_text[b] / self.b_text_scale);
                self.w_b_text_i8[b] = @intFromFloat(@min(127.0, @max(-127.0, q)));
            }
        } else {
            self.b_text_scale = 0.0;
            @memset(&self.w_b_text_i8, 0);
        }
        for (0..LATENT_D) |k| {
            const off = k * N_BUCKETS;
            var max_v: f64 = 0.0;
            for (0..N_BUCKETS) |b| max_v = @max(max_v, @abs(self.w_phi_text[off + b]));
            if (max_v > 1e-9) {
                self.phi_text_scales[k] = max_v / 127.0;
                for (0..N_BUCKETS) |b| {
                    const q = @round(self.w_phi_text[off + b] / self.phi_text_scales[k]);
                    self.w_phi_text_i8[off + b] = @intFromFloat(@min(127.0, @max(-127.0, q)));
                }
            } else {
                self.phi_text_scales[k] = 0.0;
                @memset(self.w_phi_text_i8[off .. off + N_BUCKETS], 0);
            }
        }
    }

    fn difficultyFloat(self: *const Encoder, task: *const Task) f64 {
        const xs = self.standardize(&task.raw_struct);
        var b = self.b_bias;
        for (0..N_STRUCT) |j| b += self.w_b_struct[j] * xs[j];
        for (task.sparse) |sp| b += self.w_b_text[sp.idx] * @as(f64, @floatCast(sp.val));
        return math.clampFinite(b, -6.0, 6.0);
    }

    fn difficultyInt8(self: *const Encoder, task: *const Task) f64 {
        const xs = self.standardize(&task.raw_struct);
        var b = self.b_bias;
        for (0..N_STRUCT) |j| b += self.w_b_struct[j] * xs[j];
        if (self.b_text_scale != 0.0) {
            var acc: f64 = 0.0;
            for (task.sparse) |sp| acc += @as(f64, @floatCast(sp.val)) * @as(f64, @floatFromInt(self.w_b_text_i8[sp.idx]));
            b += self.b_text_scale * acc;
        }
        return math.clampFinite(b, -6.0, 6.0);
    }

    fn phiInt8(self: *const Encoder, task: *const Task) [LATENT_D]f64 {
        const xs = self.standardize(&task.raw_struct);
        var phi: [LATENT_D]f64 = undefined;
        const ok = hash.projectPhi(&xs, &self.w_phi_struct, &task.buckets, &self.w_phi_text_i8, &self.phi_text_scales, &phi);
        std.debug.assert(ok);
        return phi;
    }
};

const ArmPosterior = struct {
    mean: [D1]f64,
    cov: [ULEN]f64,
    avg_log_cost: f64,
    obs_count: usize,
};

fn neutralPriorMean() [D1]f64 {
    return @splat(0.0);
}

fn neutralPriorCov(alpha_var: f64, axis_var: f64) [ULEN]f64 {
    var cov: [ULEN]f64 = @splat(0.0);
    cov[math.upperIndex(D1, 0, 0)] = alpha_var;
    for (1..D1) |i| cov[math.upperIndex(D1, i, i)] = axis_var;
    return cov;
}

const TrainConfig = struct {
    use_struct: bool = true,
    use_text: bool = true,
    use_mirt: bool = true,
    deconfound_scaffold: bool = false,
    equate_families: bool = false,
    reg_b_struct: f64 = 0.03,
    reg_b_text: f64 = 0.15,
    reg_phi_struct: f64 = 0.08,
    reg_phi_text: f64 = 0.30,
};

fn trainEncoderAndArms(
    allocator: std.mem.Allocator,
    tasks: []const Task,
    train_task_mask: []const bool,
    train_obs: []const Obs,
    n_arms: usize,
    n_scaffolds: usize,
    cfg: TrainConfig,
    encoder_out: *Encoder,
    arms_out: []ArmPosterior,
) !void {
    encoder_out.* = Encoder.initZero();

    var n_train_tasks: f64 = 0.0;
    for (tasks, 0..) |*t, ti| {
        if (!train_task_mask[ti]) continue;
        n_train_tasks += 1.0;
        for (0..N_STRUCT) |j| encoder_out.struct_mean[j] += t.raw_struct[j];
    }
    if (n_train_tasks > 0.0) {
        for (0..N_STRUCT) |j| encoder_out.struct_mean[j] /= n_train_tasks;
        var var_acc: [N_STRUCT]f64 = @splat(0.0);
        for (tasks, 0..) |*t, ti| {
            if (!train_task_mask[ti]) continue;
            for (0..N_STRUCT) |j| {
                const d = t.raw_struct[j] - encoder_out.struct_mean[j];
                var_acc[j] += d * d;
            }
        }
        for (0..N_STRUCT) |j| {
            const s = @sqrt(var_acc[j] / @max(1.0, n_train_tasks));
            encoder_out.struct_std[j] = if (s > 1e-4) s else 1.0;
        }
    }

    const x_std = try allocator.alloc([N_STRUCT]f64, tasks.len);
    defer allocator.free(x_std);
    for (tasks, 0..) |*t, ti| x_std[ti] = encoder_out.standardize(&t.raw_struct);

    const alphas = try allocator.alloc(f64, n_arms);
    defer allocator.free(alphas);
    @memset(alphas, 0.0);

    const scaf_off = try allocator.alloc(f64, @max(1, n_scaffolds));
    defer allocator.free(scaf_off);
    @memset(scaf_off, 0.0);

    var fam_off: [4]f64 = @splat(0.0);
    var g_fam: [4]f64 = @splat(0.0);

    const b_task = try allocator.alloc(f64, tasks.len);
    defer allocator.free(b_task);
    const g_b_task = try allocator.alloc(f64, tasks.len);
    defer allocator.free(g_b_task);

    const reg_alpha: f64 = 5e-4;
    const inv_n = 1.0 / @max(1.0, @as(f64, @floatFromInt(train_obs.len)));

    var g_b_struct: [N_STRUCT]f64 = undefined;
    var g_b_text: [N_BUCKETS]f64 = undefined;
    const g_alpha = try allocator.alloc(f64, n_arms);
    defer allocator.free(g_alpha);
    const g_scaf = try allocator.alloc(f64, @max(1, n_scaffolds));
    defer allocator.free(g_scaf);

    for (0..120) |epoch| {
        const lr: f64 = 0.65 / (1.0 + 0.012 * @as(f64, @floatFromInt(epoch)));
        var g_bias: f64 = 0.0;
        @memset(&g_b_struct, 0.0);
        @memset(&g_b_text, 0.0);
        @memset(g_alpha, 0.0);
        @memset(g_scaf, 0.0);
        @memset(&g_fam, 0.0);
        @memset(g_b_task, 0.0);

        for (tasks, 0..) |*t, ti| {
            if (!train_task_mask[ti]) continue;
            const xs = &x_std[ti];
            var b = encoder_out.b_bias;
            if (cfg.use_struct) {
                for (0..N_STRUCT) |j| b += encoder_out.w_b_struct[j] * xs[j];
            }
            if (cfg.use_text) {
                for (t.sparse) |sp| b += encoder_out.w_b_text[sp.idx] * @as(f64, @floatCast(sp.val));
            }
            b_task[ti] = b;
        }

        for (train_obs) |o| {
            const sc = if (cfg.deconfound_scaffold) scaf_off[o.scaffold_idx] else 0.0;
            const fm = if (cfg.equate_families) fam_off[tasks[o.task_idx].family_idx] else 0.0;
            const p = math.sigmoid(alphas[o.arm_idx] + sc + fm - b_task[o.task_idx]);
            const r = p - o.resolved;
            g_alpha[o.arm_idx] += r;
            if (cfg.deconfound_scaffold) g_scaf[o.scaffold_idx] += r;
            if (cfg.equate_families) g_fam[tasks[o.task_idx].family_idx] += r;
            g_b_task[o.task_idx] -= r;
        }

        for (tasks, 0..) |*t, ti| {
            if (!train_task_mask[ti]) continue;
            const gb = g_b_task[ti];
            if (gb == 0.0) continue;
            const xs = &x_std[ti];
            g_bias += gb;
            if (cfg.use_struct) {
                for (0..N_STRUCT) |j| g_b_struct[j] += gb * xs[j];
            }
            if (cfg.use_text) {
                for (t.sparse) |sp| g_b_text[sp.idx] += gb * @as(f64, @floatCast(sp.val));
            }
        }

        encoder_out.b_bias -= lr * (g_bias * inv_n);
        if (cfg.use_struct) {
            for (0..N_STRUCT) |j| {
                encoder_out.w_b_struct[j] -= lr * (g_b_struct[j] * inv_n + cfg.reg_b_struct * encoder_out.w_b_struct[j]);
            }
        }
        if (cfg.use_text) {
            for (0..N_BUCKETS) |bi| {
                encoder_out.w_b_text[bi] -= lr * (g_b_text[bi] * inv_n + cfg.reg_b_text * encoder_out.w_b_text[bi]);
            }
        }
        var alpha_sum: f64 = 0.0;
        for (0..n_arms) |a| {
            alphas[a] -= lr * 8.0 * (g_alpha[a] * inv_n + reg_alpha * alphas[a]);
            alpha_sum += alphas[a];
        }
        if (n_arms > 0) {
            const mean_a = alpha_sum / @as(f64, @floatFromInt(n_arms));
            for (0..n_arms) |a| alphas[a] -= mean_a;
            encoder_out.b_bias -= mean_a;
        }
        if (cfg.deconfound_scaffold and n_scaffolds > 1) {
            var s_sum: f64 = 0.0;
            for (0..n_scaffolds) |s| {
                scaf_off[s] -= lr * 4.0 * (g_scaf[s] * inv_n + 0.01 * scaf_off[s]);
                s_sum += scaf_off[s];
            }
            const mean_s = s_sum / @as(f64, @floatFromInt(n_scaffolds));
            for (0..n_scaffolds) |s| scaf_off[s] -= mean_s;
        }
        if (cfg.equate_families) {
            var f_sum: f64 = 0.0;
            for (0..4) |fi| {
                fam_off[fi] -= lr * 6.0 * (g_fam[fi] * inv_n + 1e-3 * fam_off[fi]);
                f_sum += fam_off[fi];
            }
            const mean_f = f_sum / 4.0;
            for (0..4) |fi| fam_off[fi] -= mean_f;
        }
    }

    if (cfg.use_mirt and (cfg.use_struct or cfg.use_text)) {
        for (0..LATENT_D) |k| {
            for (0..N_STRUCT) |j| {
                const h = hash.fnv1a32(&.{ @intCast(k + 17), @intCast(j + 53), 0xA5 });
                const u: f64 = (@as(f64, @floatFromInt(h & 0xFFFF)) / 65535.0) - 0.5;
                encoder_out.w_phi_struct[k * N_STRUCT + j] = if (cfg.use_struct) u * 0.15 else 0.0;
            }
        }
        const theta = try allocator.alloc([LATENT_D]f64, n_arms);
        defer allocator.free(theta);
        for (0..n_arms) |a| {
            for (0..LATENT_D) |k| {
                const h = hash.fnv1a32(&.{ @intCast(a + 7), @intCast(k + 31), 0x5C });
                const u: f64 = (@as(f64, @floatFromInt(h & 0xFFFF)) / 65535.0) - 0.5;
                theta[a][k] = u * 0.25;
            }
        }

        const b_cache = try allocator.alloc(f64, tasks.len);
        defer allocator.free(b_cache);
        for (tasks, 0..) |*t, ti| b_cache[ti] = encoder_out.difficultyFloat(t);

        const phi_task = try allocator.alloc([LATENT_D]f64, tasks.len);
        defer allocator.free(phi_task);
        const g_phi_task = try allocator.alloc([LATENT_D]f64, tasks.len);
        defer allocator.free(g_phi_task);

        var g_phi_s: [LATENT_D * N_STRUCT]f64 = undefined;
        var g_phi_t: [LATENT_D * N_BUCKETS]f64 = undefined;
        const g_theta = try allocator.alloc([LATENT_D]f64, n_arms);
        defer allocator.free(g_theta);

        for (0..55) |epoch| {
            const lr: f64 = 0.5 / (1.0 + 0.02 * @as(f64, @floatFromInt(epoch)));
            @memset(&g_phi_s, 0.0);
            @memset(&g_phi_t, 0.0);
            for (0..n_arms) |a| g_theta[a] = @splat(0.0);
            for (0..tasks.len) |ti| g_phi_task[ti] = @splat(0.0);

            for (tasks, 0..) |*t, ti| {
                if (!train_task_mask[ti]) continue;
                const xs = &x_std[ti];
                for (0..LATENT_D) |k| {
                    var acc: f64 = 0.0;
                    if (cfg.use_struct) {
                        const s_off = k * N_STRUCT;
                        for (0..N_STRUCT) |j| acc += encoder_out.w_phi_struct[s_off + j] * xs[j];
                    }
                    if (cfg.use_text) {
                        const t_off = k * N_BUCKETS;
                        for (t.sparse) |sp| acc += encoder_out.w_phi_text[t_off + sp.idx] * @as(f64, @floatCast(sp.val));
                    }
                    phi_task[ti][k] = @min(4.0, @max(-4.0, acc));
                }
            }

            for (train_obs) |o| {
                const phi = &phi_task[o.task_idx];
                const sc = if (cfg.deconfound_scaffold) scaf_off[o.scaffold_idx] else 0.0;
                var z = alphas[o.arm_idx] + sc - b_cache[o.task_idx];
                for (0..LATENT_D) |k| z += phi[k] * theta[o.arm_idx][k];
                const r = math.sigmoid(z) - o.resolved;
                for (0..LATENT_D) |k| {
                    g_theta[o.arm_idx][k] += r * phi[k];
                    g_phi_task[o.task_idx][k] += r * theta[o.arm_idx][k];
                }
            }

            for (tasks, 0..) |*t, ti| {
                if (!train_task_mask[ti]) continue;
                const xs = &x_std[ti];
                for (0..LATENT_D) |k| {
                    const gk = g_phi_task[ti][k];
                    if (gk == 0.0) continue;
                    if (cfg.use_struct) {
                        const s_off = k * N_STRUCT;
                        for (0..N_STRUCT) |j| g_phi_s[s_off + j] += gk * xs[j];
                    }
                    if (cfg.use_text) {
                        const t_off = k * N_BUCKETS;
                        for (t.sparse) |sp| g_phi_t[t_off + sp.idx] += gk * @as(f64, @floatCast(sp.val));
                    }
                }
            }

            if (cfg.use_struct) {
                for (0..LATENT_D * N_STRUCT) |idx| {
                    encoder_out.w_phi_struct[idx] -= lr * (g_phi_s[idx] * inv_n + cfg.reg_phi_struct * encoder_out.w_phi_struct[idx]);
                }
            }
            if (cfg.use_text) {
                for (0..LATENT_D * N_BUCKETS) |idx| {
                    encoder_out.w_phi_text[idx] -= lr * (g_phi_t[idx] * inv_n + cfg.reg_phi_text * encoder_out.w_phi_text[idx]);
                }
            }
            for (0..n_arms) |a| {
                for (0..LATENT_D) |k| {
                    theta[a][k] -= lr * 6.0 * (g_theta[a][k] * inv_n + 0.08 * theta[a][k]);
                }
            }
        }
    }

    encoder_out.quantizeInt8();

    const prior_m = neutralPriorMean();
    const prior_c = neutralPriorCov(PRIOR_ALPHA_VAR, PRIOR_AXIS_VAR);

    const task_phis = try allocator.alloc([LATENT_D]f64, tasks.len);
    defer allocator.free(task_phis);
    const task_diffs = try allocator.alloc(f64, tasks.len);
    defer allocator.free(task_diffs);
    for (tasks, 0..) |*t, ti| {
        task_phis[ti] = encoder_out.phiInt8(t);
        task_diffs[ti] = encoder_out.difficultyInt8(t);
    }

    for (0..n_arms) |a| {
        arms_out[a] = .{
            .mean = prior_m,
            .cov = prior_c,
            .avg_log_cost = @log(0.25),
            .obs_count = 0,
        };
        var count: usize = 0;
        var sum_log_cost: f64 = 0.0;
        for (train_obs) |o| {
            if (o.arm_idx != a) continue;
            count += 1;
            sum_log_cost += @log(@max(0.005, o.cost_usd));
        }
        if (count == 0) continue;
        arms_out[a].obs_count = count;
        arms_out[a].avg_log_cost = sum_log_cost / @as(f64, @floatFromInt(count));
        try fitLargeArmMap(train_obs, a, task_phis, task_diffs, &prior_m, &prior_c, &arms_out[a].mean, &arms_out[a].cov);
    }
}

fn fitLargeArmMap(
    obs: []const Obs,
    arm_idx: usize,
    task_phis: []const [LATENT_D]f64,
    task_diffs: []const f64,
    prior_mean: *const [D1]f64,
    prior_cov: *const [ULEN]f64,
    mean_out: *[D1]f64,
    cov_out: *[ULEN]f64,
) !void {
    var p0: [ULEN]f64 = undefined;
    try math.choleskyInvert(D1, prior_cov, &p0);

    var theta: [D1]f64 = prior_mean.*;
    var grad: [D1]f64 = undefined;
    var diff_vec: [D1]f64 = undefined;
    var p0_diff: [D1]f64 = undefined;
    var step: [D1]f64 = undefined;
    var hess: [ULEN]f64 = undefined;
    var chol: [D1 * D1]f64 = undefined;

    for (0..irt.MAX_NEWTON_ITERS) |_| {
        for (0..D1) |i| diff_vec[i] = theta[i] - prior_mean[i];
        try math.symMatVec(D1, &p0, &diff_vec, &p0_diff);
        grad = p0_diff;
        hess = p0;

        for (obs) |o| {
            if (o.arm_idx != arm_idx) continue;
            var phi1: [D1]f64 = undefined;
            phi1[0] = 1.0;
            @memcpy(phi1[1..D1], &task_phis[o.task_idx]);
            const p = math.sigmoid(math.dot(&phi1, &theta) - task_diffs[o.task_idx]);
            const r = p - o.resolved;
            const w = @max(1e-6, p * (1.0 - p));
            for (0..D1) |i| grad[i] += r * phi1[i];
            var idx: usize = 0;
            for (0..D1) |row| {
                const wr = w * phi1[row];
                for (row..D1) |col| {
                    hess[idx] += wr * phi1[col];
                    idx += 1;
                }
            }
        }

        try math.choleskyDecompose(D1, &hess, &chol);
        try math.choleskySolve(D1, &chol, &grad, &step);
        var max_step: f64 = 0.0;
        for (0..D1) |i| max_step = @max(max_step, @abs(step[i]));
        const damp: f64 = if (max_step > 2.0) 2.0 / max_step else 1.0;
        for (0..D1) |i| theta[i] = math.clampFinite(theta[i] - damp * step[i], -12.0, 12.0);
        if (max_step < 1e-7) break;
    }

    hess = p0;
    for (obs) |o| {
        if (o.arm_idx != arm_idx) continue;
        var phi1: [D1]f64 = undefined;
        phi1[0] = 1.0;
        @memcpy(phi1[1..D1], &task_phis[o.task_idx]);
        const p = math.sigmoid(math.dot(&phi1, &theta) - task_diffs[o.task_idx]);
        const w = @max(1e-6, p * (1.0 - p));
        var idx: usize = 0;
        for (0..D1) |row| {
            const wr = w * phi1[row];
            for (row..D1) |col| {
                hess[idx] += wr * phi1[col];
                idx += 1;
            }
        }
    }
    mean_out.* = theta;
    try math.choleskyInvert(D1, &hess, cov_out);
    try math.sanitizeCovariance(D1, cov_out, 0.02, 4.0);
}

const Pair = struct { score: f64, label: f64 };

fn computeRocAuc(allocator: std.mem.Allocator, scores: []const f64, labels: []const f64) !f64 {
    const n = scores.len;
    if (n == 0) return 0.5;
    const pairs = try allocator.alloc(Pair, n);
    defer allocator.free(pairs);
    var pos_total: f64 = 0.0;
    var neg_total: f64 = 0.0;
    for (0..n) |i| {
        pairs[i] = .{ .score = scores[i], .label = labels[i] };
        if (labels[i] >= 0.5) pos_total += 1.0 else neg_total += 1.0;
    }
    if (pos_total == 0.0 or neg_total == 0.0) return 0.5;

    std.mem.sort(Pair, pairs, {}, struct {
        fn less(_: void, a: Pair, b: Pair) bool {
            return a.score > b.score;
        }
    }.less);

    var tp: f64 = 0.0;
    var fp: f64 = 0.0;
    var prev_tp: f64 = 0.0;
    var prev_fp: f64 = 0.0;
    var auc: f64 = 0.0;

    var i: usize = 0;
    while (i < n) {
        var j = i;
        while (j < n and pairs[j].score == pairs[i].score) : (j += 1) {
            if (pairs[j].label >= 0.5) tp += 1.0 else fp += 1.0;
        }
        auc += (fp - prev_fp) * (tp + prev_tp) * 0.5;
        prev_tp = tp;
        prev_fp = fp;
        i = j;
    }
    return auc / (pos_total * neg_total);
}

fn computeEce(scores: []const f64, labels: []const f64) f64 {
    const BINS: usize = 10;
    var bin_n: [BINS]f64 = @splat(0.0);
    var bin_p: [BINS]f64 = @splat(0.0);
    var bin_y: [BINS]f64 = @splat(0.0);
    for (scores, labels) |p, y| {
        const idx: usize = @min(BINS - 1, @as(usize, @intFromFloat(@max(0.0, p) * @as(f64, BINS))));
        bin_n[idx] += 1.0;
        bin_p[idx] += p;
        bin_y[idx] += y;
    }
    const n = @max(1.0, @as(f64, @floatFromInt(scores.len)));
    var ece: f64 = 0.0;
    for (0..BINS) |b| {
        if (bin_n[b] > 0.0) ece += (bin_n[b] / n) * @abs((bin_p[b] - bin_y[b]) / bin_n[b]);
    }
    return ece;
}

fn runAdaptiveCat(
    allocator: std.mem.Allocator,
    candidate_obs: []const Obs,
    task_phis: []const [LATENT_D]f64,
    task_diffs: []const f64,
    max_probes: usize,
) !ArmPosterior {
    const prior_m = neutralPriorMean();
    const prior_c = neutralPriorCov(PRIOR_ALPHA_VAR, PRIOR_AXIS_VAR);
    var post = ArmPosterior{ .mean = prior_m, .cov = prior_c, .avg_log_cost = @log(0.25), .obs_count = 0 };
    if (max_probes == 0 or candidate_obs.len == 0) return post;

    const k_cap = @min(max_probes, @min(candidate_obs.len, irt.MAX_CALIBRATION_OBS));
    const used = try allocator.alloc(bool, candidate_obs.len);
    defer allocator.free(used);
    @memset(used, false);

    var sel_phis: [irt.MAX_CALIBRATION_OBS * LATENT_D]f64 = undefined;
    var sel_diffs: [irt.MAX_CALIBRATION_OBS]f64 = undefined;
    var sel_ys: [irt.MAX_CALIBRATION_OBS]f64 = undefined;

    for (0..k_cap) |step| {
        var best_idx: usize = 0;
        var best_gain: f64 = -1.0;
        for (candidate_obs, 0..) |o, ci| {
            if (used[ci]) continue;
            const g = try irt.catFisherGain(&task_phis[o.task_idx], task_diffs[o.task_idx], &post.mean, &post.cov);
            if (g > best_gain) {
                best_gain = g;
                best_idx = ci;
            }
        }
        used[best_idx] = true;
        const chosen = candidate_obs[best_idx];
        @memcpy(sel_phis[step * LATENT_D .. (step + 1) * LATENT_D], &task_phis[chosen.task_idx]);
        sel_diffs[step] = task_diffs[chosen.task_idx];
        sel_ys[step] = chosen.resolved;

        const n_so_far = step + 1;
        try irt.fitArmMapLaplace(
            sel_phis[0 .. n_so_far * LATENT_D],
            sel_diffs[0..n_so_far],
            sel_ys[0..n_so_far],
            LATENT_D,
            &prior_m,
            &prior_c,
            &post.mean,
            &post.cov,
            0.02,
            4.0,
        );
        post.obs_count = n_so_far;
    }
    return post;
}

const LoadedSuite = struct {
    tasks: []Task,
    arms: []ArmMeta,
    obs: []Obs,
    n_scaffolds: usize,
};

fn loadFiles(
    arena: std.mem.Allocator,
    io: Io,
    task_files: []const []const u8,
    outcome_files: []const []const u8,
) !LoadedSuite {
    var tasks_list: std.ArrayList(Task) = .empty;
    var task_id_to_idx: std.StringHashMapUnmanaged(usize) = .empty;

    for (task_files) |tf| {
        const bytes = try Io.Dir.cwd().readFileAlloc(io, tf, arena, .limited(128 * 1024 * 1024));
        var it = std.mem.splitScalar(u8, bytes, '\n');
        while (it.next()) |raw| {
            const line = std.mem.trim(u8, raw, " \t\r");
            if (line.len == 0) continue;
            const parsed = try std.json.parseFromSlice(TaskRow, arena, line, .{ .ignore_unknown_fields = true });
            const row = parsed.value;
            if (task_id_to_idx.contains(row.instance_id)) continue;

            var buckets: [N_BUCKETS]f32 = undefined;
            _ = hash.hashBriefText(row.problem_statement, &buckets);
            var sp_list: std.ArrayList(SparseEntry) = .empty;
            for (buckets, 0..) |bv, bi| {
                if (bv != 0.0) try sp_list.append(arena, .{ .idx = @intCast(bi), .val = bv });
            }
            const fold: usize = @intCast(hash.fnv1a32(row.repo) % N_FOLDS);
            const fam_idx: usize = if (std.mem.eql(u8, row.split, "verified"))
                0
            else if (std.mem.eql(u8, row.split, "multilingual"))
                1
            else if (std.mem.eql(u8, row.split, "terminal_bench_2"))
                2
            else
                3;
            const idx = tasks_list.items.len;
            try tasks_list.append(arena, .{
                .id = row.instance_id,
                .family = row.split,
                .family_idx = fam_idx,
                .repo = row.repo,
                .lang = row.language,
                .diff_label = row.difficulty_label,
                .fold = fold,
                .raw_struct = extractStructuredFeatures(row.problem_statement, row.language),
                .buckets = buckets,
                .sparse = sp_list.items,
            });
            try task_id_to_idx.put(arena, row.instance_id, idx);
        }
    }

    var arms_list: std.ArrayList(ArmMeta) = .empty;
    var arm_map: std.StringHashMapUnmanaged(usize) = .empty;
    var scaf_map: std.StringHashMapUnmanaged(usize) = .empty;
    var obs_list: std.ArrayList(Obs) = .empty;

    for (outcome_files) |of| {
        const bytes = try Io.Dir.cwd().readFileAlloc(io, of, arena, .limited(128 * 1024 * 1024));
        var it = std.mem.splitScalar(u8, bytes, '\n');
        while (it.next()) |raw| {
            const line = std.mem.trim(u8, raw, " \t\r");
            if (line.len == 0) continue;
            const parsed = try std.json.parseFromSlice(OutcomeRow, arena, line, .{ .ignore_unknown_fields = true });
            const row = parsed.value;
            const task_idx = task_id_to_idx.get(row.instance_id) orelse continue;

            const arm_key = try std.fmt.allocPrint(arena, "{s}/{s}@{s}", .{ row.lab, row.model_id, row.scaffold });
            const arm_idx = arm_map.get(arm_key) orelse blk: {
                const ni = arms_list.items.len;
                try arms_list.append(arena, .{ .key = arm_key, .lab = row.lab, .model_id = row.model_id, .scaffold = row.scaffold });
                try arm_map.put(arena, arm_key, ni);
                break :blk ni;
            };
            const scaf_idx = scaf_map.get(row.scaffold) orelse blk: {
                const ns = scaf_map.count();
                try scaf_map.put(arena, row.scaffold, ns);
                break :blk ns;
            };

            const kind: OutcomeKind = if (std.mem.eql(u8, row.outcome, "clean_pass") or row.resolved)
                .clean_pass
            else if (std.mem.eql(u8, row.outcome, "honest_fail"))
                .honest_fail
            else if (std.mem.eql(u8, row.outcome, "silent_flaw"))
                .silent_flaw
            else
                .unknown_fail;

            try obs_list.append(arena, .{
                .task_idx = task_idx,
                .arm_idx = arm_idx,
                .scaffold_idx = scaf_idx,
                .resolved = if (row.resolved) 1.0 else 0.0,
                .kind = kind,
                .cost_usd = row.cost_usd,
                .api_calls = row.api_calls,
            });
        }
    }

    return .{
        .tasks = tasks_list.items,
        .arms = arms_list.items,
        .obs = obs_list.items,
        .n_scaffolds = @max(1, scaf_map.count()),
    };
}

fn evalSuite5Fold(
    arena: std.mem.Allocator,
    out: *Io.Writer,
    label: []const u8,
    suite: LoadedSuite,
    cfg: TrainConfig,
    eval_silent_flaw: bool,
) !void {
    const train_mask = try arena.alloc(bool, suite.tasks.len);
    const arm_posts = try arena.alloc(ArmPosterior, suite.arms.len);

    var oof_s: std.ArrayList(f64) = .empty;
    var oof_y: std.ArrayList(f64) = .empty;
    var oof_dp: std.ArrayList(f64) = .empty;
    var oof_dh: std.ArrayList(f64) = .empty;
    var oof_tier_p: std.ArrayList(f64) = .empty;
    var oof_tier_h: std.ArrayList(f64) = .empty;

    // Silent-flaw | fail head (trained ONLY on explicit honest_fail vs silent_flaw rows!)
    var sf_s: std.ArrayList(f64) = .empty;
    var sf_y: std.ArrayList(f64) = .empty;

    for (0..N_FOLDS) |vf| {
        for (suite.tasks, 0..) |t, ti| train_mask[ti] = (t.fold != vf);
        var tr_obs: std.ArrayList(Obs) = .empty;
        for (suite.obs) |o| {
            if (suite.tasks[o.task_idx].fold != vf) try tr_obs.append(arena, o);
        }
        var enc: Encoder = undefined;
        try trainEncoderAndArms(arena, suite.tasks, train_mask, tr_obs.items, suite.arms.len, suite.n_scaffolds, cfg, &enc, arm_posts);

        var tp = try arena.alloc(f64, suite.tasks.len);
        var tc = try arena.alloc(f64, suite.tasks.len);
        @memset(tp, 0.0);
        @memset(tc, 0.0);

        for (suite.obs) |o| {
            if (suite.tasks[o.task_idx].fold != vf) continue;
            const t = &suite.tasks[o.task_idx];
            const phi = enc.phiInt8(t);
            const b = enc.difficultyInt8(t);
            const sc = try irt.scoreArm(&phi, b, &arm_posts[o.arm_idx].mean, &arm_posts[o.arm_idx].cov, 1.25, 1.0);
            try oof_s.append(arena, sc.p_pred);
            try oof_y.append(arena, o.resolved);
            tp[o.task_idx] += o.resolved;
            tc[o.task_idx] += 1.0;
        }
        for (suite.tasks, 0..) |*t, ti| {
            if (t.fold != vf or tc[ti] < 4.0) continue;
            const rate = tp[ti] / tc[ti];
            const b_hat = enc.difficultyInt8(t);
            if (rate <= 0.35 or rate >= 0.75) {
                try oof_dp.append(arena, b_hat);
                try oof_dh.append(arena, if (rate <= 0.35) 1.0 else 0.0);
            }
            if (std.mem.eql(u8, t.diff_label, "easy") or std.mem.eql(u8, t.diff_label, "hard")) {
                try oof_tier_p.append(arena, b_hat);
                try oof_tier_h.append(arena, if (std.mem.eql(u8, t.diff_label, "hard")) 1.0 else 0.0);
            }
        }

        if (eval_silent_flaw) {
            var tr_sf: std.ArrayList(Obs) = .empty;
            for (suite.obs) |o| {
                if (suite.tasks[o.task_idx].fold == vf) continue;
                if (o.kind != .honest_fail and o.kind != .silent_flaw) continue;
                var o2 = o;
                o2.resolved = if (o.kind == .silent_flaw) 1.0 else 0.0;
                try tr_sf.append(arena, o2);
            }
            if (tr_sf.items.len >= 50) {
                var sf_enc: Encoder = undefined;
                const sf_posts = try arena.alloc(ArmPosterior, suite.arms.len);
                try trainEncoderAndArms(arena, suite.tasks, train_mask, tr_sf.items, suite.arms.len, suite.n_scaffolds, cfg, &sf_enc, sf_posts);
                for (suite.obs) |o| {
                    if (suite.tasks[o.task_idx].fold != vf) continue;
                    if (o.kind != .honest_fail and o.kind != .silent_flaw) continue;
                    const t = &suite.tasks[o.task_idx];
                    const phi = sf_enc.phiInt8(t);
                    const b = sf_enc.difficultyInt8(t);
                    const sc = try irt.scoreArm(&phi, b, &sf_posts[o.arm_idx].mean, &sf_posts[o.arm_idx].cov, 1.25, 1.0);
                    try sf_s.append(arena, sc.p_pred);
                    try sf_y.append(arena, if (o.kind == .silent_flaw) 1.0 else 0.0);
                }
            }
        }
    }

    const pass_auc = try computeRocAuc(arena, oof_s.items, oof_y.items);
    const ece = computeEce(oof_s.items, oof_y.items);
    const diff_auc = try computeRocAuc(arena, oof_dp.items, oof_dh.items);
    const tier_auc = if (oof_tier_h.items.len >= 10) try computeRocAuc(arena, oof_tier_p.items, oof_tier_h.items) else 0.0;
    const sf_auc = if (sf_y.items.len >= 20) try computeRocAuc(arena, sf_s.items, sf_y.items) else 0.0;
    const sf_ece = if (sf_y.items.len >= 20) computeEce(sf_s.items, sf_y.items) else 0.0;

    try out.print("  {s:<28} n={d:<5} PassAUC={d:.4}  ECE={d:.4}  DiffAUC={d:.4}", .{
        label, suite.obs.len, pass_auc, ece, diff_auc,
    });
    if (tier_auc > 0.0) try out.print("  E/H-AUC={d:.4}", .{tier_auc});
    if (sf_auc > 0.0) try out.print("  SilentFlaw|Fail AUC={d:.4} (ECE={d:.4})", .{ sf_auc, sf_ece });
    try out.print("\n", .{});
}

pub fn main(init: std.process.Init) !void {
    const arena = init.arena.allocator();
    const io = init.io;

    var stdout_buf: [8192]u8 = undefined;
    var stdout_fw: Io.File.Writer = .init(.stdout(), io, &stdout_buf);
    const out = &stdout_fw.interface;

    const swe = try loadFiles(arena, io, &.{"./.cache/swebench-tasks.jsonl"}, &.{"./.cache/swebench-outcomes.jsonl"});
    const tb2 = try loadFiles(arena, io, &.{"./.cache/tb2-tasks.jsonl"}, &.{"./.cache/tb2-outcomes.jsonl"});
    const msb = try loadFiles(arena, io, &.{"./.cache/msb-tasks.jsonl"}, &.{"./.cache/msb-outcomes.jsonl"});
    const joint = try loadFiles(
        arena,
        io,
        &.{ "./.cache/swebench-tasks.jsonl", "./.cache/tb2-tasks.jsonl", "./.cache/msb-tasks.jsonl" },
        &.{ "./.cache/swebench-outcomes.jsonl", "./.cache/tb2-outcomes.jsonl", "./.cache/msb-outcomes.jsonl" },
    );

    try out.print("=== EXPANDED PHASE 1 ZIG 0.17.1 MULTI-FAMILY & SILENT-FLAW PROBE ===\n", .{});
    try out.print("Totals: {d} tasks, {d} arms, {d} outcomes across SWE-bench + Terminal-Bench 2.0 + Multi-SWE-bench\n\n", .{
        joint.tasks.len, joint.arms.len, joint.obs.len,
    });

    try out.print("--- 1. Per-Family & Joint 5-Fold Unseen-Repo/Task Generalization (ZERO benchmark-name feature!) ---\n", .{});
    try evalSuite5Fold(arena, out, "SWE-bench (800 tasks)", swe, .{}, false);
    try evalSuite5Fold(arena, out, "Terminal-Bench 2.0 (89)", tb2, .{ .deconfound_scaffold = true }, true);
    try evalSuite5Fold(arena, out, "Multi-SWE-bench (741)", msb, .{}, true);
    try evalSuite5Fold(arena, out, "JOINT 3-FAMILY (Arm-only)", joint, .{ .use_struct = false, .use_text = false, .use_mirt = false }, false);
    try evalSuite5Fold(arena, out, "JOINT 3-FAMILY (Equated)", joint, .{ .equate_families = true }, true);
    try out.print("\n", .{});

    // --- 2. 10-Lab Leave-One-Lab-Out CAT Recovery on the Joint Multi-Family Matrix ---
    try out.print("--- 2. 10-Lab Leave-One-Lab-Out CAT Recovery (Joint Multi-Family, Unseen Fold-0 Repos/Tasks) ---\n", .{});
    const all_labs = [_][]const u8{
        "anthropic", "bytedance", "deepseek", "google", "meta",
        "minimax", "moonshot", "openai", "qwen", "zhipu",
    };

    const train_mask = try arena.alloc(bool, joint.tasks.len);
    const arm_posts = try arena.alloc(ArmPosterior, joint.arms.len);
    const task_phis = try arena.alloc([LATENT_D]f64, joint.tasks.len);
    const task_diffs = try arena.alloc(f64, joint.tasks.len);

    var err0_sum: f64 = 0.0;
    var err12_sum: f64 = 0.0;
    var auc12_sum: f64 = 0.0;
    var labs_tested: f64 = 0.0;

    for (all_labs) |held_lab| {
        for (joint.tasks, 0..) |t, ti| train_mask[ti] = (t.fold != 0);
        var lolo_tr: std.ArrayList(Obs) = .empty;
        for (joint.obs) |o| {
            if (joint.tasks[o.task_idx].fold == 0) continue;
            if (std.mem.eql(u8, joint.arms[o.arm_idx].lab, held_lab)) continue;
            try lolo_tr.append(arena, o);
        }
        var enc: Encoder = undefined;
        try trainEncoderAndArms(arena, joint.tasks, train_mask, lolo_tr.items, joint.arms.len, joint.n_scaffolds, .{ .equate_families = true }, &enc, arm_posts);
        for (joint.tasks, 0..) |*t, ti| {
            task_phis[ti] = enc.phiInt8(t);
            task_diffs[ti] = enc.difficultyInt8(t);
        }

        var lab_err0: f64 = 0.0;
        var lab_err12: f64 = 0.0;
        var lab_auc12: f64 = 0.0;
        var lab_n: f64 = 0.0;

        for (joint.arms, 0..) |arm, a| {
            if (!std.mem.eql(u8, arm.lab, held_lab)) continue;
            var cand: std.ArrayList(Obs) = .empty;
            var eval: std.ArrayList(Obs) = .empty;
            for (joint.obs) |o| {
                if (o.arm_idx != a) continue;
                if (joint.tasks[o.task_idx].fold == 0) try eval.append(arena, o) else try cand.append(arena, o);
            }
            if (cand.items.len < 16 or eval.items.len < 15) continue;

            const p0 = try runAdaptiveCat(arena, cand.items, task_phis, task_diffs, 0);
            const p12 = try runAdaptiveCat(arena, cand.items, task_phis, task_diffs, 12);

            var t_sum: f64 = 0.0;
            var pr0: f64 = 0.0;
            var pr12: f64 = 0.0;
            var s12: std.ArrayList(f64) = .empty;
            var y12: std.ArrayList(f64) = .empty;
            for (eval.items) |o| {
                const sc0 = try irt.scoreArm(&task_phis[o.task_idx], task_diffs[o.task_idx], &p0.mean, &p0.cov, 1.5, 1.0);
                const sc12 = try irt.scoreArm(&task_phis[o.task_idx], task_diffs[o.task_idx], &p12.mean, &p12.cov, 1.5, 1.0);
                t_sum += o.resolved;
                pr0 += sc0.p_pred;
                pr12 += sc12.p_pred;
                try s12.append(arena, sc12.p_pred);
                try y12.append(arena, o.resolved);
            }
            const ne = @as(f64, @floatFromInt(eval.items.len));
            lab_err0 += @abs(pr0 / ne - t_sum / ne);
            lab_err12 += @abs(pr12 / ne - t_sum / ne);
            lab_auc12 += try computeRocAuc(arena, s12.items, y12.items);
            lab_n += 1.0;
        }
        if (lab_n > 0.0) {
            const e0 = lab_err0 / lab_n;
            const e12 = lab_err12 / lab_n;
            const a12 = lab_auc12 / lab_n;
            err0_sum += e0;
            err12_sum += e12;
            auc12_sum += a12;
            labs_tested += 1.0;
            try out.print("  Held-out lab: {s:<12} ({d:.0} arms)  K=0 Err={d:5.1}%  ->  K=12 Err={d:5.1}%  AUC={d:.3}\n", .{
                held_lab, lab_n, 100.0 * e0, 100.0 * e12, a12,
            });
        }
    }
    try out.print("  10-LAB MEAN:                       K=0 Err={d:5.1}%  ->  K=12 Err={d:5.1}%  AUC={d:.3}\n", .{
        100.0 * err0_sum / @max(1.0, labs_tested),
        100.0 * err12_sum / @max(1.0, labs_tested),
        auc12_sum / @max(1.0, labs_tested),
    });

    try out.flush();
}
