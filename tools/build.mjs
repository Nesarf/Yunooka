// 把 boot/boot.asm 变成一块 VirtualBox 认得的硬盘。
//
// 三步，每一步都留一个可核对的形状：nasm 出的必须是整整 512 字节，末两字节必须是
// 0x55 0xAA（BIOS 认引导扇区的唯一凭据），补成盘之后长度必须是整数个扇区。
// 这三条任何一条不成立，后面跑起来的东西就不是我们以为的那个。
//
// 用法：node tools/build.mjs
// 产出：build/boot.img（512 字节，引导扇区原文）、build/disk.vdi（可挂的盘）
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { sign as edSign, hex as edHex } from "./ed25519.mjs";
import { 解析 as 解析字形, 打包 as 打包字形 } from "./hexfont.mjs";
import { 解析行 as 解析字形行, 反推 as 反推描述, 反推轮廓 as 反推轮廓描述 } from "./trace.mjs";
// 裸机基础库：Clang 编、objcopy 提、重定位补，产出一段可以复制到 0x100000 直接 call 的字节。
// 它在这里被调用而不是单独跑，是因为盘上的那一份必须与这一次 build 的代码同源 ——
// 两份各自维护的话，「盘上跑的是哪一版」就成了一个只能靠 mtime 猜的问题。
import { build as 建基础库 } from "./baselib.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const 建 = path.join(ROOT, "build");
fs.mkdirSync(建, { recursive: true });

const 源 = path.join(ROOT, "boot/boot.asm");
const 源二 = path.join(ROOT, "boot/stage2.asm");
const 像 = path.join(建, "boot.img");
const 像装 = path.join(建, "loader.bin");
const 像二 = path.join(建, "stage2.bin");
const 盘像 = path.join(建, "disk.img");
const 盘 = path.join(建, "disk.vdi");

const 失败 = (为什么) => {
  console.error("建不起来：" + 为什么);
  process.exit(1);
};

// ---- 第三环的公钥：由种子派生，写成 boot/pubkey.inc ----
//
// 这一块必须跑在 nasm 之前（stage2 会 %include 它），所以它在文件最前面。而它需要的
// 东西只有种子 —— 公钥只由种子决定，与消息无关。这里对空消息签一次只是为了拿 publicKey；
// 真正签清单的那一次在后面。
//
// pubkey.inc 是构建产物，不入库。它由种子派生，而写在这里而不是让 stage2 手抄一份 ——
// 手抄那一版里「换密钥」要改两处，改一处漏一处的时候症状是验签不过（公钥是空的，A 解
// 不出来，而第一处碰到 A 之前的检查恰好是 S）。现在只有一条链：种子 → 这里的派生 →
// boot/pubkey.inc。
const 种子路径 = path.join(ROOT, "keys", "onlysign.seed");
const 用测试种子 = !fs.existsSync(种子路径);
const 第三环种子 = 用测试种子
  ? Buffer.from("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60", "hex")
  : fs.readFileSync(种子路径);
if (第三环种子.length !== 32) 失败("keys/onlysign.seed 应当是 32 字节，实际 " + 第三环种子.length);
const 派生公钥 = Buffer.from(edSign(new Uint8Array(第三环种子), new Uint8Array(0)).publicKey);
const 公钥行 = [];
for (let i = 0; i < 32; i += 8) {
  公钥行.push("db " + [...派生公钥.subarray(i, i + 8)]
    .map((b) => "0x" + b.toString(16).toUpperCase().padStart(2, "0")).join(", "));
}
const 公钥头 = [
  "; 这个文件由 tools/build.mjs 生成，不要手改。",
  "; 它由 keys/onlysign.seed 派生；没有那个文件时用 RFC 8032 第一条向量给的测试种子。",
  "; 它不入库：公钥是构建产物，而种子是私钥。",
].join("\n");
fs.writeFileSync(path.join(ROOT, "boot", "pubkey.inc"), 公钥头 + "\n" + 公钥行.join("\n") + "\n");

// 从 nasm 的清单里按符号名找它的地址。清单的每一行形如：
//   123 00007E1F 0000         seed_bytes: dw 0
// 第二列是**段内偏移**，不含 org —— 验过：org 是 0x7e00 的时候，清单第一行 cli 的
// 地址是 00000000。所以取出来直接用，不要减 org。
const 找符号 = (清单路, 名字) => {
  if (!fs.existsSync(清单路)) return null;
  const m = new RegExp("^\\s*\\d+\\s+([0-9A-Fa-f]{8})\\s+.*\\b" + 名字 + ":", "m").exec(fs.readFileSync(清单路, "utf8"));
  return m ? parseInt(m[1], 16) : null;
};

// ---- 找 VBoxManage（与 hmyr 仓库里那个重验脚本同一个办法：注册表、再 PATH）----
const 找VBox = () => {
  if (process.env.VBOX_MANAGE && fs.existsSync(process.env.VBOX_MANAGE)) return process.env.VBOX_MANAGE;
  if (process.platform === "win32") {
    const r = spawnSync("reg", ["query", "HKLM\\SOFTWARE\\Oracle\\VirtualBox", "/v", "InstallDir"], { encoding: "utf8" });
    const m = /InstallDir\s+REG_SZ\s+(.+)/.exec(String(r.stdout || ""));
    if (m) {
      const 猜 = path.join(m[1].trim(), "VBoxManage.exe");
      if (fs.existsSync(猜)) return 猜;
    }
  }
  const 哪 = spawnSync("VBoxManage", ["--version"], { encoding: "utf8" });
  return 哪.status === 0 ? "VBoxManage" : null;
};

// ---- 一、编三段，各查各的形状 ----
// 三段各有各的硬约束：引导扇区必须正好 512 字节（BIOS 只读这一扇区）；加载器不能超过
// 它占的那 8 个扇区；主体不能超过 384 个扇区（192 KB）。哪一条不成立，后面跑起来的东西
// 就不是我们以为的那个。
//
// 为什么有三段：BIOS 那一次 int 0x13 不能跨 64 KB DMA 边界，而主体原先从 0x7E00 起 ——
// 于是它最多 64 个扇区（0xFE00 就到界）。主体长到 32768 字节的那一天那条界顶住了，
// 而症状是「引导读了、内容却不对」，看起来像主体自己崩了。加一层加载器之后主体住到
// 0x10000，而它读到 0x20000 —— 种子在那里。
//
// 上限这个数是三处落点，三处必须同时成立：
//   一、加载器读六批各 64 扇区：0x10000、0x18000、0x20000、0x28000、0x30000、0x38000，
//       最后一批铺到 0x40000。加一批就是 loader.asm 里那七行再抄一遍，
//       LBA 往后挪六十四、段往后挪 0x800、dbg 那个字符加一。
//   二、种子在 0x70000（pkg_base 的默认值就是它），而 0x34000 往上是空的，撞不到。
//   三、预读区在 0x40000 —— 它在种子之前，所以第二段先撞的是种子那一条。
//
// 历史一句带过：128 是「种子在 0x20000」的直接后果（顶上去就撞种子，一格都长不了）；
// 把种子搬到 0x70000 之后才一步步抬到 192、256、现在的 320。搬种子不是改一个数 ——
// loader 要多读一批、stage2 的三批种子读要换段、pkg_base 与它二十来处要跟着。
//
// 320 是前一次抬的：进程表、现场存取、盘容量三节把第二段推到 242，而上限 256 只剩
// 十四格（七千一百六十八字节）。抬到 320 之后余七十八格（三万九千九百三十六字节），
// 而 0x34000 到 0x70000 还够再加七批。所以到 0x70000 之前都不必挪种子。
//
// 384 是这一次抬的：HIREN 的 read/list/test/write/delete 与 UTF-8 编解码把第二段
// 推到了 320 个扇区，一个字节都不剩。loader 加第六批，上限到 384（0x40000），
// 正好顶到预读区之前；种子仍在 0x70000，未挪。超过 384 要同时改预读区与种子位置。
//
// 「主体多大」只有这一个数，后面全从它推：上限、种子起始扇区、种子偏移，以及那几行
// 打印出来的字。
const 加载器扇区 = 8;
const 第二段上限扇区 = 384;
const 第二段上限 = 第二段上限扇区 * 512;
const 编一段 = (名字, 源路, 出, 上限 = 512, 清单 = null) => {
  const 参 = ["-f", "bin", 源路, "-o", 出];
  if (清单) 参.push("-l", 清单);
  const r = spawnSync("nasm", 参, { encoding: "utf8" });
  if (r.status !== 0) 失败(名字 + " 编不过：" + String(r.stderr || "").slice(0, 400));
  const 字节 = fs.readFileSync(出);
  if (字节.length > 上限) 失败(名字 + " 超过上限：" + 字节.length + " > " + 上限);
  return 字节;
};

const 引导 = 编一段("引导扇区", 源, 像);
if (引导.length !== 512) 失败("引导扇区应当正好 512 字节，实际 " + 引导.length);
if (引导[510] !== 0x55 || 引导[511] !== 0xaa) {
  失败("末两字节应当是 55 AA，实际 " + 引导[510].toString(16) + " " + 引导[511].toString(16));
}
const 清单 = path.join(建, "stage2.lst");
const 装载器 = 编一段("加载器", path.join("boot", "loader.asm"), 像装, 加载器扇区 * 512);
// 它必须**正好**占 8 个扇区，不是「不超过 8」。因为引导扇区按 8 个扇区读它，而主体
// 的位置从「1 + 8」算起 —— 加载器少占的扇区会让主体整体错位，而错位的症状是
// 「loader failed」或者更糟：读进来一截别的代码。第一版就少占了七个。
if (装载器.length !== 加载器扇区 * 512)
  失败("加载器是 " + 装载器.length + " 字节，而它必须正好 " + (加载器扇区 * 512)
    + " 字节（" + 加载器扇区 + " 个扇区）—— loader.asm 末尾那句 times 是按 4096 对齐的吗");
const 二段 = 编一段("第二段", 源二, 像二, Infinity, 清单);
// 上限检查从 编一段 里挪到这里，为的是错误信息能说出该改哪两处、改成多少。
// 「超过上限：27136 > 26624」这种话不告诉人下一步，而这一组数返工过六次了。
const 二段扇区数 = Math.ceil(二段.length / 512);
if (二段扇区数 > 第二段上限扇区)
  失败("第二段长到 " + 二段.length + " 字节，占 " + 二段扇区数 + " 个扇区，而声明的是 "
    + 第二段上限扇区 + " 个。把 stage2.asm 的 stage2_sectors"
    + " 一起改成 " + 二段扇区数 + "。");
// 第二段自带签名（它也是一段可引导的代码，只是不经过 BIOS），所以这里只查长度上限。
console.log("引导扇区  " + 引导.length + " 字节，签名 55 AA 对");
console.log("加载器    " + 装载器.length + " 字节（上限 " + (加载器扇区 * 512)
  + "，占 " + 加载器扇区 + " 个扇区）");
console.log("第二段    " + 二段.length + " 字节（上限 " + 第二段上限 + "，占 "
  + 二段扇区数 + " 个扇区，住 0x10000）");
// 快满了就说一声。
//
// 这不是拦人的那条检查（上面的 失败 才是）。它只是让「还剩几格」在每一次构建里露一面：
// 只剩一格的那一天不该是某次提交之后才被发现的。一件事只有在它显得出来的时候才会被
// 算进计划。
// 阈值 115 而不是 120：这个数不是「快到了」的估计，是「已经在这里了」的记号。写这一条
// 的时候第二段占 116 个扇区（删掉四行没人读的 event 之后正好省下一个整扇区），所以 115
// 让它在此刻就说话 —— 一个要等到明天才响的提醒，与没有提醒差不多。
if (二段扇区数 > 115) {
  console.log("提醒      第二段只剩 " + (第二段上限扇区 - 二段扇区数) + " 个扇区（"
    + (第二段上限 - 二段.length) + " 字节）。上限 " + 第二段上限扇区
    + " 的几处落点写在编一段上面 ——"
    + " 再长要挪种子，而那不是改一个数。");
}

// ---- 二、种子 ----
// 给不给种子都建得出来，这很重要：Yunooka 不欠 HMYR 仓库任何东西，所以没有种子时
// 它应当照样能建、能跑，只是判据变成第三种结果（读到扇区，但里面没有种子）。
// 给了就把整份写进去 —— 第二段现在读的是整份（0x70000 起，74981 字节铺到 0x82600），
// 不是开头一扇区。
const 种子参 = (() => {
  const i = process.argv.indexOf("--seed");
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
})();
let 种子内容 = Buffer.alloc(0);
let 种子说明 = "（没给 --seed，第 " + (1 + 加载器扇区 + 二段扇区数) + " 个扇区往后是空的）";
if (种子参) {
  if (!fs.existsSync(种子参)) 失败("给的种子不在：" + 种子参);
  种子内容 = fs.readFileSync(种子参);
  const 魔数 = 种子内容.subarray(0, 5).toString("latin1");
  if (魔数 !== "HMYRB") 失败("给的种子魔数不是 HMYRB，是 " + JSON.stringify(魔数));
  const 扇区数 = Math.ceil(种子内容.length / 512);
  种子说明 = 种子参 + "（" + 种子内容.length + " 字节，" + 扇区数 + " 个扇区，魔数 HMYRB）";
}
console.log("种子      " + 种子说明);

// ---- 三、拼成一块盘 ----
// 布局（BIOS 从 1 数扇区，数组从 0 数偏移）：
//   第 1 个扇区（偏移 0）                       引导扇区
//   第 2 到 1+加载器扇区 个扇区（偏移 512）      加载器
//   第 2+加载器扇区 个扇区起                     主体（第二段）
//   主体之后                                    种子的第一个字节
//
// 引导扇区里写的是 `mov al, 加载器扇区`（带 loader-sectors 标记），加载器里写的是
// 「主体从第 9 号扇区起」，stage2 里写的是 `seed_lba = 1 + 加载器 + 主体`。
// 这几处加下面推出来的种子偏移，由后面那段检查一次核完。
//
// 盘的大小由 --size 给（单位 MB），默认 64。现在只用了开头几十兆，所以其余是空的；
// 那是有意的 —— 装文件系统、放工具链、塞基本库都要空间，而一块盘的尺寸定得早，
// 后面就不必为了扩大它去搬分区。这块机器的盘够用，1 G 到 4 G 都装得下。
const 盘大小MB = (() => {
  const i = process.argv.indexOf("--size");
  const v = i >= 0 && i + 1 < process.argv.length ? Number(process.argv[i + 1]) : 64;
  return Number.isInteger(v) && v >= 1 ? v : 64;
})();
// 种子从 1 + 第二段扇区 起。它与上面那个数是一组，而下面那段检查会把它们一次核完。
const 种子偏移 = (1 + 加载器扇区 + 二段扇区数) * 512;
// 「第二段多大」现在只在 stage2.asm 里写一次（stage2_sectors equ）。这里做的是核对，
// 不是复述 —— 三方各说一遍自己的数，对不上就建不起来：
//   一、真的占了多少：ceil(二段.length / 512)，由 nasm 的输出量出来；
//   二、汇编自己声明多少：stage2_sectors equ N；
//   三、这份脚本预留多少：第二段扇区（它的两倍就是编一段的上限）。
// 另外还查两件容易分家的事：boot.asm 那句 mov al、以及 dap_lba 有没有被写成字面数。
//
// 为一个数字返工过六次，每次的症状都不同（编不过、盘建不起来、种子魔数不对、ata differ），
// 所以这里一次核完 —— 上游的算术错误不该等到第六次 build 才被人看见。
{
  const 扇区数 = Math.ceil(二段.length / 512);
  const 引导源 = fs.readFileSync(path.join("boot", "boot.asm"), "utf8");
  const 读扇区 = /mov al,\s*(\d+)\s*;\s*loader-sectors/.exec(引导源);
  const 装源 = fs.readFileSync(path.join("boot", "loader.asm"), "utf8");
  // 加载器的第一批读用 LBA 模式，所以核的是 dap_lba 那个数（从 0 数）。
  const 装与 = /mov dword \[dap_lba\],\s*(\d+)/.exec(装源);
  const 段源 = fs.readFileSync(path.join("boot", "stage2.asm"), "utf8");
  const 段声明 = /^stage2_sectors\s+equ\s+(\d+)/m.exec(段源);
  const 装声明 = /^loader_sectors\s+equ\s+(\d+)/m.exec(段源);
  const 问题 = [];
  if (!读扇区) 问题.push("boot.asm 里找不到带 loader-sectors 标记的 mov al");
  else if (Number(读扇区[1]) !== 加载器扇区)
    问题.push("boot.asm 读 " + 读扇区[1] + " 个扇区，而加载器占 " + 加载器扇区
      + " 个 —— 把它改成 " + 加载器扇区);
  if (!装与) 问题.push("loader.asm 里找不到 mov dword [dap_lba], N —— 主体从哪读的");
  else if (Number(装与[1]) !== 1 + 加载器扇区)
    问题.push("加载器从第 " + 装与[1] + " 号扇区读主体，而它应当在第 "
      + (1 + 加载器扇区) + "（从 0 数：引导 1 + 加载器 " + 加载器扇区 + "）");
  if (!装声明) 问题.push("stage2.asm 里找不到 loader_sectors equ");
  else if (Number(装声明[1]) !== 加载器扇区)
    问题.push("stage2.asm 的 loader_sectors 是 " + 装声明[1] + "，而这份脚本用的是 "
      + 加载器扇区 + " —— 两边得是同一个数");
  if (!段声明) 问题.push("stage2.asm 里找不到 stage2_sectors equ");
  else {
    const 声明 = Number(段声明[1]);
    if (声明 !== 扇区数)
      问题.push("stage2_sectors 写的是 " + 声明 + "，而第二段真的占了 " + 扇区数 + " 个 —— 把它改成 " + 扇区数);
    // 「预留多少」与「真的占多少」现在是两个数，不再核。理由：主体后面紧跟的是种子，
    // 所以 stage2_sectors 必须等于真实占用（向上圆整）；而这里那个 128 是它能长到多大
    // 的上限。三段的时代它们碰巧相等，而那是巧合，不是规矩。
  }
  // 三批种子读都要用 seed_lba 这个符号。写成字面数就会与那几个声明分家 ——
  // 这一回 ata differ 就是这么来的：种子挪了一个扇区，而那一处还写着旧数。
  // 只数这一种形状：dap_lba 还有别的用处（读超级块是 1024、别处是 0），那些不该管。
  const 种子批读 = (段源.match(/mov dword \[dap_lba\],\s*seed_lba\s*(\+\s*\d+)?\s*$/gm) || []).length;
  if (种子批读 !== 3)
    问题.push("stage2.asm 里应当有三处 mov dword [dap_lba], seed_lba，实际 " + 种子批读 + " 处");
  if (种子偏移 !== (1 + 加载器扇区 + 扇区数) * 512)
    问题.push("种子偏移应当是 " + ((1 + 加载器扇区 + 扇区数) * 512) + "，而这里写的是 " + 种子偏移);
  if (问题.length) 失败("三段的那几个数对不上：\n  " + 问题.join("\n  "));
  console.log("三段      引导 1 + 加载器 " + 加载器扇区 + " + 主体 " + 扇区数
    + " ⇒ 种子从第 " + (1 + 加载器扇区 + 扇区数) + " 个扇区起 —— 几处声明一致");
}

// ---- 实模式里的那堵 64 KB 墙 ----
//
// serial_print 走 lodsb，寻址是 ds:si，而 si 只有十六位。第二段的主体从 0x10000 起
// （加载器把它放在那里，为了躲开 int 0x13 那条 64 KB DMA 边界），于是那条规矩就成了：
// **任何被 mov si 引用的标签，段内偏移必须 ≤ 0xFFFF**。越过之后 NASM 不吭声，只是把
// 地址截成低十六位 —— 运行时 lodsb 读到的是那一小块偏移上的机器码，打印出来是几个
// 乱字节，遇到零就停。
//
// 这个错长什么样：一次加字库的改动往第二段里插了几百字节，line_mbox_ok 从 65481 被推到
// 65500 以外。它本来离墙只剩五十几个字节，于是一整行「mailbox ok」在串口里变成了
// 「f……」，而 run.mjs 那一条判据就红了 —— 红的地方离改动的地方有十万八千里，症状
// 又只是「少了一行输出」，查它花掉了整整一轮。而这堵墙当时没有任何东西在守。
//
// 所以这里把它变回一条构建期的错。
//
// 覆盖三类，因为撞过三次、三次的形状都不一样：
//   一、`mov si, 标签` —— 第一次就是这一种（line_mbox_ok 被推出 64 KB，打印出机器码）。
//   二、`[标签]` 形式的直接寻址与间接寻址 —— `mov [dap_lba], …`、`mov [drive], al`、
//       `mov al, [mbox_save]`。第三次撞的是这一种：串口停在 mailbox ok 之后再无输出。
//   三、`lgdt [标签]` / `lidt [标签]` —— 与第二类同属方括号，但后果最安静：垃圾 GDT 之后
//       机器不打印、不报错、也不重启。第三次也撞了它。
//
// 第二次（同一偏移越过 0xFFFF 之后实模式段限给 #GP、IDT 空着于是三重故障）没有单独的
// 一类：它就是第一类走到头。所以三类合起来是「实模式够得着的每一个名字」。
//
// 只扫 [bits 16] 与下一个 [bits 32]/[bits 64] 之间。那之外的寻址是 32/64 位的，不受这堵墙
// 管。32 位寄存器在 16 位段里装立即数（mov eax, 标签）是安全的，所以不算。
{
  const 段源 = fs.readFileSync(path.join("boot", "stage2.asm"), "utf8");
  const 行 = 段源.split(/\r?\n/);
  const 十六位寄存器 = /^(si|di|bp|bx|ax|cx|dx|al|ah|bl|bh|cl|ch|dl|dh|sp)$/;
  // 方括号里出现的不都是标签：寄存器要跳过，[org …] 这样的伪指令也不是寻址。
  const 寄存器名 = /^(si|di|bp|bx|ax|cx|dx|sp|cs|ds|es|ss|fs|gs|al|ah|bl|bh|cl|ch|dl|dh|eax|ebx|ecx|edx|esi|edi|ebp|esp|rax|rbx|rcx|rdx|rsi|rdi|rbp|rsp|r8|r9|r10|r11|r12|r13|r14|r15)$/;
  let 段宽 = 16;
  const 引 = new Set();
  let 直接寻址 = 0;
  for (const 一 of 行) {
    const 位 = /^\s*\[bits\s+(\d+)\]/.exec(一);
    if (位) { 段宽 = Number(位[1]); continue; }
    if (段宽 !== 16) continue;
    if (/^\s*;/.test(一)) continue;
    if (/^\s*\[(org|section|absolute)\b/.test(一)) continue;
    const m = /^\s+(?:mov|lea|add|sub|cmp|test|or|and|xor)\s+(\w+)\s*,\s*(?:\[)?([A-Za-z_]\w*)/.exec(一);
    if (m && 十六位寄存器.test(m[1]) && !寄存器名.test(m[2])) 引.add(m[2]);
    for (const f of 一.matchAll(/\[([A-Za-z_]\w*)/g)) {
      if (寄存器名.test(f[1])) continue;
      引.add(f[1]);
      直接寻址++;
    }
  }
  const 有值 = [...引].map((n) => [n, 找符号(清单, n)]).filter(([, v]) => v !== null);
  // seed_bytes 是唯一一个故意住在 64 KB 之外的：它在第二段最后四字节，读它的时候代码
  // 临时把 ds 换成 0x3000（见 stage2.asm 里 push ds 那一段）。那靠的是一个等式 ——
  //     0x30000 + (偏移 & 0xFFFF) == 偏移 + 0x10000
  // 也就是「偏移落在 0x20000..0x2FFFF」。所以这一个名字不是白名单里的免检，而是一条要
  // 核验的条件：第二段长过 192 KB 的那一刻等式就断了，那时读到的会是别的四个字节，
  // 而症状是打印出一个荒唐的数。条件不成立就报错，不静默放行。
  //
  // 这个区间随第二段长大而搬家，搬家的记录：0x10000..0x1FFFF 配 ds = 0x2000（第二段
  // 128 KB 以内），0x20000..0x2FFFF 配 ds = 0x3000（192 KB 以内）。两处必须一起改 ——
  // 只改这里，stage2 读的还是老段；只改 stage2，这里会把一次正确的迁移报成失效。
  const 换段 = (v) => v >= 0x20000 && v < 0x30000;
  const 越 = 有值.filter(([n, v]) => v > 0xffff && !(n === "seed_bytes" && 换段(v)));
  const 例外坏 = 有值.filter(([n, v]) => n === "seed_bytes" && v > 0xffff && !换段(v));
  if (例外坏.length) {
    失败("seed_bytes 的换段读法失效了 —— 它现在在偏移 " + 例外坏[0][1]
      + "，而「ds = 0x2000 加低 16 位」只在 0x10000..0x1FFFF 里成立。"
      + "这一条撑着第二段最长能到 128 KB，现在它断了。");
  }
  if (越.length) {
    失败("实模式够得着的标签越过了 64 KB —— 它们的地址会被截断，"
      + "运行起来是「读到别处」或者「置完 PE 就没了」：\n  "
      + 越.map(([n, v]) => n + " = " + v + "（截断成 " + (v & 0xffff) + "）").join("\n  ")
      + "\n  治法：把这些定义挪到入口跳转之后（实模式之外没有别的位置够得着），"
      + "或者改走 32 位的寻址例程。");
  }
  const 最远 = 有值.filter(([n]) => n !== "seed_bytes")
    .reduce((a, [, v]) => Math.max(a, v), 0);
  const 查不到 = [...引].filter((n) => 找符号(清单, n) === null);
  console.log("实模式墙  " + 有值.length + " 个标签都在 64 KB 之内（最远的在 "
    + 最远 + "，余 " + (0xffff - 最远) + " 字节；其中 " + 直接寻址 + " 处是方括号寻址"
    + "；另有 seed_bytes 走换段读法，条件成立）"
    + (查不到.length ? "；清单里查不到的：" + 查不到.slice(0, 6).join("、")
      + " —— 标签独占一行时清单没有地址列，检查看不见它，要写成「标签: 值」" : ""));
}
// ---- 字形描述的反推工具也得先能自测 ----
//
// tools/trace.mjs 从一个 .hex 位图反推出命令串，那是第四档判据的数据源。它的自测是
// 「反推出来再读回，与位图的亮格逐格相同」—— 这条自测不过，后面拿着它生成的描述去比
// 像素，比的是一份错的转录，而两边都不会喊。
//
// 挂在这里而不是让人记得跑：一个只有「想起来才跑」的脚本等于没跑过。
{
  const r = spawnSync("node", ["tools/trace.mjs"], { encoding: "utf8" });
  if (r.status !== 0) {
    失败("字形描述的反推工具自测不过：\n" + String(r.stdout || "").trim()
      + (r.stderr ? "\n" + String(r.stderr).trim().slice(0, 400) : ""));
  }
  const 尾 = String(r.stdout || "").trim().split(/\r?\n/).pop();
  console.log("反推工具  " + 尾);
}

const 盘字节数 = 盘大小MB * 1024 * 1024;
if (种子偏移 + 种子内容.length > 盘字节数) 失败("种子比盘还大，装不下");

// 把种子的真实字节数写进第二段里那一格。第二段自己只知道读了多少扇区，而扇区是向上
// 取整的 —— 74981 与 75264 差的那 283 字节正是末尾的补零。这个数只有这一侧见过，
// 所以由这一侧写进去；写的位置从 nasm 的清单里按符号名找，不靠人记偏移。
// 这一步必须在写盘之前 —— 它改的是内存里的那份第二段，改完才跟着一起落盘。
if (种子内容.length) {
  const 格 = 找符号(清单, "seed_bytes");
  if (格 === null) 失败("清单里没有 seed_bytes 这个符号 —— 第二段里那一格改名了吗");
  // nasm 的 -f bin 清单给的是**段内偏移**，不是绝对地址。实测的证据：这个文件里
  // org 是 0x7e00，而清单第一行 cli 的地址是 00000000。
  //
  // 这里原先有一句「万一哪天它改成给绝对地址」的兼容处理：值 ≥ 0x7e00 就减 0x7e00。
  // 它一直是错的，只是很久没有踩到 —— 直到第二段长过 32256 字节（0x7e00）的那一天，
  // seed_bytes 的偏移变成 32504，于是被减成 232：种子字节数被写进了**代码区**第 232 个
  // 字节，把程序自己写坏了。症状是 seed ok 0，然后连保护模式那一行都不出来 ——
  // 而「种子没读到」与「种子读到了但代码被写坏」在串口上长得一样，所以这一处
  // 白查了好几轮。
  //
  // 教训：兼容处理本身要有证据。这一句的证据现在有了（清单第一行是 0），所以去掉。
  const 段内 = 格;
  if (段内 < 0 || 段内 + 4 > 第二段上限) 失败("seed_bytes 落在第二段外面：偏移 " + 段内);
  二段.writeUInt32LE(种子内容.length, 段内);
  console.log("字节数    " + 种子内容.length + " 写进第二段偏移 " + 段内);
  // seed_bytes 是 times 之前的最后一项，所以它之后就是「这一段实际用到哪」。
  // 不报这个数的话，第二段上限那个数字总像是用满了，而下一块砖就会在没人预料的时候撞上去。
  console.log("实到      " + (段内 + 4) + " 字节，余 " + (第二段上限 - 段内 - 4));
}

// ---- 三·五、文件系统 ----
// 设计在 design/FS.txt，这里做两件事：把布局摆出来，再放一份两层的样本。
// 位置照文档里写的固定在第 1024 号扇区 —— 前面一千个扇区留给引导链，它不参与分配。
//
// 两层的意思是：根目录里有 hello.txt 与一个叫 docs 的目录，docs 里再有 note.txt。
// 多级路径这条路，判据必须真的走过一次「先拿到目录的扇区、再在它里面找下一个名字」，
// 否则一层与两层在代码上看起来是一样的。
const 文件系统起 = 1024;
const 根目录号 = 文件系统起 + 1;
// 根目录占两格。它原先占一格，而十九个静态条目已经把 512 字节用到第 505 个 ——
// 运行期第一次写文件就要跨过扇区边界，跨过去的几个字节落在 docs 的条目区上。
// 症状不是「写失败」，而是 docs 里的 sub 后来查不到：slurp 在很后面，run_fs_open3 在前面。
const 根目录扇区数 = 2;
const 子目录号 = 文件系统起 + 1 + 根目录扇区数;
const 数据起 = 子目录号 + 1;
// 三层那一层：docs 里再嵌一个 sub，sub 里放 deep.txt。
// 两个扇区按顺序排在数据区之后 —— 数据区现在是 1027 到 1032 六个文件，所以 sub 在 1033、
// deep.txt 在 1034。stage2 的预读要盖到 1034，所以那一边的扇区数也跟着加了。
// 子目录2（docs/sub）与 deep.txt 的偏移。
//
// 这一版退回写死的「+9 / +10」，因为把程序包撑到两个扇区之后，它后面每一个写死的偏移
// 都要跟着加一 —— 而那不是一处改动：规则、绘图、假样本、含毒、干净、签名、外五件都在
// 它后面，各自的偏移都是 文件系统起 + N 的形状。
//
// 也就是说「让 prog.hmtn 长到两个扇区」的代价不是改一个数，而是重排整张布局。而重排之前
// 要先有一个能一次算完所有偏移的写法，否则每加一个扇区就要再对一遍七个常量。
//
// 详见 design/LAYERS.txt 的「一个写死的偏移与一个会长大的文件」那一节。
let 子目录2号 = 0;  // 由数据区清单赋值
let 深层文件起 = 0; // 由数据区清单赋值
// 签名匹配的两个样本排在深层文件之后：1035 与 1036。
// 它们一进盘，stage2 的预读就要跟着多两个扇区 —— 那个数与这里是一组。
// EICAR：一段公开的、专为测杀毒软件而造的字符串，不是恶意代码。
// 它先定义，因为样本与规则两边都要用它 —— 而这两个东西必须来自同一个串，
// 否则「规则命中样本」就只是巧合。
const EICAR串 = "X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*";
let 毒样本起 = 0;   // 由数据区清单赋值
let 干净样本起 = 0; // 由数据区清单赋值
// 规则也是盘上的数据，不是写死在代码里的常量。
//
// 这一行是 ClamAV 的 .ndb 形状的简化版：名字、冒号、十六进制串。真的 .ndb 还有「目标类型」
// 与「偏移」两栏（偏移可以写 * 表示任意位置），而那两样这一版还没解析 —— 但形状先按它来，
// 因为「规则是数据」这句话的证明方式就是：换掉这个文件、不改一行代码，行为跟着变。
let 规则起 = 0;     // 由数据区清单赋值
// 三行 —— 一条真的、两条假的。假的不是凑数：一个「见到什么都报」的实现会连着报出
// never 与 also，而只有第一行那一条能对上。名字也因此有用：报「命中」不够，
// 还要报「是哪一条命中」。
const 规则文件 = Buffer.from([
  "eicar:" + Buffer.from(EICAR串, "latin1").toString("hex").toUpperCase(),
  "never:00112233445566778899AABBCCDDEEFF",
  "also:DEADBEEFCAFEBABE",
].join("\n") + "\n", "latin1");
// 要画的那条曲线。UTF-16，因为它要被 calc_expr 读，而那个求值器读的是码元。
//
// 为什么是 x*x/1000：x 从 0 到 319 时它从 0 长到约 101.8，整条落在上半屏 ——
// 值域进得了 -100 到 100 这个范围，所以一个点都不会被裁掉。换成 x*x 就会飞出去，
// 而那时「曲线没画出来」与「坐标变换错了」在截图上长得一样。
const 绘图文件 = Buffer.from("x*x/1000", "utf16le");
let 绘图起 = 0;     // 由数据区清单赋值
let 假样本起 = 0;   // 由数据区清单赋值
const 示例文件 = Buffer.from("Yunooka filesystem ok\n", "utf8");
// 字库：从 .hex 源打包，用的是 tools/hexfont.mjs 里同一个打包函数 ——
// 工具与构建共用一份实现，所以「工具造出来的样本」与「盘上那一份」不会分家。
//
// 源是 GNU Unifont 18.0.01 的两段：基本拉丁（U+0020 到 U+007E，95 个字形，八宽）
// 与平假名（U+3040 到 U+309F，96 个，十六宽），再加上两个汉字：人（两条斜边）与口（一个洞）。
// 汉字不是为了凑数 —— 「口」是判据里唯一一个「中间空」的真字形，奇偶规则要是不对，它整块
// 会填成实心；而授权是 GPLv2 加字体例外（允许嵌入），
// 来源、版本与选取理由记在 design/GLYPH.txt。
//
// 两段一起收是有原因的：只收八宽那一半时，格式里没有宽度字段，而基本平面五万七千个
// 字形里四万九千七百七十七个是十六宽。平假名这一块把「十六宽」带进判据 —— 它不是
// 为了好看，而是为了让「宽度是数据的一部分」这件事被真的用一次。
// 字库源：默认用仓库里那份两段样本；给 --font <path> 就换一份。
//
// 为什么不把全量放进仓库：那是一份 3.7 MB 的文本、2 MB 的位图，而它是构建输入而不是
// 源码 —— 入库之后每次 git 操作都要为它付账，而它可以用一条命令重新生成。
// 默认值保证「clone 下来就能建」，参数保证「想测规模时换得掉」。
const 字库源 = (() => {
  const i = process.argv.indexOf("--font");
  if (i >= 0 && i + 1 < process.argv.length) return process.argv[i + 1];
  return path.join(ROOT, "boot", "unifont-sample.hex");
})();
const 字库文件 = 打包字形(解析字形(fs.readFileSync(字库源, "latin1")));
const 子文件 = Buffer.from("Yunooka subdirectory ok\n", "utf8");
const 深层文件 = Buffer.from("Yunooka three levels ok\n", "utf8");
// 签名匹配的两个样本。EICAR 是一段公开的、专为测杀毒软件而造的字符串 —— 它不是恶意代码，
// 而是一段打印得出来、命不命中当场看得见的测试串。用它当第一批素材，理由不是它简单，
// 是它合法且可核对：不需要从任何一个病毒库里搬真东西进这台机器。
const 含毒样本 = Buffer.from("Yunooka scan me\n" + EICAR串 + "\n", "latin1");
const 干净样本 = Buffer.from("Yunooka clean file, nothing to find here\n", "latin1");
// 盘上的第一条命令。shell 的「解释」那一半从它读起 —— 交互那一半要串口能收字节，
// 而那条路还没通，所以命令先写在盘上，等能读行了再换成真的键盘。
const 命令文件 = Buffer.from("files\n", "utf8");
// repl 的第一行输入：一个函数名，UTF-16 码元，没有换行 —— 这样读的人不必再切。
// 名字要与种子里真有的一致：块长 在种子中出现两次，读程序 折进 Map 时留最后那个
// （返回 512），而按名字找也留最后一个，所以两边对得上。
const 求值输入 = Buffer.from("块长", "utf16le");
// 数学控制台的四行输入，UTF-16 码元。设计在 design/MATH.txt。
//
// 四行放在一个文件里不是图省事：三节说的是「一行的两种形状」—— 冒号前是已知运算名
// 就是具名运算，否则按表达式读。所以分派发生在行上，而四行正好压住四种写法：
// 第一行是具名运算（average），后三行是同一个左边的三种写法（y、f(x)、f x）。
// 括号与空格都是给人看的，对读的人没有影响 —— 三行认出来应当一模一样。
//
// average 那一串选它是因为五件事压在一条读数里：十进制小数（30.4）、π 与 e 两个常量
// （6π、24e）、逗号分隔、以及平均本身。少一样，六位小数就对不上。
// 九个数、六个整数、一个小数、两个常量，和是 262.48831980370736。
const 数学输入 = Buffer.from(
  "average: 1,4,19,40,55,29,30.4,6π,24e\ny=1/x\nf(x)=1/x\nf x=1/x", "utf16le");
// 一段只有假名的文本：带 BOM 的 UTF-16LE，两个码元、六个字节。
//
// 它存在的理由只有一条：slurp 交回来的串里，长度字段是码元数还是字节数。到这一格为止
// slurp 一直按「一个字节一个码元」切，而那条路只在单字节的文件上被用过 —— 于是用它读
// 这份假名文件，屏幕上会出来四个 ASCII 码元（0x42 0x30 0x44 0x30，也就是「B0D0」），
// 而不是两个假名。这一格把编码交给文件自己声明：FF FE 开头就是 UTF-16LE。
//
// BOM 而不是「长度是偶数就当 UTF-16」：hello.txt 是二十二字节、偶数，而它一个码元一个
// 字节 —— 按长度猜会把它读成十一个码元，症状是「文件少了一半」。
const 假名文本 = Buffer.concat([
  Buffer.from([0xFF, 0xFE]),
  Buffer.from("あい", "utf16le"),
]);
// 盘上的第一个「程序」：与种子同一种格式的一个包，里面只有一个函数 main，它返回 7。
//
// 为什么是这种形状：userland 那一件要回答的是「一个程序从盘上的哪一份字节开始跑」。
// 最小能成立的答案，就是一个包住在盘上、格式与种子相同、由同一段查找代码找入口 ——
// 于是「程序」与「种子」分开了：种子是启动时就在的那个包，这个是从盘上取的另一个。
//
// 七个字节的头之后是函数表：名字（u16 长度 + 码元）、参数量、槽数、效果数、指令数、
// 指令流。两个函数：main 返 7、echo 把一段字交给宿主去打。
//
// main 返 7 而不是别处能查到的数，是因为那一行要证明「值来自这个包」，而 7 在别处
// 没有出现过。
//
// echo 是 LAYERS 第六节第二条判据的第一步：一个包把一段字交给宿主去打，而它不必知道
// 串口在哪个端口。它走内置 write —— 三条指令，压串、调内置、返回。
//
// 为什么两个函数放一个包而不是两个包：根目录那一个扇区已经满了（一条 29 字节的条目
// 放不下，症状是构建抛 RangeError）。而多函数本来就是包格式支持的东西，所以这不是
// 妥协，是把已有的形状用起来。
const 回声串 = "myon here";
// 1024 是两格：这个包现在有四个函数、二十来条指令，一个扇区装不下了。
//
// 跨扇区不是问题 —— 它在预读区里是连续的一段，而 fs_lookup 交回来的是「起始扇区 + 字节
// 数」，fs_load 只算起点。真正要跟着动的是盘上的布局：示例扇区数用的是
// Math.ceil(程序字节.length / 512)，所以它自己会变成 2。
// 1280：第八个函数把包顶过了 1024。它自己占九十来字节，而路径那个常量又不能省 ——
// 这一版的包没有变量，常量是唯一能重复取用的东西。
// 八 KB，不是四。四那个数从第二个函数起就没再动过，而包一直在长：三十八个函数、三千八百
// 多字节，加一个十九条指令的 edit 就撞到了 4096，症状是 Node 抛 ERR_OUT_OF_RANGE 而栈顶
// 指向一个与包无关的 写读全局 —— 那是「包写满了」在构建期的样子，比在盘上截断好得多。
//
// 这是这一层第二个天花板（第一个是第二段的扇区上限）。两者的区别值得记：第二段撞上时
// 症状是「实模式墙」与「三段对不上」，都是构建期的数；而包这里撞上时，抛错的位置离真正的
// 原因隔了十几个函数定义 —— 一个「长得太大」的错误伪装成「某个函数写错了」。
const 程序包 = Buffer.alloc(8192);
程序包.write("HMYRB", 0, "latin1");
程序包.writeUInt16LE(1, 5);       // 版本
程序包.writeUInt16LE(49, 7);      // 四十九个函数
// 这个字段从第二十二个函数起就写着 21 没再动过 —— 因为没人读它：find_fn_by_name 从偏移 9
// 直接开始走函数表，靠每个函数头的形状找下一个，而它自己的上界是 cmp rbx, 400。
// 一个没人读的字段写错不会让任何判据红，所以它错了十一格也没人知道。这一格把数对正，
// 顺这一格说明它一直是死的 —— 留着不写下一件事，但读的人该知道它不许当判据用。
let 位 = 9;
// 写字节的帮手。定义在这里而不是各自使用处：程序包是顺序写出来的，而模块顶层的 const
// 只在执行到那一行之后才可用 —— 第二十五个函数 redraw 与第二十六个 winat 都要用这一套。
const 写常量 = (值) => { 程序包[位++] = 5; 程序包[位++] = 1; 程序包.writeDoubleLE(值, 位); 位 += 8; };
const 写串 = (串) => {
  程序包[位++] = 5; 程序包[位++] = 2; 程序包.writeUInt16LE(串.length, 位); 位 += 2;
  for (const 字 of 串) { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
};
const 写读槽 = (号) => { 程序包[位++] = 19; 程序包.writeUInt16LE(号, 位); 位 += 2; };
const 写存槽 = (号) => { 程序包[位++] = 34; 程序包.writeUInt16LE(号, 位); 位 += 2; };
const 写读全局 = (号) => { 程序包[位++] = 35; 程序包.writeUInt16LE(号, 位); 位 += 2; };
const 写存全局 = (号) => { 程序包[位++] = 36; 程序包.writeUInt16LE(号, 位); 位 += 2; };
const 写加 = () => { 程序包[位++] = 0; };
const 写大等 = () => { 程序包[位++] = 9; };
const 写相等 = () => { 程序包[位++] = 7; };
const 写减 = () => { 程序包[位++] = 30; };
const 写弃 = () => { 程序包[位++] = 26; };
const 写返回 = () => { 程序包[位++] = 28; };
const 写假跳 = (目标) => { 程序包[位++] = 14; 程序包.writeUInt32LE(目标, 位); 位 += 4; };
const 写跳 = (目标) => { 程序包[位++] = 13; 程序包.writeUInt32LE(目标, 位); 位 += 4; };
const 写内置 = (名, 参数数) => {
  程序包[位++] = 3; 程序包.writeUInt16LE(名.length, 位); 位 += 2;
  for (const 字 of 名) { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(参数数, 位); 位 += 2;
};
const 写调包 = (名, 参数数) => {
  程序包[位++] = 4; 程序包.writeUInt16LE(名.length, 位); 位 += 2;
  for (const 字 of 名) { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(参数数, 位); 位 += 2;
};
程序包.writeUInt16LE(4, 位); 位 += 2;                      // 名字长度
for (const 字 of "main") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
程序包.writeUInt16LE(0, 位); 位 += 2;                      // 槽数
程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
程序包.writeUInt32LE(2, 位); 位 += 4;                      // 指令数
// 实验做完了，结论在这里：slurp 放在 main（第一个函数）里能工作 —— prog main -> 7 出现，
// 而 scan op 100 出现在 prog sum -> 42 之后，也就是轮到 win（第四个）的时候。
//
// 所以 slurp 本身没问题，scan_instrs 也没问题。问题在 find_fn_by_name 找第四个函数时
// 「跳过前面三个函数体」那一段 —— 跳 main(5) + echo(13) + sum(4) = 22 条之后起点就偏了。
//
// 这一条留成两指令，是因为它现在是别的判据的一部分（prog main -> 7）。实验的证据在
// design/LAYERS.txt 与那一次的提交里。
程序包[位++] = 5;                                           // 常量
程序包[位++] = 1;                                           // 种类：数
程序包.writeDoubleLE(7.0, 位); 位 += 8;
程序包[位++] = 28;                                          // 返回

程序包.writeUInt16LE(4, 位); 位 += 2;                      // 第二个函数：echo
for (const 字 of "echo") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
程序包.writeUInt16LE(0, 位); 位 += 2;                      // 槽数
程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
程序包.writeUInt32LE(13, 位); 位 += 4;                     // 十三条指令
程序包[位++] = 5;                                           // 常量
程序包[位++] = 2;                                           // 种类：串
程序包.writeUInt16LE(回声串.length, 位); 位 += 2;
for (const 字 of 回声串) { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包[位++] = 3;                                           // 调内置 write
程序包.writeUInt16LE(5, 位); 位 += 2;
for (const 字 of "write") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包.writeUInt16LE(1, 位); 位 += 2;                      // 一参
程序包[位++] = 3;                                           // 调内置 readline（无参）
程序包.writeUInt16LE(8, 位); 位 += 2;
for (const 字 of "readline") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包.writeUInt16LE(0, 位); 位 += 2;                      // 零参
程序包[位++] = 3;                                           // 再把那一行写出去
程序包.writeUInt16LE(5, 位); 位 += 2;
for (const 字 of "write") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包.writeUInt16LE(1, 位); 位 += 2;
程序包[位++] = 3;                                           // 让宿主画一个窗口的框
程序包.writeUInt16LE(6, 位); 位 += 2;
for (const 字 of "border") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包.writeUInt16LE(0, 位); 位 += 2;                      // 零参
程序包[位++] = 3;                                           // 再让宿主去跑另一个包
程序包.writeUInt16LE(6, 位); 位 += 2;
for (const 字 of "runpkg") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包.writeUInt16LE(0, 位); 位 += 2;                      // 零参
// 再画一个由这个包自己指定位置的填充矩形：x、y、宽、高、颜色。
//
// border 的坐标写死在宿主里，那只能证明「包能让宿主画」；这一条证明的是「包能决定画在
// 哪里、画多大」—— 而后者才是渲染。五个常量压完再调，判据读回矩形中心那一点。
for (const [名, 值] of [["x", 120], ["y", 20], ["宽", 40], ["高", 20], ["色", 0x1C]]) {
  程序包[位++] = 5;
  程序包[位++] = 1;
  程序包.writeDoubleLE(值, 位); 位 += 8;
}
程序包[位++] = 3;
程序包.writeUInt16LE(4, 位); 位 += 2;
for (const 字 of "rect") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包.writeUInt16LE(5, 位); 位 += 2;                      // 五参
// slurp 的调用暂时不在这条链上。
//
// 内置在（一个包能读一个文件），而包里调它的那一次让整个 echo 断在 readline 之前 ——
// 症状是 myon here 之后什么都没有，连 echo hello world 都不出现。也就是说不是 slurp
// 返回错了东西，是它把执行流带偏了。下一轮从那里查。
//
// 不把它留在链上：一条红的判据会有人说点什么，而一条把后面全部遮住的红会让人先去看
// 别的。内置与它的注释留着，包那一侧的调用等查清再加回来。
程序包[位++] = 28;                                          // 返回

// 第三个函数：sum，算 40 + 2。
//
// 它不再是一个常量返回。main 返 7、echo 打字，两者都不用到算术 —— 而「住得下 HMYR」
// 里最要紧的一条是解释器真的能算：一份编译器产出的字节码不会只有常量和内置调用。
//
// 40 与 2 挑得没有讲究，只要和是 42 —— 而 42 在这里没有别处出现过，所以它不可能来自
// 宿主里写死的数。
程序包.writeUInt16LE(3, 位); 位 += 2;
for (const 字 of "sum") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
程序包.writeUInt16LE(0, 位); 位 += 2;                      // 槽数
程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
程序包.writeUInt32LE(4, 位); 位 += 4;                      // 四条指令
程序包[位++] = 5;                                           // 常量 40
程序包[位++] = 1;
程序包.writeDoubleLE(40.0, 位); 位 += 8;
程序包[位++] = 5;                                           // 常量 2
程序包[位++] = 1;
程序包.writeDoubleLE(2.0, 位); 位 += 8;
程序包[位++] = 0;                                           // 加
程序包[位++] = 28;                                          // 返回

// 第四个函数：win，画一个窗口的骨架。
//
// 这是 rect 的用处所在，也是 LAYERS 第六节第三条判据要的那一块：一个包画一个窗口 ——
// 底色、标题栏、内容区，三层矩形。border 是一个盒子，而窗口是三种颜色的关系。
//
// 而它比 border 多证明一件事：一个包能画出「有结构的东西」，而不只是一个框。Ichiwatashi
// 那边要的窗口碎片，形状就是这样。
//
// 坐标：320×200 的屏，窗口落在 (60,80) 到 (260,170)。
const 窗口矩形 = [
  [60, 80, 200, 90, 0x1F],   // 底色
  [61, 81, 198, 12, 0x1C],   // 标题栏
  [61, 94, 198, 75, 0x0F],   // 内容区
];
程序包.writeUInt16LE(3, 位); 位 += 2;
for (const 字 of "win") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
程序包.writeUInt16LE(0, 位); 位 += 2;                      // 槽数
程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
// 每个矩形六条指令：五个常量，加一次 rect 调用。三个矩形就是十八条 —— 而那十八条之后
// 还有一条返回，所以总数是十八加一。
//
// 这里原先写的是 length * 6（十八），于是返回不在指令数里：exec 跑完十八条就 pc == r13、
// 直接停下，返回那一条永远不执行。而症状不是「窗口画错」—— 矩形都画了，所以 win px 全对，
// 而 win 从来没有真的返回到调用者。
程序包.writeUInt32LE(窗口矩形.length * 6 + 1 + 3, 位); 位 += 4;
// slurp 的调用仍然不在这条链上，而这一轮把它的症状查清了一步。
//
// 让 win 调 slurp，串口上出现的是：
//     unknown op 100
//     Yunooka: exec ran out at 19 21
//     Yunooka: win px 1C 1F 1F
//
// op 100 是 0x64 —— 字符 'd' 的低字节。也就是说执行流在某个串常量内部开始解释。
// 而编译出来的字节里，'d' 只出现在路径 "docs/sub/deep.txt" 里。
//
// 上一轮那句「断在 readline 之前」是错的：readline 在 slurp 前面，所以 slurp 不可能是
// 那个原因。真正的位置是「扫描阶段对那条调用算错了长度」—— exec 从 instr_offsets 取
// 指令，所以错位只可能来自 scan_instrs 与 imm_shape，不可能来自 rsi 的前进。
//
// 下一轮从 scan_instrs 查起。
// slurp 的调用仍然不在链上。这一轮把定位推进了一层：
//
// 加了一条诊断（scan_instrs 里 opcode 超过形状表长度就报一行），而让 win 调 slurp 之后
// 串口上先出现 scan op 100、再出现 unknown op 100。所以错位发生在 scan_instrs 之前 ——
// 也就是 find_fn_by_name 交给 r12 的那个「函数体起点」已经偏了。
//
// 而 win 与前面三个函数的区别只有一处：它是第四个。所以下一轮要在 find_fn_by_name 的
// .nomatch 那一段（跳过前面每个函数体）里找 —— 前三个能跳过，第四个没跳对。
// slurp 的调用仍然不在这条链上。这一轮把诊断放到正确的地址（0x41000）之后，拿到了两组数：
//
// 一、跳过那十九行全部对得上 —— main 的两条、echo 的十三条、sum 的四条，每一条的相邻差值
//     都等于它该有的长度。所以前面三个函数体跳得一点没错。
// 二、win 的指令流从 0x41121 起、共二十一条，总长应是 0x101，最后一条该在 0x41221；
//     而它落在 0x41205 —— 差 28。
//
// 所以问题只在 win 自己的体里，而且不是从头就错。下一轮看第十八条之后那一段。
// slurp 的调用仍不在链上。这一轮把落点定到了字节上：
//
// 诊断给出的那一行是 `scan op 100 at 0x41202`，而盘上 0x41202 是 UTF-16 的字符 d ——
// 它属于一个 deep.txt 路径串（0x200 那里是长度 8，后面八个码元）。所以游标走到那里时
// 已经在串的内部了，而它是在哪一步进去的，要从前一条指令往后数。
//
// 下一轮：从 win 的指令流起点（0x41121）逐字节解析到 0x41202，找出哪一家的长度算短了。
// slurp 的调用仍不在链上，而这一轮把责任换了一边：
//
// 同一段解析器（scratch 里那二十行，按 build 的写法走）与固件的 scan_instrs（按 imm_shape
// 与 skip_imm 走）是两套独立的规则，而它们读到同一个位置、同一个 opcode：
//
//     !! 未知 opcode 100 在第 19 条
//     op=100 at 0000000000041202
//
// 两个独立实现给出同一个答案，那说明错的是 build 写出来的那一串字节，不是固件的扫描。
//
// 而解析器给出的体是 0x1121..0x1203（226 字节），21 条按设计应当是 257 字节 —— 少了 31。
// 那 31 就是「build 少写了什么」的量。
// slurp 的调用仍不在链上，而这一轮查出了一个更大的东西：它撞的是布局。
//
// 加上那三条之后，prog.hmtn 从 479 字节涨到 547，也就是从一个扇区涨到两个。而
// 文件系统后面每一个偏移都是「文件系统起 + N」写死的形状 —— docs/sub、deep.txt、规则、
// 绘图、假样本、含毒、干净、签名、外五件 —— 于是 docs/sub 正好压住了包的第二个扇区。
//
// 症状不是「布局冲突」。它是扫描在 0x202 读到 0x64（字符 d）—— 那是 "deep.txt" 那个目录
// 条目里的码元。修好那一处之后 win px 变成 1C 0F 1F、scan op 消失、slurp 读出的那一行
// 也出现了：也就是说这些轮一直在追的错位，根因就是这一处布局。
//
// 退回一条扇区，是因为「让 prog.hmtn 长到两个扇区」要先有一次能一次算完所有偏移的重排。
// 三条：常量路径、调 slurp、把内容写出去。布局现在跟着清单走，所以 prog.hmtn 涨到两个
// 扇区时后面每一个偏移都会自己往后挪 —— 这一版要证明的正是那件事。
const 试路径 = "docs/sub/deep.txt";
程序包[位++] = 5;
程序包[位++] = 2;
程序包.writeUInt16LE(试路径.length, 位); 位 += 2;
for (const 字 of 试路径) { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包[位++] = 3;
程序包.writeUInt16LE(5, 位); 位 += 2;
for (const 字 of "slurp") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包.writeUInt16LE(1, 位); 位 += 2;
程序包[位++] = 3;
程序包.writeUInt16LE(5, 位); 位 += 2;
for (const 字 of "write") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包.writeUInt16LE(1, 位); 位 += 2;
for (const r of 窗口矩形) {
  for (const 值 of r) {
    程序包[位++] = 5;
    程序包[位++] = 1;
    程序包.writeDoubleLE(值, 位); 位 += 8;
  }
  程序包[位++] = 3;
  程序包.writeUInt16LE(4, 位); 位 += 2;
  for (const 字 of "rect") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(5, 位); 位 += 2;
}
程序包[位++] = 28;                                          // 返回

// 第五个函数：filesize —— 问一份文件多少字节。
//
// 它比 win 短得多，而它证明的是另一件事：文件的大小能变成一个包里的数。前三样（执行、
// 算术、读出来打出去）都不要这个数，而编译器要 —— 它读源文件之前得知道读进来多少。
//
// 四条：常量（路径串）、slurp、len、返回。slurp 交回一个串，len 把它的长度字段翻成数。
// 路径与 win 里那一句用同一个常量，所以「同一份文件」不是两处各写一遍。
程序包.writeUInt16LE(8, 位); 位 += 2;                      // 名字长度
for (const 字 of "filesize") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
程序包.writeUInt16LE(0, 位); 位 += 2;                      // 槽数
程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
程序包.writeUInt32LE(4, 位); 位 += 4;                      // 四条指令
程序包[位++] = 5;                                           // 常量
程序包[位++] = 2;                                           // 种类：串
程序包.writeUInt16LE(试路径.length, 位); 位 += 2;
for (const 字 of 试路径) { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包[位++] = 3;                                           // 调内置 slurp
程序包.writeUInt16LE(5, 位); 位 += 2;
for (const 字 of "slurp") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包.writeUInt16LE(1, 位); 位 += 2;                      // 一参
程序包[位++] = 3;                                           // 调内置 len
程序包.writeUInt16LE(3, 位); 位 += 2;
for (const 字 of "len") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包.writeUInt16LE(1, 位); 位 += 2;                      // 一参
程序包[位++] = 28;                                          // 返回

// 第六个函数：写一份文件，再读回来打出去。
//
// 前面五样都只往一个方向走 —— 执行、算术、读、画。这一条是包第一次往文件系统里放东西，
// 而它自己把「放进去的」读回来：写和读如果各错一半、恰好抵消，它还过得去；但宿主随后
// 独立查一次目录（run_save_test 那一侧），那一步不吃包里的任何东西。
//
// 八条：常量（名字）、常量（内容）、save、丢掉返回值、常量（名字）、slurp、write、返回。
// 名字写两遍，是因为这一版的包没有局部变量 —— 常量是唯一能重复取用的东西。
程序包.writeUInt16LE(8, 位); 位 += 2;                      // 名字长度
for (const 字 of "savetest") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
程序包.writeUInt16LE(0, 位); 位 += 2;                      // 槽数
程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
程序包.writeUInt32LE(12, 位); 位 += 4;                     // 十二条指令
程序包[位++] = 5;                                           // 常量：名字
程序包[位++] = 2;
程序包.writeUInt16LE(14, 位); 位 += 2;
for (const 字 of "docs/inner.txt") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包[位++] = 5;                                           // 常量：内容
程序包[位++] = 2;
程序包.writeUInt16LE(28, 位); 位 += 2;
for (const 字 of "Yunooka wrote from a package") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包[位++] = 3;                                           // 调内置 save（两参）
程序包.writeUInt16LE(4, 位); 位 += 2;
for (const 字 of "save") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包.writeUInt16LE(2, 位); 位 += 2;
程序包[位++] = 26;                                          // 丢掉返回值
程序包[位++] = 5;                                           // 常量：名字，再来一次
程序包[位++] = 2;
程序包.writeUInt16LE(14, 位); 位 += 2;
for (const 字 of "docs/inner.txt") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包[位++] = 3;                                           // 调内置 slurp（一参）
程序包.writeUInt16LE(5, 位); 位 += 2;
for (const 字 of "slurp") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包.writeUInt16LE(1, 位); 位 += 2;
程序包[位++] = 3;                                           // 调内置 write（一参）
程序包.writeUInt16LE(5, 位); 位 += 2;
for (const 字 of "write") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包.writeUInt16LE(1, 位); 位 += 2;
// 再写一次同一个名字，内容更短。条目已经在，所以这一条走的是「覆盖」那一支。
//
// 它证明的不是「又写成功了一次」，而是「目录里没有第二条同名条目、而且量到的长度是新的
// 那一份」。一个把覆盖当成新建的实现会让目录里出现两条，而 fs_lookup 取第一条 ——
// 于是写成功了，读到的还是旧的，而串口上看不出区别。
程序包[位++] = 5;                                           // 常量：名字
程序包[位++] = 2;
程序包.writeUInt16LE(14, 位); 位 += 2;
for (const 字 of "docs/inner.txt") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包[位++] = 5;                                           // 常量：新内容
程序包[位++] = 2;
程序包.writeUInt16LE(6, 位); 位 += 2;
for (const 字 of "second") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包[位++] = 3;                                           // 调内置 save（两参）
程序包.writeUInt16LE(4, 位); 位 += 2;
for (const 字 of "save") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包.writeUInt16LE(2, 位); 位 += 2;
程序包[位++] = 26;                                          // 丢掉返回值
程序包[位++] = 28;                                          // 返回

// 第七个函数：数一个目录里有几个名字，按长度交回来。
//
// 前六个函数都是「包知道它要什么」。这一条是包第一次问「这一层有什么」——
// 编译器要遍历源文件，而遍历之前得先知道有几份。
//
// 四条：常量（目录）、list、len、返回。list 交回来的是一个串，名字之间一个空格、
// 末尾也一个 —— 与宿主自己打的那份同形，这样两边数出来的东西能直接对。
//
// 判据用长度而不是内容：23 这个数在别处没有出现过，而它同时证明了顺序与分隔符。
程序包.writeUInt16LE(8, 位); 位 += 2;                      // 名字长度
for (const 字 of "listtest") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
程序包.writeUInt16LE(0, 位); 位 += 2;                      // 槽数
程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
程序包.writeUInt32LE(4, 位); 位 += 4;                      // 四条指令
程序包[位++] = 5;                                           // 常量：目录
程序包[位++] = 2;
程序包.writeUInt16LE(4, 位); 位 += 2;
for (const 字 of "docs") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包[位++] = 3;                                           // 调内置 list（一参）
程序包.writeUInt16LE(4, 位); 位 += 2;
for (const 字 of "list") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包.writeUInt16LE(1, 位); 位 += 2;
程序包[位++] = 3;                                           // 调内置 len（一参）
程序包.writeUInt16LE(3, 位); 位 += 2;
for (const 字 of "len") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包.writeUInt16LE(1, 位); 位 += 2;
程序包[位++] = 28;                                          // 返回

// kidlookup：KID 的第一块 —— 对两个名字调 lookup，把扇区号写成串再打出去。
//
// 十二条：标记、存在的名字（docs/note.txt）走 lookup + str + write、不存在的名字
// （docs/gone.txt）走同一条路。判据在 run.mjs：标记行后面一个非零数、一个 0 ——
// 「查得到与查不到」分得开，索引这一格才算有底。lookup 与 str 都是这一轮加的内置。
程序包.writeUInt16LE(9, 位); 位 += 2;                      // 名字长度
for (const 字 of "kidlookup") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
程序包.writeUInt16LE(0, 位); 位 += 2;                      // 槽数
程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
程序包.writeUInt32LE(14, 位); 位 += 4;                     // 十四条指令（含返回）
程序包[位++] = 5;                                           // 常量：标记
程序包[位++] = 2;
程序包.writeUInt16LE(9, 位); 位 += 2;
for (const 字 of "kidlookup") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包[位++] = 3;                                           // write（标记，自带换行）
程序包.writeUInt16LE(5, 位); 位 += 2;
for (const 字 of "write") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包.writeUInt16LE(1, 位); 位 += 2;
程序包[位++] = 26;                                          // 弃
程序包[位++] = 5;                                           // 常量：存在的名字
程序包[位++] = 2;
程序包.writeUInt16LE(13, 位); 位 += 2;
for (const 字 of "docs/note.txt") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包[位++] = 3;                                           // 调内置 lookup（一参）
程序包.writeUInt16LE(6, 位); 位 += 2;
for (const 字 of "lookup") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包.writeUInt16LE(1, 位); 位 += 2;
程序包[位++] = 3;                                           // 调内置 str（一参）
程序包.writeUInt16LE(3, 位); 位 += 2;
for (const 字 of "str") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包.writeUInt16LE(1, 位); 位 += 2;
程序包[位++] = 3;                                           // write（扇区号，自带换行）
程序包.writeUInt16LE(5, 位); 位 += 2;
for (const 字 of "write") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包.writeUInt16LE(1, 位); 位 += 2;
程序包[位++] = 26;                                          // 弃
程序包[位++] = 5;                                           // 常量：不存在的名字
程序包[位++] = 2;
程序包.writeUInt16LE(13, 位); 位 += 2;
for (const 字 of "docs/gone.txt") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包[位++] = 3;                                           // lookup（一参）
程序包.writeUInt16LE(6, 位); 位 += 2;
for (const 字 of "lookup") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包.writeUInt16LE(1, 位); 位 += 2;
程序包[位++] = 3;                                           // str
程序包.writeUInt16LE(3, 位); 位 += 2;
for (const 字 of "str") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包.writeUInt16LE(1, 位); 位 += 2;
程序包[位++] = 3;                                           // write（0，自带换行）
程序包.writeUInt16LE(5, 位); 位 += 2;
for (const 字 of "write") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包.writeUInt16LE(1, 位); 位 += 2;
程序包[位++] = 26;                                          // 弃
写返回();

// kidscan：KID 的第二块 —— 扫根目录，把每个名字与它的起始扇区各写一行。
//
// 四十六条。槽：0 = i、1 = start、2 = list 交回的串。循环：i 走到空格就 emit
// [start,i) 这段名字（write 名字行、lookup + str + write 数字行），然后 start 与 i
// 都跨过空格；i 到串尾就 done。list 的串末尾带一个空格，所以最后一个名字也走
// emit 那一条路，而不会落下一个空名字。
//
// 跳转目标是写的时候就数好的 pc（这个包没有回填那一套）。改任何一条指令的
// 顺序，都要把三个跳的数重数一遍 —— 解包自检会抓错位，但抓不到「跳错了段」。
程序包.writeUInt16LE(7, 位); 位 += 2;                      // 名字长度
for (const 字 of "kidscan") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
程序包.writeUInt16LE(3, 位); 位 += 2;                      // 槽数：三个
程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
程序包.writeUInt32LE(51, 位); 位 += 4;                     // 五十一条指令
写串("kidscan");                                            //  0 标记行（判据认它，与 kidlookup 同形）
写内置("write", 1);                                         //  1
写弃();                                                     //  2
写串("");                                                   //  3  list 的参数
写内置("list", 1);                                          //  4
写存槽(2);                                                  //  5
写常量(0);                                                  //  6
写存槽(0);                                                  //  7  i = 0
写常量(0);                                                  //  8
写存槽(1);                                                  //  9  start = 0
写读槽(2);                                                  // 10 .loop
写内置("len", 1);                                           // 11
写读槽(0);                                                  // 12
写大等();                                                   // 13  len >= i
写假跳(49);                                                 // 14  真 → done
写读槽(2);                                                  // 15  ch = strsub(S, i, 1)
写读槽(0);                                                  // 16
写常量(1);                                                  // 17
写内置("strsub", 3);                                        // 18
写串(" ");                                                  // 19
写相等();                                                   // 20
写假跳(44);                                                 // 21  假（不是空格）→ i++
写读槽(2);                                                  // 22 .emit 名字 = strsub(S, start, i - start)
写读槽(1);                                                  // 23
写读槽(0);                                                  // 24
写读槽(1);                                                  // 25
写减();                                                     // 26
写内置("strsub", 3);                                        // 27
写内置("write", 1);                                         // 28
写弃();                                                     // 29
写读槽(2);                                                  // 30  lookup(名字)
写读槽(1);                                                  // 31
写读槽(0);                                                  // 32
写读槽(1);                                                  // 33
写减();                                                     // 34
写内置("strsub", 3);                                        // 35
写内置("lookup", 1);                                        // 36
写内置("str", 1);                                           // 37
写内置("write", 1);                                         // 38
写弃();                                                     // 39
写读槽(0);                                                  // 40  start = i + 1
写常量(1);                                                  // 41
写加();                                                     // 42
写存槽(1);                                                  // 43
写读槽(0);                                                  // 44 .next i++
写常量(1);                                                  // 45
写加();                                                     // 46
写存槽(0);                                                  // 47
写跳(10);                                                   // 48  → loop
写常量(0);                                                  // 49 .done
写返回();                                                   // 50

// 一个函数恰好一个返回字节。
//
// 这个坑踩过两次：加新函数时把锚点那句 28 一起复制过去，于是前一个函数的体里多一个
// 0x1c。扫描器跳完前一个函数的指令数之后落在那多出来的字节上，把它当成下一个函数的
// 名字长度（0x1c 就是 28）—— 于是「新加的函数找不到」，而症状指向名字查找，不指向包。
//
// 两次都是靠把字节摊开才看见的。这一条让它变红得早一步。
{
  const 自己 = fs.readFileSync(new URL(import.meta.url), "utf8");
  // 两样都要数。第二十二个函数起改用 写返回() 这个帮手，字面那句就不再出现在行首 ——
  // 而包头那个数从那时起也跟着停在 21，两个错刚好对上，于是这一条绿了十一格，
  // 却什么也没检查。这一格把包头对正成 32，它立刻红了，而且红得对：红在计数少算了。
  // 一条「两个错互相抵消」的检查比没有检查更贵，因为它看起来在拦。
  const 字面 = (自己.match(/程序包\[位\+\+\] = 28;/g) || []).length - 1;  // 减掉 写返回 的定义
  // 帮手那一条不带行首锚点：调用处有的缩进两格、有的不缩进，第一版锚在行首，一次都没匹配上。
  // 也不带 \b —— 定义那一行写的是 写返回 = ，后面没有括号，本来就不会被这条正则吃到。
  const 帮手 = (自己.match(/写返回\(\);/g) || []).length;
  const 写了几次 = 字面 + 帮手;
  const 声明几个 = 程序包.readUInt16LE(7);
  if (写了几次 !== 声明几个)
    失败("返回字节写了 " + 写了几次 + " 次，而包声明了 " + 声明几个
      + " 个函数 —— 一个函数恰好一个，多一个就会让后面每个函数都找不到");
}
程序包.writeUInt16LE(10, 位); 位 += 2;                     // 名字长度
for (const 字 of "removetest") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
程序包.writeUInt16LE(0, 位); 位 += 2;                      // 槽数
程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
程序包.writeUInt32LE(7, 位); 位 += 4;                      // 七条指令
程序包[位++] = 5;                                           // 常量：路径
程序包[位++] = 2;
程序包.writeUInt16LE(14, 位); 位 += 2;
for (const 字 of "docs/inner.txt") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包[位++] = 3;                                           // 调内置 remove（一参）
程序包.writeUInt16LE(6, 位); 位 += 2;
for (const 字 of "remove") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包.writeUInt16LE(1, 位); 位 += 2;
程序包[位++] = 26;                                          // 丢掉返回值
程序包[位++] = 5;                                           // 常量：目录
程序包[位++] = 2;
程序包.writeUInt16LE(4, 位); 位 += 2;
for (const 字 of "docs") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包[位++] = 3;                                           // 调内置 list（一参）
程序包.writeUInt16LE(4, 位); 位 += 2;
for (const 字 of "list") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包.writeUInt16LE(1, 位); 位 += 2;
程序包[位++] = 3;                                           // 调内置 len（一参）
程序包.writeUInt16LE(3, 位); 位 += 2;
for (const 字 of "len") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
程序包.writeUInt16LE(1, 位); 位 += 2;
程序包[位++] = 28;                                          // 返回
// 第九个函数：让包自己在屏幕上写字。
//
// 这是 rect 的下一格。rect 证明包能决定「画在哪里、画多大」，而这一条证明包能让屏幕说出
// 它想说的话 —— 一个画不出字的界面只能算一块画布。
//
// 六条指令：三个常量（x、y、颜色）、一个串常量、调内置 text（四参）、返回。压栈顺序就是
// 参数顺序 —— x、y、串、颜色 —— 而固件从栈顶往下读，所以它先拿到颜色。
//
// 颜色用 0x1C 而不是 0x2F：只要与宿主曾经写死的那个值不同，「这个像素是谁给的」就能从
// 串口上分开。用同一个值的话，一个仍然写死 0x2F 的实现会与正确的实现一模一样。
{
  程序包.writeUInt16LE(8, 位); 位 += 2;                      // 名字长度
  for (const 字 of "textline") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 槽数
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
  程序包.writeUInt32LE(6, 位); 位 += 4;                      // 六条指令
  for (const 坐标 of [40, 120]) {                            // x、y
    程序包[位++] = 5;
    程序包[位++] = 1;
    程序包.writeDoubleLE(坐标, 位); 位 += 8;
  }
  const 要写的字 = "O\nK";
  程序包[位++] = 5;                                          // 常量：要写的字
  程序包[位++] = 2;
  程序包.writeUInt16LE(要写的字.length, 位); 位 += 2;
  for (const 字 of 要写的字) { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包[位++] = 5;                                          // 常量：颜色
  程序包[位++] = 1;
  程序包.writeDoubleLE(0x1C, 位); 位 += 8;
  程序包[位++] = 3;                                          // 调内置 text（四参）
  程序包.writeUInt16LE(4, 位); 位 += 2;
  for (const 字 of "text") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(4, 位); 位 += 2;
程序包[位++] = 28;                                          // 返回
}

// 第十个函数：包画一行假名。
//
// textline 画的 O 与 K 在内嵌字表里，所以它证明的是「包能让屏幕说话」，而不是「包能让屏幕
// 说出内嵌表里没有的字」。这一格换两个平假名：内嵌表里一个都没有，于是屏幕上任何一格亮起
// 来，都只能来自盘上的字库 —— 那条路以前只有固件自己走。
//
// 六条指令，与 textline 同形：两个坐标常量、一个串常量、一个颜色常量、调内置 text、返回。
// 唯一的差别在串的内容里，而那个差别就是这一格的全部。
//
// 坐标选 160 而不是 120：textline 那三行占着 120、130、140，160 是一段干净的横带。
// 颜色用 0x2F 而不是 textline 的 0x1C：同一片屏幕上两种字色，读回来的数才分得清是谁画的。
{
  程序包.writeUInt16LE(4, 位); 位 += 2;                      // 名字长度
  for (const 字 of "kana") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 槽数
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
  程序包.writeUInt32LE(6, 位); 位 += 4;                      // 六条指令
  for (const 坐标 of [40, 160]) {                            // x、y
    程序包[位++] = 5;
    程序包[位++] = 1;
    程序包.writeDoubleLE(坐标, 位); 位 += 8;
  }
  const 假名行 = "あい";                                      // 两个十六宽的字形，内嵌表里都没有
  程序包[位++] = 5;                                          // 常量：要写的字
  程序包[位++] = 2;
  程序包.writeUInt16LE(假名行.length, 位); 位 += 2;
  for (const 字 of 假名行) { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包[位++] = 5;                                          // 常量：颜色
  程序包[位++] = 1;
  程序包.writeDoubleLE(0x2F, 位); 位 += 8;
  程序包[位++] = 3;                                          // 调内置 text（四参）
  程序包.writeUInt16LE(4, 位); 位 += 2;
  for (const 字 of "text") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(4, 位); 位 += 2;
程序包[位++] = 28;                                          // 返回
}

// 第十一个函数：把宿主递进来的那一行画到屏幕上。
//
// 这是「界面对话」的前一半。上面的 textline 画的是一份常量，而这一条画的是运行时从外面
// 进来的东西 —— 一个只能显示自己写死内容的界面，与一块牌子没有区别。
//
// 六条指令：两个坐标常量、调内置 readline（零参，返回值就是那一行的串）、一个颜色常量、
// 调内置 text（四参）、返回。顺序有讲究：readline 必须在颜色之前压栈，因为固件从栈顶往下
// 读，而 text 要的顺序是 x、y、串、颜色。
{
  程序包.writeUInt16LE(9, 位); 位 += 2;                      // 名字长度（echo2text 是九个码元）
  for (const 字 of "echo2text") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 槽数
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
  程序包.writeUInt32LE(6, 位); 位 += 4;                      // 六条指令
  for (const 坐标 of [40, 150]) {                            // x、y
    程序包[位++] = 5;
    程序包[位++] = 1;
    程序包.writeDoubleLE(坐标, 位); 位 += 8;
  }
  程序包[位++] = 3;                                          // 调内置 readline（零参）
  程序包.writeUInt16LE(8, 位); 位 += 2;
  for (const 字 of "readline") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;
  程序包[位++] = 5;                                          // 常量：颜色
  程序包[位++] = 1;
  程序包.writeDoubleLE(0x1C, 位); 位 += 8;
  程序包[位++] = 3;                                          // 调内置 text（四参）
  程序包.writeUInt16LE(4, 位); 位 += 2;
  for (const 字 of "text") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(4, 位); 位 += 2;
程序包[位++] = 28;                                          // 返回
}

// 排在 echo2text 之后：包读一份文件，把里面的假名画出来。
//
// 与 kana 的差别只在串从哪里来 —— 那个是包里的常量，这个来自盘上的 kana.txt。而这一格
// 压的东西与那一格不同：slurp 交回来的那个长度字段。两个假名是四字节、两码元，而
// draw_utf16 拿这个长度当循环次数，所以长度若错成字节数，第三段会多出两个码元的影子。
// 到这一格为止那个字段只被 ASCII 测过，而 ASCII 上两个数差两倍却没有任何一条判据去读它。
//
// 七条指令：两个坐标常量、一个文件名常量、调 slurp（一参）、一个颜色常量、调 text（四参）、
// 返回。slurp 必须落在两个坐标之后、颜色之前 —— text 要的顺序是 x、y、串、颜色，而压栈
// 顺序就是参数顺序。
{
  程序包.writeUInt16LE(8, 位); 位 += 2;                      // 名字长度（kanafile 八个码元）
  for (const 字 of "kanafile") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 槽数
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
  程序包.writeUInt32LE(7, 位); 位 += 4;                      // 七条指令
  // 坐标要与固件那个测试对得上：它清 (40,180) 起 48x16 的一片、数同一片。
  // 第一版这里写 200，而屏幕高 200 行（y 到 199）—— 包把字画到帧缓冲之外去了，
  // 测试却盯着自己清过的那一片，读数是零。两处各写一遍坐标，就是这么错的。
  for (const 坐标 of [40, 180]) {                            // x、y
    程序包[位++] = 5;
    程序包[位++] = 1;
    程序包.writeDoubleLE(坐标, 位); 位 += 8;
  }
  const 假名文件名 = "kana.txt";
  程序包[位++] = 5;                                          // 常量：文件名
  程序包[位++] = 2;
  程序包.writeUInt16LE(假名文件名.length, 位); 位 += 2;
  for (const 字 of 假名文件名) { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包[位++] = 3;                                          // 调内置 slurp（一参）
  程序包.writeUInt16LE(5, 位); 位 += 2;
  for (const 字 of "slurp") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(1, 位); 位 += 2;
  程序包[位++] = 5;                                          // 常量：颜色
  程序包[位++] = 1;
  程序包.writeDoubleLE(0x2F, 位); 位 += 8;
  程序包[位++] = 3;                                          // 调内置 text（四参）
  程序包.writeUInt16LE(4, 位); 位 += 2;
  for (const 字 of "text") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(4, 位); 位 += 2;
程序包[位++] = 28;                                          // 返回
}

// 排在 kanafile 之后：一个包从串的中间插进一段字。
//
// 这是 Carthamus 那三件里的第一件开口 —— 到这一格为止包能读文件、写文件、算数、改自己
// 的槽与全局，而一个串一旦拿到手里就是死的。文本编辑器要的第一样东西正是「从中间改」。
//
// 十条指令：原串、"Yunooka"；位置 3；插入串 "XYZ"；调 strins（三参）；存槽 0；读槽 0
// 交给 write 打出去；再读一次槽交给 len；返回长度。
//
// 为什么存槽而不是把新串留在栈上：write 会把它消费掉，而长度那一步还要它。槽在这里是
// 「一次调用里的小笔记本」，正是它存在的理由。
//
// 位置 3 是选过的：插在开头与插在末尾都能被「位置写错」的实现蒙对一部分，而中间不行。
// 期望的串是 YunXYZooka —— 「Yunooka」七个码元加三个，十个。三个错法各给出另一种：插在
// 末尾是 YunookaXYZ、插在开头是 XYZYunooka、位置当字节数则长度读成二十。
{
  程序包.writeUInt16LE(3, 位); 位 += 2;                      // 名字长度
  for (const 字 of "ins") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
  程序包.writeUInt16LE(1, 位); 位 += 2;                      // 槽数：一个就够
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
  程序包.writeUInt32LE(10, 位); 位 += 4;                     // 十条指令
  写串("Yunooka");
  写常量(3);
  写串("XYZ");
  写内置("strins", 3);
  写存槽(0);
  写读槽(0);
  写内置("write", 1);
  写读槽(0);
  写内置("len", 1);
  写返回();
}

// 排在 ins 之后：一个包删掉一段、再取出一段。
//
// 「Yunooka」七码元：删 [3,6) 得 Yuna（四），取 [2,7) 得 nooka（五）。两个结果都被交给
// write 打出去，然后返回第一个的长度。三个读数各管一件事 —— 删除的位置与数量、取出的
// 位置与数量、以及新串的长度字段；一个总是返回原串的实现过不了前两行，一个只改了内容
// 而没改长度字的实现过不了第三个数。
//
// 十五条指令。槽 0 是「一次调用里的小笔记本」：write 会把串消费掉，而长度那一步还要它。
{
  程序包.writeUInt16LE(3, 位); 位 += 2;                      // 名字长度
  for (const 字 of "cut") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
  程序包.writeUInt16LE(1, 位); 位 += 2;                      // 槽数
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
  程序包.writeUInt32LE(15, 位); 位 += 4;                     // 十五条指令
  写串("Yunooka");
  写常量(3);
  写常量(3);
  写内置("strdel", 3);
  写存槽(0);
  写读槽(0);
  写内置("write", 1);
  写串("Yunooka");
  写常量(2);
  写常量(5);
  写内置("strsub", 3);
  写内置("write", 1);
  写读槽(0);
  写内置("len", 1);
  写返回();
}

// 排在 cut 之后：编辑器的那个圈终于闭上一次。
//
// 五步：读 hello.txt、在开头插一个 "<"、写到 docs/tmp.txt、再读回来、打到屏幕上。中间
// 那份串不是包里的常量，也不是盘上的原始字节 —— 它是 strins 用 alloc64 造出来的，而
// save 要吃的正是这种东西。到这一格为止，save 只被喂过指令流里的串常量；一条「只认常量
// 区里的指针」的实现能通过此前每一条判据，而它在这里会写出一个空文件或者写崩。
//
// 写完还要删掉：docs 里多一条会让后面数目录的那几条判据变数，而那种红会指向目录，不指向
// 这一格。所以这一格自己收尾 —— remove 也是内置，用得上。
//
// 十九条指令。槽 0 存那份改过的串：save、slurp、write、remove 四步都要它或者它的长度。
{
  程序包.writeUInt16LE(4, 位); 位 += 2;                      // 名字长度
  for (const 字 of "edit") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
  程序包.writeUInt16LE(1, 位); 位 += 2;                      // 槽数
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
  程序包.writeUInt32LE(19, 位); 位 += 4;                     // 十九条指令
  写串("hello.txt");
  写内置("slurp", 1);
  写常量(0);
  写串("<");
  写内置("strins", 3);
  写存槽(0);
  写串("docs/tmp.txt");
  写读槽(0);
  写内置("save", 2);
  写弃();
  写串("docs/tmp.txt");
  写内置("slurp", 1);
  写内置("write", 1);
  写串("docs/tmp.txt");
  写内置("remove", 1);
  写弃();
  写读槽(0);
  写内置("len", 1);
  写返回();
}

// 排在 edit 之后：三次按键，光标跟着走。
//
// 到这一格为止，区间读写那三块都是「一次调用、一次改」。而编辑器是「改完接着改下一处」，
// 于是它需要的不是更复杂的区间，是**状态**：缓冲区与光标各住一个全局，每一次按键读它们、
// 改一处、写回去，而光标自己也加一。这一段代码在三件里属于第二件（文本缓冲区），却第一次
// 把第三件（区间读写）连着用了三次。
//
// 三种坏法各给出一个不同的串，所以一条判据分得开它们：
//   光标前进     Yun123ooka  （六）
//   光标不动     Yun321ooka  （三次都插在第 3 位，后插的在前）
//   缓冲不保存   3           （每次从常量起，只有最后一次留下）
//
// 全局 0 与 1 是这一格挑的：包里的别处用过 3、4、9、16、21、22，而全局区不清零，所以
// 挑空位是必须的，不是讲究。
{
  程序包.writeUInt16LE(4, 位); 位 += 2;                      // 名字长度
  for (const 字 of "keys") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 槽数：状态住全局
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
  程序包.writeUInt32LE(35, 位); 位 += 4;                     // 三十五条指令
  写串("Yunooka"); 写存全局(0);                               // 缓冲区
  写常量(3); 写存全局(1);                                     // 光标
  for (const 键 of ["1", "2", "3"]) {                        // 三次按键，每次九条
    写读全局(0); 写读全局(1); 写串(键); 写内置("strins", 3); 写存全局(0);
    写读全局(1); 写常量(1); 写加(); 写存全局(1);
  }
  写读全局(0); 写内置("write", 1);                            // 打出来
  写读全局(1);                                                // 返回光标
  写返回();
}

// 排在 keys 之后：光标自己画出来，而位置由 textw 算。
//
// 到这一格为止，光标只是一个数 —「第三个字符之后」。而一个编辑器要让人看见它，于是它得
// 变成一个像素坐标，而那个坐标由「前面那些字一共多宽」决定。字有八宽与十六宽两种，所以在
// 第一个假名之后，按八列乘字数的实现就把光标画进字里去了。
//
// 十八条指令：先画「あい」（x=40、y=120、字色 0F），再量它多宽、加 40 当 x，在 y=90 画
// 一个两像素宽十六像素高的光标（色 2F），最后返回那个宽度。
//
// 光标画在 y=90 而不是字形所在的那一行，是为了让判据读得到干净的背景：字形占 40..71 与
// 120..135，光标占 72..73 与 90..105。两个区域不重叠，所以「73 亮而 69 暗」这一对数只说
// 一件事 —— 宽度算对了。
{
  程序包.writeUInt16LE(6, 位); 位 += 2;                      // 名字长度
  for (const 字 of "cursor") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
  程序包.writeUInt16LE(1, 位); 位 += 2;                      // 槽数：宽度借住一下
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
  程序包.writeUInt32LE(18, 位); 位 += 4;                     // 十八条指令
  写常量(40); 写常量(120); 写串("あい"); 写常量(0x0F); 写内置("text", 4);
  写串("あい"); 写内置("textw", 1); 写存槽(0);
  写读槽(0); 写常量(40); 写加();                              // x = 宽度 + 起点
  写常量(90); 写常量(2); 写常量(16); 写常量(0x2F);
  写内置("rect", 5);
  写读槽(0);
  写返回();
}

// 排在 cursor 之后：第一次有一个字符从外面进来，并且改了缓冲区。
//
// 到上一格为止，进缓冲区的字都是包自己写死的常量。这一格换掉那个来源：readline 拿到宿主
// 攒的那一行，strsub 从它头上取一个码元，strins 把它插进光标处，光标前进一格。四种内置
// 接在一起 —— 而它们各自都测过，所以红的只可能是接线。
//
// 那一行是 "echo hello world"（信箱盘的第一个通道），第一个码元是 'e'。于是 "Yunooka"
// 在位置 3 插一个 'e' 得 "Yuneooka"（八个码元），光标从 3 走到 4。
//
// 二十条指令。全局 0 与 1 在这里自己初始化，而不是接着 keys 那一格的结果 —— 判据不该依赖
// 测试的顺序，而「状态从上一轮延续」这件事归 Carthamus 自己，不归一个测试。
{
  程序包.writeUInt16LE(5, 位); 位 += 2;                      // 名字长度
  for (const 字 of "press") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 槽数
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
  程序包.writeUInt32LE(20, 位); 位 += 4;                     // 二十条指令
  写串("Yunooka"); 写存全局(0);
  写常量(3); 写存全局(1);
  写读全局(0); 写读全局(1);                                   // 缓冲区、光标：strins 的前两参
  写内置("readline", 0);                                      // 那一行
  写常量(0); 写常量(1); 写内置("strsub", 3);                  // 取头一个码元
  写内置("strins", 3);
  写存全局(0);
  写读全局(1); 写常量(1); 写加(); 写存全局(1);                 // 光标前进一格
  写读全局(0); 写内置("write", 1);
  写读全局(1);
  写返回();
}

// 排在 press 之后：第一个码点从信箱来，而不是从启动前那一行。
//
// press 用的 readline 是宿主启动前放好的那一行 —— 一整个进程里它不会变。信箱不一样：客人机
// 在运行时一块一块读，每读一条队头就走一格，所以第二条与第一条是不同的字节。nextkey 把
// 那一条按键交出来，形状是「一个单码元的串」，于是它走的是与 readline 完全同一条路：
// strins 把它插进光标处。
//
// 十四条指令。宿主在这一趟的第 6 个扇区上放的是 0x5A（'Z'），于是 "Yunooka" 在位置 3 插一个
// 'Z' 得 "YunZooka"，光标从 3 走到 4。
//
// 键码选 0x5A 而不是 0x4D：前面两条消息（第 4 与第 5 个扇区）都是 0x4D，用同一个数的话
// 「读到的是哪一条」在读数上分不开。
//
// 这个数（十七条）是数出来的，不是估的：写串、写存全局、写常量、写存全局、写读全局、写读全局、
// 写内置、写内置、写存全局、写读全局、写常量、写加、写存全局、写读全局、写内置、写读全局、
// 写返回。第一版写成十四条，于是 find_fn_by_name 跳过十四条之后落在函数体中间 —— 后面每一个
// 函数都找不到，而读数指向的是「progtitle missing」而不是包。
{
  程序包.writeUInt16LE(5, 位); 位 += 2;                      // 名字长度
  for (const 字 of "type2") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 槽数
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
  程序包.writeUInt32LE(17, 位); 位 += 4;                     // 十七条指令
  写串("Yunooka"); 写存全局(0);
  写常量(3); 写存全局(1);
  写读全局(0); 写读全局(1);
  写内置("nextkey", 0);
  写内置("strins", 3);
  写存全局(0);
  写读全局(1); 写常量(1); 写加(); 写存全局(1);
  写读全局(0); 写内置("write", 1);
  写读全局(1);
  写返回();
}

// 排在 type2 之后：一份多行的文件铺到屏幕上。
//
// 到这一格为止，包里画过的串都是单行 —— 而盘上每一份文本都带换行，编辑器打开的第一份文件
// 也一定不止一行。draw_utf16 认 0x0A、行距十像素，而那条路从来没有被一份真文件压过：以前
// 那些串的换行要么在常量里（textline 那个 "O\nK"），要么根本没有。
//
// math.txt 是四行、UTF-16、一百一十八字节（五十九个码元）。于是这一格同时压三件事：
// slurp 按码元读（不是按字节）、换行真的被认、行距是十。
//
// 十一条指令：两个坐标常量、文件名、slurp、存槽（那个串还要用两次）、读槽、颜色、text
// 四参、读槽、len、返回。槽在这里是「手里的东西先放下」，因为 text 会把它消费掉，而长度
// 那一步还要它 —— 与 ins 那一格同一个理由。
//
// 返回的是 slurp 交回来的串长度（五十九个码元）。一个按字节读的实现会给 118，而屏幕上
// 那四行也会因为每两个字节一个码元而全成空白 —— 两个读数一起才说得清是读错了还是画错了。
{
  程序包.writeUInt16LE(5, 位); 位 += 2;                      // 名字长度
  for (const 字 of "mline") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 槽数
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
  程序包.writeUInt32LE(7, 位); 位 += 4;                      // 七条指令
  写常量(20); 写常量(20);
  写串("math.txt");
  写内置("slurp", 1);
  写常量(0x0F);
  写内置("text", 4);
  写返回();
}

// 排在 mline 之后：只量同一份文件多长，不画。
//
// 拆出来是因为上一版把「画」与「量」写在一条序列里，而两者给的数对不上：屏幕上四行都在，
// 而返回的长度是一。一条读数说一件事，两条矛盾时先问「它们量的是不是同一个东西」——
// 而拆成两个函数就是那个问法的落地：同一个 slurp、同一步 len，只是不再与 text 挤在一条
// 栈上。四条指令：串、slurp、len、返回。
{
  程序包.writeUInt16LE(4, 位); 位 += 2;                      // 名字长度
  for (const 字 of "mlen") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 槽数
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
  程序包.writeUInt32LE(4, 位); 位 += 4;                      // 四条指令
  写串("math.txt");
  写内置("slurp", 1);
  写内置("len", 1);
  写返回();
}

// 排在 mlen 之后：按名字启动另一个包里的一个函数。
//
// 前面那三个桥（runpkg、runpkg1、runpkg2）都写死了「跑哪个包的哪个函数」，它们证明的是
// 「这件事能发生」；这一条补的是「这件事能被程序指定」—— 包名与函数名都是这一格里写下的
// 两个常量，而固件那一侧一个名字都不知道。
//
// 四条指令：包名、函数名、调 runpkgn（两参）、返回。目标是 prog.hmtn 的 sum —— 同一个包
// 的另一个函数，所以这一条压的是「名字被当数据用了」，而「另一个包」那一半由 myon 那条
// 桥的判据压着。
{
  程序包.writeUInt16LE(6, 位); 位 += 2;                      // 名字长度
  for (const 字 of "launch") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 槽数
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
  程序包.writeUInt32LE(4, 位); 位 += 4;                      // 四条指令
  写串("prog.hmtn");
  写串("sum");
  写内置("runpkgn", 2);
  写返回();
}

// 排在 launch 之后：启动那个真的程序。
//
// launch 那一格证明「名字能被当数据用」，它跑的是同一个包里的 sum —— 那仍然是一次调用。
// 这一条跑的是另一份包里的 main：两份包之间只有名字，没有共享的地址空间、偏移表或栈。
// 于是「启动」这个词在这里第一次与「调用」分开。
//
// 四条指令：包名、函数名、调 runpkgn、返回。它把内层那个程序返回的宽度原样带出来 —— 而那个
// 宽度是 edit.hmtn 自己读文件、自己量出来的，外面这一层一个数都不知道。
{
  程序包.writeUInt16LE(3, 位); 位 += 2;                      // 名字长度
  for (const 字 of "app") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 槽数
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
  程序包.writeUInt32LE(4, 位); 位 += 4;                      // 四条指令
  写串("edit.hmtn");
  写串("main");
  写内置("runpkgn", 2);
  写返回();
}

// 排在 app 之后：一个包替自己声明它要改的那一段。
//
// 这是 CARTHAMUS.txt 第二节那句承诺的兑现 —— 它是声明的第一个消费者。在此之前那张表只有
// 固件自己的测试摸得到；包能读写文件、能算、能画，却不知道自己写的那一段有没有别人占着。
//
// 十四条指令：声明 (主体 20、文件 1、[800,808))，把结果放进槽 0；再声明 (主体 21、同一个
// 文件、[804,812))，弃掉它（那一条被挡，而挡路的字号由内核打印）；最后返回槽 0 —— 也就是
// 第一个声明进没进去。弃而不是加，是因为这两个结果的语义不同：1 是「进去了」，20 是「被谁
// 挡着」，加起来没有意义。
//
// 主体与区间是挑过的：20 与 21 没被任何别的判据用过，800..812 也在声明表那七条判据用过的
// 区间之外 —— 于是「哪两行属于这一格」在串口上不含糊。
{
  程序包.writeUInt16LE(4, 位); 位 += 2;                      // 名字长度
  for (const 字 of "hold") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
  程序包.writeUInt16LE(1, 位); 位 += 2;                      // 槽数：第一个结果借住一下
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
  程序包.writeUInt32LE(14, 位); 位 += 4;                     // 十四条（两个声明各五条，加存槽、弃、读槽、返回）
  写常量(20); 写常量(1); 写常量(800); 写常量(808); 写内置("claimp", 4);
  写存槽(0);
  写常量(21); 写常量(1); 写常量(804); 写常量(812); 写内置("claimp", 4);
  写弃();
  写读槽(0);
  写返回();
}

// 排在 kanafile 之后：画一个带标题的窗口。
//
// 这是把已有的两样合起来：win 画三层矩形（底色、标题栏、内容区），text 写字。合起来的
// 结果是屏幕上第一个「窗口」而不是一块画布 —— 一个框加上它自己说的话。
//
// 七条指令：调包里的 win（零参）、两个坐标常量（70、84）、一个串常量（MYON）、一个颜色
// 常量（0x0F，与内容区同色）、调内置 text（四参）、返回。
//
// win 是包里自己的一个函数（三层矩形），不是内置 —— 所以那一句是 opcode 4（调用），
// 不是 3（内置）。第一版写成 3，于是它去内置表里找一个叫 win 的处理者，找不到，串口上
// 只留一行 unknown builtin 与 exec ran out at 0 7；窗口因此没画，标题也没画。
//
// 标题的 y 是 84：标题栏从 81 到 92，字高八，所以 84 到 91 都在栏内。这个数不是随手挑的
// —— 它落在 81 + 3 上，上下各留三像素。
{
  程序包.writeUInt16LE(8, 位); 位 += 2;                      // 名字长度（titlewin 是八个码元）
  for (const 字 of "titlewin") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 槽数
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
  程序包.writeUInt32LE(7, 位); 位 += 4;                      // 七条指令
  程序包[位++] = 4;                                          // 调用包里自己的 win（零参）
  程序包.writeUInt16LE(3, 位); 位 += 2;
  for (const 字 of "win") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;
  for (const 坐标 of [70, 84]) {                             // 标题的 x、y
    程序包[位++] = 5;
    程序包[位++] = 1;
    程序包.writeDoubleLE(坐标, 位); 位 += 8;
  }
  const 标题 = "MYON";
  程序包[位++] = 5;                                          // 常量：标题
  程序包[位++] = 2;
  程序包.writeUInt16LE(标题.length, 位); 位 += 2;
  for (const 字 of 标题) { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包[位++] = 5;                                          // 常量：颜色
  程序包[位++] = 1;
  程序包.writeDoubleLE(0x0F, 位); 位 += 8;
  程序包[位++] = 3;                                          // 调内置 text（四参）
  程序包.writeUInt16LE(4, 位); 位 += 2;
  for (const 字 of "text") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(4, 位); 位 += 2;
程序包[位++] = 28;                                          // 返回
}

// 第十二个函数：在窗口里写字，而字要越界。
//
// 十六格指令：四个常量设裁剪（60、80、260、170）、调 clip、四个常量给 text（240、84、
// LONG、0x0F）、调 text、四个零常量关裁剪、调 clip、返回。
//
// 字从 240 起写四个字符，所以占 240 到 271，而裁剪的右边界是 260 —— 第三个字符的后半与
// 第四个字符整个落在外面。判据要读的正是那个「本该有字，却被裁掉」的位置。
{
  程序包.writeUInt16LE(7, 位); 位 += 2;                      // 名字长度（clipped 是七个码元）
  for (const 字 of "clipped") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 槽数
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
  程序包.writeUInt32LE(16, 位); 位 += 4;                     // 十六条指令
  for (const 值 of [60, 80, 260, 170]) {                     // 裁剪矩形
    程序包[位++] = 5;
    程序包[位++] = 1;
    程序包.writeDoubleLE(值, 位); 位 += 8;
  }
  程序包[位++] = 3;                                          // 调内置 clip（四参）
  程序包.writeUInt16LE(4, 位); 位 += 2;
  for (const 字 of "clip") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(4, 位); 位 += 2;
  for (const 值 of [240, 84]) {                              // 字的 x、y
    程序包[位++] = 5;
    程序包[位++] = 1;
    程序包.writeDoubleLE(值, 位); 位 += 8;
  }
  const 越界标题 = "LONG";
  程序包[位++] = 5;                                          // 常量：字
  程序包[位++] = 2;
  程序包.writeUInt16LE(越界标题.length, 位); 位 += 2;
  for (const 字 of 越界标题) { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包[位++] = 5;                                          // 常量：颜色
  程序包[位++] = 1;
  程序包.writeDoubleLE(0x0F, 位); 位 += 8;
  程序包[位++] = 3;                                          // 调内置 text（四参）
  程序包.writeUInt16LE(4, 位); 位 += 2;
  for (const 字 of "text") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(4, 位); 位 += 2;
  for (const 值 of [0, 0, 0, 0]) {                           // 关掉裁剪
    程序包[位++] = 5;
    程序包[位++] = 1;
    程序包.writeDoubleLE(值, 位); 位 += 8;
  }
  程序包[位++] = 3;
  程序包.writeUInt16LE(4, 位); 位 += 2;
  for (const 字 of "clip") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(4, 位); 位 += 2;
程序包[位++] = 28;                                          // 返回
}

// 第十三个函数：把一个文件的内容画进窗口里。
//
// 七条指令：两个坐标常量（70、100）、一个路径常量（docs/note.txt）、调内置 slurp、
// 一个颜色常量（0x2F）、调内置 text（四参）、返回。
//
// 压栈顺序是这一格唯一要注意的地方：slurp 的返回值直接压在 x、y 上面，于是栈上依次是
// x、y、串、颜色 —— 正是 text 要的顺序。中间不需要任何暂存，因为「函数返回值压在自己
// 那一步的栈顶上」这条规矩让三层调用能直接串起来。
//
// 颜色用 0x2F 而不是内容区的 0x0F：同色的话字画上去也看不见，而那看起来像「什么都没画」。
{
  程序包.writeUInt16LE(8, 位); 位 += 2;                      // 名字长度（showfile 是八个码元）
  for (const 字 of "showfile") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 槽数
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
  程序包.writeUInt32LE(7, 位); 位 += 4;                      // 七条指令
  for (const 值 of [70, 100]) {                              // 字的 x、y
    程序包[位++] = 5;
    程序包[位++] = 1;
    程序包.writeDoubleLE(值, 位); 位 += 8;
  }
  const 要读的 = "docs/note.txt";
  程序包[位++] = 5;                                          // 常量：路径
  程序包[位++] = 2;
  程序包.writeUInt16LE(要读的.length, 位); 位 += 2;
  for (const 字 of 要读的) { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包[位++] = 3;                                          // 调内置 slurp（一参）
  程序包.writeUInt16LE(5, 位); 位 += 2;
  for (const 字 of "slurp") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(1, 位); 位 += 2;
  程序包[位++] = 5;                                          // 常量：颜色
  程序包[位++] = 1;
  程序包.writeDoubleLE(0x2F, 位); 位 += 8;
  程序包[位++] = 3;                                          // 调内置 text（四参）
  程序包.writeUInt16LE(4, 位); 位 += 2;
  for (const 字 of "text") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(4, 位); 位 += 2;
程序包[位++] = 28;                                          // 返回
}

// 第十四个函数：证明「写槽」这条指令真的写进去了。
//
// 四条指令：常量 42、写槽 1、读槽 1、返回。它短得几乎不像一课，但那是刻意的：这一条要
// 验的是「写与读看到同一个格子」，掺进别的东西（循环、条件）就分不清是哪一环坏的。
//
// 判据的力气在「分辨力」上：如果写槽是空操作，读槽读到的会是一格初始值零，于是返回 0
// 而不是 42。所以这个函数跑出 42 这件事，证明的是写进去了，而不只是「没有报错」。
//
// 槽 1 而不是槽 0：槽 0 是第一个参数的位置。这个函数零参，所以槽 0 空着；用槽 1 是为了
// 顺便记下「槽号从 0 数」这个约定在包里也成立 —— 若哪天槽号变成从 1 数，这一条会红。
//
// 操作码用 34，不占已有的号。第一版占了 17，而 17 在 HMYR 那 34 条里是另一个指令、
// 形状也不同 —— 种子是 HMYR 产的，里面就有 17，于是种子族那九项的解析全跟着错。
// 追加在末尾、旧号不动，正是 design/INSTR-MAP.txt 写下的那条纪律。
{
  程序包.writeUInt16LE(9, 位); 位 += 2;                      // 名字长度（slotwrite 是九个码元）
  for (const 字 of "slotwrite") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
  程序包.writeUInt16LE(2, 位); 位 += 2;                      // 槽数：用两个，写的是槽 1
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
  程序包.writeUInt32LE(4, 位); 位 += 4;                      // 四条指令
  程序包[位++] = 5;                                          // 常量 42
  程序包[位++] = 1;
  程序包.writeDoubleLE(42.0, 位); 位 += 8;
  程序包[位++] = 34;                                         // 写槽：槽号 1
  程序包.writeUInt16LE(1, 位); 位 += 2;
  程序包[位++] = 19;                                         // 读槽：槽号 1
  程序包.writeUInt16LE(1, 位); 位 += 2;
程序包[位++] = 28;                                          // 返回
}

// 第十五个函数：包里第一次转起来。
//
// 二十六格指令，而它的形状是任何一门语言的第一个循环：
//
//   槽 0 = 计数器 i，槽 1 = 当前的 x
//   0  常量 0        1  写槽 0       i = 0
//   2  常量 40       3  写槽 1       x = 40
//   4  取 0          5  常量 3       6  大等        i >= 3 ?
//   7  真跳 24                                   是就跳出
//   8  取 1   9 常量 170  10 常量 8  11 常量 8  12 常量 0x2F
//   13 调内置 rect（五参）  14 弃       画一个 8x8 的方块
//   15 取 1  16 常量 20  17 加  18 写槽 1          x = x + 20
//   19 取 0  20 常量 1   21 加  22 写槽 0          i = i + 1
//   23 跳 4                                        回到循环顶
//   24 取 0  25 返回                               返回 i
//
// y 用 170 而不是 150：150 那一行是输入回显画的字，两者会叠在一起，而「没有第四个方块」
// 那个判据点必须落在干净的位置上。
//
// 没有乘法，所以 x 用槽累加而不是 i * 20 —— 这一版的算术只有加、除、等与大等四条。
// 这不是将就：i * 20 需要乘，而加上乘是为了一个能被累加替代的算式。
{
  程序包.writeUInt16LE(9, 位); 位 += 2;                      // 名字长度（loopthree 是九个码元）
  for (const 字 of "loopthree") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
  程序包.writeUInt16LE(2, 位); 位 += 2;                      // 槽数：计数器与当前的 x
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
  程序包.writeUInt32LE(26, 位); 位 += 4;                     // 二十六条指令
  const 数值 = (值) => {
    程序包[位++] = 5;
    程序包[位++] = 1;
    程序包.writeDoubleLE(值, 位); 位 += 8;
  };
  const 写槽 = (槽) => { 程序包[位++] = 34; 程序包.writeUInt16LE(槽, 位); 位 += 2; };
  const 取槽 = (槽) => { 程序包[位++] = 19; 程序包.writeUInt16LE(槽, 位); 位 += 2; };
  数值(0); 写槽(0);                                          // i = 0
  数值(40); 写槽(1);                                         // x = 40
  取槽(0); 数值(3); 程序包[位++] = 9;                        // i >= 3
  程序包[位++] = 16; 程序包[位++] = 24; 程序包[位++] = 0; 程序包[位++] = 0; 程序包[位++] = 0;
                                                             // 真跳 24（立即数是四个字节的绝对 pc）
  取槽(1); 数值(170); 数值(8); 数值(8); 数值(0x2F);
  程序包[位++] = 3;                                          // 调内置 rect（五参）
  程序包.writeUInt16LE(4, 位); 位 += 2;
  for (const 字 of "rect") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(5, 位); 位 += 2;
  程序包[位++] = 26;                                         // 弃掉 rect 的返回值
  取槽(1); 数值(20); 程序包[位++] = 0; 写槽(1);              // x = x + 20
  取槽(0); 数值(1); 程序包[位++] = 0; 写槽(0);               // i = i + 1
  程序包[位++] = 13; 程序包[位++] = 4; 程序包[位++] = 0; 程序包[位++] = 0; 程序包[位++] = 0;
                                                             // 跳 4
  取槽(0);                                                   // 返回值：i
程序包[位++] = 28;                                          // 返回
}

// 第十六、十七个函数：全局的两半，分成两个函数写。
//
// 为什么必须在两个函数里：全局与槽的差别只有一处 —— 槽随帧生死，全局不随。而在同一个
// 函数里写完再读，那个差别看不出来（槽也能写再读，上一格已经证过）。所以判据必须跨两次
// 调用：第一次 globalset 写，第二次 globalget 读。若「全局」其实落在了槽里，第二次读到的
// 会是空 —— 因为那时已经是另一帧、甚至是另一次 exec 了。
//
// 编号用 3 而不是 0：让判据里的数字不至于与「零」「空」混在一起。
{
  程序包.writeUInt16LE(9, 位); 位 += 2;                      // globalset 是九个码元
  for (const 字 of "globalset") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 槽数
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
  程序包.writeUInt32LE(4, 位); 位 += 4;                      // 四条指令
  程序包[位++] = 5;                                          // 常量 7
  程序包[位++] = 1;
  程序包.writeDoubleLE(7.0, 位); 位 += 8;
  程序包[位++] = 36;                                         // 全域存：编号 3
  程序包.writeUInt16LE(3, 位); 位 += 2;
  程序包[位++] = 5;                                          // 再常量 7（上一条把它弹走了）
  程序包[位++] = 1;
  程序包.writeDoubleLE(7.0, 位); 位 += 8;
程序包[位++] = 28;                                          // 返回 7
}
{
  程序包.writeUInt16LE(9, 位); 位 += 2;                      // globalget 是九个码元
  for (const 字 of "globalget") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 槽数
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
  程序包.writeUInt32LE(2, 位); 位 += 4;                      // 两条指令
  程序包[位++] = 35;                                         // 全域取：编号 3
  程序包.writeUInt16LE(3, 位); 位 += 2;
程序包[位++] = 28;                                          // 返回它
}

// 第十八到二十个函数：拖动。三样都是包里的事 —— 设位置、照位置画、改位置。
//
// 全局 5 是 x、全局 6 是 y。三个函数分开写，因为它们各自要被单独调用一次：
//   resetpos  把位置设回 (40, 180)
//   mark      照全局的位置画一个 8x8 的方块
//   right60   把 x 加六十
//
// 判据的形状就是「同一个 mark 画在两个地方」：先 resetpos + mark，读第一处；再 right60 +
// mark，读第二处。若 mark 忽略全局、把坐标写死，第二次读到的就是零。
//
// 这就是「界面」与「一幅画」的分界：前者同一个东西在两帧之间会变，而变的是它的状态，
// 不是画它的那串指令。
{
  程序包.writeUInt16LE(8, 位); 位 += 2;                      // resetpos 是八个码元
  for (const 字 of "resetpos") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 槽数
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
  程序包.writeUInt32LE(5, 位); 位 += 4;                      // 五条指令
  程序包[位++] = 5; 程序包[位++] = 1; 程序包.writeDoubleLE(40.0, 位); 位 += 8;
  程序包[位++] = 36; 程序包.writeUInt16LE(5, 位); 位 += 2;   // 全局 5 = 40
  程序包[位++] = 5; 程序包[位++] = 1; 程序包.writeDoubleLE(180.0, 位); 位 += 8;
  程序包[位++] = 36; 程序包.writeUInt16LE(6, 位); 位 += 2;   // 全局 6 = 180
程序包[位++] = 28;
}
{
  程序包.writeUInt16LE(4, 位); 位 += 2;                      // mark 是四个码元
  for (const 字 of "mark") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;
  程序包.writeUInt16LE(0, 位); 位 += 2;
  程序包.writeUInt16LE(0, 位); 位 += 2;
  程序包.writeUInt32LE(8, 位); 位 += 4;                      // 八条：两个全域取、三个常量、rect、弃、返回
  程序包[位++] = 35; 程序包.writeUInt16LE(5, 位); 位 += 2;   // 全局 5（x）
  程序包[位++] = 35; 程序包.writeUInt16LE(6, 位); 位 += 2;   // 全局 6（y）
  程序包[位++] = 5; 程序包[位++] = 1; 程序包.writeDoubleLE(8.0, 位); 位 += 8;
  程序包[位++] = 5; 程序包[位++] = 1; 程序包.writeDoubleLE(8.0, 位); 位 += 8;
  程序包[位++] = 5; 程序包[位++] = 1; 程序包.writeDoubleLE(0x2F, 位); 位 += 8;
  程序包[位++] = 3;
  程序包.writeUInt16LE(4, 位); 位 += 2;
  for (const 字 of "rect") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(5, 位); 位 += 2;
  程序包[位++] = 26;                                         // 弃掉返回值
程序包[位++] = 28;
}
{
  程序包.writeUInt16LE(7, 位); 位 += 2;                      // right60 是七个码元
  for (const 字 of "right60") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;
  程序包.writeUInt16LE(0, 位); 位 += 2;
  程序包.writeUInt16LE(0, 位); 位 += 2;
  程序包.writeUInt32LE(5, 位); 位 += 4;                      // 五条指令
  程序包[位++] = 35; 程序包.writeUInt16LE(5, 位); 位 += 2;   // 全局 5
  程序包[位++] = 5; 程序包[位++] = 1; 程序包.writeDoubleLE(60.0, 位); 位 += 8;
  程序包[位++] = 0;                                          // 加
  程序包[位++] = 36; 程序包.writeUInt16LE(5, 位); 位 += 2;   // 写回全局 5
程序包[位++] = 28;
}

// 第二十一个函数：橡皮。
//
// 与 mark 逐条一样，只有最后一个常量不同 —— 颜色 0 而不是 0x2F。所以它没有引入任何新
// 机制：rect 本来就是「填充一个矩形」，而把一块地方涂成背景色就是擦除。加一个 fill 内置
// 会让「擦」变成一个独立动词，而这一层还不需要那个区别。
//
// 它存在的理由在调用顺序上，不在它自己身上：擦旧位置、改坐标、画新位置 —— 三步连起来才是
// 「一帧」。缺了中间那一步，拖动就变成「在屏幕上撒方块」。
{
  程序包.writeUInt16LE(5, 位); 位 += 2;                      // erase 是五个码元
  for (const 字 of "erase") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;
  程序包.writeUInt16LE(0, 位); 位 += 2;
  程序包.writeUInt16LE(0, 位); 位 += 2;
  程序包.writeUInt32LE(8, 位); 位 += 4;                      // 八条：与 mark 同形
  程序包[位++] = 35; 程序包.writeUInt16LE(5, 位); 位 += 2;   // 全局 5（x）
  程序包[位++] = 35; 程序包.writeUInt16LE(6, 位); 位 += 2;   // 全局 6（y）
  程序包[位++] = 5; 程序包[位++] = 1; 程序包.writeDoubleLE(8.0, 位); 位 += 8;
  程序包[位++] = 5; 程序包[位++] = 1; 程序包.writeDoubleLE(8.0, 位); 位 += 8;
  程序包[位++] = 5; 程序包[位++] = 1; 程序包.writeDoubleLE(0.0, 位); 位 += 8;
  程序包[位++] = 3;
  程序包.writeUInt16LE(4, 位); 位 += 2;
  for (const 字 of "rect") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(5, 位); 位 += 2;
  程序包[位++] = 26;
程序包[位++] = 28;
}

// 第二十二个函数：重绘标题。
//
// 前面每一格画的都是常量 —— titlewin 的 MYON 写死在指令里，于是同一个函数永远画出同一幅
// 画面。这一格要的是另一件事：同一个函数，两帧之间画出不同的字，而它的指令一个字节都没变。
//
// 一个函数里三步连成一帧：
//   一、把整个标题栏重刷一遍（矩形 61,81,198,12 涂成标题栏自己的底色 0x1C）
//   二、读全局 9（选择子）
//   三、按它选一个字画在标题的位置上
//
// 擦的是矩形，不是「上一个字占的那几个像素」：包不知道上一个字有多宽，也不需要知道。一个
// 窗口重绘自己的某一块区域，本来就是把那块区域整个刷掉再画。
//
// 判据取两个像素，各落在一个字的关键位置上。字体是 8x8，每字节一行，最高位是最左像素：
//   'O' 的顶横是 0x3C，亮在 x+2..x+5 —— 所以 (x+3, y+0) 亮
//   'X' 的顶行是 0x66，亮在 x+1,x+2,x+5,x+6 —— 同一处是空的
//   'X' 的中心是 0x18，亮在 x+3,x+4 —— 所以 (x+3, y+3) 亮
//   'O' 的第四行是 0x66，在那两格是空的
// 两个字在这两点上正好互换，所以读数 0F 1C 1C 0F 的顺序本身就是内容。
//
// 选择子用全局 9 而不是已有的 3：全局 3 早被 globalset 那一格写成了 7，而串口的判据是按
// 顺序跑的。一条判据若依赖另一条判据留下的状态，它红的理由就永远说不清。
{
  程序包.writeUInt16LE(7, 位); 位 += 2;                      // retitle 是七个码元
  for (const 字 of "retitle") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 槽数
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
  程序包.writeUInt32LE(25, 位); 位 += 4;                     // 二十五条
  // 一、擦标题栏（指令 0..6）
  for (const 值 of [61, 81, 198, 12, 0x1C]) {
    程序包[位++] = 5;
    程序包[位++] = 1;
    程序包.writeDoubleLE(值, 位); 位 += 8;
  }
  程序包[位++] = 3;
  程序包.writeUInt16LE(4, 位); 位 += 2;
  for (const 字 of "rect") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(5, 位); 位 += 2;
  程序包[位++] = 26;                                         // 弃掉 rect 的返回值
  // 二、选择子（指令 7..10）：全局 9 大于等于 1 就走 X 分支
  程序包[位++] = 35; 程序包.writeUInt16LE(9, 位); 位 += 2;
  程序包[位++] = 5; 程序包[位++] = 1; 程序包.writeDoubleLE(1.0, 位); 位 += 8;
  程序包[位++] = 9;                                          // 大于等于
  程序包[位++] = 14; 程序包.writeUInt32LE(18, 位); 位 += 4;  // 假则跳到第十八条
  // 三、X 分支（指令 11..17）
  for (const 值 of [70, 84]) {
    程序包[位++] = 5; 程序包[位++] = 1; 程序包.writeDoubleLE(值, 位); 位 += 8;
  }
  程序包[位++] = 5; 程序包[位++] = 2; 程序包.writeUInt16LE(1, 位); 位 += 2;
  for (const 字 of "X") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包[位++] = 5; 程序包[位++] = 1; 程序包.writeDoubleLE(0x0F, 位); 位 += 8;
  程序包[位++] = 3; 程序包.writeUInt16LE(4, 位); 位 += 2;
  for (const 字 of "text") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(4, 位); 位 += 2;
  程序包[位++] = 26;
  程序包[位++] = 13; 程序包.writeUInt32LE(24, 位); 位 += 4;  // 跳过 O 分支，直接返回
  // 四、O 分支（指令 18..23）
  for (const 值 of [70, 84]) {
    程序包[位++] = 5; 程序包[位++] = 1; 程序包.writeDoubleLE(值, 位); 位 += 8;
  }
  程序包[位++] = 5; 程序包[位++] = 2; 程序包.writeUInt16LE(1, 位); 位 += 2;
  for (const 字 of "O") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包[位++] = 5; 程序包[位++] = 1; 程序包.writeDoubleLE(0x0F, 位); 位 += 8;
  程序包[位++] = 3; 程序包.writeUInt16LE(4, 位); 位 += 2;
  for (const 字 of "text") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(4, 位); 位 += 2;
  程序包[位++] = 26;
  // 五、返回（指令 24）
  程序包[位++] = 28;
}

// 第二十三个函数：桥。
//
// 两条指令：调内置 runpkg（零参）、返回。它自己什么都不做 —— 全部的活在内层那个包里，
// 而这一格要证明的正是「值能过桥」：docs/myon.hmtn 的 echo 现在返回 7，runpkg 不再把
// 它丢掉。
//
// 为什么这一条与已有的「Myon 两包」判据不是同一条：那一条只证明「桥能让内层跑起来」，
// 三次串口输出就够了。而一个「把内层返回值永远换成空」的 runpkg 照样能过它 —— 内层是
// 用 write 说话的，话说完，返回值没人看。这一条看的恰好是没人看的那一半。
{
  程序包.writeUInt16LE(6, 位); 位 += 2;                      // bridge 是六个码元
  for (const 字 of "bridge") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 槽数
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
  程序包.writeUInt32LE(2, 位); 位 += 4;                      // 两条指令
  程序包[位++] = 3;                                          // 调内置 runpkg（零参）
  程序包.writeUInt16LE(6, 位); 位 += 2;
  for (const 字 of "runpkg") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;
  程序包[位++] = 28;                                         // 返回它：值就是这么过桥的
}

// 第二十四个函数：带参数的桥。
//
// 三条指令：常量 7、调内置 runpkg1（一个参数）、返回它。7 被送进内层，内层的 bump 加一，
// 于是宿主读到 8。
//
// 送 7 而不是 0：0 加一还是 1，而「参数根本没送到」时内层读到的是槽里的残留（实测是上一个
// 测试留下的 3，加一得 4）—— 一个随别人而变的数。7 加一得 8，落在一个别处不会出现的值上，
// 判据才有东西可读。
{
  程序包.writeUInt16LE(7, 位); 位 += 2;                      // bridge1 是七个码元
  for (const 字 of "bridge1") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 槽数
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
  程序包.writeUInt32LE(3, 位); 位 += 4;                      // 三条指令
  程序包[位++] = 5; 程序包[位++] = 1; 程序包.writeDoubleLE(7.0, 位); 位 += 8;
  程序包[位++] = 3;                                          // 调内置 runpkg1（一参）
  程序包.writeUInt16LE(7, 位); 位 += 2;
  for (const 字 of "runpkg1") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(1, 位); 位 += 2;
  程序包[位++] = 28;                                         // 返回内层算出来的那个数
}

// 第二十五个函数：一帧重画整个窗口 —— 擦旧、画新、记住新。
//
// 这一格之前有两半各做各的：redraw 能整体重画窗口，可它调的是坐标写死的 win；winat 能按
// 参数画，可它只被 shiftwin 用过一次，画完就没人管。两半合成一条路之后，窗口能边移动边
// 重画了 —— 但只做了一半：它只画新位置，旧位置留在屏幕上，移动就变成「一路盖窗口」。
//
// 所以这一格补上另一半：把上一帧的位置留在全局 14 与 15，每次进来先把那一块涂成背景色，
// 再画新的，最后把新位置写回那两格。一帧于是有五个动作，而「移动」这件事第一次完整。
//
// 擦旧用 rect 涂 0，而不是再画一遍 winat 的框：背景色就是索引色 0，与清屏同色。但「第一次
// 调用的旧位置是 (0,0)」这件事不能就这么算了 —— 那一擦会盖掉别人画在角落里的像素。所以
// 有了全局 4 那个标志：它是假就跳过擦旧，画完再置一。
//
// 一帧的动作：
//   一、看全局 4：假就跳过擦旧（第一帧没有「旧」）
//   二、rect(旧x, 旧y, 宽, 高, 0) —— 把上一帧那一块涂成背景色
//   三、从全局 10 与 11 取位置，存进自己的槽 0 与 1
//   四、调 winat 画三层（四个参数：位置与尺寸）—— 那也是「擦」，因为底色盖住整块窗口
//   五、按全局 9 选标题（O 或 X），画在 (x+10, y+4)；把 readline 那一行画在 (x+10, y+20)
//   六、把这一帧的位置写回全局 14 与 15，并把全局 4 置一
//
// 位置存进槽而不是每次重读全局：这一格里它要用六次。
//
// 五十四条指令：
//   0..1    看标志：全局 4 为假就跳到 9
//   2..8    擦旧位置（全局 14、15、7、8，色 0、rect、弃）
//   9..12   位置进槽（全局 10 → 槽 0、全局 11 → 槽 1）
//   13..17  调 winat 四参：位置与尺寸都从全局来，三层一起刷
//   18..36  标题：坐标、选择子、X 分支、O 分支
//   37..46  内容：坐标、readline、颜色、调 text
//   47..50  记住位置：槽 0 → 全局 14、槽 1 → 全局 15
//   51..52  记下「画过了」：常量 1 存进全局 4
//   53      返回
{
  程序包.writeUInt16LE(6, 位); 位 += 2;                      // redraw 是六个码元
  for (const 字 of "redraw") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
  程序包.writeUInt16LE(2, 位); 位 += 2;                      // 两个槽：x 与 y
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
  程序包.writeUInt32LE(54, 位); 位 += 4;                     // 五十四条
  // 一、看标志（指令 0..1）：全局 4 为假就跳过擦旧 —— 这是第一帧，屏幕上还没有我们的东西。
  //    没有这一步的时候，第一次调用会把 (0,0) 那块擦掉：那是别人画的像素。
  // 验红那一次把这两个假跳换成一条「弃」：指令数与后面所有目标都不动，只让每一帧都擦。
  // 读数从 2F 00 1F 变成 00 00 1F —— 第一点翻，宿主的记号被第一帧擦掉了。
  写读全局(4); 写假跳(9);
  // 二、擦旧位置（指令 2..8）：宽与高也来自全局 7 与 8，与这一帧要画的那一块同尺寸
  写读全局(14); 写读全局(15); 写读全局(7); 写读全局(8);
  写常量(0); 写内置("rect", 5); 写弃();
  // 三、新位置进槽（指令 9..12）
  写读全局(10); 写存槽(0);
  写读全局(11); 写存槽(1);
  // 四、画三层（指令 13..17）：四个参数 —— x、y、宽、高
  写读槽(0); 写读槽(1); 写读全局(7); 写读全局(8); 写调包("winat", 4);
  // 五、标题（指令 18..36）
  写读槽(0); 写常量(10); 写加();
  写读槽(1); 写常量(4); 写加();
  写读全局(9); 写常量(1); 写大等(); 写假跳(33);
  写串("X"); 写常量(0x0F); 写内置("text", 4); 写弃();
  写跳(37);
  写串("O"); 写常量(0x0F); 写内置("text", 4); 写弃();
  // 六、内容（指令 37..46）
  写读槽(0); 写常量(10); 写加();
  写读槽(1); 写常量(20); 写加();
  写内置("readline", 0); 写常量(0x2F); 写内置("text", 4); 写弃();
  // 七、记住这一帧的位置（指令 47..50）：下一次进来，它就是要擦的那一块
  写读槽(0); 写存全局(14);
  写读槽(1); 写存全局(15);
  // 八、记下「画过了」（指令 51..52）：下一帧才有资格擦
  写常量(1); 写存全局(4);
  // 九、返回（指令 53）
  写返回();
}

// 第二十六个函数：按参数画三层窗口。
//
// win 把位置与尺寸都写死在 (60,80) 与 200x90，因为它是「一个固定的窗口」。而窗口要能移动、
// 也要能变大变小，位置与尺寸就得都从外面给进来 —— 所以这一份的差别只有一处：三层的坐标与
// 尺寸全部由四个参数算。
//
// 参数走槽：.op_call 会把实参从运算栈搬到新帧的槽 0 到槽 3，所以「读槽 0」是 x、「读槽 1」
// 是 y、「读槽 2」是宽、「读槽 3」是高。三层各自的相对关系与 win 一致：标题栏在 y+1 处、
// 高 12，内容区在 y+14 处、高 h-14，两张内层的宽度都是 w-2。
//
// 三十六条指令：第一层七条、第二层十三条、第三层十五条（它多算一次 h-14）、最后一条返回。
// 减用 opcode 30 —— 它是这一格才接上的，而这里正好第一次用上。
//
// 验红那一次把第二、三层的「读槽 2」都换成常量 200：读数从 1F 00 变成 0F 00。内角那一格
// (259,129) 被 200 宽的内容区盖住了，而外角 (260,130) 仍在窗口之外，所以只有第一点翻。
{
  程序包.writeUInt16LE(5, 位); 位 += 2;                      // winat 是五个码元
  for (const 字 of "winat") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(4, 位); 位 += 2;                      // 四个参数
  程序包.writeUInt16LE(4, 位); 位 += 2;                      // 四个槽
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
  程序包.writeUInt32LE(36, 位); 位 += 4;                     // 三十六条
  // 一、底色 (x, y, w, h, 0x1F)：七条
  写读槽(0); 写读槽(1); 写读槽(2); 写读槽(3); 写常量(0x1F); 写内置("rect", 5); 写弃();
  // 二、标题栏 (x+1, y+1, w-2, 12, 0x1C)：十三条
  写读槽(0); 写常量(1); 写加();
  写读槽(1); 写常量(1); 写加();
  写读槽(2); 写常量(2); 写减();
  写常量(12); 写常量(0x1C); 写内置("rect", 5); 写弃();
  // 三、内容区 (x+1, y+14, w-2, h-14, 0x0F)：十五条
  写读槽(0); 写常量(1); 写加();
  写读槽(1); 写常量(14); 写加();
  写读槽(2); 写常量(2); 写减();
  写读槽(3); 写常量(14); 写减();
  写常量(0x0F); 写内置("rect", 5); 写弃();
  程序包[位++] = 28;                                         // 返回
}

// 第二十七个函数：把窗口画在全局说明的位置与尺寸上。
//
// 六条指令：读全局 10（x）、11（y）、7（宽）、8（高），调 winat 四参、返回。它自己不算
// 任何东西 —— 存在的理由只有一个：宿主调用包函数时不能压参数（它直接 exec，没有调用者那
// 一层），所以「参数从哪来」必须由一个零参函数去取。全局就是那个来源。
//
// 位置放在全局 10 与 11 而不是 5 与 6：5 与 6 是拖动那一格的方块位置，两件事混在同一组
// 格子上，红起来会分不清是谁的。
//
// 宽与高用 7 与 8，不是 16 与 17 —— 全局区只有十六格（0 到 15）。第一次写这一格时用了
// 16 与 17，越界写到两张表后面的内存上：save 判据当场红（它踩了别的缓冲区），而报错是
// 「save docs/inner.txt lost」，与窗口毫无关系。.op_getglobal 那一处注释写过「上限不做
// 检查」，这就是它不报错的样子。
{
  程序包.writeUInt16LE(8, 位); 位 += 2;                      // shiftwin 是八个码元
  for (const 字 of "shiftwin") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 槽数
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
  程序包.writeUInt32LE(6, 位); 位 += 4;                      // 六条
  写读全局(10); 写读全局(11); 写读全局(7); 写读全局(8);
  写调包("winat", 4);
  写返回();
}

// 第二十八个函数：两个值的桥。
//
// 四条指令：常量 30、常量 13、调 runpkg2（两参）、返回它。内层的 sum2 把两个槽加起来，
// 所以 30 加 13 得 43。
//
// 两个数都非零、且不相等，这是挑数的理由：只送到一个时结果是「某个数加上残留」，另一种
// 是「另一个数加上残留」，两种都不太可能凑巧是 43。若用 0 与 43，只送到 43 也能读出 43 ——
// 那一种失败就与成功分不开了。
{
  程序包.writeUInt16LE(7, 位); 位 += 2;                      // bridge2 是七个码元
  for (const 字 of "bridge2") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 槽数
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
  程序包.writeUInt32LE(4, 位); 位 += 4;                      // 四条
  写常量(30); 写常量(13);
  写内置("runpkg2", 2);
  程序包[位++] = 28;                                         // 返回内层算出来的和
}

// 第二十九个函数：减法桥。
//
// 四条指令：常量 50、常量 8、调 runpkg3（两参）、返回它。内层的 sub2 左减右，所以 50 减 8
// 得 42。
//
// 挑 50 与 8：差与和都清楚，而「顺序反了」时得 -42 —— 与 42 不是同一个数，一眼分得开。
// 若用 8 与 8，顺序反了也还是 0，那一种就白挑。
{
  程序包.writeUInt16LE(7, 位); 位 += 2;                      // bridge3 是七个码元
  for (const 字 of "bridge3") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 槽数
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
  程序包.writeUInt32LE(4, 位); 位 += 4;                      // 四条
  写常量(50); 写常量(8);
  写内置("runpkg3", 2);
  写返回();
}

// 第三十个函数：把位置送过桥，让内层去画。
//
// 四条指令：读全局 12、读全局 13、调 runpkg4（两参）、返回。它自己不算坐标，也不画 ——
// 位置从全局来，画的事全在内层。
//
// 为什么位置走全局 12 与 13 而不写死：这一格的判据要调它两次、每次给一组不同的位置。若坐标
// 写在这里，两次就会落在同一处，「位置真的送过去了」与「内层自己知道画在哪」就分不开。
{
  程序包.writeUInt16LE(7, 位); 位 += 2;                      // bridge4 是七个码元
  for (const 字 of "bridge4") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 槽数
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
  程序包.writeUInt32LE(4, 位); 位 += 4;                      // 四条
  写读全局(12); 写读全局(13);
  写内置("runpkg4", 2);
  写返回();
}

// 第三十一个函数：读一个高编号的全局。
//
// 两条指令：读全局 20、返回。它没有新机制，存在的理由只有一个 —— 证明全局区扩到三十二格
// 之后，编号 20 真的是一格可以读写的存储。
//
// 用 20 而不是 16 或 17：那两个编号这一层刚用过又退回来（那时它们越界，把 save 判据弄红）。
// 拿它们当判据，绿与红都说不清是「扩宽生效」还是「越界恰好读对了地方」。20 在旧的十六格
// 之外、在新的三十二格之内，两种实现的读数必然不同。
{
  程序包.writeUInt16LE(8, 位); 位 += 2;                      // highslot 是八个码元
  for (const 字 of "highslot") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 槽数
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
  程序包.writeUInt32LE(2, 位); 位 += 4;                      // 两条
  // 验红那一次把这里改成读编号 22 —— 那一格从没写过，读数于是变成空（串口上是
  // 「proghigh   kind=0」），判据红。它证明这个 5 确实来自 20 那一格。
  写读全局(20);
  写返回();
}

// 第三十二个函数：第二个窗口 —— 同一套画法，另一组格子。
//
// 到这一格之前，屏幕上只可能有一个窗口：redraw 的位置在全局 10 与 11、尺寸在 7 与 8、旧位置
// 在 14 与 15、标志在 4。它画得再好，也只是「那个窗口」。要两个，最省事的做法是给 redraw
// 加参数 —— 可宿主调用包函数时压不进参数（它直接 exec，没有调用者那一层），于是参数只能从
// 全局来，而「从哪个全局来」就得由函数名分开。所以第二个窗口是一个新函数。
//
// 它与 redraw 的差别只有四处：读哪一组格子、画的标题字母是 2、没有内容行、以及它用了自己
// 一组旧位置与标志。三层矩形的相对关系一个数都没改 —— 那部分已经由 winat 管着。
//
// 格子这么分：
//   位置 16 与 17、尺寸 18 与 19、旧位置 24 与 25、标志 21。
// 不复用 10..15 与 4：那几格是第一窗口的。两件事混在同一组格子上，红起来先要花时间分辨
// 是谁的 —— shiftwin 那一处为同样的理由把位置从 5 与 6 挪到了 10 与 11。
//
// 擦旧的宽高读 18 与 19，而不是第一窗口的 7 与 8：验红那一次正是把这两条换成 7 与 8，
// 读数从 1F 00 1F 变成 00 00 1F —— 第二窗口一挪，擦的范围伸进第一窗口，把它的左上角
// 抹成背景色。一个窗口擦多大，只能由它自己的尺寸说了算。
//
// 三十五条指令：
//   0..1    看标志：全局 21 为假就跳到 9（第一帧没有「旧」）
//   2..8    擦旧位置（全局 24、25、18、19，色 0、rect、弃）
//   9..12   位置进槽（全局 16 → 槽 0、全局 17 → 槽 1）
//   13..17  调 winat 四参：位置与尺寸都从全局来
//   18..23  标题坐标：槽 0 + 10、槽 1 + 4
//   24..27  标题字母 "2"、颜色 0F、调 text、弃
//   28..31  记住位置：槽 0 → 全局 24、槽 1 → 全局 25
//   32..33  记下「画过了」：常量 1 存进全局 21
//   34      返回
{
  程序包.writeUInt16LE(7, 位); 位 += 2;                      // redraw2 是七个码元
  for (const 字 of "redraw2") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
  程序包.writeUInt16LE(2, 位); 位 += 2;                      // 两个槽：x 与 y
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
  程序包.writeUInt32LE(35, 位); 位 += 4;                     // 三十五条
  // 一、看标志（指令 0..1）：21 为假就跳过擦旧。第一帧屏幕上还没有第二个窗口。
  写读全局(21); 写假跳(9);
  // 二、擦旧位置（指令 2..8）：宽高是自己的 18 与 19 —— 借第一窗口的尺寸就会擦到它身上
  写读全局(24); 写读全局(25); 写读全局(18); 写读全局(19);
  写常量(0); 写内置("rect", 5); 写弃();
  // 三、新位置进槽（指令 9..12）
  写读全局(16); 写存槽(0);
  写读全局(17); 写存槽(1);
  // 四、画三层（指令 13..17）
  写读槽(0); 写读槽(1); 写读全局(18); 写读全局(19); 写调包("winat", 4);
  // 五、标题（指令 18..27）：字母写死成 2，两个窗口因此不必靠位置分辨
  写读槽(0); 写常量(10); 写加();
  写读槽(1); 写常量(4); 写加();
  写串("2"); 写常量(0x0F); 写内置("text", 4); 写弃();
  // 六、记住这一帧的位置（指令 28..31）
  写读槽(0); 写存全局(24);
  写读槽(1); 写存全局(25);
  // 七、记下「画过了」（指令 32..33）
  写常量(1); 写存全局(21);
  // 八、返回（指令 34）
  写返回();
}

// 第三十三个函数：按一次方向键，把焦点窗口往右挪八列。
//
// 这一格把输入接进渲染：宿主读到的键码先落在全局 22，再由这个函数决定「按右键该干什么」。
// 策略放在包里，是因为位移量、方向、以及「挪完要重画」这三件事都属于界面；宿主该给的
// 只有一个键码。Myon 是 HMYR 的窗口，输入是宿主口，策略归包 —— 这条分工在这一格里
// 第一次落到指令上。
//
// 焦点窗口从全局 27 来：1 是第一窗口（全局 10、redraw），其余是第二窗口
// （全局 16、redraw2）。同一个 keymove 因此可以被两个源按各自的焦点驱动；旧的移窗与
// 同级测试仍用第二窗口，所以 target 2 或 3 都落在第二窗口那一边。
//
// 键码 77（0x4D）是集 1 的右方向键 —— 扩展码 E0 4D 的第二个字节，E0 前缀由宿主吃掉。
// 别的键什么都不做，也不重画：重画交给方向键那两条路，非方向键直接返回，窗口不会消失。
// 这样比「每个分支都各调一次重画」省下 60 字节，正好让包回到 6144 字节以内 ——
// prog.hmtn 与 fake.txt 各占 12 个扇区，预读区不必越 0x50000 的信箱。
//
// 二十一条指令：
//   0..3    读键、比 77、不等就跳到 20 返回
//   4..7    读焦点、比 1、不等就跳到 14（第二窗口）
//   8..13   第一窗口：全局 10 加 8 写回、调 redraw，跳到 20 返回
//   14..19  第二窗口：全局 16 加 8 写回、调 redraw2，跳到 20 返回
//   20      唯一的返回（包格式要求每个函数恰好一个）
{
  程序包.writeUInt16LE(7, 位); 位 += 2;                      // keymove 是七个码元
  for (const 字 of "keymove") { 程序包.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 参数量
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 槽数
  程序包.writeUInt16LE(0, 位); 位 += 2;                      // 效果数
  程序包.writeUInt32LE(21, 位); 位 += 4;                     // 二十一条
  // 一、只认右键（指令 0..3）；不是右键就直接跳到返回
  写读全局(22); 写常量(77); 写相等(); 写假跳(20);
  // 二、选焦点窗口（指令 4..7）
  写读全局(27); 写常量(1); 写相等(); 写假跳(14);
  // 三、第一窗口：全局 10 加 8，调 redraw（指令 8..13）
  写读全局(10); 写常量(8); 写加(); 写存全局(10);
  写调包("redraw", 0); 写跳(20);
  // 四、第二窗口：全局 16 加 8，调 redraw2（指令 14..19）
  写读全局(16); 写常量(8); 写加(); 写存全局(16);
  写调包("redraw2", 0); 写跳(20);
  // 五、唯一的返回（指令 20）
  写返回();
}

const 程序字节 = 程序包.subarray(0, 位);

// 解包自检：把刚写好的包从头解一遍，每个函数的名字、效果表、指令条数都要读得回来。
//
// 为什么要有它：这个包是手写字节码，而「常量串长度写错」「指令条数写错」这类错的
// 症状全在离错处最远的地方 —— 机器上表现为「后面的函数全部找不到」，串口里留下
// 一行 scan op 108。2026-11-17 一连三轮：kidlookup 的路径长度写成 14（实 13）、
// 指令数先写 12 再写 13（实 14，含返回）。build 时花几百微秒把它解回来，比在
// 串口日志里找错位便宜一个数量级。形状表照 stage2.asm 的 imm_shape（37 项）。
{
  let p = 0;
  const 读8 = () => 程序包[p++];
  const 读16 = () => { const v = 程序包.readUInt16LE(p); p += 2; return v; };
  const 读32 = () => { const v = 程序包.readUInt32LE(p); p += 4; return v; };
  const 读串 = () => { const n = 读16(); let s = ""; for (let i = 0; i < n; i++) s += String.fromCharCode(读16()); return s; };
  const 读值 = () => {
    const t = 读8();
    if (t === 1) { p += 8; return; }
    if (t === 2) { const n = 读16(); p += n * 2; return; }
    if (t === 3) { p += 1; return; }
    if (t === 4) { const n = 读16(); for (let i = 0; i < n; i++) 读值(); return; }
    if (t === 5) { const n = 读16(); for (let i = 0; i < n; i++) { 读串(); 读值(); } return; }
  };
  const 形状表 = [0, 1, 0, 6, 6, 7, 0, 0, 3, 0, 3, 0, 0, 2, 2, 2, 2, 2, 0, 1, 0, 0, 0, 0, 0, 0, 0, 5, 0, 4, 0, 1, 6, 3, 1, 1, 1];
  if (读8() !== 0x48 || 读8() !== 0x4D || 读8() !== 0x59 || 读8() !== 0x52 || 读8() !== 0x42)
    失败("解包自检：魔数不对");
  读16(); // 版本
  const 函数数 = 读16();
  for (let i = 0; i < 函数数; i++) {
    const 名 = 读串();
    读16(); 读16(); // 参数、槽
    const 效果数 = 读16();
    for (let j = 0; j < 效果数; j++) 读串();
    const 指令数 = 读32();
    for (let j = 0; j < 指令数; j++) {
      const 号 = 读8();
      if (号 >= 形状表.length) 失败("解包自检：不认的操作码 " + 号 + "（第 " + i + " 个函数 " + 名 + " 第 " + j + " 条）");
      const 形 = 形状表[号];
      if (形 === 1) 读16();
      else if (形 === 2) 读32();
      else if (形 === 3) 读串();
      else if (形 === 4) { 读16(); 读8(); }
      else if (形 === 5) { const n = 读16(); for (let k = 0; k < n; k++) 读串(); }
      else if (形 === 6) { 读串(); 读16(); }
      else if (形 === 7) 读值();
    }
  }
  if (p !== 位) 失败("解包自检：解完落在 " + p + "，而包写到 " + 位 + " —— 有函数的指令条数写错了");
}

// ---- 三·二·二、第二个包：Myon 的回声 ----
//
// prog.hmtn 里那个 echo 是「一个包里的第二个函数」。这一份是另一件事：一个**独立的**
// 包，放在 docs 里，由路径查到。
//
// 为什么它值得单独一份：桥接要有两个包才谈得上，而 prog.hmtn 的两个函数共享一个包头、
// 一个地址空间 —— 那不叫两个。这一份从盘上的另一条路径读进来，占另一块内存，跑自己的
// 函数表。
//
// 放在 docs 而不是根目录，是因为根目录只有一个扇区、已经满了（加一条 29 字节的条目会让
// 构建抛 RangeError，不是「少一条」）。而 docs 还有空间，fs_open_path 本来就能逐段查。
const 回声包 = Buffer.alloc(256);
回声包.write("HMYRB", 0, "latin1");
回声包.writeUInt16LE(1, 5);
回声包.writeUInt16LE(5, 7);
let 回位 = 9;
回声包.writeUInt16LE(4, 回位); 回位 += 2;
for (const 字 of "echo") { 回声包.writeUInt16LE(字.charCodeAt(0), 回位); 回位 += 2; }
回声包.writeUInt16LE(0, 回位); 回位 += 2;
回声包.writeUInt16LE(0, 回位); 回位 += 2;
回声包.writeUInt16LE(0, 回位); 回位 += 2;
// 四条而不是三条：这一份的 echo 现在要带回一个值。它仍然是「打一行字」的那个 echo，
// 只是打完再说一句 7 —— 因为桥接要证明的下一件事是「值能过桥」，而一个返回空的函数
// 在桥的两端看起来都与「桥根本没接过」一样。
回声包.writeUInt32LE(4, 回位); 回位 += 4;
回声包[回位++] = 5;
回声包[回位++] = 2;
回声包.writeUInt16LE(回声串.length, 回位); 回位 += 2;
for (const 字 of 回声串) { 回声包.writeUInt16LE(字.charCodeAt(0), 回位); 回位 += 2; }
回声包[回位++] = 3;
回声包.writeUInt16LE(5, 回位); 回位 += 2;
for (const 字 of "write") { 回声包.writeUInt16LE(字.charCodeAt(0), 回位); 回位 += 2; }
回声包.writeUInt16LE(1, 回位); 回位 += 2;
回声包[回位++] = 5; 回声包[回位++] = 1; 回声包.writeDoubleLE(7.0, 回位); 回位 += 8;
回声包[回位++] = 28;
// 第二个函数 bump：把送进来的那个值加一，返回它。
//
// 它是这一格唯一真正「用到参数」的地方。少一个这样的函数，桥上的参数就只能证明「送进去了」，
// 而送进去之后没人用 —— 那与没送在读数上分不开。四条指令：读槽 0、常量 1、加、返回。
//
// 槽 0 是帧 0 的第一格，也就是值栈最前面那一格（见 .op_get 那一段的算术）。而 exec 从不
// 清理槽区，所以外层在起跑前写进去的值会一直待在那里，直到 bump 自己覆盖它。
{
  回声包.writeUInt16LE(4, 回位); 回位 += 2;
  for (const 字 of "bump") { 回声包.writeUInt16LE(字.charCodeAt(0), 回位); 回位 += 2; }
  回声包.writeUInt16LE(0, 回位); 回位 += 2;
  回声包.writeUInt16LE(0, 回位); 回位 += 2;
  回声包.writeUInt16LE(0, 回位); 回位 += 2;
  回声包.writeUInt32LE(4, 回位); 回位 += 4;
  回声包[回位++] = 19; 回声包.writeUInt16LE(0, 回位); 回位 += 2;   // 读槽 0
  回声包[回位++] = 5; 回声包[回位++] = 1; 回声包.writeDoubleLE(1.0, 回位); 回位 += 8;
  回声包[回位++] = 0;                                              // 加
  回声包[回位++] = 28;                                             // 返回
}
// 第三个函数 sum2：把两个槽里的值加起来。
//
// 一个参数与两个参数的差别不只是多一格：两个值要各自落对位置（槽 0 是第一个实参、槽 1 是
// 第二个），而栈顶是**最后**一个实参 —— 也就是说搬运那一步必须知道顺序，不能只是多弹一次。
// 顺序错了时两个数的和不变（加法交换），所以这一格只用加法是测不出顺序的；要测顺序得用减法。
// 这里要的是「两个值都到了」，所以加法够用，而位置错了会被后面的验红抓住。
{
  回声包.writeUInt16LE(4, 回位); 回位 += 2;
  for (const 字 of "sum2") { 回声包.writeUInt16LE(字.charCodeAt(0), 回位); 回位 += 2; }
  回声包.writeUInt16LE(0, 回位); 回位 += 2;
  回声包.writeUInt16LE(0, 回位); 回位 += 2;
  回声包.writeUInt16LE(0, 回位); 回位 += 2;
  回声包.writeUInt32LE(4, 回位); 回位 += 4;
  回声包[回位++] = 19; 回声包.writeUInt16LE(0, 回位); 回位 += 2;   // 读槽 0
  回声包[回位++] = 19; 回声包.writeUInt16LE(1, 回位); 回位 += 2;   // 读槽 1
  回声包[回位++] = 0;                                              // 加
  回声包[回位++] = 28;                                             // 返回
}
// 第四个函数 sub2：把两个槽里的值相减（槽 0 减槽 1）。
//
// 与 sum2 只差一条指令，可它比 sum2 多证明一件事：减法不交换。加法那一格说不清「谁落进了
// 哪个槽」—— 顺序反了，和还是那个和。减法一换就变号，于是「槽 0 是第一个实参」这句话
// 第一次有了判据。
{
  回声包.writeUInt16LE(4, 回位); 回位 += 2;
  for (const 字 of "sub2") { 回声包.writeUInt16LE(字.charCodeAt(0), 回位); 回位 += 2; }
  回声包.writeUInt16LE(0, 回位); 回位 += 2;
  回声包.writeUInt16LE(0, 回位); 回位 += 2;
  回声包.writeUInt16LE(0, 回位); 回位 += 2;
  回声包.writeUInt32LE(4, 回位); 回位 += 4;
  回声包[回位++] = 19; 回声包.writeUInt16LE(0, 回位); 回位 += 2;   // 读槽 0
  回声包[回位++] = 19; 回声包.writeUInt16LE(1, 回位); 回位 += 2;   // 读槽 1
  回声包[回位++] = 30;                                             // 减（左减右）
  回声包[回位++] = 28;                                             // 返回
}
// 第五个函数 drawat：在送进来的位置上画一个字母。
//
// 这是桥与渲染第一次在同一个函数里合上。前四格证明的是「值能过桥」，而值过桥之后内层拿它
// 做什么，一直是算数 —— 加一、相加、相减。这一格让那两个值变成坐标：槽 0 是 x、槽 1 是 y，
// 内层直接在它们上面调 text。
//
// 七条指令：读槽 0、读槽 1、常量 "A"、常量 0x2F、调 text（四参）、弃、返回。
// 字母挑 A 而不是 O 或 X：这一格要的是「有字」，而 A 的顶行 0x18 只在中间两格亮，四周是空的 ——
// 于是「亮的那一格」与「不亮的那一格」挨得很近，一次调用就能读到两点。
{
  回声包.writeUInt16LE(6, 回位); 回位 += 2;
  for (const 字 of "drawat") { 回声包.writeUInt16LE(字.charCodeAt(0), 回位); 回位 += 2; }
  回声包.writeUInt16LE(0, 回位); 回位 += 2;
  回声包.writeUInt16LE(0, 回位); 回位 += 2;
  回声包.writeUInt16LE(0, 回位); 回位 += 2;
  回声包.writeUInt32LE(7, 回位); 回位 += 4;
  // 验红那一次把这两条读槽换成了常量 100 与 120：读数从 2F 00 2F 变成 2F 00 00。
  // 只有第三个读数翻 —— 前两个读的是第一次调用，内层写不写死坐标都画在那儿；第三个读的是
  // 第二次给的另一组位置，只有「坐标真的从槽里来」才画得到。
  回声包[回位++] = 19; 回声包.writeUInt16LE(0, 回位); 回位 += 2;   // 读槽 0：x
  回声包[回位++] = 19; 回声包.writeUInt16LE(1, 回位); 回位 += 2;   // 读槽 1：y
  回声包[回位++] = 5; 回声包[回位++] = 2; 回声包.writeUInt16LE(1, 回位); 回位 += 2;
  回声包.writeUInt16LE(0x0041, 回位); 回位 += 2;                   // "A"
  回声包[回位++] = 5; 回声包[回位++] = 1; 回声包.writeDoubleLE(0x2F, 回位); 回位 += 8;
  回声包[回位++] = 3; 回声包.writeUInt16LE(4, 回位); 回位 += 2;
  for (const 字 of "text") { 回声包.writeUInt16LE(字.charCodeAt(0), 回位); 回位 += 2; }
  回声包.writeUInt16LE(4, 回位); 回位 += 2;
  回声包[回位++] = 26;                                             // 弃掉 text 的返回值
  回声包[回位++] = 28;                                             // 返回
}
const 回声字节 = 回声包.subarray(0, 回位);

// 第三份包：一个能起来的编辑器，而它做编辑器的那个心跳 —— 读一个键、改缓冲区、清场重画。
//
// 上一版的 main 只画一次就退出，那是一个查看器。这一版多了三样，而三样都是编辑器必须有的：
// 缓冲区住在全局里（跨指令活着）、键从信箱来（运行时输入）、重画之前先清场（否则新字叠在
// 旧字上，而叠影在屏幕上几乎看不出来，只在字形右边多出一道笔画）。
//
// 二十八条指令：
//   slurp hello.txt → 全局 0；len → 全局 1（光标在末尾）
//   nextkey → 一个码元的串；strins(缓冲, 光标, 键) → 全局 0
//   textw(新缓冲) → 全局 2
//   rect(20, 40, 200, 20, 0) —— 清场：内容区涂黑
//   text(20, 40, 新缓冲, 0x0F) —— 重画
//   返回全局 2（新宽度）
//
// 判据读两样：宽度与光标那一格。宽度从一百七十六走到一百八十四（二十二个八宽字符加一个），
// 而光标画在 20 + 宽度 = 204 上 —— 它跟着宽度走，所以「算宽度」与「画光标」压在同一个数上。
// 清场也在这一格里，但它在读数上不显形：插入之后内容整体右移，旧字被新字盖住，看不出叠影。
const 编辑包 = Buffer.alloc(2048);
let 编位 = 0;
编辑包.write("HMYRB", 0, "latin1"); 编位 = 5;
编辑包.writeUInt16LE(1, 编位); 编位 += 2;
编辑包.writeUInt16LE(1, 编位); 编位 += 2;
{
  编辑包.writeUInt16LE(4, 编位); 编位 += 2;
  for (const 字 of "main") { 编辑包.writeUInt16LE(字.charCodeAt(0), 编位); 编位 += 2; }
  编辑包.writeUInt16LE(0, 编位); 编位 += 2;
  编辑包.writeUInt16LE(0, 编位); 编位 += 2;                       // 槽数：状态住全局
  编辑包.writeUInt16LE(0, 编位); 编位 += 2;
  编辑包.writeUInt32LE(46, 编位); 编位 += 4;                      // 四十六条指令
  const 写串 = (串) => {
    编辑包[编位++] = 5; 编辑包[编位++] = 2;
    编辑包.writeUInt16LE(串.length, 编位); 编位 += 2;
    for (const 字 of 串) { 编辑包.writeUInt16LE(字.charCodeAt(0), 编位); 编位 += 2; }
  };
  const 写数 = (值) => {
    编辑包[编位++] = 5; 编辑包[编位++] = 1;
    编辑包.writeDoubleLE(值, 编位); 编位 += 8;
  };
  const 写内置 = (名, 参数数) => {
    编辑包[编位++] = 3;
    编辑包.writeUInt16LE(名.length, 编位); 编位 += 2;
    for (const 字 of 名) { 编辑包.writeUInt16LE(字.charCodeAt(0), 编位); 编位 += 2; }
    编辑包.writeUInt16LE(参数数, 编位); 编位 += 2;
  };
  const 存全局 = (号) => { 编辑包[编位++] = 36; 编辑包.writeUInt16LE(号, 编位); 编位 += 2; };
  const 读全局 = (号) => { 编辑包[编位++] = 35; 编辑包.writeUInt16LE(号, 编位); 编位 += 2; };
  写串("hello.txt"); 写内置("slurp", 1); 存全局(0);
  写数(0); 存全局(3);                                              // i = 0
  // 循环起点（索引 5）：i >= 2 就出去
  读全局(3); 写数(2); 编辑包[编位++] = 9;                           // 大等 → 真时进位清
  编辑包[编位++] = 16; 编辑包.writeUInt32LE(20, 编位); 编位 += 4;    // 真跳出口：i >= 2 时出去
  读全局(0); 读全局(0); 写内置("len", 1);                          // 光标 = 长度
  写内置("nextkey", 0); 写内置("strins", 3); 存全局(0);
  读全局(3); 写数(1); 编辑包[编位++] = 0; 存全局(3);                 // i = i + 1
  编辑包[编位++] = 13; 编辑包.writeUInt32LE(5, 编位); 编位 += 4;     // 跳回起点
  // 出口（索引 20）
  读全局(0); 写内置("textw", 1); 存全局(2);
  写数(20); 写数(40); 写数(200); 写数(20); 写数(0);                 // 清场：内容区涂黑
  写内置("rect", 5);
  编辑包[编位++] = 26;                                             // 弃掉 rect 的返回值
  写数(20); 写数(40); 读全局(0); 写数(0x0F); 写内置("text", 4);     // 重画
  读全局(2); 写数(20); 编辑包[编位++] = 0;                          // x = 20 + 新宽度
  写数(40); 写数(2); 写数(16); 写数(0x2F);
  写内置("rect", 5);                                               // 光标跟在字的右边
  编辑包[编位++] = 26;
  读全局(2);
  编辑包[编位++] = 28;                                             // 返回新宽度
}
const 编辑字节 = 编辑包.subarray(0, 编位);


// 一个改名成 hello.txt 的包。它的存在只为了一条判据：认一个文件是什么，要看内容，
// 不看名字。没有它，「按魔数分析」与「按扩展名猜」在判据上分不开 —— 而分不开的那一对，
// 恰恰是 Kohane 第六层唯一值得做的东西。
const 假样本 = 程序字节;

// ---- 三·三、核心清单与校验和 ----
//
// 系统文件保护的第二层，设计在 design/GUARD.txt 第二节。第一层是目录条目的只读位 ——
// 它在盘上、跟着文件走；这一层在系统里：换一块盘插过来，清单还在。
//
// 校验和用 FNV-1a：一条异或、一条乘法，两条指令的量，不需要表。它不防碰撞，而这一层
// 要防的不是碰撞，是「文件被改过而没人知道」。
//
// 清单是二进制而不是文本：stage2 要逐项读它，而解析十六进制 ASCII 是白多做一步。
const fnv1a = (buf) => {
  let h = 0x811c9dc5;
  for (const b of buf) {
    h ^= b;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
};
// --break 改的是**盘上那份字节**，而清单仍按原内容算 —— 于是启动时校验会红。
// 这是这一层唯一的验红手段，而它必须改盘、不能改内存里的变量：
// 判据要能看出「内容与清单不符」，而不是「清单跟着内容一起变了」。
const 破 = process.argv.includes("--break");
// --forge：盘上那份改了，而 core.bin 里那一条的 FNV-1a **也跟着重算对**。
//
// 这是「有人故意改了并把校验和也重算了」那个场景 —— GUARD.txt 说过，只有校验和的时候
// 那场景是零防护。它也是 sign.bin 存在的唯一理由：--break 验的是第一环（文件与清单是否
// 一致），--forge 让第一环是绿的，于是只有第二环（清单自己有没有被动过）能看出来。
// 两个开关各自对应一个层次，没有一个是多余的。
const 伪造 = process.argv.includes("--forge");
const 盘上示例 = Buffer.from(示例文件);
if (破 || 伪造) 盘上示例[0] ^= 0xFF;
const 核心项 = [
  ["hello.txt", 示例文件],
  ["prog.hmtn", 程序字节],
  ["cmd.txt", 命令文件],
  // 这一项是**唯一长过 64 字节的一项**，加它的理由只有一条：在此之前，清单里三个文件
  // 都短于 64 字节，于是第二环的 SHA-256 只走过「一块」的路径，多块从来没被验过。
  // 一份只在小输入上对得上的哈希，在小输入上看着是绿的 —— 那正是这一层最怕的绿。
  ["math.txt", 数学输入],
];
// 核心项的长度分布要打出来，而且**必须有一项长过一块**。
//
// 这条检查是为了记住一件事：第二环的判据只对清单里的文件算摘要，而 SHA-256 的块是
// 64 字节。清单里三个文件（22、40、6 字节）曾经全都短于一块 —— 于是那一条判据从落地
// 起就只走过「一次压缩」的路径，而它的绿没有覆盖多块。一条只在小输入上成立的分支，
// 在短输入上看着是通的，那正是这一层最怕的那种通。
//
// 所以这里不是一个提示，是一条建不起来的理由：判据的覆盖范围与判据本身一样重要，
// 而覆盖这件事只能靠清单里真的有一份长文件来保证。
{
  const 长度 = 核心项.map(([名, 内容]) => [名, 内容.length]);
  const 最长 = Math.max(...长度.map(([, n]) => n));
  console.log("核心项   " + 长度.map(([n, l]) => n + " " + l).join("、")
    + "（最长 " + 最长 + " 字节）");
  if (最长 < 64)
    失败("核心项里没有一项长过 64 字节，而 SHA-256 的块就是 64 字节 —— 多块路径于是"
      + "没有被覆盖，那一条判据只会在短输入上通过。往核心项里加一个长于 64 字节的文件。");
}
// 清单按什么算：--forge 时按**盘上那份**算，于是 FNV-1a 那一层是绿的。
const 清单项 = 伪造
  ? 核心项.map(([名, 内容]) => [名, 名 === "hello.txt" ? 盘上示例 : 内容])
  : 核心项;
// SHA-256 清单永远按**原始内容**算。它记的是「该有什么」，不跟着盘上的变化走 ——
// 一旦它也跟着写坏的那一份算，第二环就退化成了第一环的复制品。
const 核心清单 = Buffer.alloc(512);
核心清单.writeUInt32LE(清单项.length, 0);
let 清位 = 4;
for (const [名, 内容] of 清单项) {
  核心清单.writeUInt8(名.length, 清位); 清位 += 1;
  核心清单.write(名, 清位, "latin1"); 清位 += 名.length;
  核心清单.writeUInt32LE(fnv1a(内容), 清位); 清位 += 4;
}
let 核心清单起 = 0;   // 在清单之后赋值（它依赖 假样本起）

// ---- 三·三·二、SHA-256 清单：OnlySign 的第二环 ----
//
// 设计在 design/SIGN.txt。它与 core.bin 同形，换掉哈希长度、加一个算法字节 ——
// 那个字节是为「将来换算法不必改魔数」留的，而现在只有 1 这一个取值。
//
// 它回答的问题与 core.bin 不同：core.bin 说「文件与清单是否一致」，这一份说
// 「清单自己有没有被动过」。所以它按原始内容算，即使 --forge 让 core.bin 跟着变。
const 签名清单 = Buffer.alloc(512);
签名清单.write("YUNOSIG\0", 0, "latin1");
签名清单.writeUInt16LE(1, 8);        // 版本
签名清单.writeUInt8(1, 10);          // 算法：1 = SHA-256
签名清单.writeUInt8(0, 11);          // 留白
签名清单.writeUInt32LE(核心项.length, 12);
let 签位 = 16;
for (const [名, 内容] of 核心项) {
  const 摘 = crypto.createHash("sha256").update(内容).digest();
  签名清单.writeUInt8(名.length, 签位); 签位 += 1;
  签名清单.write(名, 签位, "latin1"); 签位 += 名.length;
  摘.copy(签名清单, 签位); 签位 += 32;
}
let 签名起 = 0;       // 同上

// ---- 三·三·三、第三环：对 SHA-256 清单本身签一次 ----
//
// 前两环都在「盘上有一份清单」这个层面：core.bin 说文件与清单是否一致，sign.bin 说
// 清单自己有没有被动过。而 sign.bin 本身也会被一起重算 —— 下决心的人可以把两份一起
// 改对。第三环挡的是这一手：对 sign.bin 的内容签一次名，公钥内嵌在第二段里。
//
// 种子与公钥那一段在文件开头（它必须跑在 nasm 之前），这里只用它们签清单。
//
// auth.bin 用 YUNOSG2 容器（design/SIGN.txt 第三节）：魔数、版本 1、算法 2（Ed25519）、
// 公钥号 0、被签对象 sign.bin 的 SHA-256、64 字节签名。签名覆盖前 44 字节（头加摘要），
// 验签先比摘要再验签；这样「摘要对不上」与「签名不对」在串口上是两种失败。
const 第三环摘要 = crypto.createHash("sha256").update(签名清单.subarray(0, 签位)).digest();
const 第三环头 = Buffer.alloc(44);
第三环头.write("YUNOSG2\0", 0, "latin1");
第三环头.writeUInt16LE(1, 8);      // 版本 1
第三环头.writeUInt8(2, 10);        // 算法 2 = Ed25519
第三环头.writeUInt8(0, 11);        // 公钥号 0 = 第二段里那一个常量
第三环摘要.copy(第三环头, 12);
const 第三环签 = edSign(new Uint8Array(第三环种子), new Uint8Array(第三环头));
const 第三环签名 = Buffer.concat([第三环头, Buffer.from(第三环签.signature)]);

// --authbreak：把签名段的第一个字节（偏移 44）翻一位；头与摘要不变，所以失败一定落在
// 验签本身，不会被摘要检查提前挡下。
//
// 它是第三环唯一的验红手段，而这一环需要两条判据：正常那一趟必须绿（否则这一环只是
// 把一切判死），破签那一趟必须红（否则一个「永远通过」的实现也是绿的，而它与真正的
// 验签在正常那一趟上完全一样）。
if (process.argv.includes("--authbreak")) 第三环签名[44] ^= 0x01;

// ---- 声明的一条示例，以及它的署名 ----
//
// 声明要么是临时的（住内存、过期就算），要么是既定的（要留住、要能证明是谁说的）。
// 既定的那些必须带着署名 —— 而署名只有宿主算得出来：客人机里没有私钥，它能做的
// 只有「验」。
//
// 消息的形状就是一条声明的五个格子，各一个 u32：主体、文件、起、止、截止。二十字节。
// 固定宽度是有意的：一条消息的字节序列要能被任何人重新算出来，而不是依赖某种
// 分隔符的约定 —— 分隔符会出现在字段里，定宽不会。
const 声明消息 = Buffer.alloc(20);
声明消息.writeUInt32LE(2, 0);      // 主体 2
声明消息.writeUInt32LE(1, 4);      // 文件 1
声明消息.writeUInt32LE(0, 8);      // 起 0
声明消息.writeUInt32LE(8, 12);     // 止 8
声明消息.writeUInt32LE(0, 16);     // 截止 0：永不过期，这是一条既定声明
const 声明签名 = Buffer.from(edSign(new Uint8Array(第三环种子), new Uint8Array(声明消息)).signature);
// --claimbreak：把声明签名的第一个字节翻一位，验「破签会被拒」。
if (process.argv.includes("--claimbreak")) 声明签名[0] ^= 0x01;

// ---- 准入记录的一份记录，以及它的署名 ----
//
// 八格各一个 u64：被测主体、测试种类、输入摘要、它的反应、它拒绝了什么、判定、判定者、时间。
// 消息由固件按同样的八格在内存里重组（admit_rec），盘上只放这 64 字节的签名 —— 盘上再多一份
// 消息就多一个可能对不上的副本，而「对不上」会看起来像签名坏了。判定 1 表示通过，判定者 1
// 是 Lycoris；签名用 OnlySign 那把私钥，公钥内嵌在第二段里。
const 准入记录 = Buffer.alloc(64);
准入记录.writeBigUInt64LE(6n, 0);                          // 主体 6
准入记录.writeBigUInt64LE(1n, 8);                          // 测试种类 1：全裸
准入记录.writeBigUInt64LE(0x9E3779B97F4A7C15n, 16);        // 输入摘要
准入记录.writeBigUInt64LE(1n, 24);                         // 它的反应：1
准入记录.writeBigUInt64LE(2n, 32);                         // 它拒绝了什么：2
准入记录.writeBigUInt64LE(1n, 40);                         // 判定：1 通过
准入记录.writeBigUInt64LE(1n, 48);                         // 判定者：1 = Lycoris
准入记录.writeBigUInt64LE(20261229n, 56);                  // 时间：2026-12-29
const 准入签名 = Buffer.from(edSign(new Uint8Array(第三环种子), new Uint8Array(准入记录)).signature);
// --admitbreak：同 claim 的验红开关；正常构建不翻。
if (process.argv.includes("--admitbreak")) 准入签名[0] ^= 0x01;

// 一条字形的描述，UTF-16。语法见 GLYPH.txt 第四节：M 移、L 线、C 曲、Z 闭。
//
// 格式是「码点:命令串」，与 .hex 那一族同形 —— 一个码点跟着它自己的数据。选文本而不是
// 二进制，是因为这一串要能被 HMYR 生成、被签名、被比较、被看懂；而它小到不值得为紧凑
// 付一笔「看不出来它是什么」的账。
//
// 两行。第一行带着一条曲线，验的是「命令串读得出来」（四条命令、十个数字）；第二行全是
// 直线，验的是「命令串收得成顶点数组」—— 菱形 U+25C6 的四个顶点，第一条边就是斜的。
// 分两行而不是挤在一行：解析要能认行尾，而认行尾这件事本身现在有判据了。
// 三行。第一行带着一条曲线，验「命令串读得出来」（四条命令、十个数字）；第二行是菱形，
// 全是直线，验「M 与 L 收得成点」；第三行是真字形 —— 平假名「あ」（U+3042，十六宽），由
// tools/trace.mjs 从同一份 .hex 反推出来。
//
// 第三行是第四档判据的数据源，而它「同源不同路」这件事必须由构建保证，不能靠约定：
// 位图那条路是 hexfont 打包 字库源，描述那条路是 trace 反推 同一个字库源。两个工具都从这里
// 出发，固件再把描述渲染回像素 —— 两条路在盘上分开，在源上同根。
//
// 找不到 U+3042 就让构建红，不退回一份手写的：手写一段「看起来像あ」的描述，比的只是我的
// 手，不是两条渲染路径。
// 三个真字形，不是三个随便挑的码点：一个十六宽、笔画多、中间有洞（あ），一个十六宽、
// 细笔画（い），一个八宽（下划线）。形状的多样性才是填充器最容易出错的地方 —— 有洞的、
// 细的、窄的，三条路各撞一类。一个字符全中只说明那一个形状对。
const 真字形表 = [0x3042, 0x3044, 0x005f, 0x4eba, 0x53e3];
const 真字形描述 = (() => {
  const 找到 = new Map();
  for (const 一 of fs.readFileSync(字库源, "latin1").split(/\r?\n/)) {
    const 位图 = 解析字形行(一);
    if (位图 !== null && 真字形表.includes(位图.码点)) 找到.set(位图.码点, 位图);
  }
  const 缺 = 真字形表.filter((c) => !找到.has(c));
  if (缺.length) {
    throw new Error("字库源里没有这些码点：" + 缺.map((c) => "U+" + c.toString(16)).join(" ")
      + " —— 第四档判据的数据源没着落");
  }
  return 真字形表.map((c) => c.toString(16).toUpperCase().padStart(4, "0") + ":" + 反推轮廓描述(找到.get(c)));
})();
// 一行手写的描述，字库里没有它 —— 用来证明描述这条路能独立于位图存在。
//
// 码点选私用区 E000：font_glyph_of 查不到它，所以画出来的每一格都只能来自这段轮廓。
// 形状是一个十字：竖条 x 在 448..576、横条 y 在 448..576，十六格见方里亮的是中间两列
// 与中间两行，共 60 格（32 + 32 减掉交叉的 4）。
//
// 不写圆或曲线：这一格要问的是「描述能不能独立存在」，不是「曲线画得圆不圆」；而十字的
// 像素数是手算得出的，判据因此能钉死一个数。
const 手写字形描述 = "E000:M 448,0 L 576,0 L 576,448 L 1024,448 L 1024,576 L 576,576"
  + " L 576,1024 L 448,1024 L 448,576 L 0,576 L 0,448 L 448,448 Z";
const 字形描述 = Buffer.from(
  "0041:M 100,200 L 300,400 C 400,500 600,700 800,900 Z\r\n"
  + "25C6:M 500,0 L 1000,500 L 500,1000 L 0,500 Z\r\n"
  + 真字形描述.join("\r\n") + "\r\n"
  + 手写字形描述,
  "utf16le");

// ---- 三·四、别的系统的五个样本 ----
//
// 每一个只有几十个字节，而判据只看头 —— 所以造的是「头对、身体短」的假件，
// 不是真的可执行文件。这一点要写清，因为一个 128 字节的「PE」什么也跑不了，
// 而它在这台机器上的作用只是「让 identify 有机会答对」。
//
// PE 那一个是唯一需要两处的：MZ 两个字节太容易撞上（一个以 MZ 开头的文本文件就是），
// 所以真 PE 的定义是「MZ，而 offset 0x3C 那个 u32 指着 PE\0\0」。样本照那个定义造，
// 判据才是对的定义而不是它的缩写。
const 造PE = () => {
  const b = Buffer.alloc(128);
  b.write("MZ", 0, "latin1");
  b.writeUInt32LE(0x40, 0x3C);       // e_lfanew：PE 头在 0x40
  b.write("PE\0\0", 0x40, "latin1");
  return b;
};
const 造ELF = () => {
  const b = Buffer.alloc(64);
  b.write("\x7fELF", 0, "latin1");
  b[4] = 2;                          // 64 位
  b[5] = 1;                          // 小端
  b[6] = 1;                          // 版本
  return b;
};
const 造MachO = () => {
  const b = Buffer.alloc(64);
  b.writeUInt32LE(0xFEEDFACF, 0);    // 64 位小端那一族
  return b;
};
const 造ZIP = () => {
  const b = Buffer.alloc(64);
  b.write("PK\x03\x04", 0, "latin1");
  return b;
};
const 造DEX = () => {
  const b = Buffer.alloc(64);
  b.write("dex\n035\0", 0, "latin1");
  return b;
};
// 另外七种。每一个只造头 —— 判据看的是头，而一个 64 字节的「PNG」本来也打不开。
//
// 为什么要七个而不是十几个：判据那一行每加一格，盘上就多一个文件、预读多一个扇区、
// 索引多一条，而这三样都由 build 核对。七个让那一行从八格变成十五格，仍然读得下来。
const 造GZIP = () => { const b = Buffer.alloc(64); b[0] = 0x1F; b[1] = 0x8B; b[2] = 0x08; return b; };
const 造7Z = () => { const b = Buffer.alloc(64); b.write("7z\xBC\xAF\x27\x1C", 0, "latin1"); return b; };
const 造RAR = () => { const b = Buffer.alloc(64); b.write("Rar!\x1A\x07", 0, "latin1"); return b; };
const 造PDF = () => { const b = Buffer.alloc(64); b.write("%PDF-1.7\n", 0, "latin1"); return b; };
const 造PNG = () => { const b = Buffer.alloc(64); b.write("\x89PNG\r\n\x1A\n", 0, "latin1"); return b; };
const 造JPEG = () => { const b = Buffer.alloc(64); b[0] = 0xFF; b[1] = 0xD8; b[2] = 0xFF; b[3] = 0xE0; return b; };
const 造SQLite = () => { const b = Buffer.alloc(64); b.write("SQLite format 3\0", 0, "latin1"); return b; };
let 外五起 = 0;       // 同上
const 外五件 = [
  ["pe.bin", 造PE()],
  ["elf.bin", 造ELF()],
  ["macho.bin", 造MachO()],
  ["zip.bin", 造ZIP()],
  ["dex.bin", 造DEX()],
];
// 最后一个占用的扇区号 —— 预读那条检查要拿它当上界，而那一条不该自己再算一遍。
// auth.bin 排在五个样本之后，所以它不必把前面任何一份文件往后挪 —— 插入在中间的代价
// 是那一段布局的每一个偏移都要重新对一遍，而它们各自都有一条判据指着。
let auth起 = 0;       // 同上
let myon起 = 0;       // 同上
let 最后一份扇区 = 0;   // 由数据区清单赋值

const 码元 = (s) => {
  const 列 = [];
  for (let i = 0; i < s.length; i++) 列.push(s.charCodeAt(i));
  return 列;
};

// 一个目录条目：u16 名字长度、若干码元、u8 类型、u32 起始扇区、u32 字节长度。
// 变长、顺序摆、遇到名字长度为 0 就结束。
const 写条目 = (buf, at, 名字, 类型, 起始, 长度) => {
  const 列 = 码元(名字);
  buf.writeUInt16LE(列.length, at); at += 2;
  for (const c of 列) { buf.writeUInt16LE(c, at); at += 2; }
  buf.writeUInt8(类型, at); at += 1;
  buf.writeUInt32LE(起始, at); at += 4;
  buf.writeUInt32LE(长度, at); at += 4;
  return at;
};

// --drop <名字>：那个名字不进根目录，于是盘上「缺一份」。
//
// 这是补完界面唯一的验红手段，而它必须是「盘上真的少了一条」，不是「标记一下」——
// 补完界面要回答的问题是「该有的东西现在不在」，而那正是这一条造的处境。
// 数据照原样写下去：留一块没人指着的字节，比留一个洞清楚。
const 落名 = (() => {
  const i = process.argv.indexOf("--drop");
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
})();
const 条目 = (buf, at, 名字, 类型, 起始, 长度) => {
  if (落名 === 名字) {
    console.log("缺一份    " + 名字 + "（--drop，补完界面应当点出它）");
    return at;
  }
  return 写条目(buf, at, 名字, 类型, 起始, 长度);
};

// ---- 三·三·一、补丁包：被落下的那一份，装成客人机能读的形状 ----
//
// 补完界面要能真的修，就必须有「该修成什么样」的那一份字节。这一份不能由客人机自己造
// （它正是缺的那一侧），也不该由 run.mjs 另抄一遍（两份内容会分家，而分家的那一天
// 「补丁对不上清单」与「补丁抄错了」会看起来一模一样）。所以它从 build 这一侧出，
// 来源就是上面那份 核心项 —— 与清单里算哈希用的是同一份字节。
//
// 格式 YUNOPAT：魔数八字节、u32 项数；然后每项 u16 名字长、名字 UTF-16 码元、
// u32 字节数、内容。魔数与 stage2.asm 的 pat_magic 同源，改一处就要改两处。
//
// 没有 --drop 时不留这个文件。上一趟留下的那份会让「没有补丁」那一条判据假绿 ——
// 而那一趟验的恰恰是「没有补丁时进补完界面」。
const 补丁路径 = path.join(建, "patch-drop.bin");
if (落名) {
  const 补丁项 = 核心项.filter(([名]) => 名 === 落名);
  if (补丁项.length === 0)
    失败("--drop " + 落名 + " 不在核心清单里（清单是 " + 核心项.map(([n]) => n).join(" ") + "）");
  const 头 = Buffer.alloc(12);
  头.write("YUNOPAT\0", 0, "latin1");
  头.writeUInt32LE(补丁项.length, 8);
  const 块 = [头];
  for (const [名, 内容] of 补丁项) {
    const 列 = Buffer.alloc(2 + 名.length * 2 + 4);
    列.writeUInt16LE(名.length, 0);
    for (let i = 0; i < 名.length; i++) 列.writeUInt16LE(名.charCodeAt(i), 2 + i * 2);
    列.writeUInt32LE(内容.length, 2 + 名.length * 2);
    块.push(列, Buffer.from(内容));
  }
  const 补丁 = Buffer.concat(块);
  if (补丁.length > 1536)
    失败("补丁包 " + 补丁.length + " 字节，超过信箱给补丁的那三个扇区（1536）");
  fs.writeFileSync(补丁路径, 补丁);
  console.log("补丁包    " + 补丁路径 + "（" + 补丁.length + " 字节，" + 补丁项.length
    + " 项；run.mjs 会把它写进信箱第 1 个扇区，补完界面拿它来修）");
} else if (fs.existsSync(补丁路径)) {
  fs.unlinkSync(补丁路径);
  console.log("补丁包    没有 --drop，上一趟那份删掉了（留着会让「没有补丁」那一条假绿）");
}

// ---- 数据区：一份清单，一次算完所有起 ----
//
// 在这之前这里是一串「文件系统起 + N」的写死偏移，而它们全部假设「每个文件占一个扇区」。
// prog.hmtn 涨到两个扇区的那一天，后面每一个都错位 —— 而症状出现在离布局最远的地方：
// 解释器在包内偏移 0x202 读到字符 d，那是 deep.txt 目录条目里的码元。
//
// 现在只有一处算术：按清单顺序累加。加一份文件是加一行数据，不是把后面每个 +N 都加一。
//
// 清单放在这里而不是前面，是因为它直接写内容（不用 thunk）—— 外五件与各份样本到这个
// 位置都已定义完。而它必须覆盖到链尾：上一版只到 假样本起，于是 最后一份扇区 沿着
// 外五件 -> 签名 -> 核心清单 那条链算出 9，预读区只盖到 1033，而文件在 1048。
const 基础库记录 = 建基础库();
const 基础库像 = fs.readFileSync(基础库记录.image);
// --hiren：HIREN 的 Myon 包（tools/myon-pack.mjs 产出，含 MY_Line 一参入口）。
const 海伦参 = (() => {
  const i = process.argv.indexOf("--hiren");
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
})();
// --hmyr-self <dir>：HMYR 仓库的 self/ 目录。给了就把自举编译器要的十二份源码挂到
// 根下 self/，供第三格（导入树）与第四格（真实 self 源）读取；不给时 self/ 只有
// 测试用的 helper.hmoca 与 entry.hmoca。
const 自举源参 = (() => {
  const i = process.argv.indexOf("--hmyr-self");
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
})();
const 自举源表 = (() => {
  if (!自举源参) return [];
  const 名们 = [
    "lex.hmoca", "trees.hmoca", "chain.hmoca", "stmt.hmoca", "body.hmoca",
    "wide.hmoca", "f64.hmoca", "compile-number.hmoca", "compile-builtins.hmoca",
    "compile.hmoca", "paths.hmoca", "pack.hmoca",
  ];
  const 表 = [];
  for (const 名 of 名们) {
    const 路径 = path.join(自举源参, 名);
    if (!fs.existsSync(路径)) 失败("--hmyr-self 缺文件：" + 路径);
    表.push({ 名: "self-" + 名, 盘名: 名, 内容: fs.readFileSync(路径) });
  }
  return 表;
})();
let 海伦字节 = Buffer.alloc(0);
if (海伦参) {
  if (!fs.existsSync(海伦参)) 失败("给的 --hiren 包不在：" + 海伦参);
  海伦字节 = fs.readFileSync(海伦参);
  if (海伦字节.subarray(0, 5).toString("latin1") !== "HMYRB") 失败("--hiren 给的不是 HMYRB 包");
}

// Lycoris 的八份文件跟着 HIREN 包一起上盘：包在 <仓库>/build/myon_vm.hmtn，库在
// <仓库>/lycoris/。行协议（LY_LineAt）按 lycoris/index.txt 与两版测试库读它们，
// 第三环同款 YUNOSG2 验签在 YNOK 上验索引、两版测试库与样例记录各自的 .sig
// （design/LYCORIS.txt 第八格）。盘上没有这个目录时，准入会停在 slurp miss、
// 签名那一块会停在 missing。
const 莱科丽斯 = (() => {
  if (!海伦参) return null;
  const 目录 = path.join(path.dirname(path.resolve(海伦参)), "..", "lycoris");
  if (!fs.existsSync(目录)) 失败("HIREN 包在，但找不到 lycoris 目录：" + 目录);
  const 名们 = [
    "index.txt", "index.sig",
    "library-20261229.txt", "library-20261229.sig",
    "library-20261229-v2.txt", "library-20261229-v2.sig",
    "record-20261229.txt", "record-20261229.sig",
  ];
  for (const 名 of 名们) {
    if (!fs.existsSync(path.join(目录, 名))) 失败("lycoris 目录缺：" + path.join(目录, 名));
  }
  const 读 = (名) => fs.readFileSync(path.join(目录, 名));
  return {
    索引: 读("index.txt"), 索引签: 读("index.sig"),
    v1: 读("library-20261229.txt"), v1签: 读("library-20261229.sig"),
    v2: 读("library-20261229-v2.txt"), v2签: 读("library-20261229-v2.sig"),
    记录: 读("record-20261229.txt"), 记录签: 读("record-20261229.sig"),
  };
})();
// 离线天气数据包（样例 v1）：HIREN 仓库根的 weather.txt 跟着 HIREN 包一起上盘，
// 挂根目录 weather.txt。YNOK 上固定 8 点、2026-12-28 的探针走 MY_Line（天气参数空串），
// NL_离线天气 按日期读它，应答里出现「晴，12°C 来源=离线样例 时间=12-28」。
// 缺这一份时 MY_Line 的天气降级成「天气暂时取不到」，盘上不挂 weather.txt。
const 天气包 = (() => {
  if (!海伦参) return null;
  const 路径 = path.join(path.dirname(path.resolve(海伦参)), "..", "weather.txt");
  if (!fs.existsSync(路径)) 失败("HIREN 包在，但找不到离线天气包：" + 路径);
  return fs.readFileSync(路径);
})();
// 黄历数据包：HIREN 仓库的 almanac/2026.txt..2030.txt 是整年文件，桌面读整年；
// 这里按年/月切成 almanac/<年>/<月>.txt 挂上盘。理由：HMYR 的串长是 u16（最多
// 65535 码元），整年文件有八万多码元读不进；月文件约七千码元，正好放得下。
// HIREN 的 NL_黄历内容 先找月文件，找不到再退回整年文件，两边读同一份数据。
const 黄历 = (() => {
  if (!海伦参) return null;
  const 目录 = path.join(path.dirname(path.resolve(海伦参)), "..", "almanac");
  if (!fs.existsSync(目录)) 失败("HIREN 包在，但找不到黄历数据目录：" + 目录);
  const 年表 = [];
  for (const 文件名 of fs.readdirSync(目录).sort()) {
    const m = /^(\d{4})\.txt$/.exec(文件名);
    if (!m) continue;
    const 年 = m[1];
    const 原 = fs.readFileSync(path.join(目录, 文件名), "utf8");
    const 月表 = new Map();
    for (const 行 of 原.split(/\r?\n/)) {
      const mm = /^(\d{2})-\d{2}\|/.exec(行);
      if (mm) {
        if (!月表.has(mm[1])) 月表.set(mm[1], []);
        月表.get(mm[1]).push(行);
      }
    }
    const 月们 = [];
    for (const [月, 行们] of [...月表.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      月们.push({ 月, 内容: Buffer.from(行们.join("\n") + "\n", "utf8") });
    }
    年表.push({ 年, 月们 });
  }
  if (!年表.length) 失败("黄历数据目录里没有 20xx.txt：" + 目录);
  return 年表;
})();
// 自举种子在 YNOK 上要编的样本源：answer 返回 42、main 调用 answer。
// run_hmyr_seed_source_test 把 argv 设成 pack / out.hmyrb / /src.hmoca；
// 桌面 JS 编译器对这份源交出 90 字节、FNV-1a 4a62d6f8。
const 自举源 = Buffer.from(
  "fn answer() -> Int {\n  return 42\n}\nfn main() -> Int {\n  return answer()\n}\n",
  "utf8",
);
// 第三格用的导入树：entry.hmoca 引 ./helper.hmoca（20 个函数），合成 676 字节、2 个块。
const 引源库 = Buffer.from(
  Array.from({ length: 20 }, (_, i) => "fn f" + i + "() -> Int { return " + (i + 1) + " }").join("\n") + "\n",
  "utf8",
);
const 引源入口 = Buffer.from(
  "引入 \"./helper.hmoca\"\nfn main() -> Int { return f0() + f19() }\n",
  "utf8",
);
const 数据区清单 = [
  { 名: "hello.txt", 内容: 盘上示例, 扇区: 1 },
  { 名: "note.txt", 内容: 子文件, 扇区: 1 },
  { 名: "cmd.txt", 内容: 命令文件, 扇区: 1 },
  { 名: "repl.txt", 内容: 求值输入, 扇区: 1 },
  { 名: "math.txt", 内容: 数学输入, 扇区: 1 },
  { 名: "prog.hmtn", 内容: 程序字节 },
  // 裸机基础库：内容是 Clang 产的目标文件里的 .text（重定位已补）；字节数与扇区数
  // 由 tools/baselib.mjs 从这一次的产物报出，不在这里写死。
  // 它在盘上是一个普通文件，stage2 用 fs_lookup 找它、fs_load 读它，然后复制到
  // 0x100000 —— 那个地址记在 tools/baselib.mjs 的 TEXT_BASE 里，两边必须是同一个数。
  { 名: "baselib.bin", 内容: 基础库像 },
  // sub 是目录条目：占一扇区，而它的内容在下面填（条目要用 深层文件起）。
  { 名: "sub", 内容: Buffer.alloc(512), 扇区: 1 },
  { 名: "deep.txt", 内容: 深层文件, 扇区: 1 },
  { 名: "eicar.txt", 内容: 含毒样本 },
  { 名: "clean.txt", 内容: 干净样本, 扇区: 1 },
  { 名: "rules.txt", 内容: 规则文件, 扇区: 1 },
  { 名: "plot.txt", 内容: 绘图文件, 扇区: 1 },
  { 名: "fake.txt", 内容: 假样本 },
  { 名: "core.bin", 内容: 核心清单, 扇区: 1 },
  { 名: "sign.bin", 内容: 签名清单, 扇区: 1 },
  { 名: "auth.bin", 内容: 第三环签名, 扇区: 1 },
  { 名: "myon.hmtn", 内容: 回声字节, 扇区: 1 },
  { 名: "edit.hmtn", 内容: 编辑字节, 扇区: 1 },
  ...外五件.map(([名, 内容]) => ({ 名, 内容, 扇区: 1 })),
  // 一条声明的消息与它的署名。两者分开存：消息是可以公开重算的字节，署名是凭证。
  // 把它们放在一起会诱使下一个读的人以为「这份文件是可信的」—— 而可信的只有
  // 「署名对得上重新算出来的消息」这件事。
  //
  // 位置在字库之前：字库两兆，排在它后面的文件会被推到几千扇区以外，而预读窗口只有
  // 五十几格。按块读的那一份是唯一可以放在最后的。
  { 名: "claim.msg", 内容: 声明消息, 扇区: 1 },
  { 名: "claim.sig", 内容: 声明签名, 扇区: 1 },
  // 准入记录的署名：八格消息由固件按同样布局重组，盘上只有签名，不另存一份消息。
  { 名: "admit.sig", 内容: 准入签名, 扇区: 1 },
  // 一条字形的描述：命令串，UTF-16。与 shell 那一层同一种字符串 —— 因为解析数字的例程
  // 吃的是 UTF-16 码元，而它已经在那里了。
  //
  // 语法是 GLYPH.txt 第四节那一串：M 移、L 线、C 曲、Z 闭。字母大写，数字十进制、可带小数。
  // 这一格只验「读得出来」：数出几条命令、几个数字。光栅化是下一格 —— 把轮廓填成像素要
  // 一个扫描线填充器，而那与「读得懂命令串」是两件不同的活。
  //
  // 扩展名 .hmgd 还没在 himeyuri 那边注册（那边现在十二个）。文件系统不查扩展名，所以
  // 这一格不挡；注册是另一件独立的事，记在 GLYPH.txt 里。
  // 扇区数不写死：三行描述里第三行是「あ」反推出来的，约 2.4 KB，占几格由内容自己算。
  // 写死一格会让它被截断，而截断的症状是「描述读到一半」—— 那与「描述错了」长得一样。
  { 名: "glyphs.hmgd", 内容: 字形描述 },
  // 两个假名的文件。放在字库之前 —— 它要被预读窗口盖住（字库不用），而字库之前的位置
  // 是唯一一个「推后别人、但不推后按块读的那一份」的地方。
  { 名: "kana.txt", 内容: 假名文本, 扇区: 1 },
  { 名: "src.hmoca", 内容: 自举源, 扇区: 1 },
  // 根下的 self 目录：第三格（导入树）与后面真实 self 源共用。
  { 名: "selfdir", 内容: Buffer.alloc(512), 扇区: 1 },
  { 名: "selfhelper", 内容: 引源库 },
  { 名: "selfentry", 内容: 引源入口, 扇区: 1 },
  // 离线天气数据包（样例 v1）。与 kana.txt 一样放在字库之前，保证在预读窗口里：
  // 探针读它走 file_exists 与 read_text，两条路都从预读区取字节。
  ...(天气包 ? [{ 名: "weather.txt", 内容: 天气包, 扇区: 1 }] : []),
  // Lycoris 的索引、两版测试库、样例记录与它们各自的 YUNOSG2 容器。它们挂在
  // docs/sub 下（根目录第一扇区只剩七字节，放不下一个 lycoris 目录条目）；固件在
  // slurp 里把 lycoris/ 路径映射到 docs/sub/，签名那一块也照这个位置读。
  ...(莱科丽斯 ? [
    { 名: "lycorisindex", 内容: 莱科丽斯.索引 },
    { 名: "lycorisindexsig", 内容: 莱科丽斯.索引签 },
    { 名: "lycorisv1", 内容: 莱科丽斯.v1 },
    { 名: "lycorisv1sig", 内容: 莱科丽斯.v1签 },
    { 名: "lycorisv2", 内容: 莱科丽斯.v2 },
    { 名: "lycorisv2sig", 内容: 莱科丽斯.v2签 },
    { 名: "lycorisrec", 内容: 莱科丽斯.记录 },
    { 名: "lycorisrecsig", 内容: 莱科丽斯.记录签 },
  ] : []),
  // 黄历目录与它的年目录占位：目录扇区要在预读窗口里，所以放在字库之前。
  ...(黄历 ? [
    { 名: "almanac", 内容: Buffer.alloc(512), 扇区: 1 },
    ...黄历.map((x) => ({ 名: "almanacdir-" + x.年, 内容: Buffer.alloc(512), 扇区: 1 })),
  ] : []),
  // 字库与 hiren 包按块读：客人机不靠预读区，而是自己用 ATA 一块一块读。放最后的好处
  // 是它们长多大都不推别人的扇区号 —— 字库会到十二兆，HIREN 包随 Lycoris 行协议涨到
  // 四十六 KB。固件在 run_myon_hiren_test 里把 hiren 包读进 0x200000。
  { 名: "font.hmft", 内容: 字库文件 },
  ...(海伦字节.length ? [{ 名: "hiren.hmtn", 内容: 海伦字节 }] : []),
  // 黄历的月文件也是按块读：总约 939 KB，放在最后免得推别人的扇区号。
  ...(黄历 ? 黄历.flatMap((x) => x.月们.map((m) => ({ 名: "almanac-" + x.年 + "-" + m.月, 内容: m.内容 }))) : []),
  // 真实 self 源也按块读（12 份约 150 KB），放在最后免得推前面小文件的扇区号。
  ...自举源表.map((x) => ({ 名: x.名, 内容: x.内容 })),
  ];
let 游 = 数据起;
for (const f of 数据区清单) {
  f.起 = 游;
  游 += f.扇区 ?? Math.max(1, Math.ceil(f.内容.length / 512));
}
const 取起 = (名) => {
  const f = 数据区清单.find((x) => x.名 === 名);
  if (!f) throw new Error("数据区清单里没有：" + 名);
  return f.起;
};
const 取长 = (名) => {
  const f = 数据区清单.find((x) => x.名 === 名);
  if (!f) throw new Error("数据区清单里没有：" + 名);
  return f.内容.length;
};
子目录2号 = 取起("sub");
深层文件起 = 取起("deep.txt");
毒样本起 = 取起("eicar.txt");
干净样本起 = 取起("clean.txt");
规则起 = 取起("rules.txt");
绘图起 = 取起("plot.txt");
假样本起 = 取起("fake.txt");
// 链尾那五个：它们依赖 假样本起，所以也要在清单之后算。这一版之前它们是 const，
// 于是在 假样本起 还是 0 的时候就把 核心清单起 定成了 1 —— 那正是加载器的位置。
核心清单起 = 取起("core.bin");
签名起 = 取起("sign.bin");
外五起 = 取起(外五件[0][0]);
auth起 = 取起("auth.bin");
myon起 = 取起("myon.hmtn");
// 链尾那几个有两个来源：表按顺序累加算出来的「起」，与上面那串变量算出来的「起」。
//
// 两处指着同一份内容，而没有任何东西检查它们一致 —— 这正是这一阵在别处抓到的同一类
// 问题（偏移、长度）的第三次出现。所以先立一条断言：不一致就当场停，而不是等到某条
// 判据读到一个来自隔壁的字节。
for (const [名, 变量] of [["core.bin", 核心清单起], ["sign.bin", 签名起], ["auth.bin", auth起]]) {
  const 表的 = 取起(名);
  if (表的 !== 变量) {
    失败("链尾偏移有两个来源而不一致：" + 名
      + " 表说 " + 表的 + "，变量说 " + 变量
      + " —— 先把它们并成一个再往下走");
  }
}
// 最后一份占用扇区号：由清单的终点算，而不是由链尾某个变量算。
//
// 但「按块读」的文件不算进来。字库不进预读区 —— 它由客人机用 ATA 一块一块读，
// 所以「预读要盖住它」这件事对它没有意义，而全量十二兆也盖不住。把按块读的名字
// 放成一张表而不是写一句 if：以后再有第二份大文件，加一个名字就够。
const 按块读 = new Set(["font.hmft", "hiren.hmtn"]);
for (const x of 自举源表) 按块读.add(x.名);
if (黄历) for (const x of 黄历) for (const m of x.月们) 按块读.add("almanac-" + x.年 + "-" + m.月);
最后一份扇区 = 0;
{
  let 巡 = 数据起;
  for (const f of 数据区清单) {
    const 扇 = f.扇区 ?? Math.max(1, Math.ceil(f.内容.length / 512));
    if (!按块读.has(f.名)) 最后一份扇区 = 巡 + 扇 - 1;
    巡 += 扇;
  }
}
const 示例扇区数 = 游 - 数据起;

const 超级块 = Buffer.alloc(512);
超级块.write("YUNOFS", 0, "latin1");
超级块.writeUInt16LE(1, 6);                        // 版本
超级块.writeUInt32LE(盘字节数 / 512, 8);             // 盘上扇区总数
超级块.writeUInt32LE(根目录号, 12);
超级块.writeUInt32LE(根目录扇区数, 16);              // 根目录占几个扇区
超级块.writeUInt32LE(数据起, 20);
超级块.writeUInt32LE(盘字节数 / 512 - 数据起 - 示例扇区数, 24); // 尾部空闲扇区数
超级块.writeUInt32LE(0, 32);                                    // 空闲链头（回收的扇区）

// 偏移 28：家庭组的「家」。同一个数的两块盘是一家，不同就不是。
// 主盘用 YKNR 的 ASCII，β 盘在 run.mjs 里故意写另一个数 —— 判据要能看出比较发生过，
// 而两块盘的家一样时，「比较过」与「没比较」看起来一样。
超级块.writeUInt32LE(0x594B4E52, 28);

const 根目录 = Buffer.alloc(根目录扇区数 * 512);
// 根目录：名字的顺序就是它在盘上的顺序，而偏移与长度一律从表里取。
//
// 这一片曾经是十几行手写的 条目(...)，每一行都要把「根位」接过去 —— 漏一次下一个条目
// 就写在同一个位置，症状是某个文件凭空消失（prog.hmtn 被 eicar.txt 吃掉过）。现在只剩
// 一份名字表，加一个文件是加一个名字。
// 根表里放的只是「按名字访问的那几份」。清单里其余的 —— core.bin、sign.bin、auth.bin、
// myon.hmtn、外五件（pe/elf/macho/zip/dex）—— 都是按扇区号读的，它们不进根表。
//
// 这个区别值一次记录：加 edit.hmtn 那一格，文件写进了数据区、目录条目也写了，就差这一行，
// 于是盘上有它、按名字找不到，症状是 runpkgn 返回空、屏幕上什么都没有。当时试着加一条
// 「清单里的每一份都要在根表里」的检查，它立刻抓到 edit.hmtn，也立刻误报了上面那几份 —
// 因为那个包含关系本来就不成立。检查删掉了，留下这一句：两份清单管两件事。
const 根序 = ["hello.txt", "docs", "cmd.txt", "repl.txt", "math.txt", "prog.hmtn",
  "baselib.bin",
  "eicar.txt", "clean.txt", "rules.txt", "plot.txt", "fake.txt",
  "claim.msg", "claim.sig", "admit.sig", "glyphs.hmgd", "kana.txt", "src.hmoca", "self", "edit.hmtn", "font.hmft"];
// weather.txt 跟在 font.hmft 后面写条目：根目录第二扇区还有余量，
// 按名字查它要的是「表里有这一条」，与数据区里它排在 kana.txt 之后互不冲突。
if (天气包) 根序.push("weather.txt");
if (黄历) 根序.push("almanac");
let 根位 = 0;
for (const 名 of 根序) {
  if (名 === "docs") {
    根位 = 条目(根目录, 根位, "docs", 1, 子目录号, 0);   // 目录的字节长度没有意义，写 0
    continue;
  }
  if (名 === "almanac") {
    根位 = 条目(根目录, 根位, "almanac", 1, 取起("almanac"), 0);
    continue;
  }
  if (名 === "self") {
    根位 = 条目(根目录, 根位, "self", 1, 取起("selfdir"), 0);
    continue;
  }
  根位 = 条目(根目录, 根位, 名, 0, 取起(名), 取长(名));
}
// 链尾那三条留着写死：它们的长度不是「内容长度」，而是签名链算出来的那一个（清位与签位）。
根位 = 条目(根目录, 根位, "core.bin", 0, 核心清单起, 清位);
根位 = 条目(根目录, 根位, "sign.bin", 0, 签名起, 签位);
// --dropauth：auth.bin 不进根目录，于是盘上真的缺一份。它是第三环唯一的验红手段里最直接
// 的那一种：缺件时它应当进补完界面，而「缺件」必须是真的缺，不是标记一下。
if (!process.argv.includes("--dropauth")) {
  根位 = 条目(根目录, 根位, "auth.bin", 0, auth起, 第三环签名.length);
}
for (let i = 0; i < 外五件.length; i++) {
  根位 = 条目(根目录, 根位, 外五件[i][0], 0, 外五起 + i, 外五件[i][1].length);
}

const 子目录 = Buffer.alloc(512);
let 子位 = 写条目(子目录, 0, "note.txt", 0, 数据起 + 1, 子文件.length);
子位 = 写条目(子目录, 子位, "sub", 1, 子目录2号, 0);
子位 = 写条目(子目录, 子位, "myon.hmtn", 0, myon起, 回声字节.length);
if (海伦字节.length) 子位 = 写条目(子目录, 子位, "hiren.hmtn", 0, 取起("hiren.hmtn"), 海伦字节.length);



const 子目录2 = Buffer.alloc(512);
let 子位2 = 写条目(子目录2, 0, "deep.txt", 0, 深层文件起, 深层文件.length);
if (莱科丽斯) {
  子位2 = 写条目(子目录2, 子位2, "index.txt", 0, 取起("lycorisindex"), 莱科丽斯.索引.length);
  子位2 = 写条目(子目录2, 子位2, "index.sig", 0, 取起("lycorisindexsig"), 莱科丽斯.索引签.length);
  子位2 = 写条目(子目录2, 子位2, "library-20261229.txt", 0, 取起("lycorisv1"), 莱科丽斯.v1.length);
  子位2 = 写条目(子目录2, 子位2, "library-20261229.sig", 0, 取起("lycorisv1sig"), 莱科丽斯.v1签.length);
  子位2 = 写条目(子目录2, 子位2, "library-20261229-v2.txt", 0, 取起("lycorisv2"), 莱科丽斯.v2.length);
  子位2 = 写条目(子目录2, 子位2, "library-20261229-v2.sig", 0, 取起("lycorisv2sig"), 莱科丽斯.v2签.length);
  子位2 = 写条目(子目录2, 子位2, "record-20261229.txt", 0, 取起("lycorisrec"), 莱科丽斯.记录.length);
  写条目(子目录2, 子位2, "record-20261229.sig", 0, 取起("lycorisrecsig"), 莱科丽斯.记录签.length);
}

// 自举源目录：根下 self 的目录页。第三格的 helper/entry 先占一格，后面的 real self
// 源文件也进这里（12 个文件 + 这 2 个 = 14 条，约 492 字节，一页装得下）。
const 自举目录 = Buffer.alloc(512);
let 自举位 = 0;
自举位 = 写条目(自举目录, 自举位, "helper.hmoca", 0, 取起("selfhelper"), 引源库.length);
自举位 = 写条目(自举目录, 自举位, "entry.hmoca", 0, 取起("selfentry"), 引源入口.length);
for (const x of 自举源表) {
  自举位 = 写条目(自举目录, 自举位, x.盘名, 0, 取起(x.名), x.内容.length);
}

// 黄历的目录内容：almanac → 2026..2030 → 01.txt..12.txt。目录扇区都在字库之前，
// 所以落在预读窗口里；要读目录的那几步走 fs_load，读月文件走 ATA（slurp 的预读区
// 外那一条路）。
const 黄历目录 = 黄历 ? Buffer.alloc(512) : null;
const 黄历年目录 = new Map();
if (黄历) {
  let 位 = 0;
  for (const x of 黄历) {
    位 = 写条目(黄历目录, 位, x.年, 1, 取起("almanacdir-" + x.年), 0);
    const 年目录 = Buffer.alloc(512);
    let 位2 = 0;
    for (const m of x.月们) {
      位2 = 写条目(年目录, 位2, m.月 + ".txt", 0, 取起("almanac-" + x.年 + "-" + m.月), m.内容.length);
    }
    黄历年目录.set(x.年, 年目录);
  }
}

console.log("文件系统  超级块第 " + 文件系统起 + " 号扇区，根目录第 " + 根目录号
  + " 号扇区，docs 目录第 " + 子目录号 + " 号扇区；hello.txt（" + 示例文件.length
  + " 字节）、docs/note.txt（" + 子文件.length + " 字节）、cmd.txt（"
  + 命令文件.length   + " 字节）、repl.txt（" + 求值输入.length + " 字节，UTF-16）、math.txt（"
  + 数学输入.length + " 字节，UTF-16）、prog.hmtn（" + 程序字节.length + " 字节，程序包）、"
  + "docs/sub/deep.txt（" + 深层文件.length + " 字节，三层路径）");

// 盘用稀疏文件建，不在内存里放一份整盘副本 —— Node 的 Buffer 上限是 2 GB，而这块盘
// 将来会要 4 GB。ftruncate 造出来的空洞不占磁盘也不占内存，各段各自写在它该在的
// 偏移上就够了。VDI 那一层同样对全零区域稀疏，所以两处都不必为「名义尺寸」付账。
const fd = fs.openSync(盘像, "w");
try {
  fs.ftruncateSync(fd, 盘字节数);
  fs.writeSync(fd, 引导, 0, 引导.length, 0);
  fs.writeSync(fd, 装载器, 0, 装载器.length, 512);
  fs.writeSync(fd, 二段, 0, 二段.length, (1 + 加载器扇区) * 512);
  fs.writeSync(fd, 种子内容, 0, 种子内容.length, 种子偏移);
  fs.writeSync(fd, 超级块, 0, 512, 文件系统起 * 512);
  fs.writeSync(fd, 根目录, 0, 根目录.length, 根目录号 * 512);
  fs.writeSync(fd, 子目录, 0, 512, 子目录号 * 512);
  // 数据区：跟着清单走。
  //
  // 这一段原来是十九行手写的 fs.writeSync，而清单、根序、预读三处早就是表驱动的了 ——
  // 于是「盘上有一个文件」需要四处同时成立，而第四处每加一个文件都要记得回来补一行。
  // 忘了的症状非常安静：目录条目指对了扇区，那个扇区里是零；客人机读出全零，而它看起来
  // 像地址算错。字库那一格就是这样卡了一整轮，而前两处（清单里加了名、根序里加了名）
  // 当时都已经做对了。
  //
  // 现在从清单推：清单里加一条，字节就落一次。清单已经是「盘上有哪些文件」的唯一来源，
  // 名字表与预读都从它算 —— 它不该有三处生效而第四处靠人记。
  for (const f of 数据区清单) {
    fs.writeSync(fd, f.内容, 0, f.内容.length, f.起 * 512);
  }
  // 子目录的内容必须写在循环之后。
  //
  // 清单里那一条 sub 是个双重身份的东西：它给子目录定一个扇区，而它自己的内容是全零的
  // 占位。循环当然也写它 —— 于是子目录的内容若写在循环之前，就会被那一遍全零抹掉。
  // 踩过一次，症状是「三层路径」与「prog size」同时变红：deep.txt 挂在 sub 底下，
  // 目录链断在那一格，而报出来的是两个看不出关系的读数。
  fs.writeSync(fd, 子目录2, 0, 512, 子目录2号 * 512);
  fs.writeSync(fd, 自举目录, 0, 512, 取起("selfdir") * 512);
  if (黄历) {
    fs.writeSync(fd, 黄历目录, 0, 512, 取起("almanac") * 512);
    for (const x of 黄历) fs.writeSync(fd, 黄历年目录.get(x.年), 0, 512, 取起("almanacdir-" + x.年) * 512);
  }
} finally {
  fs.closeSync(fd);
}
console.log("盘映像    " + 盘大小MB + " MB（" + 盘字节数 / 512 + " 个扇区）"
  + (破 ? "；核心清单的第 1 个字节被改过（--break），启动时校验应当红" : ""));

// ---- 三·九、预读区要盖住盘上最后一份文件 ----
//
// 这是同一个坑的第三次，而三次的症状都长得像别的东西 —— 因为 fs_load 照样算得出一个
// 地址，只是那个地址上没有这个文件：
//   一、fake.txt 落在第 1039 号而预读只盖到 1038 —— 症状是 identify 把它认成 unknown，
//       看起来像识别逻辑错了。
//   二、扩 ADT 那次，同一类。
//   三、core.bin 落在第 1040 号而预读只盖到 1039 —— 症状是「清单读到了，项数是零」，
//       看起来像清单格式错了。
//
// 靠人记得不算判据。这个数在 stage2.asm 里带 preread-sectors 标记，这里拿它与
// 「盘上最后一份能打开的东西在第几个扇区」比。
//
// 预读从第 1024 号扇区起、盖 N 个，所以末尾是 1024 + N - 1。而盘上最后一份要能打开的
// 东西是核心清单 —— 它自己也在根目录里，所以它必须落在覆盖范围之内。
{
  const 段源2 = fs.readFileSync(path.join("boot", "stage2.asm"), "utf8");
  const 预读 = /mov word \[dap_count\],\s*(\d+)\s*; preread-sectors/.exec(段源2);
  if (!预读) 失败("stage2.asm 里找不到带 preread-sectors 标记的 dap_count");
  const 需要 = 最后一份扇区 - 1024 + 1;
  if (Number(预读[1]) < 需要)
    失败("预读只盖 " + 预读[1] + " 个扇区（1024 到 " + (1024 + Number(预读[1]) - 1)
      + "），而盘上最后一份文件在第 " + 最后一份扇区 + " 号扇区 —— 它读不到，而症状会是"
      + "「读到了、内容是零」那一类。把 stage2.asm 里那个 dap_count 改成 " + 需要 + "。");
  console.log("预读区    1024 起盖 " + 预读[1] + " 个扇区（到第 "
    + (1024 + Number(预读[1]) - 1) + "），最后一份在第 " + 最后一份扇区 + " 号 —— 盖得住");
}

// ---- 三·九、索引表要装得下盘上的名字 ----
//
// 这与上面那条预读检查是同一种东西，只是对象不同：一个管「读进来几个扇区」，
// 一个管「这张表能放几条」。两者都随盘上的文件增长，而两者的症状都长得像别的东西 ——
// 预读不够时是「读到了、内容是零」，索引不够时是「甲盘条目数与索引不一致」，
// 而后者读起来像层三或层二算错了，实际是这张表自己截断的。
//
// 这一处与 index_buf 的大小、cmp r9 那一句同源（都从 index_cap 那一行来），
// 所以只核一次就够。
{
  // 数根目录里的名字：变长、顺序摆、遇到名字长度为 0 就停。走完根目录自己的两页
  // （以前只走到前 512 字节，于是跨过页边界的那几条没被数进来，weather.txt 与
  // 后三条 core.bin / sign.bin / auth.bin 与五件都在第二页上）。
   let 名字数 = 0;
  {
    let 位 = 0;
    while (位 + 2 <= 根目录.length) {
      const 名长 = 根目录.readUInt16LE(位);
      if (名长 === 0) break;
      名字数++;
      位 += 11 + 名长 * 2;
    }
  }
  const 段源3 = fs.readFileSync(path.join("boot", "stage2.asm"), "utf8");
  const 容量 = /^index_cap\s+equ\s+(\d+)/m.exec(段源3);
  if (!容量) 失败("stage2.asm 里找不到 index_cap equ");
  if (Number(容量[1]) < 名字数)
    失败("索引表只能装 " + 容量[1] + " 条，而根目录里有 " + 名字数 + " 个名字 —— "
      + "层三会列出全部而索引会少几条，判据报的是「甲盘条目数与索引不一致」。"
      + "把 stage2.asm 的 index_cap 改成 " + 名字数 + "。");
  // 注意这个数只数静态那一份：运行时的 fs_write 与 guard 还会新建几个，而构建这一侧
  // 不知道它们。那一半由判据管 —— run.mjs 里有「层三的条目数与索引相等」这一条，
  // 两处各管一半：静态的增长在构建时挡住，运行时的截断在每次跑的时候挡住。
  console.log("索引表    能装 " + 容量[1] + " 条，静态的名字有 " + 名字数
    + " 个 —— 装得下（运行时还会新建几个，那一半归判据）");
}

// ---- 四、转成 vdi ----
const VBox = 找VBox();
if (!VBox) 失败("没有 VirtualBox（VBoxManage 不在注册表、也不在 PATH），盘建好了但没有 vdi");
// 上一趟的盘要先从虚拟机上卸下来。挂着的盘既不能从登记里关掉，也不能删文件 ——
// VirtualBox 会报「still attached to 1 virtual machine(s)」。而 build 跑在 run 之前，
// 那时上一趟的盘还挂着，所以这一步必须在这里做，不能指望 run 那一侧。
// 虚拟机里没有这块盘时这条什么也不做（返回非零，忽略即可）。
// 控制器名要与 tools/run.mjs 一致：那边建的是 IDE（PIIX4），因为长模式下的 ATA PIO
// 要走 0x1F0 那组 legacy 端口，而 AHCI 不映射它们。这里写错只会让这一步静悄悄失败，
// 然后把「盘还挂着」留到 closemedium 那一步去报 —— 那时读起来像盘坏了。
spawnSync(VBox, ["storageattach", "Yunooka", "--storagectl", "IDE", "--port", "0", "--device", "0", "--medium", "none"], { encoding: "utf8" });
// 然后再按**它自己的 UUID** 从登记里注销。不能按路径：旧条目多半已经 inaccessible
// （文件被删或重建过），用路径匹配不到它，于是它一直挂着，下一次 startvm 报
// 「UUID 与登记里那份不匹配」，而真正的错在这里。
const 清登记 = () => {
  const r = spawnSync(VBox, ["list", "hdds"], { encoding: "utf8" });
  for (const 段 of String(r.stdout || "").split(/\n\s*\n/)) {
    const u = /^UUID:\s+(.+)$/m.exec(段);
    const l = /^Location:\s+(.+)$/m.exec(段);
    if (u && l && l[1].trim().toLowerCase() === 盘.toLowerCase()) {
      spawnSync(VBox, ["closemedium", "disk", u[1].trim(), "--delete"], { encoding: "utf8" });
    }
  }
};
// 删旧盘之前先把跑着的机器停掉。
//
// 这一句补的是顺序上的一个洞：run.mjs 自己有收残逻辑，而跑的顺序是先 build —— 于是上一次
// run 中途失败留下的 VM 会握着这块盘的写锁，而下面那条 unlink 会以「另一个程序正在使用
// 此文件」失败。那句话与真正的原因无关，读的人会去查文件系统，而该查的是还在跑的那台
// 虚拟机。杀进程不算收尾，controlvm poweroff 才算。
{
  const 在跑 = spawnSync(VBox, ["list", "runningvms"], { encoding: "utf8" });
  if (String(在跑.stdout || "").includes("Yunooka")) {
    spawnSync(VBox, ["controlvm", "Yunooka", "poweroff"], { encoding: "utf8" });
    spawnSync("node", ["-e", "0"], { timeout: 3000 });
  }
}
清登记();
for (const 旧 of [盘, 盘 + ".vbox"]) if (fs.existsSync(旧)) fs.unlinkSync(旧);
// 固定的盘 UUID。每趟重建都换一个 UUID 会让虚拟机配置里记着的那个过期，startvm 就会
// 抱怨「UUID 与登记里那份不匹配」—— 那不是盘坏了。给它一个固定的，这件事就不存在了；
// 而且「这块盘永远是这一块」也让判据少一个会漂的东西。
const 盘UUID = "1b4e28ba-2fa1-11d2-883f-0016d3cca427";
const 转 = spawnSync(VBox, ["convertfromraw", 盘像, 盘, "--format", "VDI", "--uuid", 盘UUID], { encoding: "utf8" });
if (转.status !== 0) 失败("convertfromraw 失败：" + String(转.stderr || "").slice(0, 300));
console.log("vdi      " + 盘 + "（" + Math.round(fs.statSync(盘).size / 1024) + " KiB）");
if (海伦参) {
  fs.copyFileSync(海伦参, path.join(建, "hiren.hmtn"));
  console.log("HIREN 包 " + 海伦参 + "（" + 海伦字节.length + " 字节）挂进 docs/hiren.hmtn");
} else {
  try { fs.unlinkSync(path.join(建, "hiren.hmtn")); } catch {}
}

// 造完之后把它交出去。
//
// convertfromraw 把这块盘挂进了 VBox 的登记表，而它一直挂到有人关掉为止 —— 于是紧接着
// 跑的 run 在 storageattach 时说「另一个程序正在使用此文件」，而那句话出现在 build 成功
// 之后，最容易让人以为 build 坏了。这里只关不删：带 --delete 会把刚造出来的盘一起删掉，
// 那是一个更难发现的错（下一次 run 会说「还没有 disk.vdi」）。
spawnSync(VBox, ["closemedium", "disk", 盘], { encoding: "utf8" });

// ---- 四·五、盖一个「这盘是新的」戳 ----
//
// 为什么光有修改时间不够：run 会写盘，所以跑过一次之后 vdi 仍然是新的，而它已经不是
// build 造的那一块了。run.mjs 里那道检查只看得见「vdi 比 disk.img 旧」（一次 build
// 半路停了），看不见「vdi 被上一次运行改过」—— 后者曾经让 save 那条判据红成
// 「要么包没读回那行字，要么目录里查不到 out.txt」，读起来像缺陷，其实是脏盘。
//
// 戳与 vdi 同生：build 写下它，run 在起虚拟机之前删掉它。于是「戳不在」只有一个含义 ——
// 这块盘已经被跑过。它比修改时间可靠，因为 run 不需要在退出时做什么就能让它失效。
fs.writeFileSync(path.join(建, ".fresh"), String(Date.now()));
console.log("");
console.log("下一步：node tools/run.mjs");
