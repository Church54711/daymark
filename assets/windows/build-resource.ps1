param([switch]$RefreshIcon)
$ErrorActionPreference = "Stop"
$root = (Resolve-Path (Join-Path $PSScriptRoot "../..")).Path
Push-Location $root
try {
    if ($RefreshIcon) {
        node assets/windows/build-icon.mjs
        if ($LASTEXITCODE) { throw "Windows icon generation failed." }
    }
    go run github.com/tc-hib/go-winres@v0.3.3 make --arch amd64 --out host --in assets/windows/resources.json
    if ($LASTEXITCODE) { throw "Windows resource generation failed." }
} finally {
    Pop-Location
}
