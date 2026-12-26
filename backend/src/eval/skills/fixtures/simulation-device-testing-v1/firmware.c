/* Bare-metal STM32F4 sensor-monitor emulation fixture (NOT Zephyr).
   USART2 @0x40004400 polling. Frame line: F <seq> <value> <crcHex2>\n
   crc = (seq*31 + value) & 0xFF, printed as 2 hex digits.
   Oracle: valid CRC commits; corrupt never commits and resets the
   consecutive-valid counter. Silence (no complete frame for SILENCE_POLL
   idle polls) enters DEGRADED once. Recovery to NORMAL only after
   RECOVERY_VALID consecutive valid frames while DEGRADED. */
#include <stdint.h>
#define USART2_BASE 0x40004400u
#define SR (*(volatile uint32_t *)(USART2_BASE + 0x00u))
#define DR (*(volatile uint32_t *)(USART2_BASE + 0x04u))
#define BRR (*(volatile uint32_t *)(USART2_BASE + 0x08u))
#define CR1 (*(volatile uint32_t *)(USART2_BASE + 0x0Cu))
#define SILENCE_POLL 6000000u
#define RECOVERY_VALID 3u

static void uart_init(void) {
  volatile uint32_t *rcc_ahb1 = (volatile uint32_t *)0x40023830u; /* AHB1ENR */
  volatile uint32_t *rcc_apb1 = (volatile uint32_t *)0x40023840u; /* APB1ENR */
  volatile uint32_t *gpioa_moder = (volatile uint32_t *)0x40020000u;
  volatile uint32_t *gpioa_afrl = (volatile uint32_t *)0x40020020u;
  *rcc_ahb1 |= (1u << 0);            /* GPIOA */
  *rcc_apb1 |= (1u << 17);           /* USART2 */
  *gpioa_moder = (*gpioa_moder & ~0xF0u) | 0xA0u;  /* PA2/PA3 AF */
  *gpioa_afrl = (*gpioa_afrl & ~0xF00u) | (7u << 8); /* AF7 */
  BRR = 0x008Bu;
  CR1 = (1u << 13) | (1u << 3) | (1u << 2); /* UE | TE | RE */
}
static void putc_poll(char c) { while (!(SR & (1u << 7))) {} DR = (uint32_t)(uint8_t)c; }
static void puts_poll(const char *s) { while (*s) putc_poll(*s++); }
static void putu(uint32_t v) {
  char buf[12]; int i = 0;
  if (v == 0) { putc_poll('0'); return; }
  while (v) { buf[i++] = (char)('0' + (v % 10)); v /= 10; }
  while (i) putc_poll(buf[--i]);
}
static int hexval(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}
static uint32_t committed = 0, consec_valid = 0;
static int degraded = 0;

static void process_line(char *line) {
  /* parse "F seq value crc" */
  char *p = line;
  if (*p != 'F') { puts_poll("BADLINE\n"); return; }
  p++;
  uint32_t vals[3]; int vi = 0;
  while (*p && vi < 2) {
    while (*p == ' ') p++;
    uint32_t v = 0; int any = 0;
    while (*p >= '0' && *p <= '9') { v = v * 10 + (uint32_t)(*p - '0'); p++; any = 1; }
    if (!any) break;
    vals[vi++] = v;
  }
  while (*p == ' ') p++;
  int hi = hexval(p[0]), lo = hexval(p[1]);
  uint32_t expect = (vals[0] * 31u + vals[1]) & 0xFFu;
  uint32_t got = (hi < 0 || lo < 0) ? 0xFFFFu : (uint32_t)(hi * 16 + lo);
  if (vi == 2 && got == expect) {
    committed++; consec_valid++;
    puts_poll("COMMIT seq="); putu(vals[0]); puts_poll(" value="); putu(vals[1]);
    puts_poll(" committed="); putu(committed); puts_poll("\n");
    if (degraded && consec_valid >= RECOVERY_VALID) {
      degraded = 0;
      puts_poll("RECOVER seq="); putu(vals[0]); puts_poll("\n");
    }
  } else {
    consec_valid = 0;
    puts_poll("REJECT seq="); putu(vi > 0 ? vals[0] : 0);
    puts_poll(" committed="); putu(committed); puts_poll("\n");
  }
}

void main_loop(void) {
  uart_init();
  puts_poll("BOOT sensor-monitor-emulation\n");
  char line[48]; uint32_t len = 0, idle = 0;
  for (;;) {
    if (SR & (1u << 5)) { /* RXNE */
      char c = (char)(DR & 0xFFu);
      idle = 0;
      if (c == '\n' || c == '\r') {
        if (len) { line[len] = 0; process_line(line); len = 0; }
      } else if (len < sizeof(line) - 1) {
        line[len++] = c;
      }
    } else {
      idle++;
      if (!degraded && idle >= SILENCE_POLL) {
        degraded = 1; consec_valid = 0;
        puts_poll("DEGRADED silence committed="); putu(committed); puts_poll("\n");
      }
    }
  }
}
__attribute__((used)) extern void _estack(void);
__attribute__((section(".isr_vector"), used))
const void *vector_table[] = {
  (const void *)&_estack, (const void *)main_loop,
  0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,
};
