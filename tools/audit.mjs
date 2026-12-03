#!/usr/bin/env node
// 仓库自检：六件与「机器做得对不对」无关、但会让判据本身失效的事。
//
// 一、判据定义了却没被引用 —— 那种判据永远不跑，也永远不红。这一份检查存在的理由就是
//     它：一个写得对但没挂上去的判据，比一个写错的判据更安静。
// 二、PLAN 的 after 引用指向不存在的目标 —— 那样的依赖图不是图。
// 三、design/*.txt 里出现 markdown 记号 —— 那些文件是纯文本；混进 markdown 之后，读的
//     人会以为它在渲染，而它不会。
// 四、event= 行打了却没人读 —— 一条没人看的诊断，与一条永不触发的判据一样沉默。
// 五、design/LANGS.txt 第二节那几个数与盘上对不上 —— 语言分层的账，算法在
//     tools/langs.mjs，这一份只把它并进同一次报告；两处各写一遍迟早会给出两个答案。
// 六、主链上有被注释掉的 call 而没写理由 —— 那种判据从「跑着但不红」变成「根本不在
//     链上」，而前面五条都看不见它：第一条查的是「名字出现过没有」，注释行里的名字
//     照样算数。所以一条 call 被摘掉之后整份报告照旧通过，那才是它最坏的样子。
//
// 它不进 run.mjs 的那条链：那条链验的是这台机器，这一份验的是我们写下来的东西有没有
// 自相矛盾。两者都会红，但红的含义不同 —— 混在一起会让「机器坏了」与「文档写歪了」
// 长得一样。

import fs from "node:fs";
import path from "node:path";
import { 分层账 } from "./langs.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const 结果 = [];

const 判 = (名字, 通过, 说明) => {
  结果.push({ 名字, 通过, 说明 });
};

// ---- 一、判据有没有挂上去 ----
//
// 「判据」在这里指 run.mjs 里以 成 结尾的那些变量。它们全都在一条（或几条）&& 链上，
// 所以判断的办法是「定义行之外还有没有出现」。
const 跑 = fs.readFileSync(path.join(ROOT, "tools", "run.mjs"), "utf8");
const 定义 = new Map();
for (const m of 跑.matchAll(/^const\s+([A-Za-z_\u4e00-\u9fa5][\w\u4e00-\u9fa5]*)\s*=/gm)) {
  定义.set(m[1], m.index);
}
const 全部判据 = [...定义.keys()].filter((n) => /成$/.test(n));
const 死判据 = [];
for (const n of 全部判据) {
  const 次 = (跑.match(new RegExp("(?<![A-Za-z_\\u4e00-\\u9fa5])" + n + "(?![A-Za-z_\\u4e00-\\u9fa5])", "g")) || []).length;
  if (次 <= 1) 死判据.push(n);
}
判(
  "判据都挂了",
  死判据.length === 0,
  全部判据.length + " 个判据，" + (死判据.length ? "没有引用的：" + 死判据.join("、") : "每一个都在某条链上"),
);

// ---- 二、PLAN 的 after 指着存在的目标吗 ----
const 计划 = JSON.parse(fs.readFileSync(path.join(ROOT, "design", "PLAN.json"), "utf8"));
const 名字集 = new Set(计划.goals.map((g) => g.id));
const 断链 = [];
for (const g of 计划.goals) {
  for (const a of g.after || []) {
    if (!名字集.has(a)) 断链.push(g.id + " -> " + a);
  }
}
判(
  "PLAN 的依赖能解析",
  断链.length === 0,
  计划.goals.length + " 个目标，" + (断链.length ? "断的：" + 断链.join("、") : "after 全部指向存在的目标"),
);

// ---- 三、design 里没有 markdown ----
//
// 只查明显的记号：行首的 #、表格的 |---、加粗、以及 ``` 代码围栏。那几种混进纯文本
// 之后最容易被误读成「它该渲染」。
//
// 加粗用全文匹配而不是逐行：这个检查的头一版是逐行的，而 LAYERS 里有一对星号跨了两行，
// 于是那一处留了下来，而检查报了「十七个文件都没有」。全文匹配才看得见跨行的。
const 设计目录 = path.join(ROOT, "design");
const 设计文件 = fs.readdirSync(设计目录).filter((f) => f.endsWith(".txt"));
const 带毒 = [];
for (const 名 of 设计文件) {
  const 文 = fs.readFileSync(path.join(设计目录, 名), "utf8");
  const 行 = 文.split(/\r?\n/);
  for (let i = 0; i < 行.length; i++) {
    const s = 行[i];
    if (/^#{1,6}\s/.test(s) || /^\|?[\s-]*\|[\s:|-]+\|?\s*$/.test(s) || /^```/.test(s)) {
      带毒.push(名 + ":" + (i + 1));
      break;
    }
  }
  // 加粗可能跨行，所以单独全文找一次。
  if (!带毒.some((x) => x.startsWith(名 + ":")) && /\*\*[^*]+\*\*/.test(文)) {
    const 处 = (文.match(/\*\*[^*]+\*\*/g) || []).length;
    带毒.push(名 + "（" + 处 + " 处加粗）");
  }
}
// 文件数用实际的，不写字面量：这一条原先写的是「十七个文件都没有」，而 design 里加到第
// 十八个之后它照旧报十七 —— 一条检查说了一个自己没数过的数，那正是它该防的那类话。
判("design 是纯文本", 带毒.length === 0,
  带毒.length ? "有 markdown 记号：" + 带毒.join("、") : 设计文件.length + " 个文件都没有");

// ---- 四、每个 event= 行都有人读 ----
//
// 这一条与第一条方向相反。第一条问「判据有没有挂上去」，这一条问「这一行有没有人看」。
// 两者是同一个病的两面：一条打了没人读的 event 行，与一条挂了但永不触发的判据一样，
// 都会在出事的时候保持沉默。
//
// 只查 event= 开头的行，不查所有串口输出：诊断行（比如 myon2 dbg）是给人看的、不是给
// 判据看的，而把诊断也纳入要求会把这条检查逼成一个负担。
const 二段源 = fs.readFileSync(path.join(ROOT, "boot", "stage2.asm"), "utf8");
const 事件名 = [...new Set(
  [...二段源.matchAll(/db "Yunooka: event=([A-Za-z0-9._-]+)/g)].map((m) => m[1]),
)];
const 无人读 = 事件名.filter((e) => !跑.includes(e));
判(
  "每个 event 都有人读",
  无人读.length === 0,
  事件名.length + " 个事件，" + (无人读.length ? "没人读的：" + 无人读.join("、") : "每一个都在 run.mjs 里被查过"),
);

// ---- 五、语言分层的账与盘上对得上 ----
//
// 这一条与上面四件不同：它数的是这个仓库由哪些语言构成，而那几个数写在
// design/LANGS.txt 第二节里。算法在 tools/langs.mjs，这里只把它的结果并进同一次报告 ——
// 两处各写一遍算法，迟早会给出两个不同的答案，而那时没人知道该信哪一个。
for (const r of 分层账) 判(r.名字, r.通过, r.说明);

// ---- 六、主链上没有暗摘的判据 ----
//
// 这一条与第一条是一对，补的是第一条看不见的那一块：第一条查「判据名出现过没有」，而
// 注释行里的名字照样算数 —— 于是一条 call 被注释掉之后，前面五条检查全部照旧通过。
// 2026 那一轮 run_docs_after_full 与 run_proc_switch_test 各自在注释里躺了好几轮，而这份
// 报告从头到尾说「通过」。一份在最该说话的时候沉默的自检，比没有自检更坏，因为它会
// 让「你没看见」变成「不存在」。
//
// 形态定成「暂摘 <判据名> —— <理由>」：认「暂摘」这两个字，理由写在破折号之后。
// 摘一条判据本身是合法操作（调试时天天要做），要拦的是「摘了而没人知道为什么」——
// 那两种在源码里长得一模一样，所以要求把意图写出来。
const 暗摘 = [];
{
  const 行 = 二段源.split(/\r?\n/);
  for (let i = 0; i < 行.length; i++) {
    const m = /^\s*;\s*call\s+(run_\w+)/.exec(行[i]);
    if (!m) continue;
    if (!/暂摘/.test(行[i])) 暗摘.push(m[1] + "（第 " + (i + 1) + " 行）");
  }
}
判(
  "没有暗摘的判据",
  暗摘.length === 0,
  暗摘.length
    ? "注释里的 call，没写暂摘理由：" + 暗摘.join("、")
    : "主链上没有注释掉的 call",
);

// ---- 报告 ----
let 坏 = 0;
for (const r of 结果) {
  if (!r.通过) 坏++;
  console.log((r.通过 ? "通过  " : "不通过") + "  " + r.名字 + " —— " + r.说明);
}
if (坏) {
  console.log("");
  console.log(坏 + " 项不通过。它们说的是「写下来的东西自相矛盾」，不是「机器有问题」。");
  process.exit(1);
}
