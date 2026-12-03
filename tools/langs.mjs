// 语言分层的账：design/LANGS.txt 里的两张表，与盘上对账。
//
// 为什么要有这一份：文档里写着几个数、几张清单，而一句写在文档里的话不会红，于是
// 它只在有人想起来的时候成立。写成对账之后，数一旦漂了、清单一旦与盘上分了叉，就
// 会红。
//
// 这一份读两张表，性质不同：
//
//   第二节「量出来的账」  数的是现在有几个文件、几行。每一笔都会变，所以文件数精确、
//                        行数给一成 —— 一条天天要改文档的判据最后会被改成「见代码」。
//   第三节「分工表」      记的是每一份中重量级文件替哪一层、它的判据在哪。只在真的
//                        加东西时动，所以它是精确的、逐格的。
//
// 2026-12-03 之前这里有一条「主张一：中重量级是零」，它的价值在于「第一个 .c 出现
// 时红」。而 C 进来现在是计划内的事（用户点下了那份裸机基础库），一条届时必然红的
// 主张与没有主张等价。顶替它的是分工表的两个方向：
//
//   盘上有、表上没有 → 红（漏登记）
//   表上有、盘上没有 → 红（登记了一个不存在的东西）
//
// 第一个方向让「第一个 .c」那一刻仍然会说话，而它说的是「先写下它来做什么」，
// 不是「不许有」。
//
// 口径与文档共用一句话：除 .git、build/ 与分支仓库 YunookA/ 之外全数，行数是文件
// 全文按换行切开的段数。上一版表毁在口径上（Get-Content 与按换行切在同样的文件上
// 给出不同的数，design/*.txt 那一项因此少了将近三成），所以两边现在用同一句话描述
// 同一件事。
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const 清单 = path.join(ROOT, "design", "LANGS.txt");
// YunookA/ 是分支仓库、自带 .git，它的代码记在它自己那份 PLAN 里，不算这一本的账。
const 跳过 = new Set([".git", "build", "YunookA"]);
const 中间层 = ["c", "cpp", "cc", "cxx", "h", "hpp", "rs", "java", "cs"];
const 是中间层 = /\.(?:c|cpp|cc|cxx|h|hpp|rs|java|cs)$/;
const 合法层 = new Set(["底座", "邻居"]);

function 依目录数(目录, 扩展名集) {
  const 名 = [];
  let 行 = 0;
  const 走 = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (跳过.has(e.name)) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) { 走(p); continue; }
      if (!扩展名集.includes(path.extname(e.name).slice(1).toLowerCase())) continue;
      const rel = path.relative(ROOT, p).split(path.sep).join("/");
      名.push(rel);
      行 += fs.readFileSync(p, "utf8").split("\n").length - 1;
    }
  };
  走(目录);
  return { 文件: 名, 行 };
}

const 全仓 = (扩展名集) => 依目录数(ROOT, 扩展名集);

// 文档里那一行长这样：四个空格、名字、数字、个文件、行数、行。
const 取 = (文, 正则) => {
  const m = 文.match(正则);
  return m ? { 文件: Number(m[1]), 行: m[2] ? Number(m[2].split(",").join("")) : null } : null;
};

const 文 = fs.readFileSync(清单, "utf8");
const 表 = {
  NASM: 取(文, /^ {2,6}NASM（\.asm\/\.inc）\s+(\d+) 个文件\s+([\d,]+) 行/m),
  JS: 取(文, /^ {2,6}JS（\.mjs）\s+(\d+) 个文件\s+([\d,]+) 行/m),
  文档: 取(文, /^ {2,6}design\/\*\.txt\s+(\d+) 个文件\s+([\d,]+) 行/m),
  中间: 取(文, /^ {2,6}中重量级（[^）]*）\s+(\d+) 个文件/m),
};

const 实 = {
  NASM: 全仓(["asm", "inc"]),
  JS: 全仓(["mjs"]),
  文档: 依目录数(path.join(ROOT, "design"), ["txt"]),
  中间: 全仓(中间层),
};

// 第三节那张分工表。每一行四个空格起头，四段用两个以上空格隔开：
//
//     路径    层    它替什么    判据在哪
//
// 表头与说明行不以四空格加路径开头，或者路径没有中重量级的扩展名，都会被略过；
// 一行四段不齐、或层不等于「底座」「邻居」，算格式不对而不是静默丢掉 —— 静默丢掉
// 会让一条写坏的格子看起来像没写，而那正是「文档不红、人被骗」的形状。
function 取分工表(text) {
  const 起 = text.search(/^中重量级的分工表/m);
  if (起 < 0) return null;
  const 余 = text.slice(起);
  // 下一个大标题：一行非空白开头，下一行是十条以上的横线。
  const 终 = 余.search(/\n[^\s\-][^\n]*\n-{10,}\n/);
  const 节 = 终 < 0 ? 余 : 余.slice(0, 终);
  const 格 = [];
  const 坏 = [];
  for (const 一 of 节.split("\n")) {
    if (!/^ {4}\S/.test(一)) continue;
    const 段 = 一.trim().split(/\s{2,}/);
    const 路径 = 段[0];
    if (!是中间层.test(路径)) continue;
    if (段.length < 4) { 坏.push(一.trim() + "（只有 " + 段.length + " 段，要四段）"); continue; }
    if (!合法层.has(段[1])) { 坏.push(一.trim() + "（层不是「底座」或「邻居」）"); continue; }
    格.push({ 路径, 层: 段[1], 替: 段[2], 判据: 段[3] });
  }
  return { 格, 坏 };
}

const 分工 = 取分工表(文);

const 结果 = [];
const 判 = (名字, 通过, 说明) => 结果.push({ 名字, 通过, 说明 });

// 一成，与 hmyr 那份同一个理由：文件数是结构，变一个就该动表；行数每天都在动，
// 而一条天天要改文档的判据最后会被改成「见代码」。
const 一成 = (表值, 实测) => (表值 ? Math.abs(实测 - 表值) / 表值 <= 0.10 : false);

判("LANGS 第二节的四个数都读得动", Object.values(表).every((v) => v && v.文件 !== null), Object.entries(表).filter(([, v]) => !v).map(([k]) => k).join(" "));

for (const [标签, key] of [["NASM", "NASM"], ["JS", "JS"], ["design/*.txt", "文档"]]) {
  const 表值 = 表[key];
  const 实测 = 实[key];
  if (!表值) continue;
  判(标签 + " 的文件数与表一致", 表值.文件 === 实测.文件.length, "表 " + 表值.文件 + " / 盘上 " + 实测.文件.length);
  判(标签 + " 的行数在表的一成以内", 一成(表值.行, 实测.行), "表 " + 表值.行 + " / 盘上 " + 实测.行);
}

// 中重量级这一格只有文件数对账，没有行数：它现在是零，将来的行数会一天一变，
// 而这一格要守的是「有几份、各是谁」，那两张表已经说得比行数准。
判("中重量级 的文件数与表一致",
  表.中间 ? 表.中间.文件 === 实.中间.文件.length : false,
  "表 " + (表.中间 ? 表.中间.文件 : "?") + " / 盘上 " + 实.中间.文件.length);

// 分工表自己的形状：找得到、每一格四段齐、层合法。
判("第三节的分工表读得动",
  分工 !== null && 分工.坏.length === 0,
  分工 === null ? "找不到那一节"
    : 分工.坏.length ? "格式不对：" + 分工.坏.join("；")
    : 分工.格.length + " 格");

// 两向对账。第一条是这一份换掉「主张一」之后的那个声音：第一个 .c 出现时会红，
// 而它说的是「先写下它来做什么」。第二条防表越写越长而文件早就不在了。
if (分工) {
  const 表上 = new Set(分工.格.map((g) => g.路径));
  const 盘上 = new Set(实.中间.文件);
  const 漏登记 = 实.中间.文件.filter((f) => !表上.has(f));
  const 空登记 = 分工.格.map((g) => g.路径).filter((f) => !盘上.has(f));
  判("盘上每一份中重量级文件都在分工表里",
    漏登记.length === 0,
    漏登记.length ? "漏登记：" + 漏登记.join("、") : 实.中间.文件.length + " 份都在");
  判("分工表里每一格都在盘上",
    空登记.length === 0,
    空登记.length ? "盘上找不到：" + 空登记.join("、") : 分工.格.length + " 格都在");
}

{
  const boot = 依目录数(path.join(ROOT, "boot"), ["asm", "inc", "hex"]);
  const 别的 = fs.readdirSync(path.join(ROOT, "boot"), { withFileTypes: true })
    .filter((e) => e.isFile() && ![".asm", ".inc", ".hex"].includes(path.extname(e.name).toLowerCase()))
    .map((e) => e.name);
  判("主张二：boot/ 下只有专门类（.asm/.inc/.hex）", 别的.length === 0,
    别的.length ? "多出来：" + 别的.join("、") : boot.文件.length + " 个文件");
}

{
  const 别的 = fs.readdirSync(path.join(ROOT, "tools"), { withFileTypes: true })
    .filter((e) => e.isFile() && ![".mjs", ".txt"].includes(path.extname(e.name).toLowerCase()))
    .map((e) => e.name);
  判("主张三：tools/ 下只有轻量级（.mjs 与 README）", 别的.length === 0,
    别的.length ? "多出来：" + 别的.join("、") : "tools/ 下 " + 实.JS.文件.filter((f) => f.startsWith("tools/")).length + " 个 .mjs");
}

export const 分层账 = 结果;

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  let 坏 = 0;
  for (const r of 结果) {
    if (!r.通过) 坏++;
    console.log((r.通过 ? "通过  " : "不通过") + "  " + r.名字 + " —— " + r.说明);
  }
  console.log("");
  console.log("NASM " + 实.NASM.文件.length + " 个 " + 实.NASM.行 + " 行 · JS " + 实.JS.文件.length + " 个 " + 实.JS.行 + " 行 · 中重量级 " + 实.中间.文件.length + " 个（分工表 " + (分工 ? 分工.格.length : "?") + " 格）");
  console.log(结果.length - 坏 + " passed, " + 坏 + " failed");
  process.exit(坏 === 0 ? 0 : 1);
}
