param(
    [string]$SdkRoot = $env:ANDROID_HOME,
    [string]$Output = (Join-Path $PSScriptRoot '../dist/Daymark-Android.apk'),
    [switch]$Offline
)
$ErrorActionPreference = 'Stop'
if (-not $SdkRoot -or -not (Test-Path (Join-Path $SdkRoot 'platforms/android-36/android.jar'))) {
    $SdkRoot = Join-Path $env:LOCALAPPDATA 'DaymarkBuild/sdk'
}
if (-not (Test-Path (Join-Path $SdkRoot 'platforms/android-36/android.jar'))) {
    throw 'Install SDK Platform 36 and Build Tools 35.0.0 and pass their SDK root with -SdkRoot.'
}
$env:ANDROID_HOME = (Resolve-Path $SdkRoot).Path
$env:ANDROID_SDK_ROOT = $env:ANDROID_HOME
if (-not $env:JAVA_HOME -or -not (Test-Path (Join-Path $env:JAVA_HOME 'bin/keytool.exe'))) {
    $env:JAVA_HOME = Split-Path (Split-Path (Get-Command javac.exe).Source)
}
$gradleArgs = @(':app:testReleaseUnitTest', ':app:assembleRelease', '--console=plain', '--no-watch-fs')
if ($Offline) { $gradleArgs += '--offline' }
Push-Location $PSScriptRoot
try {
    & .\gradlew.bat @gradleArgs
    if ($LASTEXITCODE -ne 0) { throw 'Android build or unit tests failed.' }
} finally { Pop-Location }

# Keep a stable release identity for updates. Windows protects the password
# for the current user; no signing credentials belong in the checkout.
$identity = Join-Path $env:LOCALAPPDATA 'DaymarkBuild/signing'
$keystore = Join-Path $identity 'daymark.p12'
$passwordFile = Join-Path $identity 'password.dpapi'
New-Item -Path $identity -ItemType Directory -Force | Out-Null
if ((Test-Path $keystore) -and -not (Test-Path $passwordFile)) {
    throw 'Daymark signing password is missing. Restore the original signing identity before packaging an update.'
}
if (-not (Test-Path $passwordFile)) {
    $random = [byte[]]::new(32)
    [Security.Cryptography.RandomNumberGenerator]::Fill($random)
    $secure = ConvertTo-SecureString ([Convert]::ToBase64String($random)) -AsPlainText -Force
    $secure | ConvertFrom-SecureString | Set-Content -LiteralPath $passwordFile
}
$secure = (Get-Content -Raw -LiteralPath $passwordFile).Trim() | ConvertTo-SecureString
$env:DAYMARK_SIGN_PW = [Net.NetworkCredential]::new('', $secure).Password
try {
    if (-not (Test-Path $keystore)) {
        & (Join-Path $env:JAVA_HOME 'bin/keytool.exe') -genkeypair -keystore $keystore -storetype PKCS12 -alias daymark -storepass:env DAYMARK_SIGN_PW -keypass:env DAYMARK_SIGN_PW -keyalg RSA -keysize 3072 -validity 10000 -dname 'CN=Daymark Personal Finance'
        if ($LASTEXITCODE -ne 0) { throw 'Could not create the signing identity.' }
    }
    $signer = Join-Path $env:ANDROID_HOME 'build-tools/35.0.0/apksigner.bat'
    $Output = [IO.Path]::GetFullPath($Output)
    New-Item -Path (Split-Path $Output) -ItemType Directory -Force | Out-Null
    $unsigned = Join-Path $PSScriptRoot 'app/build/outputs/apk/release/app-release-unsigned.apk'
    & $signer sign --ks $keystore --ks-key-alias daymark --ks-pass env:DAYMARK_SIGN_PW --v4-signing-enabled false --out $Output $unsigned
    if ($LASTEXITCODE -ne 0) { throw 'APK signing failed.' }
    & $signer verify --verbose $Output
    if ($LASTEXITCODE -ne 0) { throw 'The APK signature failed verification.' }
    $webRoot = (Resolve-Path (Join-Path $PSScriptRoot '../web')).Path
    $archive = [IO.Compression.ZipFile]::OpenRead($Output)
    try {
        foreach ($asset in (Get-ChildItem -LiteralPath $webRoot -Recurse -File)) {
            $name = [IO.Path]::GetRelativePath($webRoot, $asset.FullName).Replace('\', '/')
            $entry = $archive.GetEntry("assets/$name")
            if (-not $entry) { throw "The APK is missing $name." }
            $stream = $entry.Open()
            try {
                $packaged = (Get-FileHash -InputStream $stream).Hash
            } finally { $stream.Dispose() }
            if ($packaged -ne (Get-FileHash -LiteralPath $asset.FullName).Hash) {
                throw "The APK has an older copy of $name. Rerun after edits finish."
            }
        }
    } finally { $archive.Dispose() }
    Get-FileHash -LiteralPath $Output
} finally {
    Remove-Item Env:\DAYMARK_SIGN_PW -ErrorAction SilentlyContinue
}
