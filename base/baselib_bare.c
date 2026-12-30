/* 基础库在裸机上：分配、串、读文件、退出 —— 四样齐了。
 *
 * 形状照 himeyuri/baselib/baselib.h。后两样不直接碰文件系统：stage2 在固定地址
 * （BASELIB_HOST_TABLE，由 tools/baselib.mjs 同时给 C 与汇编）放一张两格的宿主表，
 * 读文件与退出走函数指针。这一侧仍按 Windows x64 约定由编译器生成调用（rcx/rdx/r8
 * 与 shadow space），宿主表里的汇编包装按同一约定收。
 *
 * 2026-12-31 起这一层用 C 写，编译器是 Clang（不用 gcc/g++）：它只有四样接口，
 * 用不到 C++ 的抽象；C 与 vm/hmyr.c 同语言，也少了异常、RTTI 与全局构造这些要
 * 靠编译参数关掉的东西。验证方式仍是看产物里有没有外部符号。 */
#include <stddef.h>
#include <stdint.h>

#define ARENA_BYTES (64u * 1024u)

/* 一个静态 arena。stage2 里那个 alloc 也是 bump 的形状，两边口径一致：第一代只领不还
 * （一个 run 很短，GC 是另一件活，与 vm/hmyr.c 头注里那句同口径）。
 * 十六字节对齐不是讲究：x86-64 上任何一次 SSE 的 movaps 对未对齐地址都会炸，
 * 而这段代码将来一定会被往里加东西，到那天不该重新量一次。
 *
 * 2026-12-31 换 C 时试过缩到 32 KB（-O2 的 .text 有 1458 字节，装不进 .text 与 .bss
 * 之间原来的 1 KB 缝）；后来把编译改成 -Oz，.text 只有 655 字节（2 扇区），.bss 回到
 * 原来的 0x100400、arena 回到 64 KB，布局与旧 C++ 版一致。 */
_Alignas(16) static unsigned char g_arena[ARENA_BYTES];
static size_t g_used = 0;

/* 读一个 UTF-8 序列。返回消耗的字节数；cp 是码位，非法或截断时给 0xFFFD。
 * 单独抽出来是因为要跑两趟（数码元、写码元），而两趟必须用同一套规则 ——
 * 两套规则迟早会在某个畸形序列上分家，那时第一趟算的长度与第二趟写的对不上。 */
static size_t decode_one(const unsigned char *p, uint32_t *cp) {
  unsigned char b = p[0];
  if (b < 0x80) {
    *cp = b;
    return 1;
  }
  size_t len;
  uint32_t v;
  if ((b & 0xE0) == 0xC0) {
    v = b & 0x1F;
    len = 2;
  } else if ((b & 0xF0) == 0xE0) {
    v = b & 0x0F;
    len = 3;
  } else if ((b & 0xF8) == 0xF0) {
    v = b & 0x07;
    len = 4;
  } else {
    *cp = 0xFFFD;
    return 1;
  }
  for (size_t i = 1; i < len; i += 1) {
    if ((p[i] & 0xC0) != 0x80) {
      /* 截断：一个替换字符，停在这里，把已经读掉的那几位交还回去。
       * 不跳过整个 len 是关键 —— 后面可能紧跟着一个合法的首字节。 */
      *cp = 0xFFFD;
      return i;
    }
    v = (v << 6) | (p[i] & 0x3F);
  }
  *cp = v;
  return len;
}

/* 领一块 bytes 大的内存。bytes 为 0 时也给一块非空，因为调用方拿到 NULL 只会去猜。 */
void *baselib_alloc(size_t bytes) {
  if (bytes == 0) bytes = 16;
  size_t start = (g_used + 15u) & ~(size_t)15u;
  if (start + bytes > ARENA_BYTES) return NULL;
  g_used = start + bytes;
  return g_arena + start;
}

/* 把 UTF-8 转成 UTF-16 码元。返回值是 baselib_alloc 过的内存，末尾带一个终止 0
 * （不计入长度）。*units 交回码元数，传 NULL 就不交。
 *
 * 四字节的码位会变成代理对，所以「字符数」与「码元数」在这里不是一回事 ——
 * 先数一趟码元、再写一趟，而不是按字符边数边写。 */
uint16_t *baselib_utf8_to_utf16(const char *s, size_t *units) {
  if (s == NULL) {
    if (units != NULL) *units = 0;
    return NULL;
  }
  const unsigned char *p = (const unsigned char *)s;

  /* 第一趟：数码元。 */
  size_t n = 0;
  for (const unsigned char *q = p; *q != 0;) {
    uint32_t cp = 0;
    q += decode_one(q, &cp);
    n += (cp > 0xFFFF) ? 2u : 1u;
  }

  uint16_t *out = (uint16_t *)baselib_alloc((n + 1) * sizeof(uint16_t));
  if (out == NULL) {
    if (units != NULL) *units = 0;
    return NULL;
  }

  /* 第二趟：写码元。 */
  size_t k = 0;
  for (const unsigned char *q = p; *q != 0;) {
    uint32_t cp = 0;
    q += decode_one(q, &cp);
    if (cp > 0xFFFF) {
      uint32_t v = cp - 0x10000u;
      out[k] = (uint16_t)(0xD800u + (v >> 10));
      out[k + 1] = (uint16_t)(0xDC00u + (v & 0x3FFu));
      k += 2;
    } else {
      out[k] = (uint16_t)cp;
      k += 1;
    }
  }
  out[k] = 0;
  if (units != NULL) *units = k;
  return out;
}

#ifndef BASELIB_HOST_TABLE
#error "BASELIB_HOST_TABLE 没定义：它由 tools/baselib.mjs 写进编译参数，与 baselib.inc 同源"
#endif

struct HostTable {
  int (*read_file)(const uint16_t *path, uint8_t **out, size_t *out_len);
  void (*exit)(int code);
};

static struct HostTable *host_table(void) {
  return (struct HostTable *)(uintptr_t)BASELIB_HOST_TABLE;
}

/* 读一份文件。path 是 UTF-8 的平台路径（在 Yunooka 上形如 α:/note.txt）；
 * 先转 UTF-16 交给宿主的 fs_open_path，再把预读区里的字节抄到自己的 arena ——
 * 预读区会被下一次读盘覆盖，交回给调用者的必须是自己的一份。读不到时 NULL 且 *n=0；
 * 空文件给非 NULL 与 *n=0，两件事从这里就分得开。 */
uint8_t *baselib_read_file(const char *path, size_t *n) {
  if (n != NULL) *n = 0;
  if (path == NULL) return NULL;
  struct HostTable *host = host_table();
  if (host->read_file == NULL) return NULL;
  uint16_t *wide = baselib_utf8_to_utf16(path, NULL);
  if (wide == NULL) return NULL;
  uint8_t *src = NULL;
  size_t len = 0;
  if (!host->read_file(wide, &src, &len)) return NULL;
  uint8_t *buf = (uint8_t *)baselib_alloc(len ? len : 1);
  if (buf == NULL) return NULL;
  for (size_t i = 0; i < len; i += 1) buf[i] = src[i];
  if (n != NULL) *n = len;
  return buf;
}

/* 退出：把码交给宿主。机器上没有一个「进程」可回，宿主打印一行然后停机。 */
void baselib_exit(int code) {
  struct HostTable *host = host_table();
  if (host->exit != NULL) host->exit(code);
  for (;;) {
  }
}
