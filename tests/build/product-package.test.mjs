// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// tests/build/product-package.test.mjs — 交付树的包清单契约
// （scripts/release/pack/assert.mts 的 assertNoProductPackage + scripts/release/pack/ship-manifest.mts
//  的 stagingManifest）
//
// 守两件事。其一：安装树里不得出现 package.json——App 入口是 bin/app.mjs，Node 按扩展名就判 ESM，
// 包根没有需要它定 type 的地方；它出现只可能是构建面字段（scripts / devDependencies /
// packageManager / imports / 内核声明）混进交付。其二：工位清单只活在 .tmp/pkg-root/ 那次干净
// 安装里，字段是实体四项（含 packageManager）+ host 派生的运行时依赖（内核声明住 host，不抄第二份）。
//
// packageManager 看似构建面字段，但工位清单不进交付（交付树根没有 package.json），它在这里是
// 反方向的闸：**必须**带上，否则工位那次 install 会落到宿主机全局 pnpm。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertNoProductPackage } from "../../scripts/release/pack/assert.mts";
import { stagingManifest } from "../../scripts/release/pack/ship-manifest.mts";

const VERSION = "1.0.0-rc.17+dsh-0.1.6-alpha.2";

function withDist(contents, fn) {
  const dir = mkdtempSync(join(tmpdir(), "dshana-pkg-"));
  try {
    if (contents !== undefined) writeFileSync(join(dir, "package.json"), JSON.stringify(contents, null, 2));
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("交付树没有 package.json（App 安装树形态）：放行", () => {
  withDist(undefined, (dir) => {
    assert.doesNotThrow(() => assertNoProductPackage(dir));
  });
});

test("交付树出现 package.json 就拒包（无论字段是构建面还是实体项）", () => {
  for (const contents of [
    { name: "dshana", version: VERSION, type: "module" },
    { name: "dshana", version: VERSION, type: "module", scripts: { build: "node packages/app/src/build.ts" } },
    { devDependencies: { typescript: "^7.0.2" }, packageManager: "pnpm@12.3.4" },
    { version: VERSION, type: "module", dependencies: { "@deepseek-ai/dsh": "0.1.6-alpha.2" } },
  ]) {
    withDist(contents, (dir) => {
      assert.throws(() => assertNoProductPackage(dir), /出现了 package\.json/, JSON.stringify(contents));
    });
  }
});

test("stagingManifest：实体字段 + host 派生的运行时依赖，版本跟随入参", async () => {
  const { dshPin, shipDependencies, shipOptionalDependencies } = await import("../../scripts/shared/version.mts");
  const staging = stagingManifest(VERSION);
  assert.deepEqual(Object.keys(staging).sort(), ["dependencies", "name", "optionalDependencies", "packageManager", "type", "version"]);
  assert.equal(staging.name, "dshana");
  assert.equal(staging.version, VERSION);
  assert.equal(staging.type, "module", "工位里 pnpm 与 node 都按 ESM 读它");
  // packageManager 必须随工位清单走：工位里那次 install 以 --dir 从仓库根起跳，pnpm 按
  // 「工作目录 → 向上第一份 package.json」取版本，缺了它就落到宿主机全局 pnpm，
  // 而那棵树是直接进 zip 的——构建机换一台就可能装出另一棵。
  const repoPkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  assert.equal(staging.packageManager, repoPkg.packageManager, "工位 pnpm 版本必须与仓库钉的一致");
  assert.match(String(staging.packageManager), /^pnpm@\d/, "packageManager 必须是 pnpm 声明");
  assert.deepEqual(staging.dependencies, shipDependencies());
  assert.deepEqual(staging.optionalDependencies, shipOptionalDependencies());
  assert.ok(dshPin(), "host 应声明 @deepseek-ai/dsh");
  assert.equal(staging.dependencies["@deepseek-ai/dsh"], dshPin(), "工位清单的内核声明从 host 派生");
});

test("stagingManifest 的依赖剔除 workspace 在仓项（交付面只留发布版号）", async () => {
  const { shipDependencies } = await import("../../scripts/shared/version.mts");
  for (const [name, spec] of Object.entries(shipDependencies())) {
    assert.ok(!String(spec).startsWith("workspace:"), `${name} 是 workspace 在仓项，不该进交付面`);
  }
  const staging = stagingManifest(VERSION);
  assert.ok(staging.dependencies && Object.keys(staging.dependencies).length > 0, "工位清单不能没有依赖");
});
