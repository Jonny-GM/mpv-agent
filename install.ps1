[CmdletBinding()]
param(
    [string]$Ref = $(if ($env:MPV_AGENT_REF) { $env:MPV_AGENT_REF } else { "v1.0.1" }),
    [string]$ConfigDir = $env:MPV_CONFIG_DIR
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

if ($Ref -notmatch '^[A-Za-z0-9._-]+$') {
    throw "Ref must contain only letters, numbers, dot, underscore, or hyphen."
}

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
    throw "Node.js 20 or newer is required."
}

$localData = if ($env:LOCALAPPDATA) {
    $env:LOCALAPPDATA
} else {
    Join-Path $HOME "AppData\Local"
}
$installRoot = if ($env:MPV_AGENT_INSTALL_ROOT) {
    $env:MPV_AGENT_INSTALL_ROOT
} else {
    Join-Path $localData "mpv-agent"
}

$temporaryDir = Join-Path ([System.IO.Path]::GetTempPath()) ("mpv-agent-install-" + [guid]::NewGuid())
$archive = Join-Path $temporaryDir "mpv-agent.zip"
New-Item -ItemType Directory -Path $temporaryDir | Out-Null

try {
    if ($env:MPV_AGENT_ARCHIVE) {
        Copy-Item -LiteralPath $env:MPV_AGENT_ARCHIVE -Destination $archive
    } else {
        $url = "https://codeload.github.com/Jonny-GM/mpv-agent/zip/$Ref"
        $webRequest = @{
            UseBasicParsing = $true
            Uri = $url
            OutFile = $archive
        }
        if ($env:GITHUB_TOKEN) {
            $webRequest.Headers = @{ Authorization = "Bearer $($env:GITHUB_TOKEN)" }
        }
        Invoke-WebRequest @webRequest
    }

    $archiveHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $archive).Hash.ToLowerInvariant()
    $snapshot = Join-Path $installRoot (Join-Path "snapshots" $archiveHash.Substring(0, 16))
    if (-not (Test-Path -LiteralPath $snapshot -PathType Container)) {
        $extracted = Join-Path $temporaryDir "extracted"
        Expand-Archive -LiteralPath $archive -DestinationPath $extracted
        $directories = @(Get-ChildItem -LiteralPath $extracted -Directory)
        if ($directories.Count -ne 1) {
            throw "Downloaded archive must contain exactly one top-level directory."
        }
        $sourceDir = $directories[0].FullName
        foreach ($required in @(
            "package.json",
            "mpv-agent.lua",
            "scripts/setup.js",
            "bin/mpv-agent.js",
            "script-opts/mpv-agent.conf"
        )) {
            if (-not (Test-Path -LiteralPath (Join-Path $sourceDir $required) -PathType Leaf)) {
                throw "Downloaded archive is missing $required."
            }
        }
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $snapshot) | Out-Null
        Move-Item -LiteralPath $sourceDir -Destination $snapshot
    }

    foreach ($required in @(
        "package.json",
        "mpv-agent.lua",
        "scripts/setup.js",
        "bin/mpv-agent.js",
        "script-opts/mpv-agent.conf"
    )) {
        if (-not (Test-Path -LiteralPath (Join-Path $snapshot $required) -PathType Leaf)) {
            throw "Managed snapshot is incomplete: missing $required."
        }
    }

    $setupArgs = @((Join-Path $snapshot "scripts/setup.js"), "install")
    if ($ConfigDir) {
        $setupArgs += @("--config-dir", $ConfigDir)
    }
    & $node.Source @setupArgs
    if ($LASTEXITCODE -ne 0) {
        throw "mpv-agent setup failed with exit code $LASTEXITCODE."
    }

    Write-Host ""
    Write-Host "Managed snapshot: $snapshot"
    $doctor = "node `"$(Join-Path $snapshot 'scripts/setup.js')`" doctor"
    if ($ConfigDir) {
        $doctor += " --config-dir `"$ConfigDir`""
    }
    Write-Host "Run diagnostics: $doctor"
} finally {
    Remove-Item -LiteralPath $temporaryDir -Recurse -Force -ErrorAction SilentlyContinue
}
