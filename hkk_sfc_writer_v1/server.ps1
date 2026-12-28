$ErrorActionPreference = "Stop"

# 2重起動チェック（名前付きMutex）
$mutexName = "Local\HKK_SFC_WRITER_WEB_SERVER"
$createdNew = $false
$mutex = New-Object System.Threading.Mutex($false, $mutexName, [ref]$createdNew)
$hasMutex = $false

try {
    try {
        $hasMutex = $mutex.WaitOne(0, $false)
    } catch [System.Threading.AbandonedMutexException] {
        # 前回プロセスが異常終了していた場合はMutexを引き継ぐ
        $hasMutex = $true
    }

    if (-not $hasMutex) {
        Write-Host "HKK SFC WRITER はすでに起動しています。" -ForegroundColor Yellow
        try {
            Add-Type -AssemblyName System.Windows.Forms
            Add-Type -AssemblyName System.Drawing
            $owner = New-Object System.Windows.Forms.Form
            $owner.TopMost = $true
            $owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen
            $owner.ShowInTaskbar = $false
            $owner.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
            $owner.Opacity = 0
            $owner.Size = New-Object System.Drawing.Size(0, 0)
            $owner.Show()
            [void][System.Windows.Forms.MessageBox]::Show(
                $owner,
                "HKK SFC WRITER はすでに起動しています。`r`n`r`n開いているブラウザ画面を確認してください。",
                "HKK SFC WRITER",
                [System.Windows.Forms.MessageBoxButtons]::OK,
                [System.Windows.Forms.MessageBoxIcon]::Information
            )
            $owner.Close()
            $owner.Dispose()
        } catch {
            Read-Host "Enterキーを押して閉じてください" | Out-Null
        }
        exit 0
    }

$rootDir = $PSScriptRoot
$ports = 8088..8098
$listener = $null
$url = $null

foreach ($port in $ports) {
    $candidate = "http://127.0.0.1:$port/"
    $tryListener = New-Object System.Net.HttpListener
    $tryListener.Prefixes.Add($candidate)
    try {
        $tryListener.Start()
        $listener = $tryListener
        $url = $candidate
        break
    } catch {
        $tryListener.Close()
    }
}

if ($null -eq $listener) {
    Write-Host "ローカルサーバーの起動に失敗しました（ポート 8088-8098 が使用中）。" -ForegroundColor Red
    exit 1
}

$mimeTypes = @{
    ".html" = "text/html; charset=utf-8"
    ".css"  = "text/css; charset=utf-8"
    ".js"   = "application/javascript; charset=utf-8"
    ".json" = "application/json; charset=utf-8"
    ".svg"  = "image/svg+xml"
    ".png"  = "image/png"
    ".ico"  = "image/x-icon"
}

Write-Host "HKK SFC WRITER Web サーバーを起動しました: $url" -ForegroundColor Green
Write-Host "ブラウザでページを閉じると自動で終了します（手動終了: Ctrl+C）。"
Start-Process $url

$fullRoot = [System.IO.Path]::GetFullPath($rootDir).TrimEnd('\') + '\'
$activeClients = New-Object 'System.Collections.Generic.HashSet[string]'
$shutdownDeadline = $null
$shutdownGraceSeconds = 2.5
$asyncResult = $null

try {
    while ($listener.IsListening) {
        if ($null -eq $asyncResult) {
            $asyncResult = $listener.BeginGetContext($null, $null)
        }

        if (-not $asyncResult.AsyncWaitHandle.WaitOne(250)) {
            if ($null -ne $shutdownDeadline -and [datetime]::UtcNow -ge $shutdownDeadline) {
                Write-Host "ページが閉じられたためサーバーを終了します。" -ForegroundColor Yellow
                break
            }
            continue
        }

        $context = $listener.EndGetContext($asyncResult)
        $asyncResult = $null

        $reqPath = [System.Uri]::UnescapeDataString($context.Request.Url.AbsolutePath)

        if ($reqPath -eq "/api/hello") {
            $clientId = $context.Request.QueryString["id"]
            if (-not [string]::IsNullOrEmpty($clientId)) {
                [void]$activeClients.Add($clientId)
            }
            $shutdownDeadline = $null
            $context.Response.StatusCode = 204
            $context.Response.Close()
            continue
        }

        if ($reqPath -eq "/api/bye") {
            $clientId = $context.Request.QueryString["id"]
            if (-not [string]::IsNullOrEmpty($clientId)) {
                [void]$activeClients.Remove($clientId)
            }
            if ($activeClients.Count -eq 0) {
                $shutdownDeadline = [datetime]::UtcNow.AddSeconds($shutdownGraceSeconds)
            }
            $context.Response.StatusCode = 204
            $context.Response.Close()
            continue
        }

        if ($reqPath -eq "/") {
            $reqPath = "/index.html"
        }

        # ページ再読み込み時は終了予定をキャンセル
        if ($reqPath -eq "/index.html") {
            $shutdownDeadline = $null
        }

        $relative = $reqPath.TrimStart('/').Replace('/', '\')
        $targetPath = [System.IO.Path]::GetFullPath((Join-Path $rootDir $relative))

        if (-not $targetPath.StartsWith($fullRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
            $context.Response.StatusCode = 403
            $context.Response.Close()
            continue
        }

        if (-not (Test-Path -LiteralPath $targetPath -PathType Leaf)) {
            $context.Response.StatusCode = 404
            $context.Response.Close()
            continue
        }

        $ext = [System.IO.Path]::GetExtension($targetPath).ToLowerInvariant()
        $contentType = if ($mimeTypes.ContainsKey($ext)) { $mimeTypes[$ext] } else { "application/octet-stream" }
        $bytes = [System.IO.File]::ReadAllBytes($targetPath)

        $context.Response.ContentType = $contentType
        $context.Response.ContentLength64 = $bytes.Length
        $context.Response.Headers["Cache-Control"] = "no-store"
        $context.Response.OutputStream.Write($bytes, 0, $bytes.Length)
        $context.Response.OutputStream.Close()
    }
} finally {
    if ($listener -ne $null) {
        $listener.Stop()
        $listener.Close()
    }
}
} finally {
    if ($hasMutex) {
        $mutex.ReleaseMutex()
    }
    if ($mutex -ne $null) {
        $mutex.Dispose()
    }
}
