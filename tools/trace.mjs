// .hex 位图 → 一段字形描述（第四档判据要的那个数据源）。
//
// 第四档的原话是「同一个字符的位图与描述，在十六像素上逐点比较」。要让这句话有内容，
// 两条路的数据必须来自同一个源、而经过不同的加工：
//   位图那条路 —— Unifont 的 .hex 直接打包进 font.hmft，固件按块读、按码点查、铺成像素。
//   描述那条路 —— 这个工具把同一份 .hex 反推成命令串，固件解析、缩放、填充。
// 同源，不同路。手写一段「看起来像某字符」的描述不算：那样比的是我的手，不是两条路。
//
// 反推用逐行区间，不是轮廓跟踪。这一格要证明的是「两条渲染路径收敛到同一片像素」，而逐行
// 区间能精确复现位图、实现只有几十行、判据可以取得很强。轮廓跟踪能给出更好看的形状，但
// 那是矢量化，是另一件工程；把两件事混在一起，「填错了」与「轮廓提取得不够好」就会长得
// 一样，而它们该是两个不同的红。
//
// 坐标空间 1024 单位，不是一千。十六行像素要求每一格落在整数上：1024 除 16 得 64、除 8
// 得 128；一千除 16 是 62.5，而坐标在解析那一侧被截断成整数，十六行累积下来就是错行。
// PostScript 用一千是因为它跟着排版的习惯，而这一层要的是「整数格」。

import fs from "node:fs";
import { pathToFileURL } from "node:url";

export const 行高 = 16;
export const UPM = 1024;

// 一行 .hex：「码点:位图十六进制」。位图长度决定宽度 —— 十六行，每行 byteCount 字节，
// 所以 32 个十六进制字符是八宽，64 个是十六宽。
export function 解析行(文字) {
  const m = /^([0-9A-Fa-f]{4,6}):([0-9A-Fa-f]+)$/.exec(文字.trim());
  if (!m) return null;
  const 每行hex = m[2].length / 行高;
  if (!Number.isInteger(每行hex) || 每行hex < 2 || 每行hex % 2 !== 0) return null;
  const 每行字节 = 每行hex / 2;
  const 宽 = 每行字节 * 8;
  const 字节 = [];
  for (let i = 0; i < m[2].length; i += 2) 字节.push(parseInt(m[2].slice(i, i + 2), 16));
  return { 码点: parseInt(m[1], 16), 宽, 每行字节, 字节 };
}

// 某一行里连续的亮格，返回 [起, 止) 的列区间。位图约定与固件一致：bit 7 是最左列。
export function 亮段(位图, 行) {
  const { 宽, 每行字节, 字节 } = 位图;
  const 段 = [];
  let 起 = -1;
  for (let 列 = 0; 列 < 宽; 列++) {
    const 字节值 = 字节[行 * 每行字节 + (列 >> 3)];
    const 亮 = (字节值 >> (7 - (列 & 7))) & 1;
    if (亮 && 起 < 0) 起 = 列;
    if (!亮 && 起 >= 0) { 段.push([起, 列]); 起 = -1; }
  }
  if (起 >= 0) 段.push([起, 宽]);
  return 段;
}

// 一个位图 → 一串矩形命令。每行一段是一个独立的小环，多个环靠奇偶规则自己处理洞 ——
// 一个「あ」的外圈与中间那一点的空处，在一条扫描线上给出四个交点，成对填之后正好是它。
export function 反推(位图) {
  const 每格 = UPM / 行高;
  const 命令 = [];
  for (let 行 = 0; 行 < 行高; 行++) {
    const 下 = (行高 - 行) * 每格;
    const 上 = (行高 - 行 - 1) * 每格;
    for (const [起, 止] of 亮段(位图, 行)) {
      const 左 = Math.round(起 * UPM / 位图.宽);
      const 右 = Math.round(止 * UPM / 位图.宽);
      命令.push("M " + 左 + "," + 下 + " L " + 右 + "," + 下
        + " L " + 右 + "," + 上 + " L " + 左 + "," + 上 + " Z");
    }
  }
  return 命令.join(" ");
}

// 把描述读回成格子集合。自测靠它：反推出来的东西再读回来，应当与位图的亮格一一对上 ——
// 这是「反推没有丢格、也没有多格」，而它不需要固件就能验。
export function 读回格子(命令串, 宽) {
  const 格 = new Set();
  const re = /M (\d+),(\d+) L (\d+),(\d+) L (\d+),(\d+) L (\d+),(\d+) Z/g;
  let m;
  while ((m = re.exec(命令串)) !== null) {
    const 左 = Math.round(Number(m[1]) * 宽 / UPM);
    const 右 = Math.round(Number(m[3]) * 宽 / UPM);
    // 从 y 求行号：y 向上，y=UPM 是第 0 行的顶，y=0 是第 15 行的底。所以「y 越大行号越小」，
    // 矩形的下边（较大的 y）给起始行，上边（较小的 y）给结束行 —— 这两个名字写反过一次，
    // 循环一次也不执行，症状是「读回 0 格」。
    const 起行 = 行高 - Math.round(Number(m[2]) * 行高 / UPM);
    const 止行 = 行高 - Math.round(Number(m[6]) * 行高 / UPM);
    for (let 行 = 起行; 行 < 止行; 行++) {
      for (let 列 = 左; 列 < 右; 列++) 格.add(行 + "," + 列);
    }
  }
  return 格;
}

export function 位图格子(位图) {
  const 格 = new Set();
  for (let 行 = 0; 行 < 行高; 行++) {
    for (const [起, 止] of 亮段(位图, 行)) {
      for (let 列 = 起; 列 < 止; 列++) 格.add(行 + "," + 列);
    }
  }
  return 格;
}

function 自测() {
  const 样 = [
    ["方块 16 宽", 16, Array(16).fill("FFFF")],
    ["方块 8 宽", 8, Array(16).fill("FF")],
    ["竖条 8 宽", 8, Array(16).fill("18")],
    ["两段的那一行", 16, Array(16).fill("0F0F")],
  ];
  let 过 = 0;
  for (const [名字, 宽, 行] of 样) {
    const 位图 = 解析行("0041:" + 行.join(""));
    if (位图 === null || 位图.宽 !== 宽) { console.log("解析不对: " + 名字); continue; }
    const 命令 = 反推(位图);
    const 原 = 位图格子(位图);
    const 回 = 读回格子(命令, 宽);
    const 同 = 原.size === 回.size && [...原].every((k) => 回.has(k));
    const 段数 = 命令.split("M ").length - 1;
    console.log(名字 + "  亮 " + 原.size + " 格，命令 " + 段数 + " 段，读回 " + 回.size
      + " 格" + (同 ? "  —— 逐格相同" : "  —— 不同"));
    if (同) 过++;
  }
  console.log("自测 " + 过 + " / " + 样.length);
  return 过 === 样.length;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [路, 码点] = process.argv.slice(2);
  if (!路) {
    const 好 = 自测();
    process.exit(好 ? 0 : 1);
  }
  const 行们 = fs.readFileSync(路, "utf8").split(/\r?\n/);
  const 要 = 码点 ? parseInt(码点, 16) : null;
  let 出 = 0;
  for (const 一行 of 行们) {
    const 位图 = 解析行(一行);
    if (位图 === null) continue;
    if (要 !== null && 位图.码点 !== 要) continue;
    console.log(位图.码点.toString(16).toUpperCase().padStart(4, "0") + ":" + 反推(位图));
    出++;
  }
  if (出 === 0) console.log("没找到那一行");
}
