# Runs idf.py with the ESP-IDF installed by Espressif's installer (EIM), without
# having to open the "ESP-IDF PowerShell" first.
#   .\idf.ps1 set-target esp32s3      (once; or esp32 / esp32c3)
#   .\idf.ps1 build
#   .\idf.ps1 -p COM19 flash monitor
$ErrorActionPreference = 'Stop'
$eimJson = 'C:\Espressif\tools\eim_idf.json'
if (-not (Test-Path $eimJson)) { throw "ESP-IDF not found ($eimJson). Install it with Espressif's EIM installer." }
$eim = Get-Content $eimJson -Raw | ConvertFrom-Json
$idf = $eim.idfInstalled | Where-Object { $_.id -eq $eim.idfSelectedId } | Select-Object -First 1
if (-not $idf) { $idf = $eim.idfInstalled | Select-Object -First 1 }
. $idf.activationScript *> $null
Push-Location $PSScriptRoot
try {
    if (-not (Test-Path 'sdkconfig') -and $args -notcontains 'set-target') {
        throw "Choose the chip first, e.g.  .\idf.ps1 set-target esp32s3   (or esp32, esp32c3)"
    }
    & idf.py @args
    exit $LASTEXITCODE
} finally { Pop-Location }
