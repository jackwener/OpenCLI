#Requires -Version 5.1

param(
  [switch]$CreateUpdaterArtifacts,
  [switch]$SkipRuntimePreparation
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

if ($env:OS -ne "Windows_NT") {
  throw "build-windows-native.ps1 must run on Windows. Use build-windows-installer.sh for the macOS cross-build."
}

$Root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
Set-Location $Root

function Run($File, [string[]]$Arguments) {
  Write-Host "==> $File $($Arguments -join ' ')"
  & $File @Arguments
  if ($LASTEXITCODE -ne 0) {
    throw "$File exited with code $LASTEXITCODE"
  }
}

function Assert-File($Path, $Message) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
    throw $Message
  }
}

if ($CreateUpdaterArtifacts) {
  if (-not $env:TAURI_SIGNING_PRIVATE_KEY -and -not $env:TAURI_SIGNING_PRIVATE_KEY_PATH) {
    throw "Set TAURI_SIGNING_PRIVATE_KEY or TAURI_SIGNING_PRIVATE_KEY_PATH when requesting Windows updater artifacts."
  }
  if (-not $env:TAURI_SIGNING_PRIVATE_KEY -and $env:TAURI_SIGNING_PRIVATE_KEY_PATH) {
    Assert-File $env:TAURI_SIGNING_PRIVATE_KEY_PATH "Missing Tauri signing key at $($env:TAURI_SIGNING_PRIVATE_KEY_PATH)"
    $env:TAURI_SIGNING_PRIVATE_KEY = Get-Content -LiteralPath $env:TAURI_SIGNING_PRIVATE_KEY_PATH -Raw
  }
}

$Package = Get-Content -LiteralPath (Join-Path $Root "package.json") -Raw | ConvertFrom-Json
$Version = $Package.version
$WinArch = if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64" -or [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture -eq "Arm64") { "arm64" } else { "x64" }
$AppExe = Join-Path $Root "src-tauri\target\release\opencli-app.exe"
$Installer = Join-Path $Root "src-tauri\target\release\bundle\nsis\OpenCLIApp_${Version}_${WinArch}-setup.exe"
$BundleConfig = if ($CreateUpdaterArtifacts) {
  '{"bundle":{"createUpdaterArtifacts":true}}'
} else {
  '{"bundle":{"createUpdaterArtifacts":false}}'
}
$BundleConfigPath = Join-Path ([System.IO.Path]::GetTempPath()) "opencli-tauri-bundle-$PID.json"
[System.IO.File]::WriteAllText(
  $BundleConfigPath,
  $BundleConfig,
  (New-Object System.Text.UTF8Encoding($false))
)

try {
  if (-not $SkipRuntimePreparation) {
    Run "npm.cmd" @("run", "prepare:runtime-resources")
  }
  Remove-Item -LiteralPath $Installer, "$Installer.sig" -Force -ErrorAction SilentlyContinue
  # Passing inline JSON through Windows PowerShell -> npx.cmd strips its
  # quotes. A temporary UTF-8 config file preserves the JSON exactly.
  $TauriBuildArgs = @("tauri", "build", "--bundles", "nsis", "--ci")
  if ($CreateUpdaterArtifacts) {
    $TauriBuildArgs += @("--config", (Join-Path $Root "src-tauri\tauri.release.conf.json"))
  }
  $TauriBuildArgs += @("--config", $BundleConfigPath)
  Run "npx.cmd" $TauriBuildArgs

  Assert-File $AppExe "Missing native Windows app executable at $AppExe"
  Assert-File $Installer "Missing native Windows NSIS installer at $Installer"
  if ((Get-Item -LiteralPath $Installer).Length -lt 10MB) {
    throw "NSIS installer is unexpectedly small: $Installer"
  }

  if ($CreateUpdaterArtifacts) {
    Assert-File "$Installer.sig" "Missing Windows updater signature at $Installer.sig"
  }
} finally {
  Remove-Item -LiteralPath $BundleConfigPath -Force -ErrorAction SilentlyContinue
}

Write-Host "Built native Windows app: $AppExe"
Write-Host "Built native Windows installer: $Installer"
if ($CreateUpdaterArtifacts) {
  Write-Host "Built Windows updater signature: $Installer.sig"
}
