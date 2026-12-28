<#
.SYNOPSIS
    Starts the 3D World reconstruction server on Google Colab, opens a Cloudflare
    Quick Tunnel, and launches the local client wired to the remote server URL.

.DESCRIPTION
    Provisions or reuses a Colab runtime with a configurable accelerator (default L4),
    uploads the server workspace (and optional CrossViewAdapter weights), installs
    requirements via server/launch.py, starts cloudflared tunneling, verifies /health,
    and invokes client/launch.ps1 with VITE_SERVER_URL set to the tunnel URL.

    Secrets and environment-specific settings are read from client/.env or environment
    variables and are never hardcoded.
#>
param(
    [string]$Accelerator = "",
    [string]$Variant = "",
    [string]$Shape = "",
    [string]$ColabApiBase = "",
    [string]$ProjectId = "",
    [string]$AccessToken = "",
    [string]$RuntimeUrl = "",
    [string]$RuntimeToken = "",
    [string]$ServerRepoUrl = "",
    [string]$ServerBranch = "",
    [string]$ServerDir = "",
    [string]$ServerEnvFile = "",
    [string]$RemoteDir = "",
    [int]$LaunchTimeoutSeconds = 300,
    [switch]$SkipClient
)

$ErrorActionPreference = "Stop"
$clientDir = Split-Path -Parent $MyInvocation.MyCommand.Path

function Import-DotEnv {
    param([string]$Path)
    $values = @{}
    if (-not (Test-Path -LiteralPath $Path)) { return $values }
    foreach ($line in Get-Content -LiteralPath $Path) {
        $trimmed = $line.Trim()
        if (-not $trimmed -or $trimmed.StartsWith("#")) { continue }
        $idx = $trimmed.IndexOf("=")
        if ($idx -lt 1) { continue }
        $key = $trimmed.Substring(0, $idx).Trim()
        $val = $trimmed.Substring($idx + 1).Trim().Trim("'`"")
        $values[$key] = $val
    }
    return $values
}

function Resolve-Setting {
    param([string]$Explicit, [string]$EnvName, [hashtable]$DotEnv, [string]$Fallback = "")
    if ($Explicit) { return $Explicit }
    $envVal = [Environment]::GetEnvironmentVariable($EnvName)
    if ($envVal) { return $envVal }
    if ($DotEnv.ContainsKey($EnvName) -and $DotEnv[$EnvName]) { return $DotEnv[$EnvName] }
    return $Fallback
}

$clientEnv = Import-DotEnv (Join-Path $clientDir ".env")
$Accelerator = Resolve-Setting $Accelerator "COLAB_ACCELERATOR" $clientEnv "L4"
$Variant = Resolve-Setting $Variant "COLAB_VARIANT" $clientEnv "VARIANT_GPU"
$Shape = Resolve-Setting $Shape "COLAB_SHAPE" $clientEnv "SHAPE_STANDARD"
$ColabApiBase = Resolve-Setting $ColabApiBase "COLAB_API_BASE" $clientEnv "https://colaboratory.googleapis.com/mcp"
$ProjectId = Resolve-Setting $ProjectId "COLAB_PROJECT_ID" $clientEnv ""
$AccessToken = Resolve-Setting $AccessToken "COLAB_ACCESS_TOKEN" $clientEnv ""
$RuntimeUrl = Resolve-Setting $RuntimeUrl "COLAB_RUNTIME_URL" $clientEnv ""
$RuntimeToken = Resolve-Setting $RuntimeToken "COLAB_RUNTIME_TOKEN" $clientEnv ""
$RemoteDir = Resolve-Setting $RemoteDir "COLAB_REMOTE_DIR" $clientEnv "/content/3d_world_server"
$ServerRepoUrl = Resolve-Setting $ServerRepoUrl "COLAB_SERVER_REPO" $clientEnv ""
$ServerBranch = Resolve-Setting $ServerBranch "COLAB_SERVER_BRANCH" $clientEnv ""
$ServerDirRaw = Resolve-Setting $ServerDir "COLAB_SERVER_DIR" $clientEnv (Join-Path $clientDir "..\server")

$ServerDirResolved = if (Test-Path -LiteralPath $ServerDirRaw) { (Resolve-Path -LiteralPath $ServerDirRaw).Path } else { "" }
if (-not $ServerRepoUrl -and $ServerDirResolved) {
    $detectedUrl = (& git -C $ServerDirResolved remote get-url origin 2>$null)
    if ($LASTEXITCODE -eq 0 -and $detectedUrl) {
        $ServerRepoUrl = $detectedUrl.Trim()
    }
}
if (-not $ServerRepoUrl) {
    throw "Set COLAB_SERVER_REPO (or pass -ServerRepoUrl) with the server git repository URL."
}
if (-not $ServerEnvFile) {
    $clientServerEnv = Join-Path $clientDir "server.env"
    if (Test-Path -LiteralPath $clientServerEnv) {
        $ServerEnvFile = $clientServerEnv
    } elseif ($ServerDirResolved) {
        $candidateEnv = Join-Path $ServerDirResolved ".env"
        if (Test-Path -LiteralPath $candidateEnv) { $ServerEnvFile = $candidateEnv }
    }
}
$serverEnv = if ($ServerEnvFile) { Import-DotEnv $ServerEnvFile } else { @{} }
$sessionToken = Resolve-Setting "" "VITE_SESSION_TOKEN" $clientEnv (Resolve-Setting "" "SESSION_TOKEN" $serverEnv "")
if (-not $sessionToken) {
    $sessionToken = [guid]::NewGuid().ToString("N")
}
$serverPort = Resolve-Setting "" "PORT" $serverEnv "8000"

# 1. Acquire or reuse Colab runtime connectionInfo via Google Colab MCP + gcloud ADC
if (-not ($RuntimeUrl -and $RuntimeToken)) {
    $gcloud = Get-Command "gcloud" -ErrorAction SilentlyContinue
    if (-not $AccessToken -and $gcloud) {
        $adcOut = (& gcloud auth application-default print-access-token 2>$null)
        if ($LASTEXITCODE -eq 0 -and $adcOut) {
            $AccessToken = ($adcOut | Out-String).Trim()
        } else {
            $cliOut = (& gcloud auth print-access-token 2>$null)
            if ($LASTEXITCODE -eq 0 -and $cliOut) {
                $AccessToken = ($cliOut | Out-String).Trim()
            }
        }
    }
    if (-not $AccessToken) {
        throw "Provide COLAB_ACCESS_TOKEN or authenticate via: gcloud auth application-default login --scopes='https://www.googleapis.com/auth/cloud-platform,https://www.googleapis.com/auth/colaboratory'"
    }
    if (-not $ProjectId -and $gcloud) {
        foreach ($prop in @("billing/quota_project", "project")) {
            $val = (& gcloud config get-value $prop 2>$null | Out-String).Trim()
            if ($LASTEXITCODE -eq 0 -and $val -and $val -ne "(unset)") {
                $ProjectId = $val
                break
            }
        }
    }
    if (-not $ProjectId) {
        throw "Set COLAB_PROJECT_ID in client/.env (or pass -ProjectId) to the GCP project with colaboratory.googleapis.com enabled."
    }

    $mcpEndpoint = $ColabApiBase.TrimEnd("/")
    $apiHeaders = @{
        "Authorization"       = "Bearer $AccessToken"
        "X-Goog-User-Project" = $ProjectId
        "Content-Type"        = "application/json"
        "Accept"              = "application/json, text/event-stream"
    }

    function Invoke-ColabMcp {
        param([string]$ToolName, [hashtable]$Arguments = @{})
        $rpcBody = @{
            jsonrpc = "2.0"
            id      = [guid]::NewGuid().ToString("N")
            method  = "tools/call"
            params  = @{ name = $ToolName; arguments = $Arguments }
        } | ConvertTo-Json -Depth 8 -Compress
        $resp = Invoke-WebRequest -Method Post -Uri $mcpEndpoint -Headers $apiHeaders -Body $rpcBody -UseBasicParsing
        $raw = $resp.Content
        if ($raw -match "(?m)^data:\s*(\{.*\})\s*$") {
            $raw = $Matches[1]
        }
        $envelope = $raw | ConvertFrom-Json
        if ($envelope.error) {
            throw "Colab MCP error ($ToolName): $($envelope.error.message)"
        }
        if ($envelope.result.isError) {
            $errText = ($envelope.result.content | ForEach-Object { $_.text }) -join "`n"
            throw "Colab MCP tool failed ($ToolName): $errText"
        }
        if ($envelope.result.structuredContent) {
            return $envelope.result.structuredContent
        }
        $firstText = $envelope.result.content | Where-Object { $_.text } | Select-Object -First 1
        if ($firstText) { return ($firstText.text | ConvertFrom-Json) }
        return @{}
    }

    Write-Host "Checking existing Colab runtimes ($Variant / $Accelerator / $Shape) in project $ProjectId..."
    $listed = Invoke-ColabMcp -ToolName "list_runtimes"
    $match = $null
    if ($listed.runtimes) {
        $match = $listed.runtimes | Where-Object {
            $_.runtimeSpec.variant -eq $Variant -and
            $_.runtimeSpec.accelerator -eq $Accelerator -and
            $_.runtimeSpec.shape -eq $Shape -and
            $_.connectionInfo.url -and
            $_.connectionInfo.token
        } | Select-Object -First 1
        if (-not $match) {
            $match = $listed.runtimes | Where-Object {
                $_.runtimeSpec.variant -eq $Variant -and
                $_.connectionInfo.url -and
                $_.connectionInfo.token
            } | Select-Object -First 1
            if ($match) {
                Write-Warning "Requested accelerator '$Accelerator' not active; reusing active $($match.runtimeSpec.accelerator) runtime $($match.name)."
            }
        }
    }
    if ($match) {
        Write-Host "Reusing Colab runtime: $($match.name) ($($match.runtimeSpec.accelerator))"
        $RuntimeUrl = $match.connectionInfo.url
        $RuntimeToken = $match.connectionInfo.token
    } else {
        $candidates = @($Accelerator)
        if ($Variant -eq "VARIANT_GPU" -and $Accelerator -ne "T4") {
            $candidates += "T4"
        }
        $runtimeObj = $null
        foreach ($acc in $candidates) {
            Write-Host "Creating Colab runtime ($Variant / $acc / $Shape)..."
            try {
                $runtimeObj = Invoke-ColabMcp -ToolName "create_runtime" -Arguments @{
                    requestId = [guid]::NewGuid().ToString()
                    runtime   = @{
                        runtimeSpec = @{
                            variant     = $Variant
                            accelerator = $acc
                            shape       = $Shape
                        }
                    }
                }
                if ($acc -ne $Accelerator) {
                    Write-Warning "Provisioned fallback accelerator '$acc' because '$Accelerator' was unavailable."
                }
                break
            } catch {
                if ($acc -eq $candidates[-1]) { throw }
                Write-Warning "Could not provision '$acc' ($($_.Exception.Message)); falling back to next eligible GPU..."
            }
        }
        if (-not $runtimeObj.connectionInfo.url) {
            throw "Colab runtime creation did not return connectionInfo."
        }
        Write-Host "Created Colab runtime: $($runtimeObj.name) ($($runtimeObj.runtimeSpec.accelerator))"
        $RuntimeUrl = $runtimeObj.connectionInfo.url
        $RuntimeToken = $runtimeObj.connectionInfo.token
    }
}

$RuntimeUrl = $RuntimeUrl.TrimEnd("/")
$proxyHeaders = @{
    "X-Colab-Runtime-Proxy-Token" = $RuntimeToken
    "Content-Type"                = "application/json"
}

# 2. Upload only runtime config/contract files (server code is cloned on Colab)
$openapiSrc = Join-Path $clientDir "openapi.yaml"
if (-not (Test-Path -LiteralPath $openapiSrc)) {
    throw "Client OpenAPI contract not found at $openapiSrc"
}
Write-Host "Uploading client contract to Colab runtime..."
$openapiBody = @{
    type    = "file"
    format  = "text"
    content = [System.IO.File]::ReadAllText($openapiSrc)
} | ConvertTo-Json -Compress
Invoke-RestMethod -Method Put -Uri "$RuntimeUrl/api/contents/content/openapi.yaml" `
    -Headers $proxyHeaders -Body $openapiBody | Out-Null

$hasServerEnv = $false
if ($ServerEnvFile -and (Test-Path -LiteralPath $ServerEnvFile)) {
    Write-Host "Uploading server environment file to Colab runtime..."
    $envBody = @{
        type    = "file"
        format  = "text"
        content = [System.IO.File]::ReadAllText($ServerEnvFile)
    } | ConvertTo-Json -Compress
    Invoke-RestMethod -Method Put -Uri "$RuntimeUrl/api/contents/content/server.env" `
        -Headers $proxyHeaders -Body $envBody | Out-Null
    $hasServerEnv = $true
}

# 3. Run remote bootstrap (git clone server repo, install via server/launch.py, start cloudflared tunnel)
$remoteScript = @"
import os, re, shutil, subprocess, sys, time, urllib.request
from pathlib import Path

remote_dir = Path($($RemoteDir | ConvertTo-Json))
repo_url = $($ServerRepoUrl | ConvertTo-Json)
branch = $($ServerBranch | ConvertTo-Json)
if remote_dir.exists():
    shutil.rmtree(remote_dir)
clone_cmd = ['git', 'clone', '--depth', '1']
if branch:
    clone_cmd += ['--branch', branch]
clone_cmd += [repo_url, str(remote_dir)]
subprocess.run(clone_cmd, check=True)

shutil.copy2('/content/openapi.yaml', remote_dir / 'openapi.yaml')
uploaded_env = Path('/content/server.env')
env_path = remote_dir / '.env'
env_lines = uploaded_env.read_text().splitlines() if ($($hasServerEnv.ToString()) and uploaded_env.is_file()) else []
env_map = {}
for line in env_lines:
    s = line.strip()
    if s and not s.startswith('#') and '=' in s:
        k, v = s.split('=', 1)
        env_map[k.strip()] = v.strip()

env_map['HOST'] = '127.0.0.1'
env_map['PORT'] = str($($serverPort | ConvertTo-Json))
env_map['SESSION_TOKEN'] = $($sessionToken | ConvertTo-Json)
env_map['CLIENT_CONTRACT'] = str(remote_dir / 'openapi.yaml')
env_map.setdefault('DATA_DIR', str(remote_dir / 'data'))
env_map.setdefault('MODEL_DEVICE', 'cuda')
env_path.write_text('\n'.join(f'{k}={v}' for k, v in env_map.items()) + '\n')

if not shutil.which('cloudflared'):
    urllib.request.urlretrieve(
        'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64',
        '/usr/local/bin/cloudflared',
    )
    os.chmod('/usr/local/bin/cloudflared', 0o755)

subprocess.run(['pkill', '-f', '3d_world_server/main.py'], check=False)
subprocess.run(['pkill', '-f', '3d_world_server/launch.py'], check=False)

url_file = Path('/content/3d_world_tunnel_url.txt')
existing_tunnel = url_file.read_text().strip() if url_file.is_file() else ''
tunnel_alive = (
    existing_tunnel.startswith('https://')
    and subprocess.run(['pgrep', '-f', 'cloudflared tunnel'], stdout=subprocess.DEVNULL).returncode == 0
)
if not tunnel_alive:
    subprocess.run(['pkill', '-f', 'cloudflared tunnel'], check=False)
    url_file.unlink(missing_ok=True)

subprocess.run([sys.executable, '-m', 'pip', 'install', '-q', '-r', str(remote_dir / 'requirements.txt')], check=True)

server_log = open('/content/3d_world_server.log', 'wb')
server_proc = subprocess.Popen(
    [sys.executable, str(remote_dir / 'launch.py'), '--skip-install'],
    cwd=str(remote_dir),
    stdout=server_log,
    stderr=subprocess.STDOUT,
)

port = int(env_map['PORT'])
token = env_map.get('SESSION_TOKEN', '')
deadline = time.monotonic() + $LaunchTimeoutSeconds
while time.monotonic() < deadline:
    if server_proc.poll() is not None:
        raise RuntimeError(Path('/content/3d_world_server.log').read_text(errors='replace'))
    try:
        req = urllib.request.Request(f'http://127.0.0.1:{port}/health', headers={'Authorization': f'Bearer {token}'})
        with urllib.request.urlopen(req, timeout=5) as resp:
            if resp.status == 200:
                break
    except Exception:
        time.sleep(1)
else:
    raise TimeoutError('Server did not become healthy in time')

if tunnel_alive:
    url = existing_tunnel
else:
    tunnel_log_path = Path('/content/3d_world_tunnel.log')
    tunnel_log = open(tunnel_log_path, 'wb')
    tunnel_proc = subprocess.Popen(
        ['cloudflared', 'tunnel', '--url', f'http://127.0.0.1:{port}'],
        stdout=tunnel_log,
        stderr=subprocess.STDOUT,
    )

    url = None
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        if tunnel_proc.poll() is not None:
            raise RuntimeError(tunnel_log_path.read_text(errors='replace'))
        text = tunnel_log_path.read_text(errors='replace')
        m = re.search(r'https://[a-z0-9-]+\.trycloudflare\.com\b', text)
        if m:
            url = m.group(0)
            break
        time.sleep(1)
    if not url:
        raise TimeoutError('Cloudflare tunnel URL not found')
    url_file.write_text(url)

print('TUNNEL_URL=' + url, flush=True)
"@

Write-Host "Uploading remote bootstrap script..."
$scriptBody = @{
    type    = "file"
    format  = "text"
    content = $remoteScript
} | ConvertTo-Json -Compress
Invoke-RestMethod -Method Put -Uri "$RuntimeUrl/api/contents/content/start_3d_world_server.py" `
    -Headers $proxyHeaders -Body $scriptBody | Out-Null

# Execute via Jupyter kernel WebSocket (with HTTP polling fallback for proxy drops)
$execHelper = @'
import asyncio, json, sys, time, urllib.error, urllib.request, uuid
import websockets

url, token, remote_script_path, timeout_s = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4])
headers = {"X-Colab-Runtime-Proxy-Token": token}
session_uuid = str(uuid.uuid4())
req = urllib.request.Request(
    f"{url}/api/sessions",
    data=json.dumps({"path": "launch.ipynb", "type": "notebook", "kernel": {"name": "python3"}}).encode(),
    headers={**headers, "Content-Type": "application/json"},
    method="POST",
)
with urllib.request.urlopen(req, timeout=30) as resp:
    session = json.loads(resp.read().decode())
kernel_id = session["kernel"]["id"]
ws_url = (
    url.replace("https://", "wss://").replace("http://", "ws://")
    + f"/api/kernels/{kernel_id}/channels?session_id={session_uuid}"
)
remote_code = (
    f"import subprocess, sys; "
    f"subprocess.Popen([sys.executable, {remote_script_path!r}], "
    f"stdout=open('/content/3d_world_bootstrap.log', 'wb'), stderr=subprocess.STDOUT)"
)

async def trigger():
    async with websockets.connect(
        ws_url, additional_headers=headers, origin=url, ping_interval=None, max_size=None
    ) as ws:
        msg_id = str(uuid.uuid4())
        await ws.send(json.dumps({
            "channel": "shell",
            "header": {"msg_id": msg_id, "username": "launcher", "session": session_uuid, "msg_type": "execute_request", "version": "5.3"},
            "parent_header": {},
            "metadata": {},
            "content": {"code": remote_code, "silent": False, "store_history": False},
            "buffers": [],
        }))
        while True:
            raw_msg = await ws.recv()
            if isinstance(raw_msg, bytes):
                continue
            msg = json.loads(raw_msg)
            if msg.get("parent_header", {}).get("msg_id") != msg_id:
                continue
            if msg.get("msg_type") == "execute_reply":
                if msg["content"].get("status") != "ok":
                    raise RuntimeError(str(msg["content"]))
                return

asyncio.run(trigger())

deadline = time.monotonic() + timeout_s
while time.monotonic() < deadline:
    try:
        r = urllib.request.Request(f"{url}/files/content/3d_world_tunnel_url.txt", headers=headers)
        with urllib.request.urlopen(r, timeout=10) as resp:
            tunnel = resp.read().decode().strip()
            if tunnel.startswith("https://"):
                print("TUNNEL_URL=" + tunnel, flush=True)
                sys.exit(0)
    except urllib.error.HTTPError as exc:
        if exc.code != 404:
            raise
    time.sleep(2)
raise TimeoutError("Timed out waiting for /content/3d_world_tunnel_url.txt on Colab")
'@

Write-Host "Starting server and tunnel on Colab..."
$helperPath = Join-Path ([System.IO.Path]::GetTempPath()) ("colab-exec-" + [guid]::NewGuid().ToString("N") + ".py")
try {
    Set-Content -LiteralPath $helperPath -Value $execHelper -Encoding UTF8
    $outputLines = & python $helperPath $RuntimeUrl $RuntimeToken "/content/start_3d_world_server.py" $LaunchTimeoutSeconds
    if ($LASTEXITCODE -ne 0) {
        throw "Remote Colab server startup failed."
    }
} finally {
    Remove-Item -LiteralPath $helperPath -Force -ErrorAction SilentlyContinue
}

$tunnelUrl = ($outputLines | Select-String -Pattern "^TUNNEL_URL=(https://\S+)$" | ForEach-Object { $_.Matches[0].Groups[1].Value } | Select-Object -Last 1)
if (-not $tunnelUrl) {
    throw "Could not extract TUNNEL_URL from Colab output."
}

Write-Host "Waiting for tunnel DNS and /health reachability ($tunnelUrl)..."
$dnsDeadline = (Get-Date).AddSeconds(60)
$reachable = $false
while ((Get-Date) -lt $dnsDeadline) {
    $status = (& curl.exe -s -o NUL -w "%{http_code}" --max-time 8 -H "Authorization: Bearer $sessionToken" "$tunnelUrl/health" 2>$null)
    if ($status -eq "200") {
        $reachable = $true
        break
    }
    & ipconfig /flushdns 2>$null | Out-Null
    Start-Sleep -Seconds 2
}
if (-not $reachable) {
    throw "Tunnel $tunnelUrl did not become reachable from this machine within 60 seconds."
}

$dotEnvPath = Join-Path $clientDir ".env"
$dotEnvLines = if (Test-Path -LiteralPath $dotEnvPath) { [System.Collections.Generic.List[string]](Get-Content -LiteralPath $dotEnvPath) } else { [System.Collections.Generic.List[string]]::new() }
foreach ($pair in @(@("VITE_SERVER_URL", $tunnelUrl), @("VITE_SESSION_TOKEN", $sessionToken))) {
    $k = $pair[0]; $v = $pair[1]; $updated = $false
    for ($i = 0; $i -lt $dotEnvLines.Count; $i++) {
        if ($dotEnvLines[$i] -match "^\s*$k\s*=") { $dotEnvLines[$i] = "$k=$v"; $updated = $true; break }
    }
    if (-not $updated) { $dotEnvLines.Add("$k=$v") }
}
if (-not ($dotEnvLines | Where-Object { $_ -match "^\s*VITE_REQUEST_TIMEOUT\s*=\s*\S+" })) {
    for ($i = 0; $i -lt $dotEnvLines.Count; $i++) {
        if ($dotEnvLines[$i] -match "^\s*VITE_REQUEST_TIMEOUT\s*=") { $dotEnvLines[$i] = "VITE_REQUEST_TIMEOUT=300"; break }
    }
}
[System.IO.File]::WriteAllLines($dotEnvPath, $dotEnvLines, (New-Object System.Text.UTF8Encoding($false)))
Remove-Item -LiteralPath (Join-Path $clientDir ".env.local") -Force -ErrorAction SilentlyContinue

Write-Host ""
Write-Host "Colab server is live at: $tunnelUrl"
if ($SkipClient) {
    Write-Host "Skipping local client startup (-SkipClient)."
    return
}

Write-Host "Launching local client connected to $tunnelUrl..."
$launchScript = Join-Path $clientDir "launch.ps1"
$launchParams = @{ ServerUrl = $tunnelUrl }
if ($sessionToken) { $launchParams["SessionToken"] = $sessionToken }
& $launchScript @launchParams
