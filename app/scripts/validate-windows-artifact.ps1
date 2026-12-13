#Requires -Version 5.1

param(
  [switch]$SkipNpmCi,
  [switch]$SkipInstallerBuild,
  [switch]$RequireAuthenticode,
  [switch]$RequireUpdaterSignature
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

if ($env:OS -ne "Windows_NT") {
  throw "validate-windows-artifact.ps1 must run on Windows."
}
if ($SkipInstallerBuild -and ($RequireAuthenticode -or $RequireUpdaterSignature)) {
  throw "-RequireAuthenticode and -RequireUpdaterSignature need an installer build; remove -SkipInstallerBuild."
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

function Assert-Dir($Path, $Message) {
  if (-not (Test-Path -LiteralPath $Path -PathType Container)) {
    throw $Message
  }
}

function Assert-WindowsGuiExecutable($Path) {
  $Stream = [System.IO.File]::OpenRead($Path)
  $Reader = New-Object System.IO.BinaryReader -ArgumentList $Stream
  try {
    if ($Reader.ReadUInt16() -ne 0x5A4D) {
      throw "Not a PE executable (missing MZ header): $Path"
    }
    $Stream.Position = 0x3C
    $PeOffset = $Reader.ReadInt32()
    $Stream.Position = $PeOffset
    if ($Reader.ReadUInt32() -ne 0x00004550) {
      throw "Not a PE executable (missing PE header): $Path"
    }
    $OptionalHeaderOffset = $PeOffset + 24
    $Stream.Position = $OptionalHeaderOffset
    $Magic = $Reader.ReadUInt16()
    if ($Magic -notin @(0x010B, 0x020B)) {
      throw "Unsupported PE optional-header magic 0x$($Magic.ToString('X4')): $Path"
    }
    $Stream.Position = $OptionalHeaderOffset + 68
    $Subsystem = $Reader.ReadUInt16()
    if ($Subsystem -ne 2) {
      throw "Windows app executable is not a GUI-subsystem binary (subsystem=$Subsystem): $Path"
    }
  } finally {
    $Reader.Dispose()
    $Stream.Dispose()
  }
}

function Test-Authenticode($Path, [bool]$Required) {
  try {
    $Signature = Get-AuthenticodeSignature -LiteralPath $Path -ErrorAction Stop
  } catch {
    $InspectionError = $_.Exception.Message
    try {
      $Certificate = [System.Security.Cryptography.X509Certificates.X509Certificate]::CreateFromSignedFile($Path)
      $FallbackStatus = "an embedded signing certificate is present ($($Certificate.Subject)), but its trust could not be validated"
    } catch {
      $FallbackStatus = "no readable embedded Authenticode certificate is present"
    }
    $Message = "Authenticode inspection is unavailable for ${Path}: $FallbackStatus. Get-AuthenticodeSignature failed: $InspectionError"
    if ($Required) {
      throw $Message
    }
    Write-Warning $Message
    return
  }
  if ($Signature.Status -eq [System.Management.Automation.SignatureStatus]::Valid) {
    Write-Host "Valid Authenticode signature: $Path"
    Write-Host "  Signer: $($Signature.SignerCertificate.Subject)"
    return
  }

  $Message = "Authenticode is not valid for ${Path}: $($Signature.Status) - $($Signature.StatusMessage)"
  if ($Required) {
    throw $Message
  }
  Write-Warning $Message
}

if (-not $SkipNpmCi) {
  Run "npm.cmd" @("ci")
}

Run "npm.cmd" @("run", "prepare:runtime-resources")

$RuntimeRoot = Join-Path $Root ".runtime-resources\node_modules"
$NodeExe = Join-Path $RuntimeRoot "node\bin\node.exe"
$OpenCliEntry = Join-Path $RuntimeRoot "@jackwener\opencli\dist\src\main.js"

Assert-File $NodeExe "Missing bundled Windows node.exe at $NodeExe"
Assert-File $OpenCliEntry "Missing bundled OpenCLI entry at $OpenCliEntry"
Run $NodeExe @("--version")
Run $NodeExe @($OpenCliEntry, "--version")

$FrontendLeaks = @(
  "@base-ui",
  "@heroui",
  "@react-aria",
  "@tauri-apps\api",
  "@tauri-apps\plugin-updater",
  "framer-motion",
  "lucide-react",
  "react",
  "react-dom"
)
foreach ($Package in $FrontendLeaks) {
  $PackagePath = Join-Path $RuntimeRoot $Package
  if (Test-Path -LiteralPath $PackagePath) {
    throw "Frontend package leaked into runtime resources: $PackagePath"
  }
}

Run "npm.cmd" @("run", "typecheck")
# Test in the same profile as the native bundle so Cargo can reuse the compiled
# dependency graph instead of rebuilding it once for debug and once for release.
Run "cargo.exe" @("test", "--manifest-path", "src-tauri\Cargo.toml", "--release", "--lib")

if (-not $SkipInstallerBuild) {
  $BuildArguments = @("run", "build:windows:native", "--", "-SkipRuntimePreparation")
  if ($RequireUpdaterSignature) {
    $BuildArguments += "-CreateUpdaterArtifacts"
  }
  Run "npm.cmd" $BuildArguments

  $AppExe = Join-Path $Root "src-tauri\target\release\opencli-app.exe"
  Assert-File $AppExe "Missing Windows app executable at $AppExe"
  Assert-WindowsGuiExecutable $AppExe

  $NsisDir = Join-Path $Root "src-tauri\target\release\bundle\nsis"
  Assert-Dir $NsisDir "Missing NSIS bundle directory at $NsisDir"

  $Package = Get-Content -LiteralPath (Join-Path $Root "package.json") -Raw | ConvertFrom-Json
  $WinArch = if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64" -or [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture -eq "Arm64") { "arm64" } else { "x64" }
  $Installer = Get-Item -LiteralPath (Join-Path $NsisDir "OpenCLIApp_$($Package.version)_${WinArch}-setup.exe")
  if ($Installer.Length -lt 10MB) {
    throw "NSIS installer is unexpectedly small: $($Installer.FullName) ($($Installer.Length) bytes)"
  }
  if ($RequireUpdaterSignature) {
    Assert-File "$($Installer.FullName).sig" "Missing updater signature for $($Installer.FullName)"
  }

  Test-Authenticode $AppExe $RequireAuthenticode
  Test-Authenticode $Installer.FullName $RequireAuthenticode

  Write-Host "Validated Windows app executable: $AppExe"
  Write-Host "Validated NSIS installer: $($Installer.FullName)"
}

Write-Host "Windows artifact validation passed."
