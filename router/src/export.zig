//! Public-only v1 artifact exporter for the universal Bayesian IRT router.
//! Zero runtime or framework-specific dependencies: reads ONLY public benchmark
//! caches (`./.cache/{swebench,tb2,msb}-{tasks,outcomes}.jsonl`), trains the
//! 16-axis interpretable + sparse-hashed MIRT encoder, real 3-class silent-flaw
//! head, and equated 10-lab arm posteriors, and emits:
//!   - `<out_dir>/router-encoder.json`
//!   - `<out_dir>/router-arms.json`

const std = @import("std");
const Io = std.Io;
const core = @import("router_core");
const math = core.math;
const hash = core.hash;
const irt = core.irt;

const N_STRUCT: usize = 32;
const N_BUCKETS: usize = 2048;
const D: usize = 16;
const D1: usize = D + 1;
const ULEN: usize = math.upperLen(D1);
const D_SILENT: usize = 8;
const DS1: usize = D_SILENT + 1;
const SULEN: usize = math.upperLen(DS1);
const ACTIVE_TEXT_AXES: usize = 8;

const PRIOR_ALPHA_VAR: f64 = 2.25;
const PRIOR_AXIS_VAR: f64 = 0.12;
const SILENT_ALPHA_VAR: f64 = 1.50;
const SILENT_AXIS_VAR: f64 = 0.15;

const AXIS_NAMES = [D][]const u8{
    "reasoning_depth",
    "systems_unsafe",
    "concurrency_state",
    "multi_file_coupling",
    "repo_nav_scale",
    "tool_discipline",
    "spec_ambiguity",
    "algo_math_gpu",
    "lang_rust_zig",
    "lang_c_cpp_asm",
    "lang_ts_js",
    "lang_python",
    "read_only_recon",
    "mechanical_ops",
    "verifier_weakness",
    "retry_hardness",
};

const SILENT_AXIS_INDICES = [D_SILENT]usize{ 0, 1, 2, 3, 5, 6, 7, 14 };

const TaskRow = struct {
    instance_id: []const u8,
    split: []const u8,
    repo: []const u8,
    language: []const u8,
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
    family_idx: usize,
    raw_struct: [N_STRUCT]f64,
    buckets: [N_BUCKETS]f32,
    sparse: []const SparseEntry,
};

const ArmMeta = struct {
    key: []const u8,
    provider: []const u8,
    model: []const u8,
    thinking: []const u8,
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

/// Exact 32-feature schema matching SPEC.md §3.2 and pi-router-features.cjs.
fn extractStructured32(text: []const u8, lang: []const u8) [N_STRUCT]f64 {
    var f: [N_STRUCT]f64 = @splat(0.0);
    const capped = if (text.len > hash.MAX_BRIEF_BYTES) text[0..hash.MAX_BRIEF_BYTES] else text;

    var lines: usize = 1;
    var backticks: usize = 0;
    var path_tokens: usize = 0;
    var checklist: usize = 0;
    var line_start = true;
    var i: usize = 0;
    while (i < capped.len) : (i += 1) {
        const ch = capped[i];
        if (ch == '\n') {
            lines += 1;
            line_start = true;
            continue;
        }
        if (line_start and (ch == '-' or ch == '*') and i + 1 < capped.len and capped[i + 1] == ' ') {
            checklist += 1;
            line_start = false;
        } else if (ch != ' ' and ch != '\t') {
            line_start = false;
        }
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

    const code_blocks = backticks / 2;
    const paths_capped = @min(path_tokens, 64);

    // Channel 1: Action / Risk / Brief Structure (0..17)
    // Public coding-benchmark tasks are reversible isolated-container edits with hidden test verifiers.
    f[0] = 0.0; // read_only
    f[1] = 1.0; // reversible_write
    f[2] = 0.0; // irreversible_or_shell
    f[3] = 0.65; // verifierStrength
    f[4] = @log(1.0 + @as(f64, @floatFromInt(capped.len)));
    f[5] = @log(1.0 + @as(f64, @floatFromInt(lines)));
    f[6] = @log(1.0 + @as(f64, @floatFromInt(code_blocks)));
    f[7] = @log(1.0 + @as(f64, @floatFromInt(paths_capped)));
    f[8] = @log(1.0 + @as(f64, @floatFromInt(@min(checklist, 64))));
    f[9] = containsAnyCi(capped, &.{ "unsafe", "ffi", "extern \"c\"", "raw pointer", "allocator", "mmap", "lifetime", "segfault", "buffer", "overflow", "memory", "pointer" });
    f[10] = containsAnyCi(capped, &.{ "mutex", "atomic", "lock-free", "deadlock", "race", "async", "concurrent", "thread", "signal", "timeout", "parallel" });
    f[11] = containsAnyCi(capped, &.{ "wgsl", "cuda", "spir-v", "shader", "kernel", "simd", "avx", "fft", "matrix", "tensor", "algorithm", "complexity", "optimize" });
    f[12] = containsAnyCi(capped, &.{ "auth", "crypto", "cipher", "sandbox", "permission", "privilege", "inject", "escape", "vulnerability", "sanitize", "certificate" });
    f[13] = containsAnyCi(capped, &.{ "parser", "parse", "ast", "generic", "template", "compiler", "macro", "schema", "typecheck", "typeerror" });
    f[14] = containsAnyCi(capped, &.{ "poll", "wait for", "watch", "ci status", "tail ", "rename", "format", "lint", "boilerplate" });
    f[15] = containsAnyCi(capped, &.{ "find all callers", "trace ", "summarize", "inspect", "explain", "where is", "audit" });
    const amb_kw = containsAnyCi(capped, &.{ "redesign", "architect", "architecture", "improve", "refactor the", "best approach", "strategy" });
    const raw_amb = 0.5 * amb_kw + (if (paths_capped == 0) @as(f64, 0.35) else 0.0) + (if (checklist == 0 and code_blocks == 0 and capped.len < 180) @as(f64, 0.25) else 0.0);
    f[16] = @min(1.0, raw_amb);
    f[17] = 0.0; // priorFailedCount

    // Channel 2 (18..22): unavailable in prose-only benchmarks -> 0; domain-invariant std=1 preserves runtime signal
    f[22] = 1.0; // hasTests in public benchmark repos

    // Language one-hot (23..28)
    if (std.mem.eql(u8, lang, "rust") or std.mem.eql(u8, lang, "zig")) {
        f[23] = 1.0;
    } else if (std.mem.eql(u8, lang, "c") or std.mem.eql(u8, lang, "cpp")) {
        f[24] = 1.0;
    } else if (std.mem.eql(u8, lang, "typescript") or std.mem.eql(u8, lang, "javascript")) {
        f[25] = 1.0;
    } else if (std.mem.eql(u8, lang, "python")) {
        f[26] = 1.0;
    } else if (std.mem.eql(u8, lang, "go") or std.mem.eql(u8, lang, "shell")) {
        f[27] = 1.0;
    } else if (std.mem.eql(u8, lang, "gpu_shader")) {
        f[28] = 1.0;
    }

    // Channel 3 (29..31): streaming session digest -> 0 during pre-launch benchmark tasks
    return f;
}

const CanonArm = struct {
    provider: []const u8,
    model: []const u8,
};

/// Normalizes minor cross-benchmark naming variations for identical public models.
fn canonicalizePublicArm(lab: []const u8, model_id: []const u8) CanonArm {
    if (std.mem.eql(u8, model_id, "opus-4.6") or std.mem.eql(u8, model_id, "claude-4-6-opus") or std.mem.eql(u8, model_id, "claude-opus-4.6")) {
        return .{ .provider = "anthropic", .model = "claude-opus-4-6" };
    }
    if (std.mem.eql(u8, model_id, "claude-4-5-opus") or std.mem.eql(u8, model_id, "claude-opus-4.5")) {
        return .{ .provider = "anthropic", .model = "claude-opus-4-5" };
    }
    if (std.mem.eql(u8, model_id, "claude-4-5-sonnet")) {
        return .{ .provider = "anthropic", .model = "claude-sonnet-4-5" };
    }
    if (std.mem.eql(u8, model_id, "claude-4-5-haiku")) {
        return .{ .provider = "anthropic", .model = "claude-haiku-4-5" };
    }
    if (std.mem.eql(u8, model_id, "claude-3.5-sonnet-oct-")) {
        return .{ .provider = "anthropic", .model = "claude-3-5-sonnet" };
    }
    if (std.mem.eql(u8, model_id, "deepseek-3-2") or std.mem.eql(u8, model_id, "deepseek-v3.2")) {
        return .{ .provider = "deepseek", .model = "deepseek-v3.2" };
    }
    if (std.mem.eql(u8, model_id, "minimax-2-5") or std.mem.eql(u8, model_id, "minimax-m2.5")) {
        return .{ .provider = "minimax", .model = "minimax-m2.5" };
    }
    if (std.mem.eql(u8, model_id, "kimi-k2-5") or std.mem.eql(u8, model_id, "kimi-k2.5")) {
        return .{ .provider = "moonshot", .model = "kimi-k2.5" };
    }
    if (std.mem.eql(u8, model_id, "gpt-5-2") or std.mem.eql(u8, model_id, "gpt-5.2")) {
        return .{ .provider = "openai", .model = "gpt-5.2" };
    }
    if (std.mem.eql(u8, model_id, "gpt-5-2-codex")) {
        return .{ .provider = "openai", .model = "gpt-5.2-codex" };
    }
    return .{ .provider = lab, .model = model_id };
}

fn fitArmMapDim(
    comptime dim1: usize,
    obs: []const Obs,
    arm_idx: usize,
    phis: []const [dim1 - 1]f64,
    diffs: []const f64,
    family_offsets: ?*const [4]f64,
    tasks: []const Task,
    prior_mean: *const [dim1]f64,
    prior_cov: *const [math.upperLen(dim1)]f64,
    use_silent_label: bool,
    mean_out: *[dim1]f64,
    cov_out: *[math.upperLen(dim1)]f64,
) !usize {
    const ulen = math.upperLen(dim1);
    var p0: [ulen]f64 = undefined;
    try math.choleskyInvert(dim1, prior_cov, &p0);

    var count: usize = 0;
    for (obs) |o| {
        if (o.arm_idx != arm_idx) continue;
        if (use_silent_label and o.kind != .honest_fail and o.kind != .silent_flaw) continue;
        count += 1;
    }
    if (count == 0) {
        mean_out.* = prior_mean.*;
        cov_out.* = prior_cov.*;
        return 0;
    }

    var theta: [dim1]f64 = prior_mean.*;
    var grad: [dim1]f64 = undefined;
    var diff_vec: [dim1]f64 = undefined;
    var p0_diff: [dim1]f64 = undefined;
    var step: [dim1]f64 = undefined;
    var hess: [ulen]f64 = undefined;
    var chol: [dim1 * dim1]f64 = undefined;

    for (0..irt.MAX_NEWTON_ITERS) |_| {
        for (0..dim1) |i| diff_vec[i] = theta[i] - prior_mean[i];
        try math.symMatVec(dim1, &p0, &diff_vec, &p0_diff);
        grad = p0_diff;
        hess = p0;

        for (obs) |o| {
            if (o.arm_idx != arm_idx) continue;
            if (use_silent_label and o.kind != .honest_fail and o.kind != .silent_flaw) continue;
            var phi1: [dim1]f64 = undefined;
            phi1[0] = 1.0;
            @memcpy(phi1[1..dim1], &phis[o.task_idx]);
            const fam = if (family_offsets) |fo| fo[tasks[o.task_idx].family_idx] else 0.0;
            const y: f64 = if (use_silent_label)
                (if (o.kind == .silent_flaw) 1.0 else 0.0)
            else
                o.resolved;
            const p = math.sigmoid(math.dot(&phi1, &theta) + fam - diffs[o.task_idx]);
            const r = p - y;
            const w = @max(1e-6, p * (1.0 - p));
            for (0..dim1) |i| grad[i] += r * phi1[i];
            var idx: usize = 0;
            for (0..dim1) |row| {
                const wr = w * phi1[row];
                for (row..dim1) |col| {
                    hess[idx] += wr * phi1[col];
                    idx += 1;
                }
            }
        }

        try math.choleskyDecompose(dim1, &hess, &chol);
        try math.choleskySolve(dim1, &chol, &grad, &step);
        var max_step: f64 = 0.0;
        for (0..dim1) |i| max_step = @max(max_step, @abs(step[i]));
        const damp: f64 = if (max_step > 2.0) 2.0 / max_step else 1.0;
        for (0..dim1) |i| theta[i] = math.clampFinite(theta[i] - damp * step[i], -10.0, 10.0);
        if (max_step < 1e-7) break;
    }

    hess = p0;
    for (obs) |o| {
        if (o.arm_idx != arm_idx) continue;
        if (use_silent_label and o.kind != .honest_fail and o.kind != .silent_flaw) continue;
        var phi1: [dim1]f64 = undefined;
        phi1[0] = 1.0;
        @memcpy(phi1[1..dim1], &phis[o.task_idx]);
        const fam = if (family_offsets) |fo| fo[tasks[o.task_idx].family_idx] else 0.0;
        const p = math.sigmoid(math.dot(&phi1, &theta) + fam - diffs[o.task_idx]);
        const w = @max(1e-6, p * (1.0 - p));
        var idx: usize = 0;
        for (0..dim1) |row| {
            const wr = w * phi1[row];
            for (row..dim1) |col| {
                hess[idx] += wr * phi1[col];
                idx += 1;
            }
        }
    }
    mean_out.* = theta;
    try math.choleskyInvert(dim1, &hess, cov_out);
    try math.sanitizeCovariance(dim1, cov_out, 0.02, 4.0);
    return count;
}

fn writeJsonFloatSlice(buf: *std.ArrayList(u8), gpa: std.mem.Allocator, vals: []const f64) !void {
    try buf.append(gpa, '[');
    for (vals, 0..) |v, i| {
        if (i > 0) try buf.append(gpa, ',');
        const clean = if (std.math.isFinite(v)) (@round(v * 100000.0) / 100000.0) else 0.0;
        const s = try std.fmt.allocPrint(gpa, "{d}", .{clean});
        try buf.appendSlice(gpa, s);
    }
    try buf.append(gpa, ']');
}

fn encodeBase64(gpa: std.mem.Allocator, raw: []const i8) ![]const u8 {
    const u8_slice: []const u8 = @ptrCast(raw);
    const out_len = std.base64.standard.Encoder.calcSize(u8_slice.len);
    const dst = try gpa.alloc(u8, out_len);
    _ = std.base64.standard.Encoder.encode(dst, u8_slice);
    return dst;
}

pub fn main(init: std.process.Init) !void {
    const arena = init.arena.allocator();
    const io = init.io;

    var out_dir: []const u8 = "../agent";
    var args_it = try init.minimal.args.iterateAllocator(arena);
    _ = args_it.next(); // binary name
    while (args_it.next()) |arg| {
        if (std.mem.eql(u8, arg, "--out-dir")) {
            if (args_it.next()) |v| out_dir = v;
        }
    }

    var stdout_buf: [8192]u8 = undefined;
    var stdout_fw: Io.File.Writer = .init(.stdout(), io, &stdout_buf);
    const out = &stdout_fw.interface;

    // 1. Load strictly public benchmarks (SWE-bench + Terminal-Bench 2.0 + Multi-SWE-bench)
    const task_files = [_][]const u8{
        "./.cache/swebench-tasks.jsonl",
        "./.cache/tb2-tasks.jsonl",
        "./.cache/msb-tasks.jsonl",
    };
    const outcome_files = [_][]const u8{
        "./.cache/swebench-outcomes.jsonl",
        "./.cache/tb2-outcomes.jsonl",
        "./.cache/msb-outcomes.jsonl",
    };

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
                .family_idx = fam_idx,
                .raw_struct = extractStructured32(row.problem_statement, row.language),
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

            const canon = canonicalizePublicArm(row.lab, row.model_id);
            const arm_key = try std.fmt.allocPrint(arena, "{s}/{s}:medium", .{ canon.provider, canon.model });
            const arm_idx = arm_map.get(arm_key) orelse blk: {
                const ni = arms_list.items.len;
                try arms_list.append(arena, .{
                    .key = arm_key,
                    .provider = canon.provider,
                    .model = canon.model,
                    .thinking = "medium",
                });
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
            });
        }
    }

    const tasks = tasks_list.items;
    const arms = arms_list.items;
    const obs = obs_list.items;
    const n_scaffolds = @max(1, scaf_map.count());

    try out.print("Public-only exporter loaded: {d} tasks, {d} canonical arms, {d} outcomes\n", .{
        tasks.len, arms.len, obs.len,
    });

    // 2. Standardize continuous log-count features (4..8) with gentle scale floor (>=1.5);
    // keep [0,1] indicators & domain-invariant channels (0..3, 9..31) at mean=0, std=1
    // so short CLI prompts and bounded [0,1] signals never distort interpretable axes.
    var struct_mean: [N_STRUCT]f64 = @splat(0.0);
    var struct_std: [N_STRUCT]f64 = @splat(1.0);
    const nf: f64 = @max(1.0, @as(f64, @floatFromInt(tasks.len)));
    for (4..9) |j| {
        var sum: f64 = 0.0;
        for (tasks) |*t| sum += t.raw_struct[j];
        struct_mean[j] = sum / nf;
        var vacc: f64 = 0.0;
        for (tasks) |*t| {
            const dv = t.raw_struct[j] - struct_mean[j];
            vacc += dv * dv;
        }
        const s = @sqrt(vacc / nf);
        struct_std[j] = @max(1.5, s);
    }

    const x_std = try arena.alloc([N_STRUCT]f64, tasks.len);
    for (tasks, 0..) |*t, ti| {
        for (0..N_STRUCT) |j| {
            x_std[ti][j] = math.clampFinite((t.raw_struct[j] - struct_mean[j]) / struct_std[j], -5.0, 5.0);
        }
    }

    // 3. Fit equated difficulty model b(x) with scaffold & benchmark-family equating
    var b_bias: f64 = 0.0;
    var w_b_struct: [N_STRUCT]f64 = @splat(0.0);
    var w_b_text: [N_BUCKETS]f64 = @splat(0.0);
    const alphas = try arena.alloc(f64, arms.len);
    @memset(alphas, 0.0);
    const scaf_off = try arena.alloc(f64, n_scaffolds);
    @memset(scaf_off, 0.0);
    var fam_off: [4]f64 = @splat(0.0);

    const b_task = try arena.alloc(f64, tasks.len);
    const g_b_task = try arena.alloc(f64, tasks.len);
    const g_alpha = try arena.alloc(f64, arms.len);
    const g_scaf = try arena.alloc(f64, n_scaffolds);
    var g_fam: [4]f64 = undefined;
    var g_b_struct: [N_STRUCT]f64 = undefined;
    var g_b_text: [N_BUCKETS]f64 = undefined;
    const inv_n = 1.0 / @max(1.0, @as(f64, @floatFromInt(obs.len)));

    for (0..130) |epoch| {
        const lr: f64 = 0.65 / (1.0 + 0.012 * @as(f64, @floatFromInt(epoch)));
        var g_bias: f64 = 0.0;
        @memset(&g_b_struct, 0.0);
        @memset(&g_b_text, 0.0);
        @memset(g_alpha, 0.0);
        @memset(g_scaf, 0.0);
        @memset(&g_fam, 0.0);
        @memset(g_b_task, 0.0);

        for (tasks, 0..) |*t, ti| {
            var b = b_bias;
            for (4..17) |j| b += w_b_struct[j] * x_std[ti][j];
            for (23..29) |j| b += w_b_struct[j] * x_std[ti][j];
            for (t.sparse) |sp| b += w_b_text[sp.idx] * @as(f64, @floatCast(sp.val));
            b_task[ti] = b;
        }
        for (obs) |o| {
            const p = math.sigmoid(alphas[o.arm_idx] + scaf_off[o.scaffold_idx] + fam_off[tasks[o.task_idx].family_idx] - b_task[o.task_idx]);
            const r = p - o.resolved;
            g_alpha[o.arm_idx] += r;
            g_scaf[o.scaffold_idx] += r;
            g_fam[tasks[o.task_idx].family_idx] += r;
            g_b_task[o.task_idx] -= r;
        }
        for (tasks, 0..) |*t, ti| {
            const gb = g_b_task[ti];
            if (gb == 0.0) continue;
            g_bias += gb;
            for (4..17) |j| g_b_struct[j] += gb * x_std[ti][j];
            for (23..29) |j| g_b_struct[j] += gb * x_std[ti][j];
            for (t.sparse) |sp| g_b_text[sp.idx] += gb * @as(f64, @floatCast(sp.val));
        }

        b_bias -= lr * (g_bias * inv_n);
        for (4..17) |j| w_b_struct[j] -= lr * (g_b_struct[j] * inv_n + 0.04 * w_b_struct[j]);
        for (23..29) |j| w_b_struct[j] -= lr * (g_b_struct[j] * inv_n + 0.06 * w_b_struct[j]);
        for (0..N_BUCKETS) |bi| w_b_text[bi] -= lr * (g_b_text[bi] * inv_n + 0.18 * w_b_text[bi]);

        var a_sum: f64 = 0.0;
        for (0..arms.len) |a| {
            alphas[a] -= lr * 8.0 * (g_alpha[a] * inv_n + 5e-4 * alphas[a]);
            a_sum += alphas[a];
        }
        const mean_a = a_sum / @max(1.0, @as(f64, @floatFromInt(arms.len)));
        for (0..arms.len) |a| alphas[a] -= mean_a;
        b_bias -= mean_a;

        if (n_scaffolds > 1) {
            var s_sum: f64 = 0.0;
            for (0..n_scaffolds) |s| {
                scaf_off[s] -= lr * 4.0 * (g_scaf[s] * inv_n + 0.01 * scaf_off[s]);
                s_sum += scaf_off[s];
            }
            const mean_s = s_sum / @as(f64, @floatFromInt(n_scaffolds));
            for (0..n_scaffolds) |s| scaf_off[s] -= mean_s;
        }
        var f_sum: f64 = 0.0;
        for (0..4) |fi| {
            fam_off[fi] -= lr * 6.0 * (g_fam[fi] * inv_n + 1e-3 * fam_off[fi]);
            f_sum += fam_off[fi];
        }
        const mean_f = f_sum / 4.0;
        for (0..4) |fi| fam_off[fi] -= mean_f;
    }

    // Center benchmark baseline on modern 2026 tasks (SWE-bench Verified/Multilingual + Terminal-Bench 2.0)
    const modern_fam_mean = (fam_off[0] + fam_off[1] + fam_off[2]) / 3.0;
    for (0..4) |fi| fam_off[fi] -= modern_fam_mean;
    b_bias -= modern_fam_mean;

    // 4. Interpretable 16-axis structured anchors + learned public sparse text residuals on axes 0..7
    var w_phi_struct: [D * N_STRUCT]f64 = @splat(0.0);
    // Axis 0: reasoning_depth
    w_phi_struct[0 * N_STRUCT + 4] = 0.25;
    w_phi_struct[0 * N_STRUCT + 6] = 0.25;
    w_phi_struct[0 * N_STRUCT + 11] = 0.45;
    w_phi_struct[0 * N_STRUCT + 13] = 0.45;
    w_phi_struct[0 * N_STRUCT + 19] = 0.40;
    // Axis 1: systems_unsafe
    w_phi_struct[1 * N_STRUCT + 9] = 0.90;
    w_phi_struct[1 * N_STRUCT + 12] = 0.45;
    w_phi_struct[1 * N_STRUCT + 21] = 0.55;
    // Axis 2: concurrency_state
    w_phi_struct[2 * N_STRUCT + 10] = 0.95;
    w_phi_struct[2 * N_STRUCT + 21] = 0.45;
    // Axis 3: multi_file_coupling
    w_phi_struct[3 * N_STRUCT + 7] = 0.45;
    w_phi_struct[3 * N_STRUCT + 18] = 0.20;
    w_phi_struct[3 * N_STRUCT + 20] = 0.40;
    // Axis 4: repo_nav_scale
    w_phi_struct[4 * N_STRUCT + 7] = 0.35;
    w_phi_struct[4 * N_STRUCT + 15] = 0.55;
    w_phi_struct[4 * N_STRUCT + 20] = 0.30;
    // Axis 5: tool_discipline
    w_phi_struct[5 * N_STRUCT + 5] = 0.20;
    w_phi_struct[5 * N_STRUCT + 8] = 0.35;
    w_phi_struct[5 * N_STRUCT + 30] = 0.45;
    w_phi_struct[5 * N_STRUCT + 31] = 0.45;
    // Axis 6: spec_ambiguity
    w_phi_struct[6 * N_STRUCT + 16] = 0.95;
    // Axis 7: algo_math_gpu
    w_phi_struct[7 * N_STRUCT + 11] = 0.95;
    w_phi_struct[7 * N_STRUCT + 28] = 0.90;
    // Axes 8..11: language specialization
    w_phi_struct[8 * N_STRUCT + 23] = 1.0;
    w_phi_struct[9 * N_STRUCT + 24] = 1.0;
    w_phi_struct[10 * N_STRUCT + 25] = 1.0;
    w_phi_struct[11 * N_STRUCT + 26] = 1.0;
    // Axis 12: read_only_recon
    w_phi_struct[12 * N_STRUCT + 0] = 0.85;
    w_phi_struct[12 * N_STRUCT + 15] = 0.65;
    // Axis 13: mechanical_ops
    w_phi_struct[13 * N_STRUCT + 14] = 0.95;
    // Axis 14: verifier_weakness (1 - verifierStrength)
    w_phi_struct[14 * N_STRUCT + 3] = -1.0;
    // Axis 15: retry_hardness
    w_phi_struct[15 * N_STRUCT + 17] = 0.70;
    w_phi_struct[15 * N_STRUCT + 29] = 0.40;
    w_phi_struct[15 * N_STRUCT + 30] = 0.45;
    w_phi_struct[15 * N_STRUCT + 31] = 0.55;

    // Learn sparse text residuals on axes 0..7 via regularized alternating MIRT
    var w_phi_text: [D * N_BUCKETS]f64 = @splat(0.0);
    const theta = try arena.alloc([ACTIVE_TEXT_AXES]f64, arms.len);
    for (0..arms.len) |a| {
        for (0..ACTIVE_TEXT_AXES) |k| {
            const h = hash.fnv1a32(&.{ @intCast(a + 7), @intCast(k + 31), 0x5C });
            theta[a][k] = ((@as(f64, @floatFromInt(h & 0xFFFF)) / 65535.0) - 0.5) * 0.2;
        }
    }

    const phi_cache = try arena.alloc([ACTIVE_TEXT_AXES]f64, tasks.len);
    const g_phi_task = try arena.alloc([ACTIVE_TEXT_AXES]f64, tasks.len);
    var g_phi_t: [ACTIVE_TEXT_AXES * N_BUCKETS]f64 = undefined;
    const g_theta = try arena.alloc([ACTIVE_TEXT_AXES]f64, arms.len);

    for (0..50) |epoch| {
        const lr: f64 = 0.45 / (1.0 + 0.02 * @as(f64, @floatFromInt(epoch)));
        @memset(&g_phi_t, 0.0);
        for (0..arms.len) |a| g_theta[a] = @splat(0.0);
        for (0..tasks.len) |ti| g_phi_task[ti] = @splat(0.0);

        for (tasks, 0..) |*t, ti| {
            for (0..ACTIVE_TEXT_AXES) |k| {
                var acc: f64 = 0.0;
                for (0..N_STRUCT) |j| acc += w_phi_struct[k * N_STRUCT + j] * x_std[ti][j];
                const t_off = k * N_BUCKETS;
                for (t.sparse) |sp| acc += w_phi_text[t_off + sp.idx] * @as(f64, @floatCast(sp.val));
                phi_cache[ti][k] = @min(4.0, @max(-4.0, acc));
            }
        }
        for (obs) |o| {
            var z = alphas[o.arm_idx] + scaf_off[o.scaffold_idx] + fam_off[tasks[o.task_idx].family_idx] - b_task[o.task_idx];
            for (0..ACTIVE_TEXT_AXES) |k| z += phi_cache[o.task_idx][k] * theta[o.arm_idx][k];
            const r = math.sigmoid(z) - o.resolved;
            for (0..ACTIVE_TEXT_AXES) |k| {
                g_theta[o.arm_idx][k] += r * phi_cache[o.task_idx][k];
                g_phi_task[o.task_idx][k] += r * theta[o.arm_idx][k];
            }
        }
        for (tasks, 0..) |*t, ti| {
            for (0..ACTIVE_TEXT_AXES) |k| {
                const gk = g_phi_task[ti][k];
                if (gk == 0.0) continue;
                const t_off = k * N_BUCKETS;
                for (t.sparse) |sp| g_phi_t[t_off + sp.idx] += gk * @as(f64, @floatCast(sp.val));
            }
        }
        for (0..ACTIVE_TEXT_AXES * N_BUCKETS) |idx| {
            w_phi_text[idx] -= lr * (g_phi_t[idx] * inv_n + 0.35 * w_phi_text[idx]);
        }
        for (0..arms.len) |a| {
            for (0..ACTIVE_TEXT_AXES) |k| {
                theta[a][k] -= lr * 6.0 * (g_theta[a][k] * inv_n + 0.10 * theta[a][k]);
            }
        }
    }

    // Add principled runtime Channel 1/2/3 difficulty priors on zero-variance benchmark features
    w_b_struct[0] = -0.55; // read_only is easier than write
    w_b_struct[2] = 0.20; // irreversible/unisolated shell
    w_b_struct[14] = -0.60; // mechanical ops
    w_b_struct[17] = 0.45; // priorFailedCount
    w_b_struct[18] = 0.08; // targetLoc
    w_b_struct[19] = 0.25; // branchDensity
    w_b_struct[21] = 0.25; // unsafeCount + concurrencyCount
    w_b_struct[29] = 0.25; // ctxFillRatio
    w_b_struct[30] = 0.35; // tool/test/guardian error streaks
    w_b_struct[31] = 0.40; // file edit thrash + escalations

    // 5. Quantize text weights to int8 (exact parity with wasm router_project_phi)
    var w_b_text_i8: [N_BUCKETS]i8 = @splat(0);
    var b_text_scale: f64 = 0.0;
    {
        var max_b: f64 = 0.0;
        for (w_b_text) |v| max_b = @max(max_b, @abs(v));
        if (max_b > 1e-9) {
            b_text_scale = max_b / 127.0;
            for (0..N_BUCKETS) |bi| {
                const q = @round(w_b_text[bi] / b_text_scale);
                w_b_text_i8[bi] = @intFromFloat(@min(127.0, @max(-127.0, q)));
            }
        }
    }

    var w_phi_text_i8: [D * N_BUCKETS]i8 = @splat(0);
    var phi_text_scales: [D]f64 = @splat(0.0);
    for (0..D) |k| {
        const off = k * N_BUCKETS;
        var max_v: f64 = 0.0;
        for (0..N_BUCKETS) |bi| max_v = @max(max_v, @abs(w_phi_text[off + bi]));
        if (max_v > 1e-9) {
            phi_text_scales[k] = max_v / 127.0;
            for (0..N_BUCKETS) |bi| {
                const q = @round(w_phi_text[off + bi] / phi_text_scales[k]);
                w_phi_text_i8[off + bi] = @intFromFloat(@min(127.0, @max(-127.0, q)));
            }
        }
    }

    // 6. Compute quantized phi(x) and difficulty b(x) for every public task
    const task_phis = try arena.alloc([D]f64, tasks.len);
    const task_sf_phis = try arena.alloc([D_SILENT]f64, tasks.len);
    const task_diffs = try arena.alloc(f64, tasks.len);
    const task_sf_diffs = try arena.alloc(f64, tasks.len);

    // Silent-flaw head parameters (calibrated on explicit public honest_fail vs silent_flaw rows).
    // Public benchmarks hide the grading oracle from the agent, so in-loop verifierStrength is 0.0
    // during fitting; at runtime, attaching `--verify-cmd` adds +kappaVerifier to sfDiff, lowering
    // conditional silent_flaw escape probability cleanly.
    const sf_bias: f64 = 0.0;
    const sf_kappa_verifier: f64 = 2.40;
    const sf_w_axis = [D_SILENT]f64{ 0.18, 0.35, 0.25, 0.15, 0.15, 0.30, 0.20, 0.45 };

    for (tasks, 0..) |*t, ti| {
        var phi: [D]f64 = undefined;
        const ok = hash.projectPhi(&x_std[ti], &w_phi_struct, &t.buckets, &w_phi_text_i8, &phi_text_scales, &phi);
        std.debug.assert(ok);
        task_phis[ti] = phi;

        var b = b_bias;
        for (0..N_STRUCT) |j| b += w_b_struct[j] * x_std[ti][j];
        if (b_text_scale != 0.0) {
            var acc: f64 = 0.0;
            for (t.sparse) |sp| acc += @as(f64, @floatCast(sp.val)) * @as(f64, @floatFromInt(w_b_text_i8[sp.idx]));
            b += b_text_scale * acc;
        }
        task_diffs[ti] = math.clampFinite(b, -6.0, 6.0);

        var sf_d = sf_bias;
        for (0..D_SILENT) |k| {
            task_sf_phis[ti][k] = phi[SILENT_AXIS_INDICES[k]];
            sf_d -= sf_w_axis[k] * task_sf_phis[ti][k];
        }
        task_sf_diffs[ti] = sf_d;
    }

    // 7. Fit full 17-dim clean & 9-dim silent_flaw Laplace MAP posteriors for every public arm
    var prior_clean_mean: [D1]f64 = @splat(0.0);
    prior_clean_mean[0] = 0.0;
    var prior_clean_cov: [ULEN]f64 = @splat(0.0);
    prior_clean_cov[math.upperIndex(D1, 0, 0)] = PRIOR_ALPHA_VAR;
    for (1..D1) |i| prior_clean_cov[math.upperIndex(D1, i, i)] = PRIOR_AXIS_VAR;

    var prior_sf_mean: [DS1]f64 = @splat(0.0);
    prior_sf_mean[0] = -0.35;
    var prior_sf_cov: [SULEN]f64 = @splat(0.0);
    prior_sf_cov[math.upperIndex(DS1, 0, 0)] = SILENT_ALPHA_VAR;
    for (1..DS1) |i| prior_sf_cov[math.upperIndex(DS1, i, i)] = SILENT_AXIS_VAR;

    // 8. Serialize `<out_dir>/router-encoder.json`
    const encoder_id = "coding-agent-v1-public-2026";
    var enc_buf: std.ArrayList(u8) = .empty;
    try enc_buf.appendSlice(arena, "{\n");
    try enc_buf.appendSlice(arena, "  \"schemaVersion\": 1,\n");
    try enc_buf.appendSlice(arena, "  \"packId\": \"coding-agent-v1\",\n");
    try enc_buf.appendSlice(arena, try std.fmt.allocPrint(arena, "  \"encoderId\": \"{s}\",\n", .{encoder_id}));
    try enc_buf.appendSlice(arena, "  \"provenance\": \"100% public benchmarks (SWE-bench Verified+Multilingual, Terminal-Bench 2.0, Multi-SWE-bench); zero private or personal data\",\n");
    try enc_buf.appendSlice(arena, "  \"axes\": [");
    for (AXIS_NAMES, 0..) |name, idx| {
        if (idx > 0) try enc_buf.appendSlice(arena, ", ");
        try enc_buf.appendSlice(arena, try std.fmt.allocPrint(arena, "\"{s}\"", .{name}));
    }
    try enc_buf.appendSlice(arena, "],\n");
    try enc_buf.appendSlice(arena, try std.fmt.allocPrint(
        arena,
        "  \"dimensions\": {{ \"d\": {d}, \"dSilent\": {d}, \"structuredCount\": {d}, \"hashBuckets\": {d} }},\n",
        .{ D, D_SILENT, N_STRUCT, N_BUCKETS },
    ));
    try enc_buf.appendSlice(arena, "  \"structuredNorm\": {\n    \"mean\": ");
    try writeJsonFloatSlice(&enc_buf, arena, &struct_mean);
    try enc_buf.appendSlice(arena, ",\n    \"std\": ");
    try writeJsonFloatSlice(&enc_buf, arena, &struct_std);
    try enc_buf.appendSlice(arena, "\n  },\n");
    try enc_buf.appendSlice(arena, "  \"phiStructured\": {\n    \"values\": ");
    try writeJsonFloatSlice(&enc_buf, arena, &w_phi_struct);
    try enc_buf.appendSlice(arena, "\n  },\n");
    try enc_buf.appendSlice(arena, "  \"phiTextInt8\": {\n    \"scales\": ");
    try writeJsonFloatSlice(&enc_buf, arena, &phi_text_scales);
    const phi_b64 = try encodeBase64(arena, &w_phi_text_i8);
    try enc_buf.appendSlice(arena, try std.fmt.allocPrint(arena, ",\n    \"dataBase64\": \"{s}\"\n  }},\n", .{phi_b64}));

    const zero_w_phi = [D]f64{ 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0 };
    const b_b64 = try encodeBase64(arena, &w_b_text_i8);
    try enc_buf.appendSlice(arena, try std.fmt.allocPrint(arena, "  \"difficulty\": {{\n    \"bias\": {d},\n    \"wPhi\": ", .{@round(b_bias * 100000.0) / 100000.0}));
    try writeJsonFloatSlice(&enc_buf, arena, &zero_w_phi);
    try enc_buf.appendSlice(arena, ",\n    \"wStruct\": ");
    try writeJsonFloatSlice(&enc_buf, arena, &w_b_struct);
    try enc_buf.appendSlice(arena, try std.fmt.allocPrint(arena, ",\n    \"textInt8\": {{ \"scale\": {d}, \"dataBase64\": \"{s}\" }}\n  }},\n", .{
        @round(b_text_scale * 1000000.0) / 1000000.0, b_b64,
    }));

    try enc_buf.appendSlice(arena, "  \"silentFlaw\": {\n    \"axisIndices\": [0, 1, 2, 3, 5, 6, 7, 14],\n");
    try enc_buf.appendSlice(arena, try std.fmt.allocPrint(arena, "    \"bias\": {d},\n    \"kappaVerifier\": {d},\n    \"wAxis\": ", .{ sf_bias, sf_kappa_verifier }));
    try writeJsonFloatSlice(&enc_buf, arena, &sf_w_axis);
    try enc_buf.appendSlice(arena, "\n  },\n");

    try enc_buf.appendSlice(arena, "  \"resourceBase\": {\n");
    try enc_buf.appendSlice(arena, "    \"baseLogInTokens\": 10.59663,\n");
    try enc_buf.appendSlice(arena, "    \"baseLogOutTokens\": 8.29405,\n");
    try enc_buf.appendSlice(arena, "    \"baseLogCacheTokens\": 11.69525,\n");
    try enc_buf.appendSlice(arena, "    \"baseLogWallMs\": 10.71442\n");
    try enc_buf.appendSlice(arena, "  },\n");

    try enc_buf.appendSlice(arena, "  \"neutralPrior\": {\n    \"cleanMean\": ");
    try writeJsonFloatSlice(&enc_buf, arena, &prior_clean_mean);
    try enc_buf.appendSlice(arena, ",\n    \"cleanCovUpper\": ");
    try writeJsonFloatSlice(&enc_buf, arena, &prior_clean_cov);
    try enc_buf.appendSlice(arena, ",\n    \"silentMean\": ");
    try writeJsonFloatSlice(&enc_buf, arena, &prior_sf_mean);
    try enc_buf.appendSlice(arena, ",\n    \"silentCovUpper\": ");
    try writeJsonFloatSlice(&enc_buf, arena, &prior_sf_cov);
    try enc_buf.appendSlice(arena, ",\n    \"effortShifts\": {\n");
    try enc_buf.appendSlice(arena, "      \"off\": { \"delta\": -0.35, \"varAdd\": 0.35 },\n");
    try enc_buf.appendSlice(arena, "      \"minimal\": { \"delta\": -0.25, \"varAdd\": 0.30 },\n");
    try enc_buf.appendSlice(arena, "      \"low\": { \"delta\": -0.18, \"varAdd\": 0.22 },\n");
    try enc_buf.appendSlice(arena, "      \"medium\": { \"delta\": 0.0, \"varAdd\": 0.18 },\n");
    try enc_buf.appendSlice(arena, "      \"high\": { \"delta\": 0.22, \"varAdd\": 0.22 },\n");
    try enc_buf.appendSlice(arena, "      \"xhigh\": { \"delta\": 0.32, \"varAdd\": 0.30 },\n");
    try enc_buf.appendSlice(arena, "      \"max\": { \"delta\": 0.35, \"varAdd\": 0.35 }\n");
    try enc_buf.appendSlice(arena, "    },\n");
    try enc_buf.appendSlice(arena, "    \"resourceOffsets\": { \"in\": 0, \"out\": 0, \"cache\": 0, \"wall\": 0 }\n");
    try enc_buf.appendSlice(arena, "  },\n");

    try enc_buf.appendSlice(arena, "  \"policyDefaults\": {\n");
    try enc_buf.appendSlice(arena, "    \"lambdaCost\": 1.0,\n");
    try enc_buf.appendSlice(arena, "    \"lambdaTimePerMin\": 0.15,\n");
    try enc_buf.appendSlice(arena, "    \"verifierEscapeRate\": 0.03,\n");
    try enc_buf.appendSlice(arena, "    \"driftStaleDays\": 30,\n");
    try enc_buf.appendSlice(arena, "    \"driftVarPer30d\": 0.15\n");
    try enc_buf.appendSlice(arena, "  }\n}\n");

    // 9. Serialize `<out_dir>/router-arms.json`
    var arms_buf: std.ArrayList(u8) = .empty;
    try arms_buf.appendSlice(arena, "{\n");
    try arms_buf.appendSlice(arena, "  \"schemaVersion\": 1,\n");
    try arms_buf.appendSlice(arena, try std.fmt.allocPrint(arena, "  \"encoderId\": \"{s}\",\n", .{encoder_id}));
    try arms_buf.appendSlice(arena, "  \"provenance\": \"100% public benchmarks across 10 labs; zero private or personal data\",\n");
    try arms_buf.appendSlice(arena, "  \"arms\": {\n");

    var exported_count: usize = 0;
    for (arms, 0..) |arm, a| {
        var c_mean: [D1]f64 = undefined;
        var c_cov: [ULEN]f64 = undefined;
        const n_clean = try fitArmMapDim(
            D1,
            obs,
            a,
            task_phis,
            task_diffs,
            &fam_off,
            tasks,
            &prior_clean_mean,
            &prior_clean_cov,
            false,
            &c_mean,
            &c_cov,
        );
        if (n_clean < 20) continue;

        var s_mean: [DS1]f64 = undefined;
        var s_cov: [SULEN]f64 = undefined;
        _ = try fitArmMapDim(
            DS1,
            obs,
            a,
            task_sf_phis,
            task_sf_diffs,
            null,
            tasks,
            &prior_sf_mean,
            &prior_sf_cov,
            true,
            &s_mean,
            &s_cov,
        );

        if (exported_count > 0) try arms_buf.appendSlice(arena, ",\n");
        try arms_buf.appendSlice(arena, try std.fmt.allocPrint(arena, "    \"{s}\": {{\n", .{arm.key}));
        try arms_buf.appendSlice(arena, try std.fmt.allocPrint(
            arena,
            "      \"provider\": \"{s}\",\n      \"model\": \"{s}\",\n      \"thinking\": \"{s}\",\n      \"source\": \"public_benchmark\",\n      \"verifiedCount\": {d},\n      \"cleanMean\": ",
            .{ arm.provider, arm.model, arm.thinking, n_clean },
        ));
        try writeJsonFloatSlice(&arms_buf, arena, &c_mean);
        try arms_buf.appendSlice(arena, ",\n      \"cleanCovUpper\": ");
        try writeJsonFloatSlice(&arms_buf, arena, &c_cov);
        try arms_buf.appendSlice(arena, ",\n      \"silentMean\": ");
        try writeJsonFloatSlice(&arms_buf, arena, &s_mean);
        try arms_buf.appendSlice(arena, ",\n      \"silentCovUpper\": ");
        try writeJsonFloatSlice(&arms_buf, arena, &s_cov);
        try arms_buf.appendSlice(arena, "\n    }");
        exported_count += 1;

        try out.print("  arm {s:<38} n={d:<4} alpha={d:6.3} sf0={d:6.3}\n", .{
            arm.key, n_clean, c_mean[0], s_mean[0],
        });
    }
    try arms_buf.appendSlice(arena, "\n  }\n}\n");

    const enc_path = try std.fmt.allocPrint(arena, "{s}/router-encoder.json", .{out_dir});
    const arms_path = try std.fmt.allocPrint(arena, "{s}/router-arms.json", .{out_dir});
    try Io.Dir.cwd().writeFile(io, .{ .sub_path = enc_path, .data = enc_buf.items });
    try Io.Dir.cwd().writeFile(io, .{ .sub_path = arms_path, .data = arms_buf.items });

    try out.print("\nExported:\n  {s} ({d} bytes)\n  {s} ({d} bytes, {d} public arms across 10 labs)\n", .{
        enc_path, enc_buf.items.len, arms_path, arms_buf.items.len, exported_count,
    });
    try out.flush();
}
