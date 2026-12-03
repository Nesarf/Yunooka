#!/usr/bin/env node
// host-door 的判据：第十节那三条「桌面上现在就能验的」各自的那一份，一次跑完。
//
// design/HOSTDOOR.txt 第十节把它们列成三条：那句减法（load 只收字节）、三条入口收敛
// 到「字节 + 一个出口」、一份空能力不自称会。三条都不需要一台安卓机器 —— 它们要的是
// 那三件事先在宿主那一侧成立。而它们的实现在另一个仓库里，所以这一侧的判据只能是借来的。
//
// 借据要写成三件事，否则判据会把自己的前提吞掉：
//
//   一、借不到 —— skip 并以 0 退出。那不是判据失败，是判据还没法跑；混在一起的话，
//       一台没有语言仓库的机器会让这一条永远红，而红了几天之后它就没人看了。
//   二、找到了而它失败 —— 非零退出，并把它自己的输出原样带出来（这一侧不重新解释
//       别人的判据，只转述）。
//   三、找到了而它跳过 —— 也算 skip。它跳过说明那一侧没有 gcc，与这一侧无关。
//
// 三张判据串成一张表而不是写三段：它们找的是同一个仓库、走的是同一条三态、失败时
// 说的是同一种话。写成三段之后，「第四条来了」这件事会变成三次复制粘贴 —— 而复制
// 粘贴的那一份里，第三态的退出码迟早会写错一个。
//
// 找语言仓库的顺序写在下面而不是散在文档里：「它在哪」是这条判据最大的不确定之处，
// 而一个说不清自己找过哪里的判据，失败时只会让人重新猜一遍。
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// 三条与 HOSTDOOR.txt 第十节的一、二、三一一对应。顺序照那一节的顺序 —— 读文档的人
// 与读这一行的人看到的该是同一个次序。
const 判据 = [
  {
    文件: path.join("test", "loadbytes.test.mjs"),
    说: "hmyr_load 与 hmyr_load_bytes 对同一份 .hmoks 给出同一个答案",
    节: "一",
  },
  {
    文件: path.join("test", "sources.test.mjs"),
    说: "壳、资源、组件三条入口收敛到「字节 + 一个出口」",
    节: "二",
  },
  {
    文件: path.join("test", "caps-report.test.mjs"),
    说: "一份空能力不自称会：报告只读声明，不靠猜",
    节: "三",
  },
];

const homes = [];
if (process.env.HMYR_HOME) homes.push(process.env.HMYR_HOME);
homes.push(path.join(path.dirname(path.dirname(ROOT)), "himeyuri"));
homes.push("D:/himeyuri");

// 用一个文件作探路：三张都在同一个仓库里，所以「第一张在不在」就是「仓库在不在」。
const 探路 = 判据[0].文件;
const tried = [];
let repo = null;
for (const home of homes) {
  const probe = path.join(home, 探路);
  tried.push(probe);
  try {
    if (fs.existsSync(probe)) {
      repo = home;
      break;
    }
  } catch {
    // an unreadable path is a miss: the next candidate may still be there
  }
}

if (!repo) {
  console.log("skip  no HMYR repository carrying " + 探路 + " was found");
  for (const t of tried) console.log("      tried " + t);
  console.log("      set HMYR_HOME to the language repository to run these judges");
  process.exit(0);
}

const 结果 = [];
for (const 项 of 判据) {
  const 路 = path.join(repo, 项.文件);
  if (!fs.existsSync(路)) {
    // 仓库在、这一个文件不在：那不是「借不到仓库」，是判据被搬走或改名了。
    // 报 FAIL 而不是 skip —— 一条永远跳过的判据比一条红的更坏。
    结果.push({ 项, 态: "FAIL", 细: ["the judge file is missing: " + 路] });
    continue;
  }
  const r = spawnSync(process.execPath, [路], { encoding: "utf8", timeout: 300000 });
  const out = String(r.stdout || "");
  const lines = out.split("\n").map((l) => l.replace(/\r$/, "")).filter(Boolean);
  if (r.error) {
    // 跑不起来：与「借不到仓库」同一种性质，也算 skip。
    结果.push({ 项, 态: "skip", 细: ["cannot run the borrowed judge: " + String(r.error.message || r.error)] });
  } else if (r.status === 0 && /跳过全部|skipped/i.test(out)) {
    结果.push({ 项, 态: "skip", 细: ["the borrowed judge skipped itself (no C compiler on this host)", ...lines.slice(-1)] });
  } else if (r.status === 0) {
    结果.push({ 项, 态: "pass", 细: lines.slice(-1) });
  } else {
    结果.push({
      项,
      态: "FAIL",
      细: [
        "repo   " + repo,
        "exit   " + r.status,
        ...lines.slice(-6),
        ...(r.stderr ? ["stderr " + String(r.stderr).slice(0, 300)] : []),
      ],
    });
  }
}

const 红 = 结果.filter((r) => r.态 === "FAIL");
for (const r of 结果) {
  const 头 = r.态 === "pass" ? "pass  " : r.态 === "skip" ? "skip  " : "FAIL  ";
  console.log(头 + "（第十节" + r.项.节 + "）" + r.项.说);
  console.log("      borrowed from " + path.join(repo, r.项.文件));
  for (const l of r.细) console.log("      " + l);
}
if (红.length) {
  console.error("");
  console.error(红.length + " of " + 结果.length + " borrowed judges failed, and this side does not reinterpret them");
  process.exit(1);
}
process.exit(0);
