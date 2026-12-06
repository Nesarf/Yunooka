/* 基础库在裸机上的第一块砖：分配与串。
 *
 * 形状照 himeyuri/baselib/baselib.h —— 四样里的两样。另外两样（文件读写、退出）
 * 要等 stage2 开一个口，而这一块刻意不碰它们：不碰文件，编出来就没有外部符号，
 * 于是这一份字节能直接装进盘、被一个 builtin 调到。这是刻意的取舍，不是遗漏。
 *
 * 为什么用 .cpp 而不用 .c：LANGS.txt 第三节说这一层用 C++ 写，而这一份只用
 * extern "C" 与最基本的 C++ 设施（constexpr、alignas、nullptr），不引 libstdc++ ——
 * 验证方式是看产物里有没有外部符号，而那一条在下面那个编译命令之后看得到。 */

#include <stddef.h>
#include <stdint.h>

extern "C" {

namespace {

/* 一个静态 arena。stage2 里那个 alloc 也是 bump 的形状，两边口径一致：第一代只领不还
 * （一个 run 很短，GC 是另一件活，与 vm/hmyr.c 头注里那句同口径）。
 * 十六字节对齐不是讲究：x86-64 上任何一次 SSE 的 movaps 对未对齐地址都会炸，
 * 而这段代码将来一定会被往里加东西，到那天不该重新量一次。 */
constexpr size_t kArenaBytes = 64 * 1024;
alignas(16) unsigned char g_arena[kArenaBytes];
size_t g_used = 0;

/* 读一个 UTF-8 序列。返回消耗的字节数；cp 是码位，非法或截断时给 0xFFFD。
 * 单独抽出来是因为要跑两趟（数码元、写码元），而两趟必须用同一套规则 ——
 * 两套规则迟早会在某个畸形序列上分家，那时第一趟算的长度与第二趟写的对不上。 */
size_t decode_one(const unsigned char *p, uint32_t *cp) {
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

}  // namespace

/* 领一块 bytes 大的内存。bytes 为 0 时也给一块非空，因为调用方拿到 NULL 只会去猜。 */
void *baselib_alloc(size_t bytes) {
  if (bytes == 0) bytes = 16;
  size_t start = (g_used + 15u) & ~size_t(15u);
  if (start + bytes > kArenaBytes) return nullptr;
  g_used = start + bytes;
  return g_arena + start;
}

/* 把 UTF-8 转成 UTF-16 码元。返回值是 baselib_alloc 过的内存，末尾带一个终止 0
 * （不计入长度）。*units 交回码元数，传 NULL 就不交。
 *
 * 四字节的码位会变成代理对，所以「字符数」与「码元数」在这里不是一回事 ——
 * 先数一趟码元、再写一趟，而不是按字符边数边写。 */
uint16_t *baselib_utf8_to_utf16(const char *s, size_t *units) {
  if (s == nullptr) {
    if (units != nullptr) *units = 0;
    return nullptr;
  }
  const unsigned char *p = reinterpret_cast<const unsigned char *>(s);

  /* 第一趟：数码元。 */
  size_t n = 0;
  for (const unsigned char *q = p; *q != 0;) {
    uint32_t cp = 0;
    q += decode_one(q, &cp);
    n += (cp > 0xFFFF) ? 2u : 1u;
  }

  uint16_t *out = static_cast<uint16_t *>(baselib_alloc((n + 1) * sizeof(uint16_t)));
  if (out == nullptr) {
    if (units != nullptr) *units = 0;
    return nullptr;
  }

  /* 第二趟：写码元。 */
  size_t k = 0;
  for (const unsigned char *q = p; *q != 0;) {
    uint32_t cp = 0;
    q += decode_one(q, &cp);
    if (cp > 0xFFFF) {
      uint32_t v = cp - 0x10000u;
      out[k] = static_cast<uint16_t>(0xD800u + (v >> 10));
      out[k + 1] = static_cast<uint16_t>(0xDC00u + (v & 0x3FFu));
      k += 2;
    } else {
      out[k] = static_cast<uint16_t>(cp);
      k += 1;
    }
  }
  out[k] = 0;
  if (units != nullptr) *units = k;
  return out;
}

}  // extern "C"
