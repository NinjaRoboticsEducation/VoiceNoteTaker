param(
    [string]$Model = "",
    [string]$Alias = "",
    [int]$Port = 8080
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ProjectRoot = Split-Path -Parent $ScriptDir
$ModelsDir = if ($env:VOICENOTE_MODELS_DIR) { $env:VOICENOTE_MODELS_DIR } elseif ($env:SHARED_MODELS_DIR) { $env:SHARED_MODELS_DIR } else { Join-Path $ProjectRoot "models" }

$ModelMap = @{
    "qwen3.5-4b-q6_k" = "Qwen3.5-4B-Q6_K.gguf"
    "qwen3.5-9b-q4_k_m" = "Qwen3.5-9B-Q4_K_M.gguf"
    "qwen3.5-9b-q6_k" = "Qwen3.5-9B-Q6_K.gguf"
    "qwen3.5-27b-q4_k_m" = "Qwen3.5-27B-Q4_K_M.gguf"
    "qwen3.5-35b-a3b-q4_k_m" = "Qwen3.5-35B-A3B-Q4_K_M.gguf"
}

$ModelAlias = if ($Alias) { $Alias } elseif ($env:LLAMA_MODEL_NAME) { $env:LLAMA_MODEL_NAME } else { "qwen3.5-9b-q6_k" }
$ModelPath = ""

if ($Model -and $ModelMap.ContainsKey($Model)) {
    $ModelPath = Join-Path $ModelsDir $ModelMap[$Model]
    if (-not $Alias) { $ModelAlias = $Model }
} elseif ($Model) {
    $ModelPath = $Model
} elseif ($env:LLAMA_MODEL_PATH) {
    $ModelPath = $env:LLAMA_MODEL_PATH
} else {
    $ModelPath = Join-Path $ModelsDir "Qwen3.5-9B-Q6_K.gguf"
}

if (-not (Test-Path $ModelPath)) {
    throw "Local LLM model not found at $ModelPath. Run ./scripts/download_models.ps1 first."
}

$LlamaBin = if ($env:LLAMA_SERVER_BIN) { $env:LLAMA_SERVER_BIN } else { (Get-Command llama-server.exe -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source) }
if (-not $LlamaBin) {
    $localBin = Join-Path $ProjectRoot "bin\llama\llama-server.exe"
    if (Test-Path $localBin) { $LlamaBin = $localBin }
}
if (-not $LlamaBin) { throw "llama-server.exe not found." }

$ramBytes = (Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory
$ramGb = [math]::Floor($ramBytes / 1GB)
$ctxSize = if ($ramGb -le 20) { 8192 } elseif ($ramGb -lt 32) { 16384 } else { 65536 }
$threads = (Get-CimInstance Win32_Processor | Measure-Object -Property NumberOfCores -Sum).Sum
if (-not $threads -or $threads -lt 1) { $threads = 6 }

Write-Host "Starting VoiceNoteTaker llama-server on http://127.0.0.1:${Port} (ctx=$ctxSize, threads=$threads)..."
& $LlamaBin `
    --model $ModelPath `
    --alias $ModelAlias `
    --host 127.0.0.1 `
    --port $Port `
    --ctx-size $ctxSize `
    --threads $threads `
    --threads-batch $threads `
    --jinja `
    --reasoning off `
    -ngl 0
