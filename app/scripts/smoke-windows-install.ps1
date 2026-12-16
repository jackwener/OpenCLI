#Requires -Version 5.1

param(
  [string]$AppExe,
  [int]$TimeoutSeconds = 45,
  [switch]$SkipCliInstall,
  [switch]$ConfirmTakeover,
  [switch]$ValidateCliInstallBranches,
  [switch]$SkipAutostartToggle,
  [switch]$LeaveAutostartEnabled,
  [switch]$LeaveAppRunning
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

if ($env:OS -ne "Windows_NT") {
  throw "smoke-windows-install.ps1 must run on Windows."
}

$Root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$SupportDir = Join-Path $env:LOCALAPPDATA "BrowserBridge"
$PortFile = Join-Path $SupportDir "server-port"
$TokenFile = Join-Path $SupportDir "server-token"
$ShimPath = Join-Path $env:LOCALAPPDATA "Microsoft\WindowsApps\opencli.cmd"
$RunKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
$RunValueName = "OpenCLIApp"
$ManagedShimMarker = "OPENCLIAPP_MANAGED_SHIM"

function Format-RunCommand([string]$ExePath) {
  return "`"$ExePath`""
}

function Assert-File($Path, $Message) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
    throw $Message
  }
}

function Resolve-AppExePath([string]$RequestedPath) {
  if ($RequestedPath) {
    return (Resolve-Path -LiteralPath $RequestedPath).Path
  }

  $Candidates = @(
    (Join-Path $env:LOCALAPPDATA "OpenCLIApp\opencli-app.exe"),
    (Join-Path $env:LOCALAPPDATA "OpenCLIApp\OpenCLIApp.exe"),
    (Join-Path $env:LOCALAPPDATA "Programs\OpenCLIApp\opencli-app.exe"),
    (Join-Path $env:LOCALAPPDATA "Programs\OpenCLIApp\OpenCLIApp.exe"),
    (Join-Path $env:ProgramFiles "OpenCLIApp\opencli-app.exe"),
    (Join-Path $env:ProgramFiles "OpenCLIApp\OpenCLIApp.exe"),
    (Join-Path (Resolve-Path (Join-Path $PSScriptRoot "..")).Path "src-tauri\target\release\opencli-app.exe")
  )

  foreach ($Candidate in $Candidates) {
    if (Test-Path -LiteralPath $Candidate -PathType Leaf) {
      return $Candidate
    }
  }

  throw "Could not find OpenCLIApp executable. Pass -AppExe <path>."
}

function Read-AuthToken() {
  Assert-File $TokenFile "Missing BrowserBridge server auth token file at $TokenFile"
  $Content = Get-Content -LiteralPath $TokenFile -Raw
  $Raw = if ($null -eq $Content) { "" } else { $Content.Trim() }
  if ([string]::IsNullOrWhiteSpace($Raw)) {
    throw "BrowserBridge server auth token file is empty at $TokenFile"
  }
  return $Raw
}

function Invoke-Protocol(
  $Port,
  $Target,
  $Method,
  $Params,
  [string]$AuthToken = $null,
  [switch]$OmitAuthToken
) {
  $EffectiveToken = $null
  if (-not $OmitAuthToken) {
    $EffectiveToken = if ($PSBoundParameters.ContainsKey("AuthToken")) { $AuthToken } else { Read-AuthToken }
  }
  $Client = New-Object System.Net.Sockets.TcpClient
  try {
    $Client.ReceiveTimeout = 5000
    $Client.SendTimeout = 5000
    $Client.Connect("127.0.0.1", [int]$Port)
    $Stream = $Client.GetStream()
    $Utf8NoBom = New-Object System.Text.UTF8Encoding -ArgumentList $false
    $Utf8 = [System.Text.Encoding]::UTF8
    $Writer = New-Object System.IO.StreamWriter -ArgumentList $Stream, $Utf8NoBom
    $Reader = New-Object System.IO.StreamReader -ArgumentList $Stream, $Utf8
    $Payload = @{
      v = 1
      id = "windows_smoke_$([System.Guid]::NewGuid().ToString("N"))"
      kind = "request"
      target = $Target
      method = $Method
      params = $Params
    }
    if (-not $OmitAuthToken) {
      $Payload["authToken"] = $EffectiveToken
    }
    $Request = $Payload | ConvertTo-Json -Compress -Depth 20
    $Writer.WriteLine($Request)
    $Writer.Flush()
    $Line = $Reader.ReadLine()
    if (-not $Line) {
      throw "BrowserBridge returned an empty protocol response."
    }
    return ($Line | ConvertFrom-Json)
  } finally {
    $Client.Close()
  }
}

function Read-Port() {
  Assert-File $PortFile "Missing BrowserBridge server port file at $PortFile"
  $Content = Get-Content -LiteralPath $PortFile -Raw
  $Raw = if ($null -eq $Content) { "" } else { $Content.Trim() }
  $Port = 0
  if (-not [int]::TryParse($Raw, [ref]$Port)) {
    throw "BrowserBridge server port file is not an integer: $Raw"
  }
  if ($Port -lt 19826 -or $Port -gt 19835) {
    throw "BrowserBridge server port is outside the Windows app range: $Port"
  }
  return $Port
}

function Wait-AppStatus($Deadline) {
  $LastError = $null
  while ((Get-Date) -lt $Deadline) {
    try {
      if ((Test-Path -LiteralPath $PortFile -PathType Leaf) -and (Test-Path -LiteralPath $TokenFile -PathType Leaf)) {
        $Port = Read-Port
        $Status = Invoke-Protocol $Port "app" "app.status" @{}
        if ($Status.ok -and $Status.result.appName -eq "OpenCLIApp") {
          return [pscustomobject]@{
            Port = $Port
            Status = $Status
          }
        }
      }
    } catch {
      $LastError = $_.Exception.Message
    }
    Start-Sleep -Milliseconds 500
  }
  throw "OpenCLIApp app server did not become ready within $TimeoutSeconds seconds. Last error: $LastError"
}

function Invoke-AppJsonCommand([int]$Port, [string[]]$Arguments) {
  Write-Host "==> core.command.run $($Arguments -join ' ')"
  $Response = Invoke-Protocol $Port "core" "command.run" @{
    args = $Arguments
    cwd = $Root
    stdin = @()
    timeoutMs = $null
  }
  if (-not $Response.ok) {
    throw "App command protocol failed: $($Response.error.message)"
  }
  $Result = $Response.result
  if ($Result.exitCode -ne 0) {
    $FailureOutput = @($Result.stdout, $Result.stderr) |
      Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
    throw "App command failed with exit code $($Result.exitCode): $(($FailureOutput -join [System.Environment]::NewLine).Trim())"
  }
  return ($Result.stdout | ConvertFrom-Json)
}

function Invoke-NativeProcess([string]$FileName, [string]$Arguments) {
  # Run native executables via ProcessStartInfo so stderr output never triggers
  # PS 5.1 terminating NativeCommandError under ErrorActionPreference=Stop,
  # never contaminates stdout JSON, and never leaks a non-zero $LASTEXITCODE
  # into the caller shell (e.g., when `where.exe` returns 1 on a clean PATH).
  $Psi = New-Object System.Diagnostics.ProcessStartInfo
  $Psi.FileName = $FileName
  $Psi.Arguments = $Arguments
  $Psi.UseShellExecute = $false
  $Psi.RedirectStandardOutput = $true
  $Psi.RedirectStandardError = $true
  $Psi.CreateNoWindow = $true
  $Proc = New-Object System.Diagnostics.Process
  $Proc.StartInfo = $Psi
  [void]$Proc.Start()
  $StdoutTask = $Proc.StandardOutput.ReadToEndAsync()
  $StderrTask = $Proc.StandardError.ReadToEndAsync()
  $Proc.WaitForExit()
  $Stdout = $StdoutTask.GetAwaiter().GetResult().Trim()
  $Stderr = $StderrTask.GetAwaiter().GetResult().Trim()
  $Combined = (@($Stdout, $Stderr) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }) -join [System.Environment]::NewLine
  return [pscustomobject]@{
    ExitCode = $Proc.ExitCode
    Stdout = $Stdout
    Stderr = $Stderr
    Output = $Combined
  }
}

function Invoke-ShimCommand([string[]]$Arguments) {
  Write-Host "==> $ShimPath $($Arguments -join ' ')"
  $QuotedArgs = @($Arguments | ForEach-Object {
    if ($_ -match '[\s"&|<>^]') { "`"$($_ -replace '"', '\"')`"" } else { $_ }
  }) -join " "
  return Invoke-NativeProcess -FileName "cmd.exe" -Arguments "/d /c `"`"$ShimPath`" $QuotedArgs`""
}

function Assert-NoOpenCliOnPath() {
  $Result = Invoke-NativeProcess -FileName "where.exe" -Arguments "opencli"
  if ($Result.ExitCode -eq 0) {
    throw "Expected a clean PATH without opencli, but found: $($Result.Stdout)"
  }
  if ($Result.ExitCode -ne 1) {
    throw "where.exe failed while checking the clean PATH (exit $($Result.ExitCode)): $($Result.Output)"
  }
}

$ResolvedAppExe = Resolve-AppExePath $AppExe
Assert-File $ResolvedAppExe "OpenCLIApp executable not found at $ResolvedAppExe"
Write-Host "Using OpenCLIApp executable: $ResolvedAppExe"

$StartedProcess = $null
$OriginalPath = $env:Path
$OriginalShimBackup = $null
$HadOriginalShim = $false
$CliInstallBranchesValidated = $false
try {
  if ($ValidateCliInstallBranches) {
    if ($SkipCliInstall) {
      throw "-ValidateCliInstallBranches cannot be combined with -SkipCliInstall."
    }
    if ($ConfirmTakeover) {
      throw "-ValidateCliInstallBranches cannot be combined with -ConfirmTakeover; the takeover branch must remain unconfirmed."
    }

    $HadOriginalShim = Test-Path -LiteralPath $ShimPath -PathType Leaf
    if ($HadOriginalShim) {
      $OriginalShimBackup = [System.IO.Path]::GetTempFileName()
      Copy-Item -LiteralPath $ShimPath -Destination $OriginalShimBackup -Force
      Remove-Item -LiteralPath $ShimPath -Force
    }

    Assert-NoOpenCliOnPath

    $ShimParent = Split-Path -Parent $ShimPath
    New-Item -ItemType Directory -Path $ShimParent -Force | Out-Null
    Set-Content -LiteralPath $ShimPath -Encoding ASCII -Value "@echo off`r`nREM OPENCLI_SMOKE_UNMANAGED_SHIM`r`nexit /b 0`r`n"
  }

  $Deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  try {
    $Initial = Wait-AppStatus -Deadline ((Get-Date).AddSeconds(2))
    Write-Host "Using already-running OpenCLIApp on port $($Initial.Port)."
  } catch {
    Write-Host "Starting OpenCLIApp..."
    $StartedProcess = Start-Process -FilePath $ResolvedAppExe -PassThru
  }

  $Ready = Wait-AppStatus -Deadline $Deadline
  $Port = $Ready.Port
  $Status = $Ready.Status
  if ($Status.result.controlEndpoint -ne "tcp://127.0.0.1:$Port") {
    throw "Unexpected control endpoint: $($Status.result.controlEndpoint)"
  }
  if ($Status.result.cliShim -ne $ShimPath) {
    throw "Unexpected CLI shim path from app.status: $($Status.result.cliShim)"
  }
  if ($Status.result.environment.platform -ne "windows") {
    throw "Unexpected platform from app.status: $($Status.result.environment.platform)"
  }
  if ($Status.result.environment.capabilities.keepAwake -ne $false) {
    throw "app.status unexpectedly reports keepAwake capability on Windows."
  }
  if ($Status.result.environment.capabilities.privilegedUninstall -ne $false) {
    throw "app.status unexpectedly reports privilegedUninstall capability on Windows."
  }
  Write-Host "OpenCLIApp TCP endpoint is ready: $($Status.result.controlEndpoint)"

  $UnauthResponse = Invoke-Protocol $Port "app" "app.status" @{} -OmitAuthToken
  if ($UnauthResponse.ok -or $UnauthResponse.error.code -ne "protocol.unauthorized") {
    throw "Unauthenticated loopback TCP request was not rejected with protocol.unauthorized: $($UnauthResponse | ConvertTo-Json -Compress)"
  }
  $WrongTokenResponse = Invoke-Protocol $Port "app" "app.status" @{} -AuthToken "0000000000000000000000000000000000000000000000000000000000000000"
  if ($WrongTokenResponse.ok -or $WrongTokenResponse.error.code -ne "protocol.unauthorized") {
    throw "Wrong-token loopback TCP request was not rejected with protocol.unauthorized: $($WrongTokenResponse | ConvertTo-Json -Compress)"
  }
  Write-Host "Loopback TCP auth token enforcement verified (missing & invalid tokens rejected)."

  if ($ValidateCliInstallBranches) {
    # Startup auto-install waits 750ms. Keep the unmanaged fixture in place
    # until that one-shot background repair has observed the takeover guard.
    Start-Sleep -Seconds 2
    $Takeover = Invoke-AppJsonCommand $Port @("app-install-cli")
    if ($Takeover.kind -ne "takeoverConfirmationRequired") {
      throw "Expected takeoverConfirmationRequired with a constructed existing CLI, got $($Takeover.kind): $($Takeover.message)"
    }
    $UnmanagedShimSource = Get-Content -LiteralPath $ShimPath -Raw
    if ($UnmanagedShimSource.Contains($ManagedShimMarker)) {
      throw "Takeover probe unexpectedly replaced the unmanaged shim without confirmation."
    }
    Write-Host "CLI install branch validated: takeoverConfirmationRequired"

    Remove-Item -LiteralPath $ShimPath -Force
    Assert-NoOpenCliOnPath
    $CleanInstall = Invoke-AppJsonCommand $Port @("app-install-cli")
    if ($CleanInstall.kind -ne "installed") {
      throw "Expected installed on a clean PATH, got $($CleanInstall.kind): $($CleanInstall.message)"
    }
    Assert-File $ShimPath "Clean CLI install did not create the managed WindowsApps shim."
    $InstalledShimSource = Get-Content -LiteralPath $ShimPath -Raw
    if (-not $InstalledShimSource.Contains($ManagedShimMarker)) {
      throw "Clean CLI install did not create a current OpenCLIApp managed shim."
    }
    Write-Host "CLI install branch validated: installed"
    $CliInstallBranchesValidated = $true
  }

  if (-not $SkipCliInstall -and -not $CliInstallBranchesValidated) {
    $InstallArgs = @("app-install-cli")
    if ($ConfirmTakeover) {
      $InstallArgs += "--confirm-takeover"
    }
    $Install = Invoke-AppJsonCommand $Port $InstallArgs
    if ($Install.kind -eq "takeoverConfirmationRequired") {
      throw "CLI install requires takeover confirmation. Re-run with -ConfirmTakeover if this host is disposable. $($Install.message)"
    }
    if ($Install.kind -notin @("installed", "alreadyInstalled")) {
      throw "Unexpected CLI install outcome: $($Install.kind) - $($Install.message)"
    }
    Write-Host "CLI shim install outcome: $($Install.kind)"
  }

  Assert-File $ShimPath "Missing managed WindowsApps shim at $ShimPath"
  $ShimSource = Get-Content -LiteralPath $ShimPath -Raw
  if (-not $ShimSource.Contains($ManagedShimMarker)) {
    throw "WindowsApps shim does not contain the current OpenCLIApp managed marker."
  }

  $ShimStatus = Invoke-ShimCommand @("app-status")
  if ($ShimStatus.ExitCode -ne 0 -or $ShimStatus.Output -notmatch "OpenCLIApp app server running") {
    throw "opencli.cmd app-status failed: $($ShimStatus.Output)"
  }
  if ($ShimStatus.Output -notmatch "Platform: windows") {
    throw "opencli.cmd app-status did not report Windows platform: $($ShimStatus.Output)"
  }
  if ($ShimStatus.Output -notmatch "Capability keep awake: false") {
    throw "opencli.cmd app-status did not report unsupported keep-awake capability: $($ShimStatus.Output)"
  }
  if ($ShimStatus.Output -notmatch "Capability privileged uninstall: false") {
    throw "opencli.cmd app-status did not report unsupported privileged uninstall capability: $($ShimStatus.Output)"
  }

  $ShimVersion = Invoke-ShimCommand @("--version")
  if ($ShimVersion.ExitCode -ne 0 -or -not $ShimVersion.Output) {
    throw "opencli.cmd --version failed: $($ShimVersion.Output)"
  }
  Write-Host "Bundled OpenCLI version: $($ShimVersion.Output)"

  $ShimList = Invoke-ShimCommand @("list", "--limit", "1", "-f", "json")
  if ($ShimList.ExitCode -ne 0 -or -not $ShimList.Stdout) {
    throw "opencli.cmd list --limit 1 -f json failed: $($ShimList.Output)"
  }
  $ParsedList = $ShimList.Stdout | ConvertFrom-Json
  if (-not $ParsedList.ok -or -not $ParsedList.data -or @($ParsedList.data.commands).Count -ne 1 -or -not $ParsedList.data.commands[0].command) {
    throw "opencli.cmd list --limit 1 -f json returned unexpected payload: $($ShimList.Stdout)"
  }
  Write-Host "Bundled OpenCLI list smoke passed (first command: $($ParsedList.data.commands[0].command))."

  $Snapshot = Invoke-Protocol $Port "app" "state.snapshot" @{}
  if (-not $Snapshot.ok) {
    throw "state.snapshot failed: $($Snapshot.error.message)"
  }
  if (-not $Snapshot.result.runtime.available) {
    throw "Bundled runtime is not available in state snapshot."
  }
  if ($Snapshot.result.cli.expectedPath -ne $ShimPath) {
    throw "State snapshot CLI path mismatch: $($Snapshot.result.cli.expectedPath)"
  }
  if ($Snapshot.result.settings.serverEndpoint -ne "tcp://127.0.0.1:$Port") {
    throw "State snapshot server endpoint mismatch: $($Snapshot.result.settings.serverEndpoint)"
  }
  if ($Snapshot.result.environment.platform -ne "windows") {
    throw "State snapshot environment platform mismatch: $($Snapshot.result.environment.platform)"
  }
  if ($Snapshot.result.environment.capabilities.keepAwake -ne $false) {
    throw "Windows state snapshot unexpectedly reports keepAwake capability."
  }
  if ($Snapshot.result.environment.capabilities.privilegedUninstall -ne $false) {
    throw "Windows state snapshot unexpectedly reports privilegedUninstall capability."
  }
  if (-not $Snapshot.result.environment.skillTargets.claude -or $Snapshot.result.environment.skillTargets.claude -notlike "*\.claude\skills") {
    throw "State snapshot Claude skill target mismatch: $($Snapshot.result.environment.skillTargets.claude)"
  }
  if (-not $Snapshot.result.environment.skillTargets.agents -or $Snapshot.result.environment.skillTargets.agents -notlike "*\.agents\skills") {
    throw "State snapshot Agents skill target mismatch: $($Snapshot.result.environment.skillTargets.agents)"
  }

  if (-not $SkipAutostartToggle) {
    $OriginalAutostart = Invoke-AppJsonCommand $Port @("app-autostart-status")
    $EnableAutostart = Invoke-AppJsonCommand $Port @("app-autostart-enable")
    if (-not $EnableAutostart.enabled) {
      throw "Autostart enable did not report enabled=true: $($EnableAutostart.message)"
    }
    if ($EnableAutostart.appPath -ne $ResolvedAppExe) {
      throw "Autostart status appPath mismatch. Expected $ResolvedAppExe but got $($EnableAutostart.appPath)"
    }
    $RunValue = (Get-ItemProperty -Path $RunKey -Name $RunValueName -ErrorAction Stop).$RunValueName
    $ExpectedRunValue = Format-RunCommand $ResolvedAppExe
    if ($RunValue -ne $ExpectedRunValue) {
      throw "HKCU Run value mismatch. Expected $ExpectedRunValue but got $RunValue"
    }
    Write-Host "HKCU Run value validated: $RunValue"

    if (-not $OriginalAutostart.enabled -and -not $LeaveAutostartEnabled) {
      $DisableAutostart = Invoke-AppJsonCommand $Port @("app-autostart-disable")
      if ($DisableAutostart.enabled) {
        throw "Autostart disable did not report enabled=false: $($DisableAutostart.message)"
      }
      Write-Host "Restored autostart to disabled state."
    }
  }

  Write-Host "Windows installed-app smoke validation passed."
} finally {
  $env:Path = $OriginalPath
  if ($StartedProcess -and -not $LeaveAppRunning) {
    # Stop both the app and any bundled OpenCLI daemon before NSIS uninstall runs
    # so live handles to opencli-app.exe or bundled node.exe cannot block directory removal.
    try {
      Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:19825/shutdown" -Headers @{ "X-OpenCLI" = "1" } -TimeoutSec 2 | Out-Null
    } catch {
      # Daemon may not be running; best-effort cleanup.
    }
    Stop-Process -Id $StartedProcess.Id -Force -ErrorAction SilentlyContinue
    try {
      [void]$StartedProcess.WaitForExit(5000)
    } catch {
      # Already exited.
    }
  }
  if ($ValidateCliInstallBranches) {
    Remove-Item -LiteralPath $ShimPath -Force -ErrorAction SilentlyContinue
    if ($HadOriginalShim -and $OriginalShimBackup) {
      $ShimParent = Split-Path -Parent $ShimPath
      New-Item -ItemType Directory -Path $ShimParent -Force | Out-Null
      Copy-Item -LiteralPath $OriginalShimBackup -Destination $ShimPath -Force
    }
    if ($OriginalShimBackup) {
      Remove-Item -LiteralPath $OriginalShimBackup -Force -ErrorAction SilentlyContinue
    }
  }
}
