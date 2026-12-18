param(
    [switch]$NonInteractive,
    [string]$Models = "",
    [switch]$WriteManifestOnly,
    [switch]$NoTiny
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ProjectRoot = Split-Path -Parent $ScriptDir
$ModelsDir = if ($env:VOICENOTE_MODELS_DIR) { $env:VOICENOTE_MODELS_DIR } elseif ($env:SHARED_MODELS_DIR) { $env:SHARED_MODELS_DIR } else { Join-Path $ProjectRoot "models" }
New-Item -ItemType Directory -Force -Path $ModelsDir | Out-Null
Set-Location $ModelsDir

$Catalog = @(
    @{ Id = "qwen3.5-4b-q6_k"; File = "Qwen3.5-4B-Q6_K.gguf"; Sha = "fdedd781c9ce676ab66b018ca247ff78e8a33c98098a822c1e2d5075e7718f66"; Url = "https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/resolve/e87f176/Qwen3.5-4B-Q6_K.gguf"; Desc = "Qwen3.5-4B-GGUF:Q6_K (3.28 GiB | ~4.2 GB RAM) - Fast CPU tier" },
    @{ Id = "qwen3.5-9b-q4_k_m"; File = "Qwen3.5-9B-Q4_K_M.gguf"; Sha = "03b74727a860a56338e042c4420bb3f04b2fec5734175f4cb9fa853daf52b7e8"; Url = "https://huggingface.co/unsloth/Qwen3.5-9B-GGUF/resolve/3885219/Qwen3.5-9B-Q4_K_M.gguf"; Desc = "Qwen3.5-9B-GGUF:Q4_K_M (5.29 GiB | ~6.2 GB RAM) - Lower-RAM 9B tier" },
    @{ Id = "qwen3.5-9b-q6_k"; File = "Qwen3.5-9B-Q6_K.gguf"; Sha = "91898433cf5ce0a8f45516a4cc3e9343b6e01d052d01f684309098c66a326c59"; Url = "https://huggingface.co/unsloth/Qwen3.5-9B-GGUF/resolve/46c7e1d/Qwen3.5-9B-Q6_K.gguf"; Desc = "Qwen3.5-9B-GGUF:Q6_K (6.95 GiB | ~7.8 GB RAM) - Default Recommended" },
    @{ Id = "qwen3.5-27b-q4_k_m"; File = "Qwen3.5-27B-Q4_K_M.gguf"; Sha = "84b5f7f112156d63836a01a69dc3f11a6ba63b10a23b8ca7a7efaf52d5a2d806"; Url = "https://huggingface.co/unsloth/Qwen3.5-27B-GGUF/resolve/3221f17/Qwen3.5-27B-Q4_K_M.gguf"; Desc = "Qwen3.5-27B-GGUF:Q4_K_M (15.59 GiB | ~17.2 GB RAM) - Pro 32GB+" },
    @{ Id = "qwen3.5-35b-a3b-q4_k_m"; File = "Qwen3.5-35B-A3B-Q4_K_M.gguf"; Sha = "3b46d1066bc91cc2d613e3bc22ce691dd77e6f0d33c9060690d24ce6de494375"; Url = "https://huggingface.co/unsloth/Qwen3.5-35B-A3B-GGUF/resolve/bc014a1/Qwen3.5-35B-A3B-Q4_K_M.gguf"; Desc = "Qwen3.5-35B-A3B-GGUF:Q4_K_M (20.50 GiB | ~22.0 GB RAM) - MoE 32GB+" }
)

$Whisper = @{ File = "ggml-large-v3-turbo.bin"; Sha = "1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69"; Url = "https://huggingface.co/ggerganov/whisper.cpp/resolve/6034871ec87c84e342efab769d4c5c06cd126db3/ggml-large-v3-turbo.bin" }
$WhisperTiny = @{ File = "ggml-tiny.bin"; Sha = ""; Url = "https://huggingface.co/ggerganov/whisper.cpp/resolve/6034871ec87c84e342efab769d4c5c06cd126db3/ggml-tiny.bin" }

function Verify-Sha256($FilePath, $ExpectedSha) {
    if (-not (Test-Path $FilePath)) { return $false }
    if ([string]::IsNullOrWhiteSpace($ExpectedSha)) {
        return ((Get-Item $FilePath).Length -gt 0)
    }
    $actual = (Get-FileHash -Path $FilePath -Algorithm SHA256).Hash.ToLower()
    return ($actual -eq $ExpectedSha.ToLower())
}

function Fetch-Model($FileName, $Sha, $Url) {
    $dest = Join-Path $ModelsDir $FileName
    if (Test-Path $dest) {
        if (Verify-Sha256 $dest $Sha) {
            Write-Host "Verified $FileName"
            return
        }
        throw "Checksum mismatch for $dest"
    }
    $part = Join-Path $ModelsDir ".$FileName.part"
    Write-Host "Downloading $FileName..."
    if (Get-Command curl.exe -ErrorAction SilentlyContinue) {
        & curl.exe -C - --fail --location --retry 5 --connect-timeout 30 --output $part $Url
        if ($LASTEXITCODE -ne 0) { throw "Failed to download $FileName" }
    } else {
        Invoke-WebRequest -Uri $Url -OutFile $part
    }
    if (-not (Verify-Sha256 $part $Sha)) {
        throw "SHA-256 verification failed for $FileName"
    }
    Move-Item -Force $part $dest
    Write-Host "Downloaded and verified $FileName"
}

function Write-Manifest($PreferredActive) {
    $installed = @()
    foreach ($item in $Catalog) {
        $p = Join-Path $ModelsDir $item.File
        if ((Test-Path $p) -and ((Get-Item $p).Length -gt 0)) {
            $installed += $item.Id
        }
    }
    $active = if ($installed -contains $PreferredActive) { $PreferredActive } elseif ($installed.Count -gt 0) { $installed[0] } else { $PreferredActive }
    $payload = @{
        active_model = $active
        activeProfileId = $active
        installed_models = $installed
        whisper_model = if (Test-Path (Join-Path $ModelsDir "ggml-large-v3-turbo.bin")) { "ggml-large-v3-turbo.bin" } else { "" }
        whisper_tiny_model = if (Test-Path (Join-Path $ModelsDir "ggml-tiny.bin")) { "ggml-tiny.bin" } else { "" }
        updated_at = (Get-Date).ToUniversalTime().ToString("o")
    }
    $payload | ConvertTo-Json -Depth 4 | Set-Content -Encoding UTF8 (Join-Path $ModelsDir "manifest.json")
}

if ($WriteManifestOnly) {
    Write-Manifest "qwen3.5-9b-q6_k"
    exit 0
}

$selected = @()
if (-not [string]::IsNullOrWhiteSpace($Models)) {
    foreach ($tok in ($Models -split ",")) {
        $t = $tok.Trim().ToLower()
        for ($i = 0; $i -lt $Catalog.Count; $i++) {
            if ($t -eq "$($i+1)" -or $t -eq $Catalog[$i].Id -or ($t -eq "default" -and $i -eq 2)) {
                $selected += $i
            }
        }
    }
} elseif ($NonInteractive) {
    $selected = @(2)
} else {
    Write-Host "Select local LLM model(s) (comma-separated, Enter for default [3]):"
    for ($i = 0; $i -lt $Catalog.Count; $i++) {
        $mark = if ($i -eq 2) { "*" } else { " " }
        Write-Host (" {0} [{1}] {2}" -f $mark, ($i + 1), $Catalog[$i].Desc)
    }
    $ans = Read-Host "Selection [3]"
    if ([string]::IsNullOrWhiteSpace($ans)) { $ans = "3" }
    foreach ($tok in ($ans -split ",")) {
        $t = $tok.Trim().ToLower()
        for ($i = 0; $i -lt $Catalog.Count; $i++) {
            if ($t -eq "$($i+1)" -or $t -eq $Catalog[$i].Id -or ($t -eq "default" -and $i -eq 2)) {
                $selected += $i
            }
        }
    }
}

if ($selected.Count -eq 0) { $selected = @(2) }

Fetch-Model $Whisper.File $Whisper.Sha $Whisper.Url
if (-not $NoTiny) {
    Fetch-Model $WhisperTiny.File $WhisperTiny.Sha $WhisperTiny.Url
}
foreach ($idx in $selected) {
    $m = $Catalog[$idx]
    Fetch-Model $m.File $m.Sha $m.Url
}

$pref = if (Test-Path (Join-Path $ModelsDir "Qwen3.5-9B-Q6_K.gguf")) { "qwen3.5-9b-q6_k" } else { $Catalog[$selected[0]].Id }
Write-Manifest $pref
