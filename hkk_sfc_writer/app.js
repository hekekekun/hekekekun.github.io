/**
 * HKK SFC WRITER ver.1 - Web UI コントローラー
 */
(function () {
  "use strict";

  const { VID, ERASE_BLOCK_SIZE, MAX_ROM_SIZE, MAX_SRAM_SIZE, SfcWriterClient, formatPortLabel } = window.HkkSfcProtocol;
  const CHIP_ERASE_AUTO_BLOCK_THRESHOLD = 26;

  const els = {
    appTitle: document.getElementById("appTitle"),
    connBadge: document.getElementById("connBadge"),
    compatBanner: document.getElementById("compatBanner"),
    compatBannerTitle: document.getElementById("compatBannerTitle"),
    compatBannerText: document.getElementById("compatBannerText"),

    portList: document.getElementById("portList"),
    portHint: document.getElementById("portHint"),
    btnSearch: document.getElementById("btnSearch"),
    btnConnect: document.getElementById("btnConnect"),
    btnDisConnect: document.getElementById("btnDisConnect"),

    tabSection: document.getElementById("tabSection"),
    tabButtons: Array.from(document.querySelectorAll(".tab-btn")),
    tabPanels: {
      rom: document.getElementById("tabPageRom"),
      sram: document.getElementById("tabPageSram"),
      sramRead: document.getElementById("tabPageSramRead"),
    },

    romDropZone: document.getElementById("romDropZone"),
    romFileInfo: document.getElementById("romFileInfo"),
    romFileInput: document.getElementById("romFileInput"),
    btnLoadRomFile: document.getElementById("btnLoadRomFile"),
    btnWriteRom: document.getElementById("btnWriteRom"),
    chkVerifyRom: document.getElementById("chkVerifyRom"),
    chkChipErase: document.getElementById("chkChipErase"),

    sramDropZone: document.getElementById("sramDropZone"),
    sramFileInfo: document.getElementById("sramFileInfo"),
    sramFileInput: document.getElementById("sramFileInput"),
    btnLoadSramFile: document.getElementById("btnLoadSramFile"),
    btnWriteSram: document.getElementById("btnWriteSram"),

    sramSaveInfo: document.getElementById("sramSaveInfo"),
    sramSaveFileName: document.getElementById("sramSaveFileName"),
    btnReadSram: document.getElementById("btnReadSram"),

    logBox: document.getElementById("logBox"),

    progressTrack: document.querySelector(".progress-track"),
    progressFill: document.getElementById("progressFill"),
    statusLabel: document.getElementById("statusLabel"),
  };

  let availablePorts = [];
  let selectedPortIndex = -1;
  let connectedPort = null;
  let isConnecting = false;

  let romFile = null; // { name, bytes }
  let sramFile = null; // { name, bytes }
  let pendingSaveDirHandle = null; // FileSystemDirectoryHandle | null
  let pendingSaveName = "sram_save_data.srm";
  let lastFileHandle = null; // File System Access API の前回選択位置記憶用

  const FILE_PICKER_ID = "hkk-sfc-writer";
  const isLocalServer =
    (location.protocol === "http:" || location.protocol === "https:") &&
    (location.hostname === "127.0.0.1" || location.hostname === "localhost");
  const clientId =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  let byeSent = false;

  function sendServerHello() {
    if (!isLocalServer) return;
    byeSent = false;
    fetch(`/api/hello?id=${encodeURIComponent(clientId)}`, {
      method: "POST",
      cache: "no-store",
    }).catch(() => {});
  }

  function sendServerBye() {
    if (!isLocalServer || byeSent) return;
    byeSent = true;
    const url = `/api/bye?id=${encodeURIComponent(clientId)}`;
    if (typeof navigator.sendBeacon === "function") {
      navigator.sendBeacon(url);
    } else {
      fetch(url, { method: "POST", keepalive: true }).catch(() => {});
    }
  }

  const hasWebSerial = "serial" in navigator && typeof navigator.serial?.requestPort === "function";

  function nowTimeText() {
    const d = new Date();
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    const ss = String(d.getSeconds()).padStart(2, "0");
    return `${hh}:${mm}:${ss}`;
  }

  function addLog(text, isError = false, isInfo = false, replaceLast = false) {
    els.statusLabel.textContent = text;

    let line = replaceLast ? els.logBox.lastElementChild : null;
    if (!line) {
      line = document.createElement("div");
      els.logBox.appendChild(line);
    }

    line.className = "log-line";
    if (text !== "") {
      line.textContent = `[${nowTimeText()}] ${text}`;
      if (isError) line.classList.add("error");
      if (isInfo) line.classList.add("info");
    } else {
      line.textContent = "";
    }
    els.logBox.scrollTop = els.logBox.scrollHeight;
  }

  function putStatus(text, isRenew = false) {
    if (isRenew) {
      els.statusLabel.textContent = text;
    } else {
      els.statusLabel.textContent += text;
    }
  }

  function setProgress(percent, marquee = false) {
    if (marquee) {
      els.progressFill.classList.add("marquee");
      els.progressFill.style.width = "35%";
      els.progressTrack.removeAttribute("aria-valuenow");
    } else {
      els.progressFill.classList.remove("marquee");
      const clamped = Math.max(0, Math.min(100, Math.round(percent)));
      els.progressFill.style.width = `${clamped}%`;
      els.progressTrack.setAttribute("aria-valuenow", String(clamped));
    }
  }

  function sanitizeSaveFileName(rawName) {
    let name = String(rawName || "").trim();
    // 禁止文字を除去
    name = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "");
    if (!name || name === "." || name === "..") {
      name = "sram_save_data.srm";
    }
    if (!name.includes(".")) {
      name += ".srm";
    }
    return name;
  }

  function splitFileName(fileName) {
    const dot = fileName.lastIndexOf(".");
    if (dot > 0) {
      return {
        base: fileName.slice(0, dot),
        ext: fileName.slice(dot),
      };
    }
    return { base: fileName, ext: ".srm" };
  }

  function triggerBlobDownload(bytes, fileName) {
    const blob = new Blob([bytes], { type: "application/octet-stream" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function setSaveInfo(lines, kind = "") {
    els.sramSaveInfo.innerHTML = "";
    if (!Array.isArray(lines)) lines = [lines];
    lines.forEach((text) => {
      const div = document.createElement("div");
      div.className = "file-box-text" + (kind ? ` ${kind}` : "");
      div.textContent = text;
      els.sramSaveInfo.appendChild(div);
    });
  }

  function updateUI() {
    const connected = writer.isOpen();
    const verified = connected && writer.versionVerified;
    const busy = writer.isBusy;

    // バッジ
    if (!connected) {
      els.connBadge.textContent = "未接続";
      els.connBadge.className = "status-badge disconnected";
    } else if (busy) {
      els.connBadge.textContent = "処理中...";
      els.connBadge.className = "status-badge busy";
    } else if (verified) {
      els.connBadge.textContent = `接続済 (ver.${VID})`;
      els.connBadge.className = "status-badge connected";
    } else {
      els.connBadge.textContent = "確認中...";
      els.connBadge.className = "status-badge busy";
    }

    // ポート欄
    els.portHint.hidden = !(hasWebSerial && !connected && availablePorts.length === 0);
    els.portList.classList.toggle("disabled", connected || !hasWebSerial);
    els.btnSearch.disabled = connected || isConnecting || !hasWebSerial || availablePorts.length === 0;
    els.btnConnect.disabled = connected || isConnecting || !hasWebSerial;
    els.btnDisConnect.disabled = !connected;

    // タブ操作ロック
    els.tabSection.classList.toggle("busy", busy);

    // 書き込み / 保存ボタン
    els.btnWriteRom.disabled = !(verified && !busy && romFile && romFile.bytes.length > 0);
    els.btnWriteSram.disabled = !(verified && !busy && sramFile && sramFile.bytes.length > 0);
    els.btnReadSram.disabled = !(verified && !busy);

    renderPortList();
  }

  function renderPortList() {
    els.portList.innerHTML = "";
    const connected = writer.isOpen();

    if (!hasWebSerial) {
      const empty = document.createElement("div");
      empty.className = "port-item empty";
      empty.textContent = "Web Serial API 非対応の環境です。Chrome / Edge でローカルサーバー経由で開いてください。";
      els.portList.appendChild(empty);
      return;
    }

    if (availablePorts.length === 0) {
      const line1 = document.createElement("div");
      line1.className = "port-item empty";
      line1.textContent = "許可済みの通信ポートがありません。";
      const line2 = document.createElement("div");
      line2.className = "port-item empty";
      line2.textContent = "ライターをUSBに接続し、「接続」を押してポートを選択して下さい。";
      els.portList.appendChild(line1);
      els.portList.appendChild(line2);
      return;
    }

    availablePorts.forEach((port, index) => {
      const item = document.createElement("div");
      item.className = "port-item";
      item.setAttribute("role", "option");
      const label = formatPortLabel(port, index);
      item.textContent = label;
      item.title = label;

      const isSelected = index === selectedPortIndex;
      const isConnectedPort = connected && port === connectedPort;
      if (isSelected) item.classList.add("selected");
      if (isConnectedPort) item.classList.add("connected");
      item.setAttribute("aria-selected", String(isSelected));

      item.addEventListener("click", () => {
        if (writer.isOpen()) return;
        selectedPortIndex = selectedPortIndex === index ? -1 : index;
        renderPortList();
      });

      els.portList.appendChild(item);
    });
  }

  async function refreshPorts(isInitial = false) {
    if (!hasWebSerial) return;
    if (!isInitial) {
      addLog("");
      addLog("----- 通信ポート更新 -----");
    }

    try {
      const ports = await navigator.serial.getPorts();
      availablePorts = ports;
      selectedPortIndex = -1;

      // Pico (VID: 0x2E8A) を先頭候補として自動選択
      const picoIndex = availablePorts.findIndex((p) => p.getInfo?.().usbVendorId === 0x2e8a);
      if (picoIndex >= 0) {
        selectedPortIndex = picoIndex;
      }

      renderPortList();
      updateUI();

      if (isInitial) {
        if (picoIndex >= 0 && !writer.isOpen() && !isConnecting) {
          await connectSelectedOrPick({ allowPicker: false });
        } else if (availablePorts.length === 0) {
          addLog("通信ポートを選択して接続して下さい。", true);
        } else if (!writer.isOpen()) {
          addLog("通信ポートに接続して下さい。", true);
        }
      }
    } catch (err) {
      addLog(`ポート取得エラー: ${err.message}`, true);
    }
  }

  const writer = new SfcWriterClient({
    onLog: (text, isError, isInfo, replaceLast) => addLog(text, isError, isInfo, replaceLast),
    onStatus: (text, isRenew) => putStatus(text, isRenew),
    onProgress: (percent, marquee) => setProgress(percent, marquee),
    onBusyChange: () => updateUI(),
    onVersionVerified: () => updateUI(),
    onDisconnected: () => {
      connectedPort = null;
      pendingSaveDirHandle = null;
      updateUI();
    },
    onSramReadComplete: async (data) => {
      await finishSramSave(data);
    },
  });

  async function finishSramSave(data) {
    const fileName = pendingSaveName || "sram_save_data.srm";
    const dirHandle = pendingSaveDirHandle;
    pendingSaveDirHandle = null;

    if (dirHandle) {
      try {
        const fileHandle = await dirHandle.getFileHandle(fileName, { create: true });
        const writable = await fileHandle.createWritable();
        await writable.write(data);
        await writable.close();
        //addLog(`保存完了: ${fileName}`, false, true);
      } catch (err) {
        addLog(`ファイル保存エラー: ${err.message}`, true);
        addLog("ダウンロードとして保存します。", false, true);
        triggerBlobDownload(data, fileName);
      }
    } else {
      triggerBlobDownload(data, fileName);
      addLog(`ダウンロード完了: ${fileName}`, false, true);
    }
    updateUI();
  }

  async function connectSelectedOrPick(options = {}) {
    const allowPicker = options.allowPicker !== false;
    if (!hasWebSerial || isConnecting || writer.isOpen()) return;

    let port = null;
    if (selectedPortIndex >= 0 && selectedPortIndex < availablePorts.length) {
      port = availablePorts[selectedPortIndex];
    } else if (allowPicker) {
      try {
        port = await navigator.serial.requestPort();
      } catch (err) {
        // ユーザーがダイアログをキャンセルした場合
        if (err && err.name === "NotFoundError") {
          return;
        }
        addLog(`ポート選択エラー: ${err.message}`, true);
        return;
      }
    } else {
      return;
    }

    let idx = availablePorts.indexOf(port);
    if (idx === -1) {
      availablePorts.push(port);
      idx = availablePorts.length - 1;
    }
    selectedPortIndex = idx;
    const label = formatPortLabel(port, idx);

    isConnecting = true;
    updateUI();
    try {
      connectedPort = port;
      await writer.open(port, label);
    } catch (err) {
      connectedPort = null;
      addLog("");
      addLog(`指定の通信ポートに接続できませんでした。(${err.message})`, true);
      addLog("他のアプリやブラウザの別タブで通信ポートを開いていないか確認してください。", true);
    } finally {
      isConnecting = false;
      updateUI();
    }
  }

  function updateChipEraseForRomSize(byteLength) {
    if (byteLength <= 0) return;

    const blockCount = 1 + Math.floor((byteLength - 1) / ERASE_BLOCK_SIZE);
    if (blockCount >= CHIP_ERASE_AUTO_BLOCK_THRESHOLD) {
      if (!els.chkChipErase.checked) {
        els.chkChipErase.checked = true;
        addLog(`ブロック数が多いため（${blockCount} blocks）、CHIP ERASE にチェックを入れました。`, false, true);
      }
    } else if (els.chkChipErase.checked) {
      els.chkChipErase.checked = false;
      addLog(`ブロック数が少ないため（${blockCount} blocks）、CHIP ERASE のチェックを外しました。`, false, true);
    }
  }

  async function loadBinaryFile(file, type) {
    if (!file) return;
    try {
      const maxSize = type === "rom" ? MAX_ROM_SIZE : MAX_SRAM_SIZE;
      const maxLabel = type === "rom" ? "2MB" : "128KB";
      const kindLabel = type === "rom" ? "ROM" : "SRAM";

      if (file.size > maxSize) {
        const msg = `エラー: ${kindLabel}サイズが最大(${maxLabel} / ${maxSize.toLocaleString()} bytes)を超えています。(${file.name}: ${file.size.toLocaleString()} bytes)`;
        const target = type === "rom" ? els.romFileInfo : els.sramFileInfo;
        target.classList.remove("placeholder");
        target.classList.add("error");
        target.textContent = msg;
        if (type === "rom") romFile = null;
        else sramFile = null;
        addLog(msg, true);
        updateUI();
        return;
      }

      const buffer = await file.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      const infoText = `${file.name} (${bytes.length.toLocaleString()} bytes)`;

      if (type === "rom") {
        romFile = { name: file.name, bytes };
        els.romFileInfo.classList.remove("placeholder", "error");
        els.romFileInfo.textContent = infoText;
        updateChipEraseForRomSize(bytes.length);
      } else {
        sramFile = { name: file.name, bytes };
        els.sramFileInfo.classList.remove("placeholder", "error");
        els.sramFileInfo.textContent = infoText;
      }
      updateUI();
    } catch (err) {
      const target = type === "rom" ? els.romFileInfo : els.sramFileInfo;
      target.classList.remove("placeholder");
      target.classList.add("error");
      target.textContent = `ファイル読み込みエラー: ${err.message}`;
      if (type === "rom") romFile = null;
      else sramFile = null;
      updateUI();
    }
  }

  function setupDropZone(zone, type) {
    zone.addEventListener("dragover", (e) => {
      e.preventDefault();
      if (writer.isBusy) return;
      zone.classList.add("drag-over");
    });
    zone.addEventListener("dragleave", () => {
      zone.classList.remove("drag-over");
    });
    zone.addEventListener("drop", (e) => {
      e.preventDefault();
      zone.classList.remove("drag-over");
      if (writer.isBusy) return;
      const file = e.dataTransfer?.files?.[0];
      if (file) {
        loadBinaryFile(file, type);
      }
    });
  }

  async function openBinaryFileDialog(type) {
    if (writer.isBusy) return;

    // File System Access API 対応時は id で前回フォルダを記憶する
    if (typeof window.showOpenFilePicker === "function") {
      try {
        const types =
          type === "rom"
            ? [
                {
                  description: "SFC,SMCファイル",
                  accept: { "application/x-hkk-sfc": [".sfc", ".smc"] },
                },
                {
                  description: "binファイル",
                  accept: { "application/x-hkk-bin": [".bin"] },
                },
              ]
            : [
                {
                  description: "SRAMファイル",
                  accept: { "application/x-hkk-srm": [".srm"] },
                },
                {
                  description: "binファイル",
                  accept: { "application/x-hkk-bin": [".bin"] },
                },
              ];

        const pickerOptions = {
          id: FILE_PICKER_ID,
          multiple: false,
          excludeAcceptAllOption: false,
          types,
        };
        if (lastFileHandle) {
          pickerOptions.startIn = lastFileHandle;
        }

        const [handle] = await window.showOpenFilePicker(pickerOptions);
        if (!handle) return;
        lastFileHandle = handle;
        const file = await handle.getFile();
        await loadBinaryFile(file, type);
        return;
      } catch (err) {
        if (err && err.name === "AbortError") {
          return;
        }
        // フォールバックして input[type=file] を開く
      }
    }

    const input = type === "rom" ? els.romFileInput : els.sramFileInput;
    input.value = "";
    input.click();
  }

  async function backupExistingFile(dirHandle, fileName) {
    let existingHandle = null;
    try {
      existingHandle = await dirHandle.getFileHandle(fileName, { create: false });
    } catch (err) {
      if (err && err.name === "NotFoundError") {
        return null; // 既存ファイルなし
      }
      throw err;
    }

    const existingFile = await existingHandle.getFile();
    const existingBytes = new Uint8Array(await existingFile.arrayBuffer());

    const { base, ext } = splitFileName(fileName);
    const bkupDir = await dirHandle.getDirectoryHandle("bkup", { create: true });

    const prefixLower = `${base}_`.toLowerCase();
    const extLower = ext.toLowerCase();
    let maxNum = 0;

    for await (const entry of bkupDir.values()) {
      if (entry.kind !== "file") continue;
      const nameLower = entry.name.toLowerCase();
      if (!nameLower.startsWith(prefixLower) || !nameLower.endsWith(extLower)) {
        continue;
      }
      const numPart = entry.name.slice(base.length + 1, entry.name.length - ext.length);
      if (/^\d+$/.test(numPart)) {
        const num = parseInt(numPart, 10);
        if (maxNum < num) {
          maxNum = num;
        }
      }
    }

    const nextNum = maxNum + 1;
    const bkupFileName = `${base}_${String(nextNum).padStart(3, "0")}${ext}`;
    const bkupHandle = await bkupDir.getFileHandle(bkupFileName, { create: true });
    const writable = await bkupHandle.createWritable();
    await writable.write(existingBytes);
    await writable.close();

    return bkupFileName;
  }

  async function handleReadSramClick() {
    if (!writer.isOpen() || !writer.versionVerified || writer.isBusy) return;

    const fileName = sanitizeSaveFileName(els.sramSaveFileName.value);
    els.sramSaveFileName.value = fileName;

    pendingSaveDirHandle = null;
    pendingSaveName = fileName;
    const infoLines = [];

    if (typeof window.showDirectoryPicker === "function") {
      try {
        const dirOptions = {
          id: FILE_PICKER_ID,
          mode: "readwrite",
        };
        if (lastFileHandle) {
          dirOptions.startIn = lastFileHandle;
        }

        const dirHandle = await window.showDirectoryPicker(dirOptions);
        lastFileHandle = dirHandle;
        pendingSaveDirHandle = dirHandle;

        infoLines.push(`保存先: ${dirHandle.name}\\${fileName}`);

        // 既存ファイルがあれば C# 版と同様に bkup\ファイル名_001.srm としてバックアップ
        try {
          const bkupFileName = await backupExistingFile(dirHandle, fileName);
          if (bkupFileName) {
            infoLines.push(`元ファイルをコピーしました: [bkup] ${bkupFileName}`);
            //addLog(`[bkup] ${bkupFileName}`);
          }
        } catch (err) {
          addLog(`バックアップエラー: ${err.message}`, true);
          pendingSaveDirHandle = null;
          setSaveInfo([`バックアップに失敗しました: ${err.message}`], "error");
          return;
        }
      } catch (err) {
        if (err && err.name === "AbortError") {
          return;
        }
        addLog(`フォルダ選択エラーのためダウンロード方式で保存します。(${err.message})`, false, true);
        pendingSaveDirHandle = null;
        infoLines.push(`保存先: ${fileName}（ダウンロード）`);
      }
    } else {
      infoLines.push(`保存先: ${fileName}（ダウンロード）`);
    }

    setSaveInfo(infoLines, "info");
    writer.startReadSram(fileName);
  }

  function setupTabs() {
    els.tabButtons.forEach((btn) => {
      btn.addEventListener("click", () => {
        if (writer.isBusy) return;
        const target = btn.dataset.tab;
        els.tabButtons.forEach((b) => {
          const active = b === btn;
          b.classList.toggle("active", active);
          b.setAttribute("aria-selected", String(active));
        });
        Object.entries(els.tabPanels).forEach(([key, panel]) => {
          const active = key === target;
          panel.classList.toggle("active", active);
          panel.hidden = !active;
        });
      });
    });
  }

  function checkCompatibility() {
    if (hasWebSerial) {
      els.compatBanner.hidden = true;
      return;
    }
    els.compatBanner.hidden = false;
    if (location.protocol === "file:") {
      els.compatBannerTitle.textContent = "ローカルファイル (file://) で開かれています";
      els.compatBannerText.textContent =
        "Chrome / Edge のセキュリティ仕様により、Web Serial API は http://localhost などの環境でのみ動作します。親フォルダの HKK_SFC_WRITER.bat を実行して開いてください。";
    } else {
      els.compatBannerTitle.textContent = "お使いのブラウザは Web Serial API に対応していません";
      els.compatBannerText.textContent =
        "Google Chrome または Microsoft Edge（デスクトップ版）をご利用ください。";
    }
  }

  function init() {
    els.appTitle.textContent = `HKK SFC WRITER ver.${VID}`;
    document.title = `HKK SFC WRITER ver.${VID}`;

    checkCompatibility();
    setupTabs();
    setupDropZone(els.romDropZone, "rom");
    setupDropZone(els.sramDropZone, "sram");

    // ポート操作
    els.btnSearch.addEventListener("click", () => refreshPorts(false));
    els.btnConnect.addEventListener("click", () => connectSelectedOrPick());
    els.btnDisConnect.addEventListener("click", () => writer.close(false));

    // ROMファイル選択 & 書き込み
    els.btnLoadRomFile.addEventListener("click", () => {
      openBinaryFileDialog("rom");
    });
    els.romFileInput.addEventListener("change", (e) => {
      loadBinaryFile(e.target.files?.[0], "rom");
    });
    els.btnWriteRom.addEventListener("click", () => {
      if (romFile) {
        writer.startWriteRom(romFile.bytes, romFile.name, els.chkVerifyRom.checked, els.chkChipErase.checked);
      }
    });

    // SRAMファイル選択 & 書き込み
    els.btnLoadSramFile.addEventListener("click", () => {
      openBinaryFileDialog("sram");
    });
    els.sramFileInput.addEventListener("change", (e) => {
      loadBinaryFile(e.target.files?.[0], "sram");
    });
    els.btnWriteSram.addEventListener("click", () => {
      if (sramFile) writer.startWriteSram(sramFile.bytes, sramFile.name);
    });

    // SRAM保存
    els.btnReadSram.addEventListener("click", () => handleReadSramClick());

    // USB抜き差し監視
    if (hasWebSerial) {
      navigator.serial.addEventListener("disconnect", (event) => {
        const disconnected = event.port;
        const idx = availablePorts.indexOf(disconnected);
        if (idx >= 0) {
          availablePorts.splice(idx, 1);
          if (selectedPortIndex === idx) selectedPortIndex = -1;
          else if (selectedPortIndex > idx) selectedPortIndex--;
        }
        if (connectedPort && disconnected === connectedPort) {
          writer.handleUnexpectedDisconnect(new Error("USB disconnected"));
        } else {
          renderPortList();
        }
      });

      navigator.serial.addEventListener("connect", () => {
        if (!writer.isOpen()) {
          refreshPorts(true);
        }
      });
    }

    // 終了時にポートを閉じ、サーバーへ終了通知を送る
    window.addEventListener("pageshow", (event) => {
      if (event.persisted) {
        sendServerHello();
      }
    });

    window.addEventListener("pagehide", () => {
      if (writer.isOpen()) {
        writer.close(true);
      }
      sendServerBye();
    });

    sendServerHello();
    updateUI();
    refreshPorts(true);
  }

  init();
})();
