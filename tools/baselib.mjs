/* 裸机基础库的组装器：把 Clang 产的 PE/COFF 目标文件变成「能直接装进盘的一段字节」。
 *
 * 为什么需要它：MinGW 的 ld 不接受 --oformat binary（它是 PE 链接器），而 stage2 那边
 * 要的是一段没有文件头、没有重定位表、可以直接复制到内存里 call 的字节。所以这一层
 * 自己做三件事：编、提、补。
 *
 *   编   Clang（独立 LLVM；2026-12-31 起不再调用 gcc/g++）加 -ffreestanding，关掉
 *        栈保护、异步展开表与 unwind 表 —— 少一样就多一堆裸机上用不到的段。target 取
 *        x86_64-w64-windows-gnu，与 stage2 的 Windows x64 约定同侧。
 *   提   objcopy 只取 .text。它是 binutils 的工具（不是 gcc 编译器）；LLVM 自带的
 *        llvm-objcopy 对 COFF 的 -O binary 会报 relocation target not found（实测），
 *        所以这一层仍用 objcopy / objdump。
 *   补   重定位每条都是 IMAGE_REL_AMD64_REL32。Clang 把目标写成符号名（g_used、g_arena、
 *        baselib_utf8_to_utf16 等），g++ 当年写成 .bss 段名 —— 两种都按「目标所在段的
 *        装载基址 + 段内符号值」算：新值 = 旧值 + (目标段基址 - TEXT_BASE) + 符号值 - (偏移 + 4)。
 *        .text 内部的调用也要补（旧值为 0 时得符号值 - 偏移 - 4）；只补 .bss 会丢掉
 *        baselib_utf8_to_utf16 那一条。
 *
 * 两个基址是常量而不是算出来的：它们落在 seed（0x70000 起，74594 字节，末尾约
 * 0x82342）之后、heap_next（0x400000）之前那片空闲里。写常量是因为这一段一旦
 * 装进盘，它的地址就被记在 stage2 那侧的调用点上，两边必须对同一个数。
 */

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

/* 代码段与 .bss 的起点：.text 在 0x100000、.bss 在 0x100400（给 .text 留 1 KB）。
 * 2026-12-31 换成 C 时，-O2 的 .text 有 1458 字节（0x5b2），越过 0x400：.bss 的
 * g_arena（.bss + 0x10）会盖在 read_file 的代码上，stage2 清完 .bss 后跑到 base read
 * 就在 0x100410 炸 #UD（那个地址是代码，不是数据）。后面试过两条错路，记下来免得再走：
 *   ・.bss 挪到 0x101000：第二趟 / 写盘后的 guard 判据在 0x1F2E6 炸 #PF；
 *   ・.text 挪到 0x0F0000（.bss 回 0x100400）：base 调用 utf8 时在 0xF0049 炸 #PF。
 * 最后改的是编译：-Oz 让 .text 只有 655 字节（2 扇区，与旧 C++ 版同大小），于是这两个
 * 地址原样不动，盘上文件的布局也不动。地址经 build/baselib.inc 交给 stage2
 * （baselib_code_base / baselib_bss_base），stage2 不手抄。 */
export const TEXT_BASE = 0x100000;
export const BSS_BASE = 0x100400;
/* 宿主函数表：两个绝对地址，stage2 在 base_host_init 里写进来，C 侧按固定地址读。
 * 放在 .bss（到 0x110410）之后、heap（0x400000）之前，不压任何一段。 */
export const HOST_TABLE = 0x120000;

const SRC = path.join(root, "base", "baselib_bare.c");
const OBJ = path.join(root, "build", "baselib_bare.o");
const IMG = path.join(root, "build", "baselib.img");
const META = path.join(root, "build", "baselib.json");
const RAW = path.join(root, "build", "baselib.text.bin");

/* 目标取 windows-gnu：与 MinGW 同一种 PE/COFF，stage2 的调用约定（Windows x64）也对得上。
 * 非 Windows 上 clang 直接取本机 target（这一层的产物只在 Windows 的 VBox 上跑）。 */
const TARGET = process.platform === "win32" ? ["--target=x86_64-w64-windows-gnu"] : [];

/* 编译器只找 Clang：YNOK_CC（显式）→ PATH 上的 clang → ProgramFiles/LLVM。
 * 找不到就报错，不回退 gcc/g++（2026-12-31 用户点下：换 C 要用 clang 等，尽量不用 gcc）。 */
function 找编译器() {
  const 候选 = [];
  if (process.env.YNOK_CC) 候选.push({ 命令: process.env.YNOK_CC, 来源: "YNOK_CC" });
  候选.push({ 命令: "clang", 来源: "PATH" });
  const 程序目录 = process.env.ProgramFiles || process.env["ProgramFiles(x86)"];
  if (process.platform === "win32" && 程序目录) {
    候选.push({ 命令: path.join(程序目录, "LLVM", "bin", "clang.exe"), 来源: "ProgramFiles/LLVM" });
  }
  for (const c of 候选) {
    let r = null;
    try {
      r = spawnSync(c.命令, [...TARGET, "--version"], { encoding: "utf8" });
    } catch {
      r = null;
    }
    if (r && r.status === 0) {
      return {
        命令: c.命令,
        来源: c.来源,
        版本: String(r.stdout || "").split(/\r?\n/)[0].trim(),
      };
    }
  }
  throw new Error("找不到 Clang：设 YNOK_CC、把 LLVM 放进 PATH，或装到 ProgramFiles/LLVM（不回退 gcc/g++）");
}

const FLAGS = [
  "-ffreestanding",
  "-mno-red-zone",
  "-fno-stack-protector",
  "-fno-asynchronous-unwind-tables",
  "-fno-unwind-tables",
  "-fno-pic",
  "-m64",
  "-Oz",
  "-fno-builtin",
  "-DBASELIB_HOST_TABLE=0x" + HOST_TABLE.toString(16),
  "-c",
];

function sectionSize(objdump, name) {
  const out = execFileSync("objdump", ["-h", objdump], { encoding: "utf8" });
  for (const line of out.split("\n")) {
    const cols = line.trim().split(/\s+/);
    if (cols.length >= 3 && cols[1] === name) return parseInt(cols[2], 16);
  }
  return 0;
}

function relocations(objdump) {
  const out = execFileSync("objdump", ["-r", objdump], { encoding: "utf8" });
  const found = [];
  for (const line of out.split("\n")) {
    const m = /^([0-9a-f]{16})\s+(\S+)\s+(\S+)/.exec(line.trim());
    if (m) found.push({ offset: parseInt(m[1], 16), type: m[2], target: m[3] });
  }
  return found;
}

function symbols(objdump) {
  const out = execFileSync("objdump", ["-t", objdump], { encoding: "utf8" });
  const found = [];
  for (const line of out.split("\n")) {
    /* 这一版的 objdump 把地址放在行尾，段号在行首的括号里：
     *   [ 12](sec  3)(fl 0x00)(ty    0)(scl   3) (nx 0) 0x0000000000000010 g_arena
     * 第一版按「地址在行首」写，于是六个符号一个都没匹配到 —— 报告里是「(没找到)」，
     * 那正好说明「找不到」与「没有」必须分开报，否则读的人会以为是空实现。
     * Clang 会把 g_used / g_arena 这类静态符号也写进重定位，所以这里收全部符号
     * （名字、段号、段内值），不只收 baselib_ 那四个入口。 */
    const m = /^\[\s*\d+\]\(sec\s+(-?\d+)\).*?\)\s+0x([0-9a-fA-F]+)\s+(\S+)\s*$/.exec(line.trim());
    if (!m) continue;
    const value = parseInt(m[2], 16);
    found.push({ sec: Number(m[1]), value, textOffset: value, name: m[3] });
  }
  return found;
}

export function build() {
  fs.mkdirSync(path.dirname(OBJ), { recursive: true });

  const 编译器 = 找编译器();
  execFileSync(编译器.命令, [...TARGET, ...FLAGS, "-o", OBJ, SRC], { stdio: "pipe" });

  const textBytes = sectionSize(OBJ, ".text");
  const bssBytes = sectionSize(OBJ, ".bss");
  if (textBytes === 0) throw new Error("baselib: .text 是空的，编译没有产出");

  execFileSync("objcopy", ["-O", "binary", "--only-section=.text", OBJ, RAW], { stdio: "pipe" });
  const image = fs.readFileSync(RAW);

  /* 符号表、段名与段基址：重定位的目标可能是段名（g++ 的 .bss），也可能是符号名
   * （Clang 的 g_used / g_arena / baselib_utf8_to_utf16）。两种都要能算。 */
  const syms = symbols(OBJ);
  const 段名 = new Map();
  for (const s of syms) if (s.name.startsWith(".") && s.sec > 0) 段名.set(s.sec, s.name);
  const 段基址 = { ".text": TEXT_BASE, ".bss": BSS_BASE };
  const 找符号 = (name) => syms.find((x) => x.name === name);

  /* 补重定位：每一条都得指向这一段被装载之后的真实地址。
   * 新值 = 旧值（对象文件里的 addend）+ (目标段基址 - TEXT_BASE) + 段内符号值 - (偏移 + 4)。
   * 对 .text 内的调用（如 baselib_utf8_to_utf16）基址差为 0，同样适用。 */
  const relocs = relocations(OBJ);
  const 补过 = [];
  for (const r of relocs) {
    if (r.type !== "IMAGE_REL_AMD64_REL32") {
      throw new Error("不认识的重定位 " + r.type + " @" + r.offset.toString(16) + " -> " + r.target);
    }
    let 目标段;
    let 符号值;
    if (Object.prototype.hasOwnProperty.call(段基址, r.target)) {
      目标段 = r.target;
      符号值 = 0;
    } else {
      const s = 找符号(r.target);
      if (!s) throw new Error("重定位指向找不到的符号 " + r.target);
      目标段 = 段名.get(s.sec);
      符号值 = s.value;
      if (!Object.prototype.hasOwnProperty.call(段基址, 目标段)) {
        throw new Error("重定位目标段没有装载基址：" + 目标段 + "（符号 " + r.target + "）");
      }
    }
    const old = image.readInt32LE(r.offset);
    /* PE 的 REL32 在 .o 里留的是 addend；装载后应当是
     * (目标段基址 + 段内符号值) + addend - (TEXT_BASE + 偏移) - 4。 */
    const next = (old + (段基址[目标段] - TEXT_BASE) + 符号值 - (r.offset + 4)) | 0;
    image.writeInt32LE(next, r.offset);
    补过.push({ offset: r.offset, target: r.target, seg: 目标段, value: next });
  }

  fs.writeFileSync(IMG, image);

  const at = (name) => {
    const s = syms.find((x) => x.name === name && 段名.get(x.sec) === ".text");
    return s ? TEXT_BASE + s.value : null;
  };

  const record = {
    source: "base/baselib_bare.c",
    object: "build/baselib_bare.o",
    image: "build/baselib.img",
    textBase: TEXT_BASE,
    bssBase: BSS_BASE,
    bssBytes,
    bytes: image.length,
    sectors: Math.ceil(image.length / 512),
    patched: 补过.length,
    relocations: 补过,
    hostTable: HOST_TABLE,
    entry: {
      baselib_alloc: at("baselib_alloc"),
      baselib_utf8_to_utf16: at("baselib_utf8_to_utf16"),
      baselib_read_file: at("baselib_read_file"),
      baselib_exit: at("baselib_exit"),
    },
    compiler: 编译器.版本,
    compilerPath: 编译器.命令,
    compilerVia: 编译器.来源,
    target: TARGET,
    flags: FLAGS,
  };
  fs.writeFileSync(META, JSON.stringify(record, null, 2) + "\n");

  /* 把这一次编译实际得到的地址交给汇编。手抄地址会在代码一变就静默错位，而错位的
   * 症状是「call 到了一段不是函数的字节」—— 看起来像内核崩了，实际是两个数不同步。
   * 与 pubkey.inc 是同一个理由，所以它也放在 build/ 下：产物目录不进仓库。 */
  const INC = path.join(root, "build", "baselib.inc");
  const hexAddr = (v) => "0x" + (v === null ? 0 : v).toString(16);
  fs.writeFileSync(
    INC,
    "; 由 tools/baselib.mjs 生成 —— 不要手改，也不要提交\n"
      + "; 这些地址来自这一次编译的实际产物，stage2 用它们 call 与清零\n"
      + "baselib_code_base  equ " + hexAddr(TEXT_BASE) + "\n"
      + "baselib_bss_base   equ " + hexAddr(BSS_BASE) + "\n"
      + "baselib_bss_bytes  equ " + bssBytes + "\n"
      + "baselib_img_bytes  equ " + image.length + "\n"
      + "baselib_alloc_addr equ " + hexAddr(at("baselib_alloc")) + "\n"
      + "baselib_utf8_addr  equ " + hexAddr(at("baselib_utf8_to_utf16")) + "\n"
      + "baselib_host_table equ " + hexAddr(HOST_TABLE) + "\n"
      + "baselib_read_addr  equ " + hexAddr(at("baselib_read_file")) + "\n"
      + "baselib_exit_addr  equ " + hexAddr(at("baselib_exit")) + "\n",
  );
  return record;
}

/* 直接跑就是构建一次并报告 —— build.mjs 也可以 import 这个文件拿记录。 */
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const r = build();
  console.log("基础库    " + r.bytes + " 字节（" + r.sectors + " 扇区），补了 " + r.patched + " 条重定位");
  console.log("代码基址  0x" + r.textBase.toString(16) + "，.bss 基址 0x" + r.bssBase.toString(16)
    + "，.bss " + r.bssBytes + " 字节");
  const hex = (v) => (v === null ? "(没找到)" : "0x" + v.toString(16));
  console.log("入口      baselib_alloc " + hex(r.entry.baselib_alloc)
    + "   baselib_utf8_to_utf16 " + hex(r.entry.baselib_utf8_to_utf16)
    + "   baselib_read_file " + hex(r.entry.baselib_read_file)
    + "   baselib_exit " + hex(r.entry.baselib_exit));
  console.log("宿主表    0x" + r.hostTable.toString(16));
}
