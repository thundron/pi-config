const std = @import("std");

pub fn build(b: *std.Build) void {
    const target = b.standardTargetOptions(.{});
    const optimize = b.standardOptimizeOption(.{});

    // Domain-agnostic core module (native target for tests, C-ABI lib, and offline trainer).
    const core_mod = b.addModule("router_core", .{
        .root_source_file = b.path("src/root.zig"),
        .target = target,
        .optimize = optimize,
    });

    // Unit & numerical property tests.
    const core_tests = b.addTest(.{
        .root_module = core_mod,
    });
    const run_core_tests = b.addRunArtifact(core_tests);
    const test_step = b.step("test", "Run router core unit and numerical property tests");
    test_step.dependOn(&run_core_tests.step);

    // Portable zero-dependency WebAssembly core (wasm32-freestanding).
    const wasm_target = b.resolveTargetQuery(.{
        .cpu_arch = .wasm32,
        .os_tag = .freestanding,
    });
    const core_wasm_mod = b.createModule(.{
        .root_source_file = b.path("src/root.zig"),
        .target = wasm_target,
        .optimize = .ReleaseSmall,
    });
    const wasm_exe = b.addExecutable(.{
        .name = "router-core",
        .root_module = b.createModule(.{
            .root_source_file = b.path("src/wasm.zig"),
            .target = wasm_target,
            .optimize = .ReleaseSmall,
            .imports = &.{
                .{ .name = "router_core", .module = core_wasm_mod },
            },
        }),
    });
    wasm_exe.entry = .disabled;
    wasm_exe.rdynamic = true;

    const install_wasm = b.addInstallArtifact(wasm_exe, .{});
    const wasm_step = b.step("wasm", "Build portable wasm32-freestanding router-core.wasm");
    wasm_step.dependOn(&install_wasm.step);
    b.getInstallStep().dependOn(&install_wasm.step);

    // Native C-ABI static library (for Python ctypes/cffi, Rust, C/C++, Go consumers outside Pi).
    const c_lib = b.addLibrary(.{
        .linkage = .static,
        .name = "router_core",
        .root_module = b.createModule(.{
            .root_source_file = b.path("src/wasm.zig"),
            .target = target,
            .optimize = optimize,
            .imports = &.{
                .{ .name = "router_core", .module = core_mod },
            },
        }),
    });
    const install_lib = b.addInstallArtifact(c_lib, .{});
    const lib_step = b.step("lib", "Build native C-ABI static library");
    lib_step.dependOn(&install_lib.step);

    // Native offline trainer & Phase 1 leave-one-lab-out evaluator.
    const train_exe = b.addExecutable(.{
        .name = "router-train",
        .root_module = b.createModule(.{
            .root_source_file = b.path("src/train.zig"),
            .target = target,
            .optimize = optimize,
            .imports = &.{
                .{ .name = "router_core", .module = core_mod },
            },
        }),
    });
    const install_train = b.addInstallArtifact(train_exe, .{});
    const train_step = b.step("train", "Build native router-train CLI");
    train_step.dependOn(&install_train.step);
    const run_train = b.addRunArtifact(train_exe);
    run_train.addPassthruArgs();
    const run_train_step = b.step("run-train", "Build and run router-train");
    run_train_step.dependOn(&run_train.step);

    // Native public-only v1 artifact exporter (router-encoder.json + router-arms.json).
    const export_exe = b.addExecutable(.{
        .name = "router-export",
        .root_module = b.createModule(.{
            .root_source_file = b.path("src/export.zig"),
            .target = target,
            .optimize = optimize,
            .imports = &.{
                .{ .name = "router_core", .module = core_mod },
            },
        }),
    });
    const install_export = b.addInstallArtifact(export_exe, .{});
    const export_step = b.step("export", "Build native router-export CLI");
    export_step.dependOn(&install_export.step);
    const run_export = b.addRunArtifact(export_exe);
    run_export.addPassthruArgs();
    const run_export_step = b.step("run-export", "Build and run router-export");
    run_export_step.dependOn(&run_export.step);
}
