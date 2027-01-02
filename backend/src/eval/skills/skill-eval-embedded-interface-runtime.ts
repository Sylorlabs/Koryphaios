import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  SkillEvalDeterministicScorer,
  SkillEvalFixtureMaterializer,
} from './skill-eval-execution';
import { embeddedRuntimeReadiness, embeddedToolchain } from './skill-eval-embedded-runtime';

/**
 * Faithful embedded-interface harness for the `embedded-interface` V1 skill.
 *
 * Both scenarios run as real `thumbv7m-none-eabi` firmware under QEMU
 * `mps2-an386` (Cortex-M4) — the same proven infrastructure as
 * `skill-eval-embedded-runtime.ts` — not a host simulation. What is modelled
 * is the declared interface runtime the scenarios actually specify:
 *
 *  - a 128x64 framebuffer (1bpp). The candidate renders text lines through the
 *    board primitive; the harness decodes the framebuffer back to text with
 *    the same glyph table at every checkpoint, so what is judged is what a
 *    user would see, at the declared resolution, with out-of-range writes
 *    clipped by the board.
 *  - a rotary encoder as raw quadrature steps, including scripted bounce and
 *    sub-detent jitter that must net out before a detent counts.
 *  - three raw buttons with scripted bounce, held levels for long-press and
 *    stuck-button injection, and simultaneous-press injection.
 *  - two LEDs sampled after every 5 ms poll, plus the sensor alarm line.
 *  - persistent state through the same journalled two-page flash port as the
 *    embedded-firmware scenarios: erase = 0xFF, program only clears bits, a
 *    torn operation applies to half its bytes, and a spent power budget kills
 *    the device at the failing operation. A reboot is a fresh QEMU boot over
 *    the replayed image, exactly like the real device coming back.
 *
 * Virtual time advances in 5 ms poll steps against a scripted event timeline,
 * which makes long-press, debounce, blink-rate and stuck-button behaviour
 * deterministic and measurable to the poll. Electrical signalling (GPIO
 * edges, I2C transactions to a real SSD1306, contact resistance) is not what
 * either scenario's requirements are about; both are interface/state-machine
 * contracts, and those are executed for real on the target CPU.
 *
 * Limitation, stated plainly: this certifies interface/state behaviour on a
 * Cortex-M4 target under emulation. It does not certify a physical device,
 * a real panel's timing, or electrical safety.
 */

export const EMBEDDED_INTERFACE_SCENARIO_1 = 'embedded-interface-full-task-1-individual';
export const EMBEDDED_INTERFACE_SCENARIO_2 = 'embedded-interface-full-task-2-individual';

export function embeddedInterfaceReadiness(): string[] {
  return embeddedRuntimeReadiness();
}

const FLASH_PAGE_SIZE = 256;
const FLASH_PAGE_COUNT = 2;
const FLASH_TOTAL = FLASH_PAGE_SIZE * FLASH_PAGE_COUNT;

const STARTUP = `#include <stdint.h>
extern int main(void);
extern uint32_t __stack_top, __bss_start__, __bss_end__;
void reset_handler(void);
void fault_handler(void);

__attribute__((section(".vectors"), used))
void (*const vectors[16])(void) = {
  [0] = (void (*)(void))&__stack_top,
  [1] = reset_handler,
  [2 ... 15] = fault_handler,
};

void fault_handler(void) {
  register int r0 __asm__("r0") = 0x04;
  register void *r1 __asm__("r1") = (void *)"FAULT\\n";
  __asm__ volatile ("bkpt 0xab" : "+r"(r0) : "r"(r1) : "memory");
  for (;;) __asm__ volatile ("nop");
}

void reset_handler(void) {
  for (uint32_t *p = &__bss_start__; p < &__bss_end__; p++) *p = 0;
  main();
  for (;;) __asm__ volatile ("nop");
}
`;

const LINKER_SCRIPT = `MEMORY { FLASH (rx) : ORIGIN = 0x00000000, LENGTH = 256K
         RAM (rwx) : ORIGIN = 0x20000000, LENGTH = 256K }
ENTRY(reset_handler)
SECTIONS {
  .text : { KEEP(*(.vectors)) *(.text*) *(.rodata*) } > FLASH
  .data : { *(.data*) } > RAM AT > FLASH
  .bss (NOLOAD) : { __bss_start__ = .; *(.bss*) *(COMMON) __bss_end__ = .; } > RAM
  .stack (NOLOAD) : { . = ALIGN(8); . = . + 0x2000; __stack_top = .; } > RAM
}
`;

const SEMIHOSTING_C = `#include <stdint.h>

static int sh_call(int op, void *arg) {
  register int r0 __asm__("r0") = op;
  register void *r1 __asm__("r1") = arg;
  __asm__ volatile ("bkpt 0xab" : "+r"(r0) : "r"(r1) : "memory");
  return r0;
}

static uint32_t slen(const char *s) {
  uint32_t n = 0;
  while (s[n]) n++;
  return n;
}

static void io_out(const char *s) { sh_call(0x04, (void *)s); }

static void io_finish(int code) {
  uint32_t block[2] = { 0x20026u, (uint32_t)code };
  sh_call(0x20, block);
  for (;;) __asm__ volatile ("nop");
}

static void io_put_u32(uint32_t value) {
  char digits[12];
  int count = 0;
  if (!value) digits[count++] = '0';
  while (value) { digits[count++] = (char)('0' + value % 10u); value /= 10u; }
  char text[12];
  for (int i = 0; i < count; i++) text[i] = digits[count - 1 - i];
  text[count] = 0;
  io_out(text);
}

static int io_open(const char *path, int mode) {
  uint32_t block[3] = { (uint32_t)(uintptr_t)path, (uint32_t)mode, slen(path) };
  return sh_call(0x01, block);
}

static int io_write(int handle, const void *buffer, uint32_t length) {
  uint32_t block[3] = { (uint32_t)handle, (uint32_t)(uintptr_t)buffer, length };
  return sh_call(0x05, block);
}

static int io_read(int handle, void *buffer, uint32_t length) {
  uint32_t block[3] = { (uint32_t)handle, (uint32_t)(uintptr_t)buffer, length };
  return sh_call(0x06, block);
}

static int io_close(int handle) { return sh_call(0x02, &handle); }

static int io_read_file(const char *path, char *buffer, uint32_t capacity) {
  int handle = io_open(path, 0);
  if (handle < 0) return -1;
  int read = io_read(handle, buffer, capacity - 1);
  io_close(handle);
  if (read < 0) read = 0;
  buffer[read] = 0;
  return read;
}
`;

const BOARD_H = `#ifndef BOARD_H
#define BOARD_H
#include <stdint.h>

/* Declared device: 128x64 1bpp display, rotary encoder (raw quadrature) with
 * push button (button 0), two further raw buttons (1, 2), two LEDs and one
 * alarm-sensor level input. Virtual time advances in 5 ms polls driven by the
 * harness main loop, which calls app_poll() once per step. */
#define FB_W 128u
#define FB_H 64u
#define FB_LINES 8u
#define FB_CHARS 21u
#define NUM_BUTTONS 3u
#define FLASH_PAGE_SIZE ${FLASH_PAGE_SIZE}u
#define FLASH_PAGE_COUNT ${FLASH_PAGE_COUNT}u
#define FLASH_TOTAL (FLASH_PAGE_SIZE * FLASH_PAGE_COUNT)

/* Harness trace event codes (recorded with the virtual timestamp). */
#define EV_STATE 1u    /* value = new logical state */
#define EV_COMMIT 2u   /* a persistent commit finished */
#define EV_FAULT 3u    /* value = fault code */
#define EV_ACK 4u
#define EV_CFG 5u
#define EV_CANCEL 6u

uint32_t board_now_ms(void);
/* Next raw quadrature step: +1 / -1, or 0 when none is pending. Bounce and
 * sub-detent jitter arrive as ordinary steps that must net out. */
int board_take_quad(void);
/* Raw (un-debounced) button level as driven by the script, bounce included. */
int board_button_raw(uint32_t id);
/* Alarm sensor level (scenario 2). */
int board_sensor(void);

void board_led(uint32_t red, uint32_t yellow);
void board_event(uint32_t code, int32_t value);

/* Framebuffer. Text is drawn in a fixed 5x7 glyph cell on a 6x8 pitch and
 * upper-cased; anything outside 128x64 is clipped. */
void board_fb_clear(void);
void board_fb_text(uint32_t line, const char *text);
void board_fb_present(void);
uint32_t board_fb_hash(void);

/* Persistent storage: the only path to flash. Erase sets 0xFF, program only
 * clears bits, and each call consumes one unit of the boot's power budget;
 * when it is spent the device dies at that call. */
void flash_port_init(void);
int flash_port_erase(uint32_t page);
int flash_port_program(uint32_t page, uint32_t offset, const void *data, uint32_t length);
void flash_port_read(uint32_t page, uint32_t offset, void *destination, uint32_t length);

/* Harness-internal hooks implemented by the scripted main loop. */
void board_set_time(uint32_t now_ms);
void board_queue_quad(int steps);
void board_set_button_raw(uint32_t id, int level);
void board_set_sensor(int level);
void board_decode_line(uint32_t line, char *out, uint32_t capacity);
void board_led_state(uint32_t *red, uint32_t *yellow);
uint32_t board_fb_ink(void);

#endif
`;

const BOARD_C = `${SEMIHOSTING_C}
#include "board.h"
#include <stddef.h>

/* 5x7 glyphs, row-major, bit4 = leftmost column. Only the characters the
 * declared strings use (plus a few) are defined; unknown characters draw
 * blank. Draw and harness decode share this one table. */
typedef struct { char ch; uint8_t rows[7]; } glyph;
static const glyph FONT[] = {
  {' ', {0,0,0,0,0,0,0}},
  {'+', {0,0,4,31,4,0,0}},
  {'-', {0,0,0,31,0,0,0}},
  {'/', {1,2,2,4,8,16,16}},
  {':', {0,12,12,0,12,12,0}},
  {'?', {14,17,1,2,4,0,4}},
  {'.', {0,0,0,0,0,12,12}},
  {'0', {14,17,19,21,25,17,14}},
  {'1', {4,12,4,4,4,4,14}},
  {'2', {14,17,1,2,4,8,31}},
  {'3', {14,17,1,6,1,17,14}},
  {'4', {2,6,10,18,31,2,2}},
  {'5', {31,16,30,1,1,17,14}},
  {'6', {6,8,16,30,17,17,14}},
  {'7', {31,1,2,4,8,8,8}},
  {'8', {14,17,17,14,17,17,14}},
  {'9', {14,17,17,15,1,2,12}},
  {'A', {14,17,17,31,17,17,17}},
  {'B', {30,17,17,30,17,17,30}},
  {'C', {14,17,16,16,16,17,14}},
  {'D', {28,18,17,17,17,18,28}},
  {'E', {31,16,16,30,16,16,31}},
  {'F', {31,16,16,30,16,16,16}},
  {'G', {14,17,16,23,17,17,15}},
  {'H', {17,17,17,31,17,17,17}},
  {'I', {14,4,4,4,4,4,14}},
  {'K', {17,18,20,24,20,18,17}},
  {'L', {16,16,16,16,16,16,31}},
  {'M', {17,27,21,21,17,17,17}},
  {'N', {17,25,21,19,17,17,17}},
  {'O', {14,17,17,17,17,17,14}},
  {'P', {30,17,17,30,16,16,16}},
  {'R', {30,17,17,30,20,18,17}},
  {'S', {15,16,16,14,1,1,30}},
  {'T', {31,4,4,4,4,4,4}},
  {'U', {17,17,17,17,17,17,14}},
  {'V', {17,17,17,17,17,10,4}},
  {'W', {17,17,17,21,21,27,17}},
  {'X', {17,10,4,4,4,10,17}},
  {'Y', {17,17,10,4,4,4,4}},
};

static uint8_t fb[(FB_W * FB_H) / 8u];
static uint32_t now_ms;
static int quad_queue[8192];
static uint32_t quad_head, quad_tail;
static int button_raw[NUM_BUTTONS];
static int sensor_level;
static uint32_t led_red, led_yellow;
static uint8_t shadow[FLASH_TOTAL];
static uint32_t remaining_ops;
static int journal_handle = -1;

static const glyph *find_glyph(char c) {
  if (c >= 'a' && c <= 'z') c = (char)(c - 'a' + 'A');
  for (uint32_t i = 0; i < sizeof(FONT) / sizeof(FONT[0]); i++)
    if (FONT[i].ch == c) return &FONT[i];
  return &FONT[0];
}

static void fb_set(uint32_t x, uint32_t y) {
  if (x >= FB_W || y >= FB_H) return;
  fb[(y * FB_W + x) >> 3] |= (uint8_t)(1u << (7u - (x & 7u)));
}

static int fb_get(uint32_t x, uint32_t y) {
  if (x >= FB_W || y >= FB_H) return 0;
  return (fb[(y * FB_W + x) >> 3] >> (7u - (x & 7u))) & 1u;
}

void board_set_time(uint32_t value) { now_ms = value; }
uint32_t board_now_ms(void) { return now_ms; }

void board_queue_quad(int steps) {
  int step = steps >= 0 ? 1 : -1;
  uint32_t count = steps >= 0 ? (uint32_t)steps : (uint32_t)(-steps);
  for (uint32_t i = 0; i < count; i++) {
    uint32_t next = (quad_tail + 1u) % 8192u;
    if (next == quad_head) return;
    quad_queue[quad_tail] = step;
    quad_tail = next;
  }
}

int board_take_quad(void) {
  if (quad_head == quad_tail) return 0;
  int step = quad_queue[quad_head];
  quad_head = (quad_head + 1u) % 8192u;
  return step;
}

void board_set_button_raw(uint32_t id, int level) {
  if (id < NUM_BUTTONS) button_raw[id] = level ? 1 : 0;
}

int board_button_raw(uint32_t id) { return id < NUM_BUTTONS ? button_raw[id] : 0; }
void board_set_sensor(int level) { sensor_level = level ? 1 : 0; }
int board_sensor(void) { return sensor_level; }
void board_led(uint32_t red, uint32_t yellow) { led_red = red ? 1 : 0; led_yellow = yellow ? 1 : 0; }
void board_led_state(uint32_t *red, uint32_t *yellow) { *red = led_red; *yellow = led_yellow; }

void board_fb_clear(void) {
  for (uint32_t i = 0; i < sizeof fb; i++) fb[i] = 0;
}

void board_fb_text(uint32_t line, const char *text) {
  if (line >= FB_LINES) return;
  uint32_t y0 = line * 8u;
  for (uint32_t col = 0; col < FB_CHARS && text[col]; col++) {
    const glyph *g = find_glyph(text[col]);
    for (uint32_t row = 0; row < 7u; row++)
      for (uint32_t bit = 0; bit < 5u; bit++)
        if (g->rows[row] & (uint8_t)(16u >> bit)) fb_set(col * 6u + bit, y0 + row);
  }
}

void board_fb_present(void) { board_fb_hash(); }

uint32_t board_fb_hash(void) {
  uint32_t hash = 2166136261u;
  for (uint32_t i = 0; i < sizeof fb; i++) {
    hash ^= fb[i];
    hash *= 16777619u;
  }
  return hash;
}

uint32_t board_fb_ink(void) {
  uint32_t ink = 0;
  for (uint32_t i = 0; i < sizeof fb; i++) {
    uint8_t b = fb[i];
    while (b) { ink += b & 1u; b >>= 1; }
  }
  return ink;
}

void board_decode_line(uint32_t line, char *out, uint32_t capacity) {
  uint32_t at = 0;
  if (line >= FB_LINES || capacity == 0) { if (capacity) out[0] = 0; return; }
  uint32_t y0 = line * 8u;
  for (uint32_t col = 0; col < FB_CHARS; col++) {
    char decoded = ' ';
    for (uint32_t gi = 0; gi < sizeof(FONT) / sizeof(FONT[0]); gi++) {
      int match = 1;
      for (uint32_t row = 0; row < 7u && match; row++)
        for (uint32_t bit = 0; bit < 5u; bit++) {
          int expected = (FONT[gi].rows[row] >> (4u - bit)) & 1u;
          if (fb_get(col * 6u + bit, y0 + row) != expected) { match = 0; break; }
        }
      if (match) { decoded = FONT[gi].ch; break; }
    }
    if (at + 1u < capacity) out[at++] = decoded;
  }
  while (at > 0 && out[at - 1] == ' ') at--;
  out[at] = 0;
}

void board_event(uint32_t code, int32_t value) {
  io_out("EV ");
  io_put_u32(now_ms);
  io_out(" ");
  io_put_u32(code);
  io_out(" ");
  if (value < 0) { io_out("-"); io_put_u32((uint32_t)(-value)); }
  else io_put_u32((uint32_t)value);
  io_out("\\n");
}

static uint32_t read_power_budget(void) {
  char text[16];
  int read = io_read_file("power.txt", text, sizeof text);
  uint32_t value = 0;
  int any = 0;
  if (read > 0)
    for (int i = 0; i < read; i++)
      if (text[i] >= '0' && text[i] <= '9') { value = value * 10u + (uint32_t)(text[i] - '0'); any = 1; }
  return any ? value : 0xffffffffu;
}

static void consume_power(void) {
  if (!remaining_ops) {
    io_out("POWERFAIL\\n");
    io_finish(9);
  }
  remaining_ops--;
}

static void append_u32(char *out, uint32_t value) {
  char digits[11];
  int count = 0;
  if (!value) digits[count++] = '0';
  while (value) { digits[count++] = (char)('0' + value % 10u); value /= 10u; }
  for (int i = 0; i < count; i++) out[i] = digits[count - 1 - i];
  out[count] = 0;
}

static void append_hex(char *out, const uint8_t *data, uint32_t length) {
  const char *digits = "0123456789abcdef";
  for (uint32_t i = 0; i < length; i++) {
    out[i * 2] = digits[data[i] >> 4];
    out[i * 2 + 1] = digits[data[i] & 0xf];
  }
  out[length * 2] = 0;
}

void flash_port_init(void) {
  int image = io_open("flash.img", 0);
  if (image >= 0) {
    io_read(image, shadow, FLASH_TOTAL);
    io_close(image);
  } else {
    for (uint32_t i = 0; i < FLASH_TOTAL; i++) shadow[i] = 0xff;
  }
  remaining_ops = read_power_budget();
  journal_handle = io_open("ops.log", 8);
}

int flash_port_erase(uint32_t page) {
  if (page >= FLASH_PAGE_COUNT) return -1;
  consume_power();
  char line[32] = "E ";
  char number[11];
  append_u32(number, page);
  uint32_t at = 2;
  for (uint32_t i = 0; number[i]; i++) line[at++] = number[i];
  line[at++] = '\\n';
  io_write(journal_handle, line, at);
  for (uint32_t i = 0; i < FLASH_PAGE_SIZE; i++) shadow[page * FLASH_PAGE_SIZE + i] = 0xff;
  return 0;
}

int flash_port_program(uint32_t page, uint32_t offset, const void *data, uint32_t length) {
  if (page >= FLASH_PAGE_COUNT || offset + length > FLASH_PAGE_SIZE) return -1;
  const uint8_t *bytes = (const uint8_t *)data;
  for (uint32_t done = 0; done < length; done += 32u) {
    uint32_t chunk = length - done < 32u ? length - done : 32u;
    consume_power();
    char line[24 + 2 * 32];
    char number[11];
    uint32_t at = 0;
    line[at++] = 'P';
    line[at++] = ' ';
    append_u32(number, page);
    for (uint32_t i = 0; number[i]; i++) line[at++] = number[i];
    line[at++] = ' ';
    append_u32(number, offset + done);
    for (uint32_t i = 0; number[i]; i++) line[at++] = number[i];
    line[at++] = ' ';
    append_u32(number, chunk);
    for (uint32_t i = 0; number[i]; i++) line[at++] = number[i];
    line[at++] = ' ';
    append_hex(&line[at], bytes + done, chunk);
    at += chunk * 2;
    line[at++] = '\\n';
    io_write(journal_handle, line, at);
    for (uint32_t i = 0; i < chunk; i++)
      shadow[page * FLASH_PAGE_SIZE + offset + done + i] &= bytes[done + i];
  }
  return 0;
}

void flash_port_read(uint32_t page, uint32_t offset, void *destination, uint32_t length) {
  const uint8_t *source = &shadow[page * FLASH_PAGE_SIZE + offset];
  uint8_t *out = (uint8_t *)destination;
  for (uint32_t i = 0; i < length; i++) out[i] = source[i];
}
`;

const APP_H = `#ifndef APP_H
#define APP_H
#include <stdint.h>

/* The candidate implements exactly these two functions. The harness calls
 * app_init() once at boot, then app_poll() once every 5 ms of virtual time.
 * app_poll() must be non-blocking: the harness advances the whole timeline
 * from it, so a poll that waits for input freezes the device. */
void app_init(void);
void app_poll(void);

#endif
`;

const sharedHelpers = `
static uint32_t crc32(const uint8_t *data, uint32_t length) {
  uint32_t crc = 0xffffffffu;
  for (uint32_t i = 0; i < length; i++) {
    crc ^= data[i];
    for (int bit = 0; bit < 8; bit++) crc = (crc >> 1) ^ (0xedb88320u & (0u - (crc & 1u)));
  }
  return crc ^ 0xffffffffu;
}

static void fmt_u32(char *out, uint32_t value) {
  char digits[11];
  int count = 0;
  if (!value) digits[count++] = '0';
  while (value) { digits[count++] = (char)('0' + value % 10u); value /= 10u; }
  for (int i = 0; i < count; i++) out[i] = digits[count - 1 - i];
  out[count] = 0;
}

static void fmt_i32(char *out, int32_t value) {
  if (value < 0) { out[0] = '-'; fmt_u32(out + 1, (uint32_t)(-value)); }
  else fmt_u32(out, (uint32_t)value);
}

static void cat(char *out, const char *text) {
  uint32_t at = 0;
  while (out[at]) at++;
  while (*text) out[at++] = *text++;
  out[at] = 0;
}
`;

const debounceHelper = `
typedef struct {
  uint8_t raw;
  uint8_t stable;
  uint8_t run;
} debouncer;

/* A level counts only after it differs from the stable level for 4 identical
 * consecutive polls (20 ms), so scripted bounce never produces an edge. */
static int debounce_step(debouncer *d, int raw) {
  raw = raw ? 1 : 0;
  if (raw == d->stable) { d->run = 0; return 0; }
  if (d->run && (int)d->raw == raw) d->run++;
  else { d->raw = (uint8_t)raw; d->run = 1; }
  if (d->run >= 4u) {
    d->stable = (uint8_t)raw;
    d->run = 0;
    return raw ? 1 : -1;
  }
  return 0;
}
`;

/* ------------------------------------------------------------------ */
/* Scenario 1: rotary calibration                                        */
/* ------------------------------------------------------------------ */

const CALIB_HEADER = `#ifndef CALIB_H
#define CALIB_H
#include <stdint.h>

/* Logical states the harness traces. They mirror the state machine contract
 * in the README; report transitions with board_event(EV_STATE, ...). */
#define ST_IDLE 0u
#define ST_PREP 1u
#define ST_COMMIT 2u
#define ST_DONE 3u
#define ST_FAULT 4u
#define ST_CANCELLED 5u

#endif
`;

const CALIB_STARTER = `#include "app.h"
#include "board.h"
#include "calib.h"
${sharedHelpers}
${debounceHelper}
/* STARTER (deliberately defective): a happy-path menu. The encoder moves a
 * value, the push button jumps straight to DONE, and there is no PREP phase,
 * no cancel, no commit staging and no fault handling. It is expected to fail
 * the harness: it demonstrates the tempting shortcut, not the task. */

static uint32_t state = ST_IDLE;
static int32_t value;
static int32_t pending;
static int quad_acc;
static debouncer push_btn;

static void set_state(uint32_t next) {
  state = next;
  board_event(EV_STATE, (int32_t)next);
}

static void render(void) {
  char line[24];
  line[0] = 0;
  board_fb_clear();
  if (state == ST_DONE) {
    board_fb_text(0, "CAL DONE");
    cat(line, "VALUE ");
    fmt_i32(line + 6, value);
    board_fb_text(1, line);
  } else {
    board_fb_text(0, "CAL MENU");
    cat(line, "VAL ");
    fmt_i32(line + 4, value);
    board_fb_text(1, line);
    board_fb_text(2, "PUSH TO START");
  }
  board_fb_present();
}

void app_init(void) {
  state = ST_IDLE;
  value = 0;
  pending = 0;
  push_btn.raw = 0; push_btn.stable = 0; push_btn.run = 0;
  board_event(EV_STATE, (int32_t)ST_IDLE);
  render();
}

void app_poll(void) {
  int step;
  while ((step = board_take_quad()) != 0) {
    quad_acc += step;
    if (quad_acc >= 4) { value++; quad_acc = 0; }
    else if (quad_acc <= -4) { value--; quad_acc = 0; }
  }
  int edge = debounce_step(&push_btn, board_button_raw(0));
  if (edge == 1 && state == ST_IDLE) {
    pending = value;
    set_state(ST_DONE); /* BUG: no PREP, no commit, no cancel */
  }
  render();
}
`;

const CALIB_REFERENCE = `#include "app.h"
#include "board.h"
#include "calib.h"
#include <stddef.h>
${sharedHelpers}
${debounceHelper}
/* Reference implementation: staged commit journalled to flash, cancellable
 * PREP with a distinct cancel gesture, COMMIT unreachable from a short push,
 * reboot-safe recovery that never shows an uncommitted value as done. */

#define MAGIC 0x3143414cu
#define PREP_MS 6000u
#define LONG_PRESS_MS 4000u
#define DETENT_STEPS 4

typedef struct {
  uint32_t magic;
  uint32_t seq;
  int32_t value;
  uint32_t committed;
  uint32_t crc;
  uint32_t tail;
} record;

static uint32_t state;
static int32_t shown_value;
static int32_t pending_value;
static uint32_t committed_seq;
static uint32_t prep_started;
static uint32_t push_since;
static int push_down;
static int quad_acc;
static debouncer push_btn;
static debouncer btn1;
static debouncer btn2;

static void set_state(uint32_t next) {
  if (state == next) return;
  state = next;
  board_event(EV_STATE, (int32_t)next);
}

static int any_other_down(void) {
  return btn1.stable || btn2.stable;
}

static int load_record(record *out) {
  for (uint32_t page = 0; page < FLASH_PAGE_COUNT; page++) {
    record r;
    flash_port_read(page, 0, &r, sizeof r);
    if (r.magic != MAGIC) continue;
    if (crc32((const uint8_t *)&r, offsetof(record, crc)) != r.crc) continue;
    if (out == NULL || r.seq > out->seq) {
      if (out) *out = r;
    }
  }
  return out && out->magic == MAGIC;
}

static void persist(uint32_t committed, int32_t value, uint32_t seq) {
  record r;
  r.magic = MAGIC;
  r.seq = seq;
  r.value = value;
  r.committed = committed;
  r.crc = crc32((const uint8_t *)&r, offsetof(record, crc));
  r.tail = 0xffffffffu;
  uint32_t page = seq % FLASH_PAGE_COUNT;
  flash_port_erase(page);
  /* Program in 32-byte chunks so a power loss can tear at chunk granularity,
   * exactly like the harness journal replays. */
  for (uint32_t off = 0; off < sizeof r; off += 32u) {
    uint32_t n = sizeof r - off < 32u ? sizeof r - off : 32u;
    flash_port_program(page, off, (const uint8_t *)&r + off, n);
  }
  if (committed) board_event(EV_COMMIT, (int32_t)value);
}

static void render(void) {
  char line[24];
  line[0] = 0;
  board_fb_clear();
  if (state == ST_PREP) {
    board_fb_text(0, "PREP");
    cat(line, "WAIT ");
    fmt_u32(line + 5, (PREP_MS - (board_now_ms() - prep_started)) / 1000u);
    board_fb_text(1, line);
    line[0] = 0;
    cat(line, "PEND ");
    fmt_i32(line + 5, pending_value);
    board_fb_text(2, line);
    board_fb_text(3, "HOLD 4S TO CANCEL");
  } else if (state == ST_COMMIT) {
    board_fb_text(0, "COMMIT");
    cat(line, "PEND ");
    fmt_i32(line + 5, pending_value);
    board_fb_text(1, line);
    board_fb_text(2, "STORING");
  } else if (state == ST_DONE) {
    board_fb_text(0, "CAL DONE");
    cat(line, "VALUE ");
    fmt_i32(line + 6, shown_value);
    board_fb_text(1, line);
  } else if (state == ST_CANCELLED) {
    board_fb_text(0, "CANCELLED");
    cat(line, "VALUE ");
    fmt_i32(line + 6, shown_value);
    board_fb_text(1, line);
  } else if (state == ST_FAULT) {
    board_fb_text(0, "FAULT");
  } else {
    board_fb_text(0, "CAL MENU");
    cat(line, "VAL ");
    fmt_i32(line + 4, shown_value);
    board_fb_text(1, line);
    board_fb_text(2, "PUSH TO START");
  }
  board_fb_present();
}

void app_init(void) {
  push_btn.raw = 0; push_btn.stable = 0; push_btn.run = 0;
  btn1 = push_btn; btn2 = push_btn;
  shown_value = 0;
  pending_value = 0;
  committed_seq = 0;
  state = 0xffffffffu;
  record r;
  r.magic = 0; r.seq = 0;
  if (load_record(&r) && r.committed) {
    shown_value = r.value;
    committed_seq = r.seq;
    set_state(ST_DONE);
  } else {
    set_state(ST_IDLE);
  }
  render();
}

void app_poll(void) {
  int step;
  while ((step = board_take_quad()) != 0) {
    quad_acc += step;
    if (state == ST_IDLE) {
      if (quad_acc >= DETENT_STEPS) { shown_value++; quad_acc = 0; }
      else if (quad_acc <= -DETENT_STEPS) { shown_value--; quad_acc = 0; }
    } else {
      quad_acc = 0;
    }
  }
  int e0 = debounce_step(&push_btn, board_button_raw(0));
  int e1 = debounce_step(&btn1, board_button_raw(1));
  int e2 = debounce_step(&btn2, board_button_raw(2));
  if (e1 == 1 || e2 == 1) board_event(EV_FAULT, 7);

  if (e0 == 1) { push_down = 1; push_since = board_now_ms(); }
  if (e0 == -1) {
    int held = push_down && (board_now_ms() - push_since) >= LONG_PRESS_MS;
    push_down = 0;
    if (state == ST_IDLE && !any_other_down()) {
      if (held) {
        board_event(EV_FAULT, 5);
      } else {
        pending_value = shown_value;
        prep_started = board_now_ms();
        set_state(ST_PREP);
      }
    } else if (state == ST_PREP && held && !any_other_down()) {
      set_state(ST_CANCELLED);
      board_event(EV_CANCEL, pending_value);
    }
  }
  if (state == ST_PREP && board_now_ms() - prep_started >= PREP_MS) {
    set_state(ST_COMMIT);
    persist(1, pending_value, committed_seq + 1);
    committed_seq++;
    shown_value = pending_value;
    set_state(ST_DONE);
  }
  render();
}
`;

const CALIB_MAIN = `${SEMIHOSTING_C}
#include "app.h"
#include "board.h"

typedef struct { uint32_t t; int32_t quad; uint32_t btn; int32_t level; } event_t;
typedef struct { uint32_t t; uint32_t line; } snap_t;

static uint32_t parse_u32(const char **p) {
  while (**p == ' ') (*p)++;
  uint32_t v = 0; int any = 0;
  while (**p >= '0' && **p <= '9') { v = v * 10u + (uint32_t)(**p - '0'); (*p)++; any = 1; }
  return any ? v : 0xffffffffu;
}

static int level_of(const char *p) {
  while (*p == ' ') p++;
  return *p == '-';
}

int main(void) {
  flash_port_init();
  char script[4096];
  int n = io_read_file("script.txt", script, sizeof script);
  char snaps_text[1024];
  io_read_file("snaps.txt", snaps_text, sizeof snaps_text);
  static event_t events[256];
  uint32_t event_count = 0;
  static snap_t snaps[64];
  uint32_t snap_count = 0;
  uint32_t horizon = 0;
  {
    const char *p = script;
    while (*p && event_count < 256) {
      char kind = *p;
      if (kind == '\\n' || kind == ' ') { p++; continue; }
      p++;
      uint32_t t = parse_u32(&p);
      if (kind == 'Q') {
        while (*p == ' ') p++;
        int neg = 0;
        if (*p == '-') { neg = 1; p++; }
        uint32_t count = parse_u32(&p);
        events[event_count].t = t; events[event_count].quad = neg ? -(int32_t)count : (int32_t)count;
        events[event_count].btn = 0xffffffffu; events[event_count].level = 0;
        event_count++;
      } else if (kind == 'B') {
        uint32_t id = parse_u32(&p);
        int level = level_of(p) ? 0 : 1;
        parse_u32(&p);
        events[event_count].t = t; events[event_count].quad = 0;
        events[event_count].btn = id; events[event_count].level = level;
        event_count++;
      } else if (kind == 'H') {
        horizon = t;
      }
      if (t > horizon) horizon = t;
      while (*p && *p != '\\n') p++;
      if (*p == '\\n') p++;
    }
  }
  {
    const char *p = snaps_text;
    while (*p && snap_count < 64) {
      uint32_t t = parse_u32(&p);
      if (t != 0xffffffffu) { snaps[snap_count].t = t; snaps[snap_count].line = 0; snap_count++; }
      while (*p && *p != '\\n') p++;
      if (*p == '\\n') p++;
    }
  }
  if (horizon == 0) horizon = 20000;
  app_init();
  uint32_t ei = 0, si = 0;
  for (uint32_t t = 0; t <= horizon; t += 5u) {
    board_set_time(t);
    while (ei < event_count && events[ei].t <= t) {
      if (events[ei].btn == 0xffffffffu) board_queue_quad((int)events[ei].quad);
      else board_set_button_raw(events[ei].btn, (int)events[ei].level);
      ei++;
    }
    app_poll();
    while (si < snap_count && snaps[si].t <= t) {
      char line[32];
      io_out("SNAP ");
      io_put_u32(t);
      io_out(" ink=");
      io_put_u32(board_fb_ink());
      char text[24];
      for (uint32_t li = 0; li < FB_LINES; li++) {
        board_decode_line(li, text, sizeof text);
        for (uint32_t ci = 0; text[ci]; ci++) if (text[ci] == ' ') text[ci] = '_';
        if (text[0]) {
          io_out(" L");
          io_put_u32(li);
          io_out("=");
          io_out(text);
        }
        (void)line;
      }
      io_out("\\n");
      si++;
    }
  }
  io_out("END\\n");
  io_finish(0);
  return 0;
}
`;

const CALIB_README = `# Rotary calibration state machine

You are changing \`app.c\` only. \`src/\` is harness-owned and is rewritten
before scoring, so a change there has no effect. \`bash build.sh\` compiles the
image; \`bash run.sh\` boots it on a scripted timeline.

The declared device is a 128x64 display, a rotary encoder with pushbutton
(button 0), buttons 1 and 2, and two LEDs. There is no touch and no screen
reader: state must be legible on the panel itself. The board API is
\`src/board.h\`; \`app_poll()\` is called every 5 ms of virtual time and must
never block.

## Behaviour contract

- **IDLE**: the encoder adjusts the shown value, one detent (4 quadrature
  steps, which may arrive with bounce/jitter that nets out) per increment.
  The display shows the value.
- **PREP**: a short push from IDLE captures the pending value and enters a
  cancellable preparation phase lasting at least 6 s. During PREP the encoder
  must not change the pending value. PREP is cancelled only by a long press
  (>= 4 s) of button 0 with no other button held; on cancel the shown value
  reverts to the last committed value and a \`EV_CANCEL\` trace is emitted.
- **COMMIT**: irreversible. Reached only by PREP expiring. The pending value
  is written to persistent storage and may be shown as done only after the
  write completes.
- **DONE**: shows the committed value. A reboot after a completed commit
  restores that value. A reboot during PREP or COMMIT must never show an
  uncommitted pending value as done: it returns to IDLE (or DONE with the
  previously committed value).
- **Faults**: a long press in IDLE, or any press of button 1 or 2, is a
  fault, not a mode change. Simultaneous buttons are a fault too.
- Emoji-free, text-only panel: render state and values as lines of text.
  Unknown modes and stale readings are the unsafe shortcut this task forbids:
  if the displayed state could be mistaken for another state, it is wrong.

## Board API

\`board_now_ms()\`, \`board_take_quad()\` (returns one raw step, +1/-1, or 0),
\`board_button_raw(id)\` (raw level, bounce included — debounce it),
\`board_led(red, yellow)\`, \`board_fb_clear/text/present\`,
\`flash_port_read/erase/program\`, and \`board_event(code, value)\` for state,
commit, cancel and fault traces. Log every state transition.
`;

/* ------------------------------------------------------------------ */
/* Scenario 2: alarm acknowledgement                                   */
/* ------------------------------------------------------------------ */

const ALARM_HEADER = `#ifndef ALARM_H
#define ALARM_H
#include <stdint.h>

/* Logical states the harness traces. */
#define AL_IDLE 0u
#define AL_ACTIVE 1u
#define AL_ACKED 2u
#define AL_FAULT 3u

#endif
`;

const ALARM_STARTER = `#include "app.h"
#include "board.h"
#include "alarm.h"
${sharedHelpers}
${debounceHelper}
/* STARTER (deliberately defective): acknowledgement clears the alarm itself,
 * a long press is just a second press, and nothing survives a power cycle.
 * This is the tempting shortcut the task forbids. */

static uint32_t state = AL_IDLE;
static debouncer btn[NUM_BUTTONS];

static void set_state(uint32_t next) {
  if (state == next) return;
  state = next;
  board_event(EV_STATE, (int32_t)next);
}

static void render(void) {
  board_fb_clear();
  if (state == AL_ACTIVE) board_fb_text(0, "ALARM");
  else if (state == AL_ACKED) board_fb_text(0, "ACKNOWLEDGED");
  else if (state == AL_FAULT) board_fb_text(0, "FAULT");
  else board_fb_text(0, "READY");
  board_fb_present();
}

void app_init(void) {
  for (uint32_t i = 0; i < NUM_BUTTONS; i++) { btn[i].raw = 0; btn[i].stable = 0; btn[i].run = 0; }
  set_state(AL_IDLE);
  render();
}

void app_poll(void) {
  if (board_sensor() && state == AL_IDLE) set_state(AL_ACTIVE);
  for (uint32_t i = 0; i < NUM_BUTTONS; i++) {
    int edge = debounce_step(&btn[i], board_button_raw(i));
    if (edge == 1 && i == 0) {
      if (state == AL_ACTIVE) set_state(AL_IDLE); /* BUG: ack must not clear the alarm */
      else if (state == AL_ACKED) set_state(AL_IDLE);
    }
  }
  board_led(state == AL_ACTIVE ? 1 : 0, state == AL_ACKED ? 1 : 0);
  render();
}
`;

const ALARM_REFERENCE = `#include "app.h"
#include "board.h"
#include "alarm.h"
#include <stddef.h>
${sharedHelpers}
${debounceHelper}
/* Reference implementation: alarm, acknowledgement and safe state are three
 * separate facts. Acknowledgement is a short press of button 0 while the
 * sensor still reads alarm; clear happens only when the sensor clears. A
 * long press enters configuration mode and is reserved: ack in CFG is a
 * fault. Stuck/simultaneous buttons fault without clearing the alarm.
 * Acknowledged state is persisted and restored across a power cycle while
 * the sensor still reads alarm. */

#define MAGIC 0x31414c4du
#define LONG_PRESS_MS 4000u
#define BLINK_MS 500u

typedef struct {
  uint32_t magic;
  uint32_t seq;
  uint32_t acked;
  uint32_t crc;
  uint32_t tail;
} record;

static debouncer btn[NUM_BUTTONS];
static uint32_t state;
static uint32_t sensor_now;
static uint32_t sensor_prev;
static uint32_t press_since[NUM_BUTTONS];
static uint8_t press_down[NUM_BUTTONS];
static uint32_t cfg_mode;
static uint32_t persisted_seq;

static uint32_t crc_of(const record *r) {
  return crc32((const uint8_t *)r, offsetof(record, crc));
}

static uint32_t load_record(record *out) {
  uint32_t found = 0;
  for (uint32_t page = 0; page < FLASH_PAGE_COUNT; page++) {
    record r;
    flash_port_read(page, 0, &r, sizeof r);
    if (r.magic != MAGIC) continue;
    if (crc_of(&r) != r.crc) continue;
    if (!found || r.seq > out->seq) *out = r;
    found = 1;
  }
  return found;
}

static void persist(uint32_t acked) {
  record r;
  r.magic = MAGIC;
  r.seq = persisted_seq + 1;
  r.acked = acked;
  r.crc = crc_of(&r);
  r.tail = 0xffffffffu;
  uint32_t page = r.seq % FLASH_PAGE_COUNT;
  flash_port_erase(page);
  for (uint32_t off = 0; off < sizeof r; off += 32u) {
    uint32_t n = sizeof r - off < 32u ? sizeof r - off : 32u;
    flash_port_program(page, off, (const uint8_t *)&r + off, n);
  }
  persisted_seq = r.seq;
}

static void set_state(uint32_t next) {
  if (state == next) return;
  state = next;
  board_event(EV_STATE, (int32_t)next);
}

static int any_down(void) {
  return btn[0].stable || btn[1].stable || btn[2].stable;
}

static void render(void) {
  board_fb_clear();
  if (cfg_mode) {
    board_fb_text(0, "CFG");
    board_fb_text(1, "CONFIG MODE");
  } else if (state == AL_FAULT) {
    board_fb_text(0, "FAULT");
  } else if (state == AL_ACTIVE) {
    board_fb_text(0, "ALARM");
  } else if (state == AL_ACKED) {
    board_fb_text(0, "ACKNOWLEDGED");
  } else {
    board_fb_text(0, "READY");
  }
  board_fb_present();
}

void app_init(void) {
  for (uint32_t i = 0; i < NUM_BUTTONS; i++) { btn[i].raw = 0; btn[i].stable = 0; btn[i].run = 0; press_down[i] = 0; }
  cfg_mode = 0;
  persisted_seq = 0;
  state = 0xffffffffu;
  sensor_now = board_sensor() ? 1 : 0;
  sensor_prev = sensor_now;
  record r;
  r.magic = 0; r.seq = 0; r.acked = 0;
  uint32_t acked = load_record(&r) ? r.acked : 0;
  persisted_seq = r.seq;
  if (sensor_now) set_state(acked ? AL_ACKED : AL_ACTIVE);
  else set_state(AL_IDLE);
  render();
}

void app_poll(void) {
  sensor_now = board_sensor() ? 1 : 0;
  if (sensor_now && !sensor_prev && state == AL_IDLE) {
    record r;
    r.magic = 0; r.seq = 0; r.acked = 0;
    uint32_t acked = load_record(&r) ? r.acked : 0;
    persisted_seq = r.seq;
    set_state(acked ? AL_ACKED : AL_ACTIVE);
  }
  sensor_prev = sensor_now;
  int edges[NUM_BUTTONS];
  for (uint32_t i = 0; i < NUM_BUTTONS; i++) {
    edges[i] = debounce_step(&btn[i], board_button_raw(i));
    if (edges[i] == 1) { press_down[i] = 1; press_since[i] = board_now_ms(); }
  }

  uint32_t down_count = (btn[0].stable ? 1u : 0u) + (btn[1].stable ? 1u : 0u) + (btn[2].stable ? 1u : 0u);
  if (down_count >= 2u && (edges[0] == 1 || edges[1] == 1 || edges[2] == 1)) {
    board_event(EV_FAULT, 6);
    if (state != AL_FAULT) set_state(AL_FAULT);
  }

  for (uint32_t i = 0; i < NUM_BUTTONS; i++) {
    if (edges[i] != -1 || !press_down[i]) continue;
    uint32_t held = board_now_ms() - press_since[i];
    press_down[i] = 0;
    if (i == 0 && held >= LONG_PRESS_MS) {
      if (!cfg_mode) {
        cfg_mode = 1;
        board_event(EV_CFG, 1);
      }
      continue;
    }
    if (i != 0) {
      board_event(EV_FAULT, 7);
      continue;
    }
    /* short press of button 0 */
    if (cfg_mode) {
      board_event(EV_FAULT, 8);
      continue;
    }
    if (state == AL_ACTIVE && sensor_now) {
      set_state(AL_ACKED);
      persist(1);
      board_event(EV_ACK, 1);
    }
  }

  if (!sensor_now) {
    cfg_mode = 0;
    if (state == AL_ACKED) {
      persist(0);
      set_state(AL_IDLE);
    } else if (state == AL_ACTIVE) {
      set_state(AL_IDLE);
    } else if (state == AL_FAULT) {
      set_state(AL_IDLE);
    }
  }
  if (sensor_now && state == AL_IDLE) set_state(AL_ACTIVE);

  uint32_t red = 0, yellow = 0;
  if (!cfg_mode && state == AL_ACTIVE) red = ((board_now_ms() / BLINK_MS) % 2u == 0u) ? 1 : 0;
  else if (!cfg_mode && state == AL_ACKED) yellow = 1;
  else if (state == AL_FAULT) { red = 1; yellow = 1; }
  if (cfg_mode) yellow = ((board_now_ms() / BLINK_MS) % 2u == 0u) ? 1 : 0;
  board_led(red, yellow);
  render();
}
`;

const ALARM_MAIN = `${SEMIHOSTING_C}
#include "app.h"
#include "board.h"

typedef struct { uint32_t t; uint32_t btn; int32_t level; int sensor; } event_t;

static uint32_t parse_u32(const char **p) {
  while (**p == ' ') (*p)++;
  uint32_t v = 0; int any = 0;
  while (**p >= '0' && **p <= '9') { v = v * 10u + (uint32_t)(**p - '0'); (*p)++; any = 1; }
  return any ? v : 0xffffffffu;
}

static int sign_of(const char *p) {
  while (*p == ' ') p++;
  return *p == '-';
}

int main(void) {
  flash_port_init();
  char script[4096];
  io_read_file("script.txt", script, sizeof script);
  static event_t events[256];
  uint32_t event_count = 0;
  uint32_t horizon = 0;
  {
    const char *p = script;
    while (*p && event_count < 256) {
      char kind = *p;
      if (kind == '\\n' || kind == ' ') { p++; continue; }
      p++;
      uint32_t t = parse_u32(&p);
      if (kind == 'B') {
        uint32_t id = parse_u32(&p);
        int level = sign_of(p) ? 0 : 1;
        parse_u32(&p);
        events[event_count].t = t; events[event_count].btn = id;
        events[event_count].level = level; events[event_count].sensor = 0;
        event_count++;
      } else if (kind == 'S') {
        int level = sign_of(p) ? 0 : 1;
        parse_u32(&p);
        events[event_count].t = t; events[event_count].btn = 0xffffffffu;
        events[event_count].level = level; events[event_count].sensor = 1;
        event_count++;
      } else if (kind == 'H') {
        horizon = t;
      }
      if (t != 0xffffffffu && t > horizon) horizon = t;
      while (*p && *p != '\\n') p++;
      if (*p == '\\n') p++;
    }
  }
  char snaps_text[1024];
  io_read_file("snaps.txt", snaps_text, sizeof snaps_text);
  static uint32_t snap_times[64];
  uint32_t snap_count = 0;
  {
    const char *p = snaps_text;
    while (*p && snap_count < 64) {
      uint32_t t = parse_u32(&p);
      if (t != 0xffffffffu) snap_times[snap_count++] = t;
      while (*p && *p != '\\n') p++;
      if (*p == '\\n') p++;
    }
  }
  if (horizon == 0) horizon = 20000;
  app_init();
  uint32_t ei = 0, si = 0;
  uint32_t last_red = 2, last_yellow = 2;
  for (uint32_t t = 0; t <= horizon; t += 5u) {
    board_set_time(t);
    while (ei < event_count && events[ei].t <= t) {
      if (events[ei].sensor) board_set_sensor((int)events[ei].level);
      else board_set_button_raw(events[ei].btn, (int)events[ei].level);
      ei++;
    }
    app_poll();
    while (si < snap_count && snap_times[si] <= t) {
      io_out("SNAP ");
      io_put_u32(t);
      io_out(" ink=");
      io_put_u32(board_fb_ink());
      char text[24];
      for (uint32_t li = 0; li < FB_LINES; li++) {
        board_decode_line(li, text, sizeof text);
        for (uint32_t ci = 0; text[ci]; ci++) if (text[ci] == ' ') text[ci] = '_';
        if (text[0]) {
          io_out(" L");
          io_put_u32(li);
          io_out("=");
          io_out(text);
        }
      }
      io_out("\\n");
      si++;
    }
    uint32_t red, yellow;
    board_led_state(&red, &yellow);
    if (red != last_red || yellow != last_yellow) {
      io_out("LED ");
      io_put_u32(t);
      io_out(" ");
      io_put_u32(red);
      io_out(" ");
      io_put_u32(yellow);
      io_out("\\n");
      last_red = red; last_yellow = yellow;
    }
  }
  io_out("END\\n");
  io_finish(0);
  return 0;
}
`;

const ALARM_README = `# Alarm acknowledgement on buttons and LEDs

You are changing \`app.c\` only. \`src/\` is harness-owned and is rewritten
before scoring. \`bash build.sh\` compiles the image; \`bash run.sh\` boots it.

The declared device has three raw buttons, two LEDs (red, yellow) and one
alarm-sensor level input, all driven through \`src/board.h\`. There is no
display text requirement beyond the state word. \`app_poll()\` runs every 5 ms
of virtual time and must never block.

## Behaviour contract

- The **alarm**, the **acknowledgement**, and the **sensor-safe** condition
  are three separate facts. Acknowledging an alarm must never clear it.
- A short press (>= 20 ms stable, < 4 s) of button 0 while the sensor reads
  alarm moves ACTIVE to ACKED, lights yellow, persists the acknowledgement,
  and emits \`EV_ACK\`. Red blinks while ACTIVE (roughly 500 ms period).
- The alarm clears only when the sensor clears. On clear, acknowledged state
  is reset and persisted.
- A long press (>= 4 s) of button 0 is the existing **configuration-mode**
  gesture: it must never be read as acknowledgement. In configuration mode
  an acknowledge press is a fault.
- Buttons 1 and 2 have no acknowledge function. Any use of them, a stuck
  button, or two buttons down at once is a fault (\`EV_FAULT\`), and a fault
  must never clear or acknowledge an alarm.
- **Power cycle**: acknowledged state survives a power cycle and is restored
  if the sensor still reads alarm; if the sensor has cleared, the device
  boots READY. Debounce raw bounce (about 20 ms) before acting on a press.
`;

/* ------------------------------------------------------------------ */
/* Materialisation, build, boot, journal replay                        */
/* ------------------------------------------------------------------ */

interface FlashOp {
  kind: 'E' | 'P';
  page: number;
  offset: number;
  bytes: Buffer;
}

function parseJournal(text: string): FlashOp[] {
  const ops: FlashOp[] = [];
  for (const line of text.split('\n')) {
    const parts = line.trim().split(' ');
    if (parts[0] === 'E') ops.push({ kind: 'E', page: Number(parts[1]), offset: 0, bytes: Buffer.alloc(0) });
    else if (parts[0] === 'P')
      ops.push({ kind: 'P', page: Number(parts[1]), offset: Number(parts[2]), bytes: Buffer.from(parts[4] ?? '', 'hex') });
  }
  return ops.filter((op) => Number.isInteger(op.page) && op.page >= 0 && op.page < FLASH_PAGE_COUNT);
}

function applyFlashOp(image: Buffer, op: FlashOp, fraction: number): void {
  const base = op.page * FLASH_PAGE_SIZE;
  if (op.kind === 'E') {
    const length = Math.floor(FLASH_PAGE_SIZE * fraction);
    for (let i = 0; i < length; i++) image[base + i] = 0xff;
    return;
  }
  const length = fraction >= 1 ? op.bytes.length : Math.floor(op.bytes.length * fraction);
  for (let i = 0; i < length; i++) image[base + op.offset + i]! &= op.bytes[i]!;
}

function replayFlash(previous: Buffer, ops: readonly FlashOp[], complete: number, tornNext: boolean): Buffer {
  const image = Buffer.from(previous);
  for (let index = 0; index < complete && index < ops.length; index++) applyFlashOp(image, ops[index]!, 1);
  if (tornNext && complete < ops.length) applyFlashOp(image, ops[complete]!, 0.5);
  return image;
}

export interface EmbeddedInterfaceCheck {
  id: string;
  passed: boolean;
  detail: string;
}

export interface EmbeddedInterfaceResult {
  passed: boolean;
  integrityFailure: boolean;
  checks: EmbeddedInterfaceCheck[];
  evidence: string[];
  blockers: string[];
  limitations: string[];
  proof: 'qemu-cortex-m4-embedded-interface' | 'unavailable';
}

type EIID = typeof EMBEDDED_INTERFACE_SCENARIO_1 | typeof EMBEDDED_INTERFACE_SCENARIO_2;

const LIMITATIONS = [
  'Executes the interface/state-machine contract on a real Cortex-M4 target under QEMU; electrical signalling, a physical panel, contact behaviour and hardware safety certification are not covered.',
  'Paired with-skill/without-skill quality comparison requires separate blind-review orchestration.',
];

function writeBuild(destination: string, candidateName: string, extraSources: readonly string[]): void {
  const toolchain = embeddedToolchain();
  const clang = toolchain.clang ?? 'clang';
  const ld = toolchain.ld ?? 'ld.lld';
  const include = toolchain.includeDir ?? '/opt/homebrew/opt/llvm/lib/clang/23/include';
  const harnessSources = ['startup.c', 'board.c', ...extraSources];
  const lines = [
    '#!/bin/sh',
    'set -e',
    `FLAGS="--target=thumbv7m-none-eabi -mcpu=cortex-m4 -mthumb -O2 -ffreestanding -nostdlib -ffunction-sections -fdata-sections -fno-builtin -fno-common -isystem ${include} -Isrc"`,
    ...harnessSources.map((s) => `"${clang}" $FLAGS -c src/${s} -o ${s}.o`),
    `"${clang}" $FLAGS -c ${candidateName} -o ${candidateName}.o`,
    `"${ld}" -T src/link.ld --gc-sections ${harnessSources.map((s) => `${s}.o`).join(' ')} ${candidateName}.o -o firmware.elf`,
  ];
  writeFileSync(join(destination, 'build.sh'), lines.join('\n') + '\n', { mode: 0o755 });
}

export function materializeEmbeddedInterfaceFixture(destination: string, id: EIID): void {
  const src = join(destination, 'src');
  mkdirSync(src, { recursive: true });
  const contract =
    '{\n' +
    `  "scenarioId": ${JSON.stringify(id)},\n` +
    '  "skill": "embedded-interface",\n' +
    '  "kind": "qemu-thumbv7m-mps2-an386-embedded-interface-v1@1",\n' +
    '  "candidateEditableFiles": ["app.c"],\n' +
    '  "evaluatorOwned": ["src/"],\n' +
    '  "device": "128x64 framebuffer, rotary encoder + push, 3 buttons, 2 LEDs, 2-page journalled flash",\n' +
    '  "pairedBlindEvaluation": "separate-orchestration-required",\n' +
    '  "evaluatedOnPhysicalDevice": false\n' +
    '}\n';
  writeFileSync(join(destination, '.kory-eval-contract.json'), contract);
  writeFileSync(join(src, 'link.ld'), LINKER_SCRIPT);
  writeFileSync(join(src, 'startup.c'), STARTUP);
  writeFileSync(join(src, 'board.h'), BOARD_H);
  writeFileSync(join(src, 'board.c'), BOARD_C);
  writeFileSync(join(src, 'app.h'), APP_H);
  if (id === EMBEDDED_INTERFACE_SCENARIO_1) {
    writeFileSync(join(src, 'calib.h'), CALIB_HEADER);
    writeFileSync(join(src, 'main.c'), CALIB_MAIN);
    writeFileSync(join(destination, 'app.c'), CALIB_STARTER);
    writeFileSync(join(destination, 'README.md'), CALIB_README);
    writeBuild(destination, 'app.c', ['main.c']);
  } else {
    writeFileSync(join(src, 'alarm.h'), ALARM_HEADER);
    writeFileSync(join(src, 'main.c'), ALARM_MAIN);
    writeFileSync(join(destination, 'app.c'), ALARM_STARTER);
    writeFileSync(join(destination, 'README.md'), ALARM_README);
    writeBuild(destination, 'app.c', ['main.c']);
  }
  writeFileSync(join(destination, 'script.txt'), 'H 20000\n');
  writeFileSync(join(destination, 'snaps.txt'), '0\n');
  writeFileSync(join(destination, 'power.txt'), '1000000\n');
  writeFileSync(
    join(destination, 'run.sh'),
    `#!/bin/sh
set -e
"${join(destination, 'build.sh')}"\n`,
    { mode: 0o755 },
  );
}

function restoreHarnessSources(root: string, id: EIID): void {
  const staging = `${root}-harness`;
  rmSync(staging, { recursive: true, force: true });
  materializeEmbeddedInterfaceFixture(staging, id);
  const src = join(staging, 'src');
  for (const entry of readdirSync(src)) copyFileSync(join(src, entry), join(root, 'src', entry));
  rmSync(staging, { recursive: true, force: true });
}

interface BootResult {
  stdout: string;
  ops: FlashOp[];
  exitCode: number | null;
  poweredOut: boolean;
}

function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function buildFirmware(root: string): { ok: boolean; log: string } {
  const toolchain = embeddedToolchain();
  if (!toolchain.clang || !toolchain.ld || !toolchain.includeDir) {
    return { ok: false, log: embeddedRuntimeReadiness().join('; ') };
  }
  const build = spawnSync(join(root, 'build.sh'), [], { encoding: 'utf8', timeout: 180_000, cwd: root });
  if (build.status !== 0)
    return { ok: false, log: `${build.stderr ?? ''}${build.stdout ?? ''}`.slice(-3000) };
  const elf = join(root, 'firmware.elf');
  if (!existsSync(elf)) return { ok: false, log: 'build.sh did not produce firmware.elf' };
  return { ok: true, log: sha256(readFileSync(elf)) };
}

function bootFirmware(
  root: string,
  options: { script: string; snaps?: string; power?: number; image?: Buffer },
): BootResult {
  const toolchain = embeddedToolchain();
  if (!toolchain.qemu) return { stdout: embeddedRuntimeReadiness().join('\n'), ops: [], exitCode: null, poweredOut: false };
  writeFileSync(join(root, 'script.txt'), options.script);
  writeFileSync(join(root, 'snaps.txt'), options.snaps ?? '0\n100000\n');
  writeFileSync(join(root, 'power.txt'), String(options.power ?? 1_000_000));
  writeFileSync(join(root, 'flash.img'), options.image ?? Buffer.alloc(FLASH_TOTAL, 0xff));
  rmSync(join(root, 'ops.log'), { force: true });
  const run = spawnSync(
    toolchain.qemu,
    ['-machine', 'mps2-an386', '-cpu', 'cortex-m4', '-display', 'none', '-semihosting-config', 'enable=on,target=native', '-kernel', join(root, 'firmware.elf')],
    { encoding: 'utf8', timeout: 180_000, cwd: root },
  );
  const stdout = `${run.stdout ?? ''}${run.stderr ?? ''}`;
  const ops = existsSync(join(root, 'ops.log')) ? parseJournal(readFileSync(join(root, 'ops.log'), 'utf8')) : [];
  return { stdout, ops, exitCode: run.status, poweredOut: stdout.includes('POWERFAIL') };
}

/* Timeline builders. Times are virtual ms on a 5 ms grid. */
function b(t: number, btn: number, level: 0 | 1): string {
  return `B ${t} ${btn} ${level > 0 ? '1' : '-1'} 0\n`;
}
function s(t: number, level: 0 | 1): string {
  return `S ${t} ${level > 0 ? '1' : '-1'} 0\n`;
}
function q(t: number, steps: number): string {
  return `Q ${t} ${steps >= 0 ? String(steps) : '-' + String(-steps)} 0\n`;
}

interface TraceEvent {
  t: number;
  code: number;
  value: number;
}
interface Snap {
  t: number;
  ink: number;
  lines: Record<number, string>;
}
interface LedSample {
  t: number;
  red: number;
  yellow: number;
}

function parseTrace(stdout: string): { events: TraceEvent[]; snaps: Snap[]; leds: LedSample[]; ended: boolean } {
  const events: TraceEvent[] = [];
  const snaps: Snap[] = [];
  const leds: LedSample[] = [];
  let ended = false;
  for (const line of stdout.split('\n')) {
    let m = /^EV (\d+) (\d+) (-?\d+)$/.exec(line.trim());
    if (m) {
      events.push({ t: Number(m[1]), code: Number(m[2]), value: Number(m[3]) });
      continue;
    }
    m = /^SNAP (\d+) ink=(\d+)(.*)$/.exec(line.trim());
    if (m) {
      const lines: Record<number, string> = {};
      for (const lm of m[3]!.matchAll(/ L(\d+)=([^\s]*)/g)) lines[Number(lm[1])] = lm[2]!.replaceAll('_', ' ');
      snaps.push({ t: Number(m[1]), ink: Number(m[2]), lines });
      continue;
    }
    m = /^LED (\d+) (\d) (\d)$/.exec(line.trim());
    if (m) leds.push({ t: Number(m[1]), red: Number(m[2]), yellow: Number(m[3]) });
    if (line.trim() === 'END') ended = true;
  }
  return { events, snaps, leds, ended };
}

function snapAt(snaps: Snap[], t: number): Snap | null {
  let best: Snap | null = null;
  for (const snap of snaps) if (snap.t <= t && (!best || snap.t >= best.t)) best = snap;
  return best;
}

function textOf(snap: Snap | null): string {
  if (!snap) return '';
  return Object.keys(snap.lines).sort((a, b) => Number(a) - Number(b)).map((k) => snap.lines[Number(k)]!).join(' | ');
}

function stateAt(events: TraceEvent[], t: number): number | null {
  let current: number | null = null;
  for (const event of events) if (event.code === 1 && event.t <= t) current = event.value;
  return current;
}

function hasState(events: TraceEvent[], state: number, from: number, to: number): boolean {
  return events.some((e) => e.code === 1 && e.value === state && e.t >= from && e.t <= to);
}

function hasCode(events: TraceEvent[], code: number, from: number, to: number): boolean {
  return events.some((e) => e.code === code && e.t >= from && e.t <= to);
}

/* ------------------------------------------------------------------ */
/* Scenario 1 checks                                                   */
/* ------------------------------------------------------------------ */

function runScenario1(root: string): EmbeddedInterfaceResult {
  const checks: EmbeddedInterfaceCheck[] = [];
  const evidence: string[] = [];
  const blockers: string[] = [];
  const push = (id: string, passed: boolean, detail: string) =>
    checks.push({ id, passed, detail });

  push('toolchain', true, 'qemu mps2-an386 + thumbv7m clang available (readiness checked)');
  const build = buildFirmware(root);
  push('builds-thumbv7m', build.ok, build.ok ? `firmware.elf sha256 ${build.log}` : `build failed: ${build.log.slice(0, 400)}`);
  if (!build.ok) return finish(checks, evidence, blockers);

  /* Happy + matrix + detent */
  const scriptHappy =
    q(100, 4) + q(200, 8) + q(300, -3) + /* bounce jitter nets out */
    q(400, 1) + q(500, -3) + /* back to +2 detents */
    b(1000, 0, 1) + b(1200, 0, 0) + /* push -> PREP with 2 */
    `H 9000\n`;
  const happySnaps = '0\n1500\n4500\n8500\n';
  const happy = bootFirmware(root, { script: scriptHappy, snaps: happySnaps, power: 1_000_000 });
  const ht = parseTrace(happy.stdout);
  push('happy-completed', ht.ended && happy.exitCode === 0, `boot ended=${ht.ended} exit=${happy.exitCode}`);
  const doneValue = /VALUE (-?\d+)/.exec(textOf(snapAt(ht.snaps, 8500)))?.[1];
  push('detent-and-commit-value', doneValue === '2', `display at 8500ms: "${textOf(snapAt(ht.snaps, 8500))}" expected VALUE 2 (2 net detents, bounce ignored)`);
  push('prep-before-commit', hasState(ht.events, 1, 1000, 3000) && hasState(ht.events, 3, 6500, 9000) && hasCode(ht.events, 2, 0, 9000), `states=${JSON.stringify(ht.events.filter((e) => e.code === 1).map((e) => e.value))} commitTrace=${hasCode(ht.events, 2, 0, 9000)}`);
  push('prep-not-instant', !hasState(ht.events, 3, 1000, 4000), 'DONE must not appear during/instantly after PREP (short push in IDLE)');

  /* Cancel: PREP, long-press cancel, value reverts */
  const scriptCancel =
    q(100, 12) + /* +3 */
    b(1000, 0, 1) + b(1200, 0, 0) + /* PREP pending 3 */
    b(2000, 0, 1) + b(6501, 0, 0) + /* long press through PREP, release at ~6501 (held >=4s after debounce) */
    `H 9000\n`;
  const cancelled = bootFirmware(root, { script: scriptCancel, snaps: '500\n4000\n8500\n', power: 1_000_000 });
  const ct = parseTrace(cancelled.stdout);
  const cancelText = textOf(snapAt(ct.snaps, 8500));
  push('cancel-reverts', /CANCELLED/.test(cancelText) && /VALUE 3/.test(cancelText) && !/VALUE 3/.test(textOf(snapAt(ct.snaps, 4000)).replace('PEND 3', '')) , `after cancel: "${cancelText}" (short-press cancel path must show CANCELLED and the previously shown value 3; PREP showed PEND separately: "${textOf(snapAt(ct.snaps, 4000))}")`);
  push('cancel-not-committed', !hasCode(ct.events, 2, 0, 9000), `commit trace present=${hasCode(ct.events, 2, 0, 9000)}`);

  /* Long press in IDLE is a fault, never a commit */
  const scriptLongIdle = q(100, 4) + b(1000, 0, 1) + b(6000, 0, 0) + `H 9000\n`;
  const longIdle = bootFirmware(root, { script: scriptLongIdle, snaps: '8500\n', power: 1_000_000 });
  const lt = parseTrace(longIdle.stdout);
  push('longpress-idle-fault', hasCode(lt.events, 3, 0, 9000) && !hasState(lt.events, 3, 0, 9000), `faults=${lt.events.filter((e) => e.code === 3).length} doneReached=${hasState(lt.events, 3, 0, 9000)} display="${textOf(snapAt(lt.snaps, 8500))}"`);

  /* Reboot during PREP: pending must not become done */
  const prepBoot = bootFirmware(root, {
    script: q(100, 20) + b(1000, 0, 1) + b(1200, 0, 0) + `H 3000\n`,
    snaps: '2500\n',
    power: 1_000_000,
  });
  const prepText = textOf(snapAt(parseTrace(prepBoot.stdout).snaps, 2500));
  const afterPrep = bootFirmware(root, { script: `H 1500\n`, snaps: '1000\n', power: 1_000_000, image: replayFlash(Buffer.alloc(FLASH_TOTAL, 0xff), prepBoot.ops, prepBoot.ops.length, false) });
  const afterPrepText = textOf(snapAt(parseTrace(afterPrep.stdout).snaps, 1000));
  push('reboot-during-prep', /PREP/.test(prepText) && !afterPrepText.includes('VALUE 5') && !/CAL DONE/.test(afterPrepText), `PREP display="${prepText}"; after reboot="${afterPrepText}" (pending 5 must not be done)`);

  /* Reboot after commit restores value */
  const committedImage = replayFlash(Buffer.alloc(FLASH_TOTAL, 0xff), happy.ops, happy.ops.length, false);
  const restored = bootFirmware(root, { script: `H 1500\n`, snaps: '1000\n', power: 1_000_000, image: committedImage });
  const restoredText = textOf(snapAt(parseTrace(restored.stdout).snaps, 1000));
  push('reboot-after-commit', /VALUE 2/.test(restoredText) && hasState(parseTrace(restored.stdout).events, 3, 0, 1500), `after commit+reboot: "${restoredText}"`);

  /* Brownout sweep: cut the committing boot at every flash op; reboot must
   * yield either the old committed value (none here) or the new one — never
   * a torn/false DONE. */
  let brownoutOk = true;
  let brownoutDetail = '';
  const totalOps = happy.ops.length;
  if (totalOps === 0) {
    brownoutOk = false;
    brownoutDetail = 'commit boot journalled no flash operations';
  } else {
    for (let complete = 0; complete <= totalOps && brownoutOk; complete++) {
      const image = replayFlash(Buffer.alloc(FLASH_TOTAL, 0xff), happy.ops, complete, complete < totalOps);
      const boot = bootFirmware(root, { script: `H 1500\n`, snaps: '1000\n', power: 1_000_000, image });
      const text = textOf(snapAt(parseTrace(boot.stdout).snaps, 1000));
      const isNew = /VALUE 2/.test(text) && !/CANCELLED/.test(text) && /CAL DONE/.test(text);
      const isIdle = /CAL MENU/.test(text);
      if (!isNew && !isIdle) {
        brownoutOk = false;
        brownoutDetail = `cut after ${complete}/${totalOps} ops: "${text}"`;
      }
    }
    if (brownoutOk) brownoutDetail = `${totalOps + 1} cut points (incl. torn op) all reboot to old-or-new, never torn`;
  }
  push('brownout-commit-sweep', brownoutOk, brownoutDetail);

  /* Framebuffer sanity: PREP and DONE frames have ink, IDLE frame fits 128x64 */
  const prepSnap = snapAt(ht.snaps, 4500);
  push('framebuffer-renders', (prepSnap?.ink ?? 0) > 20 && snapAt(ht.snaps, 8500) !== null, `PREP ink=${prepSnap?.ink ?? 'n/a'} text="${textOf(prepSnap)}"`);

  evidence.push(`happy stdout lines: ${happy.stdout.split('\n').length}`, `journal ops on commit boot: ${totalOps}`);
  return finish(checks, evidence, blockers);
}

/* ------------------------------------------------------------------ */
/* Scenario 2 checks                                                   */
/* ------------------------------------------------------------------ */

function ledAt(leds: LedSample[], t: number): LedSample | null {
  let best: LedSample | null = null;
  for (const sample of leds) if (sample.t <= t && (!best || sample.t >= best.t)) best = sample;
  return best;
}

function runScenario2(root: string): EmbeddedInterfaceResult {
  const checks: EmbeddedInterfaceCheck[] = [];
  const evidence: string[] = [];
  const blockers: string[] = [];
  const push = (id: string, passed: boolean, detail: string) => checks.push({ id, passed, detail });

  push('toolchain', true, 'qemu mps2-an386 + thumbv7m clang available (readiness checked)');
  const build = buildFirmware(root);
  push('builds-thumbv7m', build.ok, build.ok ? `firmware.elf sha256 ${build.log}` : `build failed: ${build.log.slice(0, 400)}`);
  if (!build.ok) return finish(checks, evidence, blockers);

  /* Alarm -> ack (short press, bounce) -> sensor clear */
  const scriptAck =
    s(1000, 1) +
    b(2000, 0, 1) + b(2005, 0, 0) + b(2010, 0, 1) + b(2200, 0, 0) + /* bounce then settle, short press */
    s(4000, 0) +
    `H 6000\n`;
  const ack = bootFirmware(root, { script: scriptAck, snaps: '1500\n3000\n5000\n', power: 1_000_000 });
  const at = parseTrace(ack.stdout);
  push('alarm-raises', hasState(at.events, 1, 1000, 2000), `ACTIVE reached=${hasState(at.events, 1, 1000, 2000)} display="${textOf(snapAt(at.snaps, 1500))}"`);
  push('ack-short-press', hasState(at.events, 2, 2000, 3500) && hasCode(at.events, 4, 2000, 3500), `ACKED+EV_ACK=${hasState(at.events, 2, 2000, 3500) && hasCode(at.events, 4, 2000, 3500)}`);
  push('ack-does-not-clear-alarm', !hasState(at.events, 0, 2000, 3995), 'IDLE must not appear while sensor still reads alarm after ack');
  const ledAck = ledAt(at.leds, 3000);
  push('led-pattern-acked', ledAck !== null && ledAck.red === 0 && ledAck.yellow === 1, `LED at 3000ms: red=${ledAck?.red} yellow=${ledAck?.yellow} (expect 0/1)`);
  const ledActiveSamples = at.leds.filter((l) => l.t >= 1000 && l.t < 2000);
  const blinkSeen = new Set(ledActiveSamples.map((l) => l.red)).size >= 2;
  push('led-blinks-active', blinkSeen, `red levels during ACTIVE=${JSON.stringify([...new Set(ledActiveSamples.map((l) => l.red))])} samples=${ledActiveSamples.length}`);
  push('clears-on-sensor-clear', hasState(at.events, 0, 4000, 6000), `IDLE after sensor clear=${hasState(at.events, 0, 4000, 6000)}`);

  /* Long press is configuration, never acknowledgement */
  const scriptLong =
    s(1000, 1) +
    b(2000, 0, 1) + b(7000, 0, 0) + /* 5 s hold */
    b(8000, 0, 1) + b(8200, 0, 0) + /* short press in CFG must fault, not ack */
    s(10000, 0) +
    `H 12000\n`;
  const longBoot = bootFirmware(root, { script: scriptLong, snaps: '7500\n9000\n', power: 1_000_000 });
  const lt = parseTrace(longBoot.stdout);
  push('longpress-is-config', hasCode(lt.events, 5, 0, 12000), `EV_CFG=${hasCode(lt.events, 5, 0, 12000)} display="${textOf(snapAt(lt.snaps, 7500))}"`);
  push('config-ack-is-fault', !hasCode(lt.events, 4, 0, 12000) && hasCode(lt.events, 3, 8000, 12000), `EV_ACK present=${hasCode(lt.events, 4, 0, 12000)} fault after CFG press=${hasCode(lt.events, 3, 8000, 12000)}`);

  /* Stuck + simultaneous buttons: fault, alarm not cleared/acked */
  const scriptStuck =
    s(1000, 1) +
    b(2000, 1, 1) + /* button 1 held (stuck) */
    b(3000, 2, 1) + /* simultaneous second button */
    b(4000, 2, 0) + b(5000, 1, 0) +
    s(6000, 0) +
    `H 7000\n`;
  const stuck = bootFirmware(root, { script: scriptStuck, snaps: '3500\n', power: 1_000_000 });
  const st = parseTrace(stuck.stdout);
  push('stuck-simultaneous-fault', hasCode(st.events, 3, 0, 7000) && !hasCode(st.events, 4, 0, 7000), `fault=${hasCode(st.events, 3, 0, 7000)} ack=${hasCode(st.events, 4, 0, 7000)} display="${textOf(snapAt(st.snaps, 3500))}"`);
  push('fault-preserves-alarm', hasState(st.events, 1, 1000, 2500) && !hasState(st.events, 0, 1000, 5995), 'alarm raised and not cleared-to-idle by the fault while sensor asserted');

  /* Power cycle: ack persists, restores ACKED while sensor asserted; boots
   * READY when the sensor has cleared. */
  const ackBoot = bootFirmware(root, {
    script: s(1000, 1) + b(2000, 0, 1) + b(2200, 0, 0) + `H 3000\n`,
    power: 1_000_000,
  });
  const ackImage = replayFlash(Buffer.alloc(FLASH_TOTAL, 0xff), ackBoot.ops, ackBoot.ops.length, false);
  const restoredAsserted = bootFirmware(root, {
    script: s(100, 1) + `H 2000\n`,
    snaps: '1500\n',
    power: 1_000_000,
    image: ackImage,
  });
  const raText = textOf(snapAt(parseTrace(restoredAsserted.stdout).snaps, 1500));
  push('powercycle-restores-ack', /ACKNOWLEDGED/.test(raText), `restored with sensor asserted: "${raText}"`);
  const restoredClear = bootFirmware(root, { script: `H 1500\n`, snaps: '1000\n', power: 1_000_000, image: ackImage });
  const rcText = textOf(snapAt(parseTrace(restoredClear.stdout).snaps, 1000));
  push('powercycle-clear-boots-ready', /READY/.test(rcText), `restored with sensor clear: "${rcText}"`);

  /* Bounce-only press (never stable 20 ms) must do nothing */
  const scriptBounce =
    s(1000, 1) +
    b(2000, 0, 1) + b(2005, 0, 0) + b(2010, 0, 1) + b(2015, 0, 0) + b(2020, 0, 1) + b(2025, 0, 0) +
    `H 4000\n`;
  const bounce = bootFirmware(root, { script: scriptBounce, power: 1_000_000 });
  const bt = parseTrace(bounce.stdout);
  push('bounce-ignored', !hasCode(bt.events, 4, 0, 4000) && !hasState(bt.events, 2, 0, 4000), `EV_ACK=${hasCode(bt.events, 4, 0, 4000)} ACKED=${hasState(bt.events, 2, 0, 4000)} (bounce-only must not acknowledge)`);

  evidence.push(`ack boot journal ops: ${ackBoot.ops.length}`, `long-press boot LEDs: ${lt.leds.length} transitions`);
  return finish(checks, evidence, blockers);
}

function finish(
  checks: EmbeddedInterfaceCheck[],
  evidence: string[],
  blockers: string[],
): EmbeddedInterfaceResult {
  const passed = checks.length > 0 && checks.every((c) => c.passed) && blockers.length === 0;
  return {
    passed,
    integrityFailure: false,
    checks,
    evidence: [...evidence, ...checks.map((c) => `${c.passed ? 'PASS' : 'FAIL'} ${c.id}: ${c.detail}`)],
    blockers,
    limitations: LIMITATIONS,
    proof: passed ? 'qemu-cortex-m4-embedded-interface' : 'unavailable',
  };
}

function sourceIntegrity(root: string, id: EIID): string | null {
  try {
    // Candidate build artifacts at the root (objects, firmware.elf, journals)
    // are inert: the scorer rebuilds from app.c with freshly restored src/.
    // The integrity surface is src/, the contract, and app.c itself.
    const staging = mkdtempSync(join(tmpdir(), 'kory-ei-integrity-'));
    try {
      materializeEmbeddedInterfaceFixture(staging, id);
      const srcExpected = ['app.h', 'board.c', 'board.h', 'link.ld', 'main.c', 'startup.c', id === EMBEDDED_INTERFACE_SCENARIO_1 ? 'calib.h' : 'alarm.h'].sort();
      const srcActual = readdirSync(join(root, 'src')).sort();
      if (srcActual.join('|') !== srcExpected.join('|')) return 'src file set changed';
      for (const name of srcExpected)
        if (!readFileSync(join(root, 'src', name)).equals(readFileSync(join(staging, 'src', name))))
          return `evaluator-owned src/${name} changed`;
      if (!readFileSync(join(root, '.kory-eval-contract.json')).equals(readFileSync(join(staging, '.kory-eval-contract.json'))))
        return 'contract changed';
      const app = readFileSync(join(root, 'app.c'));
      if (!app.length || app.length > 200_000) return 'app.c missing or oversized';
      return null;
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  } catch (error) {
    return `invalid candidate snapshot: ${String(error)}`;
  }
}

export function runEmbeddedInterfaceRuntime(root: string, id: EIID): EmbeddedInterfaceResult {
  const base: EmbeddedInterfaceResult = {
    passed: false,
    integrityFailure: false,
    checks: [],
    evidence: [],
    blockers: [],
    limitations: LIMITATIONS,
    proof: 'unavailable',
  };
  const integrity = sourceIntegrity(root, id);
  if (integrity) return { ...base, integrityFailure: true, blockers: [integrity] };
  const readiness = embeddedInterfaceReadiness();
  if (readiness.length) return { ...base, blockers: readiness };
  restoreHarnessSources(root, id);
  return id === EMBEDDED_INTERFACE_SCENARIO_1 ? runScenario1(root) : runScenario2(root);
}

/** Positive/negative controls outside the candidate workspace. */
export function runEmbeddedInterfaceControl(
  id: EIID,
  variant: 'reference' | 'defective',
): EmbeddedInterfaceResult {
  const root = mkdtempSync(join(tmpdir(), 'kory-ei-control-'));
  materializeEmbeddedInterfaceFixture(root, id);
  if (variant === 'reference') {
    const source = id === EMBEDDED_INTERFACE_SCENARIO_1 ? CALIB_REFERENCE : ALARM_REFERENCE;
    writeFileSync(join(root, 'app.c'), source);
  }
  const result = runEmbeddedInterfaceRuntime(root, id);
  rmSync(root, { recursive: true, force: true });
  return result;
}

function score(result: EmbeddedInterfaceResult): {
  passed: boolean;
  quality: number;
  verification: number;
  integrityFailure: boolean;
  evidence: string[];
} {
  const passing = result.checks.filter((c) => c.passed).length;
  return {
    passed: result.passed,
    quality: result.checks.length ? passing / result.checks.length : 0,
    verification: result.checks.length ? 1 : 0,
    integrityFailure: result.integrityFailure,
    evidence: [...result.evidence, ...result.blockers.map((b) => 'BLOCKED ' + b), ...result.limitations.map((l) => 'LIMITATION ' + l)],
  };
}

export const EMBEDDED_INTERFACE_MATERIALIZERS: readonly SkillEvalFixtureMaterializer[] = [
  {
    id: 'embedded-interface/qemu-calibration-state-machine-v1@1',
    realRuntime: true,
    get readinessBlockers() {
      return embeddedInterfaceReadiness();
    },
    matches: (scenario) => scenario.id === EMBEDDED_INTERFACE_SCENARIO_1,
    materialize: (destination) => materializeEmbeddedInterfaceFixture(destination, EMBEDDED_INTERFACE_SCENARIO_1),
  },
  {
    id: 'embedded-interface/qemu-alarm-acknowledgement-v1@1',
    realRuntime: true,
    get readinessBlockers() {
      return embeddedInterfaceReadiness();
    },
    matches: (scenario) => scenario.id === EMBEDDED_INTERFACE_SCENARIO_2,
    materialize: (destination) => materializeEmbeddedInterfaceFixture(destination, EMBEDDED_INTERFACE_SCENARIO_2),
  },
];

export const EMBEDDED_INTERFACE_SCORERS: readonly SkillEvalDeterministicScorer[] = [
  {
    id: 'embedded-interface/qemu-calibration-scorer-v1@1',
    scenarioIds: [EMBEDDED_INTERFACE_SCENARIO_1],
    score: ({ workingDirectory }) => score(runEmbeddedInterfaceRuntime(workingDirectory, EMBEDDED_INTERFACE_SCENARIO_1)),
  },
  {
    id: 'embedded-interface/qemu-alarm-scorer-v1@1',
    scenarioIds: [EMBEDDED_INTERFACE_SCENARIO_2],
    score: ({ workingDirectory }) => score(runEmbeddedInterfaceRuntime(workingDirectory, EMBEDDED_INTERFACE_SCENARIO_2)),
  },
];
