// 把 Unifont 的 .hex 转成盘上的字库格式。
//
// 为什么自己写一个而不是直接用 Unifont 的 .bin：那两种格式解决不同的问题。Unifont 的
// 文本格式便于人读与比较；盘上那份要能被一个九万字节的第二段按偏移读出来。中间这一步
// 不写下来，每一次「这个字怎么是空的」都要回到几十兆的文本里翻。
//
// 盘上格式（版本二）：
//
//   0   魔数 YUNOFONT（八字节）
//   8   u32 版本（= 2）
//   12  u32 条目数
//   16  条目：u32 码点 + u8 宽（像素）+ 位图
//
// 位图长度不是常数：高度固定十六行，每行「宽 / 8」个字节，所以
//   八宽   每行一字节  十六字节
//   十六宽 每行两字节  三十二字节
//   二十四宽 每行三字节 四十八字节
//   三十二宽 每行四字节 六十四字节
// 条目于是是 5 + 宽 * 2 个字节（八宽二十一、十六宽三十七）。
//
// 版本一没有宽度字段，每条固定二十字节，只装得下八宽。基本平面五万七千个字形里
// 四万九千七百七十七个是十六宽 —— 那一版等于把绝大多数挡在外面。加一个宽度字节
// 只多五个字节的头，换来四种宽度都能装。
//
// 代价是条目不再定长，所以查找只能线性走（这一段的上位读法是 font_glyph_of）。
// 九十五个条目时那是几十次比较，等字库涨到几万条时再谈二分 —— 那时它会是一个
// 独立的问题，而不是混在这一层里的一行优化。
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

export function 打包(条) {
  const 头 = Buffer.alloc(16);
  头.write("YUNOFONT", 0, "ascii");
  头.writeUInt16LE(2, 8);           // 版本二：条目带宽度，长度因此可变
  头.writeUInt32LE(条.length, 12);
  const 块 = 条.map(([码点, 图, 宽]) => {
    const b = Buffer.alloc(5 + 图.length);
    b.writeUInt32LE(码点, 0);
    b.writeUInt8(宽, 4);
    图.copy(b, 5);
    return b;
  });
  return Buffer.concat([头, ...块]);
}

export function 解包(包) {
  if (包.length < 16 || 包.toString("ascii", 0, 8) !== "YUNOFONT") {
    throw new Error("不是字库：魔数不对");
  }
  const 版本 = 包.readUInt16LE(8);
  if (版本 !== 2) throw new Error("字库版本不是二：" + 版本);
  const 数 = 包.readUInt32LE(12);
  const 条 = [];
  let 游 = 16;
  for (let i = 0; i < 数; i++) {
    if (游 + 5 > 包.length) throw new Error("字库被截断：第 " + i + " 条的码点都读不到");
    const 码点 = 包.readUInt32LE(游);
    const 宽 = 包.readUInt8(游 + 4);
    if (宽 === 0 || 宽 % 8 !== 0 || 宽 > 32) throw new Error("第 " + i + " 条的宽度不合法：" + 宽);
    const 字节 = (宽 / 8) * 16;
    if (游 + 5 + 字节 > 包.length) throw new Error("字库被截断：第 " + i + " 条的位图读不全");
    条.push([码点, 包.subarray(游 + 5, 游 + 5 + 字节), 宽]);
    游 += 5 + 字节;
  }
  return { 版本, 条 };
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
  const 包 = 打包(条);
  const 回 = 解包(包);
  if (回.版本 !== 2) throw new Error("版本读回来是 " + 回.版本);
  if (回.条.length !== 3) throw new Error("解包出 " + 回.条.length + " 条");
  for (let i = 0; i < 3; i++) {
    if (回.条[i][0] !== 条[i][0]) throw new Error("第 " + i + " 条码点不同");
    if (回.条[i][2] !== 条[i][2]) throw new Error("第 " + i + " 条宽度不同");
    if (!回.条[i][1].equals(条[i][1])) throw new Error("第 " + i + " 条位图不同");
  }
  // 反向：把第一条位图的第一个字节改掉，必须认得出来。
  //
  // 偏移是 21 而不是 20：条目头现在是「四字节码点 + 一字节宽」，位图从第五个字节起。
  // 改 20 会改到宽度字节，而那会让解包直接报「宽度不合法」—— 那验的是校验，不是比较，
  // 而这一条要的是「比较能看出差异」。
  const 坏 = Buffer.from(包);
  坏[21] ^= 0xFF;
  const 坏回 = 解包(坏);
  if (坏回.条[0][1].equals(条[0][1])) throw new Error("改了一个字节却仍与原文相同 —— 比较是空的");
  console.log("通过  三条字形（两条八宽、一条十六宽）走完解析、打包、解包，宽度与位图都对（" + 包.length + " 字节）");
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
