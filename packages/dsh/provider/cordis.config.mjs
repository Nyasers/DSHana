// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// @dshana/dsh-provider 自持构建描述（学官方 dsh 组织：配置随源码走）。
// 消费方：packages/app/src/cordis.ts（package.json build:cordis）扫描本文件 → packages/app/src/cordis/* preset。
// 约定：本文件存在 = 该包有 service 半（index.js，rolldown 打包，默认开）；client 半
// （浏览器端 client.js，rolldown closure-factory）按需声明——本包无 client 半。
export default {};
