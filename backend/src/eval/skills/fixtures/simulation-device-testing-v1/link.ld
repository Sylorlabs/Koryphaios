_estack = 0x20020000;
MEMORY { FLASH (rx) : ORIGIN = 0x08000000, LENGTH = 0x200000
         RAM (rwx) : ORIGIN = 0x20000000, LENGTH = 0x20000 }
SECTIONS { .isr_vector : { KEEP(*(.isr_vector)) } > FLASH
 .text : { *(.text*) *(.rodata*) } > FLASH
 .data : { _sdata = .; *(.data*) _edata = .; } > RAM AT> FLASH
 .bss : { _sbss = .; *(.bss*) *(COMMON) _ebss = .; } > RAM }
