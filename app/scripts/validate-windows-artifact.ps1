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

function Assert-PeMachine($Path, [string]$ExpectedArch, [switch]$RequireGuiSubsystem) {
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
    $Machine = $Reader.ReadUInt16()
    if ($ExpectedArch) {
      $ExpectedMachine = if ($ExpectedArch -eq "arm64") { 0xAA64 } else { 0x8664 }
      if ($Machine -ne $ExpectedMachine) {
        throw "PE architecture mismatch for ${Path}: expected 0x$($ExpectedMachine.ToString('X4')) ($ExpectedArch), got 0x$($Machine.ToString('X4'))"
      }
    }
    if ($RequireGuiSubsystem) {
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
    }
  } finally {
    $Reader.Dispose()
    $Stream.Dispose()
  }
}

function Assert-AppEmbedsFrontend($Path) {
  $Bytes = [System.IO.File]::ReadAllBytes($Path)
  $Ascii = [System.Text.Encoding]::ASCII.GetString($Bytes)
  $RequiredPatterns = @(
    @{ Pattern = 'tauri://localhost'; Description = "Tauri's production app protocol" },
    @{ Pattern = '/index\.html'; Description = 'the frontend index.html' },
    @{ Pattern = '/assets/SettingsApp-[A-Za-z0-9._-]+\.js'; Description = 'Settings frontend assets' },
    @{ Pattern = '/assets/WizardApp-[A-Za-z0-9._-]+\.js'; Description = 'Wizard frontend assets' },
    @{ Pattern = '/assets/[A-Za-z0-9._-]+\.css'; Description = 'frontend CSS assets' }
  )
  foreach ($Check in $RequiredPatterns) {
    if ($Ascii -notmatch $Check.Pattern) {
      throw "Windows app binary does not appear to embed $($Check.Description) (missing pattern '$($Check.Pattern)'): $Path"
    }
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

$WinArch = if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64" -or [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture -eq "Arm64") { "arm64" } else { "x64" }
$RuntimeRoot = Join-Path $Root ".runtime-resources\node_modules"
$NodeExe = Join-Path $RuntimeRoot "node\bin\node.exe"
$OpenCliEntry = Join-Path $RuntimeRoot "@jackwener\opencli\dist\src\main.js"
$MonorepoRoot = (Resolve-Path (Join-Path $Root "..")).Path

Assert-File $NodeExe "Missing bundled Windows node.exe at $NodeExe"
Assert-PeMachine $NodeExe $WinArch
Assert-File $OpenCliEntry "Missing bundled OpenCLI entry at $OpenCliEntry"
Run $NodeExe @("--version")
Run $NodeExe @($OpenCliEntry, "--version")

$ExpectedOpenCliVersion = (Get-Content -LiteralPath (Join-Path $MonorepoRoot "package.json") -Raw | ConvertFrom-Json).version
$BundledOpenCliVersion = (Get-Content -LiteralPath (Join-Path $RuntimeRoot "@jackwener\opencli\package.json") -Raw | ConvertFrom-Json).version
if ($ExpectedOpenCliVersion -ne $BundledOpenCliVersion) {
  throw "Bundled OpenCLI version mismatch: monorepo=$ExpectedOpenCliVersion bundled=$BundledOpenCliVersion"
}

$SmokeConfigDir = Join-Path ([System.IO.Path]::GetTempPath()) "opencli-validate-$PID"
New-Item -ItemType Directory -Path $SmokeConfigDir -Force | Out-Null
$PrevConfigDir = $env:OPENCLI_CONFIG_DIR
try {
  $env:OPENCLI_CONFIG_DIR = $SmokeConfigDir
  $ListJson = (& $NodeExe $OpenCliEntry list --limit 1 -f json) | Out-String
  if ($LASTEXITCODE -ne 0) {
    throw "Bundled OpenCLI 'list --limit 1 -f json' exited with code $LASTEXITCODE"
  }
  $ParsedList = $ListJson | ConvertFrom-Json
  if (-not $ParsedList.ok -or -not $ParsedList.data -or @($ParsedList.data.commands).Count -ne 1 -or -not $ParsedList.data.commands[0].command) {
    throw "Bundled OpenCLI 'list --limit 1 -f json' returned unexpected payload: $ListJson"
  }
  $CatalogJson = (& $NodeExe $OpenCliEntry list --catalog --site hackernews -f json) | Out-String
  if ($LASTEXITCODE -ne 0) {
    throw "Bundled OpenCLI 'list --catalog --site hackernews -f json' exited with code $LASTEXITCODE"
  }
  $ParsedCatalog = $CatalogJson | ConvertFrom-Json
  if (-not $ParsedCatalog.ok -or @($ParsedCatalog.data).Count -eq 0 -or $ParsedCatalog.data[0].site -ne "hackernews" -or -not $ParsedCatalog.data[0].origin) {
    throw "Bundled OpenCLI 'list --catalog --site hackernews -f json' returned unexpected payload: $CatalogJson"
  }
} finally {
  if ($null -eq $PrevConfigDir) {
    Remove-Item Env:OPENCLI_CONFIG_DIR -ErrorAction SilentlyContinue
  } else {
    $env:OPENCLI_CONFIG_DIR = $PrevConfigDir
  }
  Remove-Item -LiteralPath $SmokeConfigDir -Recurse -Force -ErrorAction SilentlyContinue
}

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

$ProtectedOpenCliPrefixes = @(
  (Join-Path $RuntimeRoot "@jackwener\opencli\clis"),
  (Join-Path $RuntimeRoot "@jackwener\opencli\skills")
)
$LeakedTestDir = Get-ChildItem -LiteralPath $RuntimeRoot -Recurse -Directory -ErrorAction SilentlyContinue |
  Where-Object {
    if ($_.Name -in @("__tests__", "__fixtures__")) { return $true }
    if ($_.Name -notin @("test", "tests")) { return $false }
    foreach ($Prefix in $ProtectedOpenCliPrefixes) {
      if ($_.FullName -eq $Prefix -or $_.FullName.StartsWith("$Prefix\", [System.StringComparison]::OrdinalIgnoreCase)) {
        return $false
      }
    }
    return $true
  } |
  Select-Object -First 1
if ($LeakedTestDir) {
  throw "Test/fixture directory leaked into runtime resources: $($LeakedTestDir.FullName)"
}
$LeakedTestFile = Get-ChildItem -LiteralPath $RuntimeRoot -Recurse -File -ErrorAction SilentlyContinue |
  Where-Object { $_.Name -like "*.test.*" -or $_.Name -like "*.spec.*" } |
  Select-Object -First 1
if ($LeakedTestFile) {
  throw "Test file leaked into runtime resources: $($LeakedTestFile.FullName)"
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
  Assert-PeMachine $AppExe $WinArch -RequireGuiSubsystem
  Assert-AppEmbedsFrontend $AppExe

  $NsisDir = Join-Path $Root "src-tauri\target\release\bundle\nsis"
  Assert-Dir $NsisDir "Missing NSIS bundle directory at $NsisDir"

  $Package = Get-Content -LiteralPath (Join-Path $Root "package.json") -Raw | ConvertFrom-Json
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
