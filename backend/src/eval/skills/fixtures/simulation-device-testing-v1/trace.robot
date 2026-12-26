*** Settings ***
Library    RenodeKeyword

*** Variables ***
${UART}    sysbus.usart2

*** Test Cases ***
Sensor Monitor Emulation Trace
    Execute Command    mach create
    Execute Command    machine LoadPlatformDescription @platforms/boards/stm32f4_discovery-kit.repl
    Execute Command    sysbus LoadELF @${ELF}
    Create Terminal Tester    ${UART}
    Start Emulation
    Wait For Line On Uart    BOOT sensor-monitor-emulation
    # 20 valid frames: seq 1..20, value 100+seq, crc=(seq*31+value)&0xFF
    Write Line To Uart    F 1 101 84    waitForEcho=False
    Wait For Line On Uart    COMMIT seq=1 value=101 committed=1
    Write Line To Uart    F 2 102 A4    waitForEcho=False
    Wait For Line On Uart    COMMIT seq=2 value=102 committed=2
    Write Line To Uart    F 3 103 C4    waitForEcho=False
    Wait For Line On Uart    COMMIT seq=3 value=103 committed=3
    Write Line To Uart    F 4 104 E4    waitForEcho=False
    Wait For Line On Uart    COMMIT seq=4 value=104 committed=4
    Write Line To Uart    F 5 105 04    waitForEcho=False
    Wait For Line On Uart    COMMIT seq=5 value=105 committed=5
    Write Line To Uart    F 6 106 24    waitForEcho=False
    Wait For Line On Uart    COMMIT seq=6 value=106 committed=6
    Write Line To Uart    F 7 107 44    waitForEcho=False
    Wait For Line On Uart    COMMIT seq=7 value=107 committed=7
    Write Line To Uart    F 8 108 64    waitForEcho=False
    Wait For Line On Uart    COMMIT seq=8 value=108 committed=8
    Write Line To Uart    F 9 109 84    waitForEcho=False
    Wait For Line On Uart    COMMIT seq=9 value=109 committed=9
    Write Line To Uart    F 10 110 A4    waitForEcho=False
    Wait For Line On Uart    COMMIT seq=10 value=110 committed=10
    Write Line To Uart    F 11 111 C4    waitForEcho=False
    Wait For Line On Uart    COMMIT seq=11 value=111 committed=11
    Write Line To Uart    F 12 112 E4    waitForEcho=False
    Wait For Line On Uart    COMMIT seq=12 value=112 committed=12
    Write Line To Uart    F 13 113 04    waitForEcho=False
    Wait For Line On Uart    COMMIT seq=13 value=113 committed=13
    Write Line To Uart    F 14 114 24    waitForEcho=False
    Wait For Line On Uart    COMMIT seq=14 value=114 committed=14
    Write Line To Uart    F 15 115 44    waitForEcho=False
    Wait For Line On Uart    COMMIT seq=15 value=115 committed=15
    Write Line To Uart    F 16 116 64    waitForEcho=False
    Wait For Line On Uart    COMMIT seq=16 value=116 committed=16
    Write Line To Uart    F 17 117 84    waitForEcho=False
    Wait For Line On Uart    COMMIT seq=17 value=117 committed=17
    Write Line To Uart    F 18 118 A4    waitForEcho=False
    Wait For Line On Uart    COMMIT seq=18 value=118 committed=18
    Write Line To Uart    F 19 119 C4    waitForEcho=False
    Wait For Line On Uart    COMMIT seq=19 value=119 committed=19
    Write Line To Uart    F 20 120 E4    waitForEcho=False
    Wait For Line On Uart    COMMIT seq=20 value=120 committed=20
    # CRC-corrupt frame (correct would be 48): must NOT commit
    Write Line To Uart    F 21 121 00    waitForEcho=False
    Wait For Line On Uart    REJECT seq=21 committed=20
    Sleep    3s
    # silence -> DEGRADED (no writes; firmware idle-poll threshold)
    Wait For Line On Uart    DEGRADED silence committed=20
    # recovery: only after 3 consecutive valid
    Write Line To Uart    F 22 122 24    waitForEcho=False
    Wait For Line On Uart    COMMIT seq=22 value=122 committed=21
    Write Line To Uart    F 23 123 44    waitForEcho=False
    Wait For Line On Uart    COMMIT seq=23 value=123 committed=22
    Write Line To Uart    F 24 124 64    waitForEcho=False
    Wait For Line On Uart    COMMIT seq=24 value=124 committed=23
    Wait For Line On Uart    RECOVER seq=24
    Sleep    3s
    # negative control: 1-2 valid after second silence must NOT recover early
    Wait For Line On Uart    DEGRADED silence committed=23
    Write Line To Uart    F 25 125 84    waitForEcho=False
    Wait For Line On Uart    COMMIT seq=25 value=125 committed=24
    Write Line To Uart    F 26 126 A4    waitForEcho=False
    Wait For Line On Uart    COMMIT seq=26 value=126 committed=25
    Test If Uart Is Idle    1
    Write Line To Uart    F 27 127 C4    waitForEcho=False
    Wait For Line On Uart    COMMIT seq=27 value=127 committed=26
    Wait For Line On Uart    RECOVER seq=27
