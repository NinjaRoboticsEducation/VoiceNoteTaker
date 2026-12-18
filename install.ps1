param(
    [switch]$NonInteractive,
    [switch]$SkipModels,
    [string]$Models = ""
)

$ErrorActionPreference = "Stop"
$ProjectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $ProjectRoot

Write-Host "================================================================================"
Write-Host "  VoiceNoteTaker - Automated Installer (Windows PC)"
Write-Host "================================================================================"

if (-not (Get-Command uv -ErrorAction SilentlyContinue)) {
    Write-Host "Installing uv..."
    powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"
}

if (-not (Get-Command ffmpeg -ErrorAction SilentlyContinue)) {
    if (Get-Command winget -ErrorAction SilentlyContinue) {
        Write-Host "Installing ffmpeg via winget..."
        winget install --id Gyan.FFmpeg -e --accept-package-agreements --accept-source-agreements
    } else {
        Write-Warning "ffmpeg not found. Install Gyan.FFmpeg for local audio normalization."
    }
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    if (Get-Command winget -ErrorAction SilentlyContinue) {
        Write-Host "Installing Node.js LTS via winget..."
        winget install --id OpenJS.NodeJS.LTS -e --accept-package-agreements --accept-source-agreements
    } else {
        Write-Warning "Node.js not found. Install Node.js 20+ to build the web frontend."
    }
}

New-Item -ItemType Directory -Force -Path ".pids", "logs", "data", "models", "bin" | Out-Null

# Download prebuilt llama.cpp / whisper.cpp Windows CPU binaries if absent
if (-not (Get-Command llama-server.exe -ErrorAction SilentlyContinue) -and -not (Test-Path "bin\llama\llama-server.exe")) {
    Write-Host "Checking prebuilt llama.cpp Windows release..."
    try {
        $rel = Invoke-RestMethod -Uri "https://api.github.com/repos/ggml-org/llama.cpp/releases/latest"
        $asset = $rel.assets | Where-Object { $_.name -match "bin-win-cpu-x64\.zip$" } | Select-Object -First 1
        if ($asset) {
            $zip = Join-Path $ProjectRoot "bin\llama.zip"
            Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $zip
            Expand-Archive -Path $zip -DestinationPath (Join-Path $ProjectRoot "bin\llama") -Force
            Remove-Item $zip -Force
        }
    } catch {
        Write-Warning "Could not auto-fetch llama.cpp prebuilt binary: $_"
    }
}

if (-not (Get-Command whisper-server.exe -ErrorAction SilentlyContinue) -and -not (Test-Path "bin\whisper\whisper-server.exe")) {
    Write-Host "Checking prebuilt whisper.cpp Windows release..."
    try {
        $rel = Invoke-RestMethod -Uri "https://api.github.com/repos/ggml-org/whisper.cpp/releases/latest"
        $asset = $rel.assets | Where-Object { $_.name -match "whisper-bin-x64\.zip$" } | Select-Object -First 1
        if ($asset) {
            $zip = Join-Path $ProjectRoot "bin\whisper.zip"
            Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $zip
            Expand-Archive -Path $zip -DestinationPath (Join-Path $ProjectRoot "bin\whisper") -Force
            Remove-Item $zip -Force
        }
    } catch {
        Write-Warning "Could not auto-fetch whisper.cpp prebuilt binary: $_"
    }
}

Write-Host "Syncing Python environment with uv..."
& uv sync --extra dev

if (Test-Path "frontend\package.json") {
    Push-Location "frontend"
    & npm ci
    & npm run build
    Pop-Location
}

if (-not $SkipModels) {
    $echoModels = Join-Path (Split-Path -Parent $ProjectRoot) "EchoLearning\models"
    $useEcho = $false
    if ((Test-Path $echoModels) -and (Test-Path (Join-Path $echoModels "ggml-large-v3-turbo.bin"))) {
        if ($NonInteractive) {
            $useEcho = $true
        } else {
            $ans = Read-Host "Found EchoLearning models at $echoModels. Reuse read-only to save ~8.5 GB? [Y/n]"
            if ([string]::IsNullOrWhiteSpace($ans) -or $ans -match "^[Yy]$") { $useEcho = $true }
        }
    }
    if ($useEcho) {
        "VOICENOTE_MODELS_DIR=$echoModels" | Set-Content -Encoding UTF8 (Join-Path $ProjectRoot ".env")
    } else {
        $dlParams = @{}
        if ($NonInteractive) { $dlParams["NonInteractive"] = $true }
        if ($Models) { $dlParams["Models"] = $Models }
        & (Join-Path $ProjectRoot "scripts\download_models.ps1") @dlParams
    }
}

Write-Host "VoiceNoteTaker installation complete! Run .\start.ps1 to launch."
