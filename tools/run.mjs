// 把 build/disk.vdi 挂到一台虚拟机上，从它引导，读串口，比对那行字。
//
// 判据走串口而不是屏幕：VBoxManage 能把 COM1 的字节直接写进主机的一个文件，于是
// 「它说得出话吗」变成「文件里有没有那段字节」—— 这件事可以自动比对，而且不依赖
// 截图、OCR 或者人的眼睛。屏幕输出照样留着，用来看，不用来判。
//
// 退出码：0 那行字出现了；1 没出现（引导了，但没说话）；2 这一台做不了。
//
// 用法：node tools/run.mjs
//       node tools/run.mjs --keep        跑完不停机，好让人打开窗口看
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";

// 未捕获的异常必须留下它的出处。
//
// 这一句是补一个教训：某几趟跑完，lуn 日志停在「五行都在」，后面连「落盘」那一行都没有，
// 而终端上只有一句「另一个程序正在使用此文件」。那一句不说是**哪一个**文件、也不说是
// 哪一行在读它 —— 于是每一次都只能猜。堆栈会把这三件事一起说出来。
process.on("uncaughtException", (e) => {
  console.log("[未捕获] " + (e && e.stack ? e.stack : String(e)));
  process.exit(1);
});
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const 建 = path.join(ROOT, "build");
const 盘 = path.join(建, "disk.vdi");
const 串口 = path.join(建, "serial.log");
// 串口插座。用 tcpserver 而不是文件，因为文件那条路是单向的：虚拟机写得出来，
// 主机写不进去。而回显测试与将来的 shell 都要字节能从主机走进去。
const 串口口 = 47111;
const 截屏 = path.join(建, "screen.png");
const 机名 = "Yunooka";
// 三行里前两行必有，第三行视有没有给种子而定 —— 所以这里只查前两行，
// 第三行落在下面三种之一：seed ok、seed bad、seed unreadable。
// 把它写进「必有」会让没有种子的那一趟假红；完全不查又会漏掉读盘失败。
// 必有的五行：两段引导、保护模式、长模式、堆自检。种子那一条视给不给 --seed 而定，
// 所以它单独报（seed ok 带字节数 / seed bad / seed unreadable 三选一），不进成败线。
const 该有 = [
  "Yunooka: boot ok",
  "Yunooka: stage2 ok",
  "Yunooka: protected mode ok",
  "Yunooka: long mode ok",
  "Yunooka: heap ok",
];
// 全程是「都出现才算跑完」的那串，用来决定什么时候停止等待。它比成败线多几样：
// 种子那一行（不带种子时不会出现，所以那种情况靠满时长兜底）、种子的头、第一个函数、
// 第一条指令。
// 「全程」里那一项曾经跟着 --ata 走，因为 ATA 那条测试当时偶发抛异常、默认不跑。
// 后来查清了：根因是长模式下一直开着中断（BIOS 的 PIC 还在送定时器中断，而 IDT 里
// 32 号往后是空的），long_entry 加了一句 cli 就修好了。它已经回到主链上，所以这里
// 也回到无条件。
const 全程 = [
  "Yunooka: boot ok",
  "Yunooka: stage2 ok",
  "Yunooka: seed ok",
  "Yunooka: protected mode ok",
  "Yunooka: long mode ok",
  "Yunooka: heap ok",
  "Yunooka: proc ",
  "Yunooka: ctx ",
  "Yunooka: space ",
  "Yunooka: space parts ",
  "Yunooka: fn ",
  "Yunooka: op ",
  "Yunooka: letters -> ",
  "Yunooka: call -> ",
  "Yunooka: byname first -> ",
  "Yunooka: is_digit('a') -> ",
  "Yunooka: ata ",
  "Yunooka: fs ",
  "Yunooka: open ",
  "Yunooka: open docs/",
  "Yunooka: open docs/sub/",
  // 第二块盘那一格的实际串口行是 shared -> <另一份文件系统里的 hello.txt 内容>；
  // 旧文案（Yunooka: second disk ok）不会出现，收手条件因此以前总等满窗口。
  "Yunooka: shared -> ",
  "Yunooka: wrote -> ",
  "Yunooka: share twice",
  "Yunooka: pci dev ",
  "Yunooka: beta ",
  "Yunooka: read blocked by boundary",
  "Yunooka: secret blocked",
  "Yunooka: pixel ",
  "Yunooka: line ",
  "Yunooka: calc ready",
  "Yunooka: scan eicar -> FOUND",
  "Yunooka: rules eicar.txt = eicar",
  "Yunooka: plot ",
  "Yunooka: index count ",
  "Yunooka: window ",
  "Yunooka: shell> ",
  "Yunooka: repl> ",
  "Yunooka: math> average -> ",
  // 交互式的那两行：客人机先打各自的一句，然后等主机把键送进来。
  "Yunooka: shell ready",
  "Yunooka: repl ready",
  "Yunooka: prog main",
];
const 种子三种 = ["Yunooka: seed ok", "Yunooka: seed bad", "Yunooka: seed unreadable"];
const 留机 = process.argv.includes("--keep");

// 这一趟跑的是哪一种处境。放在这里而不是判据区，因为判据区的前面几条（文件系统的
// 那一条）就要用到它 —— 而 JS 的 const 不提升。
//
// 三种处境的来源：--drop 让盘上少一条（那是 build 的一半），而信箱里有没有补丁由
// 这一侧决定（--drop 有、--drop-nopatch 没有）。两个参数互斥。
const 补丁模式 = process.argv.includes("--drop");
const 无补丁模式 = process.argv.includes("--drop-nopatch");
// --forge：盘上那份改了，而 core.bin 也跟着重算对了 —— 于是 FNV-1a 那一层是绿的。
// 它是 OnlySign 那一条唯一的验红手段：不造这个处境，第二环的判据就与第一环完全重复，
// 而那两环回答的不是同一个问题。
const 伪造模式 = process.argv.includes("--forge");
const 做不了 = (为什么) => {
  console.error("这一台做不了：" + 为什么);
  process.exit(2);
};

// 这一句必须排在 做不了 定义之后：它是 const，读得太早会是 TDZ。写在前面的时候，
// 同时给 --drop 与 --drop-nopatch 并不会打出这句话，而是抛一个 ReferenceError ——
// 一条本来要说明处境的提示，变成了一条看不出处境的错误。
if (补丁模式 && 无补丁模式) 做不了("--drop 与 --drop-nopatch 是两种处境，不能同时给");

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

const VBox = 找VBox();
if (!VBox) 做不了("没有 VirtualBox");
const vbox = (参数, 超时 = 120000) => spawnSync(VBox, 参数, { encoding: "utf8", timeout: 超时 });

// 让虚拟机把日志写到仓库里来。
//
// 默认它写在 VM 自己的目录里，而那个目录不在仓库下 —— 跑完就找不到了，于是「问虚拟机
// 那一侧」这条路一直是空的。同级那一条要问的正是那一侧：一次 keyboardputscancode 在
// 虚拟机内部被当成了什么。
//
// 这两个环境变量在当前这份 VBox 上没有生效 —— 跑完 build/ 里没有 vbox.log。留在这里
// 是因为它们是这条路的标准做法，下一次换版本或者换成 setextradata 时，这里就是起点。
process.env.VBOX_LOG_DEST = path.join(建, "vbox.log");
process.env.VBOX_LOG = "+kbd.e.l+dev_kbd.e.l+dev.e.l";

if (!fs.existsSync(盘)) 做不了("还没有 build/disk.vdi，先跑 node tools/build.mjs");

// disk.vdi 必须比 disk.img 新 —— 否则说明 build 没有成功，而这一趟跑的是上一趟的盘。
//
// 这个坑踩过两次，而两次的症状都不是「build 失败」：build 因为某个数字对不上而拒绝
// 收尾，run 照旧启动，读的是上一次留下的盘。上一次（第 77 轮）是一趟的盘上已经有
// save 写过的东西，于是 run_save_test 走了「第二趟」那个分支，而判据红在写盘 ——
// 一条与该错误毫无关系的判据上。查它花掉的时间比加这一句多得多。
//
// 比的就是两个文件的修改时间。build 每次先删再重建 vdi，所以正常情形下它一定更新；
// 而它比 disk.img 旧的时候，只可能是那一次 build 半路停了。
{
  const 像 = path.join(建, "disk.img");
  if (fs.existsSync(像)) {
    const 盘时 = fs.statSync(盘).mtimeMs;
    const 像时 = fs.statSync(像).mtimeMs;
    if (盘时 < 像时)
      做不了("disk.vdi 比 disk.img 旧 —— 上一次 build 没有成功，而这一趟会读到上一趟留下"
        + "的盘。先跑 node tools/build.mjs，并看它的退出码");
  }
}

// 而「比 disk.img 新」只挡得住一次半路停掉的 build，挡不住「这块盘被跑过」。
//
// run 会写盘：save 那一条把目录页与数据页写回去，而第二趟启动正是靠这一点验持久化。
// 所以跑过一次之后 vdi 仍然是新的，可它已经不是 build 造的那一块了。那种盘上
// docs/inner.txt 已经存在，于是 run_save_test 走「第二趟」那个分支、打 save survived
// 而不是 save，而判据报红在写盘上 —— 一条与「没先 build」毫无关系的判据。
//
// 戳的定义在 build.mjs 那边：build 写它，这里删它。删在起虚拟机之前，因为一起机就可能
// 写盘；于是只要 run 跑起来了，下一次都必须重新 build。这里比「退出时清干净」严格，
// 而严格是对的 —— 半路崩掉的 run 同样写过盘。
{
  const 戳 = path.join(建, ".fresh");
  if (!fs.existsSync(戳))
    做不了("这块盘已经被上一次运行改过（build/.fresh 不在）—— save 那一条判据要求盘是"
      + "新的。先跑 node tools/build.mjs");
  fs.unlinkSync(戳);
}

// ---- 一、机器：没有就建，有就复用 ----
const 册 = vbox(["list", "vms"]);
if (册.status !== 0) 做不了("VBoxManage list vms 跑不动");
let 有这台 = String(册.stdout || "").includes('"' + 机名 + '"');

// 磁盘控制器必须是 IDE（PIIX4），不能是 AHCI。
//
// 长模式下的读盘走的是 ATA PIO 的 0x1F0 那一组端口，而那组端口属于 IDE 兼容模式；
// AHCI 控制器不映射它们，read 0x1F7 会一直返回 0xFF —— 状态位看着永远「忙」，
// 于是等待循环转到超时，而串口上只留下一句没头没尾的 ata start。
//
// 控制器一换，机器没法就地改，所以旧的直接删了重建。
if (有这台) {
  const 描述 = String(vbox(["showvminfo", 机名, "--machinereadable"]).stdout || "");
  if (!/^storagecontrollername0="IDE"$/m.test(描述)) {
    console.log("控制器不是 IDE，删了重建：" + 机名);
    // 先把它自己的日志捞出来，再删。
//
// 这是「问虚拟机那一侧」一直问不到的原因：VM 建在默认机器目录里（不是 build/），而下面
// 那一句 --delete 会把整个目录连 VBox.log 一起删掉。日志每一趟都写了，只是从来没被留下。
// CfgFile 指着那块 .vbox，日志就住在它旁边。
const 机器信息 = vbox(["showvminfo", 机名, "--machinereadable"]);
const 配文件 = /CfgFile="([^"]+)"/.exec(String(机器信息.stdout || ""));
const 候选 = [];
if (配文件) 候选.push(path.dirname(配文件[1]));
// 默认机器目录是 VBoxManage list systemproperties 里那一行给出来的；第一版只试了 CfgFile，
// 而它没匹配上（输出里那一段的转义与想象的不同），于是日志仍然没留下。
候选.push(path.join(process.env.USERPROFILE || "", "VirtualBox VMs", 机名, "Logs"));
for (const 目 of 候选) {
  try { fs.copyFileSync(path.join(目, "VBox.log"), path.join(建, "vbox.log")); break; } catch { }
}
vbox(["unregistervm", 机名, "--delete"]);
    有这台 = false;
  }
}

const 态 = () => {
  const r = vbox(["showvminfo", 机名, "--machinereadable"]);
  const m = /^VMState="(.*)"$/m.exec(String(r.stdout || ""));
  return m ? m[1] : "";
};

if (有这台 && 态() !== "poweroff" && 态() !== "aborted") {
  vbox(["controlvm", 机名, "poweroff"]);
  // 等它真的停，不然下面的 modifyvm 会撞上锁
  for (let i = 0; i < 20 && 态() !== "poweroff"; i++) {
    spawnSync("node", ["-e", "0"], { timeout: 500 });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  }
}

if (!有这台) {
  const 建机 = vbox(["createvm", "--name", 机名, "--ostype", "Other_64", "--register"]);
  if (建机.status !== 0) 做不了("建机器失败：" + String(建机.stderr || "").slice(0, 200));
  vbox(["storagectl", 机名, "--name", "IDE", "--add", "ide", "--controller", "PIIX4", "--portcount", "2"]);
  vbox(["storageattach", 机名, "--storagectl", "IDE", "--port", "0", "--device", "0", "--type", "hdd", "--medium", 盘]);
} else {
  const 卸 = vbox(["storageattach", 机名, "--storagectl", "IDE", "--port", "0", "--device", "0", "--medium", "none"]);
  const 挂 = vbox(["storageattach", 机名, "--storagectl", "IDE", "--port", "0", "--device", "0", "--type", "hdd", "--medium", 盘]);
  // 挂载失败要说出来。以前这里不看返回值，于是问题拖到 startvm 才以另一个面目出现
  // （「UUID 不匹配」），而真正的错在更早的地方。
  if (挂.status !== 0 && !String(挂.stderr || "").includes("already"))
    做不了("挂盘失败：" + String(挂.stderr || "").trim().slice(0, 200));
}

// ---- 二、配置：512 MiB 的机器，串口写进文件 ----
// 32 MiB 是 VirtualBox 允许的最小内存，也曾是这台机器的全部：当年只需要把一条指令
// 走完，内存小反而好，逼着每加一样东西先算清要多少。真实 self 源把这条框顶破了 ——
// wide.hmoca（4,724 字节）与 lex.hmoca（16,964 字节）都在 30 MiB 的堆墙撞 heap full，
// chain 树（lex + trees + chain，三份源码；2027-01-02 真源升到 stmt 四份前）又在 120 MiB
// 的墙撞 heap full at 0x78009A0。
// 所以机器抬到 512 MiB，alloc64 的墙也一起抬到 504 MiB（stage2 的 0x1F800000）。
// 关于双向：查完了，结论与原来的猜测不同。tcpserver 后端下主机连得上，但客人机一个
// 字节也送不出来 —— 六十秒仍是 running、仍是零字节；摘掉 uart_init 一样，把握手整个
// 摘掉也一样，连引导扇区那句 boot ok 都出不来。所以问题不在时序，在客人机的串口
// port I/O 在这条后端上出不去。uart_init 加上它还让客人机三重故障（VINF_EM_TRIPLE_FAULT）。
// pipe 的两条语法在 7.2 上都不通。这四条记录抄在 boot/stage2.asm 的串口一节里，
// 因为它们是客户机代码的约束，而不只是这一个脚本的用法。
// 文件模式因此不是权宜之计，而是这条通道现在唯一能用的形态：它单向，但可靠。
for (const 旧 of [串口]) if (fs.existsSync(旧)) fs.unlinkSync(旧);
vbox(["modifyvm", 机名, "--memory", "512", "--cpus", "1", "--firmware", "bios",
  "--boot1", "disk", "--boot2", "none", "--boot3", "none", "--boot4", "none",
  "--audio", "none", "--usb", "off",
  // 网卡：82540EM（Intel E1000）走 MMIO，NAT 不需要额外配置。
  // 换成有网卡之后要做的第一件不是协议，是 PCI 枚举 —— 「有一块网卡」这件事
  // 由它自己的 vendor/device 两个数说出来，而那一步不需要任何协议。
  "--nic1", "nat", "--nictype1", "82540EM", "--cableconnected1", "on",
  "--uart1", "0x3F8", "4", "--uartmode1", "file", 串口]);

// ---- 二·五、信箱 ----
//
// 一块裸盘：主机的普通文件就是它的全部内容，所以写它就是改客人机能读到的输入。
// 这是 input-mailbox 那一条的落地 —— 串口只能往外说，往里送走这。
//
// 布局：扇区 0 是头，魔数八字节、版本 u16、留白 u16、码元数 u32、序列号 u32，
// 内容从第 32 字节起按 UTF-16 码元摆。主人机两侧只共享这一份约定，而它只写在两处：
// 这里，与 stage2 的 mbox_magic。
//
// 盘要先存在。它是一次性造的（createmedium 会注册一个 UUID，重建会让登记里那份失效），
// 所以这里只在缺的时候造，造完就一直改内容。
const 信箱 = path.join(建, "mailbox.raw");
if (!fs.existsSync(信箱)) {
  const 造 = vbox(["createmedium", "disk", "--filename", 信箱, "--size", "1",
    "--format", "RAW", "--variant", "Fixed"]);
  if (造.status !== 0) 做不了("信箱盘造不出来：" + String(造.stderr || "").slice(0, 200));
}
// 挂到 primary slave。BIOS 那边它就成了盘号 0x81，stage2 按这个号读第一扇区。
//
// 条件要看「值是不是 none」，不是「键在不在」：showvminfo 对空槽位也输出
// IDE-0-1="none"，所以只测键名会永远认为已经挂好 —— 而 attach 因此一次也没跑过。
// 这个错很安静：盘造出来了、文件也在、就是没接到机器上。
const 机器信息 = String(vbox(["showvminfo", 机名, "--machinereadable"]).stdout || "");
const 信槽 = /"IDE-0-1"="([^"]*)"/.exec(机器信息);
if (!信槽 || 信槽[1] === "none") {
  const 挂 = vbox(["storageattach", 机名, "--storagectl", "IDE", "--port", "0", "--device", "1",
    "--type", "hdd", "--medium", 信箱, "--mtype", "normal"]);
  if (挂.status !== 0) 做不了("信箱挂不上去：" + String(挂.stderr || "").slice(0, 200));
}
// 这一趟放在信箱里的那一行。它与盘上 cmd.txt 里的那一行是同一个词 —— 先用同一个词
// 对照，两处结果一样，才说明「输入是从信箱来的」这件事没有别的东西在替它干活。
//
// 格式与 cmd.txt 一致：ASCII 字节，一行一个换行。不按 UTF-16 是因为 shell 的比较
// 那一步按字节比，两处的形状一样，run_shell 就只需要在「来源」上分叉。
const 信内容 = "echo hello world\n";
const 信字节 = Buffer.from(信内容, "latin1");
const 信格 = Buffer.alloc(512);
信格.write("YUNOMBX\0", 0, "latin1");
信格.writeUInt16LE(1, 8);           // 版本
信格.writeUInt16LE(0, 10);          // 留白：对齐用。曾经借它当 ATA 的开关，现在不用了
信格.writeUInt32LE(信字节.length, 12);
信格.writeUInt32LE(1, 16);          // 序列号：每改一次加一，将来客人机靠它认新
信字节.copy(信格, 32);

// 补丁包：信箱的第 1 到第 3 个扇区。补完界面唯一的修补来源，而宿主是唯一写得了它的
// 一侧 —— 客人机只读，这本身就是那一块的一半证据。
//
// --drop 那一趟里 build 已经把被落下的那一份装成 YUNOPAT 写在 build/patch-drop.bin
// （内容与清单里算哈希用的是同一份字节）；这一趟只负责搬上信箱。
//
// --drop-nopatch 那一趟把它清成零。「没有补丁」必须由盘上真的没有字节来说 ——
// 由一个变量记着的话，判据验的就是那个变量，而不是这条通道。
const 补丁路径 = path.join(建, "patch-drop.bin");
const 不给补丁 = process.argv.includes("--drop-nopatch");
const 补丁 = (!不给补丁 && fs.existsSync(补丁路径)) ? fs.readFileSync(补丁路径) : Buffer.alloc(0);
const 补丁区 = Buffer.alloc(3 * 512);
if (补丁.length > 补丁区.length)
  做不了("补丁包 " + 补丁.length + " 字节，超过信箱给它的三个扇区（1536）");
补丁.copy(补丁区, 0);

// 第 4 个扇区：运行时队列。它不在启动时读的那四个扇区里（第 0 到第 3：头与补丁包），
// 所以客人机只能通过 ata_read 在运行时读到它 —— 而那一读就是这一格的判据。
//
// 序列号 2：启动时读到的第 0 个扇区里是 1，于是第一次轮询认它是新的；认过之后基准变成 2，
// 同一条消息不会被读成两条。
//
// 这一格为什么不是「宿主在运行中写」：实测 VBox 在客户机运行时独占锁着盘文件，宿主
// open r+ 直接 EBUSY。所以这一格证明的是「运行时读盘」与「序列号消费」，而「随时可写」
// 要另一条通道 —— 那条路与盘无关，它是网络或共享目录，是另一格。
const 实时格 = Buffer.alloc(512);
实时格.write("YUNOMBX\0", 0, "latin1");
实时格.writeUInt16LE(1, 8);           // 版本
实时格.writeUInt16LE(0x4d, 10);       // 键码：右方向键的第二个字节
实时格.writeUInt32LE(0, 12);          // 码元数：这一格没有文本内容
实时格.writeUInt32LE(2, 16);          // 序列号

// 第 5 个扇区：队列的第二条。同级那一格要两条路各送一次，而第二次必须来自盘上 ——
// 所以它需要自己那一条消息（序列号 3，比第一条新）。队头由客人机那一侧安排：
// 第一趟摆到空扇区、第二趟摆回这里，于是「哪一趟由谁来送」是安排的，不是碰出来的。
const 同级格 = Buffer.alloc(512);
同级格.write("YUNOMBX\0", 0, "latin1");
同级格.writeUInt16LE(1, 8);
同级格.writeUInt16LE(0x4d, 10);
同级格.writeUInt32LE(0, 12);
同级格.writeUInt32LE(3, 16);

const 信fd = fs.openSync(信箱, "r+");
try {
  fs.writeSync(信fd, 信格, 0, 512, 0);
  fs.writeSync(信fd, 补丁区, 0, 补丁区.length, 512);
  fs.writeSync(信fd, 实时格, 0, 512, 2048);
  fs.writeSync(信fd, 同级格, 0, 512, 2560);
  // 队列尾巴显式清掉。信箱盘是持久的（存在就不再重建），所以某一趟多写过的消息会留在
  // 盘上，而下一趟的 ready 看不见它 —— 症状是 mbox new=4 与 new=5 凭空出现，而那条
  // 移窗判据的读数因此被推远、正则找不到。踩过一次：加了两条消息试单元，回滚代码之后
  // 盘上那两条还在。
  fs.writeSync(信fd, Buffer.alloc(2048), 0, 2048, 3072);
} finally {
  fs.closeSync(信fd);
}

// ---- 二·六、β 盘 ----
//
// 第二块盘：同一套文件系统格式，但自己的超块、自己的根目录、自己的文件。
// 盘符 α 与 β 的分别就是「读哪一块盘」，不是「读哪一种格式」—— 格式一样、代码一样，
// 变的只是 fs_base 与 fs_start 这两个数，而那两个数由盘符决定。
//
// 布局与主盘同形，只是从第 0 个扇区起：超块 0、根目录 1、数据 2。
// 它挂在 secondary master（IDE 的 port 1 device 0），BIOS 那边就是盘号 0x82。
const 二盘 = path.join(建, "disk2.raw");
if (!fs.existsSync(二盘)) {
  const 造 = vbox(["createmedium", "disk", "--filename", 二盘, "--size", "1",
    "--format", "RAW", "--variant", "Fixed"]);
  if (造.status !== 0) 做不了("β 盘造不出来：" + String(造.stderr || "").slice(0, 200));
}
const 机器信息2 = String(vbox(["showvminfo", 机名, "--machinereadable"]).stdout || "");
const 二槽 = /"IDE-1-0"="([^"]*)"/.exec(机器信息2);
if (!二槽 || 二槽[1] === "none") {
  const 挂 = vbox(["storageattach", 机名, "--storagectl", "IDE", "--port", "1", "--device", "0",
    "--type", "hdd", "--medium", 二盘, "--mtype", "normal"]);
  if (挂.status !== 0) 做不了("β 盘挂不上去：" + String(挂.stderr || "").slice(0, 200));
}
const 二内容 = Buffer.from("Yunooka second disk ok\n", "utf8");
// 第二个文件故意不共享。判据要能把「同一家」与「共享过」两件事分开 ——
// 只有一个文件的话，一颗不管共享位的实现也能全过。
const 二秘密 = Buffer.from("Yunooka secret\n", "utf8");
const 二超 = Buffer.alloc(512);
二超.write("YUNOFS", 0, "latin1");
二超.writeUInt16LE(1, 6);               // 版本
二超.writeUInt32LE(2048, 8);            // 1 MB，2048 个扇区
二超.writeUInt32LE(1, 12);              // 根目录第 1 号扇区
二超.writeUInt32LE(1, 16);              // 根目录占一个扇区
二超.writeUInt32LE(2, 20);              // 数据从第 2 号扇区起
二超.writeUInt32LE(2045, 24);           // 空闲扇区数（凑个数，这一版不写盘）
// 偏移 28：家。这里故意与主盘不同 —— 家庭组的「边界」要能被看见，就必须有一块
// 不同的盘来做对照；两块盘同号时，「比较过」与「根本没比较」在串口上一样。
二超.writeUInt32LE(0x11111111, 28);
const 二根 = Buffer.alloc(512);
{
  const 写一条 = (位, 名字, 类型, 起, 长) => {
    二根.writeUInt16LE(名字.length, 位); 位 += 2;
    for (const 字 of 名字) { 二根.writeUInt16LE(字.charCodeAt(0), 位); 位 += 2; }
    二根.writeUInt8(类型, 位); 位 += 1;
    二根.writeUInt32LE(起, 位); 位 += 4;
    二根.writeUInt32LE(长, 位); 位 += 4;
    return 位;
  };
  let 位 = 0;
  位 = 写一条(位, "hello.txt", 0, 2, 二内容.length);
  写一条(位, "secret.txt", 0, 3, 二秘密.length);
}
const 二fd = fs.openSync(二盘, "r+");
try {
  fs.writeSync(二fd, 二超, 0, 512, 0);
  fs.writeSync(二fd, 二根, 0, 512, 512);
  fs.writeSync(二fd, 二内容, 0, 二内容.length, 1024);
  fs.writeSync(二fd, 二秘密, 0, 二秘密.length, 1536);
} finally {
  fs.closeSync(二fd);
}

// ---- 二·七、SATA（AHCI）----
//
// 盘健康那一条要一条不是 0x1F* 的通道，而控制器与盘都是配置：控制器是 storagectl，
// 盘是一块 1 MB 的 RAW。两样都只在缺的时候造与挂 —— 造盘会注册一个 UUID，重建会让
// 登记里那份失效（信箱那块踩过一次）。
//
// 这一块与别的挂载有一处不同：SATA 的槽位名是 SATA-0-0，而控制器本身也要先存在。
// 所以顺序是「控制器、再盘」，中间重新读一次机器信息 —— 用加控制器之前读到的那份
// 去找 SATA-0-0，会永远找不着，而症状是「挂不上」而不是「控制器没加」。
//
// 盘挂 port 0，引导链完全不经过它：引导盘还在 IDE 上。所以这一块的失败不该影响
// 任何别的判据，只是 AHCI 那几行会变成 none。
const 阿希 = path.join(建, "ahci.raw");
if (!fs.existsSync(阿希)) {
  const 造 = vbox(["createmedium", "disk", "--filename", 阿希, "--size", "1",
    "--format", "RAW", "--variant", "Fixed"]);
  if (造.status !== 0) 做不了("AHCI 盘造不出来：" + String(造.stderr || "").slice(0, 200));
}
const 机器信息3 = String(vbox(["showvminfo", 机名, "--machinereadable"]).stdout || "");
// 键名不带引号（storagecontrollername1="SATA"），而槽位名带（"SATA-0-0"=...）——
// 这两处的形状不一样，第一次写成带引号的版本，于是它认为控制器不存在、又去加一次，
// 而 VBox 拒绝重名的控制器，整个 run 在准备阶段就退出了（退出码 2）。
if (!/storagecontrollername\d+="SATA"/.test(机器信息3)) {
  const 加 = vbox(["storagectl", 机名, "--name", "SATA", "--add", "sata",
    "--controller", "IntelAhci", "--portcount", "2", "--bootable", "off"]);
  if (加.status !== 0) 做不了("SATA 控制器加不上：" + String(加.stderr || "").slice(0, 200));
}
const 机器信息4 = String(vbox(["showvminfo", 机名, "--machinereadable"]).stdout || "");
const 阿槽 = /"SATA-0-0"="([^"]*)"/.exec(机器信息4);
if (!阿槽 || 阿槽[1] === "none") {
  const 挂 = vbox(["storageattach", 机名, "--storagectl", "SATA", "--port", "0", "--device", "0",
    "--type", "hdd", "--medium", 阿希, "--mtype", "normal"]);
  if (挂.status !== 0) 做不了("AHCI 盘挂不上去：" + String(挂.stderr || "").slice(0, 200));
}

// ---- 二·八、NVMe ----
//
// 盘健康那条路最后走的是这里。AHCI 的控制器还挂着，只是它的 port 侧对 OS 不报设备
// （六个 PxSSTS 全零，见 design/AHCI.txt）；而 NVMe 这个控制器是活的：Identify
// Controller 答了型号、Identify Namespace 答了容量。
//
// 先说芯片组。这一条与别的配置不一样：ich9 是为了 AHCI 那次实验改的，而 AHCI 后来判死
// 了 —— 可 NVMe 的 MMIO 只在 ich9 上解码。piix3 上它的 BAR0 报 0xF0808000，而那个地址
// 读回来是零；同一个 2 MB 页在 piix3 上还能读出 0x18920F（那是未分配内存的残留，
// 不是设备）。所以一个为了 A 做的改动，最后 B 需要它。
// 「手动改在 VM 上的东西会丢」这件事这一轮已经付过一次学费，所以它写在这里。
const 机器信息7 = String(vbox(["showvminfo", 机名, "--machinereadable"]).stdout || "");
if (!/chipset="ich9"/.test(机器信息7)) {
  const 换芯 = vbox(["modifyvm", 机名, "--chipset", "ich9"]);
  if (换芯.status !== 0) 做不了("芯片组改不到 ich9：" + String(换芯.stderr || "").slice(0, 200));
}

// 盘的大小是一个数，两处用它、语义不同：
//   这里 —— 我给 VBox 的配置，造盘时 --size 就是这个；
//   判据那边 —— 我认为这块盘应当有多大。
// 而盘自己报的块数是第三个来源。三个对上才算数，而「盘报的对不对」只有第三个能回答。
const NVMe盘大小 = 2 * 1024 * 1024;
const NVMe盘 = path.join(建, "nvme.raw");
if (!fs.existsSync(NVMe盘)) {
  const 造 = vbox(["createmedium", "disk", "--filename", NVMe盘, "--size",
    String(NVMe盘大小 / 1024 / 1024), "--format", "RAW", "--variant", "Fixed"]);
  if (造.status !== 0) 做不了("NVMe 盘造不出来：" + String(造.stderr || "").slice(0, 200));
}
const 机器信息5 = String(vbox(["showvminfo", 机名, "--machinereadable"]).stdout || "");
if (!/storagecontrollername\d+="NVME"/.test(机器信息5)) {
  const 加 = vbox(["storagectl", 机名, "--name", "NVME", "--add", "pcie",
    "--controller", "NVMe", "--portcount", "1"]);
  if (加.status !== 0) 做不了("NVMe 控制器加不上：" + String(加.stderr || "").slice(0, 200));
}
const 机器信息6 = String(vbox(["showvminfo", 机名, "--machinereadable"]).stdout || "");
const 奈槽 = /"NVME-0-0"="([^"]*)"/.exec(机器信息6);
if (!奈槽 || 奈槽[1] === "none") {
  const 挂 = vbox(["storageattach", 机名, "--storagectl", "NVME", "--port", "0", "--device", "0",
    "--type", "hdd", "--medium", NVMe盘]);
  if (挂.status !== 0) 做不了("NVMe 盘挂不上去：" + String(挂.stderr || "").slice(0, 200));
}

// ---- 三、跑 ----
const 起 = vbox(["startvm", 机名, "--type", "headless"]);
if (起.status !== 0) 做不了("起不来：" + String(起.stderr || "").slice(0, 200));

// 等串口文件里出现那些行，最多二十秒。同时按阶段送两次键。
//
// 键盘那一步（run_key_poll）只抓一个字节，所以反复送同一个 F 的扫描码 —— 送多次的
// 代价是多几个字节，猜一次的代价是偶尔「没收到」，而后者看起来和「键盘不通」一样。
// 一旦那一行出现就停手：再送下去会落在后面交互式那一行里，被它当成真的按了 f。
//
// 交互式那两行都要的是握手，不是猜：客人机先打 shell ready 或 repl ready，这里看到
// 之后才把那一行送进去。两条路各说一句，因为主机分不清「现在轮到谁等键」。
//
// 送那一行用 keyboardputstring。两件事是实测出来的：它送的是集 1 的扫描码（用集 2 的
// 表去读，回显会是 c3：0x21 被当成 c、0x26 被当成 3），所以客人机的表也统一到集 1；
// 而测试键不能用 f —— run_key_poll 用 keyboardputscancode 21 按下过 f 却从没放开，
// VBox 认为它一直按着，于是 keyboardputstring "f" 不产生新的按下（送 gfiles 得到
// giles，丢的永远是 f）。换成 x（0x2D）之后就通了。
//
// 送一行的办法：一个字符一次，最后补一个回车。
//
// 一次送整行时 8042 的缓冲装不下，头一个会被挤掉（回送 files 得到 iles）。逐字符、
// 每个之间留六十毫秒就好了。回车单独用 keyboardputscancode 送按下码 0x1C。
const 睡 = (毫秒) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 毫秒);
const 送码 = (码) => { vbox(["controlvm", 机名, "keyboardputscancode", 码]); 睡(40); };
const 送一行 = (文字) => {
  for (const 字 of 文字) {
    // 字母数字走 putstring；符号要自己按 Shift。
    // 实测：送「1+1=x」回显成「11」—— 数字到了，而 + 与 = 都丢了。
    // 集 1 里 = 是 0x0D，+ 是 Shift(0x2A) 加 0x0D。
    //
    // 而且四个码不能一次送：那样整个序列会被挤掉（与「整行一次送丢头一个」同族）。
    // 一个码一次，中间留四十毫秒，8042 才跟得上。
    if (字 === "+") { 送码("2a"); 送码("0d"); 送码("8d"); 送码("aa"); }
    else if (字 === "=") { 送码("0d"); 送码("8d"); }
    else { vbox(["controlvm", 机名, "keyboardputstring", 字]); 睡(60); }
  }
  睡(100);
  // 回车也要送放开码（集 1：按下 1C、放开 9C）。只送按下时 8042 认为回车一直按着，
  // 重复码会追到下一条命令里 —— 症状是第二条命令收到一个空行。
  vbox(["controlvm", 机名, "keyboardputscancode", "1c", "9c"]);
};
let 读到 = "";
let 送过整行 = false;
// 那个 x 最多送三十次，而且每三轮才送一次（约四百五十毫秒）。
//
// 上限与节流都是量出来的：以前这里每轮判断一次「有没有 key 行」，而它拿的是上一轮的串口
// 快照，于是送出去的那一次还没被看见、下一轮又送一次 —— 实测积到十五个 x。它们没被当场
// 的等待吃掉，就顺着输入流进了 shell，于是「1+1」变成「xxxxxxx1+1」，算出 0。
// 一个条件用旧快照判断，就会在一次真实动作上重复执行很多次。
//
// 只送三次也不行：那样在客人机还没开始等之前就用完了次数，key 行一次都不出现（实测）。
// 所以节流比设上限更对 —— 间隔要长过「客人机读一次、打一行、宿主再轮询到」的时间，
// 而四百五十毫秒是那个时间的几倍。
let 键送过 = 0;
let 送过名字 = false;
let 送过算式 = false;
let 送过移窗 = false;
let 送过再移 = false;
let 送过事件 = false;
let 送过拒 = false;
let 送过再拒 = false;
let 送过未绑 = false;
let 送过信 = false;
let 送过同级 = false;
let 送过焦点 = false;
let 送过hiren键 = false;
// 六十秒。移窗那一条排在 prog 那一串测试的末尾（progtwo 之后），而前三条握手在它前面
// 就走完了 —— 二十秒不够它跑到，而二十秒之后循环已经退出，送键这一步就永远不会发生。
// 收手的条件里带着「移窗也跑完了」，所以正常情况下这个上限用不满。
  // 自举种子在 YNOK 里编一棵真实 self 树（compile → lex/body/f64/compile-number/compile-builtins，
  // f64 再引 wide，十份源码）要跑一阵子：YNOK 上实测约 135 秒（桌面种子 5.0 秒），第一趟给到
  // 1800 秒 —— 这个上限是兜底；收手条件等最后一行 base exit 7，正常约 140 秒就会继续。
  for (let i = 0; i < 12000; i++) {
  睡(150);
  // 先把串口读一遍，再判断。这一句的位置是这一格修的那处：以前它在键盘那一段之后，
  // 于是「有没有 key 行」看的永远是上一轮的快照，送键这一步就被重复执行到快照追上为止。
  if (fs.existsSync(串口)) {
    读到 = fs.readFileSync(串口, "utf8");
  }
  if (!送过整行) {
    if (键送过 < 1 && 读到.includes("Yunooka: key ready")) {
      // 按下与放开要成对送。只送按下码的话 VBox 认为那个键一直按着，它的重复码会漏进
      // 下一条正在等键的窗口 —— 已实测：算数那一条收到的是「x1+1」，于是 1+1 算出 0。
      // 这跟当初把测试键从 f 换成 x 是同一个坑：换了键，没换「不放开」这件事。
      // 放开码是按下码或上 0x80，0x2D 的放开码是 0xAD。
      vbox(["controlvm", 机名, "keyboardputscancode", "2d", "ad"]);
      键送过 += 1;
    }
  }
  if (fs.existsSync(串口)) {
    读到 = fs.readFileSync(串口, "utf8");
    if (!送过整行 && 读到.includes("Yunooka: shell ready")) {
      送一行("files");
      送过整行 = true;
    }
    // 第二条要靠第二条握手：repl 在 shell 之后才开始等键，所以它自己说一句 repl ready。
    if (!送过名字 && 读到.includes("Yunooka: repl ready")) {
      送一行("letters");
      送过名字 = true;
    }
    // 第三条要靠第三条握手：算数那一行也在等键。
    // 只送「1+1」不送「=x」：实测符号后面跟一个字母时那个字母到不了客人机
    //（回显是「1+1=」而 x 丢了），原因没查清。算的那半不依赖它，所以先钉住算。
    if (!送过算式 && 读到.includes("Yunooka: calc ready")) {
      送一行("1+1");
      送过算式 = true;
    }
    // 移窗那一条要两次按键，两次都靠握手：客人机报一句「轮到按键了」，这里才送。
    // 右方向键是扩展码 —— 前缀 E0 与方向字节要成对送，放开码（E0 CD）也一样。只送按下码
    // 的话 VBox 认为它一直按着，重复码会追到下一次等键的窗口里；当初把测试键从 f 换成 x，
    // 就是同一个坑（那时连「不放开」这件事一起换了）。
    if (送过整行 && !送过移窗 && 读到.includes("Yunooka: move ready")) {
      vbox(["controlvm", 机名, "keyboardputscancode", "e0", "4d"]);
      睡(120);
      vbox(["controlvm", 机名, "keyboardputscancode", "e0", "cd"]);
      送过移窗 = true;
    }
    if (送过移窗 && !送过再移 && 读到.includes("Yunooka: move again")) {
      vbox(["controlvm", 机名, "keyboardputscancode", "e0", "4d"]);
      睡(120);
      vbox(["controlvm", 机名, "keyboardputscancode", "e0", "cd"]);
      送过再移 = true;
    }
    // 事件行那一格也要一次按键，而它排在这两次之后 —— 条件里带上「前两次已经送过」，
    // 于是三次按键的顺序与客人机那三次等待的顺序一致。
    if (送过再移 && !送过事件 && 读到.includes("Yunooka: event ready")) {
      vbox(["controlvm", 机名, "keyboardputscancode", "e0", "4d"]);
      睡(120);
      vbox(["controlvm", 机名, "keyboardputscancode", "e0", "cd"]);
      送过事件 = true;
    }
    // 未登记被拒那一格要两次按键：第一次的源在清单里（放行），第二次的源不在
    // （挡下）。两次送的是同一个右键，所以两次的负载相同 —— 那一格要证的正是
    // 「同一个东西、两个源、两种待遇」，键换成两个的话这个对照就散了一半。
    if (送过事件 && !送过拒 && 读到.includes("Yunooka: reject ready")) {
      vbox(["controlvm", 机名, "keyboardputscancode", "e0", "4d"]);
      睡(120);
      vbox(["controlvm", 机名, "keyboardputscancode", "e0", "cd"]);
      送过拒 = true;
    }
    if (送过拒 && !送过再拒 && 读到.includes("Yunooka: reject again")) {
      vbox(["controlvm", 机名, "keyboardputscancode", "e0", "4d"]);
      睡(120);
      vbox(["controlvm", 机名, "keyboardputscancode", "e0", "cd"]);
      送过再拒 = true;
    }
    // HIREN 的键盘行：主机看到 ready 才送 hi 回车。这是又一条从扫描码到一行文本的路，
    // 那行再被转成 UTF-16 交给 MY_LineAt。
    if (!送过hiren键 && 读到.includes("Yunooka: hiren kbd ready")) {
      送一行("hi");
      送过hiren键 = true;
    }
    // 未绑定那一格再来一次按键，而它用的是同一个源 id：源 2 上一趟没登记、这一趟登记了
    // 却没有主人。同一个身份、两种状态 —— 所以两次送同一个键是对的，那让串口上那两行
    // 只差理由一格。
    if (送过再拒 && !送过未绑 && 读到.includes("Yunooka: unbound ready")) {
      vbox(["controlvm", 机名, "keyboardputscancode", "e0", "4d"]);
      睡(120);
      vbox(["controlvm", 机名, "keyboardputscancode", "e0", "cd"]);
      送过未绑 = true;
    }
    // 信箱握手在固件链上排在未绑定之前，所以这里不能等「未绑定已经送过」才认它；
    // 否则 same ready 出现时 送过信 仍是假，宿主就不会给同级第一趟送键。
    if (!送过信 && 读到.includes("Yunooka: mbox ready")) {
      // 这一处原本要在这里写盘 —— 而它做不到。实测：VBox 在客户机运行时独占锁着盘文件，
      // 宿主 open r+ 直接 EBUSY。所以这一格改成「启动前沿序放一条、运行时读它」：
      // 内容由下面那段（虚拟机起来之前）写进第 4 个扇区，而读取发生在运行时的空转里。
      送过信 = true;
    }
    // 同级那一格的第一趟要键盘的键，第二趟要盘上的键（它自己换队头）。所以这里只送一次。
    //
    // 同级重挂主链之后，这一支继续使用；它把「宿主什么时候送、花了多久、返回什么」写进
    // 日志 —— 实测四十五毫秒加一百七十五毫秒，两次都返回 0、没有错误。挂起时最缺的正是
    // 这一类数，删掉这一支等于把那几个数重新变成要用的时候才去测。
    if (送过信 && !送过同级 && 读到.includes("Yunooka: same ready")) {
      if (!读到.includes("Yunooka: same b")) {
        const 起 = Date.now();
        // 这里试过 E0 74（set 2 的右方向键）：ps2c 里那一行 translation on 让人怀疑
        // keyboardputscancode 收的是 set 2。读数没有变，所以那条怀疑否掉了 —— 它收的是
        // set 1，而翻译那一层不是这个症状的原因。
        const r1 = vbox(["controlvm", 机名, "keyboardputscancode", "e0", "4d"]);
        const 中 = Date.now();
        睡(120);
        const r2 = vbox(["controlvm", 机名, "keyboardputscancode", "e0", "cd"]);
        const 末 = Date.now();
        console.log("[宿主] same 送回程 " + (中 - 起) + " + " + (末 - 中) + " ms"
          + " status=" + r1.status + "/" + r2.status
          + " err=" + (r1.error ? r1.error.message : "none")
          + " say=" + String(r1.stdout || "").trim().slice(0, 80)
          + "|" + String(r1.stderr || "").trim().slice(0, 80));
      }
      送过同级 = true;
    }
    // 每源一个焦点：源 1 的键盘键由宿主在这里送；源 5 的信箱键由盘上的第 5 个扇区驱动。
    // 如果 focus px 已经出现，说明这一格早就走完了（同一轮快照里可能同时看见两个握手），
    // 就只置位、不再补送一个键。
    if (送过同级 && !送过焦点 && 读到.includes("Yunooka: focus ready")) {
      if (!读到.includes("Yunooka: focus px")) {
        vbox(["controlvm", 机名, "keyboardputscancode", "e0", "4d"]);
        睡(120);
        vbox(["controlvm", 机名, "keyboardputscancode", "e0", "cd"]);
      }
      送过焦点 = true;
    }
    const 步数 = (读到.match(/Yunooka: op /g) || []).length;
    const 结果数 = (读到.match(/Yunooka: fn116 -> /g) || []).length;
    const 按名数 = (读到.match(/Yunooka: byname/g) || []).length;
    // 收手的条件里要有「交互那两行也走完了」：只等 ready 会在这儿就断电，而键刚送出去、
    // 客人机还没处理。那样看到的是一行 ready 加一条空白 —— 与「键没送到」一模一样。
    const 交互完 = /Yunooka: shell ready[\s\S]*?Yunooka: shell> files/.test(读到)
      && /Yunooka: repl ready[\s\S]*?Yunooka: repl-live> letters/.test(读到)
      && /Yunooka: calc ready[\s\S]*?=2\.000000/.test(读到)
      // move 那一格：progmove 前缀与 move ready 在同一行（progmove 后面没有数，见
      // stage2.asm），数字在 move again 之后（第二趟中间还可能隔着 wait timeout 行），
      // 而且两趟的值不同（第一趟 1F 0 1F；第二趟 0 1F 1F）。所以只要求三组十六位
      // 十六进制。旧正则按旧文案找 progmove [0-9A-F]，永远匹配不上，会让第一趟白等满窗口。
      && /Yunooka: progmove[\s\S]*?Yunooka: move ready[\s\S]*?Yunooka: move again[\s\S]*?[0-9A-F]{16} [0-9A-F]{16} [0-9A-F]{16}/.test(读到)
      && /Yunooka: event src=\d+/.test(读到)
      && /Yunooka: reject again[\s\S]*?Yunooka: input src=2 rejected=unregistered/.test(读到)
      && /Yunooka: unbound ready[\s\S]*?Yunooka: input src=2 rejected=unbound/.test(读到)
      && /Yunooka: project 3 accepted src=13/.test(读到)
      && /Yunooka: project 4 trusted[\s\S]*?Yunooka: project 4 unadmitted[\s\S]*?Yunooka: project 4 accepted src=14/.test(读到)
      && /Yunooka: project 5 revoked[\s\S]*?Yunooka: input src=15 rejected=revoked/.test(读到)
      && /Yunooka: admit sig ok=1 bad=0/.test(读到)
      && /Yunooka: disguise sig=8 name=1 untrusted/.test(读到)
      && /Yunooka: disguise sig=8 name=1 untrusted[\s\S]*?Yunooka: register denied/.test(读到)
      && /Yunooka: nolock ok/.test(读到)
      && /Yunooka: mbox ready[\s\S]*?Yunooka: event src=5 kind=key/.test(读到)
      && /Yunooka: focus ready[\s\S]*?Yunooka: focus px/.test(读到)
      && (!fs.existsSync(path.join(建, "hiren.hmtn"))
        || (/Yunooka: hiren kbd end[\s\S]*?Yunooka: lycoris admit end/.test(读到)
          && /Yunooka: lycoris sig ok=4 digest=2 cross=2 sigbad=3/.test(读到)));
    // 最后一行是基础库的退出（base exit 7 之后机器停机）：等它出现才收手，前面的回收、
    // 目录满、陷阱与基础退才都进了这一份快照。以前靠 全程 里一条不出现的旧文案兜底地
    // 等满窗口，文案改对之后要把真正的收尾写进条件，否则会在 lycoris admit end 处断早。
    const 收尾完 = /^Yunooka: base exit 7\s*$/m.test(读到);
    if (交互完 && 全程.every((s) => 读到.includes(s)) && 步数 >= 4 && 结果数 >= 2 && 按名数 >= 2 && 收尾完) break;
  }
}

vbox(["controlvm", 机名, "screenshotpng", 截屏]);

// ---- 四、报 ----
const 缺 = 该有.filter((s) => !读到.includes(s));
// 三条分配地址。分配器给了什么是这一块砖的主要内容，而它只有地址能证明：
// 第一条必须是起点 0x400000，每条末位是 0（按 16 对齐），并且逐块递增。
const 地址批 = [...读到.matchAll(/Yunooka: alloc ([0-9A-F]{16})/g)].map((m) => m[1]);
const 首块对 = 地址批[0] === "0000000000400000";
const 都对齐 = 地址批.length > 0 && 地址批.every((a) => a.endsWith("0"));
const 递升 = 地址批.every((a, i) => i === 0 || Number.parseInt(a, 16) > Number.parseInt(地址批[i - 1], 16));
const 分配成 = 地址批.length === 3 && 首块对 && 都对齐 && 递升;
// 第三行不是必有的：没有种子的那一趟，第二段会说 seed bad 或者 seed unreadable。
// 所以这里只把「它说了哪一种」报出来，不把它算进成败 —— 成败由前两行决定。
const 种子行 = 种子三种.find((s) => 读到.includes(s)) || "(没有第三行)";
const 种子意 = {
  "Yunooka: seed ok": "读到种子，魔数 HMYRB 对",
  "Yunooka: seed bad": "读到了，但前五字节不是 HMYRB",
  "Yunooka: seed unreadable": "第 3 个扇区读不出来",
};
console.log("");
console.log("机器      " + 机名 + "（512 MiB，BIOS 引导，串口写文件）");
console.log("串口读到  " + (读到 ? JSON.stringify(读到.replace(/\r/g, "\\r").replace(/\n/g, "\\n")) : "(空)"));
console.log("种子那一行 " + 种子行 + " —— " + (种子意[种子行] || "第三行没出现"));
// 种子的头是它在 64 位下读出来的东西：版本与函数数。这两样只有真读懂格式才报得出，
// 而且能与真实种子核对 —— 这一份是版本 1、199 个函数。
const 头行 = /Yunooka: seed v(\d+) (\d+)/.exec(读到);
console.log("种子的头  " + (头行 ? "版本 " + 头行[1] + "，" + 头行[2] + " 个函数" : "(没读出来)"));
// 第一个函数与它的第一条指令。这两样只有把格式读到函数表才报得出，而操作码的名字
// 由下面这张表翻 —— 表照抄 HMYR 的 src/code-file.mjs，抄在这里是有意的：判据要
// 独立于被验的那一侧，两边对不上时红的是 Yunooka 而不是那张表。
const 操作码表 = [
  "加", "赋值", "布尔", "调内置", "调函数", "常量", "除", "等", "字段", "大等",
  "全域取", "大", "索引", "跳", "假跳", "假跳留", "真跳", "真跳留", "小等",
  "取", "小", "余", "乘", "不等", "负", "非", "弃", "记录", "返回", "存",
  "减", "组", "调方法", "全域存",
];
const 函数行 = /Yunooka: fn (\S+) params (\d+) slots (\d+) instrs (\d+)/.exec(读到);
// 指令流是四条一组：正则抓全部，因为「只读第一条」与「走完整个指令流」在第一条上
// 看起来一模一样，而在第四条的缺席上一眼就能分开。
const 操作码行集 = [...读到.matchAll(/Yunooka: op (\d+)/g)].map((m) => Number(m[1]));
const 操作码名集 = 操作码行集.map((n) => 操作码表[n] || null);
// 求值那一条：letters 交出来的应当是一个 53 字符的串（26 小写 + 26 大写 + 一个下划线）。
// 这个数是能从那一侧独立算出来的，所以它验的是「真的执行了」，而不是「打了一行字」。
const 结果行 = /Yunooka: letters -> (\w+)(?: (\d+))?/.exec(读到);
// 条件跳转那两行：一个参数真、一个参数假，同一个函数应当交出两个不同的数。
// 这两行合起来才说明「跳转按条件走」—— 只验一个的话，一个永远不跳的解释器也能过。
const 跳转结果 = [...读到.matchAll(/Yunooka: fn116 -> (\d+)/g)].map((m) => m[1]);
const 跳转成 = 跳转结果.length === 2 && 跳转结果[0] === "2147483648" && 跳转结果[1] === "0";
// 调用那一块：新种子（73058）去重后 块长 只有一个定义（偏移 50053），返回 256。
// 旧种子两个定义那份的 512 读数随去重一起退役（HMYR 提交 18b6a45）。
const 调用行 = /Yunooka: call -> (\d+)/.exec(读到);
const 调用成 = 调用行 !== null && 调用行[1] === "256";
// 按名字找：块长 在新种子里只有一个定义，走完整张表与第一个就停都给 256。
// 旧种子曾用两个定义（256 与 512）区分两种查找语义；去重后两行同值，仍在验找到与调得动。
const 按名行 = /Yunooka: byname -> (\d+)/.exec(读到);
const 先手行 = /Yunooka: byname first -> (\d+)/.exec(读到);
const 按名成 = 按名行 !== null && 按名行[1] === "256"
  && 先手行 !== null && 先手行[1] === "256";
// 第一条真的跑起来的程序：is_digit。它要参数落槽（is_digit 一参、in_set 三参）、
// 调函数、调内置 len、索引、等（串按内容比）、加、大等，以及 in_set 那条十轮的
// 尾递归 —— 少一样就给不出答案。两个答案都要对：只验一个的话，一个永远返回 true
// 的实现照样能过。
const 数字行 = /Yunooka: is_digit\('7'\) -> (true|false)/.exec(读到);
const 字母行 = /Yunooka: is_digit\('a'\) -> (true|false)/.exec(读到);
const 数字成 = 数字行 !== null && 数字行[1] === "true"
  && 字母行 !== null && 字母行[1] === "false";
// 长模式下的读盘：ATA PIO 读 LBA 33，与 BIOS 已经读到 0x20000 的那 512 字节逐字节比。
// 两条完全不同的路给出同样的字节才说明这一段对 —— 「读出来了」本身说明不了什么，
// 读错一个扇区也会读出一个结果。
const ata行 = /Yunooka: ata (same 512|differ at \d+|read failed)/.exec(读到);
const ata成 = ata行 !== null && ata行[1] === "same 512";
// 连着读八次：按块加载的前提是「ATA 能反复读」。
//
// 这一条与上一条不同：上一条证明「一次读得对」，这一条证明「连着读得对」。而 ata_read
// 自己那一版注释写着虚拟机的 IDE 在连续调用的第三、第四次上会偶发地不理人 —— 所以
// 一次成功不算数。八次全对才说明那一路在循环里可用，而「按块加载」正是建立在那个
// 循环上的。
const ata多行 = /Yunooka: ata multi (\d+)/.exec(读到);
const ata多成 = ata多行 !== null && ata多行[1] === "8";
// 信箱：第二块盘、扇区 0、八个字节的魔数。三种读数分开，因为它们指向三种坏法 ——
// 没挂上或盘号不对是 no mailbox，挂上了但主机没写是 mailbox bad，只有 ok 才说明
// 「主机用普通文件写进去的那一行，客人机在读盘时认出来了」。
const 信行 = /Yunooka: (mailbox ok|mailbox bad|no mailbox)/.exec(读到);
const 信成 = 信行 !== null && 信行[1] === "mailbox ok";
// 光认出魔数还不够：那句话要真的被当成 shell 的输入。两行读数配合才说得出这件事 ——
// 只打 files 的答案，看不出它是信箱里的还是盘上的（盘上 cmd.txt 那份也是 files）。
// 上一趟红就是靠这一条：把信箱里的词换成 list，读到 shell> list 与 unknown command，
// 列目录的答案同时消失 —— 那才证明输入真的来自信箱。
const 源行 = /Yunooka: input from (mailbox|cmd\.txt)/.exec(读到);
const 源成 = 源行 !== null && 源行[1] === "mailbox";
// IDT：故意跑一条未定义指令（ud2），异常号要打出来是 6，而且处理器不能返回。
// 三件事都验：表装上了（idt ok），它真的被用上了（exception 6），处理器没有假装无事
// 发生（handler returned 不出现）—— 最后这一条是前提式的：没有 trap test 就算红，
// 否则「没出现」会被一个根本跑不到的路径白送。
const idt行 = /Yunooka: idt ok/.test(读到);
const 陷行 = /Yunooka: exception (\d+)/.exec(读到);
const 陷成 = idt行
  && 读到.includes("Yunooka: trap test")
  && 陷行 !== null && 陷行[1] === "6"
  && !读到.includes("Yunooka: handler returned");
// 键盘：主机每轮送一次 set 2 的 F 按下码（0x2B），客人机轮询 0x64 与 0x60 收到它。
// 判据要那个字节本身，不是「有没有收到」—— 收到的码若不对，说明端口读在别处，而
// 「收到一个数」这件事仍然成立，两者要分得开。
const 键行 = /Yunooka: key ([0-9A-F]+)|Yunooka: (no key)/.exec(读到);
// 集 1 的 x 是 0x2D。测试键不用 f：run_key_poll 用 keyboardputscancode 按下过 f 却
// 从没放开，VBox 会认为它一直按着，于是后面 keyboardputstring "f" 不产生新的按下 ——
// 而那条路正是要送 files 的。
const 键成 = 键行 !== null && 键行[1] === "000000000000002D";
// 交互式的那一行：客人机先说 shell ready，主机看到之后才把 files 加回车送进去。
// 判据要三件事连成一条链：ready 出现过、提示符与那一行接在它后面、目录真的列出来。
// 只查「有 hello.txt」会被前面从信箱读的那一次占便宜 —— 那一行也是 files。
const 活行 = (补丁模式
  // 补丁那一趟：修好的 hello.txt 排在目录末尾，所以列出来的第一个名字是 docs。
  // 这里要证明的仍是「ready 之后那一行被认出来、并且整份目录被列出来」，
  // 只是形状换了 —— 顺序从来不是语义，名字才是。
  ? /Yunooka: shell ready[\s\S]*?Yunooka: shell> files[\s\S]*?docs cmd\.txt/
  : /Yunooka: shell ready[\s\S]*?Yunooka: shell> files[\s\S]*?hello\.txt docs/).exec(读到);
const 活成 = 活行 !== null;
// repl 的交互那一半：输入一个名字，运行时求它的值。
// letters 是种子里第一个函数，返回一个 53 字符的串 —— 那个 53 不是打出来的常量，
// 是 exec 真的跑了它才有的。与盘上那份 repl.txt 的 512 区分开：一个是事先写好的名字，
// 一个是运行时打进去的名字。
const 求值活行 = /Yunooka: repl ready[\s\S]*?Yunooka: repl-live> letters[\s\S]*?string 53/.exec(读到);
const 求值活成 = 求值活行 !== null;
// 盘上的程序包：userland 的第一件 —— 一个程序从盘上的哪一份字节开始跑。
// 判据是那个 7：它只存在于 prog.hmtn 的那两条指令里，别处没有，所以「读到了 7」
// 就等于「那个包被读进来、入口被找到、指令流被跑过」。
const 程行 = /Yunooka: prog main -> (\d+)/.exec(读到);
const 程成 = 程行 !== null && 程行[1] === "7";

// 解释器真的能算。
//
// 上面那条 prog main -> 7 是常量返回：它证明包里的字节被读到了、函数被找到了、返回值
// 交出来了，但它证明不了「解释器会算」—— 一个只会返回常量的实现同样能过那一关。
//
// 这一条要的是 40 + 2 得 42，而 42 在这个仓库里没有别处出现过：它不可能来自宿主里写死
// 的数，只能来自包里的那两条常量与一次 add。
const 求和行 = /Yunooka: prog sum -> (\d+)/.exec(读到);
const 求和成 = 求和行 !== null && 求和行[1] === "42";

// 一个包问一份文件多大：slurp 读进来，len 量出来。
//
// 前几条都不要这个数 —— 执行、算术、把内容打出去，三样都能在不知道大小的情况下做到。
// 而编译器知道不了：它读源文件之前得先知道读进来多少。
//
// 判据是 24，也就是 docs/sub/deep.txt 的字节数。它在这一趟里的来历只有一条：包里的
// slurp 读到了那份文件、len 量到了它。宿主没有把这个数交给包。
const 尺行 = /Yunooka: prog size -> (\d+)/.exec(读到);
const 尺成 = 尺行 !== null && 尺行[1] === "24";

// 目录写满：该拒绝，而拒绝不许吃掉邻居。
//
// 三条一起算：成功数加拒绝数等于四十（少一条就是「既没成也没拒」）、拒绝真的来了
// （四十次全成说明上界没生效），以及邻居还在 —— 第三半在串口里是另一行
// （dirfull ate docs），它一旦出现，上面那个正则就匹配不到，于是这一条红。
// 一个判据覆盖两半，因为它们坏在一起才算说清：写满了，而写满没有伤到别人。
// 包往文件系统里放东西，再自己读回来。
//
// 判据两半，缺一不可：包读回来的那一行字出现在串口上（写进去的字节被读回来了），
// 以及宿主独立查到的目录条目带着一个非零扇区（目录里真的有那一条）。
// 只验第一半的话，一个「写进自己的缓冲、再从缓冲读回来」的实现照样过。
const 存行 = /Yunooka: save docs\/inner\.txt ([0-9A-F]+) (\d+)/.exec(读到);
// 长度钉 6 而不是「非零」：包写了两遍同一个名字，第二遍是 "second"。
// 若覆盖变成「又建了一条」，目录里会有两条同名，而 fs_lookup 取第一条 —— 于是这里量到的
// 还是第一遍的 28 字节。那个错与「写对了」在别处看不出区别，只在这个数上分得开。
const 存成 = 存行 !== null && !/^0+$/.test(存行[1]) && 存行[2] === "6"
  && 读到.includes("Yunooka wrote from a package");
// 包问「这一层有什么」。
//
// docs 里四份，名字之间一个空格、末尾也一个：
//   note.txt（8）sub（3）myon.hmtn（9）inner.txt（9），每份一个空格 -> 8+1+3+1+9+1+9+1 = 33
//
// 四份而不是三份，是因为这一条排在 run_save_test 之后 —— 那时 save 已经往 docs 里
// 写了一份 inner.txt。判据的数要与它跑的那一刻一致；上一版写 23，是 save 之前的样子。
// 那个错本身也有用：它证明 list 真的在看当时的目录，而不是背下来的清单。
//
// 钉长度而不是条数，是因为长度同时管住了顺序与分隔符；只数条数的话，
// 四份名字拼反了、或者少一个空格，都照样过。
const hiren挂 = fs.existsSync(path.join(建, "hiren.hmtn"));
const 列行2 = /Yunooka: prog list -> (\d+)/.exec(读到);
const 列成2 = 列行2 !== null && Number(列行2[1]) === (hiren挂 ? 44 : 33);

// 时钟在走。
//
// 位置很靠前（堆自检之后、种子之前），因为它要说的事与种子无关：这台机器有没有
// 「现在过去了多久」。它以前没有 —— 等键的预算数的是循环次数，而同一个数字在两台
// 机器上是不同的墙钟时长，下级那一条「同级」判据就卡在这里。
//
// 数字本身不可钉：rdtsc 的频率是宿主的，同一个四千轮循环在一台机器上可能读出几千个
// 计数，在另一台是几万。所以判据钉的不是值，是三件事：这行在、数是正的、而且它没有
// 大到不像计数。第三条不是形式主义 —— 若高半截拼错了，读出来会是一个巨大的数，而
// 「巨大」这一条恰好是「拼错」与「时钟走得快」之间唯一还看得见的区别。
const 钟行 = /Yunooka: clock ticks=(\d+)/.exec(读到);
const 钟成 = 钟行 !== null
  && Number(钟行[1]) > 0
  && Number(钟行[1]) < 1e12;

// 每秒多少个计数。这一条钉的是区间，不是值：宿主的核频不同，同一个虚拟机在另一台机器上
// 读出来的数会差几倍，所以下限与上限只能按「没有一个桌面 CPU 会跑到这个区间之外」来定 ——
// 半个 GHz 到二十个 GHz。区间宽不是偷懒，是因为这一层唯一要它做的是换算：有了它，超时
// 打印的那个计数才变成一段时间，而「一段时间」正是上一格缺的那一件。
//
// 它同时也是 RTC 那条路的判据：秒字段没有在变（或者等不到第五次变化），这一行就不会
// 出现，判据红。而那种红与时钟无关，它说的是这台机器上 CMOS 的那个字节不按秒跳。
const 率行 = /Yunooka: clock rate=(\d+)/.exec(读到);
const 率成 = 率行 !== null
  && Number(率行[1]) > 5e8
  && Number(率行[1]) < 2e10;

// 删除准备好了，但还没成功过一次 —— 所以判据不挂在链上。
//
// 试了两轮：第一轮红在「盘不干净」（那是 build 失败而 run 跑了旧 vdi，现在有守卫了），
// 第二轮红在 prog remove -> 33，也就是 docs 里那四条还在。
//
// 两条已经修好的：fs_delete 那个全局标签原先插在 exec 内部，把它后面所有 .op_* 变成
// 了自己的局部标签；op_remove 拼父路径用的是 rsi，而 fs_load 会把它改成算出来的地址。
//
// 下一轮从这里接：先给 remove 打一行「它返回了什么」，再决定是查 fs_delete 的匹配还是
// 查那条紧凑化。判据已经写在这里过两次，形状是清楚的：24。
// 根目录满了之后，docs 仍然写得进去。
//
// 上一轮修的那个 bug 是「目录条目区没有边界，写越界吃掉了隔壁目录」。修法是给写到
// 目录自己的页之外就拒绝。而这一条验的是那条修法的另一面：拒绝只该发生在满的那一个
// 目录上，不该是一个全局状态。
// 包删掉一份文件，再数一数那一层。
//
// 23 = note.txt(8) + 空格(1) + sub(3) + 空格(1) + myon.hmtn(9) + 空格(1)。
// 钉长度而不是条数，因为它同时管住顺序与分隔符；而它比「三条」多管一件事 ——
// 若删除只把名字弄没而把链切断，list 会数到第一条就停，那个数会是 9。
const 删行 = /Yunooka: prog remove -> (\d+)/.exec(读到);
const 删成 = 删行 !== null && Number(删行[1]) === (hiren挂 ? 34 : 23);
const 晚行 = /Yunooka: dirfull docs ok ([0-9A-F]+) (\d+)/.exec(读到);
const 晚成 = 晚行 !== null && !/^0+$/.test(晚行[1]) && Number(晚行[2]) > 0;
const 满行 = /Yunooka: dirfull wrote (\d+) refused (\d+)/.exec(读到);
const 满成 = 满行 !== null
  && Number(满行[1]) + Number(满行[2]) >= 40
  && Number(满行[2]) > 0;

// 一个包画一个窗口。
//
// 三个采样点各在一个区里：标题栏 0x1C、内容区 0x0F、底色 0x1F。三层矩形按顺序落下，
// 后画的盖住先画的 —— 所以这一条同时证明三件事：三个矩形都真的画了、顺序对、而且
// 偏移对（错一格就会读到相邻那一层的颜色）。
//
// 它比 rect 那条强：rect 只画一个矩形，一个「永远画同一个矩形」的实现也能过。而这里
// 三个不同的矩形落在三个不同的位置，颜色还得各不相同。
const 窗口行 = /^Yunooka: win px ([0-9A-F]{16}) ([0-9A-F]{16}) ([0-9A-F]{16})$/m.exec(读到);
const 窗口成 = 窗口行 !== null
  && 窗口行[1] === "000000000000001C"
  && 窗口行[2] === "000000000000000F"
  && 窗口行[3] === "000000000000001F";
// 文件系统：超级块的版本、根目录扇区号、以及第一个条目的名字。名字是 build 按
// design/FS.txt 放进去的，所以这一条验的是「读得懂那份布局」，不是「读出了一行字」：
// 版本号与扇区号都来自超级块自己，而名字来自目录条目的 UTF-16 码元。
const fs行 = /Yunooka: fs ok v(\d+) root (\d+) first (\S+)/.exec(读到);
// 第一条名字是盘上布局的证据。补丁那一趟是例外：修好的 hello.txt 由 fs_write_file
// 追加到目录末尾，于是第一条成了 docs —— 那是「追加」这个动作的产物，不是布局错了。
// 所以补丁模式只要求版本与根目录号（两者都来自超块，与修补无关），名字那一半交给
// 「壳」那一行按「三个名字都在」来验。
const fs头成 = fs行 !== null && fs行[1] === "1" && fs行[2] === "1025";
const fs成 = fs头成 && fs行[3] === "hello.txt";
// 按路径打开：认盘符、跳过 α:/、在根目录里按名字找、把内容读出来。判据是内容本身 ——
// 这四环里任何一环错，读到的都不会是那二十二个字节。
const 打开行 = /Yunooka: open (\S+) -> (.+)/.exec(读到);
const 打开成 = 打开行 !== null && 打开行[1] === "hello.txt"
  && 打开行[2].trim() === "Yunooka filesystem ok";
// 两层：docs 目录里的 note.txt。这一条要的东西比上一条多一层 —— 先拿到目录的扇区，
// 再在那个扇区里找下一个名字。一层与两层在代码上看起来一样，只有真的走两次才分得开。
const 深行 = /Yunooka: open docs\/note\.txt -> (.+)/.exec(读到);
const 深成 = 深行 !== null && 深行[1].trim() === "Yunooka subdirectory ok";
// 三层那一行才是「路径被解析」的判据。两层在旧的写法里也能过 —— 那时是两个手写的
// 段名各占一个变量，三层就要再加一个。现在按斜杠切段，深度只是循环多转一圈。
const 更行 = /Yunooka: open docs\/sub\/deep\.txt -> (.+)/.exec(读到);
const 更成 = 更行 !== null && 更行[1].trim() === "Yunooka three levels ok";
// 第二块盘：同一个名字、同一段查找代码，读的却是另一块盘上的另一份字节。
// 判据必须是那段内容本身 —— 「打开成功了」两行都有，只有内容分得开盘。
// 「两块盘」这件事现在由「共享之后读得到 β 的内容」来证明：同一个名字 hello.txt，
// 主盘读到的是 filesystem ok，β 盘读到的是 second disk ok。
// 原来有一条专门验它的 run_fs_open4，加了边界之后它必然被挡住 —— 而挡住是对的。
const 二集 = [...读到.matchAll(/Yunooka: shared -> (.+)/g)].map((m) => m[1].trim());
const 二成 = 二集.length === 1 && 二集[0] === "Yunooka second disk ok";
// 边界真的有约束力：三次读数各分得开一种坏法。
//   家不同时读不到（不然边界是装饰）／同一家共享过的读到（不然它挡住自家人）
//   ／同一家没共享的读不到（不然共享位是装饰）。
// 第三行最要紧：一颗「只要同一家就放行」的实现，前两行都对。
const 阻成 = /Yunooka: read blocked by boundary/.test(读到);
const 秘成 = /Yunooka: secret blocked/.test(读到);
const 门成 = 阻成 && 二成 && 秘成;
// 像素层：往帧缓冲写两个已知字节、再读回来比。串口这一行只证明「能写能读」——
// 「屏幕上真的有」是截图那件事，而它是给人看的证据，不作自动判据（这台机器 headless，
// 屏幕上有没有东西，串口说不了话）。
const 像行 = /Yunooka: pixel ([0-9A-F]+) ([0-9A-F]+)/.exec(读到);
const 像成 = 像行 !== null && 像行[1] === "000000000000002F"
  && 像行[2] === "000000000000001C";
// 画线：一条从 (0,0) 到 (319,199) 的对角线，读回线上的两个点。两点都是线的颜色才说明
// 「这条线上真的有像素」—— 而那正是 Bresenham 与「按 x 采样」分得开的地方。
const 线行 = /Yunooka: line ([0-9A-F]+) ([0-9A-F]+)/.exec(读到);
const 线成 = 线行 !== null && 线行[1] === "000000000000002F"
  && 线行[2] === "000000000000002F";
// 会算数：送「1+1」进去，等它打出 2.000000。那个 2 不是常量，是 calc_expr 走完两级
// 求值的结果 —— 少一样（解析、加法、打印）都给不出来。名字那半（=x）还没通，见下面那一行注释。
const 算行 = /Yunooka: calc ready[\s\S]*?=([0-9.]+)/.exec(读到);
const 算成 = 算行 !== null && 算行[1] === "2.000000";
// 签名匹配：一条规则、两个文件。两条判据都要 —— 一个永远报 FOUND 的实现过第一条，
// 一个永远报 clean 的过第二条，只有两条一起才分得开口。
const 扫行 = /Yunooka: scan eicar -> FOUND/.test(读到);
const 净行 = /Yunooka: scan clean -> clean/.test(读到);
const 扫成 = 扫行 && 净行;
// 规则从盘上读：换掉那个文件行为就跟着变，所以这条与上面那条分得开 ——
// 上面证明「子串搜索认得这 68 字节」，这条证明「规则是数据」。
const 规行 = /Yunooka: rules eicar\.txt = eicar/.test(读到);
const 规净 = /Yunooka: rules clean\.txt = none/.test(读到);
const 规成 = 规行 && 规净;
// 绘图：盘上一行表达式 → 320 个采样点 → 屏幕。判据是读回曲线上两个已知位置的点，
// 而那两个位置由表达式自己算出来（f(0)=0 在 (0,100)，f(160)=25.6 在 (160,74)），
// 不是挑了两个看起来对的坐标。截图那层仍然留给人。
const 图行 = /Yunooka: plot ([0-9A-F]+) ([0-9A-F]+)/.exec(读到);
const 图成 = 图行 !== null && 图行[1] === "000000000000002F"
  && 图行[2] === "000000000000002F";
// KID 索引：三条判据，而第一条缺不得 —— 一颗「其实什么也没建、每次都现找」的实现
// 也能过后两条。条目数不写死成 11：盘上每加一个文件它就变，而那时红的理由与索引无关。
const 索数 = /Yunooka: index count ([0-9A-F]+)/.exec(读到);
const 索查 = /Yunooka: index hello\.txt -> ([0-9A-F]+)/.exec(读到);
const 索空 = /Yunooka: index nosuch\.txt -> ([0-9A-F]+)/.exec(读到);
// 索查 那一格正常启动时钉住 0x404（盘上那份布局的第一个数据扇区）—— 它证明索引与
// 目录读的是同一个数。补丁那一趟不能钉：修好的 hello.txt 落在新分配的扇区上，
// 钉住旧号就等于要求「它别修」。那一趟只要求「查得到、且不是一个零地址」，
// 而「两条路算出同一个数」仍由下面详情那一块的 cross same 负责。
//
// 这个数跟着布局走：根目录从一格涨到两格那天，docs 与数据区各后移一格，0x403 变 0x404。
const 索成 = 索数 !== null && !/^0+$/.test(索数[1])
  && 索查 !== null && !/^0+$/.test(索查[1])
  && (补丁模式 || 索查[1].endsWith("404"))
  && 索空 !== null && /^0+$/.test(索空[1]);
// 此电脑的窗口骨架：四个位置各一种颜色。四个都要 —— 一颗只清屏不画的实现过不了前三，
// 一颗整屏填满的过不了最后一行。规划在 design/KOHANE.txt。
const 窗行 = /Yunooka: window ([0-9A-F]+) ([0-9A-F]+) ([0-9A-F]+) ([0-9A-F]+)/.exec(读到);
const 窗成 = 窗行 !== null
  && 窗行[1].endsWith("2F") && 窗行[2].endsWith("1C")
  && 窗行[3].endsWith("28") && 窗行[4].endsWith("0F");
// 进一个盘：列它根目录的条目，每项报名字、类型、字节数、共享位。
// 四条判据，各自卡住一类能蒙过去的实现 ——
//   一、甲盘的行数等于索引数出的条目数。这是两段**独立步进**的代码（索引自己走一遍、
//      列表自己走一遍）的交叉核对，少走一条就不等。所以它不是「同一条路径自我确认」。
//   二、两块盘上各有一个 hello.txt，而它们的大小与共享位都不同。一个「只列主盘、
//      再把结果抄一遍」的实现会让两边一模一样，于是这一条红。
//   三、docs 是目录、0 字节、带共享位 —— 类型列与共享位在同一行上各有各的值。
//      一个把类型列丢掉的实现，会让 docs 与一个空文件长得一样。
//   四、secret.txt 不共享。一个「共享位一律打 1」的实现过不了这一条。
const 甲条 = [...读到.matchAll(/^La (.+)$/gm)].map((m) => m[1].trim());
const 乙条 = [...读到.matchAll(/^Lb (.+)$/gm)].map((m) => m[1].trim());
const 甲数 = 甲条.length;
const 乙数 = 乙条.length;
const 甲耳 = /^La hello\.txt f (\d+) (\d)$/m.exec(读到);
const 乙耳 = /^Lb hello\.txt f (\d+) (\d)$/m.exec(读到);
const 列数成 = 索数 !== null && 甲数 === Number("0x" + 索数[1]);
const 列同物 = 甲耳 !== null && 乙耳 !== null
  && 甲耳[1] !== 乙耳[1] && 甲耳[2] !== 乙耳[2];
const 列类型 = /^La docs d 0 1$/m.test(读到);
const 列独享 = /^Lb secret\.txt f 15 0$/m.test(读到);
const 列成 = 列数成 && 列同物 && 列类型 && 列独享 && 乙数 === 2;

// 盘自己报的名字。这一条判据的原话在 design/KOHANE.txt 第五层：
// 「型号那几个字符是盘自己报的，不是代码里写死的」。
//
// 所以判据不只是「读到了非空的串」—— 那一条一颗打印固定字符串的实现也能过。
// 这里多查一件事：第二段的源里不许出现那个型号。型号是 NVMe 控制器报的，
// 它出现在代码里就只可能是有人抄了进去，而那样这一条判据就什么也证明不了。
// 序列号同理，而它还要与型号不同：两个字段来自 Identify 那一页的两个位置，
// 一个实现对了两处，才说明它真的把那一页读进来了。
const 模行 = /Yunooka: nvme model (.+)/.exec(读到);
const 序行 = /Yunooka: nvme serial (.+)/.exec(读到);
const 型号 = 模行 !== null ? 模行[1].trim() : "";
const 序号 = 序行 !== null ? 序行[1].trim() : "";
const 段源 = fs.readFileSync(path.join("boot", "stage2.asm"), "utf8");
const 写死了 = 型号.length > 0 && 段源.includes(型号);
const 健成 = 型号.length >= 8 && 序号.length >= 4
  && 型号 !== 序号 && !写死了;

// 命名空间有多大。这一条判据的力气全在「两个独立来源对上」——
// 一边是 Identify Namespace 那一页报的逻辑块数（盘自己说的），
// 另一边是造这块盘时给的 --size 2（这个脚本自己给的）。
// 两边算出同一个字节数，才说明那一页真的从盘里读进来了；
// 而一个把「4096」写死的实现，会在有人把盘改成 3 MB 的那一天红。
const 空了 = /Yunooka: nvme ns (\d+) (\d+)/.exec(读到);
const 块数 = 空了 !== null ? Number(空了[1]) : 0;
const 块位 = 空了 !== null ? Number(空了[2]) : 0;
const 量成 = 块数 > 0 && 块位 >= 9 && 块位 <= 16
  && 块数 * Math.pow(2, 块位) === NVMe盘大小;

// 能力位：还是 Identify Controller 那一页，只是另外四段。
//
// 这一条要分开的是「读了那一页」与「读了同一块缓冲区被别的命令盖过之后的样子」。
// 最尖的一处是 nn：Get Log Page 那一页只有 512 字节，而 offset 516 落在页外，
// 所以那段代码要是搬到了 Get Log Page 之后，读到的会是缓冲区原有的零，nn 立刻变 0。
// 而 nn 同时还有一个独立来源可以对着看 —— 造盘时只挂了一个命名空间，
// 而控制器说它有几个，是盘自己报的。两个来源对上，才不是「某处写死了一个 1」。
//
// lpa 是一个字节、vwc 是一位：它们越界就说明偏移算错了，而不是盘报了怪值。
// 顺序是第三条：caps 必须出现在 ns 之后、smstat 之前，那是「在覆盖之前读」在串口上
// 留下的痕迹，而它一个字都不依赖那些值本身是什么。
//
// 不查 oacs 与 lpa 的具体值：位图取决于这个控制器实现了哪些可选命令，而 VBox 报的是
// 全零。写死一个期望值会在换盘那天因为一个正确的原因红，而那种红已经出现过好几回。
const 力行 = /^Yunooka: nvme caps ([0-9A-F]{16}) lpa (\d+) nn (\d+) vwc (\d)$/m.exec(读到);
const 力成 = (() => {
  if (力行 === null) return false;
  const 序前 = 读到.search(/^Yunooka: nvme ns \d+ \d+$/m);
  const 序后 = 读到.search(/^Yunooka: nvme smstat \d+$/m);
  return Number(力行[3]) === 1
    && Number(力行[2]) < 256
    && Number(力行[4]) <= 1
    && 序前 >= 0 && 序后 >= 0
    && 序前 < 力行.index && 力行.index < 序后;
})();

// 盘的空间里那个 gap 的三段分解自洽。这一条把「gap 有个数」升级成「gap 说得清它是怎么
// 来的」：三段（lead 是文件系统之前那一段、super 是超块自己那格、rest 是目录与对齐的
// 余量）相加必须正好等于同一块盘报出的 gap。
//
// gap 本身一个数都不写死：它随盘上的文件数变，写死一个期望值迟早会因为一个正确的原因
// 红，而这台机器上那种红已经出现过好几回。写死的只有两条与布局有关的事实 —— α 的文件
// 系统从 1024 号扇区起，β 从 0 号起 —— 而那是 build.mjs 造盘时定下的，属于「可以说死」
// 的那一类。
//
// 三段与 gap 来自同一次运行，所以对不上就是分解算错了；而那时 gap 看着仍然是对的，
// 这也正是不能让「gap 有个数」代替这一步的原因。
const 空间段成 = (() => {
  const 段们 = [...读到.matchAll(
    /Yunooka: space parts ([AB])\r?\nYunooka: space lead (\d+)\r?\nYunooka: space super (\d+)\r?\nYunooka: space rest (\d+)/g,
  )];
  const 隙们 = [...读到.matchAll(/Yunooka: space gap (\d+)/g)].map((m) => Number(m[1]));
  if (段们.length !== 2 || 隙们.length !== 2) return false;
  const 版 = 段们.map((m) => m[1]).join("");
  const 和 = 段们.map((m) => Number(m[2]) + Number(m[3]) + Number(m[4]));
  return 版 === "AB"
    && 和[0] === 隙们[0]
    && 和[1] === 隙们[1]
    && Number(段们[0][2]) === 1024 * 512
    && Number(段们[1][2]) === 0;
})();

// 系统保护的第一层：只读位真的挡住写。
//
// 五条要一起成立，而其中最有信息量的是第三条 —— 它要求拒绝的时候报的是「只读」而不是
// 「已存在」。两种拒绝走的是同一条失败路径（fs_write_file 的 .fail），如果报出来的话
// 一样，那「只读」就只是一句没人验过的宣告：文件确实没写进去，而原因未必是保护。
//
// 最后一条（换一个名字仍然写得进）是为了让前面的拒绝有意义。少了它，一个「什么都写不进」
// 的实现也能过前四条 —— 而那种实现与「保护得很好」在串口上长得一模一样。
const 守成 = /Yunooka: guard write ok/.test(读到)
  && /Yunooka: guard readonly set/.test(读到)
  && /Yunooka: write refused \(readonly\)/.test(读到)
  && /Yunooka: guard rewrite refused/.test(读到)
  && /Yunooka: guard other name ok/.test(读到)
  && !/Yunooka: guard rewrite LEAKED/.test(读到);

// 系统保护的第二层：核心清单与校验和。
//
// 清单在盘上（core.bin，二进制：u32 项数，然后每项 u8 名字长、名字 ASCII、u32 FNV-1a），
// 而它对的是「启动时那些文件是不是还是原来那份字节」。—— 项数不写死成 3：清单长一项，
// 这里就跟着变，而红的理由不该是「我数错了」。
//
// 这一条的价值全在它的验红手段上：build --break 把盘上 hello.txt 的首字节翻一位，
// 而清单仍按原内容算 —— 于是启动时会报出「哪一项不符」。而一个永远报 ok 的实现
// 过不了那一次 —— 所以下面还要显式排除 bad 与 missing 两个词。
const 核集 = [...读到.matchAll(/Yunooka: guard core (\d+) (\d+)/g)];
// 取**最后**一行。修补成功时客人机会重报一次「现在数一遍」，而那一行才是当前状态；
// 只取第一行的话，带补丁那一趟永远红在修补之前那个数上 —— 于是这一块最该被看见的
// 那个动作（修好之后重新数）反而被挡住了。
const 核行 = 核集.length ? 核集[核集.length - 1] : null;
// 补丁那一趟里 missing 与 bad 是**修补之前**的读数，而现在那两条不再成立 ——
// 所以那一趟不许它们出现就等于要求「它别修」。判据改成：最后一行必须是坏的为零，
// 而 missing/bad 只在没有补丁的那两趟里被排除。
const 核成 = 核行 !== null && Number(核行[1]) >= 1 && 核行[2] === "0"
  && (补丁模式 || !/Yunooka: guard core (bad|missing)/.test(读到));

// OnlySign 的第二环：SHA-256 清单（design/SIGN.txt）。
//
// 它与上面那条核成回答的不是同一个问题：核成说「文件与清单是否一致」，这一条说
// 「清单自己有没有被动过」。所以它的验红手段不是 --break（那会让两层一起红），
// 而是 --forge：盘上改了、core.bin 也跟着重算了 —— 核成绿，而这一条必须红。
const 签行 = /Yunooka: event=onlysign ok items=(\d+)/.exec(读到);
const 签成 = 签行 !== null && Number(签行[1]) >= 1;
const 签红行 = /Yunooka: event=onlysign bad name=(\S+)/.exec(读到);
const 签红 = 签红行 !== null && 签红行[1] === "hello.txt";
// 一台没有清单的机器不该看起来与一台清单全对的机器一样。
const 签无 = /Yunooka: event=onlysign nosign/.test(读到);

// 域算术 mod 2^255-19：第三环的第一层。
//
// 它要的不是「有没有那一行」，而是「与主机上 BigInt 算的同一个数逐字符相同」。所以
// 这里把六组输入在主机这边重算一遍，一行对一行 —— 固件算得对不对，在这一层是两个
// 字符串相等还是不相等，没有需要解释的余地。
//
// 比的是完整的 32 字节。约简出错时动的往往是高位，而打进串口的前几个字节在低端：
// 只比前八个的话，一个「折不干净、高位多留了一点」的实现会安静地过去。
//
// 六个向量与 stage2.asm 里 fp_vecs 那六组一一对应，顺序也一样。两边各写一遍是有意的：
// 固件那边是「被测的东西」，这边是「尺子」，尺子跟着被测物走就什么也量不出。
const fp向量 = (() => {
  const P = (1n << 255n) - 19n;
  const 编 = (v) => {
    const b = Buffer.alloc(32);
    for (let i = 0; i < 32; i++) {
      b[i] = Number(v & 0xffn);
      v >>= 8n;
    }
    return b.toString("hex").toUpperCase();
  };
  return [
    [1n, 1n],
    [2n, 3n],
    [P - 1n, P - 1n],
    [P - 1n, 2n],
    [(1n << 255n) - 1n, (1n << 255n) - 1n],
    [
      0x216936d3cd6e53fec0a4e231fdd6dc5c692cc7609525a7b2c9562d608f25d51an,
      0x6666666666666666666666666666666666666666666666666666666666666658n,
    ],
  ].map(([a, b]) => 编((a * b) % P));
})();
const fp行 = [...读到.matchAll(/^Yunooka: fp val=([0-9A-F]{64})$/gm)].map((m) => m[1]);
const fp成 = fp行.length === 6 && fp行.every((h, i) => h === fp向量[i]);

// 域加减：六组，前三组加法、后三组减法，顺序与 stage2 的 fp2_vecs 一致。
//
// 与乘法那一层分开测，理由是它们各自的错法不同：乘法错在约简（乘积比输入宽一倍），
// 加减错在进位与借位（宽度不变而方向相反）。混在一起测，一组错的时候分不出是哪一层，
// 而这一层的价值恰恰在于「错在哪一步」说得出来。
const fp2期望 = (() => {
  const P = (1n << 255n) - 19n;
  const 模 = (a) => {
    const r = a % P;
    return r < 0n ? r + P : r;
  };
  const 编 = (v) => {
    const b = Buffer.alloc(32);
    for (let i = 0; i < 32; i++) {
      b[i] = Number(v & 0xffn);
      v >>= 8n;
    }
    return b.toString("hex").toUpperCase();
  };
  const 表 = [
    ["add", 2n, 3n],
    ["add", P - 1n, 2n],
    ["add", P - 1n, P - 1n],
    ["sub", 2n, 3n],
    ["sub", P - 1n, P - 1n],
    ["sub", 0n, 1n],
  ];
  return 表.map(([op, a, b]) => [op, 编(op === "add" ? 模(a + b) : 模(a - b))]);
})();
const fp2行 = [...读到.matchAll(/^Yunooka: fp2 op=(add|sub) val=([0-9A-F]{64})$/gm)]
  .map((m) => [m[1], m[2]]);
const fp2成 = fp2行.length === 6
  && fp2行.every(([op, h], i) => op === fp2期望[i][0] && h === fp2期望[i][1]);

// 点运算：五组读数，三条判据。
//
// 判据是交叉积相等，而不是坐标相减。点加与点倍选的投影比例 k 不同 —— 同一个点在这
// 两条路上会得到不同的 (X,Y,Z,T)，比坐标会把一个正确的实现判成错的。所以「同一个点」
// 在这层的定义是 X1*Z2 == X2*Z1 且 Y1*Z2 == Y2*Z1。
//
// 这个比较需要域乘，而固件那边没有模逆、也不值得为判据多写一段：四份坐标打到串口，
// BigInt 在这边一行就算完了。
//
// 三条判据各管一件事：
//   add-bb 与 dbl-b  两个公式是不是同一个群运算
//   dbl2-b 与 add-4b 群运算能不能叠（两倍的两倍，与四倍的两倍）
//   add-ident        加上单位元是不是真的没动
const pt行 = new Map(
  [...读到.matchAll(/^Yunooka: pt (add-bb|dbl-b|dbl2-b|add-4b|add-ident) ([0-9A-F]{256})$/gm)]
    .map((m) => [m[1], m[2]]),
);
const pt成 = (() => {
  if (pt行.size !== 5) return false;
  const P = (1n << 255n) - 19n;
  const 模 = (a) => {
    const r = a % P;
    return r < 0n ? r + P : r;
  };
  // 一行是小端的一百二十八字节：四格域元素，每格三十二字节，每字节两个十六进制字符。
  const 取格 = (hex, i) => {
    let v = 0n;
    for (let k = 31; k >= 0; k--) {
      const at = i * 64 + k * 2;
      v = (v << 8n) | BigInt(parseInt(hex.slice(at, at + 2), 16));
    }
    return v;
  };
  const 取点 = (name) => {
    const h = pt行.get(name);
    return h ? [0, 1, 2, 3].map((i) => 取格(h, i)) : null;
  };
  const 同点 = (p, q) => p !== null && q !== null
    // Z 不许是零。没有这一条，一个「把四份坐标都算成零」的实现会与任何点「同点」——
    // 0 == 0*Z 与 0 == 0*Z 两条都成立。这不是理论上的担心：点运算那一层的第一趟，
    // 四份坐标就曾经全变成同一个数，而那时判据离假绿只差一次运气。
    && p[2] !== 0n && q[2] !== 0n
    && 模(p[0] * q[2]) === 模(q[0] * p[2])
    && 模(p[1] * q[2]) === 模(q[1] * p[2]);

  const 基x = 0x216936d3cd6e53fec0a4e231fdd6dc5c692cc7609525a7b2c9562d608f25d51an;
  const 基y = 0x6666666666666666666666666666666666666666666666666666666666666658n;
  const 基点 = [基x, 基y, 1n, 模(基x * 基y)];

  // 输入本身也要对。两个点都被读成零的时候，那几条交叉积照样会相等 —— 那是假绿，
  // 而假绿比红贵：红的那条会有人来查，绿的那条不会。固件打的 pti 两行就是为这一条
  // 存在的，它们不参与别的判据。
  const 输入们 = [...读到.matchAll(/^Yunooka: pti in-[ab] ([0-9A-F]{256})$/gm)]
    .map((m) => [0, 1, 2, 3].map((i) => 取格(m[1], i)));
  if (输入们.length !== 2 || !输入们.every((p) => 同点(p, 基点))) return false;

  return 同点(取点("add-bb"), 取点("dbl-b"))
    && 同点(取点("dbl2-b"), 取点("add-4b"))
    && 同点(取点("add-ident"), 基点);
})();

// 标量乘：四组读数，三条交叉积，每一条都与前面已经站住的东西比。
//
//   mul-1  与基点    压的是标量右移与循环终止：一个把右移写成左移的实现在这里红
//   mul-2  与 dbl-b  压的是加倍那一条：标量乘里的 double 与点倍子程序必须是一回事
//   mul-3  与 add-3b 压的是加法那一条，而且 3 的位模式是 11 —— 加倍与加号交替发生
//
// 只测 mul-2 的话，一个「加号永远不进」的实现照样绿；只看 mul-3 的话，一个把 3 当成
// 2 的实现在别的组上可能碰巧撞对。三条一起，两个动作才各被问过一遍。
//
// 标量为零那一组不在这里：它与单位元比，而单位元的 (0,1,1,0) 在交叉积下与一个全零
// 的点也判得成同点（X 那一项两边都是零）。主机那边给「同点」加了 Z 不为零这一条，
// 所以零不会被误判成绿；但一组只证明「循环没跑」的读数不值得占一个向量位。
const ptm行 = new Map(
  [...读到.matchAll(/^Yunooka: ptm (mul-[1235]|add-3b) ([0-9A-F]{256})$/gm)]
    .map((m) => [m[1], m[2]]),
);
const ptm成 = (() => {
  if (ptm行.size !== 5) return false;
  const P = (1n << 255n) - 19n;
  const 模 = (a) => {
    const r = a % P;
    return r < 0n ? r + P : r;
  };
  const 取格 = (hex, i) => {
    let v = 0n;
    for (let k = 31; k >= 0; k--) {
      const at = i * 64 + k * 2;
      v = (v << 8n) | BigInt(parseInt(hex.slice(at, at + 2), 16));
    }
    return v;
  };
  const 取点 = (h) => (h ? [0, 1, 2, 3].map((i) => 取格(h, i)) : null);
  const 同点 = (p, q) => p !== null && q !== null
    && p[2] !== 0n && q[2] !== 0n
    && 模(p[0] * q[2]) === 模(q[0] * p[2])
    && 模(p[1] * q[2]) === 模(q[1] * p[2]);

  const 基x = 0x216936d3cd6e53fec0a4e231fdd6dc5c692cc7609525a7b2c9562d608f25d51an;
  const 基y = 0x6666666666666666666666666666666666666666666666666666666666666658n;
  const 基点 = [基x, 基y, 1n, 模(基x * 基y)];

  return 同点(取点(ptm行.get("mul-1")), 基点)
    && 同点(取点(ptm行.get("mul-2")), 取点(pt行.get("dbl-b")))
    && 同点(取点(ptm行.get("mul-3")), 取点(ptm行.get("add-3b")));
})();

// 压缩点的编码：四组，基点、2B、3B、4B。
//
// 基点的编码是 RFC 8032 给的那一串常量，所以它不是「主机算的」，是一个已知答案 ——
// 而那一串在这里最有用：如果固件的模逆写错，基点的编码会第一个不对，且不需要主机
// 提供任何东西就能判。
//
// 另外三组与主机算的逐字节比。主机这边要做的只有一次模逆与一次小端展开，而固件那边
// 是 255 次平方加乘法。两边的便宜程度正好反过来，这没关系：判据要的是独立，不是对称。
//
// 编码一次压住四件事 —— 模逆、乘法、y 的字节序、符号位取的是 x 的最低位。任何一件错，
// 三十二字节里都会有一位不对，而这一层是验签链上唯一输出到外面的地方。
const pte行 = new Map(
  [...读到.matchAll(/^Yunooka: pte (b|2b|3b|4b|5b) ([0-9A-F]{64})$/gm)]
    .map((m) => [m[1], m[2]]),
);
const pte成 = (() => {
  if (pte行.size !== 5) return false;
  const P = (1n << 255n) - 19n;
  const 模 = (a) => {
    const r = a % P;
    return r < 0n ? r + P : r;
  };
  const 幂 = (b, e) => {
    let r = 1n;
    b = 模(b);
    while (e > 0n) {
      if (e & 1n) r = 模(r * b);
      b = 模(b * b);
      e >>= 1n;
    }
    return r;
  };
  const 逆 = (a) => 幂(a, P - 2n);
  const 取格 = (hex, i) => {
    let v = 0n;
    for (let k = 31; k >= 0; k--) {
      const at = i * 64 + k * 2;
      v = (v << 8n) | BigInt(parseInt(hex.slice(at, at + 2), 16));
    }
    return v;
  };
  const 取点 = (h) => (h ? [0, 1, 2, 3].map((i) => 取格(h, i)) : null);
  const 编码 = (p) => {
    if (!p || p[2] === 0n) return null;
    const zi = 逆(p[2]);
    const x = 模(p[0] * zi);
    const y = 模(p[1] * zi);
    const b = Buffer.alloc(32);
    let v = y;
    for (let i = 0; i < 32; i++) {
      b[i] = Number(v & 0xffn);
      v >>= 8n;
    }
    b[31] |= Number(x & 1n) << 7;
    return b.toString("hex").toUpperCase();
  };

  const 基x = 0x216936d3cd6e53fec0a4e231fdd6dc5c692cc7609525a7b2c9562d608f25d51an;
  const 基y = 0x6666666666666666666666666666666666666666666666666666666666666658n;
  const 基点 = [基x, 基y, 1n, 模(基x * 基y)];
  const 比 = (name, p) => {
    const e = 编码(p);
    return e !== null && e === pte行.get(name);
  };
  // 基点的编码还有一个写死的答案，对上它才算这一层真的通了。
  if (编码(基点) !== "5866666666666666666666666666666666666666666666666666666666666666") {
    return false;
  }
  return 比("b", 基点)
    && 比("2b", 取点(pt行.get("dbl-b")))
    && 比("3b", 取点(ptm行.get("add-3b")))
    && 比("4b", 取点(pt行.get("dbl2-b")))
    // 5B 的 x 是奇数，是唯一能走到符号位那一组的读数。前四个倍数全是偶 x ——
    // 少了这一组，把 shl 7 改成 shl 6 判据也不会红，而那一位是验签会真用到的。
    && 比("5b", 取点(ptm行.get("mul-5")));
})();

// 解码：往返。
//
// 固件对 1、2、3、5 四个倍数各做一次「算出来 → 编码 → 解码」，把编码前与解码后的
// 四份坐标都打出来。这里成对比较：同一个 k 的两组必须是同一个点。
//
// 为什么往返是这一层唯一说得清的判据：编码与解码互为逆，而它们各自都不需要知道
// 「正确的坐标是什么」。拿一个写死的期望值去比，覆盖的只是那一个点；往返覆盖每一个
// 输入，而且是自动覆盖 —— 想让往返通过而实现不对，比让一个期望值通过难得多。
//
// 还有一行坏输入：y = 2 落不到曲线上，解码必须拒绝。少了这一条，一个「任何输入都
// 接受」的实现会与正确的实现看起来一模一样 —— 它在四个正确的输入上全对。
const ptr行 = [...读到.matchAll(/^Yunooka: ptd (before|after) ([0-9A-F]{256})$/gm)]
  .map((m) => [m[1], m[2]]);
const ptrBad = /^Yunooka: ptd bad 0$/m.test(读到);
const ptr成 = (() => {
  if (ptr行.length !== 8) return false;
  const P = (1n << 255n) - 19n;
  const 模 = (a) => {
    const r = a % P;
    return r < 0n ? r + P : r;
  };
  const 取格 = (hex, i) => {
    let v = 0n;
    for (let k = 31; k >= 0; k--) {
      const at = i * 64 + k * 2;
      v = (v << 8n) | BigInt(parseInt(hex.slice(at, at + 2), 16));
    }
    return v;
  };
  const 取点 = (h) => [0, 1, 2, 3].map((i) => 取格(h, i));
  const 同点 = (p, q) => p[2] !== 0n && q[2] !== 0n
    && 模(p[0] * q[2]) === 模(q[0] * p[2])
    && 模(p[1] * q[2]) === 模(q[1] * p[2]);

  for (let i = 0; i < 8; i += 2) {
    const 前 = ptr行[i];
    const 后 = ptr行[i + 1];
    if (前[0] !== "before" || 后[0] !== "after") return false;
    if (!同点(取点(前[1]), 取点(后[1]))) return false;
  }
  return ptrBad;
})();

// 验签：RFC 8032 的三组向量，每组验两次。
//
//   ok   原样的签名必须通过
//   bad  把签名的第一个字节翻一位，必须不通过
//
// 两条缺一不可，理由与别处一样：只验 ok 的话，一个永远返回 1 的实现全绿；只验 bad
// 的话，一个永远返回 0 的实现全绿。而这两组向量来自 RFC，不是自己造的 —— 自造向量
// 只能证明「它与自己一致」，证明不了「它与标准一致」。
//
// 三组的消息长度是 0、1、2，覆盖 SHA-512 那条链的短输入。长消息的多块路径已经由
// SHA-512 自己的六行判据压过（四个在两块以上），这里不重复。
const sig行 = [...读到.matchAll(/^Yunooka: sig (\d) ok=(\d) bad=(\d)(?: where=(\d+))?$/gm)]
  .map((m) => [Number(m[1]), m[2], m[3], Number(m[4] ?? 6)]);
const sig成 = sig行.length === 3
  && [1, 2, 3].every((n) => {
    const r = sig行.find((x) => x[0] === n);
    return r !== undefined && r[1] === "1" && r[2] === "0";
  });

// 第三环：sign.bin 自己也被签过。
//
// 它回答的问题与前两环都不同 —— core.bin 说文件与清单是否一致，sign.bin 说清单自己
// 有没有被改过，这一环说「这份清单是一个拿着私钥的人签的」。
//
// 正常那一趟必须 ok。破签那一趟（build --authbreak）由 build 那边验证，不在这一条
// 里面：一次运行只能处在一种处境，而两种处境的期望值相反。
const on3成 = /^Yunooka: event=onlysign3 ok\r?$/m.test(读到);
// 第三环的容器：先比摘要、再验签名；这一行只说摘要那一步过了。
const on3容 = /^Yunooka: event=onlysign3 yunosg2 digest=ok\r?$/m.test(读到);
const on3红 = /^Yunooka: event=onlysign3 bad where=(\d+)\r?$/m.exec(读到);

// 盘的健康：NVMe 的 SMART / Health 日志（Get Log Page，LID 2）。
//
// 事实先摆清楚：VBox 这块 NVMe 对这条命令回答 status=0，而缓冲区里保持上一条命令留
// 下的内容 —— 它没写。旧记录说的是「返回一页零」，那个说法只对了一半：当时缓冲区是
// 清零的，所以看起来是零。真相是「命令成功而数据没进来」，而这两件事对一块真盘来说
// 意思完全不同：前者说盘给了零值，后者说盘没实现这一页。
//
// 判据要求三行都在且 status 是零 —— 那证明这条命令确实发了、也确实被接受了。至于
// 内容是真数据还是旧数据，由「那一串里有没有型号与序列号」来分辨：VBox 这块的所谓
// SMART 页里就嵌着 VB1234-56789 与 ORCL-VBOX-NVME-VER12。一块真的报 SMART 的盘会
// 给出温度、通电时间、以及一串不相干的计数，形状完全不同。
const nvSmart行 = /^Yunooka: nvme smart ([0-9A-F]{64})$/m.exec(读到);
const nvSmstat行 = /^Yunooka: nvme smstat (\d+)$/m.exec(读到);
const nvTemp行 = /^Yunooka: nvme temp (\d+)$/m.exec(读到);
const nv健康成 = nvSmart行 !== null && nvSmstat行 !== null
  && nvSmstat行[1] === "0" && nvTemp行 !== null;

// 盘的健康：一行汇总。
//
// 型号、序列号、容量都是盘自己报的（NVMe 的两条 Identify）；温度那一格是 n/a，因为
// 这块盘的 SMART 页是空实现 —— 命令回了成功，而数据没进来。
//
// 判据要求那三样非空、容量是一个正数，而温度那一格**必须**是字面的 n/a。
//
// 最后这一条是这一层的全部价值：一个报 0 的实现与一个报 61056 的实现都能过「有个温度」
// 那一关，而它们都在撒谎。61056 更糟 —— 它是个数，看起来像读数。一个准确的「我不知道」
// 比一个假的零度好，因为读它的人会拿那个零去做判断。
const dh行 = /^Yunooka: event=diskhealth (\S+) (\S+) (\d+) (n\/a|-?\d+)$/m.exec(读到);
const dh成 = dh行 !== null
  && dh行[1].length > 0
  && dh行[2].length > 0
  && Number(dh行[3]) > 0
  && dh行[4] === "n/a";

// Myon 的第一条判据：一行不只有一个词。
//
// 两趟各测一个，而它们证明的是两件不同的事。第一趟从信箱收到 "echo hello world"：
// 它证明这一行被切开、词之后的部分作为参数传了过去。第二趟没有信箱，从盘上 cmd.txt
// 读到 "files"（壳成那一条），证明目录能列。
//
// 为什么要两条：在这一条之前，shell 是拿前五个字节与 "files" 比的 —— 于是 "filesx"
// 也会被当成 files，而「一行只认一个词、只回一行」那句话就是这样落在代码里的。
// echo 是这条缺口最小的证明：它要的不是一个命令名，是一整行字，而这一整行字必须原样
// 出现在输出里。
//
// 这正是 LAYERS 第六节第二条判据的第一步：一个 HMYR 包要能通过 Myon 读一行、写一行。
// 眼下读与写的两端都在宿主这一侧，而它们就是包将来要接的两个口子。
const 回声行 = /Yunooka: shell> echo hello world\r?\nhello world/.exec(读到);
const 回声成 = 回声行 !== null;

// Myon 的第二条判据：一个包把一段字交给宿主去打。
//
// 盘上的 prog.hmtn 现在有两个函数：main 返 7，echo 压一个串常量、调内置 write、返回。
// 串口上必须出现那段字本身 —— 而它是包里的字节，不是宿主里写死的字符串。这一条与
// 「prog main -> 7」互补：同一个包的两个函数各走一条路，一条是返回值，一条是宿主口。
//
// 为什么这一条要紧：在这之前，一个包能算、能返回，而它没有办法往外说一句话。write
// 是第一个这样的口子。LAYERS 第六节第二条判据要的是「一个包通过 Myon 读一行、写一行」，
// 而这是其中的写那一半；读那一半要先把「宿主攒的那一行怎么交到包手里」定下来。
// 两条正则，卡的是顺序而不只是存在。
//
// `echo hello world` 在串口上出现两次：一次是 shell 的回显（`shell> echo hello world`），
// 一次是包打出来的。只查「有没有这个串」会被前一次满足，而那一次与包无关。所以这里要
// 的是「`myon here` 之后紧接 `echo hello world`」—— 那个顺序只有包里的两条指令能给出。
// 四个点：三个来自宿主里写死的 border，第四个来自包自己指定的那个矩形（x=120, y=20,
// 宽 40, 高 20，色 0x1C）。前三个证明「包能让宿主画」，第四个证明「包能决定画在哪里」——
// 而后者才是渲染。一个只认 border 的实现过不了第四格。
const myon写行 = /myon here\r?\necho hello world\r?\n/.test(读到)
  && /^Yunooka: event=myon write ok$/m.test(读到)
  && /^Yunooka: myon px (?:[0-9A-F]{16} ){3}[0-9A-F]{16}$/m.test(读到)
  && /^Yunooka: myon px 0{14}2F 0{14}2F 0{14}2F 0{14}1C$/m.test(读到);
const myon写成 = myon写行;

// HIREN 的 Myon 行协议：build 挂了 docs/hiren.hmtn 才要求这两段。
// 一段走宿主那一行（echo hello world，应当未识别），一段走探针“你好”（应当寒暄）。
// 包的字节来自 HIREN lib/myon_vm.hmoca 经 tools/myon-pack.mjs 编出的 myon_vm.hmtn。
const 有hiren包 = fs.existsSync(path.join(建, "hiren.hmtn"));
const 取hiren块 = (头, 尾) => {
  const m = new RegExp(头 + "\\r?\\n([\\s\\S]*?)" + 尾).exec(读到);
  return m ? m[1] : "";
};
const hiren宿主块 = 取hiren块("Yunooka: hiren host begin", "Yunooka: hiren host end");
const hiren探针块 = 取hiren块("Yunooka: hiren probe begin", "Yunooka: hiren probe end");
const hiren天气块 = 取hiren块("Yunooka: hiren weather begin", "Yunooka: hiren weather end");
const hiren读块 = 取hiren块("Yunooka: hiren read begin", "Yunooka: hiren read end");
const hiren列块 = 取hiren块("Yunooka: hiren list begin", "Yunooka: hiren list end");
const hiren查块 = 取hiren块("Yunooka: hiren check begin", "Yunooka: hiren check end");
const hiren写块 = 取hiren块("Yunooka: hiren write begin", "Yunooka: hiren write end");
const hiren写2块 = 取hiren块("Yunooka: hiren write2 begin", "Yunooka: hiren write2 end");
const hiren查2块 = 取hiren块("Yunooka: hiren check2 begin", "Yunooka: hiren check2 end");
const hiren删块 = 取hiren块("Yunooka: hiren delete begin", "Yunooka: hiren delete end");
const hiren缺块 = 取hiren块("Yunooka: hiren miss begin", "Yunooka: hiren miss end");
const hiren键块 = 取hiren块("Yunooka: hiren kbd begin", "Yunooka: hiren kbd end");
const hirenLy块 = 取hiren块("Yunooka: lycoris entry begin", "Yunooka: lycoris entry end");
const hirenLyAdmit块 = 取hiren块("Yunooka: lycoris admit begin", "Yunooka: lycoris admit end");
const hirenLySig块 = 取hiren块("Yunooka: lycoris sig begin", "Yunooka: lycoris sig end");
const 回收行 = /Yunooka: reclaim (ok|fail) (\d+) (\d+)/.exec(读到);
const 回收覆行 = /Yunooka: reclaim overwrite ok (\d+)/.exec(读到);
// 多页覆盖（2027-01-02）：三页文件被同名覆盖后旧三页全回空闲链，链头是旧首页 + 2。
const 回收多行 = /Yunooka: reclaim multi ok (\d+) (\d+)/.exec(读到);
const 回收成 = 回收行 !== null && 回收行[1] === "ok"
  && 回收行[2] === 回收行[3] && 回收行[2] !== "0"
  && 回收覆行 !== null && 回收覆行[1] === 回收行[2]
  && 回收多行 !== null && Number(回收多行[2]) === Number(回收多行[1]) + 2;
const 小时问候 = (h) => {
  const 时段 = h >= 5 && h < 11 ? "清晨"
    : h >= 11 && h < 14 ? "午间"
      : h >= 14 && h < 18 ? "午后"
        : h >= 18 && h < 23 ? "夜晚" : "深夜";
  return { 清晨: "早上好", 午间: "午安", 午后: "下午好", 夜晚: "晚上好", 深夜: "夜深了" }[时段];
};
const 当前小时 = new Date().getHours();
const 可接受问候 = [(当前小时 + 23) % 24, 当前小时, (当前小时 + 1) % 24].map(小时问候);
// 探针块里的黄历日期跟着 RTC 走，跨日就变。2027-01-02 凌晨实测：昨天钉的
// 「黄历 2027-01-01 农历冬月廿四｜」把 HIREN 行协议判红，而串口里的日期是对的
// （2027-01-02 农历冬月廿五）。所以只钉当天日期前缀，农历与干支交给
// 「来源=lunar-javascript 1.8.3」与天气块那条固定的 2026-12-28 各证一半。
const 今天YMD = (() => {
  const d = new Date();
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
})();
const hiren成 = !有hiren包 || (
  hiren宿主块.includes("意图 未识别")
  && hiren宿主块.includes("人格 kohane/1")
  && hiren宿主块.includes("命令 未登记")
  && hiren宿主块.includes("Kohane 这句话我还没听懂呢")
  && hiren探针块.includes("意图 寒暄")
  && hiren探针块.includes("人格 kohane/1")
  && hiren探针块.includes("命令 greet")
  && 可接受问候.some((g) => hiren探针块.includes(g))
  && hiren天气块.includes("天气 晴，12°C 来源=离线样例 时间=12-28")
  && hiren探针块.includes("黄历 " + 今天YMD + " 农历")
  && hiren探针块.includes("来源=lunar-javascript 1.8.3")
  && hiren天气块.includes("黄历 2026-12-28 农历冬月二十｜")
  && hiren读块.includes("意图 读文件")
  && hiren读块.includes("人格 kohane/1")
  && hiren读块.includes("命令 read")
  && hiren读块.includes("路径 docs/sub/hiren_note.txt")
  && hiren读块.includes("行数 1")
  && hiren读块.includes("你好")
  && hiren列块.includes("意图 列目录")
  && hiren列块.includes("命令 list")
  && hiren列块.includes("路径 docs")
  && hiren列块.includes("数量 4")
  && hiren列块.includes("条目 hiren.hmtn 文件")
  && hiren列块.includes("条目 myon.hmtn 文件")
  && hiren列块.includes("条目 note.txt 文件")
  && hiren列块.includes("条目 sub 目录")
  && hiren查块.includes("意图 测试")
  && hiren查块.includes("命令 test")
  && hiren查块.includes("路径 hello.txt")
  && hiren查块.includes("类型 文件")
  && hiren查块.includes("字节 22")
  && hiren写块.includes("意图 写文件")
  && hiren写块.includes("命令 write")
  && hiren写块.includes("路径 docs/sub/hiren_note.txt")
  && hiren写块.includes("模式 新建")
  && hiren写块.includes("字数 2")
  && hiren写2块.includes("意图 写文件")
  && hiren写2块.includes("命令 write")
  && hiren写2块.includes("路径 docs/sub/hiren_note.txt")
  && hiren写2块.includes("模式 覆盖")
  && hiren写2块.includes("字数 1")
  && hiren查2块.includes("意图 测试")
  && hiren查2块.includes("类型 文件")
  && hiren查2块.includes("字节 3")
  && hiren删块.includes("意图 删除")
  && hiren删块.includes("命令 delete")
  && hiren删块.includes("路径 docs/sub/hiren_note.txt")
  && hiren删块.includes("Kohane 删掉啦")
  && hiren缺块.includes("意图 测试")
  && hiren缺块.includes("错误 路径不存在：docs/sub/hiren_note.txt")
  && hiren键块.includes("line hi")
  && hiren键块.includes("意图 未识别")
  && hiren键块.includes("人格 kohane/1")
  && hiren键块.includes("命令 未登记")
  && hiren键块.includes("Kohane 这句话我还没听懂呢")
  && hirenLy块.includes("意图 寒暄")
  && hirenLy块.includes("人格 kohane/1")
  && hirenLy块.includes("命令 greet")
  && hirenLyAdmit块.includes("准入 判=通过 数=3")
  && (hirenLyAdmit块.match(/subject=6 /g) || []).length === 3
  && hirenLyAdmit块.includes("verdict=通过")
  && hirenLyAdmit块.includes("judge=Lycoris")
  && hirenLySig块.includes("lycoris sig ok=4 digest=2 cross=2 sigbad=3")
);
if (有hiren包) {
  console.log("HIREN 行协议 " + (hiren成 ? "通过：宿主行未识别，探针“你好”寒暄与真实时钟，离线天气包与来源，键盘行、Lycoris 入口、准入与四份签名、文件命令十段块"
    : "(不通过：宿主块 " + (hiren宿主块 ? JSON.stringify(hiren宿主块.slice(0, 80)) : "空")
      + "，探针块 " + (hiren探针块 ? JSON.stringify(hiren探针块.slice(0, 80)) : "空") + ")"));
}
console.log("扇区回收   " + (回收成
  ? "通过：删除后再写与覆盖旧扇区都回到同一格 " + 回收行[2]
    + "；多页覆盖三页的链头 " + 回收多行[2] + "（旧首页 " + 回收多行[1] + " 加二）"
  : (回收行 ? "不通过：" + 回收行[0] + (回收多行 ? " / multi " + 回收多行[0] : " / multi 行缺") : "(没跑到)")));

// 分段读：宿主把一行八个字符按 3、2、3、3 分四次抄出来。
//
// 这一条为什么不能由包来验：主机送键四十毫秒一个，一条判据只送得动八十来个字符，
// 在那种行上段长 255 永远给不满 —— 于是「写死 255」与「按参数取」读数一样。
// 段长三才把它们分开，而段长三是宿主自己给的，不必请一个包来要。
//
// 三种错误实现各有各的形状，都在这一行上分得开：
//   每次都从行首抄 —— [fil][fil][fil][fil]
//   段长写死 255   —— [filesabc][][][]
//   游标前进但结尾不停 —— 第四段会读到探针尾之后的东西，而不是空的一段
const 分段行 = /^Yunooka: slice (\[[^\]]*\]\[[^\]]*\]\[[^\]]*\]\[[^\]]*\])\s*$/m.exec(读到);
const 分段成 = 分段行 !== null && 分段行[1] === "[fil][es][abc][]";
const utf8读成 = /^Yunooka: utf8 read ok$/m.test(读到);
const utf8写成 = /^Yunooka: utf8 write 早啊$/m.test(读到);
const utf8成 = utf8读成 && utf8写成;
console.log("UTF-8 宿主口 " + (utf8成 ? "通过：读解出 2 个码元，写回 早啊"
  : "(不通过：读 " + (utf8读成 ? "通过" : "没读到 read ok") + "，写 " + (utf8写成 ? "通过" : "没读到 write 早啊") + ")"));

// 裸机基础库：C 写的代码真的在这个核上被调到。
//
// 这一条与上面那些不同的地方：它的实现不在这个仓库的汇编里，而在 base/baselib_bare.c
// 里，由 Clang 编成 PE/COFF、由 tools/baselib.mjs 提段补重定位、由 build 装进盘、由
// stage2 复制到 0x100000 再 call。所以它一次压住四件事：
//   一、段与重定位：三条 REL32 补错一个字节，读到的就是别的内存
//   二、.bss 清零：不清的话 g_used 带着垃圾，分配会越界
//   三、调用约定：参数走 rcx/rdx 而不是 rdi/rsi（Windows x64 而非 SysV），
//       而栈上那 32 字节 shadow 与 16 字节对齐缺一样都会静默读错寄存器
//   四、UTF-8 到 UTF-16 的转换本身：三个 ASCII 码位变成三个码元
//
// 为什么读三个而不是只读长度：一个把长度算对而把内容写错的实现，只读长度会绿。
// 而三个码元一起读，位移错一格就分得开。
const 基础库行 = /^Yunooka: base (\d+) ([0-9A-F]{16}) ([0-9A-F]{16}) ([0-9A-F]{16})\s*$/m.exec(读到);
const 基础库成 = 基础库行 !== null
  && 基础库行[1] === "3"
  && 基础库行[2].endsWith("0061")
  && 基础库行[3].endsWith("0062")
  && 基础库行[4].endsWith("0063");

// 裸机基础库的后两样：read_file 与 exit。
//
// read 读的是根目录的 note.txt（"Yunooka subdirectory ok\n"，24 字节，头三字节 Y u n）。
// 不读 hello.txt 是因为 --forge 那一档会把 hello 的首字节翻掉，而这一条判的
// 不是文件防伪。长度与头三字节一起看：只报长度会放过写错内容的实现。
// miss 那一趟先把 *n 放成 9：把「本来就是 0」与「读失败时拨回 0」分开。
// exit 放在主链末尾调 baselib_exit(7)：宿主打印一行后停机，若它返回，
// stage2 会再打一行 exit returned —— 两条都查，缺一不可。
const 基础读行 = /^Yunooka: base read (\d+) ([0-9A-F]{16}) ([0-9A-F]{16}) ([0-9A-F]{16})\s*$/m.exec(读到);
const 基础读成 = 基础读行 !== null
  && 基础读行[1] === "24"
  && 基础读行[2].endsWith("0059")
  && 基础读行[3].endsWith("0075")
  && 基础读行[4].endsWith("006E");
const 基础缺成 = /^Yunooka: base miss\s*$/m.test(读到)
  && !/^Yunooka: base read bad\s*$/m.test(读到);
const 基础退成 = /^Yunooka: base exit 7\s*$/m.test(读到)
  && !/^Yunooka: base exit returned\s*$/m.test(读到);

// Myon 的第三个判据：两个独立的包。
//
// 上面那条跑的是 prog.hmtn 里的 echo —— 一个包里的第二个函数。这一条跑的是 docs 里
// 另一份文件：自己的包头、自己的函数表、自己的扇区。**桥接要有两个包才谈得上**，而
// 一个包里的两个函数共享地址空间，那不叫两个。
//
// 判据要求三样：`event=myon2 ok` 在，以及 `myon here` 至少三次。
//
// 三次的来源各自不同，而正因如此它才是桥接的证据：
//   一、run_myon_test 跑 prog.hmtn 的 echo，它打出自己那段字；
//   二、同一个 echo 调内置 runpkg，宿主去跑 docs/myon.hmtn 的 echo —— 第二个包打出
//       自己那段字。**这一条是包与包之间**：外层请求、宿主转达、内层执行；
//   三、run_myon2_test 再单独跑一次第二个包，证明它自己也是好的。
//
// 只查两次的话，「桥接根本没接上」与「桥接接上了但内层没跑」分不开。三次里少了第三次
// 就说明内层是被桥接带起来的那一次；少了整体就说明桥接没发生。
const myon2成 = /^Yunooka: event=myon2 ok$/m.test(读到)
  && (读到.match(/myon here/g) || []).length >= 3;

// SHA-512 的六行：与主机逐字符相同。
//
// 以前这一条靠 tools/checksha512.mjs 手动跑。而那个脚本读 build/serial.log，run.mjs
// 早就不写那个文件了 —— 也就是说那条判据已经与主链脱节，却一直挂在那里像还活着。
// 手动跑的判据不算判据：它不在任何一次通过的路径上，所以它红不红没人知道。
//
// 判据只有一句：字符串相等。不解释、不近似 —— 一个 512 位哈希里错一位与错一半，在
// 「相等」这件事上是同一件事；而只看前 8 字节的那种比较，会让一个错到离谱的实现也报绿。
//
// 六个长度覆盖补齐的四种处境：0（空消息）、1（末尾只有一字节）、111（长度字段仍能塞进
// 同一块）、112（正好跨到第二块）、128（正好一整块）、239（两块之后还剩大半块）。
// 只测一个长度最多碰到其中一种，剩下三种坏了也看不见 —— 那个多块缺陷就是这样躲了很久。
const sha512行 = [...读到.matchAll(/^Yunooka: event=sha512 len=(\d+) hex=([0-9A-F]{128})$/gm)]
  .map((m) => [Number(m[1]), m[2]]);
const sha512成 = (() => {
  if (sha512行.length !== 6) return false;
  const t = Buffer.alloc(256);
  for (let i = 0; i < 256; i++) t[i] = i & 0xff;
  return [0, 1, 111, 112, 128, 239].every((L) => {
    const r = sha512行.find((x) => x[0] === L);
    if (r === undefined) return false;
    const want = crypto.createHash("sha512").update(t.subarray(0, L)).digest("hex").toUpperCase();
    return r[1] === want;
  });
})();

// 补完界面的骨架：**正常启动时不该出现**。
//
// 这一条判据的形状与别处不同 —— 它验的是「没有」。而那种判据最容易被写成
// 「什么都没读到也算通过」，所以它必须与上面那条 `核成` 一起看：核成要求三项全对上，
// 而这一条要求那三项全对上的时候补完界面不出现。两条合起来才是「该进的时候才进」。
//
// 而「该进的时候」是手动验的：build.mjs --drop hello.txt 删掉一个核心文件，
// 于是盘上真的缺一份，而那一趟里串口报的是
//   guard core missing hello.txt / guard core 2 1 / event=guard.entry bad=1 repair=mailbox version=1
// 屏幕那一半（画出来的窗口）是给眼睛的，判据只认串口 —— 截图不是判据。
const 补完没进 = !/Yunooka: event=guard\.entry/.test(读到);

// 补完界面「修」的那一半：两条判据，一条验带补丁的那一趟，一条验不带补丁的那一趟。
//
// 为什么两条：只验「修好了」的话，一个永远报 fixed=1 的实现也能过；只验「进了补完界面」
// 的话，一个根本不修的实现也能过。两条合起来才排掉两边 —— 修得好的时候不该看见那个
// 界面，修不了的时候必须看见。
//
// 而这两条各自都还有验红的办法：
//   修成    把补丁里那一项的字节改一位：补丁里有这一条、哈希对不上、报 refused、
//           不回进补完界面、也不算修好。四件事一起变，才说明校验那一步真的在比。
//   补完进  不给补丁（--drop-nopatch）：这一趟它必须进。
// 三个数：fixed 写进去几条、verified 读回来重算后对上几条、refused 补丁里有但被
// 校验挡下来几条。refused 必须是 0 —— 它进判据之后，「校验真的在比」这件事就不必
// 靠另找一个词来证明了：坏补丁那一趟串口上是 fixed=0 refused=1，这一条直接红。
const 修行 = /Yunooka: event=guard\.repair fixed=(\d+) verified=(\d+) refused=(\d+)/.exec(读到);
const 修成 = 修行 !== null && Number(修行[1]) >= 1
  && 修行[2] === 修行[1] && 修行[3] === "0";
const 补完进 = /Yunooka: event=guard\.entry bad=(\d+)/.exec(读到);
const 补完进了 = 补完进 !== null && Number(补完进[1]) >= 1;

// 「这一趟没有补丁」这件事，机器自己说过一次。
//
// 那一行在此之前是打了没人读的：audit.mjs 把它列进「没人读的 event」，而它说的正是
// 「没有补丁」这个处境 —— 而那正是 --drop-nopatch 那一趟要证明的东西。一行没人读的
// 宣告与一张没人查的判据是同一种病，所以这里给它一个读的人。
const 无补成 = /^Yunooka: event=guard\.nopatch source=none$/m.test(读到);

// 这一趟该验哪一条。三种处境互斥（参数在文件开头就判过），而「正常那一趟」照旧
// 只验核成与补完没进 —— 它没有缺，所以两件修补的事都不该发生。
//
// 有补丁那一趟要多验两条：修成（fixed 与 verified 相等）与核成（修补之后重报的
// 那一行是 3 0，而不是修补之前的 2 1）。补完没进也在里面 —— 修好了就不该看见那个
// 界面。这三条合起来说的是同一件事：它自己修好了，而且自己知道修好了。
const 保护成 = 补丁模式
  ? (修成 && 核成 && 补完没进)
  : 无补丁模式
    // 没有补丁时它不该报任何一个修复成功行 —— 报得出来就是撒谎。而「没有补丁」这件事
    // 要有机器自己那一句话（guard.nopatch），不然这一支验的是「它知道自己在哪一趟」，
    // 而不是「它看见了盘上没有补丁」。
    ? (补完进了 && 修行 === null && 无补成)
    : (核成 && 补完没进);

// 一个文件的详情：六列，加一次交叉核对。
// 这一层真正值钱的是最后那一条：起始扇区要走两条完全不同的路各算一遍 —— 目录一条
// （fs_open_path 逐段查找）、索引一条（index_build 建表再按名字查）。同一条路算两遍
// 什么也证明不了，所以判据必须要 cross 那一行说 same。
//
// 三次 stat 的顺序也有意义：hello.txt（标记前）、docs、hello.txt（标记后）。第一与第三行
// 之间只发生了一件事 —— fs_readonly 改了 bit 6。所以只读位那一列必须从 0 变 1，而共享位
// 那一列必须两行都是 0。一个「or 0x40 顺手把 0x80 也带上」的实现会在这里红。
const 详情 = [...读到.matchAll(/^Yunooka: stat hello\.txt -> ([0-9A-F]+) (\d+) ([fd]) (\d) (\d)$/gm)];
const 详标 = [...读到.matchAll(/^Yunooka: stat docs -> ([0-9A-F]+) (\d+) ([fd]) (\d) (\d)$/gm)];
const 交行 = /Yunooka: cross ([0-9A-F]+) ([0-9A-F]+) (same|differ)/.exec(读到);
const 详成 = 详情.length === 2 && 详标.length === 2
  && 交行 !== null && 交行[3] === "same" && 交行[1] === 交行[2]
  // 标记前：文件、不共享、不只读
  && 详情[0][3] === "f" && 详情[0][4] === "0" && 详情[0][5] === "0"
  // 标记后：同一个起始扇区、同一份字节数，共享位仍是 0，只读位变 1
  && 详情[1][1] === 详情[0][1] && 详情[1][2] === 详情[0][2]
  && 详情[1][3] === "f" && 详情[1][4] === "0" && 详情[1][5] === "1"
  // 字节数那一列要与层三报的是同一个数：两段独立的代码从同一个条目里读
  && 甲耳 !== null && 详情[0][2] === 甲耳[1]
  // docs 第一次：目录、0 字节、共享位 1（run_share_test 标的）、不只读
  && 详标[0][2] === "0" && 详标[0][3] === "d" && 详标[0][4] === "1" && 详标[0][5] === "0"
  // docs 第二次（标了只读）：仍然是 d，共享位仍然是 1，只读位变成 1。
  // 这一条是掩码那件事唯一的判据 —— 漏收窄一处，一个只读的目录就会被打成 f。
  && 详标[1][3] === "d" && 详标[1][4] === "1" && 详标[1][5] === "1";

// 认类型：三条读数。前两条已成立，第三条（改名成 fake.txt 的包）现在是 unknown，
// 而它是这一层最要紧的那一条 —— 所以它没有被删掉换成绿灯，只被记成未成立。
// 一条删掉关键项的判据，比一条红的判据更贵：红的那条会有人来查，绿的那条不会。
// 十六格：前三格是「真文本、真包、改名成文本的包」，后十三格是别的系统的头，最后一格是 hmgk。
// 字符类带上数字，因为有一个名字叫 7z。
const 认行 = /Yunooka: identify ([a-z0-9]+) ([a-z0-9]+) ([a-z0-9]+) ([a-z0-9]+) ([a-z0-9]+) ([a-z0-9]+) ([a-z0-9]+) ([a-z0-9]+) ([a-z0-9]+) ([a-z0-9]+) ([a-z0-9]+) ([a-z0-9]+) ([a-z0-9]+) ([a-z0-9]+) ([a-z0-9]+) ([a-z0-9]+)/.exec(读到);
const 认前二 = 认行 !== null && 认行[1] === "text" && 认行[2] === "package";
const 认第三 = 认行 !== null && 认行[3] === "package";
// 别的系统的五个头。它们的样本名叫 .bin，内容只有头 —— 而这一格的力气在于
// 「答对了」与「答成 unknown」分得开：一个表没加长的实现在这五格上全是 unknown，
// 而一个把后缀当前缀猜的实现在 .bin 上也会全错。所以名字与内容无关这一条，
// 在这里与 fake.txt 那一格是同一个道理的两个方向。
const 认外五 = 认行 !== null && 认行[4] === "pe" && 认行[5] === "elf"
  && 认行[6] === "macho" && 认行[7] === "zip" && 认行[8] === "dex";
// 另外七个头。它们不落在盘上 —— identify 吃的是「一串字节加长度」，所以这一层不需要
// 文件系统，而那七份样本也就成了第二段里的数据常量。判据要的是「给一个头，它答那个
// 名字」，与那个头从哪来无关。
//
// 验红的办法是把其中一个头改坏一位：改了 rar 的首字节，那一格会变成 unknown，而
// 别的十四格照旧 —— 这正是这一行判据的形状：一格错，只报那一格。
const 认外七 = 认行 !== null && 认行[9] === "gzip" && 认行[10] === "7z"
  && 认行[11] === "rar" && 认行[12] === "pdf"
  && 认行[13] === "png" && 认行[14] === "jpeg" && 认行[15] === "sqlite";

// 第十六格：hmgk（ひめがく）。KID 的音乐输出文件 —— 与 wav、midi 同类，而它需要 KID
// 才能跑。规范在 design/HMGK.txt，字节布局也在那里。
//
// 它进这张表的理由是同一个：前四个字节是魔数，与那十四种一样按字节比。而它多说明一件事 ——
// 这张表里第一次出现「这台机器自己的格式」，前面十五种都是别人的。
const 认外八 = 认行 !== null && 认行[16] === "hmgk";

// 而认出只用到头四个字节。第十六格那份样本按 design/HMGK.txt 的布局写成一份真的头
// （共 64 字节），所以再加一条：按偏移把四个字段读出来。
//
// 三个数写死在样本里 —— 版本 1、BPM 120500、结构段 40、pattern 3 —— 而它们只有按布局
// 算偏移才报得出来：魔数对了之后读错位置，得到的是别的数，而 120500 这样的值凑不出来。
// 所以这一条与上面那一格问的不是同一件事：上面问「认不认得」，这一条问「读不读得懂」。
const 格头 = /Yunooka: hmgk v(\d+) bpm (\d+) struct (\d+) pattern (\d+)/.exec(读到);
const 格成 = 格头 !== null && 格头[1] === "1" && 格头[2] === "120500"
  && 格头[3] === "40" && 格头[4] === "3";

// 嵌入形态：一份 hmgk 被塞在一个 PE 头后面。魔数不在偏移 0，所以「只看头」那套约定
// 在这里不成立 —— 要扫。
//
// 判据要两样东西，缺一不算：外面那层答 pe，里面那份从偏移 256 被扫出来。只答一样不够 ——
// 只答 pe 的实现根本不知道里面有东西，只答 hmgk 的实现则把外面那层漏了。而 256 那个数
// 还额外说明前面 255 个字节都不是魔数。
const 嵌头 = /Yunooka: embed (\w+) hmgk at (\d+)/.exec(读到);
const 嵌成 = 嵌头 !== null && 嵌头[1] === "pe" && 嵌头[2] === "256";

// 屏幕上的第一个字母。把 H 铺在 (100,60) 之后读四个点：左上、右上、中间、以及第 4 行
// 的左端。前两个与该亮，第三个该暗（两竖之间），第四个该亮（中间那一横）。
//
// 为什么要四个点而不是一个：一个把最高位当成最右位的实现也能让某个点亮起来，而它写出来
// 的字是镜像的。方向只有「左端与右端各读一个」才能分开。
const 字行 = /Yunooka: glyph ([0-9A-F]{16}) ([0-9A-F]{16}) ([0-9A-F]{16}) ([0-9A-F]{16})/.exec(读到);
const 字成 = 字行 !== null
  && 字行[1] === "000000000000002F" && 字行[2] === "000000000000002F"
  && 字行[3] === "0000000000000000" && 字行[4] === "000000000000002F";

// 清屏：先画一个字母，把整屏写成 0x05，再读四个点。前三个落在刚画过的位置上，第四个
// (0,0) 从没画过 —— 四个都该是 05。前三个证明清屏盖住了画过的地方，第四个证明它不是
// 只改那几个像素。
//
// 为什么这一格值得单独判：屏幕上有过像素、线、框、字，擦掉从来没有过。没有清屏就没有
// 「一帧」，两次画的东西叠在一起谁也分不开谁是谁。
const 清行 = /Yunooka: clear ([0-9A-F]{16}) ([0-9A-F]{16}) ([0-9A-F]{16}) ([0-9A-F]{16})/.exec(读到);
const 清成 = 清行 !== null
  && 清行[1] === "0000000000000005" && 清行[2] === "0000000000000005"
  && 清行[3] === "0000000000000005" && 清行[4] === "0000000000000005";

// 一行字：两个数字与它们之间的字距。五个点：0 的左上角该暗（顶边从第二位起）、顶边
// 右段该亮、左竖该亮，然后第二个字符上的两点 —— 111 该亮、110 该暗。
//
// 最后两点必须成对，这是这一条的关键：1 顶边有两个连续亮位，所以只读 111 的话，字距
// 改成七时同一像素落到另一个亮位上，判据照样绿 —— 第一版就是这样，它只能测出「偏大」。
// 加上 110 之后，偏小会让它变亮、偏大会让 111 变暗，两个方向才都被问到。
const 字串行 = /Yunooka: text ([0-9A-F]{16}) ([0-9A-F]{16}) ([0-9A-F]{16}) ([0-9A-F]{16}) ([0-9A-F]{16})/.exec(读到);
const 字串成 = 字串行 !== null
  && 字串行[1] === "0000000000000000" && 字串行[2] === "000000000000002F"
  && 字串行[3] === "000000000000002F" && 字串行[4] === "000000000000002F"
  && 字串行[5] === "0000000000000000";

// 字母表：写 H 与 O，读四个点。四个点都落在「亮位与空位的交界」上 —— H 顶边 0x66 的
// 最左列该暗、它右边一位该亮；O 顶边 0x3C 的最左列该暗、它起点右边第二位该亮。
//
// 挑这两个字母是因为它们顶边形状不同（H 的亮位在中间偏两端、O 的在正中），所以一个把
// 字母表基址算错的实现（代码按 0x30 起而表按 0x41 排）会让四个点一起落到别的字上。
const 上行 = /Yunooka: upper ([0-9A-F]{16}) ([0-9A-F]{16}) ([0-9A-F]{16}) ([0-9A-F]{16})/.exec(读到);
const 上成 = 上行 !== null
  && 上行[1] === "0000000000000000" && 上行[2] === "000000000000002F"
  && 上行[3] === "0000000000000000" && 上行[4] === "000000000000002F";

// 多行文本。四个点里前三个验「换行真的发生了」（第二行落在 20 + 10 上），第四个点验
// 「行距是十而不是八」—— 它读第二行那个 0 的最后一行，而行距八时第二行在 y=28，y=37
// 已经在字外面。只读第二行顶部的话两种行距都会读到字，那一点就白算了。
const 行行 = /Yunooka: lines ([0-9A-F]{16}) ([0-9A-F]{16}) ([0-9A-F]{16}) ([0-9A-F]{16})/.exec(读到);
const 行成 = 行行 !== null
  && 行行[1] === "0000000000000000" && 行行[2] === "000000000000002F"
  && 行行[3] === "000000000000002F" && 行行[4] === "000000000000002F";

// 小写：字体只有大写 26 个，所以这一条验「折叠发生在绘制层」。写 "ab"，读三个点：
// A 顶边最左列该暗、A 顶边的 bit4 该亮、第二个字符（b 折成 B）顶边的 bit6 该亮。
//
// 而两个「亮」各自守着一个小写字母 —— 没折叠的话那个字符被当成未知字符跳过，整格是空的。
const 小行 = /Yunooka: lower ([0-9A-F]{16}) ([0-9A-F]{16}) ([0-9A-F]{16})/.exec(读到);
const 小成 = 小行 !== null
  && 小行[1] === "0000000000000000" && 小行[2] === "000000000000002F"
  && 小行[3] === "000000000000002F";

// 包自己写字。到这一格为止，屏幕上的东西全是宿主画的 —— 坐标或者写死、或者由包指定，
// 而内容由宿主决定。这一条换了方向：串、坐标、颜色都是包里的常量，宿主管的只是「照做」。
//
// 串里带一个换行（0x0A），所以这一条同时验「包能写一段话」：第二点落在 120 + 10 上，
// 若换行没实现，0x0A 会被当成未知字符跳过，K 会画在 40 + 8 = 48 上，那一点就是零。
// 第三点在第三行该在的位置上，那里什么都没有 —— 它防的是「每一行都在同一个 y 上累加」。
const 包字行 = /Yunooka: progtext ([0-9A-F]{16}) ([0-9A-F]{16}) ([0-9A-F]{16})/.exec(读到);
const 包字成 = 包字行 !== null
  && 包字行[1] === "000000000000001C" && 包字行[2] === "000000000000001C"
  && 包字行[3] === "0000000000000000";

// 包把宿主递进来的那一行画到屏幕上。上一格画的是包里的常量，这一格画的是运行时从外面
// 进来的东西 —— 一个只能显示自己写死内容的界面，与一块牌子没有区别。
//
// 那一行是信箱盘里的 "echo hello world"，全小写，所以这一条同时验着绘制层的折叠：字体
// 若没有折叠，屏幕上是空白，而 readline 那边一切正常。
//
// 第三点在第十一个字符上（w 折成 W），离起点 88 像素 —— 只读开头两点的话，一个画完第一个
// 字就停的实现照样能过。
const 包回行 = /Yunooka: progecho ([0-9A-F]{16}) ([0-9A-F]{16}) ([0-9A-F]{16})/.exec(读到);
const 包回成 = 包回行 !== null
  && 包回行[1] === "0000000000000000" && 包回行[2] === "000000000000001C"
  && 包回行[3] === "000000000000001C";

// 包画一行假名。上一格的两个字都在内嵌表里，所以它证明的是「包能让屏幕说话」；这一格的
// 两个平假名一个都不在，于是屏幕上每一格亮起来的像素只能来自盘上的字库 —— 那条回落路
// 到上一格为止只有固件自己走（run_utf16_test）。
//
// 两个数与 run_utf16_test 报的一模一样：42 与 21。同一份字库、同样的像素，画的人从固件
// 换成了包 —— 不同意的那个只能是「谁在画」，而像素不该因此变一个点。这就是判据的全部。
//
// 两段而不是三点，是因为这一格要「整块字形都对」。三种坏法各挡住一种：只画第一个字就停
// 的给得出 42、给不出 21；两个都画在同一处的，右段是零；按八列推进的，第二个压在第一个
// 身上，左段 63 而右段仍是 21。
const 包假行 = /Yunooka: progkana (\d+) (\d+)/.exec(读到);
const 包假成 = 包假行 !== null
  && 包假行[1] === "42" && 包假行[2] === "21";

// 包读一份文件，把里面的假名画出来。上一格的串是包里的常量，这一格的串来自盘上的
// kana.txt，于是它压的是 slurp 交回来的那个长度字段。
//
// 两个假名在盘上是四字节、两码元，而 draw_utf16 拿这个长度当循环次数。所以判据是三段：
// 42、21、0。前两个与上一格一样，它们只说明「画得对」；第三个零才是这一格的全部 ——
// 它说读回来的串里真的只有两个码元。长度若错成字节数，第三段会多出两个码元的影子。
const 包假文行 = /Yunooka: progkfile (\d+) (\d+) (\d+)/.exec(读到);
const 包假文成 = 包假文行 !== null
  && 包假文行[1] === "42" && 包假文行[2] === "21" && 包假文行[3] === "0";

// 包从串的中间插进一段字。这是 Carthamus 那三件里「区间读写」的第一块 —— 到这一格为止
// 包能拿到东西、能画出来、能写回去，而这一条证明它能改一样东西，且改出来的是新的一份。
//
// 判据两行缺一不可：宿主打出来的 YunXYZooka，以及包返回的长度十。只看长度不够 —— 一个
// 原样返回原串的实现也给得出七；只看那一串也不够 —— 一个长度算错的实现照样能打出对的字。
// 「Yunooka」七个码元、插进三个，所以是十 —— 这一格第一次红就是因为这里手算成九，而实现
// 从头到尾是对的。两行一起读，错的才分得清是手算还是代码。
const 插入行 = /Yunooka: prog ins -> (\d+)/.exec(读到);
const 插入成 = /(^|[\r\n])YunXYZooka([\r\n]|$)/.test(读到)
  && 插入行 !== null && 插入行[1] === "10";

// 包删掉一段、再取出一段。strins 证明「能插」，这一条证明「能删」与「能取」—— 三者合起来
// 「区间读写」这一件才有形状：一个串加一对位置数字，读一段、换一段、去掉一段。
//
// 「Yunooka」七码元：删 [3,6) 得 Yuna（四），取 [2,7) 得 nooka（五）。判据读三样 ——
// 两行打出来的串、以及返回的四。前两行说位置与数量都算对了，第三个数说新串的长度字也跟着
// 改了：一个只改内容不写长度的实现，在 write 那一步看起来完全正常（write 用的就是长度字），
// 只有这个数抓得住它。
const 剪行 = /Yunooka: prog cut -> (\d+)/.exec(读到);
const 剪成 = /(^|[\r\n])Yuna([\r\n]|$)/.test(读到)
  && /(^|[\r\n])nooka([\r\n]|$)/.test(读到)
  && 剪行 !== null && 剪行[1] === "4";

// 包把一份改过的串写回盘、再读回来。这是编辑器的那个圈第一次闭上 —— 读一份文件、改它、
// 写回去、再读回来，而屏幕上那行字来自第二次读盘。
//
// 它压的东西很具体：save 吃了一辈子指令流里的串常量，而这一格喂给它的是 strins 用
// alloc64 造出来的那份。一条「只认常量区里的指针」的实现在此前每一条判据上都是绿的。
//
// 判据两行：打出来的那串在开头多了一个 "<"，以及包返回的长度二十三。前一行说改过的内容
// 真的落在盘上又被读回来；第二行说长度字跟着走。
const 编辑行 = /Yunooka: prog edit -> (\d+)/.exec(读到);
const 编辑成 = /(^|[\r\n])<Yunooka filesystem ok([\r\n]|$)/.test(读到)
  && 编辑行 !== null && 编辑行[1] === "23";

// 包连按三次键，光标跟着走。到上一格为止，区间读写那三块都是「一次调用、一次改」；而
// 编辑器是「改完接着改下一处」，它要的不是更复杂的区间，是状态 —— 缓冲区与光标各住一个
// 全局，每次按键读它们、改一处、写回去，光标自己加一。
//
// 三种坏法各给出一个不同的串，一条判据分得开：光标前进是 Yun123ooka、光标不动是
// Yun321ooka（三次都插在第 3 位，后插的在前）、缓冲不保存是 3（每次从常量起）。
// 判据读两样 —— 那串与返回的光标六：一个只改串而忘挪光标的实现给出对的串与错的位置。
const 按键行 = /Yunooka: prog keys -> (\d+)/.exec(读到);
const 按键成 = /(^|[\r\n])Yun123ooka([\r\n]|$)/.test(读到)
  && 按键行 !== null && 按键行[1] === "6";

// 包把光标画出来，而位置由 textw 算。到上一格为止光标只是一个数，而编辑器要让人看见它 ——
// 于是它得变成像素坐标，由「前面那些字一共多宽」决定。字有八宽与十六宽两种，所以在第一个
// 假名之后，按八列乘字数的实现就把光标画进字里去了。
//
// 包先画「あい」（x=40、十六宽两个字 = 32），再量它多宽、在 40+32=72 画一个两像素宽的光标，
// 而光标在 y=90、字形在 y=120 —— 两片不重叠，所以那两个点说的是宽度而不是字形。
//
// 判据读 (73,90) 与 (69,90)：(73,90) 该是光标色 2F，(69,90) 该是零。只读第一个点的话，
// 一个把光标永远画在最右边的实现照样能过；两个一起，「宽度算对了」才成立。八列实现把光标
// 放在 56..57，第一个点就是零。
const 光标行 = /Yunooka: progcur ([0-9A-F]{16}) ([0-9A-F]{16})/.exec(读到);
const 光标成 = 光标行 !== null
  && 光标行[1] === "000000000000002F" && 光标行[2] === "0000000000000000";

// 包接住一次输入，把它插进缓冲区。到上一格为止进缓冲区的字都是包自己写死的常量，这一格
// 换掉那个来源：readline 拿到宿主攒的那一行，strsub 从它头上取一个码元，strins 插进光标处，
// 光标前进一格。
//
// 那一行是 "echo hello world"，第一个码元是 'e'，于是 "Yunooka" 在位置 3 插一个 'e' 得
// "Yuneooka"（八个码元），光标从 3 走到 4。
//
// 这一条压的是形状：readline 交出来的串能不能被 strsub 直接吃（两者对同一个「u16 长度加
// 码元」的约定），以及 strsub 取的是码元而不是字节 —— 取字节的话，插进去的会是 0x65 的
// 高半或者一个零。两样都读：打出来的串与返回的光标四。
const 输入行 = /Yunooka: prog press -> (\d+)/.exec(读到);
const 输入成 = /(^|[\r\n])Yuneooka([\r\n]|$)/.test(读到)
  && 输入行 !== null && 输入行[1] === "4";

// 一个包里的一次按键来自信箱。press 那一格的字符来自 readline —— 宿主启动前放好的那一行，
// 一整个进程里它不会变；这一格换掉来源：nextkey 从信箱里取出下一条按键，形状是一个单码元
// 的串，于是走的是与 readline 完全同一条路。
//
// 宿主在第 4 个扇区上放的那一条，键码 0x4D（'M'），于是 "Yunooka" 在位置 3 插一个 'M'
// 得 "YunMooka"。这一格不去加新消息，而是把队头与基准都退回去重读那一条 —— 加消息会让
// 前面那条移窗判据在 wait_arrow 里多等一轮，读数被推到消息行之后，它的正则就找不到了。
//
// 判据读两样：打出来的串与返回的光标四。只读串的话，一个「拿上一格留下的缓冲区继续」的
// 实现也能凑出对的串；光标四说这一格是自己从头初始化、只插了一个字符。
const 信键行 = /Yunooka: prog type2 -> (\d+)/.exec(读到);
const 信键成 = /(^|[\r\n])YunMooka([\r\n]|$)/.test(读到)
  && 信键行 !== null && 信键行[1] === "4";

// 一份多行的文件铺到屏幕上。到这一格为止包里画过的串都是单行，而盘上每一份文本都带换行。
// draw_utf16 认 0x0A、行距十像素，而那条路从来没被一份真文件压过 —— 以前那些串的换行要么
// 在常量里（textline 那个 "O\nK"），要么根本没有。
//
// math.txt 是四行、UTF-16、一百一十八字节（五十九个码元），于是这一格同时压三件事：slurp
// 按码元读、换行真的被认、行距是十六。
//
// 判据只读五段：四段各非零（四行都画了）、第五段是零（没有第五行）。长度不在这里读 ——
// 上一版把它也塞进这条序列里，而「画」与「量」给出的数对不上：屏幕上四行都在，返回的长度
// 是一。所以长度归下一个函数，这一条只管画。
//
// 五段按固定的十六像素切开 —— 一个把换行当普通字符吃掉的实现会让第一行变长、后三行变空，
// 而「按有内容的地方找段」的写法照样数得出四段非零。
const 多行行 = /Yunooka: progml (\d+) (\d+) (\d+) (\d+) (\d+)/.exec(读到);
const 多行成 = 多行行 !== null
  && Number(多行行[1]) > 0 && Number(多行行[2]) > 0 && Number(多行行[3]) > 0
  && Number(多行行[4]) > 0 && 多行行[5] === "0";

// 同一份文件只量长度，不画。两条读数矛盾时先问「它们量的是不是同一个东西」—— 拆成两个
// 函数就是那个问法：同一个 slurp、同一步 len，只是不与 text 挤在一条栈上。
//
// 判据是五十九：按字节读会给一百一十八，而「读错了一半」在屏幕上分不出来（四行还是四行，
// 只是每个字之间夹着一个零）。
const 多长行 = /Yunooka: progmlen (\d+)/.exec(读到);
const 多长成 = 多长行 !== null && 多长行[1] === "118";

// 包按名字启动另一个包的函数。前面那三个桥都写死了「跑哪个包的哪个函数」，它们证明的是
// 「这件事能发生」；这一条补的是「这件事能被程序指定」—— 包名与函数名都是包里两条常量，
// 而固件那一侧一个名字都不知道，它只是把两个串拼成路径、按名字找、再跑。
//
// 判据是那个四十二。它只可能来自 sum —— 那个函数算 40 加 2，而这两个数只存在于包里。
// 于是「名字被当数据用了」与「内层的值过了两重桥」压在同一个数上：换掉任何一条常量，这个
// 四十二就没有了。
const 启动行 = /Yunooka: prog launch -> (\d+)/.exec(读到);
const 启动成 = 启动行 !== null && 启动行[1] === "42";

// 一个包启动一个真的程序。launch 那一格跑的是同一个包里的 sum，那仍然是一次调用；这一条
// 跑的是另一份包里的 main —— 两份包之间只有名字，没有共享的地址空间、偏移表或栈，于是
// 「启动」这个词第一次与「调用」分开。
//
// 屏幕上那一行字是 edit.hmtn 自己读 hello.txt 然后画出来的，而这一层只做了一件事：把两个
// 名字交给 runpkgn。
//
// 判据读两样：返回的宽度（二十二个八宽字符是一百七十六）与光标那一格的颜色。同一个位置
// (20,40)，光标盖住字符就是 2F，没画光标就是字色 0F —— 两个值分得开，而「这个程序真的
// 跑起来了、自己读了文件、自己画了光标」压在这两个数上。
const 程序行 = /Yunooka: prog app -> (\d+) ([0-9A-F]{16})/.exec(读到);
const 程序成 = 程序行 !== null && 程序行[1] === "192" && 程序行[2] === "000000000000002F";

// 包替自己声明它要改的那一段。这是 CARTHAMUS.txt 第二节那句承诺的兑现 —— 它是声明的第一个
// 消费者；在此之前那张表只有固件自己的测试摸得到。
//
// 包里 hold 声明两次：先 (主体 20、文件 1、[800,808))，再 (主体 21、同一个文件、[804,812))。
// 第二条压进第一条的尾巴，所以它该被挡，而挡路的是 20。
//
// 判据读三样：两行与一个数。那个 1 是第一次声明的结果 —— 一个把 claimp 写成总是返回挡路者
// 的实现过不了它，而一个不打印的实现过不了前两行。
const 持行 = /Yunooka: claim ok who=20 at 800,808[\s\S]{0,160}?Yunooka: claim denied who=21 at 804,812 by=20/.exec(读到);
const 持回 = /Yunooka: prog hold -> (\d+)/.exec(读到);
const 持成 = 持行 !== null && 持回 !== null && 持回[1] === "1";

// KID 的第一块：包问「名字 → 扇区」。kidlookup 自己写三行 —— 标记、查得到的扇区号
// （非零）、查不到的 0。宿主那行 prog kidlookup -> 只证明函数被叫起来了；这两行数
// 才是这一格的内容 —— 索引的「有」与「没有」要分得开，而一个把 lookup 写成总是
// 交同一个数的实现，两行会一样，这一条就红。
const 索引行 = /kidlookup\r?\n(\d+)\r?\n(\d+)/.exec(读到);
const 索引成 = 索引行 !== null && Number(索引行[1]) > 0 && 索引行[2] === "0";

// KID 的第二块：包扫根目录。kidscan 自己输出「名字行、数字行」交替 —— 这里认
// 根序的前三个名字（hello.txt、docs、cmd.txt）与它们各自的非零扇区号。只认第一行
// 数字的实现过不了（三个数各不相同），而一个把 lookup 写死一个数的实现也过不了。
const 索引扫行 = /kidscan\r?\nhello\.txt\r?\n(\d+)\r?\ndocs\r?\n(\d+)\r?\ncmd\.txt\r?\n(\d+)/.exec(读到);
const 索引扫成 = 索引扫行 !== null && Number(索引扫行[1]) > 0 && Number(索引扫行[2]) > 0 && Number(索引扫行[3]) > 0;

// 带标题的窗口：把 win 的三层矩形与 text 合起来。屏幕上是第一个「窗口」而不是一块画布。
//
// 三点：(70,84) 是 M 顶边最左列，那里该露出标题栏底色 1C；(71,84) 该是字色 0F；(80,84)
// 是第二个字符 Y 的 bit5，也该是 0F。第一点与后两点是同一件事的两面 —— 字画上去了，而且
// 它周围的底色没被吃掉。只读后两点的话，一个把整条标题栏刷成字色的实现照样能过。
const 标题行 = /Yunooka: progtitle ([0-9A-F]{16}) ([0-9A-F]{16}) ([0-9A-F]{16})/.exec(读到);
const 标题成 = 标题行 !== null
  && 标题行[1] === "000000000000001C" && 标题行[2] === "000000000000000F"
  && 标题行[3] === "000000000000000F";

// 裁剪：字画到窗口外面该消失。包里设了 (60,80)-(260,170) 的裁剪框，然后在 (240,84) 写
// LONG —— 四个字符占 240 到 271，而右边界是 260。
//
// 两点：(241,84) 是 L 顶边的 bit6，该是字色 0F；(261,84) 是 N 顶边的 bit2，那里本来会被
// 画上 0F。第二点前面先被固件写成 05 —— 只有这样「没被覆盖」才是有内容的断言：屏幕那一格
// 本来是零，而零与「裁掉了」在串口上分不开。
const 裁行 = /Yunooka: progclip ([0-9A-F]{16}) ([0-9A-F]{16})/.exec(读到);
const 裁成 = 裁行 !== null
  && 裁行[1] === "000000000000000F" && 裁行[2] === "0000000000000005";

// 窗口里显示一个文件。到上一格为止窗口里的字有两个来源（包里的常量、宿主递进来的一行），
// 这一格是第三个 —— 磁盘上的文件。三个来源合起来，一个文本查看器的形状就齐了。
//
// 这一格只加包，固件一个字没改：slurp 返回的串正是 draw_utf16 吃的那一种形状，而 text
// 已经把两头接起来了。所以「能显示文件」在上一格就已具备，只差有人连起来 —— 连起来的那
// 一句是压栈顺序：slurp 的返回值直接压在 x、y 上面，栈上依次就是 x、y、串、颜色。
//
// 三点：(70,100) 是 Y 顶边最左列，该露出内容区底色 0F；(72,100) 该是字色 2F；(80,100)
// 是第二个字符（u 折成 U）的 bit5，也该是 2F。后两点隔着八像素 —— 「一个字」与「一整行」
// 在这里分得开。
const 文行 = /Yunooka: progfile ([0-9A-F]{16}) ([0-9A-F]{16}) ([0-9A-F]{16})/.exec(读到);
const 文成 = 文行 !== null
  && 文行[1] === "000000000000000F" && 文行[2] === "000000000000002F"
  && 文行[3] === "000000000000002F";

// 写槽：包里第一次能改自己的状态。在 opcode 17 之前，包里的函数都是「读参数、算、返回」
// —— 一个计数器都写不出来，也就一个循环都写不出来。
//
// 包里那个函数四条指令：常量 42、写槽 1、读槽 1、返回。判据的力气在分辨力上：若写槽是
// 空操作，读槽读到的是一格初始值零，返回 0 而不是 42。所以「跑出 42」证明的是写进去了。
const 槽行 = /Yunooka: progset (\d+)/.exec(读到);
const 槽成 = 槽行 !== null && 槽行[1] === "42";

// 循环：包里第一次转起来。二十六条指令，形状是任何语言的第一个循环 —— 槽 0 数次数、
// 槽 1 记当前的 x，每轮画一个方块、x 加二十、计数加一，条件「计数 >= 三」就跳出去。
//
// 这一格没有改一行固件：写槽、真跳、大等三样零件都在前面几格攒好了。所以它是第一件
// 「程序」，而不是又一条指令。
//
// 四个点：三个方块的中心该是 2F，第四个方块本该在的位置该是零 —— 那一点防的是「条件坏了、
// 一直画下去」。返回值与第三个方块是两条独立的证据：一个说循环转了三轮，一个说三轮都画了。
const 环行 = /Yunooka: progloop (\d+) ([0-9A-F]{16}) ([0-9A-F]{16}) ([0-9A-F]{16}) ([0-9A-F]{16})/.exec(读到);
const 环成 = 环行 !== null && 环行[1] === "3"
  && 环行[2] === "000000000000002F" && 环行[3] === "000000000000002F"
  && 环行[4] === "000000000000002F" && 环行[5] === "0000000000000000";

// 全局：包里第一样比一次调用更长寿的东西。槽随帧生死，全局不随 —— 而这个差别在同一个
// 函数里看不出来（槽也能写完再读）。所以判据跨两次 exec：先 globalset 写 7 进第 3 号，
// 再 globalget 读回来。若「全局」其实落在槽里，第二次读到的是空。
//
// 两次之间不清扫，这是有意的：全局的意思正是「不清扫也还在」。
const 局行 = /Yunooka: progglobal (\d+)/.exec(读到);
const 局成 = 局行 !== null && 局行[1] === "7";

// 拖动：同一个 mark 画在两个地方。resetpos 设位置、mark 照全局的位置画、right60 把 x
// 加六十 —— 三次 exec 用同一个包，所以 pkg_base 从头到尾不拨（上一格刚踩过那个坑）。
//
// 两点：第一处在 (40,180) 的方块中心，第二处在 x 加了六十之后的位置。若 mark 忽略全局、
// 把坐标写死，第二次读到的是零。这就是「界面」与「一幅画」的分界：前者同一个东西在两帧
// 之间会变，而变的是它的状态，不是画它的那串指令。
const 拖行 = /Yunooka: progdrg ([0-9A-F]{16}) ([0-9A-F]{16})/.exec(读到);
const 拖成 = 拖行 !== null
  && 拖行[1] === "000000000000002F" && 拖行[2] === "000000000000002F";

// 一帧：擦旧位置、改坐标、画新位置。上一格证明同一个 mark 能画在两处，但旧的那个留在屏幕上
// —— 拖过去就是一路撒方块。这一格补的是顺序。
//
// 四个点，而顺序本身就是内容：mark 之后旧位置是 2F；erase 之后同一处是 00（擦真的发生了）；
// right60 + mark 之后新位置是 2F；再看旧位置仍是 00（擦掉的东西没被谁画回去）。
const 帧行 = /Yunooka: progfrm ([0-9A-F]{16}) ([0-9A-F]{16}) ([0-9A-F]{16}) ([0-9A-F]{16})/.exec(读到);
const 帧成 = 帧行 !== null
  && 帧行[1] === "000000000000002F" && 帧行[2] === "0000000000000000"
  && 帧行[3] === "000000000000002F" && 帧行[4] === "0000000000000000";

// 重绘：同一个函数，两帧画出不同的字。上一格的一帧是宿主依次调三个函数做出来的，而屏幕上
// 画的仍是同一块方块换个地方；这一格要的是内容本身会变。
//
// 四个读数按内容挑，不按方便挑：(73, 84) 是 'O' 顶横的中央，'X' 在那里是空的；(73, 87) 是
// 'X' 中心交叉处，'O' 在那里是空洞。于是同一个 retitle 的两帧在两点上正好互换 ——
// 读数 0F 1C 1C 0F 的顺序就是「先 O 后 X」。
//
// 第二与第三个数同时钉住一件事：擦出来的那一格是标题栏底色，不是零。若重绘时只画新字不刷
// 旧字，第三个数会读到 0F（旧的 O 还在），若擦的是整个屏幕，第一个数也留不住。
// 行头与数字之间允许夹着别的输出，而且这不是宽容，是必要：串口的输出偶发会被前面某一条
// 延迟到达的行插进来（实测两次运行里「三层路径」那一行一次落在本行之前、一次落在行头与
// 数字之间）。四个连续的数才是这一条的内容，行头只是它挂在哪里。
//
// 窗口取 80：插进来的通常是一行短的读数。四个数之后还要有回车换行，这样万一插入的恰好是
// 另一条带十六进制的读数，非贪婪也不会把它当成这一条。
const 题行 = /Yunooka: progretitle[\s\S]{0,80}?([0-9A-F]{16}) ([0-9A-F]{16}) ([0-9A-F]{16}) ([0-9A-F]{16})\r\n/.exec(读到);
const 题成 = 题行 !== null
  && 题行[1] === "000000000000000F" && 题行[2] === "000000000000001C"
  && 题行[3] === "000000000000001C" && 题行[4] === "000000000000000F";

// 过桥：内层包返回的值被原样带回来。已有的「Myon 两包」判据只看内层有没有跑起来，而内层
// 是用 write 说话的 —— 话说完，返回值没人看，所以一个把它永远换成空的 runpkg 也能过那条。
// 这一条看的是没人看的那一半：内层的 echo 返回 7，外层的 bridge 原样带回，宿主读到 7。
const 桥值行 = /Yunooka: progbridge (.+)/.exec(读到);
const 桥值成 = 桥值行 !== null && 桥值行[1].trim() === "7";

// 送值：值不只是能带回来，还能送过去。外层把 7 递进桥，内层读第一个槽、加一、返回 8。
// 三个数各自排除一种可能：1 表示参数根本没到（槽是空，空加一得 1），7 表示参数到了而内层
// 没加一，8 只有一个来路。所以这一个读数同时钉住方向、位置与算术三件事。
const 送值行 = /Yunooka: progbump (.+)/.exec(读到);
const 送值成 = 送值行 !== null && 送值行[1].trim() === "8";

// 重画：一帧里看标志、擦旧、画新、记住新。测试调它两次 —— 第一次位置 (100,60)、标志是 0，
// 第二次位置 (140,90)、标志已是 1。清屏之后宿主先在 (0,0) 画了一块 2F，那是「别人的像素」。
//
// 三点：(0,0) 是第一趟不该碰的记号，(100,60) 是第二趟该擦掉的第一帧左上角，(141,90) 是第二帧
// 的左上角。前两点合起来才是这一格的话 —— 第一次不擦、第二次擦，一个标志位两句话一起成立。
//
// 与 progretitle 同一套宽容：行头与数字之间允许夹着别的输出，窗口八十字符，末尾要有 CRLF。
const 重画行 = /Yunooka: progredraw[\s\S]{0,80}?([0-9A-F]{16}) ([0-9A-F]{16}) ([0-9A-F]{16})\r\n/.exec(读到);
const 重画成 = 重画行 !== null
  && 重画行[1] === "000000000000002F" && 重画行[2] === "0000000000000000"
  && 重画行[3] === "000000000000001F";

// 移位：窗口的位置来自全局 10 与 11，而不是包里的常量。测试先清屏再画，所以三点只可能来自
// 这一次调用：(100,60) 是新窗口的左上角（底色 1F），(110,70) 是它的标题栏（1C），
// (60,80) 是旧窗口的左上角（00）。
//
// 第三点落的位置有讲究：它必须「旧窗口有、新窗口没有」。第一版挑的是 (160,86)，那是旧窗口
// 标题栏的中央 —— 可它同时落在新窗口的内容区里（两个位置互相重叠，100,60 起的窗口盖到了
// 那里），于是正确实现的读数也是 0F，判据红在一个选错的点上。新窗口从 x=100 起，旧窗口
// 左上角在 x=60，隔着四十列，两个窗口在那里不相交。
const 移位行 = /Yunooka: progshift[\s\S]{0,80}?([0-9A-F]{16}) ([0-9A-F]{16}) ([0-9A-F]{16})\r\n/.exec(读到);
const 移位成 = 移位行 !== null
  && 移位行[1] === "000000000000001F" && 移位行[2] === "000000000000001C"
  && 移位行[3] === "0000000000000000";

// 两值：两个值一起过桥。外层压 30 与 13，内层的 sum2 把它们加起来，带回 43。
// 43 排除的东西比前几格多：只送到 30 会读到「30 加残留」，只送到 13 会读到「13 加残留」，
// 两个都没送到读到残留自己 —— 三种都不会凑巧是 43。
const 两值行 = /Yunooka: progsum (.+)/.exec(读到);
const 两值成 = 两值行 !== null && 两值行[1].trim() === "43";

// 顺序：减法不交换，于是「谁落进哪个槽」第一次有判据。50 减 8 得 42；顺序反了得 -42；
// 只送到一个得「那个数减残留」。三种情况各有各的数，一个读数全部分得开 —— 而加法那一格
// 恰恰说不出这句：顺序反了，和还是那个和。
const 减序行 = /Yunooka: progsub (.+)/.exec(读到);
const 减序成 = 减序行 !== null && 减序行[1].trim() === "42";

// 落点：内层拿到的两个值是坐标。bridge4 从全局 12 与 13 取位置送过桥，内层的 drawat 读槽 0
// 与槽 1、直接在它们上面画一个 'A'。
//
// 三点里第二点最要紧：'A' 的顶行是 0x18，只在中间两格亮，所以 (x+3,y) 有字而 (x,y) 是空的
// —— 「画了」与「画在哪儿」一次读完。第三点来自第二次调用给的另一组坐标；内层若把坐标写死，
// 两次就会落在同一处，它读到的会是 00。
const 落点行 = /Yunooka: progdraw[\s\S]{0,80}?([0-9A-F]{16}) ([0-9A-F]{16}) ([0-9A-F]{16})\r\n/.exec(读到);
const 落点成 = 落点行 !== null
  && 落点行[1] === "000000000000002F" && 落点行[2] === "0000000000000000"
  && 落点行[3] === "000000000000002F";

// 尺寸：宽与高也来自全局。判据用一个非默认尺寸 160x70，读窗口的两只角：(259,129) 是内角
// （100+160-1, 60+70-1），应当是底色 1F；(260,130) 是外角，应当在窗口外面，也就是 00。
//
// 只读内角的话，一个画成 200x90 的实现照样能过 —— 它盖住了内角。外角才是这一条的判据。
const 尺寸行 = /Yunooka: progsize[\s\S]{0,80}?([0-9A-F]{16}) ([0-9A-F]{16})\r\n/.exec(读到);
const 尺寸成 = 尺寸行 !== null
  && 尺寸行[1] === "000000000000001F" && 尺寸行[2] === "0000000000000000";

// 高位：全局区扩到三十二格。编号 20 在旧的十六格之外、新的三十二格之内，判据读 5。
// 若表还是十六格，编号 20 会落到 global_vals 里别的格子上（一组说不清来处的旧值），读数就
// 不会是 5 —— 上一格验红时读到 1，走的正是这条越界的路。
const 高位行 = /Yunooka: proghigh (.+)/.exec(读到);
const 高位成 = 高位行 !== null && 高位行[1].trim() === "5";
// 两窗：屏幕上第一次有两个窗口，而它们各有自己一组全局 —— 位置 16/17、尺寸 18/19、
// 旧位置 24/25、标志 21。三点各占一个区、互不重叠：第一点是第一窗口的左上角（它必须
// 在第二个窗口画过、挪过之后仍是底色），第二点是第二窗口的旧左上角（挪走之后该空），
// 第三点是它的新左上角。
// 验红那一次把 redraw2 擦旧的宽高从 18/19 换成第一窗口的 7/8，于是读数从 1F 00 1F 变成
// 00 00 1F —— 第二窗口一挪，擦的范围伸进第一窗口。
const 两窗行 = /Yunooka: progtwo[\s\S]{0,80}?([0-9A-F]{16}) ([0-9A-F]{16}) ([0-9A-F]{16})\r\n/.exec(读到);
const 两窗成 = 两窗行 !== null
  && 两窗行[1] === "000000000000001F" && 两窗行[2] === "0000000000000000"
  && 两窗行[3] === "000000000000001F";
// 移窗：窗口的位置由一次真的按键改掉。路分三段 —— 主机送扫描码、宿主读 8042 的 0x60 并把
// 方向键的第二个字节写进全局 22、包里的 keymove 判「这是右键」把全局 16 加八再调 redraw2。
// 判据三点：(90,20) 是窗口右边界内侧 —— 只在位置真的到了 36 时才亮，窗口宽六十，起点
// 20 时右边界 79、28 时 87，都盖不到九十；(28,20) 是第一次的位置，第二次该把它擦掉；
// (100,60) 是第一窗口的左上角，从头到尾没有人碰过它。
// 第一版那点读的是 (36,20)，而它分不开「没挪」与「只挪一次」：窗口只要到过 28，36 就落在
// 它里面。验红时读到 1F 1F 1F —— 三种坏法共用一个读数，等于没问。
const 移窗行 = /Yunooka: progmove[\s\S]{0,80}?([0-9A-F]{16}) ([0-9A-F]{16}) ([0-9A-F]{16})\r\n/.exec(读到);
const 移窗成 = 移窗行 !== null
  && 移窗行[1] === "000000000000001F" && 移窗行[2] === "0000000000000000"
  && 移窗行[3] === "000000000000001F";
// 事件行：一次按键成为一行带源与目标的记录。四个字段 —— 源 id、种类、负载、目标窗口。
// 而源与目标来自全局 26 与 27，这一格刚把它们写成 1 与 2 —— 所以「src=1 target=2」证明
// 那两个字段有来处，而不是宿主写死的两个常数。payload 是一次方向键的第二个字节（4B 或 4D）；
// 等不到键时它是零，判据就红。
// 验红那一次把源那一格改成 3，读数变成 src=3，判据红 —— 于是这一行确实来自全局。
const 事件行 = /Yunooka: event src=1 kind=key payload=([0-9A-F]{16}) target=2/.exec(读到);
const 事件成 = 事件行 !== null && /004B|004D/.test(事件行[1].slice(-4));
// 未登记被拒：源 2 不在登记表里，它送来的那次按键被挡下，而串口上留一行拒绝。
// 判据分两半，后一半是承重的那一半：整份串口里不该出现任何 event src=2。
// 一个「打了拒绝行、却仍然把事件放过去」的实现，前一半每个字段都对 —— 它打的那一行
// 与真的拒绝一模一样，只有把整份输出读完才分得开。两次按键送的是同一个键，所以这一格
// 只差源 id 一格：源 1 那一行进事件行，源 2 那一行只留拒绝。
const 拒行 = /Yunooka: input src=(\d+) rejected=(\w+)/.exec(读到);
const 拒成 = 拒行 !== null && 拒行[1] === "2" && 拒行[2] === "unregistered"
  && !/Yunooka: event src=2 kind=/.test(读到);
// 未绑定被拒：同一个源 2，这一次它登记了、却没有绑主人，理由换成 unbound。
// 判据一次说三件事：两行拒绝都在（同一个源的两种状态）、两行的理由不同、两次都没有
// event src=2。第三件是上一格那条否证的延伸 —— 这一格也可能「打了 unbound 却照样放行」，
// 而那种实现打的那一行依然完全正确。
// 用同一个源 id 是有意的：把「谁被拒」那一格固定住，剩下能变的只有理由。两个不同的源
// 各报一种理由，也能过，而那证明不了「同一份身份在两种状态下被区别对待」。
const 拒集 = [...读到.matchAll(/Yunooka: input src=(\d+) rejected=(\w+)/g)].map((m) => [m[1], m[2]]);
const 未登行 = 拒集.some(([id, why]) => id === "2" && why === "unregistered");
const 未绑行 = 拒集.some(([id, why]) => id === "2" && why === "unbound");
const 绑成 = 未登行 && 未绑行 && !/Yunooka: event src=2 kind=/.test(读到);
// 工程失活：同一个工程的四条判决 —— 没名字、失活、被信任、接受。
// 判据把四行当成一条序列来读，而不是四个独立的正则：一个「每次都报 untrusted」的实现，
// 四行里有三行单看都像个正常答案，只有序列能说明第三次之后状态真的变了。
// 第二行是这一条的重心 —— 一个逐次查清单的实现会在那里再报一次 untrusted，而正确的
// 实现报 inactive。两行字不同，而那不是措辞的差别，是两种实现的差别。
const 工程行 = [...读到.matchAll(/Yunooka: project 3 (\w+)/g)].map((m) => ["3", m[1]]);
const 工成 = 工程行.length === 4
  && 工程行[0][1] === "untrusted" && 工程行[1][1] === "inactive"
  && 工程行[2][1] === "trusted" && 工程行[3][1] === "accepted"
  && /Yunooka: project 3 accepted src=13/.test(读到);
// 准入：工程 4 先被信任，但还没有准入标记时请求控制器应当报 unadmitted；写入标记之后
// 同一请求才 accepted 并建出控制器 14。准行只认工程 4，免得与工程 3 的四行混在一起。
const 准行 = [...读到.matchAll(/Yunooka: project 4 (\w+)/g)].map((m) => m[1]);
const 准入成 = 准行.length === 3
  && 准行[0] === "trusted" && 准行[1] === "unadmitted" && 准行[2] === "accepted"
  && /Yunooka: project 4 accepted src=14/.test(读到);
// 撤销：工程 5 信任、准入、建出控制器 15；撤之前控制器 15 能发事件，撤之后请求报 revoked，
// 而同一个控制器 15 的下一次事件只剩 rejected=revoked —— 撤销是沿工程 → 控制器传下去的。
const 撤行 = [...读到.matchAll(/Yunooka: project 5 (\w+)/g)].map((m) => m[1]);
const 撤销成 = 撤行.length === 3
  && 撤行[0] === "trusted" && 撤行[1] === "accepted" && 撤行[2] === "revoked"
  && /Yunooka: project 5 accepted src=15[\s\S]*?Yunooka: event src=15 kind=key[\s\S]*?Yunooka: project 5 revoked[\s\S]*?Yunooka: input src=15 rejected=revoked/.test(读到);
// 准入记录：八格逐项对上，且裁断的 OnlySign 签名通过、翻一位之后被拒。
const 准记行 = /Yunooka: admit record subject=6 kind=1 digest=9E3779B97F4A7C15 reaction=1 refused=2 verdict=1 judge=1 time=20261229/.exec(读到);
const 记成 = 准记行 !== null && /Yunooka: admit sig ok=1 bad=0/.test(读到);
// 伪装可被识破：两个工程同名、只有签名在清单里。三行成对读 —— 名字 1 属于签名 7
// （第一行），所以它请求时被接受（第二行）；签名 8 也报名字 1 时被挡下（第三行）。
// 判据的灵魂是「三行的名字相同」：没有那一格，两行只是两个无关工程的结论。
// 而它的验红方式与前面几格不同 —— 把查找从签名改成名字，第三行会变成 accepted，
// 因为名字 1 确实在清单里。一个按名字判断的实现在前面每一格都能通过。
const 伪行 = [...读到.matchAll(/Yunooka: disguise sig=(\d+) name=(\d+) (\w+)/g)].map((m) => [m[1], m[2], m[3]]);
const 伪成 = 伪行.length === 3
  && 伪行[0][0] === "7" && 伪行[0][2] === "trusted"
  && 伪行[1][0] === "7" && 伪行[1][2] === "accepted"
  && 伪行[2][0] === "8" && 伪行[2][2] === "untrusted"
  && 伪行.every(([, name]) => name === "1")
  && /Yunooka: disguise sig=7 name=1 accepted src=17/.test(读到);
// 注册是全有或全无：一份完整的、两份各缺一项的 —— 而两道不同的缺项必须给出同一行字。
// 判据要的比较是逐字节相等，不是「都以 denied 开头」：一个把缺项写进那一行的实现同样能
// 拒绝，而它送出的正是一个可以逐项收敛的信号 —— 改一位、看行变不变。三行还必须各就各位：
// 第一行与后两行不同，否则一个「全都说同一句话」的实现也能过。
const 注行 = 读到.match(/Yunooka: register (?:ok|denied)[^\r\n]*/g) || [];
const 注成 = 注行.length === 3
  && 注行[0] === "Yunooka: register ok"
  && 注行[1] === 注行[2]
  && 注行[1] !== 注行[0];
// 失败不留状态、也不锁定。三行按顺序：denied、denied、ok。
// 第二行是「不留状态」那一半 —— 第一次缺签名位，第二次只给签名位，一个记住了「前两位
// 已经对了」的实现会让第二次成功。第一行与第三行合起来是「不锁定」：连着两次失败之后，
// 完整的一份仍然成功。少了第二行，判据只测了「没锁死」；少了第三行，它只测了「没记住」。
const 锁行 = 读到.match(/Yunooka: nolock (?:ok|denied)[^\r\n]*/g) || [];
const 锁成 = 锁行.length === 3
  && 锁行[0] === "Yunooka: nolock denied"
  && 锁行[1] === "Yunooka: nolock denied"
  && 锁行[2] === "Yunooka: nolock ok";
// 声明：一段内容被一个主体占着，别人写同一段就被挡。
//
// 五行的顺序就是那个故事：占住 [0,8)、撞上它的 [4,12) 被挡、紧贴着的 [8,12) 放行、
// 释放、于是 [0,4) 也放行。逐字节比，不是「都以 claim 开头」—— 坐标必须对。
//
// 中间那两行合起来才是判据的灵魂：一个「谁声明过就全锁」的实现能过第二行、过不了第三行；
// 一个「什么都不锁」的实现能过第三行、过不了第二行。只留一行的话，两种错都能混过去。
// 正则只收 ok / denied / released 三种 —— 「表满」那一行也是 claim 开头，而它不属于
// 这个故事：放进来的话下面 期行 = 声行.slice(5) 会多出一项，而那一条会因此变红，
// 红得毫无道理。分类要靠形状分，不靠位置分。
// 只收主体 2 与 3 的行：这两条链（区间冲突与到期）用的就是这两个号，而 run_prog_hold_test
// 替自己声明时用的是 20 与 21 —— 它也从内核那里拿到两行 claim，而那两行不属于这个故事。
// 两种形状分别收：ok 与 denied 带「who=N at 起,止」，而 released 只有「who=N」—— 少收后者
// 会把到期那组的四行挤到前面来；多收前者会把 hold 的两行（主体 20 与 21）算进这个故事。
const 声行 = [...读到.matchAll(/Yunooka: claim (?:ok|denied) who=[23] at[^\r\n]*|Yunooka: claim released who=[23][^\r\n]*/g)].map((m) => m[0].trim());
const 声成 = 声行.length >= 5
  && 声行[0] === "Yunooka: claim ok who=2 at 0,8"
  && 声行[1] === "Yunooka: claim denied who=3 at 4,12 by=2"
  && 声行[2] === "Yunooka: claim ok who=3 at 8,12"
  && 声行[3] === "Yunooka: claim released who=2"
  && 声行[4] === "Yunooka: claim ok who=3 at 0,4";
// 表满：六十四条全占掉，第六十五条被拒。
//
// 两个数要一起看 —— 占进去的是六十四，而第六十五条的返回值是零。只验其中一个，
// 另一半就没人验：一条永远装得下的表也能让「占进去六十四」成立，而一条上限更小的表
// 会让「第六十五条被拒」提前成立。所以还要第三条读数 early 不出现：没到六十四就满，
// 那是上限比声明的少，与「满了」是两件事。
const 声明满行 = /Yunooka: claim full (\d+) (\d+)/.exec(读到);
const 声明满早行 = /Yunooka: claim early full at (\d+)/.exec(读到);
const 声明满成 = 声明满行 !== null && 声明满行[1] === "64" && 声明满行[2] === "0"
  && 声明满早行 === null;
// 署名：一条既定的声明带着宿主的签名，而客人机把它验过去。
//
// 这一条与前几条不同：它证明的不是「区间被守住」，而是「一条声明能说清是谁说的」。
// 声明的消息是五个 u32（主体、文件、起、止、截止），定宽而不是分隔符 —— 分隔符会出现
// 在字段里，而那会让一条合法的署名去担保一条它没签过的声明。
//
// 验签复用第三环那一套：两条路要的是同一件事，共用一份实现意味着换曲线只改一处。
const 声明签行 = /Yunooka: claim signed (ok|bad|badsig|nomm)/.exec(读到);
const 声明签成 = 声明签行 !== null && 声明签行[1] === "ok";
// 到期：同一条声明，截止之前挡人，过了截止不挡。
//
// 第三行是第一行的复述 —— 同一对所有者与区间又 ok 了一次，只是这次截止在过去。如果实现把
// 「有声明就挡」写死，第四行会变成 denied 而第三行仍然 ok；如果它把「过期」做成「从来没
// 写进去」，第三行会变 denied。两处都要对才行。
const 期行 = 声行.slice(5);
const 期成 = 期行.length === 4
  && 期行[0] === "Yunooka: claim ok who=2 at 0,8"
  && 期行[1] === "Yunooka: claim denied who=3 at 4,12 by=2"
  && 期行[2] === "Yunooka: claim ok who=2 at 0,8"
  && 期行[3] === "Yunooka: claim ok who=3 at 4,12";
// 绝对时间：读一次、走两秒、再读一次，差必须是二。
//
// 钉两件事：起点落在一个合理的一天之内（0 到 86399），以及差正好是二。第二件事才是判据
// 的灵魂 —— 一个永远返回同一个数的实现能过第一件、过不了第二件；而一个每次调用都加一的
// 实现能过第二件、过不了几轮之后的第一件。两件都要。
//
// 这里刻意用 RTC 等 RTC 而不是用 ticks：这一段验的是「这个数会随时间走两格」，不是
// 「ticks 会走」。用 ticks 等，就把被测的东西换成了量它的尺。
const 时行 = /Yunooka: rtc start=(\d+) delta=(\d+)/.exec(读到);
// 区块：给一个码点，说出它在哪一块。三个码点，第三个在 BMP 之外。
//
// 三个而不是一个：一个「永远返回同一个名字」的实现能过第一条、过不了后两条。而第三个
// 同时证明表里的起点与终点用的是完整的三十二位，不是被截断过的那一截。
const 块行 = [...读到.matchAll(/Yunooka: block ([0-9A-F]+) (\w+)/g)].map((m) => [m[1], m[2]]);
const 块成 = 块行.length === 3
  && 块行[0][0].endsWith("0041") && 块行[0][1] === "Basic_Latin"
  && 块行[1][0].endsWith("3042") && 块行[1][1] === "Hiragana"
  && 块行[2][0].endsWith("1D100") && 块行[2][1] === "Musical_Symbols";
// 字库：盘上那一份被按名字找到、魔数对、按码点查得到、字节能画成像素。
//
// 三条读数分开报，因为它们是三件事：名字查得到不等于内容对，内容对也不等于结构读对了，
// 而结构读对了更不等于它画得出来。码点 0x41 是「按名字查出来的」—— 客人机拿 'A' 去问
// 索引层，再把位图前面那四字节读回来；这一步不是把 'A' 打一遍，所以它验得到偏移。
//
// 长度判「头与魔数两处一致，且明显大过那个四字形的旧样本」，不写死 1916：那个数是
// 区块大小的函数（九十五个字形，每条二十字节，加十六字节头），而写死它会在换区块时
// 变成一句假话。
const 字头行 = /Yunooka: font sec=(\d+) len=(\d+)/.exec(读到);
const 字魔行 = /Yunooka: font magic ok len=(\d+)/.exec(读到);
const 字码行 = /Yunooka: font cp ([0-9A-F]{16})/.exec(读到);
// 十六宽的字形：宽度是数据的一部分，而这一行证明它被读到了。
// 「あ」在 U+3042，Unifont 给它十六宽（每行两字节、三十二字节位图）。判两个数：
// 码点是被查出来的，宽度是从条目头里读出来的。如果实现把宽度当常数八，跳条目的
// 步长就会错 —— 那会让这一条要么找不到、要么读到别人的字形，两种都红得出来。
const 字宽行 = /Yunooka: font wide ([0-9A-F]{16}) ([0-9A-F]{16})/.exec(读到);
const 字宽成 = 字宽行 !== null
  && 字宽行[1] === "0000000000003042"
  && 字宽行[2] === "0000000000000010";
const 字体成 = 字头行 !== null && 字魔行 !== null && 字头行[2] === 字魔行[1]
  && Number(字头行[2]) > 100
  && 字码行 !== null && 字码行[1] === "0000000000000041"
  && 字宽成;
// 端到端：盘上那个字形被画到屏幕上，再读回四个点。
//
// 画的是 'A'，十六行是 0000 0000 1824 2442 427E 4242 4242 0000：
//   (40,40) 行 0 是 0x00，必暗
//   (43,44) 行 4 是 0x18，第 3 列，必亮
//   (41,49) 行 9 是 0x7E，第 1 列，必亮 —— 而它在第九行，所以「只画上八行」的实现
//           过不了这一点。这一格的全部意义就在这一点上。
//   (40,55) 行 15 是 0x00，必暗 —— 下半也是清过再画的，不是没碰
//
// 四个点都跟着字形走，不跟着常量走：换一个字形它们要跟着换，那时这一条会红，而红得
// 有道理。清块发生在画之前，所以读回来的暗是真的暗。
const 字画行 = /Yunooka: font draw ([0-9A-F]{16}) ([0-9A-F]{16}) ([0-9A-F]{16}) ([0-9A-F]{16})/.exec(读到);
const 字画成 = 字画行 !== null
  && 字画行[1] === "0000000000000000"
  && 字画行[2] === "000000000000002F"
  && 字画行[3] === "000000000000002F"
  && 字画行[4] === "0000000000000000";

// 十六宽的字形画到屏幕上：这一条证明「每行几字节」不是一个写死的数。
//
// 「あ」的十六行里，行 4 是 0001111100000000（列 3 有笔画），行 9 是 0001010100001000
// （列 12 在右半边）。所以四个点里第三个是这一格的全部意义 —— 只画八列的实现到不了
// 列 12，而它还能通过前两个点，因为左半边照样画得对。
const 字宽画行 = /Yunooka: font wide draw ([0-9A-F]{16}) ([0-9A-F]{16}) ([0-9A-F]{16}) ([0-9A-F]{16})/.exec(读到);
const 字宽画成 = 字宽画行 !== null
  && 字宽画行[1] === "0000000000000000"
  && 字宽画行[2] === "000000000000002F"
  && 字宽画行[3] === "000000000000002F"
  && 字宽画行[4] === "0000000000000000";
const 时成 = 时行 !== null
  && Number(时行[1]) >= 0 && Number(时行[1]) < 86400
  && Number(时行[2]) >= 2 && Number(时行[2]) <= 4;// 信箱：运行时的第二条输入路。它要紧的地方在于这一条不是键盘送来的 —— 这一趟没有人按键，
// 宿主改的是第二块盘的序列号，而客人机在空转里读到了它。源 5 是信箱这一路的约定编号，
// 与键盘的 1 只差一格；键码走的是同一个 wait_arrow 与同一个 arbitrate，所以这一行与键盘
// 那一行形状完全一样 —— 第八条判据（同级）要的正是那个形状，而这一格先立它自己的那一半。
const 信活行 = /Yunooka: event src=5 kind=key payload=([0-9A-F]{16}) target=2/.exec(读到);
const 信活成 = 信活行 !== null && /004D/.test(信活行[1].slice(-4));
// 同级（第八条）：同一个窗口被两条路各操作一次，两趟读数完全相同，事件行只差源 id。
//
// 这一条挂起过一轮，等的就是时钟。当时挡路的是：第一趟必须由键盘送，而键盘键要等宿主
// 「看到握手之后再送」—— 宿主每 150 毫秒读一次串口，而那时 wait_arrow 的预算数的是循环
// 次数，在虚拟机上几十毫秒就烧完，键总在放手之后才到。调预算（200 万、2000 万、2 亿）
// 是猜，读数没有变好，只把第一趟从几十毫秒拉成几十秒。
//
// 现在预算由 rdtsc 量，于是这一条又能往下推一步，而推下去之后红在一个新的地方：
// 键盘那一趟等满三乘十的十次方个计数，仍然没有键。同一段代码、同一个送法在相邻的
// 「事件行」那一处，用默认预算（六乘十的八次方）就等到了 —— 所以差别不在等待长度上，
// 在那一次宿主自己的处境里。这一条因此再挂起一次，而这次挂起比上一次值钱：上一轮分不清
// 「预算不足」与「键没来」，这一轮分得清。剩下要量的是宿主那一侧的一个数：从看到
// same ready 到 vbox 返回之间有多少毫秒。
//
// 判据读三样东西：
//   一、两行 same 的三点逐字相同 —— 两条路给了界面同一个结果；
//   二、第 1 点是空的（窗口挪走之后老位置不留色），第 2 与第 3 点都以 1F 结尾
//       （新位置画对了：一个在它左边一格，一个在它里面）。
//   三、两行 event 的 target 都是 3（这一格专用的编号，别处不用），src 一个是 1、
//       一个是 5，而 payload 相同。少了第三样，前两样只证明「某个实现画对了」。
const 同甲 = /Yunooka: same a ([0-9A-F]+) ([0-9A-F]+) ([0-9A-F]+)/.exec(读到);
const 同乙 = /Yunooka: same b ([0-9A-F]+) ([0-9A-F]+) ([0-9A-F]+)/.exec(读到);
const 同事件 = [...读到.matchAll(/Yunooka: event src=(\d) kind=key payload=([0-9A-F]+) target=3/g)]
  .map((m) => [m[1], m[2]]);
const 同成 = 同甲 !== null && 同乙 !== null
  && 同甲.slice(1).join(" ") === 同乙.slice(1).join(" ")
  && /^0+$/.test(同甲[1])
  && /1F$/.test(同甲[2]) && /1F$/.test(同甲[3])
  && 同事件.length === 2
  && 同事件[0][0] === "1" && 同事件[1][0] === "5"
  && 同事件[0][1] === 同事件[1][1];
// 每源一个焦点：从 focus ready 到 focus px 之间切出两条事件，源 1 的 target 是 1、
// 源 5 的 target 是 2；四个像素点分别看两个窗口挪走了没有 —— 旧位置该空，新位置该有底色。
const 焦段 = /Yunooka: focus ready([\s\S]*?)Yunooka: focus px ([0-9A-F]{16}) ([0-9A-F]{16}) ([0-9A-F]{16}) ([0-9A-F]{16})/.exec(读到);
const 焦事件 = 焦段 ? [...焦段[1].matchAll(/Yunooka: event src=(\d) kind=key payload=([0-9A-F]{16}) target=(\d)/g)]
  .map((m) => [m[1], m[2], m[3]]) : [];
const 焦点成 = 焦段 !== null
  && 焦事件.length === 2
  && 焦事件[0][0] === "1" && 焦事件[0][2] === "1" && /004D$/.test(焦事件[0][1])
  && 焦事件[1][0] === "5" && 焦事件[1][2] === "2" && /004D$/.test(焦事件[1][1])
  && 焦段[2] === "0000000000000000" && 焦段[3] === "000000000000001F"
  && 焦段[4] === "0000000000000000" && 焦段[5] === "000000000000001F";
// 写：造一个不存在的名字、写一段只有这里才有的字节、再按路径打开它。
// 判据是那段内容本身 —— 而且 files 的列表里也要多出这个名字，因为「目录里多了一条」
// 与「数据落对了地方」是两件事，两件都得成立。
const 写行 = /Yunooka: wrote -> (.+)/.exec(读到);
// 判据要求那一段内容本身，以及 files 的列表里多出这个名字。
// 列表那一半不能用写死的全名串：盘上每加一个文件它就会红一次，而红的理由与「写」无关。
// 这里只要求「以 hello.txt docs 开头的那一行里出现 new.txt」。
// 列表那一半有两个形状：正常启动是「hello.txt docs … new.txt」，补丁那一趟是
// 「docs cmd.txt … new.txt … hello.txt」—— 修好的那一份被追加到末尾。两者都证明
// new.txt 真的进了目录，而后者还额外证明修补动过目录（否则 hello.txt 不会挪位）。
const 写列表 = 补丁模式
  ? /docs cmd\.txt[^\r\n]*new\.txt/.test(读到)
  : /hello\.txt docs[^\r\n]*new\.txt/.test(读到);
const 写成 = 写行 !== null && 写行[1].trim() === "Yunooka wrote this" && 写列表;
// 家庭组第一步：共享是目录条目上的一个位。走两遍，两遍都只该有一条 ——
// 「往清单里加一条」的实现走两遍会出现两个 docs，而那样第一次也是对的。
const 共集 = [...读到.matchAll(/Yunooka: shares ([^\r\n]*)/g)].map((m) => m[1].trim());
const 共成 = 共集.filter((x) => x === "docs dir").length === 2;
// 共享与边界见面：β 上的共享在「不是一家人」时被挡住、加入之后列得出来。
// 挡住的判据是那一行 not family，不是「没有条目」—— 一块盘上本来就可能一条共享都没有，
// 那种空与这种空看起来一样。
const 家共行 = /Yunooka: shares 0000000011111111 not family/.test(读到);
const 家共列 = /Yunooka: shares 00000000594B4E52 hello\.txt file/.test(读到);
const 家共成 = 家共行 && 家共列;
// 网卡：PCI 配置空间里 vendor 与 device 两个数由硬件自己给出。8086:100E 是 Intel E1000，
// 也就是 --nictype1 指定的那一块。读对它，说明「网卡在这台机器上，而这条总线读得通」。
const 网行 = /Yunooka: pci dev (\d+) ([0-9A-F]+)/g;
const 网集 = [...读到.matchAll(/Yunooka: pci dev (\d+) ([0-9A-F]+)/g)].map((m) => [m[1], m[2]]);
const 网成 = 网集.some(([dev, id]) => id.endsWith("100E8086"));
// 家庭组的边界：两块盘超块里的家 ID。判据要两个数都读对、而且结论是不一家人 ——
// 两块盘故意不同（build 与 run.mjs 各写一个），否则「比较过」与「没比较」分不开。
const 家行 = /Yunooka: home ([0-9A-F]+)/.exec(读到);
const 贝行 = /Yunooka: beta ([0-9A-F]+) (family|not family)/.exec(读到);
const 家成 = 家行 !== null && 家行[1] === "00000000594B4E52"
  && 贝行 !== null && 贝行[1] === "0000000011111111" && 贝行[2] === "not family";
// 加入：把主盘的家写进第二块盘。判据是同一个比较的结论翻过来 ——
// 同一段代码、同一个读法，只有盘上的数变了。这比「又打印了一次 family」结实得多。
const 贝集 = [...读到.matchAll(/Yunooka: beta ([0-9A-F]+) (family|not family)/g)]
  .map((m) => [m[1], m[2]]);
const 加成 = 贝集.length === 2
  && 贝集[0][0] === "0000000011111111" && 贝集[0][1] === "not family"
  && 贝集[1][0] === "00000000594B4E52" && 贝集[1][1] === "family";
// shell 的解释那一半：盘上的 cmd.txt 里写着一行 files，它要认出来并回答。
// 判据是三步都在：提示符打出来、命令被回显、根目录的三个名字按顺序列出来。
// 只验提示符的话，一个只会打字的实现照样能过。
const 壳行 = /Yunooka: shell> files/.exec(读到);
// 正常启动：hello.txt 是目录第一条，所以三个名字连着出现。
// 补丁那一趟：修好的 hello.txt 排在末尾，于是 docs 与 cmd.txt 在前、hello.txt 在后。
// 两种形状都证明「列的是盘上那份目录、而且整份都列了」；补丁那条还额外证明修补
// 往目录里真的加了一条，而不是把 docs 改成了 hello.txt。
const 列行 = (补丁模式
  ? /docs cmd\.txt[^\r\n]*hello\.txt/
  : /hello\.txt docs cmd\.txt/).exec(读到);
const 壳成 = 壳行 !== null && 列行 !== null;
// repl 的前半：盘上 repl.txt 里是一个函数名（块长），按名字找它、跑它、把值打出来。
// 判据是那个数：256 只有真的按名字找到了块长、并且跑出它的常量才拿得到（73058 种子
// 去重后块长 唯一，返回 256；旧种子两个定义那条 512 读数已退役）。
// 名字本身在串口上打不出来（UTF-16 的汉字），所以那一行打的是码元数 —— 2。
const 求值行 = /Yunooka: repl> 2 units -> (\d+)/.exec(读到);
const 重求成 = 求值行 !== null && 求值行[1] === "256";
// 「除」这条操作码自己的判据：一段四条的迷你流（常量 π、常量 2、除、返回）。
// run_math 里的平均也走同一份 div_f64，但那证明不了 exec 的分发表认操作码 6 ——
// 分发表漏了这一条，average 那一行照样是绿的。六位小数，1.5707963267948966 舍成 1.570796。
const 除行 = /Yunooka: div -> ([0-9.]+)/.exec(读到);
const 除成 = 除行 !== null && 除行[1] === "1.570796";
// 数学控制台的第一半：盘上的 math.txt 是 average: 1,4,19,40,55,29,30.4,6π,24e。
// 两行读数分开记，因为一条判据同时压五件事，错了分不清是谁错：和对而商错是除法或
// 个数的问题，和错而商对是十进制解析或常量的问题。真值在 node 那一侧核过。
const 和行 = /Yunooka: math> sum -> ([0-9.]+)/.exec(读到);
const 均行 = /Yunooka: math> average -> ([0-9.]+)/.exec(读到);
const 数学成 = 和行 !== null && 和行[1] === "262.488320"
  && 均行 !== null && 均行[1] === "29.165369";
// 表达式这一半：y=1/x、f(x)=1/x、f x=1/x 三种左边都要认出来，而且认成同一样东西。
// 判据落在「左边原样」与「右边有没有 x」两处 —— 前者分得开 f(x) 与 f x，后者是
// 「能不能画」的判据。算与画都还没有，所以这三行只证明「读得懂」，不证明「算得出」。
const 曲线集 = [...读到.matchAll(/Yunooka: curve ([^\r\n]*?) -> (has x|no x)/g)].map((m) => [m[1], m[2]]);
const 曲线成 = 曲线集.length === 3
  && 曲线集[0][0] === "y" && 曲线集[0][1] === "has x"
  && 曲线集[1][0] === "f(x)" && 曲线集[1][1] === "has x"
  && 曲线集[2][0] === "f x" && 曲线集[2][1] === "has x";
console.log("第一个函数 " + (函数行
  ? 函数行[1] + "（参 " + 函数行[2] + "、槽 " + 函数行[3] + "、指令 " + 函数行[4] + "）"
  : "(没读出来)"));
console.log("指令流    " + (操作码行集.length
  ? 操作码行集.map((n, i) => n + "=" + (操作码名集[i] || "表里没有这个号")).join("  ")
  : "(没读出来)"));
console.log("求值结果  " + (结果行
  ? 结果行[1] + (结果行[2] ? " " + 结果行[2] + " 个字符" : "")
  : "(没算出来)"));
console.log("跳转      " + (跳转结果.length
  ? 跳转结果.map((n) => "fn116 -> " + n).join("  ") + (跳转成 ? "  —— 真时走一条、假时走另一条" : "  —— 不对：应当是 2147483648 与 0")
  : "(没跑)"));
console.log("调用      " + (调用行
  ? "块长 -> " + 调用行[1] + (调用成 ? "  —— 帧进去又出来了" : "  —— 不对：应当是 256")
  : "(没跑)"));
console.log("按名字    " + (按名行 ? "byname -> " + 按名行[1] : "byname -> (没找到)")
  + "  " + (先手行 ? "first -> " + 先手行[1] : "first -> (没找到)")
  + (按名成 ? "  —— 新种子只有一个块长，两种走法都给 256"
    : "  —— 不对：应当是 byname 256 与 first 256"));
console.log("内建      " + (数字行 ? "is_digit('7') -> " + 数字行[1] : "is_digit('7') -> (没跑)")
  + "  " + (字母行 ? "is_digit('a') -> " + 字母行[1] : "is_digit('a') -> (没跑)")
  + (数字成 ? "  —— 十轮递归、索引、len、加，全对才给得出这两行"
    : "  —— 不对：应当是 '7' 真、'a' 假"));
console.log("读盘      " + (ata行 ? "ATA -> " + ata行[1] : "ATA -> (没跑)")
  + (ata成 ? "  —— 与 BIOS 读进来的那 512 字节逐字节相同"
    : "  —— 不对：应当读到同一份字节"));
console.log("读盘多    " + (ata多行 ? "ATA 连读 " + ata多行[1] + " 个扇区" : "(没跑)")
  + (ata多成 ? "  —— 八个扇区每一个都与预读区里那份相同：ATA 能反复读，按块加载才有前提"
    : "  —— 不对：应当连着读到八个相同的扇区（一次成功证明不了反复成功）"));
console.log("字库      " + (字头行 ? "sec=" + 字头行[1] + " len=" + 字头行[2] : "(没找到)")
  + "  " + (字魔行 ? "magic ok" : "magic (没验)")
  + "  " + (字码行 ? "cp " + 字码行[1].slice(-4) : "cp (没读到)")
  + "  " + (字宽行 ? "wide " + 字宽行[1].slice(-4) + " w=" + Number(字宽行[2]).toString(16) : "wide (没读到)")
  + (字体成 ? "  —— 名字查得到、内容真是字库、八宽与十六宽两种字形都按码点查得到"
    : "  —— 不对：应当是 sec 有值、len 与魔数一致、cp 0041、wide 3042 且宽为 10"));
console.log("字库画    " + (字画行
  ? "四个点 " + [字画行[1], 字画行[2], 字画行[3], 字画行[4]].map((s) => s.slice(-2)).join(" ")
  : "(没画)")
  + (字画成 ? "  —— 十六行全铺上了：上半有笔画、第九行亮、上下都暗"
    : "  —— 不对：应当是 00 2F 2F 00，也就是第 0 行空、第 4 行有笔画、第 9 行有笔画、第 15 行空"));
console.log("字库宽画  " + (字宽画行
  ? "四个点 " + [字宽画行[1], 字宽画行[2], 字宽画行[3], 字宽画行[4]].map((s) => s.slice(-2)).join(" ")
  : "(没画)")
  + (字宽画成 ? "  —— 十六宽的字形连右半边也铺出来了：第 9 行第 12 列有笔画"
    : "  —— 不对：应当是 00 2F 2F 00，第三点在第 9 行第 12 列（右半边）"));
console.log("信箱      " + (信行 ? 信行[1] : "(没跑到)")
  + "  " + (源行 ? "input from " + 源行[1] : "input from (没跑到)")
  + (信成 && 源成 ? "  —— 主机写进裸盘的那一行，被读出来、并且当成了 shell 的输入"
    : "  —— 不对：应当是 mailbox ok 且 input from mailbox"));
console.log("异常      " + (idt行 ? "idt ok" : "idt (没装)")
  + "  " + (陷行 ? "exception " + 陷行[1] : "exception (没抓到)")
  + (陷成 ? "  —— ud2 触发的 #UD 被接住了，处理者没有返回"
    : "  —— 不对：应当是 exception 6，且没有 handler returned"));
console.log("键盘      " + (键行 ? (键行[1] ? "key " + 键行[1] : "no key") : "(没跑到)")
  + (键成 ? "  —— 主机注入的那一个扫描码，客人机从 0x60 读到了"
    : "  —— 不对：应当是 key 000000000000002D"));
console.log("交互      " + (活行 ? "shell ready -> shell> files" : "(没跑到)")
  + (活成 ? "  —— 键是运行时送进去的：先说 ready，主机再送 files 加回车，然后它照做了"
    : "  —— 不对：应当是 shell ready 之后接上 shell> files 与目录列表"));
console.log("求值活    " + (求值活行 ? "repl ready -> repl-live> letters -> string 53" : "(没跑到)")
  + (求值活成 ? "  —— 打进去的名字被找到、被跑过；那个 53 是 exec 算出来的"
    : "  —— 不对：应当是 repl ready 之后接上 repl-live> letters 与 string 53"));
console.log("程序      " + (程行 ? "prog main -> " + 程行[1] : "(没跑到)")
  + (程成 ? "  —— 包从盘上读进来、main 被找到、跑出了 7；7 只存在于那个包里"
    : "  —— 不对：应当是 prog main -> 7"));
console.log("算术      " + (求和行 ? "prog sum -> " + 求和行[1] : "(没跑到)")
  + (求和成 ? "  —— 40 + 2 得 42，而 42 没有别处出现过：那是解释器算的"
    : "  —— 不对：包里的两条常量与一次 add 没给出 42"));
console.log("文件大小  " + (尺行 ? "prog size -> " + 尺行[1] : "(没跑出来)")
  + (尺成 ? "  —— 包里 slurp 读了、len 量了，24 是 deep.txt 自己的字节数"
    : "  —— 不对：应当是 24，也就是 docs/sub/deep.txt 的大小"));
console.log("窗口      " + (窗口行 ? "win px " + 窗口行[1].slice(-2) + " " + 窗口行[2].slice(-2) + " " + 窗口行[3].slice(-2) : "(没跑到)")
  + (窗口成 ? "  —— 一个包画出底色、标题栏、内容区三层，顺序与偏移都对"
    : "  —— 不对：三层矩形没有按顺序落在那三个位置上"));
console.log("包写字    " + (包字行
  ? "三个点 " + [包字行[1], 包字行[2], 包字行[3]].map((s) => s.slice(-2)).join(" ")
  : "(没跑到)")
  + (包字成 ? "  —— 包写了一段话：坐标、串、颜色都由包给，串里那个换行也认了"
    : "  —— 不对：应当是 1C 1C 00（第一行、换行后的第二行、没有第三行）"));
console.log("回显      " + (包回行
  ? "三个点 " + [包回行[1], 包回行[2], 包回行[3]].map((s) => s.slice(-2)).join(" ")
  : "(没跑到)")
  + (包回成 ? "  —— 宿主递进来的那一行出现在屏幕上：readline 拿到的字经 text 铺出来，小写也折了"
    : "  —— 不对：应当是 00 1C 1C（E 顶边最左列、它右边一位、第十一个字符的 bit6）"));
console.log("包画假名  " + (包假行
  ? "两段 " + 包假行[1] + " " + 包假行[2]
  : "(没跑到)")
  + (包假成 ? "  —— 包让屏幕说出了内嵌表里没有的字：两个假名走的是盘上字库那条回落路"
    : "  —— 不对：应当是 42 21（あ 的亮格、い 的亮格）"));
console.log("包读假名  " + (包假文行
  ? "三段 " + 包假文行[1] + " " + 包假文行[2] + " " + 包假文行[3]
  : "(没跑到)")
  + (包假文成 ? "  —— 一串假名从盘上读回来再画出来：第三段是零，说长度是码元数不是字节数"
    : "  —— 不对：应当是 42 21 0（あ、い、以及「多出来的那两个码元」该在的位置）"));
console.log("插入      " + (插入行
  ? "长度 " + 插入行[1] + "、那串 " + (/YunXYZooka/.test(读到) ? "YunXYZooka" : "(没打出来)")
  : "(没跑到)")
  + (插入成 ? "  —— 包改得动一个串：原串不动，交出来的是新的一份"
    : "  —— 不对：应当是 YunXYZooka 与长度 10（插在开头、末尾、或长度算错都给不出这一对）"));
console.log("区间      " + (剪行
  ? "长度 " + 剪行[1] + "、两段 " + (/Yuna/.test(读到) ? "Yuna" : "(没打出来)") + " "
    + (/nooka/.test(读到) ? "nooka" : "(没打出来)")
  : "(没跑到)")
  + (剪成 ? "  —— 删得掉一段、也取得出一段：三种区间操作走同一条复制"
    : "  —— 不对：应当是 Yuna 与 nooka 与长度 4（位置错、数量错、长度字没改各挡住一个数）"));
console.log("编辑闭环  " + (编辑行
  ? "长度 " + 编辑行[1] + "、那串 " + (/<Yunooka filesystem ok/.test(读到) ? "<Yunooka filesystem ok" : "(没打出来)")
  : "(没跑到)")
  + (编辑成 ? "  —— 读、改、写、再读：save 吃得下 alloc64 造出来的串"
    : "  —— 不对：应当是 <Yunooka filesystem ok 与长度 23（只认常量区指针的实现在这里写出空文件）"));
console.log("按键      " + (按键行
  ? "光标 " + 按键行[1] + "、那串 " + (/Yun123ooka/.test(读到) ? "Yun123ooka" : "(没打出来)")
  : "(没跑到)")
  + (按键成 ? "  —— 三次改连成一串：缓冲区与光标各住一个全局，跨指令活下来了"
    : "  —— 不对：应当是 Yun123ooka 与光标 6（光标不动给 Yun321ooka，缓冲不保存给 3）"));
console.log("光标位置  " + (光标行
  ? "两点 " + 光标行[1].slice(-2) + " " + 光标行[2].slice(-2)
  : "(没跑到)")
  + (光标成 ? "  —— 光标落在 40+32 上：宽度是数据，位置跟着它走，而不是按八列乘字数"
    : "  —— 不对：应当是 2F 00（光标在 73 列、69 列是空的；按八列算的实现把光标画在 56..57）"));
console.log("输入      " + (输入行
  ? "光标 " + 输入行[1] + "、那串 " + (/Yuneooka/.test(读到) ? "Yuneooka" : "(没打出来)")
  : "(没跑到)")
  + (输入成 ? "  —— 一个字符从外面进来、改了缓冲区、光标前进一格：四种内置接在一根线上"
    : "  —— 不对：应当是 Yuneooka 与光标 4（取到字节而不是码元、或者取错位置都过不了）"));
console.log("信箱按键  " + (信键行
  ? "光标 " + 信键行[1] + "、那串 " + (/YunMooka/.test(读到) ? "YunMooka" : "(没打出来)")
  : "(没跑到)")
  + (信键成 ? "  —— 那个字符来自信箱，不是启动前那一行：运行时读盘的一条按键进了缓冲区"
    : "  —— 不对：应当是 YunMooka 与光标 4（键码 0x4D 是第 4 个扇区上那一条）"));
console.log("多行文件  " + (多行行
  ? "五段 " + [多行行[1], 多行行[2], 多行行[3], 多行行[4], 多行行[5]].join(" ")
  : "(没跑到)")
  + (多行成 ? "  —— 四行各占十六像素、第五段是零：换行真的被认，行距也不再压行"
    : "  —— 不对：应当是四段非零、第五段 0、长度 59（按字节读会给 118，换行被吃掉会让后三段空）"));
console.log("文件长度  " + (多长行 ? "码元 " + 多长行[1] : "(没跑到)")
  + (多长成 ? "  —— 没有 BOM 的文件按字节读：一百一十八字节就是一百一十八个码元，而带 BOM 的那条路由 kana.txt 压着"
    : "  —— 不对：应当是 59（按字节读会给 118，而那种错在屏幕上分不出来）"));
console.log("按名字启动 " + (启动行 ? "返回 " + 启动行[1] : "(没跑到)")
  + (启动成 ? "  —— 包名与函数名都是包里的常量：固件那一侧一个名字都不知道，它只是拼路径、按名字找、再跑"
    : "  —— 不对：应当是 42（那两个数只存在于 sum 里，名字错一个就没有了）"));
console.log("程序启动  " + (程序行 ? "宽 " + 程序行[1] + "、光标那格 " + 程序行[2].slice(-2) : "(没跑到)")
  + (程序成 ? "  —— 那个程序转了两圈：每圈读一个键、插一个字符、重画一次，宽度 176 → 192"
    : "  —— 不对：应当是 192 与 2F（只转一圈给 184，循环目标算错则一圈也不转）"));
console.log("声明同居  " + (持行 ? "两行都在" : "(没跑到)") + "  " + (持回 ? "返回 " + 持回[1] : "(没返回)")
  + (持成 ? "  —— 包第一次用上内核那张表：它说得出「这一段归我」，也听得懂「它归别人」"
    : "  —— 不对：应当是 ok who=20 at 800,808 与 denied who=21 at 804,812 by=20 与返回 1"));
console.log("索引      " + (索引行
  ? [索引行[1], 索引行[2]].join(" 与 ")
  : "(没跑到)")
  + (索引成 ? "  —— KID 第一块：查得到的名字交回非零扇区号，查不到的交回 0，两个数分得开"
    : "  —— 不对：应当是一个非零数再一个 0"));
console.log("扫索引    " + (索引扫行
  ? [索引扫行[1], 索引扫行[2], 索引扫行[3]].join(" 与 ")
  : "(没跑到)")
  + (索引扫成 ? "  —— KID 第二块：包扫根目录，前三个名字各带一个非零扇区号"
    : "  —— 不对：应当 hello.txt、docs、cmd.txt 各跟一个非零数"));
console.log("带标题    " + (标题行
  ? "三个点 " + [标题行[1], 标题行[2], 标题行[3]].map((s) => s.slice(-2)).join(" ")
  : "(没跑到)")
  + (标题成 ? "  —— 窗口与文字合起来了：框是 win 画的，字是 text 写的，底色没被字吃掉"
    : "  —— 不对：应当是 1C 0F 0F（M 顶边最左列的底色、它右边一位的字色、Y 的 bit5）"));
console.log("裁剪      " + (裁行
  ? "两个点 " + [裁行[1], 裁行[2]].map((s) => s.slice(-2)).join(" ")
  : "(没跑到)")
  + (裁成 ? "  —— 框内那一格是字，跨过右边界的那个字保住了底下的 05：界线生效"
    : "  —— 不对：应当是 0F 05（L 的 bit6 该是字色、越界那一格该保住 05）"));
console.log("文件      " + (文行
  ? "三个点 " + [文行[1], 文行[2], 文行[3]].map((s) => s.slice(-2)).join(" ")
  : "(没跑到)")
  + (文成 ? "  —— 窗口里那行字来自 docs/note.txt：slurp 读出来，text 直接铺上去"
    : "  —— 不对：应当是 0F 2F 2F（Y 顶边最左列的底色、它的 bit5、第二个字符的 bit5）"));
console.log("写槽      " + (槽行 ? "progset -> " + 槽行[1] : "(没跑到)")
  + (槽成 ? "  —— 42 是从槽里读回来的：写槽真的写进去了，而不只是没报错"
    : "  —— 不对：应当是 42（写槽是空操作的话，读回来的会是初始的零）"));
console.log("循环      " + (环行
  ? "计数 " + 环行[1] + "  四个点 " + [环行[2], 环行[3], 环行[4], 环行[5]].map((s) => s.slice(-2)).join(" ")
  : "(没跑到)")
  + (环成 ? "  —— 包里第一次转起来：三转、三个方块，而第四个位置是空的"
    : "  —— 不对：应当是 3 与 2F 2F 2F 00（三转、三个方块、第四个位置空着）"));
console.log("全局      " + (局行 ? "progglobal -> " + 局行[1] : "(没跑到)")
  + (局成 ? "  —— 第二次 exec 读到第一次写下的 7：这一格比一次调用长寿"
    : "  —— 不对：应当是 7（全局若落在槽里，第二次 exec 读到的是空）"));
console.log("拖动      " + (拖行
  ? "两处 " + [拖行[1], 拖行[2]].map((s) => s.slice(-2)).join(" ")
  : "(没跑到)")
  + (拖成 ? "  —— 同一个 mark 画在两个地方：位置是状态，不是常量"
    : "  —— 不对：应当是 2F 2F（第一处与 x 加六十之后的那一处）"));
console.log("一帧      " + (帧行
  ? "四个点 " + [帧行[1], 帧行[2], 帧行[3], 帧行[4]].map((s) => s.slice(-2)).join(" ")
  : "(没跑到)")
  + (帧成 ? "  —— 擦、改、画三步连成了一帧：旧位置空了，新位置有东西，而旧位置没被画回去"
    : "  —— 不对：应当是 2F 00 2F 00（旧位置、擦后、新位置、旧位置仍空）"));
console.log("重绘      " + (题行
  ? "四个点 " + [题行[1], 题行[2], 题行[3], 题行[4]].map((s) => s.slice(-2)).join(" ")
  : "(没跑到)")
  + (题成 ? "  —— 同一个函数调两次，字从 O 换成 X：内容在变，而它的指令一个字节没动"
    : "  —— 不对：应当是 0F 1C 1C 0F（O 的顶横、X 的中心，两帧各翻一次身）"));
console.log("过桥      " + (桥值行 ? "bridge -> " + 桥值行[1].trim() : "(没跑到)")
  + (桥值成 ? "  —— 内层 echo 返回 7，外层 bridge 原样带回：值能过桥，不只是能把内层带起来"
    : "  —— 不对：应当是 7（内层返回的那个值；被丢掉的话这里会是 0 或空）"));
console.log("送值      " + (送值行 ? "bump -> " + 送值行[1].trim() : "(没跑到)")
  + (送值成 ? "  —— 7 递进去、内层加一、8 带回来：桥的两头都通了"
    : "  —— 不对：应当是 8（1 是参数没到，7 是到了而内层没加一）"));
console.log("重画      " + (重画行
  ? "三点 " + [重画行[1], 重画行[2], 重画行[3]].map((s) => s.slice(-2)).join(" ")
  : "(没跑到)")
  + (重画成 ? "  —— 第一帧不擦别人的像素、第二帧擦自己的旧帧：一个标志位两句话"
    : "  —— 不对：应当是 2F 00 1F（记号还在、旧位置被擦、新窗口在）"));
console.log("移位      " + (移位行
  ? "三点 " + [移位行[1], 移位行[2], 移位行[3]].map((s) => s.slice(-2)).join(" ")
  : "(没跑到)")
  + (移位成 ? "  —— 位置从全局来：新地方有了窗口，旧地方是空的"
    : "  —— 不对：应当是 1F 1C 00（新窗口的底色与标题栏，旧的标题栏该是空的）"));
console.log("两值      " + (两值行 ? "sum2 -> " + 两值行[1].trim() : "(没跑到)")
  + (两值成 ? "  —— 30 与 13 各进一格槽，内层相加得 43：桥能一次送两个值"
    : "  —— 不对：应当是 43（只到一个数是「那个数加残留」，不会凑巧是 43）"));
console.log("顺序      " + (减序行 ? "sub2 -> " + 减序行[1].trim() : "(没跑到)")
  + (减序成 ? "  —— 50 减 8 得 42：槽 0 是第一个实参，减法把顺序钉住了"
    : "  —— 不对：应当是 42（-42 说明两个实参换了位置）"));
console.log("落点      " + (落点行
  ? "三点 " + [落点行[1], 落点行[2], 落点行[3]].map((s) => s.slice(-2)).join(" ")
  : "(没跑到)")
  + (落点成 ? "  —— 位置过了桥：内层在送进来的坐标上画字，换一处也画得出"
    : "  —— 不对：应当是 2F 00 2F（笔画、同一行左边的空位、第二次的位置）"));
console.log("尺寸      " + (尺寸行
  ? "两点 " + [尺寸行[1], 尺寸行[2]].map((s) => s.slice(-2)).join(" ")
  : "(没跑到)")
  + (尺寸成 ? "  —— 160x70：内角是窗口、外角是空的，宽高从全局来"
    : "  —— 不对：应当是 1F 00（内角是底色，外角在窗口之外）"));
console.log("高位      " + (高位行 ? "全局 20 -> " + 高位行[1].trim() : "(没跑到)")
  + (高位成 ? "  —— 三十二格：编号 20 是一格真的存储"
    : "  —— 不对：应当是 5（若表还是十六格，读到的会是别的格子）"));
console.log("两窗      " + (两窗行
  ? "三点 " + [两窗行[1], 两窗行[2], 两窗行[3]].map((s) => s.slice(-2)).join(" ")
  : "(没跑到)")
  + (两窗成 ? "  —— 各占一组格子：挪第二个，旧的擦净、第一个还在"
    : "  —— 不对：应当是 1F 00 1F（第一个还在、旧的空了、新的画出来了）"));
console.log("移窗      " + (移窗行
  ? "三点 " + [移窗行[1], 移窗行[2], 移窗行[3]].map((s) => s.slice(-2)).join(" ")
  : "(没跑到)")
  + (移窗成 ? "  —— 两次按键各挪八列：新的在、旧的空、另一个窗口没被伤"
    : "  —— 不对：应当是 1F 00 1F（(90,20) 只可能在两次都生效时亮）"));
console.log("事件行    " + (事件行
  ? "src=1 payload=" + 事件行[1].slice(-4) + " target=2"
  : "(没跑到)")
  + (事件成 ? "  —— 四字段齐全：源与目标来自全局，负载来自那一次按键"
    : "  —— 不对：应当是 src=1、payload=004B 或 004D、target=2"));
console.log("拒绝      " + (拒行 ? "src=" + 拒行[1] + " rejected=" + 拒行[2] : "(没跑到)")
  + (拒成 ? "  —— 同一个键：登记过的那一源进事件行，没登记的那一源只留拒绝"
    : "  —— 不对：应当是 input src=2 rejected=unregistered，且整份串口里没有 event src=2"));
console.log("未绑定    " + (未绑行 ? "src=2 rejected=unbound" : "(没跑到)")
  + (绑成 ? "  —— 同一个源两种拒绝：未登记与未绑定是两行字，两次都没有事件漏过去"
    : "  —— 不对：应当是同一个源 2 先后报 unregistered 与 unbound，且没有 event src=2"));
console.log("工程      " + (工程行.length ? 工程行.map(([, w]) => w).join(" ") : "(没跑到)")
  + (工成 ? "  —— 同一个工程四种结局，第二条是从状态来的而不是再查一次清单"
    : "  —— 不对：应当是 untrusted inactive trusted accepted 四行，最后一行带 src=13"));
console.log("准入      " + (准行.length ? 准行.join(" ") : "(没跑到)")
  + (准入成 ? "  —— 信任之后先过准入：未准入被拒，写入标记后同一请求成功"
    : "  —— 不对：应当是 trusted unadmitted accepted，最后一行带 src=14"));
console.log("撤销      " + (撤行.length ? 撤行.join(" ") : "(没跑到)")
  + (撤销成 ? "  —— 准入被撤之后：旧控制器的事件只剩 rejected=revoked"
    : "  —— 不对：应当是 trusted accepted revoked，且控制器 15 的下一次事件被拒"));
console.log("记录      " + (准记行 ? "八格齐全" : "(没跑到)")
  + (记成 ? "  —— 判定由 OnlySign 签名：好签名通过，翻一位即失败"
    : "  —— 不对：八格要逐项对上，且 admit sig ok=1 bad=0"));
console.log("伪装      " + (伪行.length ? 伪行.map(([s, n, w]) => s + "/" + n + "/" + w).join("  ") : "(没跑到)")
  + (伪成 ? "  —— 名字 1 属于签名 7：签名 7 被接受，同名而不同签名的 8 被挡下"
    : "  —— 不对：应当是 7/1/trusted、7/1/accepted、8/1/untrusted 三行"));
console.log("注册      " + (注行.length ? 注行.map((s) => s.replace("Yunooka: register ", "")).join(" / ") : "(没跑到)")
  + (注成 ? "  —— 两道缺项给出同一行字：拒绝不说缺了什么，试错就无法逐项收敛"
    : "  —— 不对：应当是 ok 之后两行完全相同的 denied"));
console.log("不锁定    " + (锁行.length ? 锁行.map((s) => s.replace("Yunooka: nolock ", "")).join(" / ") : "(没跑到)")
  + (锁成 ? "  —— 只给剩下的那一位不成功（没记住），而完整的一份在两次失败之后仍然成功（没锁死）"
    : "  —— 不对：应当是 denied、denied、ok 三行"));
console.log("声明      " + (声行.length ? 声行.length + " 行" : "(没跑到)")
  + (声成 ? "  —— 重叠被挡、紧贴的放行、释放之后打开：三条合起来才是这一条"
    : "  —— 不对：要么行数不是五，要么某一行与它该有的一字不差的不同"));
console.log("声明满    " + (声明满行 ? "占 " + 声明满行[1] + " 条，第六十五条回 " + 声明满行[2] : "(没跑到)")
  + (声明满成 ? "  —— 六十四条都进去了，第六十五条被拒：上限只在装满时才看得见"
    : "  —— 不对：应当是 64 与 0，且不该出现 early（没到六十四就满）"));
console.log("声明签    " + (声明签行 ? 声明签行[1] : "(没跑到)")
  + (声明签成 ? "  —— 一条声明的五个字段被签过，而客人机验得出来：既定声明能说清是谁说的"
    : "  —— 不对：应当是 ok（bad 是验签不过，badsig 是签名长度不对，nomm 是文件没读到）"));
console.log("绝对时间  " + (时行 ? "start=" + 时行[1] + " delta=" + 时行[2] : "(没跑到)")
  + (时成 ? "  —— 读一次、走两秒、再读一次，差正好是二：这个数真的在走"
    : "  —— 不对：要么起点不在一天之内，要么差不是二"));
console.log("信箱实时  " + (信活行 ? "src=5 payload=" + 信活行[1].slice(-4) + " target=2" : "(没跑到)")
  + (信活成 ? "  —— 没有人按键：那一个键从第二块盘的第一个扇区上来，走的是同一个仲裁"
    : "  —— 不对：应当是 event src=5 kind=key payload=004D target=2"));
console.log("同级      " + (同甲 && 同乙
  ? "键盘 " + [同甲[1], 同甲[2], 同甲[3]].map((x) => x.slice(-2)).join("/")
    + "，信箱 " + [同乙[1], 同乙[2], 同乙[3]].map((x) => x.slice(-2)).join("/")
  : "(没跑到)")
  + (同成 ? "  —— 两条路给了同一个结果：三点逐字相同，事件行只差源 id"
    : "  —— 不对：两条路的读数或事件行没有对齐。"));
console.log("每源焦点  " + (焦段
  ? "事件 src=1->1、src=5->2，四点 "
    + [焦段[2], 焦段[3], 焦段[4], 焦段[5]].map((x) => x.slice(-2)).join("/")
  : "(没跑到)")
  + (焦点成 ? "  —— 键盘源挪第一窗口、信箱源挪第二窗口，四个点对得上"
    : "  —— 不对：事件目标或四个像素没有对上（应当是 00/1F/00/1F）。"));
console.log("文件系统  " + (fs行
  ? "v" + fs行[1] + "，根目录第 " + fs行[2] + " 号扇区，第一个名字 " + fs行[3]
  : "(没读出来)")
  + (补丁模式
    ? "  —— 版本与根目录号来自超块；第一条是 docs，因为修好的那一份被追加到末尾"
    : (fs成 ? "  —— 名字与扇区号都来自盘上那份布局"
      : "  —— 不对：应当是 v1、根目录 1025、第一个名字 hello.txt")));
console.log("打开      " + (打开行 ? 打开行[1] + " -> " + 打开行[2].trim() : "(没打开)")
  + (打开成 ? "  —— 盘符、分隔、查找、读盘，四环全对才给得出这一行"
    : "  —— 不对：应当读到 Yunooka filesystem ok"));
console.log("两层      " + (深行 ? "docs/note.txt -> " + 深行[1].trim() : "(没走到)")
  + (深成 ? "  —— 先拿到目录的扇区，再在它里面找下一个名字"
    : "  —— 不对：应当读到 Yunooka subdirectory ok"));
console.log("三层      " + (更行 ? "docs/sub/deep.txt -> " + 更行[1].trim() : "(没走到)")
  + (更成 ? "  —— 按斜杠逐段查，深度只是循环转了几圈"
    : "  —— 不对：应当读到 Yunooka three levels ok"));
console.log("第二块盘  " + (二集.length ? 二集.join("  /  ") : "(没走到)")
  + (二成 ? "  —— 同一个名字，共享之后读到的是 β 的那一份：盘符决定读哪块盘"
    : "  —— 不对：应当读到 Yunooka second disk ok"));
console.log("写        " + (写行 ? "wrote -> " + 写行[1].trim() : "(没跑到)")
  + (写成 ? "  —— 空闲扇区的账、目录条目、数据落点三样都对，再按路径读回来"
    : "  —— 不对：应当读到 Yunooka wrote this，且 files 里有 new.txt"));
console.log("共享      " + (共集.length ? 共集.join("  /  ") : "(没跑到)")
  + (共成 ? "  —— 两次都只有一条 docs dir：标记是改一个位，不是往清单里加一条"
    : "  —— 不对：应当是两行 shares，各一条 docs dir"));
console.log("网卡      " + (网集.length ? 网集.map(([d, i]) => d + ":" + i.slice(-8)).join("  ") : "(没跑到)")
  + (网成 ? "  —— 8086:100E 在 3 号槽上；网卡在，而且配置空间读得通"
    : "  —— 不对：应当看到 100E8086"));
console.log("边界      " + (家行 ? "home " + 家行[1] : "home (没跑到)")
  + "  " + (贝行 ? "beta " + 贝行[1] + " " + 贝行[2] : "beta (没跑到)")
  + (家成 ? "  —— 两个家 ID 都读对了，而且比较的结论是不一家人"
    : "  —— 不对：应当是 home 594B4E52 与 beta 11111111 not family"));
console.log("加入      " + (贝集.length ? 贝集.map(([i, v]) => i + " " + v).join("  /  ") : "(没跑到)")
  + (加成 ? "  —— 同一个比较，写进那个数之后结论翻过来了"
    : "  —— 不对：应当先 not family、后 family"));
console.log("共享见面  " + (家共行 ? "挡住过" : "(没挡住)") + "  " + (家共列 ? "列出来了" : "(没列出来)")
  + (家共成 ? "  —— 共享与边界接上了：同一块盘，加入之前一条不列，加入之后列得出来"
    : "  —— 不对：应当先 not family 挡住、加入后列出 hello.txt file"));
console.log("门        " + (阻成 ? "挡住过" : "(没挡住)") + "  " + (二成 ? "共享的读到" : "(没读到)")
  + "  " + (秘成 ? "没共享的挡住" : "(漏了)")
  + (门成 ? "  —— 边界有约束力：不是一家人读不到，同一家没共享也读不到"
    : "  —— 不对：三次读数应当依次是挡住、读到、挡住"));
console.log("清屏      " + (清行
  ? "四个点 " + [清行[1], 清行[2], 清行[3], 清行[4]].map((s) => s.slice(-2)).join(" ")
  : "(没跑到)")
  + (清成 ? "  —— 画过的与没画过的地方都变成清屏色：一帧从这里开始"
    : "  —— 不对：四个都该是 05"));
console.log("像素      " + (像行 ? "写回 " + 像行[1].slice(-2) + " " + 像行[2].slice(-2) : "(没跑到)")
  + (像成 ? "  —— 帧缓冲能写能读；屏幕上的那点是截图里看见的，不作自动判据"
    : "  —— 不对：应当读回 2F 与 1C"));
console.log("画线      " + (线行 ? "线上两点 " + 线行[1].slice(-2) + " " + 线行[2].slice(-2) : "(没跑到)")
  + (线成 ? "  —— (0,0) 与 x=160 处都是线的颜色：一条连续的对角线"
    : "  —— 不对：两点都该是 2F"));
console.log("字模      " + (字行
  ? "四个点 " + [字行[1], 字行[2], 字行[3], 字行[4]].map((s) => s.slice(-2)).join(" ")
  : "(没跑到)")
  + (字成 ? "  —— 屏幕上第一次出现字母：两竖在、中间空、那一横也在，所以方向和行都对"
    : "  —— 不对：应当是 2F 2F 00 2F（左上、右上、中间、第四行左端）"));
console.log("字串      " + (字串行
  ? "五个点 " + [字串行[1], 字串行[2], 字串行[3], 字串行[4], 字串行[5]].map((s) => s.slice(-2)).join(" ")
  : "(没跑到)")
  + (字串成 ? "  —— 两个字并排：前三点验字模，后两点把字距的两个方向都钉住"
    : "  —— 不对：应当是 00 2F 2F 2F 00（0 的左上角、顶边、左竖、1 的亮位、它左边那位）"));
console.log("字母      " + (上行
  ? "四个点 " + [上行[1], 上行[2], 上行[3], 上行[4]].map((s) => s.slice(-2)).join(" ")
  : "(没跑到)")
  + (上成 ? "  —— 屏幕能写大写字母了：两张表各走各的入口，基址算错过就落不到这个形状"
    : "  —— 不对：应当是 00 2F 00 2F（H 顶边最左列与右邻、O 顶边最左列与它右边第二位）"));
console.log("多行      " + (行行
  ? "四个点 " + [行行[1], 行行[2], 行行[3], 行行[4]].map((s) => s.slice(-2)).join(" ")
  : "(没跑到)")
  + (行成 ? "  —— 换行发生了，行距是十六（第四点只在十六像素的间距下才落在第二行那个字里面）"
    : "  —— 不对：应当是 00 2F 2F 2F（H 顶边两端、第二行顶部、第二行末行）"));
console.log("小写      " + (小行
  ? "三个点 " + [小行[1], 小行[2], 小行[3]].map((s) => s.slice(-2)).join(" ")
  : "(没跑到)")
  + (小成 ? "  —— 小写折成大写发生在绘制层：a 画成 A、b 画成 B，调用者不必记得转"
    : "  —— 不对：应当是 00 2F 2F（A 顶边最左列、A 顶边 bit4、B 顶边 bit6）"));
console.log("算数      " + (算行 ? "1+1 = " + 算行[1] : "(没跑到)")
  + (算成 ? "  —— 两级求值走通了：解析、f64 加、六位小数打印"
    : "  —— 不对：应当是 2.000000"));
console.log("扫描      " + (扫行 ? "eicar -> FOUND" : "(没命中)") + "  " + (净行 ? "clean -> clean" : "(误报)")
  + (扫成 ? "  —— 一条规则、两个文件：命中的是真命中，没命中的没误报"
    : "  —— 不对：应当命中 eicar、放过 clean"));
console.log("规则      " + (规行 ? "eicar.txt = eicar" : "(没命中)") + "  " + (规净 ? "clean.txt = none" : "(误报)")
  + (规成 ? "  —— 三行规则里只有真的那条报了名字：多行、有名字、假规则不误报"
    : "  —— 不对：应当 eicar.txt = eicar、clean.txt = none"));
console.log("此电脑    " + (甲数 ? "甲 " + 甲数 + " 条  乙 " + 乙数 + " 条" : "(没列出来)")
  + "  " + (列同物 ? "同名 hello.txt " + 甲耳[1] + " 与 " + 乙耳[1] : "(同名那对没分开)")
  + (列成 ? "  —— 四列都在：名字、类型、字节数、共享位"
    : "  —— 不对：" + [
      列数成 ? "" : "甲盘条目数与索引不一致",
      列同物 ? "" : "同名那对没分开",
      列类型 ? "" : "docs 不是 d 0 1",
      列独享 ? "" : "secret.txt 不是不共享",
      乙数 === 2 ? "" : "乙盘应当两条",
    ].filter(Boolean).join("、")));
console.log("详情      " + (详情.length === 2
    ? "hello.txt " + 详情[0][1].slice(-3) + " 只读 " + 详情[0][5] + " 变 " + 详情[1][5]
    : "(没跑到)")
  + (详标.length ? "  docs " + 详标.map((m) => m[3] + m[4] + m[5]).join(" 变 ") : "")
  + (交行 ? "  cross " + 交行[1].slice(-3) + " " + 交行[3] : "")
  + (详成 ? "  —— 六列都在，起始扇区由目录与索引两条路各算一遍"
    : "  —— 不对：" + [
      详情.length === 2 ? "" : "hello.txt 的 stat 不是两行",
      详标.length === 2 ? "" : "docs 的 stat 不是两行",
      交行 !== null && 交行[3] === "same" ? "" : "两条路径没对上",
      详情.length === 2 && 详情[0][5] === "0" && 详情[1][5] === "1" ? "" : "hello 的只读位没变",
      详标.length === 2 && 详标[1][3] === "d" ? "" : "只读的目录被打成了文件（掩码漏收窄）",
      详标.length === 2 && 详标[0][4] === "1" && 详标[1][4] === "1" ? "" : "docs 的共享位丢了",
      详情.length === 2 && 详情[0][4] === "0" && 详情[1][4] === "0" ? "" : "共享位被带上了",
      甲耳 !== null && 详情.length === 2 && 详情[0][2] === 甲耳[1] ? "" : "字节数与层三不一致",
    ].filter(Boolean).join("、")));
console.log("盘的健康  " + (型号 ? "model " + 型号 + "  serial " + 序号 : "(没读到)")
  + (健成 ? "  —— 型号与序列号都来自 Identify 那一页，而源里没有这两个字面量"
    : "  —— 不对：" + [
      型号.length >= 8 ? "" : "型号太短或没读到",
      序号.length >= 4 ? "" : "序列号没读到",
      型号 !== 序号 ? "" : "两段来自同一个位置",
      写死了 ? "型号被写进了代码（那就不是盘报的）" : "",
    ].filter(Boolean).join("、")));
console.log("盘的大小  " + (空了 ? 块数 + " 块 × 2^" + 块位 + " 字节" : "(没读到)")
  + (量成 ? "  —— 与造盘时给的 " + (NVMe盘大小 / 1024 / 1024) + " MB 一致，而块数是盘自己报的"
    : "  —— 不对：应当是 " + NVMe盘大小 + " 字节，实际 "
      + (块数 && 块位 ? 块数 * Math.pow(2, 块位) : "没算出来")));
console.log("能力位    " + (力行 ? "oacs " + 力行[1] + "  lpa " + 力行[2]
  + "  nn " + 力行[3] + "  vwc " + 力行[4] : "(没读到)")
  + (力成 ? "  —— nn 与造盘时挂的命名空间数一致，而它落在被覆盖的那一页之外"
    : "  —— 不对：四段没读齐、nn 不是 1、或者那一行不在 ns 与 smstat 之间"));
console.log("补完界面  "
  + (补丁模式
    ? (补完没进 ? "没有进（修好了，不该进）" : "进了")
    : 无补丁模式
      ? (补完进了 ? "进了（缺一条，又没有补丁）" : "没有进")
      : (补完没进 ? "没有进（三项全对上，不该进）" : "进了"))
  + (补丁模式
    ? (补完没进 ? "" : "  —— 不对：修好的那一趟不该看见补完界面")
    : 无补丁模式
      ? (补完进了 ? "" : "  —— 不对：缺一条又没有补丁，它应当进补完界面")
      : (补完没进 ? "" : "  —— 不对：正常启动时不该进补完模式")));
console.log("修补      "
  + (补丁模式
    ? (修行 ? "fixed " + 修行[1] + " verified " + 修行[2] + " refused " + 修行[3] : "(没报)")
      + (修成 ? "  —— 补丁里那一条与清单一致：写进去、读回来、重算也对"
        : "  —— 不对：" + (修行 === null
          ? "没有报 event=guard.repair 那一行"
          : "三个数不对：fixed " + 修行[1] + "、verified " + 修行[2]
            + "、refused " + 修行[3]))
    : 无补丁模式
      ? (补完进了
        ? "没有补丁，进了补完界面  —— 这一趟它只能修不了：没有字节可写"
        : "没有补丁，而补完界面也没进  —— 不对：缺一条又没有补丁，它不可能自己修好")
      : "没有缺，所以没有这一步"));
console.log("核心清单  " + (核行 ? "对上 " + 核行[1] + " 项，坏 " + 核行[2] : "(没跑到)")
  + (核成 ? "  —— 校验和与盘上内容一致，一项一条" : "  —— 不对：有文件与清单不符，或者清单没读到"));
console.log("签名清单  " + (签行 ? "对上 " + 签行[1] + " 项"
    : 签红行 ? "不符 " + 签红行[1]
      : 签无 ? "(盘上没有 sign.bin)" : "(没跑到)")
  + (伪造模式
    ? (签红
      ? "  —— 盘上与 core.bin 都改了，而 SHA-256 那份没跟着改：这一层看得出来"
      : "  —— 不对：伪造那一趟应当报 bad name=hello.txt")
    : (签成
      ? "  —— SHA-256 与盘上字节逐项一致（FNV-1a 那一层只有 32 位且不防碰撞）"
      : "  —— 不对：应当是 event=onlysign ok items=4")));
console.log("域算术    " + (fp行.length ? fp行.length + " 组" : "(没跑到)")
  + (fp成 ? "  —— 六组与主机 BigInt 逐字符相同（含两个输入都越过 p 的那一组）"
    : "  —— 不对：应当是六组乘法，结果与主机 BigInt 逐字符相同"));
console.log("域加减    " + (fp2行.length ? fp2行.length + " 组" : "(没跑到)")
  + (fp2成 ? "  —— 加法的和越过 p、减法的借位、零减一，三条边都与主机对上了"
    : "  —— 不对：应当是三组加法与三组减法，结果与主机 BigInt 逐字符相同"));
console.log("点运算    " + (pt行.size ? pt行.size + " 组" : "(没跑到)")
  + (pt成 ? "  —— B+B 与 2B 同点、2*(2B) 与 (2B)+(2B) 同点、B+O 还是 B"
    : "  —— 不对：三条交叉积里有一条不成立，或者五组读数没齐"));
console.log("标量乘    " + (ptm行.size ? ptm行.size + " 组" : "(没跑到)")
  + (ptm成 ? "  —— 1P 是基点、2P 是 2B、3P 是 2B+B：加倍与加号各被问过一遍"
    : "  —— 不对：三条交叉积里有一条不成立，或者四组读数没齐"));
console.log("点编码    " + (pte行.size ? pte行.size + " 组" : "(没跑到)")
  + (pte成 ? "  —— 基点那一串与 RFC 8032 的常量相同，另四组与主机逐字节相同"
    : "  —— 不对：模逆、字节序或符号位里有一件不对"));
console.log("点解码    " + (ptr行.length ? ptr行.length / 2 + " 组往返" : "(没跑到)")
  + (ptr成 ? "  —— 编码再解码回到同一个点，且不在曲线上的 y 被拒绝了"
    : "  —— 不对：往返有一组不闭合，或者坏输入没有被拒绝"));
console.log("验签      " + (sig行.length ? sig行.length + " 组" : "(没跑到)")
  + (sig成 ? "  —— RFC 8032 三组全过，而每组翻一位之后全不过"
    : "  —— 不对：三组里有一组的 ok 不是 1，或者翻一位之后 bad 不是 0"));
console.log("第三环    " + (on3成 ? "通过" : on3红 ? "拒绝（where=" + on3红[1] + "）" : "(没跑到)")
 + (on3成 ? "  —— auth.bin 是 YUNOSG2 容器：摘要对得上 sign.bin，签名通过，公钥内嵌在第二段里"
    : "  —— 不对：要么签名文件缺了，要么签名与清单对不上"));
console.log("盘的健康  " + (nvSmstat行 ? "status=" + nvSmstat行[1] : "(没跑到)")
  + (nv健康成 ? "  —— 命令发了、被接受了；这块盘的 SMART 页是空实现（内容仍是上一条命令的）"
    : "  —— 不对：Get Log Page 没回答，或者回答的不是成功"));
console.log("健康汇总  " + (dh行 ? dh行[1] + " " + dh行[2] + " " + dh行[3] + " " + dh行[4] : "(没跑到)")
  + (dh成 ? "  —— 三样是盘报的，温度明说读不到（不是零，也不是那个垃圾数）"
    : "  —— 不对：型号/序列号/容量有一个空的，或者温度那一格不是一个准确的「读不到」"));
console.log("Myon 切词 " + (回声成 ? "echo hello world" : "(没跑到)")
  + (回声成 ? "  —— 一行被切成词与参数，词之后的部分原样回来了"
    : "  —— 不对：这一行没有被切开，或者参数没有传过去"));
console.log("SHA-512   " + (sha512行.length ? sha512行.length + " 个长度" : "(没跑到)")
  + (sha512成 ? "  —— 六个长度全部与主机逐字符相同，其中四个在两块以上"
    : "  —— 不对：有长度与主机不同，或者六行没齐"));
console.log("Myon 两包 " + (myon2成 ? "两次直接跑 + 一次桥接" : "(没跑到)")
  + (myon2成 ? "  —— prog.hmtn 的 echo 调 runpkg，宿主把 docs/myon.hmtn 的 echo 跑起来"
    : "  —— 不对：第二个包没读到，或者桥接没有把内层带起来"));
console.log("Myon 写字 " + (myon写成 ? "myon here" : "(没跑到)")
  + (myon写成 ? "  —— 包里的字经内置 write 到了串口，包不知道串口在哪"
    : "  —— 不对：那个包没有把字交出来，或者 write 那一侧没接上"));
console.log("分段读    " + (分段行 ? 分段行[1] : "(没跑到)")
  + (分段成 ? "  —— 一行八个字符按 3、2、3、3 取四次，第四段是空的"
    : "  —— 不对：要么游标没往前走，要么段长没按参数取，要么走到头没停"));
console.log("基础库    " + (基础库行 ? 基础库行[1] + " 码元 " + 基础库行[2].slice(-4) + " " + 基础库行[3].slice(-4) + " " + 基础库行[4].slice(-4) : "(没跑到)")
  + (基础库成 ? "  —— C 写的 alloc 与 UTF-8 转 UTF-16 在核上跑通了：装载、.bss、调用约定一起验"
    : "  —— 不对：段补错、.bss 没清、约定写成 SysV，或者转换本身错"));
console.log("基础读    " + (基础读行 ? 基础读行[1] + " 字节 " + 基础读行[2].slice(-4) + " " + 基础读行[3].slice(-4) + " " + 基础读行[4].slice(-4) : "(没跑到)")
  + (基础读成 ? "  —— C 读 note.txt 经宿主表走 fs_lookup/fs_load，长度与头三字节都对"
    : "  —— 不对：宿主表的 read_file 没接上，或者路径、长度、内容有一样错了"));
console.log("基础缺    " + (基础缺成 ? "读不到时 NULL 且 *n=0" : "(没跑到或不对)")
  + (基础缺成 ? "  —— 起点放的 9 被拨回 0，没把「本来就 0」当成读失败"
    : "  —— 不对：读不存在文件时交回了非 NULL，或者 *n 没清零"));
console.log("基础退    " + (基础退成 ? "退出码 7 打到串口然后停机" : "(没跑到或不对)")
  + (基础退成 ? "  —— C 的 baselib_exit 经宿主表回到 stage2，机器停在最后一行之后"
    : "  —— 不对：退出没打出 7，或者返回了、后续还继续跑"));
console.log("系统保护  " + (守成 ? "只读位挡住了重写，换个名字仍写得进" : "(没跑到)")
  + (守成 ? "  —— 拒绝时报的是只读，不是「已存在」"
    : "  —— 不对：五条里缺了哪一条，或者重写漏了过去"));
console.log("认类型    " + (认行 ? 认行.slice(1).join(" ") : "(没跑到)")
  + (认前二 ? "  —— 真文本认成 text、真包认成 package" : "  —— 不对：前两条该是 text 与 package")
  + (认第三 ? "；改名成 fake.txt 的包也认成 package —— 这一条才说明它不看名字"
    : "；不对：改名成 fake.txt 的包被认成 " + (认行 ? 认行[3] : "(没跑到)"))
  + (认外五 ? "；别的系统那五个头也答对了"
    : "；不对：那五个应当是 pe elf macho zip dex，实际 "
      + (认行 ? [认行[4], 认行[5], 认行[6], 认行[7], 认行[8]].join(" ") : "(没跑到)"))
  + (认外七 ? "；再七格也答对了（gzip 7z rar pdf png jpeg sqlite，样本是数据段里的常量）"
    : "") + (认外八 ? "；第十六格是 hmgk —— 这张表里第一个本机自己的格式"
    : "；不对：再七格应当是 gzip 7z rar pdf png jpeg sqlite，实际 "
      + (认行
        ? [认行[9], 认行[10], 认行[11], 认行[12], 认行[13], 认行[14], 认行[15]].join(" ")
        : "(没跑到)")));
console.log("hmgk 头   " + (格头
  ? "v" + 格头[1] + "  bpm " + 格头[2] + "  结构段 " + 格头[3] + "  pattern " + 格头[4]
  : "(没读出来)")
  + (格成 ? "  —— 四个字段按布局各就各位：认出只看四个字节，读懂要走完整个头"
    : "  —— 不对：样本里写死的是 v1 / bpm 120500 / 结构段 40 / pattern 3"));
console.log("hmgk 嵌   " + (嵌头 ? 嵌头[1] + " 里一份 hmgk 在偏移 " + 嵌头[2] : "(没扫到)")
  + (嵌成 ? "  —— 魔数不在偏移 0 也认得出来：外面那层先认，里面那份再扫"
    : "  —— 不对：应当答 pe，且 hmgk 在偏移 256"));
console.log("曲线      " + (图行 ? "f(0) 与 f(160) 都在 " + 图行[1].slice(-2) : "(没跑到)")
  + (图成 ? "  —— 盘上一行表达式，320 个采样点，屏幕上有了一条线"
    : "  —— 不对：曲线上那两个位置都该有点"));
console.log("壳        " + (壳行 ? "shell> files" : "(没跑到)")
  + (列行 ? "  → " + 列行[0] : "  → (没列出来)")
  + (壳成 ? "  —— 那一行认得出来、回答得出（来源见上一行）"
    : "  —— 不对：应当认出 files 并列出 hello.txt docs cmd.txt"));
console.log("求值      " + (求值行 ? "repl> 2 units -> " + 求值行[1] : "(没跑到)")
  + (重求成 ? "  —— 按名字找到块长，跑出它的常量"
    : "  —— 不对：应当是 256"));
console.log("除法      " + (除行 ? "div -> " + 除行[1] : "(没跑到)")
  + (除成 ? "  —— 操作码 6 在分发表里，并且 π 的八字节位模式读对了"
    : "  —— 不对：应当是 1.570796"));
console.log("数学      " + (和行 ? "sum -> " + 和行[1] : "sum -> (没跑到)")
  + "  " + (均行 ? "average -> " + 均行[1] : "average -> (没跑到)")
  + (数学成 ? "  —— 十进制、π、e、除法、六位小数，五件事一起对才给得出这两行"
    : "  —— 不对：应当是 sum 262.488320 与 average 29.165369"));
console.log("表达式    " + (曲线集.length
  ? 曲线集.map(([名, 判]) => 名 + " -> " + 判).join("  ")
  : "(没跑到)")
  + (曲线成 ? "  —— 三种写法认成同一样东西；括号与空格是给人看的"
    : "  —— 不对：应当是 y、f(x)、f x 三行，右边都含 x"));
// 结构这一条只在带种子时算：没有种子时机器不读种子头，那是对的，不该因此变红。
const 有种子 = 读到.includes("Yunooka: seed ok");
const 求值成 = 结果行 !== null && 结果行[1] === "string" && 结果行[2] === "53";
// 种子函数那几族单独成一条，因为它们的前提与别的不一样。
//
// 它们要的是「种子里有 letters 这个函数」。而占位种子（只有 main 的那四十个字节）同样
// 满足 seed ok —— 于是原来的 有种子 守卫对它无效，这九项就会永远红。一条永远红的判据
// 很快就会没人再看，而那比没有判据更糟：它把「红」这个信号本身用掉了。
//
// 所以前提不成立时跳过，而且宁可把这句「跳过了」打进输出，也不假装它通过。
// 有真种子时它们照旧全验，一条都不少。
const 有真种子 = 读到.includes("fn letters");
const 种子族成 = !有真种子 || (函数行 !== null
  && 函数行[1] === "letters"
  && 操作码行集.length === 4
  && 操作码行集.every((n) => n >= 0 && n < 操作码表.length)
  && 操作码行集[0] === 5
  && 求值成
  && 跳转成
  && 调用成
  && 按名成
  && 数字成
  && 求值活成
  && 曲线成
  && 重求成);
// 自举种子在 YNOK 上的第一格：种子自己的 main 走默认路径（argv 只有程序名），
// 把内置的 fn main() -> Int { return 7 } 编成字节码并打印块数。串口上 begin 与 ret
// 之间只许有那一行「1 个块」；ret 1 是数（返回 0 的种类），不是空。
const 种子编译行 = /Yunooka: hmyr seed compile begin\r?\n([\s\S]*?)Yunooka: hmyr seed compile ret (\d+)\r?\n/.exec(读到);
const 种子编译成 = !有真种子 || (种子编译行 !== null
  && 种子编译行[1].trim() === "1 个块"
  && 种子编译行[2] === "1");
// 第二格：argv 是 pack / out.hmyrb / /src.hmoca。种子读盘上的 src.hmoca（answer
// 返回 42、main 调用 answer），写出 out.hmyrb，再从盘上读回来报长度与 FNV-1a。
// 桌面的 JS 编译器对同一份源给 90 字节、4a62d6f8。
const 种子源编译行 = /Yunooka: hmyr seed source begin\r?\n([\s\S]*?)Yunooka: hmyr seed source ret (\d+)\r?\nYunooka: hmyr seed source out (\d+) ([0-9A-Fa-f]+)\r?\nYunooka: hmyr seed source end/.exec(读到);
const 种子源编译成 = !有真种子 || (种子源编译行 !== null
  && 种子源编译行[1].trim() === "1 个块 → out.hmyrb"
  && 种子源编译行[2] === "1"
  && 种子源编译行[3] === "90"
  && 种子源编译行[4].toLowerCase() === "000000004a62d6f8");
// 第三格：带 import 的源（/self/entry.hmoca 引 ./helper.hmoca，20 个函数），
// 输出 676 字节、3 个块（73058 种子去重后与 JS 编译器同样把函数族并成这 3 块）；
// 从盘上 ATA 读回后的 FNV-1a 是 995241d7（桌面 JS 编译器同源）。
const 种子导入行 = /Yunooka: hmyr seed import begin\r?\n([\s\S]*?)Yunooka: hmyr seed import ret (\d+)\r?\nYunooka: hmyr seed import out (\d+) ([0-9A-Fa-f]+)\r?\nYunooka: hmyr seed import end/.exec(读到);
const 种子导入成 = !有真种子 || (种子导入行 !== null
  && 种子导入行[1].trim() === "3 个块 → out2.hmyrb"
  && 种子导入行[2] === "1"
  && 种子导入行[3] === "676"
  && 种子导入行[4].toLowerCase() === "00000000995241d7");
// 第四格：真实 self 源码的一棵 import 树（compile.hmoca 引 ./lex.hmoca、./body.hmoca、
// ./f64.hmoca、./compile-number.hmoca、./compile-builtins.hmoca，body 再引 ./stmt.hmoca、
// ./chain.hmoca 与 ./trees.hmoca，f64 再引 ./wide.hmoca，十份、一百六十个唯一函数）。盘上挂了 self/compile.hmoca
// （构建时带 --hmyr-self）就要求 244 个块、62,365 字节、FNV-1a b5ba507f —— 桌面种子
// （tools/run-bytecode.mjs 跑 bootstrap/pack.hmtn）与 JS 编译器对同一棵树都是这个读数
// （一百六十个函数条目；种子去重后不再保留 lex 那条被入口覆盖的 main）。没挂时串口只有
// skip。十二份一起要越过 30 MB 的堆墙（HMYR 自己的 C 机器要 3.7 GB、四十亿步），所以这一
// 格只编一份真实模块 —— 这是边界，不是完成。
const 种子自举行 = /Yunooka: hmyr seed self begin\r?\n([\s\S]*?)Yunooka: hmyr seed self ret (\d+)\r?\nYunooka: hmyr seed self out (\d+) ([0-9A-Fa-f]+)\r?\nYunooka: hmyr seed self end/.exec(读到);
const 种子真源成 = !有真种子 || 读到.includes("Yunooka: hmyr seed self skip") || (种子自举行 !== null
  && 种子自举行[1].trim() === "244 个块 → out3.hmyrb"
  && 种子自举行[2] === "1"
  && 种子自举行[3] === "62365"
  && 种子自举行[4].toLowerCase() === "00000000b5ba507f");
const 其余成 = 有种子
  ? ata成
    && ata多成
    && 钟成
    && 率成
    && 声成
    && 期成
    && 时成
    && 块成
    && 字体成
    && 字画成
    && 字宽画成
    && 声明满成
    && 声明签成
    && 信成
    && 源成
    && 陷成
    && 键成
    && 活成
    && 程成
    && 分段成
    && utf8成
    && 基础库成
    && 基础读成
    && 基础缺成
    && 基础退成
    && 求和成
    && 尺成
    && 存成
    && 列成2
    && 删成
    && 满成
    && 晚成
    && 窗口成
    && (补丁模式 ? fs头成 : fs成)
    && 打开成
    && 深成
    && 更成
    && 二成
    && 写成
    && 共成
    && 网成
    && 家成
    && 加成
    && 家共成
    && 门成
    && 像成
    && 线成
    && 算成
    && 扫成
    && 规成
    && 图成
    && 索成
    && 窗成
    && 列成
    && 健成
    && 量成
    && 力成
    && 空间段成
    && 守成
    && 签成
    && fp成
    && fp2成
    && pt成
    && ptm成
    && pte成
    && ptr成
    && sig成
    && on3成
    && on3容
    && nv健康成
    && dh成
    && 回声成
    && myon写成
    && myon2成
    && 种子编译成
    && 种子源编译成
    && 种子导入成
    && 种子真源成
    && hiren成
    && 回收成
    && 同成
    && 焦点成
    && 准入成
    && 撤销成
    && 记成
    && sha512成
    && 详成
    && 认前二
    && 认第三
    && 认外五
    && 认外七
    && 认外八
    && 格成
    && 嵌成
    && 字成
    && 清成
    && 字串成
    && 上成
    && 行成
    && 小成
    && 包字成
    && 包回成
    && 包假成
    && 包假文成
    && 插入成
    && 剪成
    && 编辑成
    && 按键成
    && 光标成
    && 输入成
    && 信键成
    && 多行成
    && 多长成
    && 启动成
    && 程序成
    && 持成
    && 索引成
    && 索引扫成
    && 标题成
    && 裁成
    && 文成
    && 槽成
    && 环成
    && 局成
    && 拖成
    && 帧成
    && 题成
    && 桥值成
    && 送值成
    && 重画成
    && 移位成
    && 两值成
    && 减序成
    && 落点成
    && 尺寸成
    && 高位成
    && 两窗成
    && 移窗成
    && 事件成
    && 拒成
    && 绑成
    && 工成
    && 伪成
    && 注成
    && 锁成
    && 信活成
    && 壳成
    && 除成
    && 数学成
  : true;
// 无补丁那一趟只验保护这一条。盘上确实缺一份，于是其余读数本来就该变 ——
// 根目录第一个名字从 hello.txt 变成 docs、files 的列表里少一条、stat 找不到它。
// 那些红不是它们的过错，把它们算进成败只会让这一趟永远红，而永远红的一条
// 很快就会没人再看。打印照样全打，判决只取保护那一条。
//
// 有补丁那一趟相反：修好之后机器该与正常启动一模一样，所以其余那一长串照样要全绿。
// 这是这一块最值钱的地方 —— 「修好了」不是一条孤立的读数，而是「别的读数也没事」。
// 这一行放在这里，不放在上面那串输出里：它要读种子族成，而那条 && 链与它用到的
// 九个判据都在下面。上一版把它跟别的输出排在一起，报的是
// Cannot access '种子族成' before initialization。
console.log("包写文件  " + (存行 ? "save docs/inner.txt -> " + 存行[1].slice(-3) + " " + 存行[2] + " 字节" : "(没跑出来)")
  + (存成 ? "  —— 包连写两次同名，量到的是第二份的 6 字节：覆盖只改指向，不多一条"
    : "  —— 不对：要么包没读回那行字，要么目录里查不到 out.txt"));
console.log("列目录    " + (列行2 ? "prog list -> " + 列行2[1] : "(没跑出来)")
  + (列成2 ? "  —— docs 里四份名字按顺序拼成 33 个码元"
    : "  —— 不对：应当是 33，也就是 note.txt sub myon.hmtn inner.txt 各带一个空格"));
console.log("删除      " + (删行 ? "prog remove -> " + 删行[1] : "(没跑出来)")
  + (删成 ? "  —— docs 里少掉 inner.txt，而链还通着：23 个码元"
    : "  —— 不对：应当是 23；若只到第一条，说明删除把目录链切断了"));
console.log("隔壁目录  " + (晚行 ? "docs/late.txt -> " + 晚行[1].slice(-3) + " " + 晚行[2] + " 字节" : "(没跑出来)")
  + (晚成 ? "  —— 根目录写满之后，docs 里仍然写得进：满是一个目录的事，不是全局的"
    : "  —— 不对：根目录满了不该挡住 docs"));
console.log("目录满    " + (满行
  ? "写到第 " + (Number(满行[1]) + Number(满行[2])) + " 个时，成 " + 满行[1] + " 拒 " + 满行[2]
  : "(没跑出来)")
  + (满成 ? "  —— 上界生效，而且 docs/myon.hmtn 还读得到：写满没有吃掉邻居"
    : "  —— 不对：要么四十次全成（上界没生效），要么写满之后 docs 读不到了"));
console.log("种子族    " + (有真种子
  ? "种子里有 letters，那九族照验"
  : "占位种子没有 letters —— 函数、操作码、求值、跳转、调用、按名、数字、求值活、曲线这九项跳过")
  + (种子族成 ? "" : "  —— 不对：真种子在，可那几族里有没通过的"));
console.log("种子编译器  " + (种子编译行
  ? "begin / " + JSON.stringify(种子编译行[1].trim()) + " / ret " + 种子编译行[2]
  : "(没跑到)")
  + (种子编译成
    ? (有真种子 ? "  —— 自举种子的 main 在 YNOK 上把内置程序编成一个块，以数值 0 返回" : "  —— 占位种子，这一步跳过")
    : "  —— 不对：应当在 begin 与 ret 之间只打印「1 个块」，并且 ret 1"));
console.log("种子源编译器  " + (种子源编译行
  ? "begin / " + JSON.stringify(种子源编译行[1].trim()) + " / ret " + 种子源编译行[2]
    + " / out " + 种子源编译行[3] + " " + 种子源编译行[4]
  : "(没跑到)")
  + (种子源编译成
    ? (有真种子 ? "  —— 种子读 src.hmoca（两个函数）写出 out.hmyrb，盘上读回 90 字节、FNV-1a 4a62d6f8" : "  —— 占位种子，这一步跳过")
    : "  —— 不对：应当打印「1 个块 → out.hmyrb」，盘上读回 90 字节与 4a62d6f8"));
console.log("种子导入编译器  " + (种子导入行
  ? "begin / " + JSON.stringify(种子导入行[1].trim()) + " / ret " + 种子导入行[2]
    + " / out " + 种子导入行[3] + " " + 种子导入行[4]
  : "(没跑到)")
  + (种子导入成
    ? (有真种子 ? "  —— 种子读 import 树（entry → helper，21 个函数）写出 out2.hmyrb，三块 676 字节，盘上读回 FNV-1a 995241d7" : "  —— 占位种子，这一步跳过")
    : "  —— 不对：应当打印「3 个块 → out2.hmyrb」，盘上读回 676 字节与 995241d7"));
console.log("种子真源编译器  " + (种子自举行
  ? "begin / " + JSON.stringify(种子自举行[1].trim()) + " / ret " + 种子自举行[2]
    + " / out " + 种子自举行[3] + " " + 种子自举行[4]
  : (读到.includes("Yunooka: hmyr seed self skip") ? "skip（盘上没有 self/compile.hmoca）" : "(没跑到)"))
  + (种子真源成
    ? (读到.includes("Yunooka: hmyr seed self skip")
      ? "  —— 这一趟没给 --hmyr-self，真实 self 源没上盘"
      : (有真种子 ? "  —— 种子读真实 self 树 compile（十份）写出 out3.hmyrb，244 块 62,365 字节，盘上读回 FNV-1a b5ba507f（与桌面种子、JS 编译器相同）" : "  —— 占位种子，这一步跳过"))
    : "  —— 不对：应当打印「244 个块 → out3.hmyrb」，盘上读回 62,365 字节与 b5ba507f"));
const 结构成 = 伪造模式
  // 伪造那一趟只验这一对：FNV-1a 那一层必须是绿的（否则它没造出该造的处境），
  // 而 SHA-256 那一层必须红并且点出名字。别的判据在这一趟会跟着变（首字节改了，
  // identify 认不出），那些红与这一块无关，所以不要求。
  ? (核成 && 签红)
  : 保护成 && 种子族成 && (无补丁模式 || 其余成);
// 成败三条合成一条：缺行、分配、结构。放在这里算，因为它要用到上面那个结构成 ——
// 这也是第一次把它写在前面时的报错原因（Cannot access before initialization）。
const 成了 = 缺.length === 0 && 分配成 && 结构成;
console.log("时钟      " + (钟行 ? "四千轮之后 " + 钟行[1] + " 个计数" : "(没跑出来)")
  + (钟成 ? "  —— rdtsc 在走：等键的预算从此可以是一条真时长，而不是循环次数"
    : "  —— 不对：这一行没有，或者差值是 0（这台机器上 rdtsc 不动）"));
console.log("换算      " + (率行
  ? "每秒 " + 率行[1] + " 个计数，约 " + (Number(率行[1]) / 1e9).toFixed(2) + " GHz"
  : "(没跑出来)")
  + (率成 ? "  —— 计数与秒之间有了换算：超时打印的那个数从此是一段时间"
    : "  —— 不对：要么这一行没有（秒字段没在跳），要么那个数不在半个到二十个 GHz 之间"));
console.log("分配      " + (地址批.length ? 地址批.join("  ") : "(没有)")
  + (分配成 ? "  —— 三条，从 0x400000 起、按 16 对齐、逐块递增"
    : "  —— 不对：应当是三条、首条 0000000000400000、末位为零、递增"));
console.log("截屏      " + 截屏);
console.log("");
console.log(成了
  ? "五行都在，链条是五段：引导、第二段、保护模式、长模式、堆。"
  : 缺.length
    ? "缺：" + 缺.join("、") + " —— 断在那一行前面。"
    // 行都在而仍然红，是「结构不对」：某个数不是该有的那个。上一次红就是这一种 ——
    // 把 first 的期望临时写成 257，串口一行不少，红在数字上。这两种红要说成两件事，
    // 否则「缺：」后面跟一个空名单，读起来像工具坏了。
    : "行都在，但结构不对 —— 上面标着「不对」的那一行就是。");

// 红了就把这一趟的完整输出留下来。
//
// 偶发失败最贵的不是它本身，而是撞上之后没有证据 —— 上一次红的时候只看到「exit=1」，
// 而下面那个「不对：……」的名单当场就随进程一起没了，于是只能重跑；重跑五次全过，
// 什么也没学到。留下一份，下一次撞上时至少知道自己错过了哪一条。
if (!成了) {
  // 先说出是哪一条。以前红的时候只有一句「上面标着不对的那一行就是」，而万一那条
  // 判据本身没打印失败原因（比如它在别处的 && 链里），这句话就是一句空话。诊断把
  // 三条与其余那一长串挨个拆开，红的成分直接点名 —— 读的人不必再从串口里反推。
  const 坏 = [];
  if (缺.length) 坏.push("缺行：" + 缺.join("、"));
  if (!分配成) 坏.push("分配");
  if (!种子族成) 坏.push("种子族（有真种子，但那几族里有的没通过）");
  if (!保护成) 坏.push("保护（" + [
    修成 ? "" : "修成",
    核成 ? "" : "核成",
    补完没进 ? "" : "补完没进",
  ].filter(Boolean).join("、") + "）");
  if (!无补丁模式 && !其余成) {
    const 成分 = {
      ata: ata成, ata多: ata多成, 时钟: 钟成, 信箱: 信成, 来源: 源成, 异常: 陷成, 键盘: 键成, 交互: 活成,
      主包: 程成, 分段: 分段成, UTF8: utf8成, 基础库: 基础库成, 基础读: 基础读成, 基础缺: 基础缺成, 基础退: 基础退成, 算术: 求和成, 尺: 尺成, 写盘: 存成, 目录列: 列成2,
      目录满: 满成, 隔壁目录: 晚成, 删除: 删成,
      文件系统: 补丁模式 ? fs头成 : fs成,
      打开: 打开成, 两层: 深成, 三层: 更成, 第二块盘: 二成, 写: 写成,
      共享: 共成, 网卡: 网成, 边界: 家成, 加入: 加成, 共享见面: 家共成, 门: 门成,
      像素: 像成, 画线: 线成, 算数: 算成, 扫描: 扫成, 规则: 规成, 曲线: 图成,
      索查: 索成, 窗口: 窗成, 此电脑: 列成, 健康: 健成, 大小: 量成, 能力: 力成, 盘空间分段: 空间段成, 系统保护: 守成,
      详情: 详成, 签名: 签成, 域算术: fp成, 域加减: fp2成, 点运算: pt成, 标量乘: ptm成,
      点编码: pte成, 点解码: ptr成, 验签: sig成, 第三环: on3成, 盘健康: nv健康成,
      切词: 回声成, sha512: sha512成, myon写: myon写成, 健康汇总: dh成, 桥接: myon2成, HIREN: hiren成, 种子编译器: 种子编译成, 种子源编译器: 种子源编译成, 种子导入编译器: 种子导入成, 种子真源编译器: 种子真源成,
      扇区回收: 回收成, 同级: 同成, 每源焦点: 焦点成, 准入: 准入成, 撤销: 撤销成, 记录: 记成, 移窗: 移窗成,
      // 窗口成 与 窗成 是两个不同的人：窗口成 是「包画了一个窗口」（win px），
      // 窗成 是「这台电脑的骨架」（window，四个位置各一种颜色）。两块都要点名。
      窗口包: 窗口成,
      认前二: 认前二, 认第三: 认第三, 认外五: 认外五, 认外七: 认外七, 认外八: 认外八, 格: 格成, 嵌: 嵌成, 字: 字成, 清: 清成, 字串: 字串成, 上: 上成, 行: 行成, 小: 小成, 包字: 包字成, 包回: 包回成, 标题: 标题成, 裁: 裁成, 文: 文成, 槽: 槽成, 环: 环成, 局: 局成, 拖: 拖成, 帧: 帧成, 重: 题成, 值: 桥值成, 送: 送值成, 绘: 重画成, 移: 移位成, 两: 两值成, 序: 减序成, 落: 落点成, 寸: 尺寸成, 高: 高位成, 壳: 壳成, 事件: 事件成, 拒: 拒成, 绑: 绑成, 工: 工成, 伪: 伪成, 注: 注成, 锁: 锁成, 信: 信活成,
      // 重求成 与 曲线成 不在这张表里：它们归种子族管了（重求成 要种子里的 units 这个名字，
      // 曲线成 要种子里的表达式）。留在这张表里会把「其余」一直标红，而红的原因是前提
      // 不存在 —— 那种红与「这一块坏了」长得一样，正是这一轮要拆开的那件事。
      除法: 除成, 数学: 数学成, 字库: 字体成, 字库画: 字画成, 字库宽画: 字宽画成, 包假: 包假成, 包假文: 包假文成, 插入: 插入成, 剪: 剪成, 编辑: 编辑成, 按键: 按键成, 光标: 光标成, 输入: 输入成, 信键: 信键成, 多行: 多行成, 多长: 多长成, 启动: 启动成, 程序: 程序成, 持: 持成, 索引: 索引成, 索引扫: 索引扫成,
      声明满: 声明满成, 声明签: 声明签成,
    };
    坏.push("其余（" + Object.entries(成分).filter(([, v]) => !v).map(([k]) => k).join("、") + "）");
  }
  console.log("诊断      " + (坏.join("  ") || "(点名不到 —— 这是判据汇总自己的错，要修"));
  const 落 = path.join(建, "failed-run.txt");
  fs.writeFileSync(落, 读到, "utf8");
  console.log("这一趟红了，完整串口输出留在 " + 落);
}
// 绿的样本也要留，因为它回答的是红样本回答不了的那个问题：一条判据是「本来就这样」，
// 还是「被这一趟改坏了」。只有一份红的，看见现象却看不见它的来处 —— 上一轮就是这样
// 在「信箱那一行不见了」上原地推了好几圈。红的自动留，绿的按 --save-log 留。
if (成了 && process.argv.includes("--save-log")) {
  const 落 = path.join(建, "last-run.txt");
  fs.writeFileSync(落, 读到, "utf8");
  console.log("完整串口输出留在 " + 落);
}

if (!留机) {
  // 在关掉之前问一次虚拟机的内部计数。
  //
  // 日志里的那一份是关机时写的，而这一套用 controlvm poweroff 硬断电 —— 实测统计停在
  // 启动后一分零五秒，而整趟跑了三分多钟。所以「Insert 0 calls」不是事实，是没写完。
  // debugvm info pdm 是趁它还活着的时候问，给的是这一趟真实累计。
  try {
    // info pdm 这个名字不存在（VERR_FILE_NOT_FOUND），所以两个候选都试一遍并把结果都
    // 留下 —— 试错的那一份也是记录：下一次不必再猜哪个名字对。
    fs.writeFileSync(path.join(建, "pdm.txt"), "", "utf8");
    for (const 项 of ["ps2k", "ps2c"]) {
      const 计数 = vbox(["debugvm", 机名, "info", 项], 60000);
      fs.appendFileSync(path.join(建, "pdm.txt"),
        "=== " + 项 + " ===\n" + String(计数.stdout || "") + String(计数.stderr || "") + "\n", "utf8");
    }
  } catch { }
  vbox(["controlvm", 机名, "poweroff"]);
  // 关机之后要等它真的停、盘真的交出去，第二趟才起得来。
  //
  // 不等的话，下一次 startvm 会说「另一个程序正在使用此文件」—— 而那句话出现在第一趟跑完
  // 之后，读起来像「第一趟把盘弄坏了」。它其实是「上一台还没死透」。build 之前那一处、
  // 开工之前那一处、以及这里，三处用同一条规则：poweroff，然后等状态真的变成 poweroff。
  for (let i = 0; i < 20 && 态() !== "poweroff"; i++) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  }
}

// ---- 四、第二趟：同一块盘，再启动一次 ----
//
// 落盘这件事只能在跨启动的时候证明。同一次运行里写下去再读回来，读到的也可能只是内存 ——
// 而这一条最该否掉的正是那种「看起来写成功了」的实现。所以第二趟只差一件事：
// 盘上已经躺过那 512 个字节，而这一次没有任何代码去写它。
//
// 串口文件先清空：VBox 的 --uartmode1 file 是追加写，不清的话第二趟的「读过」里还留着
// 第一趟的字，那时 survived 与 same 就分不开了。
const 存活成 = (() => {
  if (留机) return true;                  // 留机模式下第二趟没有意义，不当失败
  // 清空串口文件。这一步会撞锁，而且是这一套里最容易被误读的一处：VBox 的 uartmode1
  // file 后端在机器关掉之后还会短暂持有这个文件，于是 writeFileSync 抛 EBUSY，而未捕获的
  // 异常会让整趟在第二趟之前就退出 —— 日志停在「五行都在」,连「落盘」那一行都不打，
  // 读起来像第一趟把盘弄坏了。一次 EBUSY 不该有这种后果，所以重试几次。
  for (let i = 0; i < 10; i++) {
    try { fs.writeFileSync(串口, "", "utf8"); break; }
    catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300); }
  }
  const 又起 = vbox(["startvm", 机名, "--type", "headless"]);
  if (又起.status !== 0) return false;
  let 又读到 = "";
  // 两百轮（一百秒）。第二趟没有人给它送方向键 —— 那一趟的循环只等串口，不送按键 ——
  // 所以每个等待窗口都会耗到预算用完。这一趟原本是六十秒，加上移窗那两个窗口就挤到了
  // 边界上，症状是「第二趟没有 save survived」，而它红的样子与「落盘失败」一模一样。
  // 放宽到七十五秒之后够用了，直到信箱升级那一格又加了一个等待窗口，并且**每 4096 轮
  // 要读一次盘**：一个等待从三秒变成四秒左右，八个窗口就是三十多秒。再放二十五秒。
  // 每一次放宽都记在这里，因为「窗口不够」与「那一块坏了」在串口上是同一种样子。
  // 第二趟也跑同样四格种子测试；真源树编译（compile 十份）实测约两分钟，窗口给到 3000 秒。
  for (let i = 0; i < 6000; i++) {
    睡(500);
    try { 又读到 = fs.readFileSync(串口, "utf8"); } catch { }
    // 等到 save 那一段，不只是 persist —— persist 在 run_save_test 之前，而第二趟
    // 一旦见到 persist 就断电，save 根本没机会跑。上一版就是这样：落盘其实成功了，
    // 而串口里永远没有那一行，于是判据红在一个它自己造成的缺口上。
    // 等最晚的那一段。claim 的落盘在启动流程末尾，比 save 那一行晚好几秒 ——
    // 原先等 save，等待在它那里就结束，而 claim persisted 还没打出来，第二趟的串口里
    // 于是少了这一行，读起来像「没落盘」，实际只是没等到。
    // 等最晚的那一段。启动流程的顺序是 persist → claim（签名、落盘、整表）→ save，
    // 所以 save 那一行最晚。等它，前面那些行都已经在串口文件里了。
    //
    // 改这个条件改错过两次：等 claim persisted 时，「整表」那几行在它之后，抓不到；等
    // claim table load 时，save survived 在它之后，于是「第二趟没见到那一份」。两次都
    // 红得像落盘失败，实际只是等待结束得比那一段早。
    //
    // 第三次：save 之后排着四格种子测试，真源自举（paths.hmoca，4 块）要几十秒。
    // 第二趟以前在 save 后 1.8 秒就断电，那时 HIREN 的写删还跑不到 —— HIREN删落盘
    // 于是红成「第二趟若报文件已存在」，其实是根本没等到。有 HIREN 包时等到
    // hiren delete end，没有时才退回 save。
    const 等到 = 有hiren包 ? /Yunooka: hiren delete end/ : /Yunooka: save (survived|out\.txt)/;
    if (等到.test(又读到)) {
      // 见到 persist 那一行之后再等一会儿，让后面几行也写出来
      for (let j = 0; j < 6; j++) {
        睡(300);
        try { 又读到 = fs.readFileSync(串口, "utf8"); } catch { }
      }
      break;
    }
  }
  vbox(["controlvm", 机名, "poweroff"]);
  // 第二趟的串口留一份 —— 一次 running 里它只存在内存里，而「第二趟没到」有两种可能：
  // 它根本没起来，或者它起来了而没到 persist 那一段。两者的串口完全不同。
  try { fs.writeFileSync(path.join(建, "serial2.log"), 又读到, "utf8"); } catch { }
  return /Yunooka: persist survived a reboot/.test(又读到);
})();
// 第二趟里包写下的那一份还在不在。
//
// 它靠的是 serial2.log —— 那一趟只跑一次，串口不留就再也没有证据。而这一条与上面那条
// 各管一个层次：上面证明裸扇区写下去会留在盘上，这一条证明文件系统那一层也是。
const 二趟 = (() => {
  try { return fs.readFileSync(path.join(建, "serial2.log"), "utf8"); } catch { return ""; }
})();
// 第二趟的 stage2 必须是 build 写的那一份。
//
// 上一轮 remove 那一趟就坏在这里：第二趟报 seed ok 38072，而占位种子是四十字节，
// 也就是第二段在盘上被改过。而串口上它只表现为「没有 persist survived」—— 那与
// 「第二趟根本没起来」混在一起，而两者的修法完全不同。
//
// 这一条的红有据可查：上一轮的串口就是 40 与 38072 这一对。所以它不是一条想出来的
// 判据，它是一条补写的判据 —— 那个错先发生，然后才有了它。
const 一趟种子 = /Yunooka: seed ok (\d+)/.exec(读到);
const 二趟种子 = /Yunooka: seed ok (\d+)/.exec(二趟);
const 种子同 = 留机 || (一趟种子 !== null && 二趟种子 !== null
  && 一趟种子[1] === 二趟种子[1]);
const 存存活 = /Yunooka: save survived docs\/inner\.txt ([0-9A-F]+) (\d+)/.exec(二趟);
const 存存活成 = 留机 || (存存活 !== null && !/^0+$/.test(存存活[1]) && Number(存存活[2]) > 0);
const 二趟HIREN写 = /Yunooka: hiren write begin[\s\S]*?Yunooka: hiren write end/.exec(二趟);
const 二趟HIREN删 = /Yunooka: hiren delete begin[\s\S]*?Yunooka: hiren delete end/.exec(二趟);
const HIREN删落盘 = 留机 || !有hiren包 || (
  二趟HIREN写 !== null && 二趟HIREN写[0].includes("模式 新建")
  && 二趟HIREN写[0].includes("字数 2")
  && 二趟HIREN删 !== null && 二趟HIREN删[0].includes("Kohane 删掉啦")
  && /错误 路径不存在：docs\/sub\/hiren_note\.txt/.test(二趟)
);
// 声明落盘：两行读数在**不同的启动**里。
//
// 第一趟 claim saved（写下去并立刻读回一遍），第二趟 claim persisted（跨启动读回来）。
// 缺第一行是根本没写，缺第二行是写了没留住 —— 两种坏法不一样。而 claim lost 一次都不许
// 出现：它是「读回来了但字段不对」与「写不成 / 读不成」共用的一句话，两种都该红。
const 声明存成 = 留机 || (/Yunooka: claim saved/.test(读到)
  && /Yunooka: claim persisted/.test(二趟)
  && !/Yunooka: claim lost/.test(读到)
  && !/Yunooka: claim lost/.test(二趟));
// 整张表的落盘：写几条、读回几条。
//
// 第一趟 load 必须是零（60010 是全新扇区），然后 saved 2（两条都写进去了）；第二趟 load
// 必须是 2。三个数一起才说清两件事：序列化把两条都写对了，而「区分两趟」真的按盘上内容
// 做的 —— 只看 saved 2，一个「读完永远是 2」的实现也能过。
//
// 而这一格真正的教训在扇区号上：上一版两个测试共用 60001，于是整表版读到的第一个字是
// 单人版写下的「主体 7」。隔离之后三个数一次就对了 —— 那一轮的排查方向（序列化、rax、
// 寄存器）全错，错在「两个测试争一片盘」。
const 表第一 = /Yunooka: claim table load (\d+)/.exec(读到);
const 表存 = /Yunooka: claim table saved (-?\d+)/.exec(读到);
const 表第二 = /Yunooka: claim table load (\d+)/.exec(二趟);
const 声明表成 = 留机 || (表第一 !== null && 表第一[1] === "0"
  && 表存 !== null && 表存[1] === "2"
  && 表第二 !== null && 表第二[1] === "2"
  && !/Yunooka: claim table failed/.test(读到)
  && !/Yunooka: claim table failed/.test(二趟));
console.log("声明表盘  " + (表第一 && 表存 ? "第一趟 load " + 表第一[1] + " saved " + 表存[1] : "(第一趟没跑到)")
  + (表第二 ? "，第二趟 load " + 表第二[1] : "")
  + (声明表成 ? "  —— 两条都写进去了，第二趟读回来也是两条：遍历与序列化都通了"
    : "  —— 不对：应当是 0 / 2 / 2，且 claim table failed 不许出现"));
// 字形描述：命令串读得出来 —— 数出几条命令、几个数字。
//
// 两个数一起：命令数证明字母分支走到了，数字数证明十进制解析一路吃到底。「M 100,200
// L 300,400 C 400,500 600,700 800,900 Z」是四条命令、十个数字（2 + 2 + 6）。只数命令的
// 话，一个「数大写字母」的实现也能过，而它根本不懂坐标。
//
// 这一格不做光栅化：把轮廓填成像素要一个扫描线填充器，而那与「读得懂命令串」是两件不同
// 的活。所以判据落在这里，而不是「画出来的像素对不对」。
const 字述行 = /Yunooka: glyph desc cmds=(\d+) (\d+)/.exec(读到);
const 字述成 = 字述行 !== null && 字述行[1] === "4" && 字述行[2] === "10";
console.log("字形描述  " + (字述行 ? "命令 " + 字述行[1] + " 个、数字 " + 字述行[2] + " 个" : "(没跑到)")
  + (字述成 ? "  —— 移、线、曲、闭四条命令都认出来了，而十个坐标是十进制解析吃下去的"
    : "  —— 不对：应当是四条命令、十个数字"));
// 顶点数组：菱形那一行（四条 M/L）收成四个点，首尾各报一个。
//
// 三个数分开说事。verts 说每个 M/L 都收了一个点 —— 但它说不了「收到的是什么」；first 与
// last 说收进来的是坐标：首点 (500,0)、尾点 (0,500)，两个都不为零又互不相同。一个「把
// 数字都收进来但顺序读错」的实现给得出四，给不出这两个点；一个只数命令不转型的实现连四
// 都给不出。
//
// 这一行没有曲线：C 与它那六个数字被跳过，所以它验的是「直线段能成为顶点」。曲线细分是
// 下一格，那时这同一条判据会多一段。
// 两行一起看：第二行的菱形验「M 与 L 各收一个点」，第一行的曲线验「C 长成八个点」。
// 只有前者的话，一个把 C 与它那六个数字跳过的实现照样绿 —— 它收得到四个点，只是那条
// 曲线从来没进过多边形。
const 路径行 = /Yunooka: glyph path verts=(\d+) first=(-?\d+),(-?\d+) last=(-?\d+),(-?\d+)/.exec(读到);
const 路径曲行 = /Yunooka: glyph path curve verts=(\d+) first=(-?\d+),(-?\d+) mid=(-?\d+),(-?\d+) last=(-?\d+),(-?\d+)/.exec(读到);
const 字路成 = 路径行 !== null && 路径行[1] === "6"
  && 路径行[2] === "500" && 路径行[3] === "0"
  && 路径行[4] === "0" && 路径行[5] === "500"
  && 路径曲行 !== null && 路径曲行[1] === "12"
  && 路径曲行[2] === "100" && 路径曲行[3] === "200"
  && 路径曲行[4] === "512" && 路径曲行[5] === "612"
  && 路径曲行[6] === "800" && 路径曲行[7] === "900";
console.log("字形顶点  " + (路径行 ? 路径行[1] + " 个，首 (" + 路径行[2] + "," + 路径行[3] + ")、尾 ("
  + 路径行[4] + "," + 路径行[5] + ")" : "(没跑到)")
  + "；" + (路径曲行 ? "带曲线 " + 路径曲行[1] + " 个，中点 (" + 路径曲行[4] + "," + 路径曲行[5]
    + ")、终点 (" + 路径曲行[6] + "," + 路径曲行[7] + ")" : "带曲线的那行没跑到")
  + (字路成 ? "  —— 四条命令四个点、一条曲线八个点，描述真的成了一条能填的多边形"
    : "  —— 不对：菱形应当四个顶点、曲线那行应当十个点，中点 (512,612)"));
// 曲线细分：一条不对称的三次曲线细分八段，中点是算出来的。
//
// 控制点 (0,0) (100,0) (500,1000) (1000,1000)，t=1/2 时 x=350、y=500，t=1 时就是 P3。
// 中点两个数不同 —— 对称曲线在 t=1/2 给出两个相等的数，一个把 x 与 y 弄反的实现照样绿；
// 而「终点等于 P3」单独钉住 t 真的走到了一，一个只走到 0 附近、或者段数算错的实现过不了
// 它。段数八也是判据：它说收进来的是八段，不是八次尝试。
const 曲线行 = /Yunooka: glyph curve segs=(\d+) mid=(-?\d+),(-?\d+) last=(-?\d+),(-?\d+)/.exec(读到);
const 曲成 = 曲线行 !== null && 曲线行[1] === "8"
  && 曲线行[2] === "350" && 曲线行[3] === "500"
  && 曲线行[4] === "1000" && 曲线行[5] === "1000";
console.log("曲线细分  " + (曲线行 ? 曲线行[1] + " 段，中点 (" + 曲线行[2] + "," + 曲线行[3]
  + ")、终点 (" + 曲线行[4] + "," + 曲线行[5] + ")" : "(没跑到)")
  + (曲成 ? "  —— 中点是公式算出来的，终点就是 P3 本身"
    : "  —— 不对：应当是八段、中点 (350,500)、终点 (1000,1000)"));
// 缩放：一千单位的下半方块变成十六像素。
//
// 这个形状是造出来的，不是哪个真字符 —— 这一格验的是缩放与 y 翻转，用自己造的形状才能把
// 「某个字符的数据对不对」排除在外。
//
// 四个数：rows=8 说填了八行；pixels=128 是十六乘八，说每一行都是整宽（一个只画中间几个
// 像素的实现给得出八行，给不出这个数）；top=0000 与 bottom=2F2F 一起说填的是下面 —— 一个
// 没翻转 y 的实现亮的是上面八行，行数照样是八，只有这两个数能把它分出来。
const 缩放行 = /Yunooka: glyph scale rows=(\d+) pixels=(\d+) top=([0-9A-F]{4}) bottom=([0-9A-F]{4})/.exec(读到);
const 缩放成 = 缩放行 !== null && 缩放行[1] === "8" && 缩放行[2] === "128"
  && 缩放行[3] === "0000" && 缩放行[4] === "2F2F";
console.log("缩放到像素 " + (缩放行 ? 缩放行[1] + " 行、" + 缩放行[2] + " 个像素，顶 " + 缩放行[3]
  + "、底 " + 缩放行[4] : "(没跑到)")
  + (缩放成 ? "  —— 一千零二十四单位的下半块落在十六像素的下半，整宽整行"
    : "  —— 不对：应当八行、128 个像素、顶 0000、底 2F2F"));
// 第四档：描述渲染出来的 16×16 与位图是同一片像素。
//
// 这是两条路第一次合流。描述那条路读 glyphs.hmgd 的第三行（「あ」，由 trace 从 .hex 反推）、
// 收成顶点、缩放十六、填；位图那条路按码点从 font.hmft 取同一个字形。同源不同路 —— 中间的
// 加工完全不同，所以「一致」这句话有内容。
//
// 三个数一起看：same 与 diff 是逐格比较的结果，lit 是位图里亮格的个数。lit 不可省：
// 没有它，一个「两边都全暗」的实现同样报「一致」，而那不是这条路走通了，是两边都空。
//
// 三个字形而不是一个：十六宽、中间有洞的（あ），十六宽、细笔画的（い），八宽的（下划线）。
// 形状的多样性才是填充器最容易出错的地方 —— 一个字符全中只说明那一个形状对。而八宽那一行
// 还钉住另一件事：宽度是从条目里读出来、按它缩放与比较的，一个只认十六宽的实现过不了它。
const 字形表 = [["3042", 256, 42], ["3044", 256, 21], ["005F", 128, 7], ["4EBA", 256, 26], ["53E3", 256, 44]];
const 比行们 = [...读到.matchAll(/Yunooka: glyph cmp ([0-9A-F]{16}) (\d+) diff=(\d+) lit=(\d+)/g)]
  .map((m) => [m[1].slice(-4), Number(m[2]), Number(m[3]), Number(m[4])]);
const 比对 = 字形表.map(([码, 格数, 亮]) => {
  const 有 = 比行们.find((r) => r[0] === 码);
  return 有 !== undefined && 有[1] === 格数 && 有[2] === 0 && 有[3] === 亮;
});
const 渲成 = 比行们.length === 字形表.length && 比对.every(Boolean);
console.log("描述到位图 " + (比行们.length
  ? 比行们.map((r) => r[0] + " 一致 " + r[1] + " 不同 " + r[2] + " 亮 " + r[3]).join("；")
  : "(没跑到)")
  + (渲成 ? "  —— 有洞的、细笔画的、八宽的五条路都收敛到同一片像素"
    : "  —— 不对：应当 3042 一致 256、3044 一致 256、005F 一致 128、4EBA 一致 256、53E3 一致 256，不同都是 0"));
// 手写字形：字库里没有它，画出来的每一格都只能来自那段轮廓。
//
// 码点 E000 在私用区，font_glyph_of 查不到它 —— infont 必须是 0，否则「独立于位图」这句
// 话没有证据。形状是十字：十六格见方里亮中间两列与中间两行，共 60 格（32 加 32 减掉交叉
// 的 4）。rows 与 pixels 一起才说得清「画了多大一片」与「画了多少」—— 只报一个的话，一个
// 填满全图再擦掉几格的实现也算对。
const 手行 = /Yunooka: glyph hand infont=(\d+) rows=(\d+) pixels=(\d+)/.exec(读到);
const 手成 = 手行 !== null && 手行[1] === "0" && 手行[2] === "16" && 手行[3] === "60";
console.log("手写字形  " + (手行 ? "字库里有没有 " + 手行[1] + "、填 " + 手行[2] + " 行、亮 "
  + 手行[3] + " 格" : "(没跑到)")
  + (手成 ? "  —— 一个字库里没有的字符，只凭一段描述画出了六十格的十字"
    : "  —— 不对：应当 infont=0、十六行、六十格"));
// 一行文字：十六宽、八宽、十六宽三个码位，各自落在自己的列里。
//
// 三个数分开报，因为它们各抓一种错：段一 42 说起点那个字形画对了，段二 7 说窄的那个也画
// 了，段三 21 说它落在第 24..40 列而不是更右边。第三个数是关键 —— 一个「x 按十六推进」
// 的实现会把八宽那个也当十六宽推进，第三个字形从第 32 列起画，段三里只剩八列有内容。而
// 它过得了前两段，因为前两个在两种推进方式下位置相同。
//
// 这是「宽度是数据」在渲染层的第一次兑现：字库那一格把它写进了格式，这一格把它用出去。
const 文书行 = /Yunooka: text16 wide=(\d+) narrow=(\d+) wide2=(\d+)/.exec(读到);
const 文排成 = 文书行 !== null && 文书行[1] === "42" && 文书行[2] === "7" && 文书行[3] === "21";
console.log("一行文字  " + (文书行 ? "十六宽 " + 文书行[1] + "、八宽 " + 文书行[2] + "、再十六宽 "
  + 文书行[3] : "(没跑到)")
  + (文排成 ? "  —— 三个码位按各自的宽度排开，窄的那个没有多占八列"
    : "  —— 不对：应当 42、7、21"));
// 宿主那条文本口：内嵌表里没有的码位回落到位图字库，而推进按返回的宽度。
//
// 两个数：左十六列 42、右十六列 21。段一 42 说第一个字来自盘上字库而不是内嵌表（内嵌表
// 里没有假名）；段二 21 说第二个字没有压在第一个身上 —— 一个固定推进八列的实现会那样，
// 而它照样画得出段一的 42。
const 文串行 = /Yunooka: utf16 a=(\d+) b=(\d+)/.exec(读到);
const 文串成 = 文串行 !== null && 文串行[1] === "42" && 文串行[2] === "21";
console.log("宿主文本口 " + (文串行 ? "左 " + 文串行[1] + "、右 " + 文串行[2] : "(没跑到)")
  + (文串成 ? "  —— 内嵌表里没有的假名从盘上字库取位图，而下一格按它的宽度起笔"
    : "  —— 不对：应当 42 与 21"));
// 求交：一条水平线与三角形三条边相遇的位置。三个数各管一件事 —— 个数管「该参与的边都
// 参与了」，x 管 y 真的进了运算，最后那个 0 管「不穿的行一个交点都不给」。
//
// 为什么不用方形而用三角形：方形两条竖边的 x 与扫描线无关，一个把 y 丢掉、只报两个竖边
// 位置的实现照样能过。斜边不行 —— y 一动，275/125 就变成 225/175。而「排序还没做」这件事
// 也落在读数里：150 那一行先 275 后 125，按边序而不是按大小。
const 填充交行 = /Yunooka: fill hits y150=(\d+):(-?\d+),(-?\d+) y250=(\d+):(-?\d+),(-?\d+) up=(\d+)/.exec(读到);
const 求交成 = 填充交行 !== null
  && 填充交行[1] === "2" && 填充交行[2] === "275" && 填充交行[3] === "125"
  && 填充交行[4] === "2" && 填充交行[5] === "225" && 填充交行[6] === "175"
  && 填充交行[7] === "0";
console.log("填充求交  " + (填充交行 ? "y150 得 " + 填充交行[1] + " 个（" + 填充交行[2] + "," + 填充交行[3] + "）"
  + "、y250 得 " + 填充交行[4] + " 个（" + 填充交行[5] + "," + 填充交行[6] + "）、y50 得 " + 填充交行[7] + " 个"
  : "(没跑到)")
  + (求交成 ? "  —— 斜边的交点是 y 算出来的，不是照抄竖边的位置；而线外的行一个都不给"
    : "  —— 不对：应当是 y150 得 2 个（275,125）、y250 得 2 个（225,175）、y50 得 0 个"));
// 排序：锯齿形五边形的一条扫描线给出四个交点，而顶点顺序反着写，于是边序给的是
// 350,250,150,50 —— 严格逆序。四个元素完全倒过来，插入排序必须真的动三次。
//
// 两段读数一起看：in 是求交给的、out 是排序给的。只报 out 的话，一个把输入换成常量
// 数组的实现照样绿；只报 in 的话，排序写没写都一样。而拿 7,2,9,4 这种人造数组也不行 ——
// 它只证明「排得动数」，不证明「排序接在求交后面」。
const 填充序行 = /Yunooka: fill sort in=(-?\d+),(-?\d+),(-?\d+),(-?\d+) out=(-?\d+),(-?\d+),(-?\d+),(-?\d+)/.exec(读到);
const 排序成 = 填充序行 !== null
  && 填充序行[1] === "350" && 填充序行[2] === "250"
  && 填充序行[3] === "150" && 填充序行[4] === "50"
  && 填充序行[5] === "50" && 填充序行[6] === "150"
  && 填充序行[7] === "250" && 填充序行[8] === "350";
console.log("填充排序  " + (填充序行 ? "边序 " + 填充序行.slice(1, 5).join(",") + " → 升序 "
  + 填充序行.slice(5, 9).join(",") : "(没跑到)")
  + (排序成 ? "  —— 四个交点被完全倒过来，而倒的是求交给的那四个数"
    : "  —— 不对：边序应当是 350,250,150,50，排序之后 50,150,250,350"));
// 填充：8x8 的方形填满，两个角在里、两条边界外；再填一个同尺寸的三角形。
//
// 五个数各管一件事。行数八证明 y 的半开范围走对了（画九行的实现给九）；in 两个字节都亮
// 证明填的是面而不是边框 —— draw_rect 那条路只画四条边，连第一个内点都过不了；out 两个
// 字节都暗各管一条轴的半开规则：把右边界也算进去的实现在第三点变亮，把下边界算进去的
// 在第四点变亮。两点都亮的话，它画出来的是 9x9 而不是 8x8。
//
// tri 那一段补的是判据的软处：方形是唯一一个「包围盒等于自己」的形状，所以只验方形的话，
// 一个把顶点数组当包围盒涂的实现照样绿。三角形包围盒一样大而形状只占一半，它的左下角
// (100,82) 在盒里、形外，必须是零；而 (104,82) 在形里，必须是亮。
//
// 判据之前先擦一遍 32x32：屏幕上留着前面测试画过的东西，「暗」只有在先擦干净之后才说明
// 问题 —— 同一类坑在字库那一格出现过，当时第四点读到的就是别人的 0x0F。
const 填面行 = /Yunooka: fill poly rows=(\d+) in=([0-9A-F]{4}) out=([0-9A-F]{4}) tri=([0-9A-F]{2})([0-9A-F]{2})/.exec(读到);
const 填面成 = 填面行 !== null && 填面行[1] === "8" && 填面行[2] === "2F2F"
  && 填面行[3] === "0000" && 填面行[4] === "2F" && 填面行[5] === "00";
console.log("填充面积  " + (填面行 ? 填面行[1] + " 行，里 " + 填面行[2] + "、外 " + 填面行[3]
  + "，三角形里 " + 填面行[4] + "、盒里形外 " + 填面行[5] : "(没跑到)")
  + (填面成 ? "  —— 八行八列真的被涂满，两条边界按半开落在外面，而三角形只涂它自己那一半"
    : "  —— 不对：应当八行、里 2F2F、外 0000、三角形 2F 与 00"));
console.log("声明落盘  " + (留机 ? "(留机模式，第二趟没跑)"
  : /Yunooka: claim saved/.test(读到) ? "第一趟写下了" : "(第一趟没写)")
  + (声明存成 ? "，第二趟读回来还是那五个字段：既定声明活过了重启"
    : "  —— 不对：第二趟应当报 claim persisted，而 claim lost 一次都不该出现"));
console.log("落盘      " + (存活成 ? "第二趟读到 survived" : "(第二趟没有 survived)")
  + (存活成 ? "  —— 关掉再开机，那 512 个字节还在盘上：写真的落下去了"
    : "  —— 不对：第二次启动应当报 persist survived a reboot"));
if (!留机) console.log("机器已关（--keep 可以留着它，用 GUI 打开看）。");
console.log("包写的东西 " + (留机 ? "(留机模式，第二趟没跑)"
  : 存存活 ? "save survived " + 存存活[1].slice(-3) + " " + 存存活[2] + " 字节" : "(第二趟没见到那一份)")
  + (存存活成 ? "  —— 上一次启动时包写的 docs/inner.txt，这一次开机还在"
    : "  —— 不对：第二趟应当报 save survived，也就是那一份真的落在盘上了"));
if (有hiren包) console.log("HIREN删落盘 " + (留机 ? "(留机模式，第二趟没跑)"
  : HIREN删落盘 ? "第二趟仍写新建并删成功  —— 上一趟 delete_file 的目录页真的落盘了"
    : "  —— 不对：第二趟若报文件已存在，delete_file 就还在内存里"));
console.log("第二趟的盘 " + (留机 ? "(留机模式，第二趟没跑)"
  : 一趟种子 && 二趟种子 ? "种子 " + 一趟种子[1] + " / " + 二趟种子[1] + " 字节" : "(没读到)")
  + (种子同 ? "  —— 两趟读到同一份 stage2，盘没有被写坏"
    : "  —— 不对：两趟读到的种子字节数不同，说明第二段在盘上被改过"));
const 全成 = 成了 && 存活成 && 存存活成 && HIREN删落盘 && 种子同 && 声明存成 && 声明表成 && 字述成 && 字路成 && 曲成 && 缩放成 && 渲成 && 手成 && 文排成 && 文串成 && 求交成 && 排序成 && 填面成;
process.exit(全成 ? 0 : 1);
