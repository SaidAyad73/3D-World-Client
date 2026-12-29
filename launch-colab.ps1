<#
.SYNOPSIS
    Starts the 3D World reconstruction server on Google Colab, opens an ngrok
    tunnel, and launches the local client wired to the remote server URL.

.DESCRIPTION
    Provisions or reuses a Colab runtime matching the exact requested variant,
    accelerator, and shape (default VARIANT_GPU / L4 / SHAPE_STANDARD) with no
    silent fallback to another runtime or accelerator. Clones the server
    repository on Colab, runs server/launch.py, opens an ngrok tunnel, polls
    /content/3d_world_status.json for progress or immediate failure details,
    verifies /health locally, and invokes client/launch.ps1 with VITE_SERVER_URL.

    Secrets and environment-specific settings are read from client/.env or environment
    variables and are never hardcoded.

.PARAMETER Accelerator
    Colab accelerator identifier (e.g., L4, A100, G4, T4). Overrides COLAB_ACCELERATOR.
.PARAMETER Variant
    Colab compute variant (e.g., VARIANT_GPU). Overrides COLAB_VARIANT.
.PARAMETER Shape
    Colab runtime memory shape (e.g., SHAPE_STANDARD, SHAPE_HIGHMEM). Overrides COLAB_SHAPE.
.PARAMETER ColabApiBase
    Colab MCP HTTP endpoint base URL. Overrides COLAB_API_BASE.
.PARAMETER ProjectId
    GCP project ID with colaboratory.googleapis.com enabled. Overrides COLAB_PROJECT_ID.
.PARAMETER AccessToken
    OAuth bearer token for Colab MCP. Falls back to gcloud ADC/CLI if omitted.
.PARAMETER RuntimeUrl
    Existing Colab runtime proxy URL (skips runtime lookup/creation when paired with RuntimeToken).
.PARAMETER RuntimeToken
    Proxy token for an existing Colab runtime URL.
.PARAMETER ServerRepoUrl
    Git repository URL cloned onto Colab. Defaults to the local server repo origin remote.
.PARAMETER ServerBranch
    Optional git branch to clone from ServerRepoUrl.
.PARAMETER ServerDir
    Path to the local server checkout used to infer the git remote and default .env.
.PARAMETER ServerEnvFile
    Path to the server environment file uploaded to Colab as /content/server.env.
.PARAMETER RemoteDir
    Target directory on Colab where the server repository is cloned.
.PARAMETER LaunchTimeoutSeconds
    Maximum seconds to wait for remote server startup and tunnel readiness.
.PARAMETER SkipClient
    Verify the remote server and tunnel, update client/.env, and exit without starting the local client.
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
    [int]$LaunchTimeoutSeconds = 900,
    [switch]$SkipClient
)

$ErrorActionPreference = "Stop"
$clientDir = Split-Path -Parent $MyInvocation.MyCommand.Path

function Import-DotEnv {
    <#
    .SYNOPSIS
        Parse KEY=VALUE pairs from a .env file into a hashtable, ignoring blanks and comments.
    #>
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
    <#
    .SYNOPSIS
        Resolve a setting from explicit parameter, process environment, .env hashtable, or fallback.
    #>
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
$ngrokAuthToken = Resolve-Setting "" "NGROK_AUTHTOKEN" $serverEnv (Resolve-Setting "" "NGROK_AUTHTOKEN" $clientEnv ([Environment]::GetEnvironmentVariable("NGROK_AUTHTOKEN", "User")))
if (-not $ngrokAuthToken) {
    throw "Set NGROK_AUTHTOKEN in your environment (or client/server.env) before running launch-colab.ps1."
}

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
        <#
        .SYNOPSIS
            Call a Google Colab MCP tool over JSON-RPC and throw loudly on transport or tool errors.
        #>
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
    }
    if ($match) {
        Write-Host "Reusing Colab runtime: $($match.name) ($Variant / $Accelerator / $Shape)"
        $RuntimeUrl = $match.connectionInfo.url
        $RuntimeToken = $match.connectionInfo.token
    } else {
        Write-Host "No active runtime matches $Variant / $Accelerator / $Shape. Creating one..."
        $runtimeObj = Invoke-ColabMcp -ToolName "create_runtime" -Arguments @{
            requestId = [guid]::NewGuid().ToString()
            runtime   = @{
                runtimeSpec = @{
                    variant     = $Variant
                    accelerator = $Accelerator
                    shape       = $Shape
                }
            }
        }
        if (-not $runtimeObj.connectionInfo.url -or -not $runtimeObj.connectionInfo.token) {
            throw "Colab runtime creation for $Variant / $Accelerator / $Shape did not return connectionInfo."
        }
        $actualAcc = $runtimeObj.runtimeSpec.accelerator
        $actualVar = $runtimeObj.runtimeSpec.variant
        $actualShape = $runtimeObj.runtimeSpec.shape
        if ($actualVar -ne $Variant -or $actualAcc -ne $Accelerator -or $actualShape -ne $Shape) {
            throw "Colab returned runtime $actualVar / $actualAcc / $actualShape instead of requested $Variant / $Accelerator / $Shape."
        }
        Write-Host "Created Colab runtime: $($runtimeObj.name) ($actualVar / $actualAcc / $actualShape)"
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

# 3. Run remote bootstrap (clone server repo, run server/launch.py, start ngrok tunnel)
$launchNonce = [guid]::NewGuid().ToString("N")
$remoteScript = @"
import json, os, shutil, subprocess, sys, tarfile, time, traceback, urllib.request
from pathlib import Path

nonce = $($launchNonce | ConvertTo-Json)
remote_dir = Path($($RemoteDir | ConvertTo-Json))
repo_url = $($ServerRepoUrl | ConvertTo-Json)
branch = $($ServerBranch | ConvertTo-Json)
status_file = Path('/content/3d_world_status.json')
server_log_path = Path('/content/3d_world_server.log')
tunnel_log_path = Path('/content/3d_world_tunnel.log')
current_stage = 'initializing'

def set_status(state, stage, tunnel_url='', error=''):
    global current_stage
    current_stage = stage
    payload = {
        'nonce': nonce,
        'state': state,
        'stage': stage,
        'tunnel_url': tunnel_url,
        'error': error,
        'updated_at': time.time(),
    }
    tmp = status_file.with_suffix('.tmp')
    tmp.write_text(json.dumps(payload), encoding='utf-8')
    tmp.replace(status_file)

def tail_text(path, limit=2000):
    if not path.is_file():
        return ''
    return path.read_text(encoding='utf-8', errors='replace')[-limit:]

try:
    set_status('running', 'stopping_previous_processes')
    for pattern in (
        f'{remote_dir}/main.py',
        f'{remote_dir}/launch.py',
        'ngrok http',
    ):
        subprocess.run(['pkill', '-f', pattern], check=False)
    time.sleep(1)

    set_status('running', 'cloning_server_repo')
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
    env_map.setdefault('DATA_DIR', '/content/3d_world_data')
    env_map.setdefault('MODEL_DEVICE', 'cuda')
    env_path.write_text('\n'.join(f'{k}={v}' for k, v in env_map.items()) + '\n')

    set_status('running', 'configuring_ngrok')
    if not shutil.which('ngrok'):
        tgz = Path('/tmp/ngrok.tgz')
        urllib.request.urlretrieve(
            'https://bin.equinox.io/c/bNyj1mQVY4c/ngrok-v3-stable-linux-amd64.tgz',
            str(tgz),
        )
        with tarfile.open(tgz, 'r:gz') as tf:
            tf.extractall('/usr/local/bin')
        os.chmod('/usr/local/bin/ngrok', 0o755)
        tgz.unlink(missing_ok=True)
    subprocess.run(['ngrok', 'config', 'add-authtoken', $($ngrokAuthToken | ConvertTo-Json)], check=True)

    set_status('running', 'starting_server')
    subprocess.run([sys.executable, '-m', 'pip', 'install', '-q', 'python-dotenv'], check=True)

    server_log = open(server_log_path, 'wb')
    server_proc = subprocess.Popen(
        [sys.executable, str(remote_dir / 'launch.py')],
        cwd=str(remote_dir),
        stdout=server_log,
        stderr=subprocess.STDOUT,
        start_new_session=True,
    )

    port = int(env_map['PORT'])
    token = env_map.get('SESSION_TOKEN', '')
    deadline = time.monotonic() + $LaunchTimeoutSeconds
    while time.monotonic() < deadline:
        if server_proc.poll() is not None:
            raise RuntimeError(f'Server exited with code {server_proc.returncode}:\n' + tail_text(server_log_path))
        try:
            req = urllib.request.Request(
                f'http://127.0.0.1:{port}/health',
                headers={'Authorization': f'Bearer {token}'},
            )
            with urllib.request.urlopen(req, timeout=5) as resp:
                if resp.status == 200:
                    break
        except Exception:
            time.sleep(1)
    else:
        raise TimeoutError(f'Server did not become healthy within {$LaunchTimeoutSeconds}s:\n' + tail_text(server_log_path))

    set_status('running', 'starting_tunnel')
    tunnel_log = open(tunnel_log_path, 'wb')
    tunnel_proc = subprocess.Popen(
        ['ngrok', 'http', f'http://127.0.0.1:{port}', '--log=stdout'],
        stdout=tunnel_log,
        stderr=subprocess.STDOUT,
        start_new_session=True,
    )

    url = None
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        if tunnel_proc.poll() is not None:
            raise RuntimeError(f'ngrok exited with code {tunnel_proc.returncode}:\n' + tail_text(tunnel_log_path))
        try:
            with urllib.request.urlopen('http://127.0.0.1:4040/api/tunnels', timeout=5) as resp:
                data = json.loads(resp.read().decode())
                for t in data.get('tunnels', []):
                    pub = t.get('public_url', '')
                    if pub.startswith('https://'):
                        url = pub
                        break
            if url:
                break
        except Exception:
            pass
        time.sleep(1)
    if not url:
        raise TimeoutError('ngrok tunnel URL not found within 60s:\n' + tail_text(tunnel_log_path))

    set_status('ready', 'ready', tunnel_url=url)
    print('TUNNEL_URL=' + url, flush=True)
except Exception as exc:
    detail = f'[{current_stage}] {exc}'
    set_status('failed', current_stage, error=detail)
    traceback.print_exc()
    sys.exit(1)
"@

Write-Host "Uploading remote bootstrap script..."
$scriptBody = @{
    type    = "file"
    format  = "text"
    content = $remoteScript
} | ConvertTo-Json -Compress
Invoke-RestMethod -Method Put -Uri "$RuntimeUrl/api/contents/content/start_3d_world_server.py" `
    -Headers $proxyHeaders -Body $scriptBody | Out-Null

# Trigger bootstrap via Jupyter kernel WebSocket, then poll /content/3d_world_status.json
$execHelper = @'
import asyncio, json, sys, time, urllib.error, urllib.request, uuid
import websockets

url, token, remote_script_path, timeout_s, expected_nonce = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4]), sys.argv[5]
headers = {"X-Colab-Runtime-Proxy-Token": token, "Cache-Control": "no-cache"}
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
    "import subprocess, sys; "
    "subprocess.Popen("
    f"[sys.executable, {remote_script_path!r}], "
    "stdout=open('/content/3d_world_bootstrap.log', 'wb'), "
    "stderr=subprocess.STDOUT, "
    "start_new_session=True)"
)

async def trigger():
    for attempt in range(3):
        try:
            async with websockets.connect(
                ws_url, additional_headers=headers, origin=url, ping_interval=None, max_size=None, open_timeout=30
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
        except (TimeoutError, OSError, websockets.WebSocketException):
            if attempt == 2:
                raise
            await asyncio.sleep(2)

def fetch_text(remote_path):
    r = urllib.request.Request(f"{url}/files/content/{remote_path}?t={time.monotonic_ns()}", headers=headers)
    with urllib.request.urlopen(r, timeout=10) as resp:
        return resp.read().decode("utf-8", errors="replace")

def dump_remote_logs():
    for name in ("3d_world_bootstrap.log", "3d_world_server.log", "3d_world_tunnel.log"):
        try:
            tail = fetch_text(name)[-1500:]
            if tail.strip():
                print(f"--- {name} (tail) ---\n{tail}", file=sys.stderr, flush=True)
        except Exception:
            pass

asyncio.run(trigger())

last_stage = None
deadline = time.monotonic() + timeout_s
while time.monotonic() < deadline:
    try:
        raw = fetch_text("3d_world_status.json").strip()
        status = json.loads(raw)
        if status.get("nonce") == expected_nonce:
            stage = status.get("stage", "")
            state = status.get("state", "")
            if stage and stage != last_stage:
                print(f"[colab] {stage}", flush=True)
                last_stage = stage
            if state == "failed":
                print(f"Remote startup failed: {status.get('error', 'unknown error')}", file=sys.stderr, flush=True)
                dump_remote_logs()
                sys.exit(1)
            if state == "ready":
                tunnel_url = status.get("tunnel_url", "")
                if tunnel_url.startswith("https://"):
                    print("TUNNEL_URL=" + tunnel_url, flush=True)
                    sys.exit(0)
    except urllib.error.HTTPError as exc:
        if exc.code in (401, 403):
            raise RuntimeError(f"Colab proxy rejected polling request (HTTP {exc.code}).") from exc
        if exc.code != 404:
            print(f"[colab] transient HTTP {exc.code} while polling status", file=sys.stderr, flush=True)
    except (TimeoutError, urllib.error.URLError, OSError, json.JSONDecodeError):
        pass
    time.sleep(2)

print("Timed out waiting for Colab server and tunnel status.", file=sys.stderr, flush=True)
dump_remote_logs()
sys.exit(1)
'@

Write-Host "Starting server and tunnel on Colab..."
$helperPath = Join-Path ([System.IO.Path]::GetTempPath()) ("colab-exec-" + [guid]::NewGuid().ToString("N") + ".py")
try {
    Set-Content -LiteralPath $helperPath -Value $execHelper -Encoding UTF8
    $outputLines = & python $helperPath $RuntimeUrl $RuntimeToken "/content/start_3d_world_server.py" $LaunchTimeoutSeconds $launchNonce
    $outputLines | Where-Object { $_ -like "[colab]*" } | ForEach-Object { Write-Host $_ }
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

$reachabilityTimeoutSeconds = 120
Write-Host "Waiting for tunnel DNS and /health reachability ($tunnelUrl)..."
$dnsDeadline = (Get-Date).AddSeconds($reachabilityTimeoutSeconds)
$reachable = $false
$lastStatus = ""
$attempt = 0
while ((Get-Date) -lt $dnsDeadline) {
    $attempt++
    $lastStatus = (& curl.exe -s -o NUL -w "%{http_code}" --max-time 8 -H "Authorization: Bearer $sessionToken" -H "ngrok-skip-browser-warning: 1" "$tunnelUrl/health" 2>$null)
    if ($lastStatus -eq "200") {
        $reachable = $true
        break
    }
    if ($attempt % 5 -eq 0) {
        & ipconfig /flushdns 2>$null | Out-Null
    }
    Start-Sleep -Seconds 2
}
if (-not $reachable) {
    throw "Tunnel $tunnelUrl did not become reachable from this machine within $reachabilityTimeoutSeconds seconds (last HTTP status: '$lastStatus')."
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
