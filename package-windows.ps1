param([string]$Output = (Join-Path $PSScriptRoot 'dist/Daymark.exe'))
$ErrorActionPreference = 'Stop'
Push-Location $PSScriptRoot
try {
    $destination = [IO.Path]::GetFullPath($Output)
    New-Item -ItemType Directory -Force -Path (Split-Path $destination) | Out-Null
    & go build -trimpath -ldflags '-s -w -H=windowsgui' -o $destination .
    if ($LASTEXITCODE -ne 0) { throw 'The Windows build failed.' }
    Get-FileHash -LiteralPath $destination
} finally {
    Pop-Location
}

