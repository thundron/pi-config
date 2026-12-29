const std = @import("std");

pub fn build(b: *std.Build) void {
    const target = b.standardTargetOptions(.{});
    const optimize = b.standardOptimizeOption(.{});

    const root_mod = b.createModule(.{
        .root_source_file = b.path("src/main.zig"),
        .target = target,
        .optimize = optimize,
    });

    const exe = b.addExecutable(.{
        .name = "pi-busd",
        .root_module = root_mod,
    });
    b.installArtifact(exe);

    const run_cmd = b.addRunArtifact(exe);
    const run_step = b.step("run", "Run pi-busd");
    run_step.dependOn(&run_cmd.step);

    const unit_tests = b.addTest(.{
        .root_module = root_mod,
    });
    const run_tests = b.addRunArtifact(unit_tests);
    const test_step = b.step("test", "Run pi-busd unit tests");
    test_step.dependOn(&run_tests.step);

    // Cross-platform compile gate: verifies Windows, Linux, and macOS targets
    // compile cleanly on every check so OS-specific Zig API regressions never slip in.
    const check_all = b.step("check-all", "Cross-compile check for Windows, Linux, and macOS");
    const cross_targets = [_]std.Target.Query{
        .{ .cpu_arch = .x86_64, .os_tag = .windows },
        .{ .cpu_arch = .x86_64, .os_tag = .linux, .abi = .gnu },
        .{ .cpu_arch = .aarch64, .os_tag = .macos },
    };
    for (cross_targets) |tq| {
        const mod = b.createModule(.{
            .root_source_file = b.path("src/main.zig"),
            .target = b.resolveTargetQuery(tq),
            .optimize = optimize,
        });
        const check_exe = b.addExecutable(.{
            .name = "pi-busd-check",
            .root_module = mod,
        });
        check_all.dependOn(&check_exe.step);
    }
}
