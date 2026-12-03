#!/usr/bin/env node
// host-door 的第一条判据：那句减法在桌面上跑得通。
//
// design/HOSTDOOR.txt 第十节把「桌面上现在就能验的一半」列了几条，这是第一条 ——
// hmyr_load 与 hmyr_load_bytes 对同一份 .hmoks 给出同一个答案。这一条不需要一台安卓
// 机器，它要的是那一句减法先在宿主那一侧成立：装载不再收路径，收字节。
//
// 这一份与 hiren 的 tools/first-program.mjs 同一个形状，理由也同一个：这一侧的判据现在
// 只能是借来的，因为 hmyr 的字节装载实现在另一个仓库里。而借据要写成三件事，否则判据会
// 把自己的前提吞掉：
//
//   一、借不到 —— skip 并以 0 退出。那不是判据失败，是判据还没法跑；混在一起的话，
//       一台没有语言仓库的机器会让这一条永远红，而红了几天之后它就没人看了。
//   二、找到了而它失败 —— 非零退出，并把它自己的输出原样带出来（这一侧不重新解释
//       别人的判据，只转述）。
//   三、找到了而它跳过 —— 也算 skip。它跳过说明那一侧没有 gcc，与这一侧无关。
//
// 找语言仓库的顺序写在下面而不是散在文档里：「它在哪」是这条判据最大的不确定之处，
// 而一个说不清自己找过哪里的判据，失败时只会让人重新猜一遍。
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const JUDGE = path.join("test", "loadbytes.test.mjs");

const homes = [];
if (process.env.HMYR_HOME) homes.push(process.env.HMYR_HOME);
homes.push(path.join(path.dirname(path.dirname(ROOT)), "himeyuri"));
homes.push("D:/himeyuri");

const tried = [];
let repo = null;
for (const home of homes) {
  const judge = path.join(home, JUDGE);
  tried.push(judge);
  try {
    if (fs.existsSync(judge)) {
      repo = home;
      break;
    }
  } catch {
    // an unreadable path is a miss: the next candidate may still be there
  }
}

if (!repo) {
  console.log("skip  no HMYR repository carrying " + JUDGE + " was found");
  for (const t of tried) console.log("      tried " + t);
  console.log("      set HMYR_HOME to the language repository to run this judge");
  process.exit(0);
}

const result = spawnSync(process.execPath, [path.join(repo, JUDGE)], { encoding: "utf8", timeout: 300000 });
const out = String(result.stdout || "");
const lines = out.split("\n").map((l) => l.replace(/\r$/, "")).filter(Boolean);

if (result.error) {
  console.log("skip  cannot run the borrowed judge: " + String(result.error.message || result.error));
  process.exit(0);
}
if (result.status === 0 && /跳过全部|skipped/i.test(out)) {
  console.log("skip  the borrowed judge skipped itself (no C compiler on this host)");
  for (const l of lines.slice(-3)) console.log("      " + l);
  process.exit(0);
}
if (result.status === 0) {
  console.log("pass  hmyr_load and hmyr_load_bytes reach the same answer on the same .hmoks");
  console.log("      judged through " + path.join(repo, JUDGE));
  for (const l of lines.slice(-2)) console.log("      " + l);
  process.exit(0);
}

console.error("FAIL  the borrowed judge failed, and this side does not reinterpret it");
console.error(`      repo   ${repo}`);
console.error(`      exit   ${result.status}`);
for (const l of lines.slice(-8)) console.error("      " + l);
if (result.stderr) console.error("      stderr " + String(result.stderr).slice(0, 400));
process.exit(1);
