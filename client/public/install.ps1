# Floe CLI installer for Windows
# Usage: irm https://floe.one/install.ps1 | iex
#        $env:FLOE_VERSION = "vX.Y.Z"; irm https://floe.one/install.ps1 | iex
# Re-running upgrades an existing install in place.

$ErrorActionPreference = "Stop"

$Repo = "jannskiee/floe"
$Binary = "floe.exe"
$InstallDir = "$env:LOCALAPPDATA\Programs\floe"

# Detect architecture
$Arch = switch ($env:PROCESSOR_ARCHITECTURE) {
    "AMD64" { "amd64" }
    "ARM64" { "arm64" }
    default {
        Write-Error "Unsupported architecture: $env:PROCESSOR_ARCHITECTURE"
        exit 1
    }
}

# Resolve version
$Version = $env:FLOE_VERSION
if (-not $Version) {
    Write-Host "Fetching latest version..."
    $Release = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest"
    $Version = $Release.tag_name
}

if (-not $Version) {
    Write-Error "Could not determine latest version. Set `$env:FLOE_VERSION = 'vX.Y.Z'` to install a specific version."
    exit 1
}

# The release tag carries a leading "v" (e.g. v1.5.2), but GoReleaser strips it
# from the archive name (floe_1.5.2_...). Use the tag for the download path and
# the bare version number for the filename. Tolerate FLOE_VERSION set with or
# without the leading "v".
if ($Version.StartsWith("v")) {
    $Tag = $Version
    $VersionNum = $Version.Substring(1)
} else {
    $Tag = "v$Version"
    $VersionNum = $Version
}

$Archive = "floe_${VersionNum}_windows_${Arch}.zip"
$DownloadUrl = "https://github.com/$Repo/releases/download/$Tag/$Archive"
$ChecksumsUrl = "https://github.com/$Repo/releases/download/$Tag/checksums.txt"

$TmpDir = New-Item -ItemType Directory -Path "$env:TEMP\floe-install-$(Get-Random)"

try {
    $ArchivePath = Join-Path $TmpDir $Archive

    Write-Host "Downloading floe $Version (windows/$Arch)..."
    Invoke-WebRequest -Uri $DownloadUrl -OutFile $ArchivePath -UseBasicParsing

    # Verify SHA-256 checksum. A download that cannot be checked is not installed.
    # checksums.txt is saved to a file, as the archive is: GitHub serves it as
    # application/octet-stream, so a response's .Content is a byte array, and
    # splitting that into lines never finds the archive's line.
    Write-Host "Verifying checksum..."
    $ChecksumsPath = Join-Path $TmpDir "checksums.txt"
    Invoke-WebRequest -Uri $ChecksumsUrl -OutFile $ChecksumsPath -UseBasicParsing
    $Lines = Get-Content -LiteralPath $ChecksumsPath
    $MatchLine = $Lines | Where-Object { $_ -match "\s+$([regex]::Escape($Archive))\s*$" }

    if ($MatchLine) {
        $ExpectedHash = ($MatchLine.Trim() -split "\s+")[0].ToLower()
        $ActualHash = (Get-FileHash -Algorithm SHA256 -Path $ArchivePath).Hash.ToLower()
        if ($ActualHash -ne $ExpectedHash) {
            Write-Error "Checksum verification failed.`n  Expected: $ExpectedHash`n  Got:      $ActualHash"
            exit 1
        }
        Write-Host "Checksum verified."
    } else {
        Write-Error "checksums.txt has no line for $Archive, so the download could not be verified."
        exit 1
    }

    # Extract
    Write-Host "Extracting..."
    Expand-Archive -Path $ArchivePath -DestinationPath $TmpDir -Force

    $ExtractedBinary = Join-Path $TmpDir $Binary
    if (-not (Test-Path $ExtractedBinary)) {
        Write-Error "$Binary not found in archive."
        exit 1
    }

    # Install
    if (-not (Test-Path $InstallDir)) {
        New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
    }
    Copy-Item -Path $ExtractedBinary -Destination (Join-Path $InstallDir $Binary) -Force

    # Add install directory to user PATH (idempotent). The registry is read and
    # written directly because [Environment]::GetEnvironmentVariable returns the
    # value with every %VARIABLE% in it already replaced, and saving that text
    # back would freeze those entries for good. A user with no Path at all is
    # read as an empty one.
    $EnvKey = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey("Environment")
    $StoredPath = [string]$EnvKey.GetValue("Path", "", "DoNotExpandEnvironmentNames")
    $Folders = [Environment]::ExpandEnvironmentVariables($StoredPath) -split ";"
    if ($Folders.TrimEnd("\") -notcontains $InstallDir) {
        $NewPath = ($StoredPath.TrimEnd(";") + ";$InstallDir").TrimStart(";")
        $EnvKey.SetValue("Path", $NewPath, "ExpandString")
        # Windows tells open programs about a change only when it is made through
        # SetEnvironmentVariable. Removing a variable that nobody has changes
        # nothing and sends that message.
        [Environment]::SetEnvironmentVariable("FLOE_PATH_CHANGED", [NullString]::Value, "User")
        Write-Host "Added $InstallDir to your PATH."
    }
    $EnvKey.Close()

    Write-Host ""
    Write-Host "Installed floe $Version to $InstallDir\$Binary"
    Write-Host "Open a new terminal, then run 'floe version' to verify."

} finally {
    Remove-Item -Recurse -Force $TmpDir -ErrorAction SilentlyContinue
}
