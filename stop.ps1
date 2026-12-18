$ErrorActionPreference = "SilentlyContinue"
$ProjectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$PidsDir = Join-Path $ProjectRoot ".pids"

foreach ($name in @("app.pid", "whisper_tiny.pid", "whisper.pid", "llama.pid")) {
    $pf = Join-Path $PidsDir $name
    if (Test-Path $pf) {
        $raw = (Get-Content $pf -TotalCount 1).Trim()
        if ($raw -match "^\d+$") {
            Stop-Process -Id ([int]$raw) -Force -ErrorAction SilentlyContinue
        }
        Remove-Item $pf -Force -ErrorAction SilentlyContinue
    }
}
Write-Host "Stopped VoiceNoteTaker owned services."
