#!/usr/bin/env bash
# Provision a Windows host for asmltr remote desktop, end to end, over an SSH session we
# already have. Idempotent and re-runnable.
#
#   provision-windows.sh --device <device_id> --ssh <user@host> --console-user <DOMAIN\user> \
#                        --broker <https://broker> [--audio-device "<dshow name>"] \
#                        [--fps 30] [--bitrate 8M] [--app-dir 'C:\ProgramData\asmltr-rd'] \
#                        [--capture gdigrab|ddagrab] [--no-build]
#
# Creates nothing on the control host except a build container; everything on the target
# lands under --app-dir and one scheduled task, both removable (see UNINSTALL at the end).
#
# ---------------------------------------------------------------------------------------
# WHY EACH STEP IS SHAPED THE WAY IT IS. Every one of these cost real time to find; they
# are ordered so the expensive ones cannot bite again.
#
#  1. THE ENROLLMENT CODE IS ISSUED LAST. `asmltr device enroll` mints a SHORT-LIVED
#     single-use code (~15 min). Issuing it before a Go build and a 170MB ffmpeg transfer
#     guarantees it expires mid-run, and the failure reads as "invalid or expired
#     enrollment code" with no hint that sequencing was the cause.
#
#  2. PARSE THE CODE FROM THE INDENTED LINE, NOT THE FIRST LONG TOKEN. The CLI prints
#     "enrollment code for <device_id> ..." FIRST, so a naive `grep -oE '[A-Za-z0-9_-]{16,}'
#     | head -1` extracts the DEVICE ID and the broker rejects it with the same "invalid
#     code" message as an expired one. Strip ANSI, then take the lone indented token.
#
#  3. THE CONFIG FILE MUST HAVE NO BOM. PowerShell 5.1's `Set-Content -Encoding UTF8`
#     writes EF BB BF, and Go's encoding/json refuses a leading BOM outright
#     ("invalid character looking for beginning of value"). Use UTF8Encoding($false).
#
#  4. CAPTURE DEFAULTS TO gdigrab, NOT ddagrab. ddagrab (DXGI Desktop Duplication) only
#     emits a frame when the screen CHANGES, so an idle desktop produces zero bytes and the
#     viewer connects to a black stream. gdigrab BitBlts every frame. ddagrab is worth it
#     only for continuously-animating screens.
#
#  5. THE TASK RUNS AS THE CONSOLE USER, NOT THE SSH USER. Screen capture only works inside
#     the interactive console session; a service or SSH session is Session 0, whose isolated
#     1024x768 desktop makes ffmpeg fail ("Failed to enumerate DXGI output 0" / gdigrab
#     "access denied"). An Interactive principal with NO password attaches to whoever is at
#     the console -- so --console-user is usually a DIFFERENT account from --ssh.
#
#  6. THE AGENT IS WRAPPED IN cmd.exe FOR LOGGING. Task Scheduler discards a task's stdout
#     and stderr, so without redirection a failing agent leaves only a numeric exit code.
#     Note Go's flag package exits 2 on a bad flag, which is easily mistaken for the Windows
#     "file not found" error 2.
#
#  7. THE APP DIR IS ACL'd TO THE CONSOLE USER. The issued credential is written owner-only
#     (0600). Enrolling as one account and running as another leaves a credential the agent
#     cannot read. Granting the console user the directory up front means the first run --
#     which is what performs the enrollment -- writes it under the right owner.
#
#  8. ffmpeg IS DELIVERED BESIDE THE EXE, NOT EMBEDDED. The embed build works, but bakes a
#     ~170MB static ffmpeg into the binary, so every agent update re-transfers it. Two files
#     means an agent rebuild is ~11MB.
#
#  9. ENROLLING TWICE IS SAFE. config.go prefers a stored credential over -enroll, so the
#     code baked into the task becomes a no-op after the first success. The task does not
#     need rewriting after enrollment.
# ---------------------------------------------------------------------------------------
set -euo pipefail

DEVICE='' SSH_TARGET='' CONSOLE_USER='' BROKER=''
APP_DIR='C:\ProgramData\asmltr-rd'
CAPTURE=gdigrab FPS=30 BITRATE=8M TASK=asmltr-remote-desktop
HTTP_PORT=7682 AUDIO=1 MESH_SITE='' RESOURCE=''
DO_BUILD=1
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --device) DEVICE="$2"; shift 2 ;;
    --ssh) SSH_TARGET="$2"; shift 2 ;;
    --console-user) CONSOLE_USER="$2"; shift 2 ;;
    --broker) BROKER="$2"; shift 2 ;;
    --app-dir) APP_DIR="$2"; shift 2 ;;
    --capture) CAPTURE="$2"; shift 2 ;;
    --fps) FPS="$2"; shift 2 ;;
    --bitrate) BITRATE="$2"; shift 2 ;;
    --http-port) HTTP_PORT="$2"; shift 2 ;;
    --mesh-site) MESH_SITE="$2"; shift 2 ;;
    --resource) RESOURCE="$2"; shift 2 ;;
    --no-audio) AUDIO=0; shift ;;
    --task) TASK="$2"; shift 2 ;;
    --no-build) DO_BUILD=0; shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
for v in DEVICE SSH_TARGET CONSOLE_USER BROKER; do
  [[ -n "${!v}" ]] || { echo "missing --${v,,} (see header for usage)" >&2; exit 2; }
done
command -v iconv >/dev/null || { echo "iconv is required (PowerShell -EncodedCommand needs UTF-16LE)" >&2; exit 1; }

say() { printf '\n\033[36m· %s\033[0m\n' "$*"; }
ok()  { printf '\033[32m✓ %s\033[0m\n' "$*"; }

# PowerShell over SSH via -EncodedCommand. Passing a script inline gets mangled: bash eats
# $ and backticks, and cmd.exe re-splits on quotes. base64 UTF-16LE survives both.
psrun() {
  local script="$1" secs="${2:-120}"
  local enc; enc="$(iconv -f UTF-8 -t UTF-16LE "$script" | base64 -w0)"
  timeout "$secs" ssh -o ConnectTimeout=10 -o BatchMode=yes "$SSH_TARGET" \
    "powershell -NoProfile -NonInteractive -EncodedCommand $enc" \
    | grep -vE '^#< CLIXML|^<Objs'
}
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT

# --- 1. artifacts ----------------------------------------------------------------------
if [[ "$DO_BUILD" == 1 ]]; then
  say "building host-remote-desktop.exe (windows/amd64)"
  if command -v go >/dev/null; then
    ( cd "$HERE" && GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -ldflags "-s -w" -o host-remote-desktop.exe . )
  elif command -v docker >/dev/null; then
    # Contained toolchain: nothing is installed on the control host, and the memory cap
    # keeps a constrained box from OOMing on the compile.
    docker run --rm -m 1g --memory-swap 1g -v "$HERE":/src -w /src \
      -v "$HOME/.cache/go-docker/build":/root/.cache/go-build \
      -v "$HOME/.cache/go-docker/mod":/go/pkg/mod \
      -e GOOS=windows -e GOARCH=amd64 -e CGO_ENABLED=0 -e GOFLAGS=-mod=mod \
      golang:1.24-alpine go build -ldflags "-s -w" -o host-remote-desktop.exe .
  else
    echo "need either go (1.24+) or docker to build; or pass --no-build" >&2; exit 1
  fi
  ok "agent built ($(du -h "$HERE/host-remote-desktop.exe" | cut -f1))"
fi
[[ -f "$HERE/assets/ffmpeg.exe" ]] || { say "fetching static windows ffmpeg"; "$HERE/scripts/fetch-ffmpeg.sh"; }

# --- 2. app dir + ACL ------------------------------------------------------------------
say "preparing $APP_DIR on the target"
cat > "$TMP/mk.ps1" <<PS
\$ProgressPreference='SilentlyContinue'; \$ErrorActionPreference='Stop'
New-Item -ItemType Directory -Path '$APP_DIR' -Force | Out-Null
# See note 7: the credential is written owner-only by whoever first runs the agent.
icacls '$APP_DIR' /grant "${CONSOLE_USER}:(OI)(CI)F" /T /C | Out-Null
"appdir-ready: " + (Test-Path '$APP_DIR')
PS
psrun "$TMP/mk.ps1" 60

# --- 3. deliver ------------------------------------------------------------------------
dst="${APP_DIR//\\//}"   # scp wants forward slashes even for a Windows path
say "delivering agent"
scp -q -o ConnectTimeout=10 -o BatchMode=yes "$HERE/host-remote-desktop.exe" "$SSH_TARGET:$dst/host-remote-desktop.exe"
say "delivering ffmpeg ($(du -h "$HERE/assets/ffmpeg.exe" | cut -f1)) — slowest step"
scp -q -o ConnectTimeout=10 -o BatchMode=yes "$HERE/assets/ffmpeg.exe" "$SSH_TARGET:$dst/ffmpeg.exe"
ok "artifacts delivered"

# --- 4. config (BOM-less) --------------------------------------------------------------
say "writing config.json"
audio_bool=false; [[ "$AUDIO" == 1 ]] && audio_bool=true
cat > "$TMP/cfg.ps1" <<PS
\$ProgressPreference='SilentlyContinue'; \$ErrorActionPreference='Stop'
\$cfg = [ordered]@{
  broker_url      = '$BROKER'
  capture_backend = '$CAPTURE'
  output_index    = 0
  framerate       = $FPS
  video_bitrate   = '$BITRATE'
  control         = \$true
  audio           = \$$audio_bool
  audio_bitrate   = '96k'
  http_port       = $HTTP_PORT
  app_dir         = '$APP_DIR'
  ffmpeg_path     = '$APP_DIR\ffmpeg.exe'
  verbose         = \$true
}
# See note 3: Set-Content -Encoding UTF8 would add a BOM and Go's json would reject it.
[System.IO.File]::WriteAllText('$APP_DIR\config.json', (\$cfg | ConvertTo-Json), (New-Object System.Text.UTF8Encoding(\$false)))
\$b = [System.IO.File]::ReadAllBytes('$APP_DIR\config.json')[0]
if (\$b -ne 123) { throw "config.json does not start with '{' (byte \$b) — BOM or encoding problem" }
"config-ok"
PS
psrun "$TMP/cfg.ps1" 60

# --- 4b. publish it on the mesh -------------------------------------------------------
# MESH-ONLY, BY POLICY: fleet remote desktop is never given a public hostname. The viewer has
# to be on the Pangolin network, so the agent is published as a SITE RESOURCE (private TCP on
# the mesh) and never as a public HTTP resource.
#
# The agent serves the player page itself, so the mesh resource is also the page's origin --
# an HTTPS dashboard could not fetch http://<alias>.mesh without the browser blocking it as
# mixed content. See agents/host-remote-desktop/player.go.
site="${MESH_SITE:-$(printf '%s' "$DEVICE" | sed -E 's/-[a-f0-9]{4}$//')}"
res="${RESOURCE:-${site}-stream}"
say "publishing $res on the mesh (site '$site', tcp $HTTP_PORT)"
if asmltr mesh resource "$site" "$res" --tcp "$HTTP_PORT" --to 127.0.0.1 --client "${ASMLTR_MESH_HOST_CLIENT:-eve-host}" 2>&1 | tail -2; then
  ok "mesh resource $res.mesh -> 127.0.0.1:$HTTP_PORT"
else
  echo "✗ could not publish the mesh resource — the agent will run but nothing can reach it" >&2
fi
# Record how to reach it on the device row, so the Fleet view can link to the player.
asmltr device transport "$DEVICE" rd --address "${res}.mesh:${HTTP_PORT}" >/dev/null 2>&1 || true

# --- 5. enrollment code, issued LAST ---------------------------------------------------
say "issuing enrollment code (short-lived — this is why it is last)"
raw="$(asmltr device enroll "$DEVICE" --transport rd 2>&1)"
# See note 2: strip ANSI, then take the lone indented token line. The device id appears
# earlier in the output and would otherwise be extracted instead.
code="$(printf '%s\n' "$raw" | sed -e 's/\x1b\[[0-9;]*m//g' | awk 'NF==1 && /^[[:space:]]/ { print $1; exit }')"
[[ -n "$code" && "$code" != "$DEVICE" ]] || { echo "could not parse an enrollment code (got ${#code} chars)" >&2; exit 1; }
ok "code obtained (${#code} chars, not printed)"

# --- 6. scheduled task, interactive principal ------------------------------------------
say "registering scheduled task '$TASK' as $CONSOLE_USER (interactive)"
cat > "$TMP/task.ps1" <<PS
\$ProgressPreference='SilentlyContinue'; \$ErrorActionPreference='Stop'
Get-Process host-remote-desktop -ErrorAction SilentlyContinue | Stop-Process -Force
Unregister-ScheduledTask -TaskName '$TASK' -Confirm:\$false -ErrorAction SilentlyContinue
# See note 6: cmd.exe only to capture output; Task Scheduler throws stdio away.
\$args = '/c ""$APP_DIR\host-remote-desktop.exe" -config "$APP_DIR\config.json" -enroll $code >> "$APP_DIR\agent.log" 2>&1"'
\$action    = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument \$args -WorkingDirectory '$APP_DIR'
# See note 5: Interactive + no password attaches to the console session. A service or
# S4U principal lands in Session 0 and capture fails.
\$principal = New-ScheduledTaskPrincipal -UserId '$CONSOLE_USER' -LogonType Interactive -RunLevel Highest
\$trigger   = New-ScheduledTaskTrigger -AtLogOn -User '$CONSOLE_USER'
\$settings  = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries \`
               -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) \`
               -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName '$TASK' -Action \$action -Principal \$principal -Trigger \$trigger -Settings \$settings | Out-Null
Start-ScheduledTask -TaskName '$TASK'
Start-Sleep -Seconds 12
"state: " + (Get-ScheduledTask -TaskName '$TASK').State
\$p = Get-Process host-remote-desktop -ErrorAction SilentlyContinue
if (\$p) { "agent: pid=\$(\$p.Id) session=\$(\$p.SessionId)" } else { "agent: NOT RUNNING" }
"--- agent.log tail ---"
Get-Content '$APP_DIR\agent.log' -Tail 8 -ErrorAction SilentlyContinue
PS
psrun "$TMP/task.ps1" 150 | sed -E "s/$code/<CODE>/g"

# --- 7. verify against the BROKER, not the exit code -----------------------------------
# A running process is not a registered host. Only the broker knows.
say "verifying registration with the broker"
for i in 1 2 3 4 5 6; do
  h="$(curl -s --max-time 8 "$BROKER/rd/health" 2>/dev/null || true)"
  n="$(printf '%s' "$h" | sed -n 's/.*"hosts":\([0-9]*\).*/\1/p')"
  [[ -n "$n" && "$n" -ge 1 ]] && { ok "broker reports hosts=$n"; break; }
  [[ $i == 6 ]] && { echo "✗ broker still reports no hosts — see $APP_DIR\\agent.log on the target" >&2; exit 1; }
  sleep 5
done
printf '\n'
ok "provisioned. Grants are separate: asmltr device grant <principal> $DEVICE view|control"
cat <<EOT

  audio: captured natively via WASAPI loopback inside the agent (audio_windows.go) and muxed
         as AAC into the same fMP4 stream. No dshow device and no virtual cable is installed
         on the host -- ffmpeg has no loopback input on Windows, which is why the agent does
         it itself. Pass --no-audio for a video-only host.

  viewer: open  http://<resource>.mesh:$HTTP_PORT/?token=<device token>  from a machine on the
         Pangolin network. The token is swapped for an HttpOnly cookie on first load.

  UNINSTALL on the target:
    Unregister-ScheduledTask -TaskName '$TASK' -Confirm:\$false
    Remove-Item '$APP_DIR' -Recurse -Force
  and revoke the credential from the control host:
    asmltr device revoke $DEVICE
EOT
