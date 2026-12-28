<#
.SYNOPSIS
    Launches the Vite client dev server and the local human tracking HTTP control service.

.PARAMETER TrackingHost
    Host for the local human tracking HTTP server (optional; defaults to TRACKING_HOST env var or server.py default).

.PARAMETER TrackingPort
    Port for the local human tracking HTTP server (optional; defaults to TRACKING_PORT env var or server.py default).
#>
param(
    [string]$TrackingHost = $env:TRACKING_HOST,
    [string]$TrackingPort = $env:TRACKING_PORT,
    [string]$ServerUrl = $env:VITE_SERVER_URL,
    [string]$SessionToken = $env:VITE_SESSION_TOKEN
)

if ($ServerUrl) { $env:VITE_SERVER_URL = $ServerUrl }
if ($SessionToken) { $env:VITE_SESSION_TOKEN = $SessionToken }

$ErrorActionPreference = "Stop"
$clientDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$trackingDir = Join-Path $clientDir "human_tracking"

$processes = New-Object System.Collections.Generic.List[System.Diagnostics.Process]

function Stop-LaunchedProcesses {
    foreach ($proc in $processes) {
        if ($null -ne $proc -and -not $proc.HasExited) {
            try {
                Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
            } catch {
                Write-Warning "Failed to stop process $($proc.Id): $($_.Exception.Message)"
            }
        }
    }
}

try {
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
