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

// 轮廓：把亮格的边界走成一圈一圈，而不是逐行切矩形。
//
// 逐行区间能精确复现位图（那是它存在的理由），但它不是「轮廓」—— 它是位图的转录，一行一段
// 小矩形叠出来的。真正的轮廓是绕边界走一圈：上升、右转、下降、左转，一个环几十个顶点，
// 而每个顶点都是一个转角。
//
// 做法是「有向边 + 串环」：每个亮格的四条边里，邻居是暗的那几条才是边界；给每条边界边
// 一个方向（顺时针绕亮格，屏幕坐标 y 向下），然后从任一条边出发、沿着终点一路串下去。
// 自接触的点会有两条出边，那里按「直行 > 右转 > 左转 > 掉头」选 —— 直行优先让对角的两个
// 亮格分成两个环，而奇偶规则正好需要它们分开。
//
// 出来的是「格坐标」的顶点（0..宽, 0..行高），转成描述坐标由调用者做。
export function 轮廓(位图) {
  const { 宽, 每行字节, 字节 } = 位图;
  const 亮 = (r, c) => (r < 0 || r >= 行高 || c < 0 || c >= 宽 ? 0
    : (字节[r * 每行字节 + (c >> 3)] >> (7 - (c & 7))) & 1);
  const 键 = (x, y) => x + "," + y;

  const 出边 = new Map();
  const 加边 = (x1, y1, x2, y2) => {
    const k = 键(x1, y1);
    if (!出边.has(k)) 出边.set(k, []);
    出边.get(k).push([x2, y2]);
  };
  for (let r = 0; r < 行高; r++) {
    for (let c = 0; c < 宽; c++) {
      if (!亮(r, c)) continue;
      if (!亮(r - 1, c)) 加边(c, r, c + 1, r);             // 上边：向右
      if (!亮(r, c + 1)) 加边(c + 1, r, c + 1, r + 1);     // 右边：向下
      if (!亮(r + 1, c)) 加边(c + 1, r + 1, c, r + 1);     // 下边：向左
      if (!亮(r, c - 1)) 加边(c, r + 1, c, r);             // 左边：向上
    }
  }

  const 方向序 = (由, 到) => {
    const dx = Math.sign(到[0] - 由[0]);
    const dy = Math.sign(到[1] - 由[1]);
    return ["1,0", "0,1", "-1,0", "0,-1"].indexOf(dx + "," + dy);
  };
  const 选边 = (前, 现在, 候选) => {
    const 入 = 方向序(前, 现在);
    // 直行 0、右转 1、掉头 2、左转 3 —— 小的优先
    const 分 = (到) => {
      const 出 = 方向序(现在, 到);
      const 差 = (出 - 入 + 4) % 4;
      return 差 === 0 ? 0 : 差 === 1 ? 1 : 差 === 2 ? 2 : 3;
    };
    return 候选.slice().sort((a, b) => 分(a) - 分(b))[0];
  };

  const 用过 = new Set();
  const 环们 = [];
  for (const [起键, 边们] of 出边) {
    for (const 终 of 边们) {
      const ek = 起键 + ">" + 键(终[0], 终[1]);
      if (用过.has(ek)) continue;
      用过.add(ek);
      const 起 = 起键.split(",").map(Number);
      const 点 = [起];
      let 前 = 起;
      let 现在 = 终;
      let 守卫 = 0;
      while (!(现在[0] === 起[0] && 现在[1] === 起[1])) {
        if (++守卫 > 8192) break;
        点.push(现在);
        const k = 键(现在[0], 现在[1]);
        const 候选 = (出边.get(k) || []).filter(([x, y]) => !用过.has(k + ">" + 键(x, y)));
        if (候选.length === 0) break;
        const 选 = 选边(前, 现在, 候选);
        用过.add(k + ">" + 键(选[0], 选[1]));
        前 = 现在;
        现在 = 选;
      }
      环们.push(点);
    }
  }
  return 环们;
}

// 轮廓 → 命令串。与 反推 的区别不是格式，是那个东西本身：逐行版是「位图的转录」，
// 每一行一段小矩形；轮廓版是绕边界走一圈，一个环几十个顶点，而每个顶点是一个转角。
//
// 坐标转换：格坐标 (x, y)（y 向下）→ 描述坐标 (x·UPM/宽, (16-y)·UPM/16)（y 向上）。
export function 反推轮廓(位图) {
  const 环 = 轮廓(位图).map(化简);
  const 每格x = UPM / 位图.宽;
  const 每格y = UPM / 行高;
  const 命令 = [];
  for (const 点们 of 环) {
    const 串 = 点们.map(([x, y], i) => {
      const dx = Math.round(x * 每格x);
      const dy = Math.round((行高 - y) * 每格y);
      return (i === 0 ? "M " : "L ") + dx + "," + dy;
    });
    命令.push(串.join(" ") + " Z");
  }
  return 命令.join(" ");
}

// 命令串 → 环（格坐标）。自测拿它做完整的往返：轮廓 → 命令串 → 环 → 填回格子。
export function 解析命令串(串, 宽) {
  const 环们 = [];
  let 当前 = null;
  const 每格x = UPM / 宽;
  const 每格y = UPM / 行高;
  for (const m of 串.matchAll(/([ML])\s*(-?\d+),(-?\d+)/g)) {
    if (m[1] === "M" || 当前 === null) { 当前 = []; 环们.push(当前); }
    当前.push([Math.round(Number(m[2]) / 每格x), 行高 - Math.round(Number(m[3]) / 每格y)]);
  }
  return 环们.filter((r) => r.length >= 3);
}

// 共线合并：一条阶梯上连续的同一个方向的边只需要两端。它不改变形状，只去掉中间那些
// 「走了半步又走半步」的点 —— 一个矩形从几十个点变回四个。
export function 化简(点们) {
  if (点们.length < 3) return 点们;
  const 出 = [];
  for (let i = 0; i < 点们.length; i++) {
    const 前 = 点们[(i + 点们.length - 1) % 点们.length];
    const 现 = 点们[i];
    const 后 = 点们[(i + 1) % 点们.length];
    const 一 = Math.sign(现[0] - 前[0]) + "," + Math.sign(现[1] - 前[1]);
    const 二 = Math.sign(后[0] - 现[0]) + "," + Math.sign(后[1] - 现[1]);
    if (一 !== 二) 出.push(现);
  }
  return 出.length >= 3 ? 出 : 点们;
}

// 轮廓填出来的格子：每行求交、排序、成对填。与固件那边的奇偶规则同一条 —— 自测拿它
// 与位图比，比的就是「轮廓 + 奇偶」能不能还原那 42 格。
export function 轮廓格子(环们, 宽) {
  const 格 = new Set();
  for (let y = 0; y < 行高; y++) {
    const 交 = [];
    for (const 点们 of 环们) {
      for (let i = 0; i < 点们.length; i++) {
        const [x1, y1] = 点们[i];
        const [x2, y2] = 点们[(i + 1) % 点们.length];
        if (y1 === y2) continue;
        const lo = Math.min(y1, y2), hi = Math.max(y1, y2);
        // 扫描线取 y + 0.5：格子是 [y, y+1)，边界在整数上，取半格避开顶点归属的歧义
        const yc = y;                        // 与固件同一条：整数扫描线、半开规则
        if (yc < lo || yc >= hi) continue;
        交.push(x1 + (yc - y1) * (x2 - x1) / (y2 - y1));
      }
    }
    交.sort((a, b) => a - b);
    for (let k = 0; k + 1 < 交.length; k += 2) {
      for (let x = Math.ceil(交[k]); x < Math.ceil(交[k + 1]); x++) {
        if (x >= 0 && x < 宽) 格.add(y + "," + x);
      }
    }
  }
  return 格;
}

function 自测() {
  // 一、逐行区间：四种样本，反推再读回逐格相同
  const 样 = [
    ["方块 16 宽", 16, Array(16).fill("FFFF")],
    ["方块 8 宽", 8, Array(16).fill("FF")],
    ["竖条 8 宽", 8, Array(16).fill("18")],
    ["两段的那一行", 16, Array(16).fill("0F0F")],
  ];
  let 逐行过 = 0;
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
    if (同) 逐行过++;
  }

  // 二、轮廓：样本字库里每一个字形，轮廓填回去与位图逐格相同。
  //
  // 这一条比上面那条强得多。逐行区间几乎不可能错 —— 一行一段矩形，位置是数的；而轮廓
  // 要处理转角、自接触、洞，它错了就会差几个格子。所以拿全部 193 个字形当样本，而不是
  // 四个手写的。
  const 样本路 = new URL("../boot/unifont-sample.hex", import.meta.url);
  let 轮廓过 = 0, 总数 = 0;
  const 坏例 = [];
  const 顶点数 = [];
  for (const 一行 of fs.readFileSync(样本路, "utf8").split(/\r?\n/)) {
    const 位图 = 解析行(一行);
    if (位图 === null) continue;
    总数++;
    const 环 = 轮廓(位图).map(化简);
    const 填 = 轮廓格子(环, 位图.宽);
    const 原 = 位图格子(位图);
    const 同 = 填.size === 原.size && [...原].every((k) => 填.has(k));
    if (同) 轮廓过++;
    else if (坏例.length < 6) 坏例.push(位图.码点.toString(16) + "(原 " + 原.size + "，轮廓 " + 填.size + ")");
    顶点数.push(环.reduce((a, r) => a + r.length, 0));
  }
  顶点数.sort((a, b) => a - b);
  console.log("轮廓  " + 轮廓过 + " / " + 总数 + " 个字形，轮廓填回去与位图逐格相同"
    + (坏例.length ? "；不对的：" + 坏例.join(" ") : "")
    + "（顶点数中位 " + 顶点数[Math.floor(顶点数.length / 2)] + "，最多 " + 顶点数[顶点数.length - 1] + "）");

  // 三、完整往返：轮廓 → 命令串 → 环 → 填回格子。上一条验的是几何，这一条把「坐标转成
  // 描述单位、再转回来」也带上 —— 那才是固件真正走的那条路。
  let 往返过 = 0;
  for (const 一行 of fs.readFileSync(样本路, "utf8").split(/\r?\n/)) {
    const 位图 = 解析行(一行);
    if (位图 === null) continue;
    const 填 = 轮廓格子(解析命令串(反推轮廓(位图), 位图.宽), 位图.宽);
    const 原 = 位图格子(位图);
    if (填.size === 原.size && [...原].every((k) => 填.has(k))) 往返过++;
  }
  console.log("往返  " + 往返过 + " / " + 总数 + " 个字形，轮廓写成命令串再读回来还是同一片像素");

  console.log("自测 " + 逐行过 + " / " + 样.length + "（逐行）、" + 轮廓过 + " / " + 总数
    + "（轮廓）、" + 往返过 + " / " + 总数 + "（往返）");
  return 逐行过 === 样.length && 轮廓过 === 总数 && 往返过 === 总数;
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
    // 默认输出轮廓版：那才是「一个字形的轮廓」。逐行版留给自测当对照物 —— 它精确，但它
    // 是位图的转录，不是轮廓。
    console.log(位图.码点.toString(16).toUpperCase().padStart(4, "0") + ":" + 反推轮廓(位图));
    出++;
  }
  if (出 === 0) console.log("没找到那一行");
}
