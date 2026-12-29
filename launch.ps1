<#
.SYNOPSIS
    Launches the Vite client dev server and the local human tracking HTTP control service.

.DESCRIPTION
    Optionally writes VITE_SERVER_URL and VITE_SESSION_TOKEN into client/.env, removes stale
    override files/environment variables, stops any existing listeners on the local service ports
    (tracking port, 8765, and 5173), starts human_tracking/server.py and the Vite dev server, and
    terminates both child process trees when either exits or the script is interrupted.

.PARAMETER TrackingHost
    Host for the local human tracking HTTP server (optional; defaults to TRACKING_HOST env var or server.py default).

.PARAMETER TrackingPort
    Port for the local human tracking HTTP server (optional; defaults to TRACKING_PORT env var or server.py default).

.PARAMETER ServerUrl
    Backend reconstruction server URL to write to client/.env as VITE_SERVER_URL (optional; defaults to VITE_SERVER_URL env var).

.PARAMETER SessionToken
    Bearer session token to write to client/.env as VITE_SESSION_TOKEN (optional; defaults to VITE_SESSION_TOKEN env var).
#>
param(
    [string]$TrackingHost = $env:TRACKING_HOST,
    [string]$TrackingPort = $env:TRACKING_PORT,
    [string]$ServerUrl = $env:VITE_SERVER_URL,
    [string]$SessionToken = $env:VITE_SESSION_TOKEN
)

$ErrorActionPreference = "Stop"
$clientDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$trackingDir = Join-Path $clientDir "human_tracking"

if ($ServerUrl -or $SessionToken) {
    $dotEnvPath = Join-Path $clientDir ".env"
    $dotEnvLines = if (Test-Path -LiteralPath $dotEnvPath) { [System.Collections.Generic.List[string]](Get-Content -LiteralPath $dotEnvPath) } else { [System.Collections.Generic.List[string]]::new() }
    $updates = @()
    if ($ServerUrl) { $updates += , @("VITE_SERVER_URL", $ServerUrl) }
    if ($SessionToken) { $updates += , @("VITE_SESSION_TOKEN", $SessionToken) }
    foreach ($pair in $updates) {
        $k = $pair[0]; $v = $pair[1]; $updated = $false
        for ($i = 0; $i -lt $dotEnvLines.Count; $i++) {
            if ($dotEnvLines[$i] -match "^\s*$k\s*=") { $dotEnvLines[$i] = "$k=$v"; $updated = $true; break }
        }
        if (-not $updated) { $dotEnvLines.Add("$k=$v") }
    }
    [System.IO.File]::WriteAllLines($dotEnvPath, $dotEnvLines, (New-Object System.Text.UTF8Encoding($false)))
}
Remove-Item -LiteralPath (Join-Path $clientDir ".env.local") -Force -ErrorAction SilentlyContinue
Remove-Item Env:VITE_SERVER_URL -ErrorAction SilentlyContinue
Remove-Item Env:VITE_SESSION_TOKEN -ErrorAction SilentlyContinue

$processes = New-Object System.Collections.Generic.List[System.Diagnostics.Process]

<#
.SYNOPSIS
    Forcefully terminates a process and all of its child processes.
.PARAMETER ProcessId
    OS process ID to terminate along with its descendants.
#>
function Stop-ProcessTree {
    param([int]$ProcessId)
    & taskkill /PID $ProcessId /T /F 2>$null | Out-Null
}

<#
.SYNOPSIS
    Stops any existing processes listening on the specified local TCP ports.
.PARAMETER Ports
    Array of local TCP port numbers whose owning listener processes should be terminated.
#>
function Stop-PortListeners {
    param([int[]]$Ports)
    $listeners = Get-NetTCPConnection -LocalPort $Ports -State Listen -ErrorAction SilentlyContinue
    $pids = @($listeners | Select-Object -ExpandProperty OwningProcess -Unique | Where-Object { $_ -and $_ -ne $PID })
    foreach ($owningPid in $pids) {
        Write-Host "Stopping existing process on local service port (PID $owningPid)..."
        Stop-ProcessTree -ProcessId $owningPid
    }
    if ($pids.Count -gt 0) {
        Start-Sleep -Milliseconds 400
    }
}

<#
.SYNOPSIS
    Stops all background processes recorded in the script-scoped `$processes` list.
#>
function Stop-LaunchedProcesses {
    foreach ($proc in $processes) {
        if ($null -ne $proc -and -not $proc.HasExited) {
            try {
                Stop-ProcessTree -ProcessId $proc.Id
            } catch {
                Write-Warning "Failed to stop process $($proc.Id): $($_.Exception.Message)"
            }
        }
    }
}

try {
    $effectiveTrackingPort = if ($TrackingPort) { [int]$TrackingPort } else { 8766 }
    Stop-PortListeners -Ports @($effectiveTrackingPort, 8765, 5173)

    $trackingArgs = @("server.py")
    if ($TrackingHost) { $trackingArgs += @("--host", $TrackingHost) }
    if ($TrackingPort) { $trackingArgs += @("--port", $TrackingPort) }

    Write-Host "Starting human tracking service..."
    $trackingProc = Start-Process -FilePath "python" -ArgumentList $trackingArgs `
        -WorkingDirectory $trackingDir -NoNewWindow -PassThru
    $processes.Add($trackingProc)

    $npmCmd = if (Get-Command "npm.cmd" -ErrorAction SilentlyContinue) { "npm.cmd" } else { "npm" }
    Write-Host "Starting client dev server..."
    $clientProc = Start-Process -FilePath $npmCmd -ArgumentList @("run", "dev") `
        -WorkingDirectory $clientDir -NoNewWindow -PassThru
    $processes.Add($clientProc)

    Write-Host ""
    Write-Host "Running services:"
    Write-Host "  - Human tracking (PID $($trackingProc.Id))"
    Write-Host "  - Client         (PID $($clientProc.Id))"
    Write-Host "Press Ctrl+C to stop all services."

    while ($true) {
        Start-Sleep -Milliseconds 500
        if ($trackingProc.HasExited) {
            Write-Warning "Human tracking service exited with code $($trackingProc.ExitCode)."
            break
        }
        if ($clientProc.HasExited) {
            Write-Warning "Client dev server exited with code $($clientProc.ExitCode)."
            break
        }
    }
} finally {
    Write-Host "Stopping launched services..."
    Stop-LaunchedProcesses
}
