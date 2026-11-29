// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// scripts/shared/ts-diagnostics.mts — 类型诊断的解析与分类（覆盖层检查与逐域检查共用一份）
//
// 为什么共用：两处检查（覆盖层在暂存树里、源码域在仓库树里）要的是同一个口径——
// "什么算我们自己的错"必须只有一处定义，否则迟早分叉。
//
// 分类四桶：
//   · mine     = 我们的文件 + FAIL_CODES ⇒ 判失败；
//   · other    = 我们的文件 + 其它码 ⇒ 只计数（码与条数进日志）；
//   · upstream = 其它源码文件（上游源、被解析到的包源），以及覆盖层里落在上游原文行上的诊断 ⇒
//                只计数（覆盖层检查对 INTRINSIC_CODES 例外：那些码不看行号）；
//   · config   = 不是源码文件的诊断（tsconfig/编译器报错）⇒ 判失败：那意味着检查器没真跑。
export const TS_FILE = /\.(ts|tsx|mts|cts)$/i;

/**
 * 失败清单：这些码表示"我们自己的文件自相矛盾"，不依赖外部类型就能判定。
 * 其余码（TS2339 成员、TS2344 约束、TS2322 赋值…）依赖跨包类型来源的正确性，
 * 在本仓的解析环境里会误伤，先进日志；全量 TS 化后再纳入。
 */
export const FAIL_CODES = new Set([
  "TS2304", // Cannot find name —— 自由变量（清注释连带删了一行代码就是它）
  "TS2552", // Cannot find name（带拼写建议）
  "TS2305", // Module has no exported member —— 导入写错名
  "TS2551", // Property does not exist（带拼写建议）
  "TS2554", // Expected N arguments, but got M
  "TS2451", // Cannot redeclare block-scoped variable —— 同名声明两次
  "TS2300", // Duplicate identifier —— 同一名字引入/声明两次（含重复 import）
  "TS2393", // Duplicate function implementation —— 函数定义两份
  // 类型当值用：转译（不是类型检查）会把它抹成裸引用，构建、单测全过，运行时才 ReferenceError。
  // 两条都只看本文件的导入/声明形状，不依赖跨包类型来源，与上面那批同性质。
  "TS1361", // 'X' cannot be used as a value because it was imported using 'import type'
  "TS2693", // 'X' only refers to a type, but is being used as a value here
  "TS1005", // 语法错：期望某种记号
  "TS1109", // 语法错：表达式缺失
  "TS1128", // 语法错：声明或语句缺失
  "TS1160", // 语法错：模板字符串未闭合
  // 未使用家族：域配置把 noUnusedLocals 打开后由 tsc 报出。它只可能来自我们自己文件里的死
  // 导入/死声明（不依赖跨包类型来源，与上面那批同性质），所以直接拦。参数不查——
  // noUnusedParameters 各域保持关，回调里占位的形参不算错。
  "TS6133", // 声明了却从未被读取（导入、变量）
  "TS6138", // 属性声明了却从未被读取
  "TS6192", // 整条 import 声明都没被用到
  "TS6196", // 类型声明了却从未被用到
  "TS6198", // 解构出来的元素全都没被用到
  "TS6199", // 变量全都没被用到
  "TS6205", // 类型参数全都没被用到
]);

/** tsc 输出 → 诊断条目数组（纯函数；tsc 打印的路径相对其 cwd）。 */
export function parseTsDiagnostics(stdout) {
  const out: any[] = [];
  for (const raw of String(stdout || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(/^(.*?)\((\d+),(\d+)\):\s*(error|warning)\s+(TS\d+):\s*(.*)$/);
    if (!m) continue;
    out.push({
      file: m[1].replace(/\\/g, "/").replace(/^\.\//, ""),
      line: Number(m[2]),
      col: Number(m[3]),
      severity: m[4],
      code: m[5],
      message: m[6],
    });
  }
  return out;
}

/**
 * 诊断条目 + "这是不是我们的文件" → 四桶（纯函数）。
 * @param isOurs - 文件是否属于我们（源码域里的目录判定；覆盖层里的 overlay 文件判定）
 * @param isOurLine - 该条诊断是否落在我们自己写的那些行上（覆盖层用；缺省视为整文件都是我们的）
 */
export function classifyDiagnostics(entries, isOurs, isOurLine = (_entry) => true) {
  const mine: any[] = [];
  const other: any[] = [];
  const upstream: any[] = [];
  const config: any[] = [];
  for (const e of entries) {
    if (isOurs(e.file) && isOurLine(e)) (FAIL_CODES.has(e.code) ? mine : other).push(e);
    else if (TS_FILE.test(e.file)) upstream.push(e);
    else config.push(e);
  }
  return { mine, other, upstream, config };
}

/** 诊断列表 → 多行文本（日志/报错用）。 */
export function formatDiagnostics(list) {
  return (Array.isArray(list) ? list : [])
    .map((d) => `  - ${d.file}:${d.line}:${d.col} ${d.code} ${d.message}`)
    .join("\n");
}
