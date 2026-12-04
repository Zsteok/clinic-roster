param([switch] $OpenBrowser)

$ErrorActionPreference = 'Stop'

function Test-ClinicRoster([string] $BaseUrl) {
    try {
        $clinics = Invoke-RestMethod -Uri "$BaseUrl/api/clinics" -UseBasicParsing -TimeoutSec 1
        $ids = @($clinics | ForEach-Object { $_.id })
        return ($ids -contains 'north-bay') -and ($ids -contains 'harbour')
    } catch {
        return $false
    }
}

if ($OpenBrowser) {
    $port = 4173
    if ($env:PORT -and (-not [int]::TryParse($env:PORT, [ref] $port) -or $port -lt 1 -or $port -gt 65535)) {
        throw 'PORT must be a whole number from 1 to 65535.'
    }

    $localUrl = "http://127.0.0.1:$port"
    $browserUrl = "http://localhost:$port/"
    if (Test-ClinicRoster $localUrl) {
        Start-Process -FilePath $browserUrl
        return
    }
}

$node = Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -First 1
if (-not $node) {
    $node = Join-Path $env:USERPROFILE '.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe'
}
if (-not (Test-Path -LiteralPath $node)) { throw 'Node.js 24 or newer is required.' }

if (-not $OpenBrowser) {
    & $node (Join-Path $PSScriptRoot 'server.ts')
    exit $LASTEXITCODE
}

$env:BIND_HOST = '127.0.0.1'
$server = Start-Process -FilePath $node -ArgumentList 'server.ts' -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -PassThru
$deadline = [DateTime]::UtcNow.AddSeconds(15)
do {
    if (Test-ClinicRoster $localUrl) {
        Start-Process -FilePath $browserUrl
        return
    }
    $server.Refresh()
    if ($server.HasExited) {
        throw "Clinic Roster could not start on port $port. Run start.ps1 in PowerShell to see the server error."
    }
    Start-Sleep -Milliseconds 200
} while ([DateTime]::UtcNow -lt $deadline)

throw "Clinic Roster did not become ready on port $port."
