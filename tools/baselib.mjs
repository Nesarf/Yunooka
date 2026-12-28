/* 裸机基础库的组装器：把 g++ 产的 PE/COFF 目标文件变成「能直接装进盘的一段字节」。
 *
 * 为什么需要它：MinGW 的 ld 不接受 --oformat binary（它是 PE 链接器），而 stage2 那边
 * 要的是一段没有文件头、没有重定位表、可以直接复制到内存里 call 的字节。所以这一层
 * 自己做三件事：编、提、补。
 *
 *   编   g++ -ffreestanding，关掉栈保护、异常、RTTI、异步展开表 —— 少一样就多一堆
 *        裸机上用不到的段（.eh_frame 与 .xdata/.pdata 都试过，都是这样来的）。
 *   提   objcopy 只取 .text。.rdata 与 .rdata$zzz 丢掉：前者没有被引用（三条重定位
 *        全指向 .bss），后者是「GCC: (MinGW-W64 ...)」那个标识串。
 *   补   三条 IMAGE_REL_AMD64_REL32 指向 .bss。公式是 结果 = S + A - P - 4，
 *        而 PE 没有显式 addend，A 就是那四字节里原来的值。所以每一处改写成
 *        旧值 + (BSS_BASE - TEXT_BASE) - 偏移 - 4。
 *
 * 两个基址是常量而不是算出来的：它们落在 seed（0x70000 起，74594 字节，末尾约
 * 0x82342）之后、heap_next（0x400000）之前那片空闲里。写常量是因为这一段一旦
 * 装进盘，它的地址就被记在 stage2 那侧的调用点上，两边必须对同一个数。
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

export const TEXT_BASE = 0x100000;
export const BSS_BASE = 0x100400;
/* 宿主函数表：两个绝对地址，stage2 在 base_host_init 里写进来，C 侧按固定地址读。
 * 放在 .bss（到 0x110410）之后、heap（0x400000）之前，不压任何一段。 */
export const HOST_TABLE = 0x120000;

const SRC = path.join(root, "base", "baselib_bare.cpp");
const OBJ = path.join(root, "build", "baselib_bare.o");
const IMG = path.join(root, "build", "baselib.img");
const META = path.join(root, "build", "baselib.json");
const RAW = path.join(root, "build", "baselib.text.bin");

const FLAGS = [
  "-ffreestanding",
  "-mno-red-zone",
  "-fno-stack-protector",
  "-fno-asynchronous-unwind-tables",
  "-fno-exceptions",
  "-fno-rtti",
  "-fno-pic",
  "-m64",
  "-O2",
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
    /* 这一版的 objdump 把地址放在行尾：
     *   [  5](sec  1)(fl 0x00)(ty   20)(scl   2) (nx 0) 0x0000000000000129 baselib_alloc
     * 第一版按「地址在行首」写，于是六个符号一个都没匹配到 —— 报告里是「(没找到)」，
     * 那正好说明「找不到」与「没有」必须分开报，否则读的人会以为是空实现。 */
    const m = /0x([0-9a-f]{16})\s+(baselib_[A-Za-z0-9_]+)\s*$/.exec(line.trim());
    if (!m) continue;
    found.push({ textOffset: parseInt(m[1], 16), name: m[2] });
  }
  return found;
}

export function build() {
  fs.mkdirSync(path.dirname(OBJ), { recursive: true });

  execFileSync("g++", [...FLAGS, "-o", OBJ, SRC], { stdio: "pipe" });

  const textBytes = sectionSize(OBJ, ".text");
  const bssBytes = sectionSize(OBJ, ".bss");
  if (textBytes === 0) throw new Error("baselib: .text 是空的，编译没有产出");

  execFileSync("objcopy", ["-O", "binary", "--only-section=.text", OBJ, RAW], { stdio: "pipe" });
  const image = fs.readFileSync(RAW);

  /* 补重定位：每一条都得指向这一段被装载之后的真实地址。 */
  const relocs = relocations(OBJ).filter((r) => r.target === ".bss" && r.type === "IMAGE_REL_AMD64_REL32");
  const delta = BSS_BASE - TEXT_BASE;
  for (const r of relocs) {
    const old = image.readInt32LE(r.offset);
    /* 旧值是「相对 .bss 段基址的 addend」加上编译时假设的基准，而 PE 的 REL32
     * 在 .o 里留的是 A（那四字节原值）。装载后应当是 B - (T + off) - 4。 */
    const next = (old + delta - (r.offset + 4)) | 0;
    image.writeInt32LE(next, r.offset);
  }

  fs.writeFileSync(IMG, image);

  const syms = symbols(OBJ);
  const at = (name) => {
    const s = syms.find((x) => x.name === name);
    return s ? TEXT_BASE + s.textOffset : null;
  };

  const record = {
    source: "boot/baselib_bare.cpp",
    object: "build/baselib_bare.o",
    image: "build/baselib.img",
    textBase: TEXT_BASE,
    bssBase: BSS_BASE,
    bssBytes,
    bytes: image.length,
    sectors: Math.ceil(image.length / 512),
    patched: relocs.length,
    hostTable: HOST_TABLE,
    entry: {
      baselib_alloc: at("baselib_alloc"),
      baselib_utf8_to_utf16: at("baselib_utf8_to_utf16"),
      baselib_read_file: at("baselib_read_file"),
      baselib_exit: at("baselib_exit"),
    },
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
