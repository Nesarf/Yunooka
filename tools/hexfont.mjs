// 把 Unifont 的 .hex 转成盘上的字库格式。
//
// 为什么自己写一个而不是直接用 Unifont 的 .bin：那两种格式解决不同的问题。Unifont 的
// 文本格式便于人读与比较；盘上那份要能被一个九万字节的第二段按偏移读出来。中间这一步
// 不写下来，每一次「这个字怎么是空的」都要回到几十兆的文本里翻。
//
// 盘上格式（版本三）：
//
//   0   魔数 YUNOFONT（八字节）
//   8   u32 版本（= 3）
//   12  u32 条目数
//   16  u32 块数
//   20  u32 块表字节长度
//   24  块表：每块 u32 起始码点 + u32 扇区偏移 + u32 扇区数 + u32 条目数（十六条一档）
//   之后各块，每一块从扇区边界开始
//
// 每块内部与版本二一样：u32 码点 + u8 宽 + 位图，条目长度 5 + 宽 × 2。
//
// 位图长度不是常数：高度固定十六行，每行「宽 / 8」个字节 ——
//   八宽    每行一字节  十六字节
//   十六宽  每行两字节  三十二字节
//   二十四宽 每行三字节  四十八字节
//   三十二宽 每行四字节  六十四字节
//
// 为什么要有块：全量基本平面是十二兆，而客人机的预读窗口只有五十几个扇区。所以字库
// 不能整个搬进内存，只能「先定块、读那块、块内找条」。块表因此要小到能常驻 ——
// 每块六十四条时，五万七千个字形是八百九十三块，块表一万零七百字节（二十一扇区）。
// 那个大小放进常驻缓冲是可能的，而把五万七千条偏移全放进去同样可能但没必要：
// 块的检索是线性的八百多次，而它代替了五万多次。
//
// 块与扇区对齐，是为了让「读一块」正好是一次整数扇区的读 —— 读者是 ATA，而它的
// 一次调用读一个扇区（ata_read 现在证明能连着读）。
//
// 版本二的条目不带块，也不带宽度以外的定位信息；版本三没有改条目的样子，只是把它
// 装进了块里，并且在头里加了一张表。版本一没有宽度字段，每条固定二十字节，只装得下
// 八宽 —— 那一版等于把基本平面里四万九千七百七十七个十六宽的字形挡在外面。
//
// 没有按码点排序的要求，但写出来的顺序照 .hex 的读入顺序 —— 排序是查找层的事，不是
// 存储层的事。

import fs from "node:fs";
import { pathToFileURL } from "node:url";

export function 解析(text) {
  const 条 = [];
  for (const 行 of text.split(/\r?\n/)) {
    const s = 行.trim();
    if (!s) continue;
    const 冒 = s.indexOf(":");
    if (冒 < 0) throw new Error("这一行没有冒号，不是 .hex：" + s);
    const 码点 = parseInt(s.slice(0, 冒), 16);
    if (!Number.isFinite(码点) || 码点 < 0 || 码点 > 0x10ffff) {
      throw new Error("码点不合法：" + s);
    }
    const 位 = s.slice(冒 + 1).replace(/\s+/g, "");
    // 一个 hex 字符是半个字节，而每个字形是十六行 —— 所以「字符数 / 32」就是每行
    // 的字节数，也就是宽度除以八。三十二个字符是八宽，六十四个是十六宽。
    if (位.length === 0 || 位.length % 32 !== 0) {
      throw new Error("位图长度应当是三十二的倍数（一档八像素宽），这一行是 "
        + 位.length + " 个字符：" + s);
    }
    const 每行字节 = 位.length / 32;
    if (每行字节 > 4) throw new Error("宽度超过三十二像素：" + s);
    条.push([码点, Buffer.from(位, "hex"), 每行字节 * 8]);
  }
  return 条;
}

export function 打包(条, 每块条目数 = 64) {
  const 块数 = Math.max(1, Math.ceil(条.length / 每块条目数));
  const 头长 = 24;
  const 表长 = 块数 * 16;
  // 块表之后按扇区对齐 —— 因为按块加载是「读扇区」，而一个块跨两个扇区就要读两次。
  const 体起 = Math.ceil((头长 + 表长) / 512) * 512;
  const 块 = [];
  let 游 = 体起;
  for (let i = 0; i < 块数; i++) {
    const 片 = 条.slice(i * 每块条目数, (i + 1) * 每块条目数);
    const 字节 = 片.reduce((n, [, 图]) => n + 5 + 图.length, 0);
    const 扇 = Math.ceil(字节 / 512);
    块.push({ 片, 起: 游, 扇 });
    游 += 扇 * 512;
  }
  const 包 = Buffer.alloc(游);
  包.write("YUNOFONT", 0, "ascii");
  包.writeUInt32LE(3, 8);
  包.writeUInt32LE(条.length, 12);
  包.writeUInt32LE(块数, 16);
  包.writeUInt32LE(表长, 20);
  let 表 = 24;
  for (const { 片, 起, 扇 } of 块) {
    包.writeUInt32LE(片[0][0], 表);          // 这一块的第一条是什么码点
    包.writeUInt32LE(起 / 512, 表 + 4);      // 相对字库起点的扇区偏移 —— 对齐之后必然整除
    包.writeUInt32LE(扇, 表 + 8);            // 这一块占几个扇区
    包.writeUInt32LE(片.length, 表 + 12);    // 几条
    表 += 16;
    let 写 = 起;
    for (const [码点, 图, 宽] of 片) {
      包.writeUInt32LE(码点, 写);
      包.writeUInt8(宽, 写 + 4);
      图.copy(包, 写 + 5);
      写 += 5 + 图.length;
    }
  }
  return 包;
}

export function 解包(包) {
  if (包.length < 24 || 包.toString("ascii", 0, 8) !== "YUNOFONT") {
    throw new Error("不是字库：魔数不对");
  }
  const 版本 = 包.readUInt32LE(8);
  if (版本 !== 3) throw new Error("字库版本不是三：" + 版本);
  const 条目数 = 包.readUInt32LE(12);
  const 块数 = 包.readUInt32LE(16);
  const 块 = [];
  const 条 = [];
  for (let b = 0; b < 块数; b++) {
    const 表 = 24 + b * 16;
    const 起码 = 包.readUInt32LE(表);
    const 扇 = 包.readUInt32LE(表 + 4);
    const 长 = 包.readUInt32LE(表 + 8);
    const 数 = 包.readUInt32LE(表 + 12);
    块.push({ 起码, 扇, 长, 数 });
    let 游 = 扇 * 512;
    for (let i = 0; i < 数; i++) {
      if (游 + 5 > 包.length) throw new Error("第 " + b + " 块被截断：第 " + i + " 条读不到码点");
      const 码点 = 包.readUInt32LE(游);
      const 宽 = 包.readUInt8(游 + 4);
      if (宽 === 0 || 宽 % 8 !== 0 || 宽 > 32) throw new Error("第 " + b + " 块的宽度不合法：" + 宽);
      const 字节 = (宽 / 8) * 16;
      if (游 + 5 + 字节 > 包.length) throw new Error("第 " + b + " 块被截断：第 " + i + " 条的位图读不全");
      条.push([码点, 包.subarray(游 + 5, 游 + 5 + 字节), 宽]);
      游 += 5 + 字节;
    }
  }
  if (条.length !== 条目数) {
    throw new Error("块里的条目加起来是 " + 条.length + "，而头部写的是 " + 条目数);
  }
  return { 版本, 块, 条 };
}

// 自测：两条样本走一遍「解析、打包、解包」，再逐字节比。
//
// 比的是位图本身而不是长度 —— 一个把字节顺序写反的实现长度完全正确，而它画出来的字
// 上下颠倒，那种错在屏幕上看最像「字体不对」。
if (process.argv[1] && process.argv[1].endsWith("hexfont.mjs")) {
  const 样本 = [
    "0041:0008 0808 0808 FFFF 0808 0808 0808 0808",
    "0042:0000 7E81 8181 81FF 8181 8181 8181 0000",
    "3042:0000 0000 0000 0000 0000 0000 0000 0000 0000 0000 0000 0000 0000 0000 0000 0000",
  ].join("\n");
  const 条 = 解析(样本);
  if (条.length !== 3) throw new Error("解析出 " + 条.length + " 条，应当是三条");
  if (条[0][2] !== 8) throw new Error("八宽那条被读成了 " + 条[0][2] + " 像素");
  if (条[2][2] !== 16) throw new Error("十六宽那条被读成了 " + 条[2][2] + " 像素");
  // 每块两条：三条样本于是落在两块上 —— 「跨块」这件事必须被走过一次，
  // 不然块表只在单块的情形下验过，而单块时块表与没有块表是同一件事。
  const 包 = 打包(条, 2);
  const 回 = 解包(包);
  if (回.版本 !== 3) throw new Error("版本读回来是 " + 回.版本);
  if (回.块.length !== 2) throw new Error("解包出 " + 回.块.length + " 块，应当是两块");
  if (回.块[0].起码 !== 0x41) throw new Error("第一块的起始码点是 0x" + 回.块[0].起码.toString(16));
  if (回.块[1].起码 !== 0x3042) throw new Error("第二块的起始码点是 0x" + 回.块[1].起码.toString(16));
  if (回.块[0].数 !== 2 || 回.块[1].数 !== 1) throw new Error("块内条目数不对：" + 回.块[0].数 + "/" + 回.块[1].数);
  if (回.条.length !== 3) throw new Error("解包出 " + 回.条.length + " 条");
  for (let i = 0; i < 3; i++) {
    if (回.条[i][0] !== 条[i][0]) throw new Error("第 " + i + " 条码点不同");
    if (回.条[i][2] !== 条[i][2]) throw new Error("第 " + i + " 条宽度不同");
    if (!回.条[i][1].equals(条[i][1])) throw new Error("第 " + i + " 条位图不同");
  }
  // 反向：把第一条位图的第一个字节改掉，必须认得出来。
  //
  // 偏移是 24 + 表长 + 5 —— 头二十四字节、块表两块共二十四字节、块体从扇区边界起
  // （第一块的偏移由块表给出，而这里直接用解包出来的扇区偏移算，免得把布局写死）。
  const 坏 = Buffer.from(包);
  const 第一块起 = 回.块[0].扇 * 512;
  坏[第一块起 + 5] ^= 0xFF;
  const 坏回 = 解包(坏);
  if (坏回.条[0][1].equals(条[0][1])) throw new Error("改了一个字节却仍与原文相同 —— 比较是空的");
  console.log("通过  三条字形（两条八宽、一条十六宽）分两块走完解析、打包、解包，块表与位图都对（" + 包.length + " 字节）");
  console.log("通过  改掉位图的一个字节之后比较能看出来 —— 否则上面那条什么也没验");
}

// 从一份 .hex 生成盘上格式：node tools/hexfont.mjs <输出> <输入.hex>
//
// 这一步先于「接真的 Unifont」—— 它验的是管道而不是数据。先有两条假字形能一路走成
// 一个盘上的文件，再接十二兆的真数据；反过来做的话，一个格式错误会藏在几万条里。
// 只有直接执行这个文件时才跑这一段。
//
// 原先的守卫是「第二个参数不以 hexfont.mjs 结尾」—— 而 build.mjs import 它的时候，
// argv 是 build 自己的参数，那个条件为真，于是构建一启动就拿 --seed 当输入路径去解析，
// 报一句「这一行没有冒号」。判据应当是「这个文件是不是被直接启动的那一个」。
const 是主模块 = process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(process.argv[1]).href;
if (是主模块 && process.argv[2] && process.argv[3]) {
  const 入 = fs.readFileSync(process.argv[3], "utf8");
  const 条 = 解析(入);
  const 包 = 打包(条);
  fs.writeFileSync(process.argv[2], 包);
  console.log("写出 " + process.argv[2] + "：" + 条.length + " 个字形，" + 包.length + " 字节");
}
