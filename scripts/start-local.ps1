param([switch]$NoBrowser, [switch]$NodePathOnly)

$ErrorActionPreference = 'Stop'
# A caller using PowerShell 7 may pass a module path that omits Windows PowerShell's built-ins.
# This only changes this launcher process, never the user's saved environment.
$env:PSModulePath = (Join-Path $PSHOME 'Modules') + ';' + $env:PSModulePath

# Official Node.js LTS archive checksums, pinned with the app (2026-11-13).
# https://nodejs.org/dist/v22.23.5/SHASUMS256.txt
$script:NodeVersion = '22.23.5'
$script:NodeHashes = @{
    x64 = '4a191082e9706866830379d577d2cc8a50c776fcd9436a8d061b063ed0d9a0e3'
    arm64 = 'c1856817f611738c77534efbff8a5a17990593eab24046bc8d2c23a77a160d13'
}

function Test-NodeRuntime([string]$NodePath) {
    if (-not (Test-Path -LiteralPath $NodePath -PathType Leaf)) { return $false }
    if (-not (Test-Path -LiteralPath (Join-Path (Split-Path $NodePath) 'node_modules/npm/bin/npm-cli.js'))) { return $false }
    try {
        $version = & $NodePath --version 2>$null
        if ($LASTEXITCODE -ne 0 -or $version -notmatch '^v(22|24|26)\.(\d+)\.(\d+)$') { return $false }
        return [version]$version.TrimStart('v') -ge [version]'22.19.0'
    } catch { return $false }
}

function Assert-ArchiveHash([string]$Path, [string]$Expected) {
    if ((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ne $Expected) {
        throw 'Node.js download verification failed. The archive was not installed. Check your connection and run the batch again.'
    }
}

function Assert-RuntimeChild([string]$Path, [string]$RuntimeRoot) {
    $resolvedRoot = [IO.Path]::GetFullPath($RuntimeRoot).TrimEnd('\') + '\'
    $resolvedTarget = [IO.Path]::GetFullPath($Path)
    if (-not $resolvedTarget.StartsWith($resolvedRoot, [StringComparison]::OrdinalIgnoreCase)) { throw 'Unsafe runtime cleanup path.' }
    if ((Get-Item -LiteralPath $RuntimeRoot).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'The runtime folder must not be a linked folder.' }
}

function Get-LocalNode([string]$RuntimeRoot) {
    $architecture = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
    $arch = switch ($architecture) { 'ARM64' { 'arm64' } 'X64' { 'x64' } default { throw 'This launcher requires 64-bit Windows (x64 or ARM64).' } }
    $name = "node-v$script:NodeVersion-win-$arch"
    $runtimeDir = Join-Path $RuntimeRoot $name
    $localNode = Join-Path $runtimeDir 'node.exe'
    if (Test-NodeRuntime $localNode) { return $localNode }

    $installedNode = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($installedNode -and (Test-NodeRuntime $installedNode.Source)) { return $installedNode.Source }

    Write-Host '[1/3] Preparing Node.js in this app folder. No administrator access is required.'
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $staging = Join-Path $RuntimeRoot ('.download-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $staging | Out-Null
    try {
        $archive = Join-Path $staging "$name.zip"
        $ProgressPreference = 'SilentlyContinue'
        Invoke-WebRequest -UseBasicParsing -Uri "https://nodejs.org/dist/v$script:NodeVersion/$name.zip" -OutFile $archive -TimeoutSec 180
        Assert-ArchiveHash $archive $script:NodeHashes[$arch]
        Expand-Archive -LiteralPath $archive -DestinationPath $staging
        $unpacked = Join-Path $staging $name
        if (-not (Test-NodeRuntime (Join-Path $unpacked 'node.exe'))) { throw 'The downloaded Node.js runtime could not start.' }
        Assert-RuntimeChild $runtimeDir $RuntimeRoot
        if (Test-Path -LiteralPath $runtimeDir) { Remove-Item -LiteralPath $runtimeDir -Recurse -Force }
        Assert-RuntimeChild $unpacked $RuntimeRoot
        Move-Item -LiteralPath $unpacked -Destination $runtimeDir
    } finally {
        Assert-RuntimeChild $staging $RuntimeRoot
        if (Test-Path -LiteralPath $staging) { Remove-Item -LiteralPath $staging -Recurse -Force }
    }
    return $localNode
}

function Get-DependencyFingerprint([string]$AppRoot, [string]$NodePath) {
    $lockHash = (Get-FileHash -LiteralPath (Join-Path $AppRoot 'package-lock.json') -Algorithm SHA256).Hash
    $nodeIdentity = & $NodePath -p "process.version + '/' + process.arch"
    if ($LASTEXITCODE -ne 0) { throw 'Node.js could not start.' }
    return "$lockHash/$nodeIdentity"
}

function Test-Dependencies([string]$AppRoot, [string]$NodePath, [string]$NpmCli, [string]$Fingerprint, [string]$Probe = "await import('vite'); const e = await import('esbuild'); e.transformSync('let x=1');", [switch]$LinkedApp) {
    $marker = Join-Path $AppRoot 'node_modules/.monogatari-install'
    try {
        $markerMatches = (Test-Path -LiteralPath $marker -PathType Leaf) -and (Get-Content -LiteralPath $marker -Raw).Trim() -eq $Fingerprint
        if (-not $markerMatches) {
            # A fresh or incomplete installation has no lockfiles to compare.
            $sourceLock = Join-Path $AppRoot 'package-lock.json'
            $installedLock = Join-Path $AppRoot 'node_modules/.package-lock.json'
            if (-not (Test-Path -LiteralPath $sourceLock -PathType Leaf) -or -not (Test-Path -LiteralPath $installedLock -PathType Leaf)) { return $false }
        }
        & $NodePath --input-type=module -e $Probe 2>$null | Out-Null
        if ($LASTEXITCODE -ne 0) { return $false }
        if ($markerMatches) { return $true }

        # The MCP launcher also installs these dependencies. Confirm its npm installation against this source lockfile.
        $verifyLock = @'
import {readFileSync} from 'node:fs';
const wanted = JSON.parse(readFileSync('package-lock.json', 'utf8')).packages;
const installed = JSON.parse(readFileSync('node_modules/.package-lock.json', 'utf8')).packages;
if (!Object.keys(installed).length || Object.entries(installed).some(([name, pkg]) => {
  // npm records the current version of a linked local app in its installed lock.
  const isLinkedApp = name === '..' && Object.values(wanted).some(entry => entry.link && entry.resolved === name);
  const expected = isLinkedApp ? JSON.parse(readFileSync('../package.json', 'utf8')) : wanted[name];
  return !expected || expected.version !== pkg.version || expected.integrity !== pkg.integrity;
})) process.exitCode = 1;
'@
        $verifyLock | & $NodePath --input-type=module 2>$null | Out-Null
        if ($LASTEXITCODE -ne 0) { return $false }
        # The linked app's own dependency tree and overrides were checked from its root.
        $depth = if ($LinkedApp) { '--depth=0' } else { '--all' }
        & $NodePath $NpmCli ls $depth --json 2>$null | Out-Null
        return $LASTEXITCODE -eq 0
    } catch { return $false }
}

function Initialize-McpDependencies([string]$AppRoot, [string]$NodePath, [string]$NpmCli) {
    $mcpRoot = Join-Path $AppRoot 'mcp'
    Push-Location -LiteralPath $mcpRoot
    try {
        $probe = "await import('@modelcontextprotocol/server/stdio'); await import('@modelcontextprotocol/client'); await import('@modelcontextprotocol/node'); await import('zod/v4');"
        $fingerprint = Get-DependencyFingerprint $mcpRoot $NodePath
        if (-not (Test-Dependencies $mcpRoot $NodePath $NpmCli $fingerprint $probe -LinkedApp)) {
            Write-Host 'Preparing the bundled MCP dependencies.'
            & $NodePath $NpmCli ci --no-audit --no-fund
            if ($LASTEXITCODE -ne 0 -or -not (Test-Dependencies $mcpRoot $NodePath $NpmCli $fingerprint $probe -LinkedApp)) {
                throw 'The bundled MCP dependencies could not be installed or verified.'
            }
        }
        Set-Content -LiteralPath (Join-Path $mcpRoot 'node_modules/.monogatari-install') -Value $fingerprint -Encoding ASCII
    } finally { Pop-Location }
}

function Initialize-McpBuild([string]$AppRoot, [string]$NodePath, [string]$NpmCli) {
    $verify = "import {verifyMcpBuild} from './mcp/build.mjs'; import {app} from './mcp/app.mjs'; await verifyMcpBuild(process.cwd(), app).catch(() => { process.exitCode = 1; });"
    if (Test-Path -LiteralPath (Join-Path $AppRoot 'dist/furu-mcp-build.json') -PathType Leaf) {
        & $NodePath --input-type=module -e $verify
        if ($LASTEXITCODE -eq 0) { return }
    }
    Write-Host 'Preparing the local build for MCP.'
    & $NodePath (Join-Path $AppRoot 'node_modules/vite/bin/vite.js') build
    if ($LASTEXITCODE -ne 0) { throw 'The local MCP build failed.' }
    & $NodePath $NpmCli run postbuild --if-present
    if ($LASTEXITCODE -ne 0) { throw 'The local build checks failed.' }
    & $NodePath --input-type=module -e $verify
    if ($LASTEXITCODE -ne 0) { throw 'The local MCP build could not be verified.' }
}

function Start-Monogatari([string]$AppRoot, [bool]$OpenBrowser) {
    $AppRoot = (Resolve-Path -LiteralPath $AppRoot).Path
    Set-Location -LiteralPath $AppRoot
    foreach ($file in @('package.json', 'package-lock.json', 'vite.config.js', 'src/main.js', 'mcp/package-lock.json', 'mcp/server.mjs')) {
        if (-not (Test-Path -LiteralPath (Join-Path $AppRoot $file))) { throw 'Extract the entire ZIP before running the batch. Required app files are missing.' }
    }
    $runtimeRoot = Join-Path $AppRoot '.runtime'
    New-Item -ItemType Directory -Path $runtimeRoot -Force | Out-Null
    try { $setupLock = [IO.File]::Open((Join-Path $runtimeRoot 'setup.lock'), 'OpenOrCreate', 'ReadWrite', 'None') }
    catch { throw 'Setup is already running in this folder. Wait for that window to finish.' }
    $originalPath = $env:Path
    try {
        try {
            $nodePath = Get-LocalNode $runtimeRoot
            if ($NodePathOnly) { return $nodePath }
            . (Join-Path $PSScriptRoot 'reopen-local.ps1')
            $localUrl = 'http://127.0.0.1:5180/viral-radar/'
            if (Open-RunningLocalApp $AppRoot $nodePath 'viral-radar' $localUrl $OpenBrowser) { return }
            $npmCli = Join-Path (Split-Path $nodePath) 'node_modules/npm/bin/npm-cli.js'
            $env:Path = (Split-Path $nodePath) + ';' + $env:Path
            $fingerprint = Get-DependencyFingerprint $AppRoot $nodePath
            if (-not (Test-Dependencies $AppRoot $nodePath $npmCli $fingerprint)) {
                Write-Host '[2/3] Installing app dependencies. An Internet connection is required on the first run.'
                & $nodePath $npmCli ci --no-audit --no-fund
                if ($LASTEXITCODE -ne 0) { throw 'Dependency setup failed. Check your Internet connection and disk space, then run the batch again.' }
                if (-not (Test-Dependencies $AppRoot $nodePath $npmCli $fingerprint)) { throw 'Installed dependencies could not start. Run the batch again to repair them.' }
            }
            Set-Content -LiteralPath (Join-Path $AppRoot 'node_modules/.monogatari-install') -Value $fingerprint -Encoding ASCII
            Initialize-McpDependencies $AppRoot $nodePath $npmCli
            & $nodePath $npmCli run check:runtime
            if ($LASTEXITCODE -ne 0) { throw 'Bundled model settings are missing or invalid. Download and extract the complete source ZIP again.' }
            Initialize-McpBuild $AppRoot $nodePath $npmCli
        } finally { $setupLock.Dispose() }

        if (Open-RunningLocalApp $AppRoot $nodePath 'viral-radar' $localUrl $OpenBrowser) { return }
        Write-Host '[3/3] Opening http://127.0.0.1:5180/viral-radar/'
        Write-Host '[INFO] Enter your own API keys in the app. Keep this window open while using the app.'
        $viteArguments = @((Join-Path $AppRoot 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', '5180', '--strictPort')
        if ($OpenBrowser) { $viteArguments += '--open' }
        & $nodePath @viteArguments
        if ($LASTEXITCODE -ne 0) {
            if (Open-RunningLocalApp $AppRoot $nodePath 'viral-radar' $localUrl $OpenBrowser) { return }
            throw 'The app could not start. Verify whether another application is using port 5180.'
        }
    } finally { $env:Path = $originalPath }
}

if ($MyInvocation.InvocationName -ne '.') {
    try { Start-Monogatari (Split-Path $PSScriptRoot -Parent) (-not $NoBrowser) }
    catch { Write-Host "[ERROR] $($_.Exception.Message)" -ForegroundColor Red; exit 1 }
}
