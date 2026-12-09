#Requires -Version 5.1

param(
  [string]$Installer,
  [int]$TimeoutSeconds = 60,
  [switch]$ConfirmTakeover,
  [switch]$ValidateCliInstallBranches,
  [switch]$DisposableHost
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

if ($env:OS -ne "Windows_NT") {
  throw "smoke-windows-installer.ps1 must run on Windows."
}
if (-not $DisposableHost -and $env:CI -ne "true") {
  throw "Installer smoke mutates installed-app state. Run on a disposable host with -DisposableHost."
}

$Root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
Set-Location $Root

function Assert-File($Path, $Message) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
    throw $Message
  }
}

function Get-OpenCliAppUninstallEntry() {
  $Roots = @(
    "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*",
    "HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*",
    "HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*"
  )
  foreach ($RegistryRoot in $Roots) {
    $Entries = @(Get-ItemProperty -Path $RegistryRoot -ErrorAction SilentlyContinue)
    foreach ($Entry in $Entries) {
      $DisplayName = $Entry.PSObject.Properties["DisplayName"]
      if ($DisplayName -and $DisplayName.Value -eq "OpenCLIApp") {
        return $Entry
      }
    }
  }
  return $null
}

function Get-PropertyValue($Object, [string]$Name) {
  if (-not $Object) {
    return $null
  }
  $Property = $Object.PSObject.Properties[$Name]
  if ($Property) {
    return $Property.Value
  }
  return $null
}

function Resolve-InstalledAppExe($Entry) {
  $Candidates = @()
  $InstallLocation = Get-PropertyValue $Entry "InstallLocation"
  if ($InstallLocation) {
    $InstallLocation = $InstallLocation.ToString().Trim('"')
    $Candidates += @(
      (Join-Path $InstallLocation "opencli-app.exe"),
      (Join-Path $InstallLocation "OpenCLIApp.exe")
    )
  }
  $Candidates += @(
    (Join-Path $env:LOCALAPPDATA "OpenCLIApp\opencli-app.exe"),
    (Join-Path $env:LOCALAPPDATA "OpenCLIApp\OpenCLIApp.exe"),
    (Join-Path $env:LOCALAPPDATA "Programs\OpenCLIApp\opencli-app.exe"),
    (Join-Path $env:LOCALAPPDATA "Programs\OpenCLIApp\OpenCLIApp.exe"),
    (Join-Path $env:ProgramFiles "OpenCLIApp\opencli-app.exe"),
    (Join-Path $env:ProgramFiles "OpenCLIApp\OpenCLIApp.exe")
  )
  foreach ($Candidate in $Candidates) {
    if (Test-Path -LiteralPath $Candidate -PathType Leaf) {
      return (Resolve-Path -LiteralPath $Candidate).Path
    }
  }
  throw "NSIS completed but the installed OpenCLIApp executable could not be resolved."
}

function Invoke-Uninstaller($Entry) {
  if (-not $Entry) {
    Write-Warning "OpenCLIApp uninstall registry entry was not found; the disposable host may retain the test install."
    return
  }
  $Command = Get-PropertyValue $Entry "QuietUninstallString"
  if (-not $Command) {
    $Command = Get-PropertyValue $Entry "UninstallString"
  }
  if (-not $Command) {
    Write-Warning "OpenCLIApp uninstall registry entry has no uninstall command."
    return
  }

  $Match = [regex]::Match($Command, '^\s*"([^"]+)"\s*(.*)$')
  if ($Match.Success) {
    $Uninstaller = $Match.Groups[1].Value
    $Arguments = $Match.Groups[2].Value
  } else {
    $Match = [regex]::Match($Command, '^\s*(\S+)\s*(.*)$')
    if (-not $Match.Success) {
      Write-Warning "Could not parse OpenCLIApp uninstall command: $Command"
      return
    }
    $Uninstaller = $Match.Groups[1].Value
    $Arguments = $Match.Groups[2].Value
  }
  if ($Arguments -notmatch '(^|\s)/S($|\s)') {
    $Arguments = "$Arguments /S".Trim()
  }
  if (-not (Test-Path -LiteralPath $Uninstaller -PathType Leaf)) {
    Write-Warning "OpenCLIApp uninstaller does not exist at $Uninstaller"
    return
  }
  Write-Host "==> $Uninstaller $Arguments"
  $Process = Start-Process -FilePath $Uninstaller -ArgumentList $Arguments -Wait -PassThru
  if ($Process.ExitCode -ne 0) {
    Write-Warning "OpenCLIApp uninstaller exited with code $($Process.ExitCode)."
  }
}

if (-not $Installer) {
  $Package = Get-Content -LiteralPath (Join-Path $Root "package.json") -Raw | ConvertFrom-Json
  $Installer = Join-Path $Root "src-tauri\target\release\bundle\nsis\OpenCLIApp_$($Package.version)_x64-setup.exe"
}
$ResolvedInstaller = (Resolve-Path -LiteralPath $Installer).Path
Assert-File $ResolvedInstaller "Missing NSIS installer at $ResolvedInstaller"

$InstalledEntry = $null
try {
  Write-Host "==> $ResolvedInstaller /S"
  $InstallProcess = Start-Process -FilePath $ResolvedInstaller -ArgumentList "/S" -Wait -PassThru
  if ($InstallProcess.ExitCode -ne 0) {
    throw "NSIS installer exited with code $($InstallProcess.ExitCode)"
  }

  $Deadline = (Get-Date).AddSeconds(30)
  while (-not $InstalledEntry -and (Get-Date) -lt $Deadline) {
    $InstalledEntry = Get-OpenCliAppUninstallEntry
    if (-not $InstalledEntry) {
      Start-Sleep -Milliseconds 500
    }
  }
  $InstalledAppExe = Resolve-InstalledAppExe $InstalledEntry
  Write-Host "Installed OpenCLIApp executable: $InstalledAppExe"

  $SmokeArguments = @{
    AppExe = $InstalledAppExe
    TimeoutSeconds = $TimeoutSeconds
  }
  if ($ConfirmTakeover) {
    $SmokeArguments["ConfirmTakeover"] = $true
  }
  if ($ValidateCliInstallBranches) {
    $SmokeArguments["ValidateCliInstallBranches"] = $true
  }
  & (Join-Path $PSScriptRoot "smoke-windows-install.ps1") @SmokeArguments
  Write-Host "Windows NSIS install and installed-app smoke validation passed."
} finally {
  if (-not $InstalledEntry) {
    $InstalledEntry = Get-OpenCliAppUninstallEntry
  }
  Invoke-Uninstaller $InstalledEntry
}
