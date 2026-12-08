const std = @import("std");

/// Hard TigerStyle bounds for pre-launch text hashing.
pub const MAX_BRIEF_BYTES: usize = 65_536;
pub const MAX_TOKENS: usize = 4_096;
pub const MAX_TOKEN_LEN: usize = 48;
pub const MAX_BUCKETS: usize = 4_096;

const FNV_OFFSET_32: u32 = 2166136261;
const FNV_PRIME_32: u32 = 16777619;

pub inline fn fnv1a32(bytes: []const u8) u32 {
    var h: u32 = FNV_OFFSET_32;
    for (bytes) |b| {
        h ^= @as(u32, b);
        h *%= FNV_PRIME_32;
    }
    return h;
}

inline fn fnv1aUpdate(h_in: u32, bytes: []const u8) u32 {
    var h = h_in;
    for (bytes) |b| {
        h ^= @as(u32, b);
        h *%= FNV_PRIME_32;
    }
    return h;
}

inline fn isTokenChar(c: u8) bool {
    return (c >= 'a' and c <= 'z') or
        (c >= 'A' and c <= 'Z') or
        (c >= '0' and c <= '9') or
        c == '_' or c == '-';
}

inline fn toLowerAscii(c: u8) u8 {
    return if (c >= 'A' and c <= 'Z') c + 32 else c;
}

inline fn accumulateHash(buckets: []f32, h: u32, weight: f32) void {
    const mask = buckets.len - 1;
    const idx = if ((buckets.len & mask) == 0)
        @as(usize, h & @as(u32, @intCast(mask)))
    else
        @as(usize, h % @as(u32, @intCast(buckets.len)));
    // Use bit 31 for independent sign bit.
    const sign: f32 = if ((h & 0x8000_0000) != 0) -1.0 else 1.0;
    buckets[idx] += sign * weight;
}

/// Deterministic FNV-1a signed feature hashing over lowercase word unigrams,
/// word bigrams, and 4-char subwords. Output is L2-normalized in place.
/// Returns the number of emitted features (bounded by MAX_TOKENS).
pub fn hashBriefText(raw_text: []const u8, buckets_out: []f32) u32 {
    if (buckets_out.len == 0 or buckets_out.len > MAX_BUCKETS) return 0;
    @memset(buckets_out, 0.0);

    const text = if (raw_text.len > MAX_BRIEF_BYTES) raw_text[0..MAX_BRIEF_BYTES] else raw_text;

    var prev_tok: [MAX_TOKEN_LEN]u8 = undefined;
    var prev_len: usize = 0;
    var cur_tok: [MAX_TOKEN_LEN]u8 = undefined;

    var emitted: u32 = 0;
    var pos: usize = 0;

    while (pos < text.len and emitted < MAX_TOKENS) {
        while (pos < text.len and !isTokenChar(text[pos])) : (pos += 1) {}
        if (pos >= text.len) break;

        var tok_len: usize = 0;
        while (pos < text.len and isTokenChar(text[pos])) : (pos += 1) {
            if (tok_len < MAX_TOKEN_LEN) {
                cur_tok[tok_len] = toLowerAscii(text[pos]);
                tok_len += 1;
            }
        }
        if (tok_len < 2) {
            prev_len = 0;
            continue;
        }

        const word = cur_tok[0..tok_len];
        // 1. Word unigram (prefix 'w:')
        const h_uni = fnv1aUpdate(fnv1a32("w:"), word);
        accumulateHash(buckets_out, h_uni, 1.0);
        emitted += 1;

        // 2. Word bigram (prefix 'b:')
        if (prev_len > 0 and emitted < MAX_TOKENS) {
            var h_bi = fnv1aUpdate(fnv1a32("b:"), prev_tok[0..prev_len]);
            h_bi = fnv1aUpdate(h_bi, " ");
            h_bi = fnv1aUpdate(h_bi, word);
            accumulateHash(buckets_out, h_bi, 0.75);
            emitted += 1;
        }

        // 3. 4-char subwords (prefix 'c:') for morphology / identifiers (e.g. lifetime, async, mutex)
        if (tok_len >= 4) {
            const max_sub: usize = @min(tok_len - 3, 12);
            for (0..max_sub) |s| {
                if (emitted >= MAX_TOKENS) break;
                const h_sub = fnv1aUpdate(fnv1a32("c:"), word[s .. s + 4]);
                accumulateHash(buckets_out, h_sub, 0.35);
                emitted += 1;
            }
        }

        @memcpy(prev_tok[0..tok_len], word);
        prev_len = tok_len;
    }

    // L2 normalize so brief length never explodes dot products.
    var norm_sq: f64 = 0.0;
    for (buckets_out) |v| {
        const vf: f64 = @floatCast(v);
        norm_sq += vf * vf;
    }
    if (norm_sq > 1e-12) {
        const inv_norm: f32 = @floatCast(1.0 / @sqrt(norm_sq));
        for (buckets_out) |*v| {
            v.* *= inv_norm;
        }
    }

    return emitted;
}

/// Projects standardized structured features + L2-normalized hashed text into phi(x) in R^d.
/// Clamps every output axis into [-4.0, 4.0].
pub fn projectPhi(
    structured: []const f64,
    w_struct: []const f64, // shape [d * structured.len]
    hash_buckets: []const f32,
    w_text_i8: []const i8, // shape [d * hash_buckets.len]
    text_scales: []const f64, // shape [d]
    phi_out: []f64, // shape [d]
) bool {
    const d = phi_out.len;
    if (d == 0 or text_scales.len != d) return false;
    if (w_struct.len != d * structured.len) return false;
    if (w_text_i8.len != d * hash_buckets.len) return false;

    const s_len = structured.len;
    const b_len = hash_buckets.len;

    for (0..d) |axis| {
        var acc: f64 = 0.0;
        const s_off = axis * s_len;
        for (0..s_len) |j| {
            const val = structured[j];
            const w = w_struct[s_off + j];
            if (!std.math.isFinite(val) or !std.math.isFinite(w)) return false;
            acc += val * w;
        }
        const scale = text_scales[axis];
        if (!std.math.isFinite(scale)) return false;
        if (scale != 0.0 and b_len > 0) {
            const t_off = axis * b_len;
            var t_acc: f64 = 0.0;
            for (0..b_len) |b| {
                const hv = hash_buckets[b];
                if (hv != 0.0) {
                    t_acc += @as(f64, @floatCast(hv)) * @as(f64, @floatFromInt(w_text_i8[t_off + b]));
                }
            }
            acc += scale * t_acc;
        }
        phi_out[axis] = @min(4.0, @max(-4.0, acc));
    }
    return true;
}

test "hashBriefText is deterministic, case-insensitive, and unit L2-normalized" {
    var b1: [256]f32 = undefined;
    var b2: [256]f32 = undefined;
    const n1 = hashBriefText("Fix Rust UNSAFE lifetime deadlock in mutex_pool.rs", &b1);
    const n2 = hashBriefText("fix rust unsafe lifetime deadlock in mutex_pool.rs", &b2);
    try std.testing.expect(n1 > 10);
    try std.testing.expectEqual(n1, n2);
    try std.testing.expectEqualSlices(f32, &b1, &b2);

    var norm_sq: f64 = 0.0;
    for (b1) |v| norm_sq += @as(f64, v) * @as(f64, v);
    try std.testing.expectApproxEqAbs(1.0, norm_sq, 1e-5);
}

test "projectPhi combines structured and quantized text weights with clamping" {
    const structured = [_]f64{ 1.0, 2.0 };
    const w_struct = [_]f64{
        0.5, 0.25, // axis 0 -> 1.0
        3.0, 2.0, // axis 1 -> 7.0 -> clamped to 4.0
    };
    const buckets = [_]f32{ 0.5, -0.5 };
    const w_text = [_]i8{
        10, -10, // dot = 10 -> * 0.05 = +0.5 -> axis 0 = 1.5
        0, 0,
    };
    const scales = [_]f64{ 0.05, 0.01 };
    var phi: [2]f64 = undefined;
    try std.testing.expect(projectPhi(&structured, &w_struct, &buckets, &w_text, &scales, &phi));
    try std.testing.expectApproxEqAbs(1.5, phi[0], 1e-9);
    try std.testing.expectApproxEqAbs(4.0, phi[1], 1e-9);
}
