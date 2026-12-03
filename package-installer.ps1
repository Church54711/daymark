param(
    [string]$CompilerArchive,
    [ValidatePattern('^[0-9A-Fa-f]{64}$')][string]$ExpectedPayloadSha256
)

# Packages the existing reviewed Windows executable. A verified offline archive
# can be supplied with -CompilerArchive. The first online build caches the ZIP.
$ErrorActionPreference = 'Stop'
$toolVersion = '3.13'
# Publisher manifest: https://github.com/NSIS-Dev/scoop-nsis/blob/master/bucket/nsis-3.13.json
$toolHash = 'ba63dffc4410ee89193e1cb5a41989991bd77c61068da17e3156d136b7b0b3d8'
$workspace = $PSScriptRoot
$payload = Get-Item -LiteralPath (Join-Path $workspace 'dist/Daymark.exe')
$version = $payload.VersionInfo.ProductVersion
if ($payload.VersionInfo.ProductName -ne 'Daymark' -or $version -notmatch '^\d+\.\d+\.\d+$') {
    throw 'The payload must be a versioned Daymark Windows executable.'
}
$reader = [IO.BinaryReader]::new($payload.OpenRead())
try {
    $reader.BaseStream.Position = 0x3c
    $reader.BaseStream.Position = $reader.ReadUInt32()
    if ($reader.ReadUInt32() -ne 0x4550 -or $reader.ReadUInt16() -ne 0x8664) { throw 'Expected an x64 PE executable.' }
} finally { $reader.Dispose() }

$cache = [IO.Path]::GetFullPath((Join-Path $workspace 'artifacts/installer-tools'))
$null = [IO.Directory]::CreateDirectory($cache)
$scratch = Join-Path $cache ('build-' + [guid]::NewGuid().ToString('N'))
$null = [IO.Directory]::CreateDirectory($scratch)
function Test-CompilerZip([string]$Path) {
    (Test-Path -LiteralPath $Path -PathType Leaf) -and (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -eq $toolHash
}
try {
    if ($CompilerArchive) {
        $archive = (Resolve-Path -LiteralPath $CompilerArchive).Path
        if (-not (Test-CompilerZip $archive)) { throw 'The supplied archive does not match the official NSIS 3.13 SHA-256.' }
    } else {
        $archive = Join-Path $cache "nsis-$toolVersion.zip"
        if (-not (Test-CompilerZip $archive)) {
            $download = Join-Path $scratch 'download.zip'
            $relative = "project/nsis/NSIS%203/$toolVersion/nsis-$toolVersion.zip"
            foreach ($mirror in @('downloads.sourceforge.net', 'netix.dl.sourceforge.net', 'phoenixnap.dl.sourceforge.net')) {
                try {
                    $uri = "https://$mirror/$relative"
                    Invoke-WebRequest -UseBasicParsing -Uri $uri -OutFile $download -TimeoutSec 30
                    if (-not (Test-CompilerZip $download)) {
                        # Some SourceForge edges first return an HTML mirror chooser.
                        # Resolve a real ranged download, then request the full file.
                        $probe = Invoke-WebRequest -UseBasicParsing -Uri $uri -Headers @{ Range = 'bytes=0-3' } -TimeoutSec 15
                        $range = [string]$probe.Headers['Content-Range']
                        if ($range -match '^bytes 0-3/(\d+)$') {
                            $last = [long]$Matches[1] - 1
                            $direct = $probe.BaseResponse.RequestMessage.RequestUri
                            if (-not $direct) { $direct = $probe.BaseResponse.ResponseUri }
                            Invoke-WebRequest -UseBasicParsing -Uri $direct -Headers @{Range = "bytes=0-$last"} -OutFile $download -TimeoutSec 30
                        }
                    }
                    if (Test-CompilerZip $download) { Copy-Item -LiteralPath $download -Destination $archive -Force; break }
                } catch { Write-Verbose $_ }
            }
            if (-not (Test-CompilerZip $archive)) { throw 'Get the official nsis-3.13.zip and pass its path using -CompilerArchive.' }
        }
    }

    Expand-Archive -LiteralPath $archive -DestinationPath $scratch
    $compiler = Join-Path $scratch "nsis-$toolVersion/Bin/makensis.exe"
    if ((& $compiler /VERSION) -ne "v$toolVersion") { throw 'Unexpected compiler version.' }
    $copy = Join-Path $scratch 'Daymark.exe'
    Copy-Item -LiteralPath $payload.FullName -Destination $copy
    $payloadHash = (Get-FileHash -LiteralPath $copy -Algorithm SHA256).Hash
    if ($ExpectedPayloadSha256 -and $payloadHash -ne $ExpectedPayloadSha256) { throw 'Payload SHA-256 differs from the reviewed executable.' }
    $installerName = "Daymark-Setup-$version-x64.exe"
    $staged = Join-Path $scratch $installerName
    $icon = Join-Path $workspace 'assets/windows/daymark.ico'
    $source = Join-Path $workspace 'installer/Daymark.nsi'
    $payloadKB = [int][Math]::Ceiling($payload.Length / 1KB)
    & $compiler /NOCONFIG /V2 "/DVERSION=$version" "/DPAYLOAD=$copy" "/DOUTPUT=$staged" "/DAPP_ICON=$icon" "/DPAYLOAD_KB=$payloadKB" $source
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $staged -PathType Leaf)) { throw "NSIS compilation failed ($LASTEXITCODE)." }
    if ((Get-FileHash -LiteralPath $payload.FullName).Hash -ne $payloadHash) { throw 'The application changed during packaging.' }
    $target = Join-Path $payload.DirectoryName $installerName
    Move-Item -LiteralPath $staged -Destination $target -Force
    [pscustomobject]@{ Installer=$target; InstallerSHA256=(Get-FileHash -LiteralPath $target).Hash; PayloadSHA256=$payloadHash }
} finally {
    $resolved = (Resolve-Path -LiteralPath $scratch).Path
    if ([IO.Path]::GetDirectoryName($resolved) -ne $cache -or [IO.Path]::GetFileName($resolved) -notmatch '^build-[0-9a-f]{32}$') {
        throw "Unexpected tooling scratch path: $resolved"
    }
    Remove-Item -LiteralPath $resolved -Recurse -Force
}
