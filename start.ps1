param(
    [int]$Port = 8810,
    [switch]$CloudOnly
)

$ErrorActionPreference = "Stop"
$ProjectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$PidsDir = Join-Path $ProjectRoot ".pids"
$LogsDir = Join-Path $ProjectRoot "logs"
New-Item -ItemType Directory -Force -Path $PidsDir, $LogsDir, (Join-Path $ProjectRoot "data"), (Join-Path $ProjectRoot "models") | Out-Null

function Test-PortOpen($CheckPort) {
    try {
        $c = New-Object System.Net.Sockets.TcpClient("127.0.0.1", $CheckPort)
        $c.Close()
        return $true
    } catch {
        return $false
    }
}

if (Test-PortOpen $Port) {
    throw "Port $Port is already in use."
}

$env:VOICENOTE_PORT = "$Port"
$owned = @()

if (-not $CloudOnly) {
    if (Test-PortOpen 8080) {
        try {
            $resp = Invoke-RestMethod -Uri "http://127.0.0.1:8080/v1/models" -TimeoutSec 2
            $ids = @($resp.data | ForEach-Object { "$($_.id)".ToLower() })
            if ($ids | Where-Object { $_ -like "*qwen*" }) {
                $env:LLAMA_SERVER_URL = "http://127.0.0.1:8080/v1"
                Write-Host "Reusing healthy Qwen3.5 llama-server on http://127.0.0.1:8080 (read-only)."
            } else {
                $env:LLAMA_SERVER_URL = "http://127.0.0.1:18080/v1"
                $p = Start-Process -FilePath "powershell" -ArgumentList @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", (Join-Path $ProjectRoot "scripts\start_llama.ps1"), "-Port", "18080") -RedirectStandardOutput (Join-Path $LogsDir "llama.log") -RedirectStandardError (Join-Path $LogsDir "llama.err.log") -PassThru
                "$($p.Id)" | Set-Content (Join-Path $PidsDir "llama.pid")
                $owned += $p
            }
        } catch {
            $env:LLAMA_SERVER_URL = "http://127.0.0.1:18080/v1"
        }
    } else {
        $env:LLAMA_SERVER_URL = "http://127.0.0.1:8080/v1"
        if (Get-ChildItem -Path (Join-Path $ProjectRoot "models") -Filter "Qwen3.5-*.gguf" -ErrorAction SilentlyContinue) {
            $p = Start-Process -FilePath "powershell" -ArgumentList @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", (Join-Path $ProjectRoot "scripts\start_llama.ps1"), "-Port", "8080") -RedirectStandardOutput (Join-Path $LogsDir "llama.log") -RedirectStandardError (Join-Path $LogsDir "llama.err.log") -PassThru
            "$($p.Id)" | Set-Content (Join-Path $PidsDir "llama.pid")
            $owned += $p
        }
    }

    if (Test-PortOpen 8081) {
        $env:WHISPER_SERVER_URL = "http://127.0.0.1:8081"
        Write-Host "Reusing whisper-server on http://127.0.0.1:8081 (read-only)."
    } else {
        $env:WHISPER_SERVER_URL = "http://127.0.0.1:18081"
        if (Test-Path (Join-Path $ProjectRoot "models\ggml-large-v3-turbo.bin")) {
            $pw = Start-Process -FilePath "powershell" -ArgumentList @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", (Join-Path $ProjectRoot "scripts\start_whisper.ps1"), "-Port", "18081") -RedirectStandardOutput (Join-Path $LogsDir "whisper.log") -RedirectStandardError (Join-Path $LogsDir "whisper.err.log") -PassThru
            "$($pw.Id)" | Set-Content (Join-Path $PidsDir "whisper.pid")
            $owned += $pw
        }
    }
}

$venvPy = Join-Path $ProjectRoot ".venv\Scripts\python.exe"
$appProc = Start-Process -FilePath $venvPy -ArgumentList @("-m", "uvicorn", "voicenotetaker.main:app", "--host", "127.0.0.1", "--port", "$Port") -WorkingDirectory $ProjectRoot -RedirectStandardOutput (Join-Path $LogsDir "app.log") -RedirectStandardError (Join-Path $LogsDir "app.err.log") -PassThru
"$($appProc.Id)" | Set-Content (Join-Path $PidsDir "app.pid")
$owned += $appProc

for ($i = 0; $i -lt 40; $i++) {
    try {
        $h = Invoke-RestMethod -Uri "http://127.0.0.1:${Port}/api/health" -TimeoutSec 2
        if ($h.ready) { break }
    } catch {}
    Start-Sleep -Milliseconds 500
}

Write-Host "VoiceNoteTaker ready at http://127.0.0.1:${Port}"
Start-Process "http://127.0.0.1:${Port}"

try {
    $appProc.WaitForExit()
} finally {
    & (Join-Path $ProjectRoot "stop.ps1")
}
