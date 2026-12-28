/**
 * HKK SFC WRITER プロトコル & Web Serial 通信モジュール
 * C# 版 ComPort.cs / MainForm.cs と同一のコマンド体系・7bitエンコードを使用。
 */
(function (global) {
  "use strict";

  const VID = 0x01;

  const CMD = {
    RESET: 0xf0,
    SRAM_READ: 0xf1,
    // ROM_READ: 0xf2,
    SRAM_WRITE: 0xf3,
    ROM_WRITE: 0xf4,
    SET_SRAM_ADDR: 0xf5,
    SRAM_VERIFY: 0xf6,
    ROM_VERIFY: 0xf7,
    SRAM_CRC32: 0xf8,
    ROM_CRC32: 0xf9,
    SET_ROM_ADDR: 0xfa,
    BLOCK_ERASE: 0xfb,
    CHIP_ERASE: 0xfc,
    CHECK_POWER: 0xfd,
    WRITE_TEST_DATA: 0xfe,
    VERSION: 0xff,
  };

  const RESULT = {
    POWER_OFF: 0x88,
    POWER_ON: 0x99,
    OK: 0xaa,
    RUNNING: 0xcc,
    ERR: 0xee,
  };

  const SRAM_START_ADDR = 0x306000;
  const ROM_START_ADDR = 0xc00000;
  const MAX_ROM_SIZE = 2 * 1024 * 1024; // 2MB
  const MAX_SRAM_SIZE = 128 * 1024; // 128KB
  const SRAM_SAVE_SIZE = 128 * 1024; // 1Mbit (128KB)
  const SRAM_CHUNK_SIZE = 8192;
  const ROM_CHUNK_SIZE = 16384;
  const ERASE_BLOCK_SIZE = 0x10000; // 64KB / block
  const BAUD_RATE = 2000000;
  const SERIAL_BUFFER_SIZE = 65536;
  const TIMEOUT_MS = 10000;
  const BUFFER_MASK = 0xffff;

  function nowMs() {
    return typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : Date.now();
  }

  function formatElapsed(ms) {
    return `${(ms / 1000).toFixed(2)}秒`;
  }

  const SEQ_CMD = {
    NONE: "_NONE",
    RESET: "_RESET",
    SRAM_READ: "_SRAM_READ",
    SRAM_WRITE: "_SRAM_WRITE",
    ROM_WRITE: "_ROM_WRITE",
    SRAM_VERIFY: "_SRAM_VERIFY",
    ROM_VERIFY: "_ROM_VERIFY",
    SRAM_CRC32: "_SRAM_CRC32",
    ROM_CRC32: "_ROM_CRC32",
    SET_SRAM_ADDR: "_SET_SRAM_ADDR",
    SET_ROM_ADDR: "_SET_ROM_ADDR",
    BLOCK_ERASE: "_BLOCK_ERASE",
    CHIP_ERASE: "_CHIP_ERASE",
    CHECK_POWER: "_CHECK_POWER",
    WRITE_TEST_DATA: "_WRITE_TEST_DATA",
    VERSION: "_VERSION",

    // シーケンス操作用
    READER_SEEK_TOP: "_READER_SEEK_TOP",
    SHOW_SRAM_WRITE: "_SHOW_SRAM_WRITE",
    SHOW_ROM_WRITE: "_SHOW_ROM_WRITE",
    SHOW_VERIFY: "_SHOW_VERIFY",
    SHOW_SAVE: "_SHOW_SAVE",
    SHOW_BLOCK_ERASING: "_SHOW_BLOCK_ERASING",
    START_BLOCK_ERASE: "_START_BLOCK_ERASE",
    END_PHASE: "_END_PHASE",
    START_SRAM_WRITE: "_START_SRAM_WRITE",
    START_ROM_WRITE: "_START_ROM_WRITE",
    START_VERIFY: "_START_VERIFY",
    START_VERIFY_CRC32: "_START_VERIFY_CRC32",
    START_SAVE: "_START_SAVE",
  };

  function getCmdName(cmd) {
    switch (cmd) {
      case CMD.RESET:
        return "リセット";
      case CMD.SRAM_READ:
        return "SRAM読み込み";
      case CMD.SRAM_WRITE:
        return "SRAM書き込み";
      case CMD.ROM_WRITE:
        return "ROM書き込み";
      case CMD.SRAM_VERIFY:
        return "SRAMベリファイ";
      case CMD.ROM_VERIFY:
        return "ROMベリファイ";
      case CMD.SRAM_CRC32:
        return "SRAMベリファイ(CRC32)";
      case CMD.ROM_CRC32:
        return "ROMベリファイ(CRC32)";
      case CMD.SET_SRAM_ADDR:
        return "SRAMアドレス設定";
      case CMD.SET_ROM_ADDR:
        return "ROMアドレス設定";
      case CMD.BLOCK_ERASE:
        return "ROMブロック消去";
      case CMD.CHIP_ERASE:
        return "ROM全消去";
      case CMD.WRITE_TEST_DATA:
        return "データ書き込み";
      case CMD.VERSION:
        return "バージョン確認";
      default:
        return "";
    }
  }

  function formatHex(num, digits) {
    return (num >>> 0).toString(16).toUpperCase().padStart(digits, "0");
  }

  function calcExDataBlockCount(exDataCount) {
    return 1 + Math.floor((exDataCount - 1) / 7);
  }

  function calcExDataCount(buf, startIndex, dataCount) {
    let exDataCount = 0;
    for (let i = 0; i < dataCount; i++) {
      exDataCount <<= 7;
      exDataCount += buf[(startIndex + i) & BUFFER_MASK];
    }
    return exDataCount + 1; // 0-16383 -> 1-16384
  }

  function encodeAddr(addr) {
    let a = addr >>> 0;
    let flg = 0;

    const AA = a & 0x7f;
    flg |= a & 0x80;
    flg >>>= 1;
    a >>>= 8;

    const BB = a & 0x7f;
    flg |= a & 0x80;
    flg >>>= 1;
    a >>>= 8;

    const CC = a & 0x7f;
    flg |= a & 0x80;
    flg >>>= 1;

    return [flg, CC, BB, AA];
  }

  const CRC32_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let j = 0; j < 8; j++) {
        c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
      }
      table[i] = c;
    }
    return table;
  })();

  function calcCrc32(bytes) {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      crc = (CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8)) >>> 0;
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function decodeUInt32Bytes(flgIn, b3In, b2In, b1In, b0In) {
    let flg = flgIn & 0xff;
    let b3 = b3In & 0xff;
    let b2 = b2In & 0xff;
    let b1 = b1In & 0xff;
    let b0 = b0In & 0xff;

    flg = (flg << 1) & 0xff;
    b3 |= flg & 0x80;
    flg = (flg << 1) & 0xff;
    b2 |= flg & 0x80;
    flg = (flg << 1) & 0xff;
    b1 |= flg & 0x80;
    flg = (flg << 1) & 0xff;
    b0 |= flg & 0x80;

    return (((b3 << 24) | (b2 << 16) | (b1 << 8) | b0) >>> 0);
  }

  function decodeAddrBytes(flgIn, ccIn, bbIn, aaIn) {
    let flg = flgIn & 0xff;
    let cc = ccIn & 0xff;
    let bb = bbIn & 0xff;
    let aa = aaIn & 0xff;

    flg = (flg << 1) & 0xff;
    cc |= flg & 0x80;
    flg = (flg << 1) & 0xff;
    bb |= flg & 0x80;
    flg = (flg << 1) & 0xff;
    aa |= flg & 0x80;

    return ((cc << 16) + (bb << 8) + aa) >>> 0;
  }

  /**
   * 7バイト毎にMSBフラグバイトを前置するエンコード。
   * 最終ブロックが7バイト未満でも8バイト境界まで0パディングして返す（C# SendExData準拠）。
   */
  function encode7BitData(srcBytes, count) {
    const blockCount = calcExDataBlockCount(count);
    const out = new Uint8Array(blockCount * 8);

    let outIndex = 0;
    let srcIndex = 0;

    for (let block = 0; block < blockCount; block++) {
      let flg = 0;
      for (let n = 7; n >= 0; n--) {
        if (count <= srcIndex + n) {
          continue;
        }
        flg |= srcBytes[srcIndex + n] & 0x80;
        flg >>>= 1;
      }

      out[outIndex++] = flg;

      for (let n = 0; n < 7; n++) {
        if (count <= srcIndex) {
          break;
        }
        out[outIndex++] = srcBytes[srcIndex++] & 0x7f;
      }
    }

    return out;
  }

  /**
   * encode7BitData の逆変換。
   */
  function decode7BitData(readByteFn, exDataCount, destBytes) {
    const blockCount = calcExDataBlockCount(exDataCount);
    let index = 0;
    for (let i = 0; i < blockCount; i++) {
      let flg = readByteFn() & 0xff;
      for (let n = 0; n < 7; n++) {
        let data = readByteFn() & 0xff;
        if (exDataCount <= index) {
          continue;
        }
        flg = (flg << 1) & 0xff;
        data |= flg & 0x80;
        destBytes[index] = data;
        index++;
      }
    }
    return index;
  }

  /**
   * SRAM/ROM チャンクの期待開始・終了アドレスを計算。
   */
  function calcChunkAddrRange(fileOffset, readerIndex, chunkCount, isSram) {
    if (isSram) {
      const startBlock = Math.floor(readerIndex / 0x2000);
      const endBlock = Math.floor((readerIndex + chunkCount - 1) / 0x2000);
      return {
        startAddr: (fileOffset + startBlock * 0x010000 + (readerIndex % 0x2000)) >>> 0,
        endAddr: (fileOffset + endBlock * 0x010000 + ((readerIndex + chunkCount - 1) % 0x2000)) >>> 0,
      };
    }
    const startAddr = (fileOffset + readerIndex) >>> 0;
    return {
      startAddr,
      endAddr: (startAddr + chunkCount - 1) >>> 0,
    };
  }

  function formatPortLabel(port, index) {
    if (!port || typeof port.getInfo !== "function") {
      return `シリアルポート #${index + 1}`;
    }
    const info = port.getInfo() || {};
    const hasVid = typeof info.usbVendorId === "number";
    const hasPid = typeof info.usbProductId === "number";
    if (hasVid && hasPid) {
      const vidHex = formatHex(info.usbVendorId, 4);
      const pidHex = formatHex(info.usbProductId, 4);
      if (info.usbVendorId === 0x2e8a) {
        return `Pico USB Serial (VID:${vidHex} PID:${pidHex})`;
      }
      return `USB Serial (VID:${vidHex} PID:${pidHex})`;
    }
    return `シリアルポート #${index + 1}`;
  }

  class SfcWriterClient {
    constructor(callbacks) {
      this.cb = callbacks || {};

      this.port = null;
      this.reader = null;
      this.writer = null;
      this.readLoopPromise = null;
      this.isOpenFlag = false;
      this.isClosing = false;
      this.sendChain = Promise.resolve();

      // 受信リングバッファ（UInt16相当 65536バイト）
      this.resultData = new Uint8Array(65536);
      this.resultReadIndex = 0;
      this.resultWriteIndex = 0;
      this.resultBytes = new Uint8Array(65536);

      // 実行中状態
      this.currentCmd = 0;
      this.timeoutTimer = null;
      this.seqList = [];
      this.seqIndex = 0;
      this.isBusy = false;
      this.versionVerified = false;

      // ファイル / アドレス状態
      this.sourceBytes = null;
      this.sourcePos = 0;
      this.fileBytes = new Uint8Array(ROM_CHUNK_SIZE);
      this.fileReadCount = 0;
      this.fileSize = 0;
      this.fileOffset = 0;
      this.startAddr = 0;
      this.endAddr = 0;

      // SRAM保存用バッファ
      this.sramSaveBuffer = null;
      this.sramSaveOffset = 0;
      this.pendingOperation = null; // "writeRom" | "writeSram" | "readSram" | "handshake" | null

      // 所要時間計測用
      this.opStartTime = null;
      this.eraseStartTime = null;
      this.eraseBlockCount = 0;
      this.expectedCrc32 = 0;
      this.phaseName = "";
      this.phaseStartTime = null;
    }

    beginPhase(name) {
      this.phaseName = name;
      this.phaseStartTime = nowMs();
    }

    endPhase() {
      if (this.phaseName && this.phaseStartTime !== null) {
        const elapsed = formatElapsed(nowMs() - this.phaseStartTime);
        this.log(`${this.phaseName}: DONE (${elapsed})`);
      }
      this.phaseName = "";
      this.phaseStartTime = null;
    }

    log(text, isError = false, isInfo = false, replaceLast = false) {
      if (this.cb.onLog) this.cb.onLog(text, isError, isInfo, replaceLast);
    }

    putStatus(text, isRenew = false) {
      if (this.cb.onStatus) this.cb.onStatus(text, isRenew);
    }

    setProgress(percent, marquee = false) {
      if (this.cb.onProgress) this.cb.onProgress(percent, marquee);
    }

    setBusy(busy) {
      this.isBusy = busy;
      if (this.cb.onBusyChange) this.cb.onBusyChange(busy);
    }

    async open(port, portLabel) {
      if (this.isOpenFlag) {
        await this.close();
      }

      this.port = port;
      this.isClosing = false;
      this.versionVerified = false;
      this.resultReadIndex = 0;
      this.resultWriteIndex = 0;
      this.currentCmd = 0;

      try {
        await this.port.open({
          baudRate: BAUD_RATE,
          dataBits: 8,
          stopBits: 1,
          parity: "none",
          flowControl: "none",
          bufferSize: SERIAL_BUFFER_SIZE,
        });

        // Arduino/Pico CDC用 DTR=true, RTS=false（未対応デバイスは無視）
        if (typeof this.port.setSignals === "function") {
          try {
            await this.port.setSignals({ dataTerminalReady: true, requestToSend: false });
          } catch (_) {
            // 一部OS/ドライバでは無視
          }
        }

        if (!this.port.readable || !this.port.writable) {
          throw new Error("シリアルポートの入出力ストリームを取得できませんでした。");
        }

        this.writer = this.port.writable.getWriter();
        this.isOpenFlag = true;
        this.startReadLoop();

        this.log("");
        this.log(`${portLabel} に接続しました。`, false, true);

        // バージョン確認 -> 電源確認
        this.pendingOperation = "handshake";
        this.clearSeqCmd();
        this.addSeqCmd(SEQ_CMD.VERSION);
        this.addSeqCmd(SEQ_CMD.CHECK_POWER);
        this.runSeqCmd();
        return true;
      } catch (err) {
        await this.forceCleanup();
        throw err;
      }
    }

    startReadLoop() {
      const port = this.port;
      this.readLoopPromise = (async () => {
        try {
          while (port && port.readable && !this.isClosing) {
            const reader = port.readable.getReader();
            this.reader = reader;
            try {
              while (!this.isClosing) {
                const { value, done } = await reader.read();
                if (done) {
                  break;
                }
                if (value && value.length > 0) {
                  this.setResult(value, value.length);
                }
              }
            } finally {
              try {
                reader.releaseLock();
              } catch (_) {
                // ignore
              }
              if (this.reader === reader) {
                this.reader = null;
              }
            }
            if (!this.isClosing) {
              break;
            }
          }
        } catch (err) {
          if (!this.isClosing) {
            this.handleUnexpectedDisconnect(err);
          }
        }
      })();
    }

    handleUnexpectedDisconnect(_err) {
      if (!this.isOpenFlag && !this.port) return;
      const interruptedCmd = this.currentCmd;
      this.isClosing = true;
      this.isOpenFlag = false;
      this.versionVerified = false;
      this.forceCleanup().finally(() => {
        this.log("エラー: 通信ポートが切断されました。", true);
        this.showStopMsg(interruptedCmd);
        this.log("通信ポートに接続して下さい。", true);
        this.stopAll(false);
        if (this.cb.onDisconnected) this.cb.onDisconnected(true);
      });
    }

    async close(silent = false) {
      this.isClosing = true;
      this.clearTimeoutTimer();
      this.clearSeqCmd();
      this.useResultData();
      this.versionVerified = false;
      this.pendingOperation = null;
      this.setBusy(false);
      this.setProgress(0, false);

      await this.forceCleanup();

      if (!silent) {
        this.log("");
        this.log("切断しました。");
      }
      if (this.cb.onDisconnected) this.cb.onDisconnected(false);
    }

    async forceCleanup() {
      this.isOpenFlag = false;
      const reader = this.reader;
      this.reader = null;
      if (reader) {
        try {
          await reader.cancel();
        } catch (_) {
          // ignore
        }
      }

      if (this.readLoopPromise) {
        try {
          await this.readLoopPromise;
        } catch (_) {
          // ignore
        }
        this.readLoopPromise = null;
      }

      const writer = this.writer;
      this.writer = null;
      if (writer) {
        try {
          writer.releaseLock();
        } catch (_) {
          // ignore
        }
      }

      const port = this.port;
      this.port = null;
      if (port) {
        try {
          await port.close();
        } catch (_) {
          // ignore
        }
      }
      this.isClosing = false;
    }

    isOpen() {
      return this.isOpenFlag;
    }

    sendData(bytes) {
      if (!this.isOpenFlag || !this.writer) return;
      const payload = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      this.sendChain = this.sendChain
        .then(async () => {
          if (!this.isOpenFlag || !this.writer) return;
          await this.writer.write(payload);
        })
        .catch((err) => {
          if (!this.isClosing) {
            this.handleUnexpectedDisconnect(err);
          }
        });
    }

    startTimeoutTimer() {
      this.clearTimeoutTimer();
      this.timeoutTimer = setTimeout(() => {
        this.onTimeout();
      }, TIMEOUT_MS);
    }

    clearTimeoutTimer() {
      if (this.timeoutTimer !== null) {
        clearTimeout(this.timeoutTimer);
        this.timeoutTimer = null;
      }
    }

    onTimeout() {
      this.timeoutTimer = null;
      this.showStopMsg(this.currentCmd);
      this.log("通信エラー: 通信ポートの応答がありません。", true);
      this.log("接続先を確認して下さい。", true);
      this.stopAll(false);
    }

    clearSeqCmd() {
      this.seqIndex = 0;
      this.seqList = [];
    }

    addSeqCmd(cmd, num = 0) {
      this.seqList.push({ cmd, num });
    }

    getSeqCmd() {
      if (this.seqIndex < 0 || this.seqList.length <= this.seqIndex) {
        return { cmd: SEQ_CMD.NONE, num: 0 };
      }
      return this.seqList[this.seqIndex];
    }

    sendCmdOne(cmd) {
      this.currentCmd = cmd;
      this.sendData(new Uint8Array([cmd, 0, RESULT.OK]));
      this.startTimeoutTimer();
    }

    sendReset() {
      this.sendCmdOne(CMD.RESET);
    }

    sendChipErase() {
      this.eraseStartTime = nowMs();
      this.log("CHIP ERASE: START");
      this.putStatus("CHIP ERASE ", true);
      this.sendCmdOne(CMD.CHIP_ERASE);
    }

    sendCheckPower() {
      this.sendCmdOne(CMD.CHECK_POWER);
    }

    sendWriteTestData() {
      this.log("WRITE TEST DATA ");
      this.sendCmdOne(CMD.WRITE_TEST_DATA);
    }

    sendVersionCheck() {
      this.sendCmdOne(CMD.VERSION);
    }

    sendBlockErase(blockNo) {
      this.currentCmd = CMD.BLOCK_ERASE;
      this.sendData(new Uint8Array([CMD.BLOCK_ERASE, 1, blockNo & 0xff, RESULT.OK]));
      this.startTimeoutTimer();
    }

    sendSetAddr(cmd) {
      const [flg, cc, bb, aa] = encodeAddr(this.fileOffset);
      this.currentCmd = cmd;
      this.sendData(new Uint8Array([cmd, 4, flg, cc, bb, aa, RESULT.OK]));
      this.startTimeoutTimer();
    }

    sendSetSramAddr(addr) {
      this.fileOffset = addr >>> 0;
      this.sendSetAddr(CMD.SET_SRAM_ADDR);
    }

    sendSetRomAddr(addr) {
      this.fileOffset = addr >>> 0;
      this.sendSetAddr(CMD.SET_ROM_ADDR);
    }

    sendCrc32Verify(cmd) {
      this.expectedCrc32 = this.sourceBytes ? calcCrc32(this.sourceBytes) : 0;
      const [flg, s2, s1, s0] = encodeAddr(this.fileSize);
      this.currentCmd = cmd;
      this.sendData(new Uint8Array([cmd, 4, flg, s2, s1, s0, RESULT.OK]));
      this.startTimeoutTimer();
    }

    readFileBytes(readSize, isSram) {
      if (!this.sourceBytes) return false;
      const readerIndex = this.sourcePos;
      const remaining = this.sourceBytes.length - readerIndex;
      if (remaining <= 0) return false;

      const count = Math.min(readSize, remaining);
      this.fileBytes.set(this.sourceBytes.subarray(readerIndex, readerIndex + count), 0);
      this.sourcePos += count;
      this.fileReadCount = count;

      const range = calcChunkAddrRange(this.fileOffset, readerIndex, count, isSram);
      this.startAddr = range.startAddr;
      this.endAddr = range.endAddr;
      return true;
    }

    setStartEndAddress(readSize, readIndex) {
      this.fileReadCount = readSize;
      const range = calcChunkAddrRange(this.fileOffset, readIndex, readSize, true);
      this.startAddr = range.startAddr;
      this.endAddr = range.endAddr;
    }

    sendReadData(cmd) {
      this.currentCmd = cmd;
      const mm = (this.fileReadCount - 1) >>> 7;
      const nn = (this.fileReadCount - 1) & 0x7f;
      this.sendData(new Uint8Array([cmd, 0xb2, mm, nn, RESULT.OK]));
      this.startTimeoutTimer();
    }

    sendSramRead(cmd, readIndex) {
      if (cmd === CMD.SRAM_VERIFY) {
        if (!this.readFileBytes(SRAM_CHUNK_SIZE, true)) {
          this.runSeqCmd();
          return;
        }
      } else {
        this.setStartEndAddress(SRAM_CHUNK_SIZE, readIndex);
      }
      this.sendReadData(cmd);
    }

    sendRomRead(cmd) {
      if (!this.readFileBytes(ROM_CHUNK_SIZE, false)) {
        this.runSeqCmd();
        return;
      }
      this.sendReadData(cmd);
    }

    sendExData(cmd, readSize) {
      if (!this.readFileBytes(readSize, cmd === CMD.SRAM_WRITE)) {
        this.runSeqCmd();
        return;
      }

      this.currentCmd = cmd;
      const mm = (this.fileReadCount - 1) >>> 7;
      const nn = (this.fileReadCount - 1) & 0x7f;
      const encoded = encode7BitData(this.fileBytes, this.fileReadCount);

      // ヘッダ(4) + 7bitエンコードデータ + OK(1) を1フレームに結合して送信
      const packet = new Uint8Array(4 + encoded.length + 1);
      packet[0] = cmd;
      packet[1] = 0xd2;
      packet[2] = mm;
      packet[3] = nn;
      packet.set(encoded, 4);
      packet[4 + encoded.length] = RESULT.OK;

      this.sendData(packet);
      this.startTimeoutTimer();
    }

    sendSramWrite() {
      this.sendExData(CMD.SRAM_WRITE, SRAM_CHUNK_SIZE);
    }

    sendRomWrite() {
      this.sendExData(CMD.ROM_WRITE, ROM_CHUNK_SIZE);
    }

    useResultData() {
      this.currentCmd = 0;
      this.resultReadIndex = this.resultWriteIndex;
    }

    getResultRecvCount() {
      let writeIdx = this.resultWriteIndex;
      if (writeIdx < this.resultReadIndex) {
        writeIdx += 65536;
      }
      return writeIdx - this.resultReadIndex;
    }

    readResultData() {
      const value = this.resultData[this.resultReadIndex];
      this.resultReadIndex = (this.resultReadIndex + 1) & BUFFER_MASK;
      return value;
    }

    setResult(recvData, len) {
      for (let i = 0; i < len; i++) {
        const data = recvData[i];
        let result = 0;

        switch (data) {
          case RESULT.POWER_OFF:
          case RESULT.POWER_ON:
          case RESULT.OK:
          case RESULT.RUNNING:
          case RESULT.ERR:
            result = data;
            break;
          default:
            break;
        }

        if (result === 0 && this.currentCmd !== 0) {
          this.resultData[this.resultWriteIndex] = data;
          this.resultWriteIndex = (this.resultWriteIndex + 1) & BUFFER_MASK;

          if (this.currentCmd === data) {
            this.startTimeoutTimer();
          }
        }

        if (result !== 0) {
          this.checkResult(result);
        }
      }
    }

    calcResultTotalCount(cmd) {
      switch (cmd) {
        case CMD.RESET:
        case CMD.SET_SRAM_ADDR:
        case CMD.SET_ROM_ADDR:
          return 1;

        case CMD.VERSION:
          return 2;

        case CMD.SRAM_CRC32:
        case CMD.ROM_CRC32:
          return 1 + 5; // cmd + 0dcba000 C3 C2 C1 C0

        case CMD.SRAM_READ:
        case CMD.SRAM_VERIFY:
        case CMD.ROM_VERIFY: {
          let count = 1 + 4 + 2; // cmd + addr(4) + Mm + Nn
          if (count <= this.getResultRecvCount()) {
            const mmIdx = (this.resultReadIndex + 5) & BUFFER_MASK;
            const nnIdx = (this.resultReadIndex + 6) & BUFFER_MASK;
            const dataCount = (this.resultData[mmIdx] << 7) + this.resultData[nnIdx] + 1;
            const encodeDataCount = calcExDataBlockCount(dataCount) * 8;
            count += encodeDataCount + 4; // encoded data + end addr(4)
          }
          return count;
        }

        case CMD.SRAM_WRITE:
        case CMD.ROM_WRITE:
        case CMD.BLOCK_ERASE:
        case CMD.CHIP_ERASE:
        case CMD.CHECK_POWER:
        case CMD.WRITE_TEST_DATA:
          return 1;

        default:
          return 0;
      }
    }

    showStopMsg(cmd) {
      if (cmd !== 0 && cmd !== CMD.CHECK_POWER) {
        this.log("");
        this.log(`${getCmdName(cmd)}: 中断しました。`, true);
      }
    }

    stopAll(clearStatus = true) {
      this.clearTimeoutTimer();
      this.useResultData();
      this.clearSeqCmd();
      this.pendingOperation = null;
      this.sourceBytes = null;
      this.sramSaveBuffer = null;
      this.opStartTime = null;
      this.eraseStartTime = null;
      this.eraseBlockCount = 0;
      this.expectedCrc32 = 0;
      this.phaseName = "";
      this.phaseStartTime = null;
      this.setBusy(false);
      this.setProgress(0, false);
      if (clearStatus) {
        this.putStatus("", true);
      }
    }

    addRunning() {
      if (this.currentCmd === CMD.SRAM_WRITE || this.currentCmd === CMD.ROM_WRITE) {
        return;
      }
      this.putStatus("*", false);
    }

    decodeAddrFromRing() {
      const flg = this.readResultData();
      const cc = this.readResultData();
      const bb = this.readResultData();
      const aa = this.readResultData();
      return decodeAddrBytes(flg, cc, bb, aa);
    }

    decodeUInt32FromRing() {
      const flg = this.readResultData();
      const b3 = this.readResultData();
      const b2 = this.readResultData();
      const b1 = this.readResultData();
      const b0 = this.readResultData();
      return decodeUInt32Bytes(flg, b3, b2, b1, b0);
    }

    checkResult(result) {
      // 常時受け付け
      if (result === RESULT.POWER_OFF) {
        this.log("");
        this.log("電源OFF: ボードの電源をONにして下さい。", true);
        const tempCmd = this.currentCmd;
        this.stopAll(false);
        this.currentCmd = tempCmd;
        return;
      }

      if (result === RESULT.POWER_ON) {
        this.showStopMsg(this.currentCmd);
        this.log("電源ON");
        this.stopAll(false);
        return;
      }

      if (this.currentCmd === 0) {
        this.useResultData();
        return;
      }

      if (result === RESULT.RUNNING) {
        this.startTimeoutTimer();
        this.addRunning();
        return;
      }

      if (result === RESULT.ERR) {
        this.showStopMsg(this.currentCmd);
        this.log("エラー: ボードの電源を入れ直して下さい。", true);
        this.stopAll(false);
        return;
      }

      // RESULT_OK の処理
      const recvCount = this.getResultRecvCount();
      const totalCount = this.calcResultTotalCount(this.currentCmd);

      if (recvCount !== totalCount) {
        this.showStopMsg(this.currentCmd);
        this.log("コマンドエラー(1): ボードの電源を入れ直して下さい。", true);
        this.stopAll(false);
        return;
      }

      const command = this.readResultData();
      if (command !== this.currentCmd) {
        this.showStopMsg(this.currentCmd);
        this.log("コマンドエラー(2): ボードの電源を入れ直して下さい。", true);
        this.stopAll(false);
        return;
      }

      this.clearTimeoutTimer();

      switch (this.currentCmd) {
        case CMD.RESET:
        case CMD.SET_SRAM_ADDR:
        case CMD.SET_ROM_ADDR:
        case CMD.BLOCK_ERASE:
        case CMD.CHIP_ERASE:
        case CMD.WRITE_TEST_DATA:
        case CMD.SRAM_WRITE:
        case CMD.ROM_WRITE:
          this.showResult(this.currentCmd);
          this.useResultData();
          break;

        case CMD.CHECK_POWER:
          this.useResultData();
          break;

        case CMD.SRAM_READ:
        case CMD.SRAM_VERIFY:
        case CMD.ROM_VERIFY: {
          const startAddr = this.decodeAddrFromRing();
          const exDataCount = calcExDataCount(this.resultData, this.resultReadIndex, 2);
          this.resultReadIndex = (this.resultReadIndex + 2) & BUFFER_MASK;
          decode7BitData(() => this.readResultData(), exDataCount, this.resultBytes);
          const endAddr = this.decodeAddrFromRing();

          if (this.startAddr !== startAddr || this.endAddr !== endAddr) {
            this.showStopMsg(this.currentCmd);
            this.log(`開始アドレス: $${formatHex(this.startAddr, 6)}`);
            this.log(`終了アドレス: $${formatHex(this.endAddr, 6)}`);
            this.log(`開始アドレス: $${formatHex(startAddr, 6)}`);
            this.log(`終了アドレス: $${formatHex(endAddr, 6)}`);
            this.log("アドレスエラー(1): ボードの電源を入れ直して下さい。", true);
            this.stopAll(false);
            return;
          }

          if (this.currentCmd === CMD.SRAM_VERIFY || this.currentCmd === CMD.ROM_VERIFY) {
            for (let i = 0; i < exDataCount; i++) {
              if (this.fileBytes[i] !== this.resultBytes[i]) {
                this.showStopMsg(this.currentCmd);
                this.log(
                  `INDEX: $${formatHex(i, 6)} FILE:${formatHex(this.fileBytes[i], 2)} READ:${formatHex(this.resultBytes[i], 2)} `
                );
                this.log("ベリファイエラー: ボードの電源を入れ直して下さい。", true);
                this.stopAll(false);
                return;
              }
            }
          } else if (this.currentCmd === CMD.SRAM_READ) {
            if (this.sramSaveBuffer) {
              const endOffset = this.sramSaveOffset + exDataCount;
              if (endOffset <= this.sramSaveBuffer.length) {
                this.sramSaveBuffer.set(this.resultBytes.subarray(0, exDataCount), this.sramSaveOffset);
                this.sramSaveOffset = endOffset;
              }
            }
          }

          this.useResultData();
          break;
        }

        case CMD.SRAM_CRC32:
        case CMD.ROM_CRC32: {
          const actualCrc32 = this.decodeUInt32FromRing();
          if (this.expectedCrc32 !== actualCrc32) {
            this.showStopMsg(this.currentCmd);
            this.log(`CRC32 FILE:${formatHex(this.expectedCrc32, 8)} READ:${formatHex(actualCrc32, 8)}`);
            this.log("ベリファイエラー: ボードの電源を入れ直して下さい。", true);
            this.stopAll(false);
            return;
          }
          this.useResultData();
          break;
        }

        case CMD.VERSION: {
          const vidNo = this.readResultData();
          this.useResultData();
          if (vidNo < VID) {
            this.log("HKK SFC WRITER");
            this.log(`ボード ver.${vidNo}`);
            this.log(`アプリ ver.${VID}`);
            this.log("バージョンエラー: ボードをバージョンアップして下さい。", true);
            this.close(false);
            return;
          }
          if (VID < vidNo) {
            this.log("HKK SFC WRITER");
            this.log(`ボード ver.${vidNo}`);
            this.log(`アプリ ver.${VID}`);
            this.log("バージョンエラー: アプリをバージョンアップして下さい。", true);
            this.close(false);
            return;
          }
          this.log(`HKK SFC WRITER ver.${vidNo}`);
          this.versionVerified = true;
          if (this.cb.onVersionVerified) this.cb.onVersionVerified(vidNo);
          break;
        }

        default:
          this.useResultData();
          break;
      }

      this.runSeqCmd();
    }

    showResult(cmd) {
      switch (cmd) {
        case CMD.RESET:
          this.log("BOARD RESET: DONE");
          break;
        case CMD.SET_SRAM_ADDR:
          this.log(`SRAM ADDR: $${formatHex(this.fileOffset, 6)}`);
          break;
        case CMD.SET_ROM_ADDR:
          this.log(`ROM ADDR: $${formatHex(this.fileOffset, 6)}`);
          break;
        case CMD.BLOCK_ERASE:
          if (this.phaseName !== "BLOCK ERASE") {
            this.log("BLOCK ERASE: DONE");
          }
          break;
        case CMD.CHIP_ERASE:
          if (this.eraseStartTime !== null) {
            this.log(`CHIP ERASE: DONE (${formatElapsed(nowMs() - this.eraseStartTime)})`);
            this.eraseStartTime = null;
          } else {
            this.log("CHIP ERASE: DONE");
          }
          break;
        case CMD.WRITE_TEST_DATA:
          this.log("WRITE TEST DATA: DONE");
          break;
        default:
          break;
      }
    }

    runSeqCmd() {
      if (this.seqList.length <= this.seqIndex) {
        this.clearSeqCmd();
        this.pendingOperation = null;
        return;
      }

      const { cmd, num } = this.getSeqCmd();
      this.seqIndex++;

      switch (cmd) {
        case SEQ_CMD.RESET:
          this.sendReset();
          break;
        case SEQ_CMD.SRAM_READ:
          this.sendSramRead(CMD.SRAM_READ, num);
          break;
        case SEQ_CMD.SRAM_WRITE:
          this.sendSramWrite();
          break;
        case SEQ_CMD.ROM_WRITE:
          this.sendRomWrite();
          break;
        case SEQ_CMD.SRAM_VERIFY:
          this.sendSramRead(CMD.SRAM_VERIFY, 0);
          break;
        case SEQ_CMD.ROM_VERIFY:
          this.sendRomRead(CMD.ROM_VERIFY);
          break;
        case SEQ_CMD.SRAM_CRC32:
          this.sendCrc32Verify(CMD.SRAM_CRC32);
          break;
        case SEQ_CMD.ROM_CRC32:
          this.sendCrc32Verify(CMD.ROM_CRC32);
          break;
        case SEQ_CMD.SET_SRAM_ADDR:
          this.sendSetSramAddr(num);
          break;
        case SEQ_CMD.SET_ROM_ADDR:
          this.sendSetRomAddr(num);
          break;
        case SEQ_CMD.BLOCK_ERASE:
          this.sendBlockErase(num);
          break;
        case SEQ_CMD.CHIP_ERASE:
          this.sendChipErase();
          break;
        case SEQ_CMD.CHECK_POWER:
          this.sendCheckPower();
          break;
        case SEQ_CMD.WRITE_TEST_DATA:
          this.sendWriteTestData();
          break;
        case SEQ_CMD.VERSION:
          this.sendVersionCheck();
          break;

        case SEQ_CMD.READER_SEEK_TOP:
          this.sourcePos = 0;
          this.runSeqCmd();
          break;

        case SEQ_CMD.SHOW_SRAM_WRITE:
          this.putStatus(`SRAM WRITE [${num} / ${this.fileSize}]`, true);
          this.setProgress(this.fileSize > 0 ? (num / this.fileSize) * 100 : 0, false);
          this.runSeqCmd();
          break;

        case SEQ_CMD.SHOW_ROM_WRITE:
          this.putStatus(`ROM WRITE [${num} / ${this.fileSize}]`, true);
          this.setProgress(this.fileSize > 0 ? (num / this.fileSize) * 100 : 0, false);
          this.runSeqCmd();
          break;

        case SEQ_CMD.SHOW_VERIFY:
          this.putStatus(`VERIFY [${num} / ${this.fileSize}]`, true);
          this.setProgress(this.fileSize > 0 ? (num / this.fileSize) * 100 : 0, false);
          this.runSeqCmd();
          break;

        case SEQ_CMD.SHOW_SAVE:
          this.putStatus(`SRAM SAVE [${num} / ${this.fileSize}]`, true);
          this.setProgress(this.fileSize > 0 ? (num / this.fileSize) * 100 : 0, false);
          this.runSeqCmd();
          break;

        case SEQ_CMD.SHOW_BLOCK_ERASING: {
          const text = `BLOCK ERASE [${num} / ${this.eraseBlockCount} blocks]`;
          this.log(text, false, false, true);
          this.setProgress(this.eraseBlockCount > 0 ? (num / this.eraseBlockCount) * 100 : 0, false);
          this.runSeqCmd();
          break;
        }

        case SEQ_CMD.START_BLOCK_ERASE:
          this.eraseBlockCount = num;
          this.beginPhase("BLOCK ERASE");
          this.log(`BLOCK ERASE: START [${num} blocks @ ${this.fileSize} bytes]`);
          this.log(`BLOCK ERASE [0 / ${this.eraseBlockCount} blocks]`);
          this.setProgress(0, false);
          this.runSeqCmd();
          break;

        case SEQ_CMD.END_PHASE:
          this.endPhase();
          this.runSeqCmd();
          break;

        case SEQ_CMD.START_SRAM_WRITE:
          this.beginPhase("SRAM WRITE");
          this.log(`SRAM WRITE: START [${this.fileSize} bytes]`);
          this.runSeqCmd();
          break;

        case SEQ_CMD.START_ROM_WRITE:
          this.beginPhase("ROM WRITE");
          this.log(`ROM WRITE: START [${this.fileSize} bytes]`);
          this.runSeqCmd();
          break;

        case SEQ_CMD.START_VERIFY:
          this.beginPhase("VERIFY");
          this.log(`VERIFY: START [${this.fileSize} bytes]`);
          this.runSeqCmd();
          break;

        case SEQ_CMD.START_VERIFY_CRC32:
          this.beginPhase("VERIFY");
          this.log("VERIFY: START [CRC32]");
          this.putStatus("VERIFY [CRC32] ", true);
          this.setProgress(0, true);
          this.runSeqCmd();
          break;

        case SEQ_CMD.START_SAVE:
          this.beginPhase("SRAM SAVE");
          this.log(`SRAM SAVE: START [${this.fileSize} bytes]`);
          this.runSeqCmd();
          break;

        case SEQ_CMD.NONE:
        default: {
          const completedOp = this.pendingOperation;
          const savedData =
            completedOp === "readSram" && this.sramSaveBuffer
              ? this.sramSaveBuffer.slice(0, this.sramSaveOffset)
              : null;

          this.endPhase();
          const totalText = this.opStartTime !== null ? ` (合計 ${formatElapsed(nowMs() - this.opStartTime)})` : "";
          this.clearSeqCmd();
          this.log(`----- 完了${totalText} -----`);
          this.stopAll(true);

          if (completedOp === "readSram" && savedData && this.cb.onSramReadComplete) {
            this.cb.onSramReadComplete(savedData);
          }
          break;
        }
      }
    }

    startWriteRom(bytes, fileName, verify = true, useChipErase = false) {
      if (!this.isOpenFlag || !this.versionVerified || this.isBusy) return;
      this.log("");
      this.log("----- ROM書き込み -----");

      if (!bytes || bytes.length <= 0) {
        this.log("ROMファイルを開けません。(fileSize = 0)", true);
        return;
      }

      if (bytes.length > MAX_ROM_SIZE) {
        this.log(`エラー: ROMサイズが最大(2MB / ${MAX_ROM_SIZE.toLocaleString()} bytes)を超えています。(${bytes.length.toLocaleString()} bytes)`, true);
        return;
      }

      this.sourceBytes = bytes;
      this.sourcePos = 0;
      this.fileSize = bytes.length;
      this.pendingOperation = "writeRom";
      this.opStartTime = nowMs();
      this.eraseStartTime = null;
      this.phaseName = "";
      this.phaseStartTime = null;
      this.log(`${fileName} [${this.fileSize} bytes]`);

      this.setBusy(true);
      this.setProgress(0, true);

      this.clearSeqCmd();
      this.addSeqCmd(SEQ_CMD.RESET);

      // 消去方式切り替え: ON=CHIP_ERASE / OFF=BLOCK_ERASE (64KB/block)
      if (useChipErase) {
        this.addSeqCmd(SEQ_CMD.CHIP_ERASE);
      } else {
        const eraseBlockCount = 1 + Math.floor((this.fileSize - 1) / ERASE_BLOCK_SIZE);
        this.addSeqCmd(SEQ_CMD.START_BLOCK_ERASE, eraseBlockCount);
        for (let i = 0; i < eraseBlockCount; i++) {
          this.addSeqCmd(SEQ_CMD.BLOCK_ERASE, i);
          this.addSeqCmd(SEQ_CMD.SHOW_BLOCK_ERASING, i + 1);
        }
        this.addSeqCmd(SEQ_CMD.END_PHASE);
      }

      // ROM書き込み
      this.addSeqCmd(SEQ_CMD.READER_SEEK_TOP);
      this.addSeqCmd(SEQ_CMD.SET_ROM_ADDR, ROM_START_ADDR);
      this.addSeqCmd(SEQ_CMD.START_ROM_WRITE);
      this.addSeqCmd(SEQ_CMD.SHOW_ROM_WRITE, 0);
      const blockCount = 1 + Math.floor((this.fileSize - 1) / ROM_CHUNK_SIZE);
      for (let i = 0; i < blockCount; i++) {
        this.addSeqCmd(SEQ_CMD.ROM_WRITE);
        this.addSeqCmd(SEQ_CMD.SHOW_ROM_WRITE, Math.min((i + 1) * ROM_CHUNK_SIZE, this.fileSize));
      }
      this.addSeqCmd(SEQ_CMD.END_PHASE);

      // ベリファイ
      if (verify) {
        this.log("VERIFY: CHECK ALL");
        this.addSeqCmd(SEQ_CMD.READER_SEEK_TOP);
        this.addSeqCmd(SEQ_CMD.SET_ROM_ADDR, ROM_START_ADDR);
        this.addSeqCmd(SEQ_CMD.START_VERIFY);
        this.addSeqCmd(SEQ_CMD.SHOW_VERIFY, 0);
        for (let i = 0; i < blockCount; i++) {
          this.addSeqCmd(SEQ_CMD.ROM_VERIFY);
          this.addSeqCmd(SEQ_CMD.SHOW_VERIFY, Math.min((i + 1) * ROM_CHUNK_SIZE, this.fileSize));
        }
      } else {
        this.log("VERIFY: CRC32");
        this.addSeqCmd(SEQ_CMD.SET_ROM_ADDR, ROM_START_ADDR);
        this.addSeqCmd(SEQ_CMD.START_VERIFY_CRC32);
        this.addSeqCmd(SEQ_CMD.ROM_CRC32);
      }

      this.addSeqCmd(SEQ_CMD.NONE);
      this.runSeqCmd();
    }

    startWriteSram(bytes, fileName) {
      if (!this.isOpenFlag || !this.versionVerified || this.isBusy) return;
      this.log("");
      this.log("----- SRAM書き込み -----");

      if (!bytes || bytes.length <= 0) {
        this.log("SRAMファイルを開けません。(fileSize = 0)", true);
        return;
      }

      if (bytes.length > MAX_SRAM_SIZE) {
        this.log(`エラー: SRAMサイズが最大(128KB / ${MAX_SRAM_SIZE.toLocaleString()} bytes)を超えています。(${bytes.length.toLocaleString()} bytes)`, true);
        return;
      }

      this.sourceBytes = bytes;
      this.sourcePos = 0;
      this.fileSize = bytes.length;
      this.pendingOperation = "writeSram";
      this.opStartTime = nowMs();
      this.eraseStartTime = null;
      this.phaseName = "";
      this.phaseStartTime = null;
      this.log(`${fileName} [${this.fileSize} bytes]`);

      this.setBusy(true);
      this.setProgress(0, true);

      this.clearSeqCmd();
      this.addSeqCmd(SEQ_CMD.RESET);

      // SRAM書き込み
      this.addSeqCmd(SEQ_CMD.READER_SEEK_TOP);
      this.addSeqCmd(SEQ_CMD.SET_SRAM_ADDR, SRAM_START_ADDR);
      this.addSeqCmd(SEQ_CMD.START_SRAM_WRITE);
      this.addSeqCmd(SEQ_CMD.SHOW_SRAM_WRITE, 0);
      const blockCount = 1 + Math.floor((this.fileSize - 1) / SRAM_CHUNK_SIZE);
      for (let i = 0; i < blockCount; i++) {
        this.addSeqCmd(SEQ_CMD.SRAM_WRITE);
        this.addSeqCmd(SEQ_CMD.SHOW_SRAM_WRITE, Math.min((i + 1) * SRAM_CHUNK_SIZE, this.fileSize));
      }
      this.addSeqCmd(SEQ_CMD.END_PHASE);

      // ベリファイ（SRAM書き込み時は常に全データ返送で照合）
      this.log("VERIFY: CHECK ALL");
      this.addSeqCmd(SEQ_CMD.READER_SEEK_TOP);
      this.addSeqCmd(SEQ_CMD.SET_SRAM_ADDR, SRAM_START_ADDR);
      this.addSeqCmd(SEQ_CMD.START_VERIFY);
      this.addSeqCmd(SEQ_CMD.SHOW_VERIFY, 0);
      for (let i = 0; i < blockCount; i++) {
        this.addSeqCmd(SEQ_CMD.SRAM_VERIFY);
        this.addSeqCmd(SEQ_CMD.SHOW_VERIFY, Math.min((i + 1) * SRAM_CHUNK_SIZE, this.fileSize));
      }

      this.addSeqCmd(SEQ_CMD.NONE);
      this.runSeqCmd();
    }

    startReadSram(saveDisplayName) {
      if (!this.isOpenFlag || !this.versionVerified || this.isBusy) return;
      this.log("");
      this.log("----- SRAM保存 -----");
      this.log(`保存先: ${saveDisplayName}`, false, true);

      this.fileSize = SRAM_SAVE_SIZE;
      this.sramSaveBuffer = new Uint8Array(SRAM_SAVE_SIZE);
      this.sramSaveOffset = 0;
      this.pendingOperation = "readSram";
      this.opStartTime = nowMs();
      this.eraseStartTime = null;
      this.phaseName = "";
      this.phaseStartTime = null;

      this.log(`SRAM 1Mbit(${this.fileSize} bytes)`);

      this.setBusy(true);
      this.setProgress(0, true);

      this.clearSeqCmd();
      this.addSeqCmd(SEQ_CMD.RESET);

      this.addSeqCmd(SEQ_CMD.SET_SRAM_ADDR, SRAM_START_ADDR);
      this.addSeqCmd(SEQ_CMD.START_SAVE);
      this.addSeqCmd(SEQ_CMD.SHOW_SAVE, 0);
      const blockCount = 1 + Math.floor((this.fileSize - 1) / SRAM_CHUNK_SIZE);
      for (let i = 0; i < blockCount; i++) {
        this.addSeqCmd(SEQ_CMD.SRAM_READ, i * SRAM_CHUNK_SIZE);
        this.addSeqCmd(SEQ_CMD.SHOW_SAVE, Math.min((i + 1) * SRAM_CHUNK_SIZE, this.fileSize));
      }

      this.addSeqCmd(SEQ_CMD.NONE);
      this.runSeqCmd();
    }
  }

  const exported = {
    VID,
    CMD,
    RESULT,
    SEQ_CMD,
    SRAM_START_ADDR,
    ROM_START_ADDR,
    MAX_ROM_SIZE,
    MAX_SRAM_SIZE,
    SRAM_SAVE_SIZE,
    SRAM_CHUNK_SIZE,
    ROM_CHUNK_SIZE,
    ERASE_BLOCK_SIZE,
    BAUD_RATE,
    TIMEOUT_MS,
    getCmdName,
    formatHex,
    calcExDataBlockCount,
    calcExDataCount,
    encodeAddr,
    decodeAddrBytes,
    encode7BitData,
    decode7BitData,
    calcChunkAddrRange,
    formatPortLabel,
    SfcWriterClient,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = exported;
  } else {
    global.HkkSfcProtocol = exported;
  }
})(typeof window !== "undefined" ? window : globalThis);
