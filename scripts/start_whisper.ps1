param(
    [int]$Port = 18081,
    [switch]$Tiny,
    [string]$Model = "ggml-large-v3-turbo.bin"
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ProjectRoot = Split-Path -Parent $ScriptDir
$ModelsDir = if ($env:VOICENOTE_MODELS_DIR) { $env:VOICENOTE_MODELS_DIR } elseif ($env:SHARED_MODELS_DIR) { $env:SHARED_MODELS_DIR } else { Join-Path $ProjectRoot "models" }

if ($Tiny) {
    $Model = "ggml-tiny.bin"
    if ($Port -eq 18081) { $Port = 18082 }
}

$ModelPath = if ($env:WHISPER_MODEL_PATH -and -not $Tiny) { $env:WHISPER_MODEL_PATH } else { Join-Path $ModelsDir $Model }
if (-not (Test-Path $ModelPath)) {
    throw "Local Whisper model not found at $ModelPath"
}

$WhisperBin = if ($env:WHISPER_SERVER_BIN) { $env:WHISPER_SERVER_BIN } else { (Get-Command whisper-server.exe -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source) }
if (-not $WhisperBin) {
    $localBin = Join-Path $ProjectRoot "bin\whisper\whisper-server.exe"
    if (Test-Path $localBin) { $WhisperBin = $localBin }
}
if (-not $WhisperBin) { throw "whisper-server.exe not found." }

$threads = (Get-CimInstance Win32_Processor | Measure-Object -Property NumberOfCores -Sum).Sum
if (-not $threads -or $threads -lt 1) { $threads = 6 }

Write-Host "Starting VoiceNoteTaker whisper-server on http://127.0.0.1:${Port} ($Model)..."
& $WhisperBin `
    --model $ModelPath `
    --host 127.0.0.1 `
    --port $Port `
    --inference-path "/v1/audio/transcriptions" `
    --threads $threads `
    --max-context 0 `
    --entropy-thold 2.20 `
    --suppress-nst
