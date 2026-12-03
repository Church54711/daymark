$ErrorActionPreference = "Stop"
$root = (Resolve-Path (Join-Path $PSScriptRoot "../..")).Path
Push-Location $root
try {
    go run github.com/tc-hib/go-winres@v0.3.3 make --arch amd64 --out host --in assets/windows/resources.json
    if ($LASTEXITCODE) { throw "Windows resource generation failed." }
} finally {
    Pop-Location
}
