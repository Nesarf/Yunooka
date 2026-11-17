// 语言分层的账：design/LANGS.txt 第二节那几个数，与盘上对账。
//
// 为什么要有这一份：那一节里写着「这个工程里没有一行 C、C++、Rust、Java 或 C#」。
// 一句写在文档里的话不会红，于是它只在有人想起来的时候成立。写成对账之后，往 boot/
// 或 tools/ 里丢进第一个 .c 文件的那一刻它就会红 —— 而那正是「基础库开工了、文档该
// 跟着改」的时刻，不是三个月后有人翻到才发现。
//
// 口径与文档共用一句话：除 .git 与 build/ 之外全数，行数是文件全文按换行切开的段数。
// 上一版表毁在口径上（Get-Content 与按换行切在同样的文件上给出不同的数，design/*.txt
// 那一项因此少了将近三成），所以两边现在用同一句话描述同一件事。
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const 清单 = path.join(ROOT, "design", "LANGS.txt");
const 跳过 = new Set([".git", "build"]);
const 中间层 = ["c", "cpp", "cc", "cxx", "h", "hpp", "rs", "java", "cs"];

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

// 三条主张。它们是这一份存在的理由，而数字会变、主张不该悄悄变弱。
判("主张一：中重量级是零（全仓没有一行 C/C++/Rust/Java/C#）",
  实.中间.文件.length === 0,
   实.中间.文件.length ? "出现了：" + 实.中间.文件.join("、") : "表 " + (表.中间 ? 表.中间.文件 : "?") + " / 盘上 0");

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
  console.log("NASM " + 实.NASM.文件.length + " 个 " + 实.NASM.行 + " 行 · JS " + 实.JS.文件.length + " 个 " + 实.JS.行 + " 行 · 中重量级 " + 实.中间.文件.length + " 个");
  console.log(结果.length - 坏 + " passed, " + 坏 + " failed");
  process.exit(坏 === 0 ? 0 : 1);
}
