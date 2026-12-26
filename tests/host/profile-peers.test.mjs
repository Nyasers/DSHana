// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// tests/host/profile-peers.test.mjs — profile 插件的 peer 原生解析链接（packages/host/src/profile-peers.ts）
//
// 按需 bundle 装在 profile/node_modules 里，peer 不落盘；Worker 的静态 import 在 bootstrap 之前解析，
// 走 Node 原生查找。这里钉住：从 profile 依赖闭包收集 peer、只补 profile 没有且安装树里有的、
// 链接落在 <profiles>/node_modules 且 realpath 指向安装树、幂等、失败放行。
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

import {
  collectProfilePeerNames,
  ensureProfilePeerLinks,
  findInstallationPackageDir,
} from "../../packages/host/src/profile-peers.ts";

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
}

function writePackage(dir, manifest) {
  writeJson(join(dir, "package.json"), manifest);
}

/** 造一棵最小安装树 + profile：返回 { root, profileDir, installAnchor, installRoot }。 */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "profile-peers-"));
  const installRoot = join(root, "install", "node_modules");
  const installAnchor = join(installRoot, "@deepseek-ai", "dsh", "package.json");
  writePackage(join(installRoot, "@deepseek-ai", "dsh"), { name: "@deepseek-ai/dsh", version: "0.4.0-alpha.1" });
  writePackage(join(installRoot, "@deepseek-ai", "dsh-error"), { name: "@deepseek-ai/dsh-error", version: "0.4.0-alpha.1" });
  writePackage(join(installRoot, "plain-peer"), { name: "plain-peer", version: "1.0.0" });

  const home = join(root, "home");
  const profileDir = join(home, "profiles", "dshana");
  writeJson(join(profileDir, "package.json"), {
    name: "dsh-profile-dshana",
    private: true,
    dependencies: { "@deepseek-ai/dsh-bundle-a": "0.4.0-alpha.1" },
  });
  // 直接依赖 A：peer 缺 @deepseek-ai/dsh-error 与 already-local；依赖 B。
  writePackage(join(profileDir, "node_modules", "@deepseek-ai", "dsh-bundle-a"), {
    name: "@deepseek-ai/dsh-bundle-a",
    version: "0.4.0-alpha.1",
    dependencies: { "@deepseek-ai/dsh-plugin-b": "0.4.0-alpha.1" },
    peerDependencies: { "@deepseek-ai/dsh-error": "0.4.0-alpha.1", "already-local": "1.0.0" },
  });
  // 传递依赖 B：peer 缺 plain-peer，另有一个安装树也没有的可选 peer。
  writePackage(join(profileDir, "node_modules", "@deepseek-ai", "dsh-plugin-b"), {
    name: "@deepseek-ai/dsh-plugin-b",
    version: "0.4.0-alpha.1",
    peerDependencies: { "plain-peer": "1.0.0", "optional-missing": "1.0.0" },
  });
  // profile 自己已有 already-local：不补链接。
  writePackage(join(profileDir, "node_modules", "already-local"), { name: "already-local", version: "1.0.0" });

  return { root, profileDir, installAnchor, installRoot };
}

test("collectProfilePeerNames：沿 profile 依赖闭包收集 peer", () => {
  const { root, profileDir } = fixture();
  try {
    assert.deepEqual([...collectProfilePeerNames(profileDir)].sort(), [
      "@deepseek-ai/dsh-error",
      "already-local",
      "optional-missing",
      "plain-peer",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("findInstallationPackageDir：找到安装树里的包，找不到返回 null", () => {
  const { root, installAnchor } = fixture();
  try {
    assert.equal(findInstallationPackageDir(installAnchor, "@deepseek-ai/dsh-error"), realpathSync(join(root, "install", "node_modules", "@deepseek-ai", "dsh-error")));
    assert.equal(findInstallationPackageDir(installAnchor, "plain-peer"), realpathSync(join(root, "install", "node_modules", "plain-peer")));
    assert.equal(findInstallationPackageDir(installAnchor, "optional-missing"), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ensureProfilePeerLinks：只补缺失且安装树有的 peer，链接落在 <profiles>/node_modules", () => {
  const { root, profileDir, installAnchor, installRoot } = fixture();
  try {
    const infos = [];
    const warns = [];
    const result = ensureProfilePeerLinks({
      profileDir,
      installAnchor,
      log: { info: (m) => infos.push(m), warn: (m) => warns.push(m) },
    });
    assert.equal(result.status, "done");
    assert.deepEqual(result.linked.map((i) => i.name).sort(), ["@deepseek-ai/dsh-error", "plain-peer"]);
    assert.equal(warns.length, 0);
    assert.equal(infos.length, 2);

    const fallback = join(root, "home", "profiles", "node_modules");
    for (const name of ["@deepseek-ai/dsh-error", "plain-peer"]) {
      const linkPath = join(fallback, name);
      assert.equal(existsSync(linkPath), true, name);
      assert.equal(realpathSync(linkPath), realpathSync(join(installRoot, name)));
      assert.equal(JSON.parse(readFileSync(join(linkPath, "package.json"), "utf8")).name, name);
    }
    // 已有本地包与安装树没有的 peer 都不建链接
    assert.equal(existsSync(join(fallback, "already-local")), false);
    assert.equal(existsSync(join(fallback, "optional-missing")), false);
    // profile 自己的 node_modules 不被改动
    assert.equal(existsSync(join(profileDir, "node_modules", "@deepseek-ai", "dsh-error")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ensureProfilePeerLinks：重复调用不重复建链接（幂等）", () => {
  const { root, profileDir, installAnchor } = fixture();
  try {
    const first = ensureProfilePeerLinks({ profileDir, installAnchor });
    assert.equal(first.status, "done");
    const second = ensureProfilePeerLinks({ profileDir, installAnchor });
    assert.equal(second.status, "noop");
    assert.deepEqual(second.linked, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ensureProfilePeerLinks：没有依赖或清单不可读时返回 skipped/noop 而不抛", () => {
  const root = mkdtempSync(join(tmpdir(), "profile-peers-empty-"));
  try {
    const empty = join(root, "home", "profiles", "empty");
    mkdirSync(empty, { recursive: true });
    writeJson(join(empty, "package.json"), { name: "empty", private: true, dependencies: {} });
    const noop = ensureProfilePeerLinks({ profileDir: empty, installAnchor: join(root, "no-install", "package.json") });
    assert.equal(noop.status, "noop");

    const missing = join(root, "home", "profiles", "missing");
    mkdirSync(missing, { recursive: true });
    const warns = [];
    const skipped = ensureProfilePeerLinks({
      profileDir: missing,
      installAnchor: join(root, "no-install", "package.json"),
      log: { warn: (m) => warns.push(m) },
    });
    assert.equal(skipped.status, "skipped");
    assert.equal(warns.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
