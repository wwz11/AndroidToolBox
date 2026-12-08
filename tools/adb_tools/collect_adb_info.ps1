<#
.SYNOPSIS
    Collects comprehensive Android device, current UI/screen, foreground app, and full logcat info via adb.
.PARAMETER PackageName
    Optional package name. If omitted, tries to detect the current foreground app.
.PARAMETER DeviceId
    Optional adb serial number when multiple devices are connected.
.PARAMETER OutDir
    Directory to save full logcat, screenshot, and UI hierarchy XML.
.PARAMETER AppLogLines
    Number of recent logcat lines for the target app/process (default: 150).
#>
param(
    [string]$PackageName = "",
    [string]$DeviceId = "",
    [string]$OutDir = "",
    [int]$AppLogLines = 150,
    [switch]$SkipBugreport
)

$ErrorActionPreference = "SilentlyContinue"

if (-not (Get-Command adb -ErrorAction SilentlyContinue)) {
    Write-Output "ERROR: adb not found in PATH."
    exit 1
}

$devicesRaw = adb devices | Select-String -Pattern "\tdevice$"
$deviceList = @()
foreach ($line in $devicesRaw) {
    $serial = ($line.ToString() -split "\t")[0].Trim()
    if ($serial) { $deviceList += $serial }
}

if ($deviceList.Count -eq 0) {
    Write-Output "NO_DEVICE: No connected adb device in 'device' state."
    exit 0
}

if (-not $DeviceId) {
    if ($deviceList.Count -gt 1) {
        Write-Output "MULTIPLE_DEVICES: $($deviceList -join ', '). Using first device: $($deviceList[0])"
    }
    $DeviceId = $deviceList[0]
}

if (-not $OutDir) {
    $OutDir = Join-Path $env:TEMP "adb_bug_capture_$DeviceId"
}
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$ts = Get-Date -Format "yyyyMMdd_HHmmss"

function Invoke-Adb {
    param([string[]]$AdbArgs)
    & adb -s $DeviceId @AdbArgs
}

# 1. Device, OS & Network Info
$manufacturer = (Invoke-Adb @("shell", "getprop", "ro.product.manufacturer") | Out-String).Trim()
$model        = (Invoke-Adb @("shell", "getprop", "ro.product.model") | Out-String).Trim()
$androidVer   = (Invoke-Adb @("shell", "getprop", "ro.build.version.release") | Out-String).Trim()
$sdkVer       = (Invoke-Adb @("shell", "getprop", "ro.build.version.sdk") | Out-String).Trim()
$romDisplay   = (Invoke-Adb @("shell", "getprop", "ro.build.display.id") | Out-String).Trim()

$netStatus = (Invoke-Adb @("shell", "dumpsys", "connectivity") | Select-String -Pattern "Active default network:|Transports:" | Select-Object -First 2 | Out-String).Trim()
if (-not $netStatus) { $netStatus = "unknown" }

# 2. Foreground Activity & Package Info
$resumedLine = (Invoke-Adb @("shell", "dumpsys", "activity", "activities") | Select-String -Pattern "mResumedActivity|topResumedActivity" | Select-Object -First 1 | Out-String).Trim()
$topActivity = ""
if ($resumedLine -match "([a-zA-Z0-9_\.]+/[a-zA-Z0-9_\.\$]+)") {
    $topActivity = $Matches[1]
    if (-not $PackageName) {
        $PackageName = ($topActivity -split "/")[0]
    }
}

$versionName = ""
$versionCode = ""
$appPids = @()
if ($PackageName) {
    $pkgDump = Invoke-Adb @("shell", "dumpsys", "package", $PackageName)
    $vnMatch = $pkgDump | Select-String -Pattern "versionName=(.+)$" | Select-Object -First 1
    $vcMatch = $pkgDump | Select-String -Pattern "versionCode=(\d+)" | Select-Object -First 1
    if ($vnMatch) { $versionName = $vnMatch.Matches[0].Groups[1].Value.Trim() }
    if ($vcMatch) { $versionCode = $vcMatch.Matches[0].Groups[1].Value.Trim() }

    # Find all PIDs belonging to this package (including :service / :remote processes)
    $psLines = Invoke-Adb @("shell", "ps", "-A") | Select-String -SimpleMatch $PackageName
    foreach ($pl in $psLines) {
        $parts = ($pl.ToString().Trim() -split "\s+")
        if ($parts.Length -ge 2 -and $parts[1] -match "^\d+$") {
            $appPids += $parts[1]
        }
    }
}

# 3. Capture Screenshot
$screenshotPath = Join-Path $OutDir "screenshot_$ts.png"
cmd /c "adb -s $DeviceId exec-out screencap -p > `"$screenshotPath`"" 2>$null
$hasScreenshot = (Test-Path $screenshotPath) -and ((Get-Item $screenshotPath).Length -gt 0)

# 4. Dump UI Hierarchy (uiautomator)
$uiDumpPath = Join-Path $OutDir "window_dump_$ts.xml"
$uiDumpOut = Invoke-Adb @("shell", "uiautomator", "dump", "/sdcard/window_dump.xml") | Out-String
if ($uiDumpOut -match "UI hierchary dumped to|UI hierarchy dumped to") {
    Invoke-Adb @("pull", "/sdcard/window_dump.xml", $uiDumpPath) | Out-Null
    Invoke-Adb @("shell", "rm", "/sdcard/window_dump.xml") | Out-Null
}
$hasUiDump = (Test-Path $uiDumpPath) -and ((Get-Item $uiDumpPath).Length -gt 0)

# Extract visible text/content-desc from UI XML for quick reading
$uiTexts = @()
if ($hasUiDump) {
    try {
        [xml]$xmlDoc = Get-Content $uiDumpPath -Encoding UTF8
        $nodes = $xmlDoc.SelectNodes("//node")
        foreach ($n in $nodes) {
            $t = $n.GetAttribute("text")
            $d = $n.GetAttribute("content-desc")
            $r = $n.GetAttribute("resource-id")
            $foc = $n.GetAttribute("focused")
            $sel = $n.GetAttribute("selected")
            if ($t -or $d) {
                $shortId = if ($r -match ":id/(.+)$") { $Matches[1] } else { "" }
                $label = if ($t) { $t } else { $d }
                $flags = @()
                if ($foc -eq "true") { $flags += "FOCUSED" }
                if ($sel -eq "true") { $flags += "SELECTED" }
                $flagPrefix = if ($flags.Count -gt 0) { "[$($flags -join ',')] " } else { "" }
                if ($shortId) { $uiTexts += "$flagPrefix[$shortId] $label" } else { $uiTexts += "$flagPrefix$label" }
            }
        }
    } catch {}
}

# 5. Capture Full Logcat, Events Buffer & Crash Buffer
$fullLogPath = Join-Path $OutDir "logcat_full_$ts.txt"
$eventsLogPath = Join-Path $OutDir "logcat_events_$ts.txt"
$crashLogPath = Join-Path $OutDir "logcat_crash_$ts.txt"
cmd /c "adb -s $DeviceId logcat -d -v threadtime > `"$fullLogPath`"" 2>$null
cmd /c "adb -s $DeviceId logcat -d -b events -v threadtime > `"$eventsLogPath`"" 2>$null
cmd /c "adb -s $DeviceId logcat -d -b crash -v threadtime > `"$crashLogPath`"" 2>$null

# 5b. Capture Activity Task Stack, Recent Input Events, UsageStats & Dropbox
$actStackLines = Invoke-Adb @("shell", "dumpsys", "activity", "activities") |
    Select-String -Pattern "TaskRecord|Task\{|Hist #|mResumedActivity|topResumedActivity|realActivity" |
    Select-Object -First 35 |
    ForEach-Object { $_.Line.Trim() }

$inputDumpPath = Join-Path $OutDir "dumpsys_input_$ts.txt"
cmd /c "adb -s $DeviceId shell dumpsys input > `"$inputDumpPath`"" 2>$null
$inputLines = @()
if (Test-Path $inputDumpPath) {
    $inputLines = Get-Content $inputDumpPath |
        Select-String -Pattern "KeyEvent|MotionEvent|InboundEvent|Recent|Dispatch|Focus|mFocusedWindow|CurrentFocus" |
        Select-Object -Last 35 |
        ForEach-Object { $_.Line.Trim() }
}

$usageDumpPath = Join-Path $OutDir "dumpsys_usagestats_$ts.txt"
cmd /c "adb -s $DeviceId shell dumpsys usagestats > `"$usageDumpPath`"" 2>$null
$usageLines = @()
if (Test-Path $usageDumpPath) {
    $usageLines = Get-Content $usageDumpPath |
        Select-String -Pattern "ACTIVITY_RESUMED|ACTIVITY_PAUSED|USER_INTERACTION|MOVE_TO_FOREGROUND|MOVE_TO_BACKGROUND" |
        Select-Object -Last 35 |
        ForEach-Object { $_.Line.Trim() }
}

$dropboxLines = Invoke-Adb @("shell", "dumpsys", "dropbox") |
    Select-String -Pattern "data_app_crash|data_app_anr|system_app_crash|system_app_anr|SYSTEM_TOMBSTONE|watchdog" |
    Select-Object -Last 15 |
    ForEach-Object { $_.Line.Trim() }

# 6. Capture Android Bugreport (zip)
$bugreportPath = Join-Path $OutDir "bugreport_$ts.zip"
$hasBugreport = $false
if (-not $SkipBugreport) {
    & adb -s $DeviceId bugreport $bugreportPath | Out-Null
    $hasBugreport = (Test-Path $bugreportPath) -and ((Get-Item $bugreportPath).Length -gt 0)
}

Write-Output "=== DEVICE ==="
Write-Output "Serial: $DeviceId"
Write-Output "Device: $manufacturer $model"
Write-Output "Android: $androidVer (SDK $sdkVer)"
Write-Output "ROM: $romDisplay"
Write-Output "Network: $($netStatus -replace '\r?\n', ' | ')"
Write-Output ""
Write-Output "=== APP & PAGE ==="
Write-Output "Package: $PackageName"
Write-Output "Version: $versionName ($versionCode)"
Write-Output "TopActivity: $topActivity"
Write-Output "AppPIDs: $($appPids -join ', ')"
Write-Output ""
Write-Output "=== ARTIFACTS ==="
Write-Output "OutDir: $OutDir"
Write-Output "Screenshot: $(if ($hasScreenshot) { $screenshotPath } else { 'failed' })"
Write-Output "UIDumpXML: $(if ($hasUiDump) { $uiDumpPath } else { 'failed' })"
Write-Output "FullLogcat: $(if (Test-Path $fullLogPath) { $fullLogPath } else { 'failed' })"
Write-Output "Bugreport: $(if ($SkipBugreport) { 'skipped' } elseif ($hasBugreport) { $bugreportPath } else { 'failed' })"
Write-Output ""
Write-Output "=== CURRENT UI TEXTS ==="
if ($uiTexts.Count -gt 0) {
    $uiTexts | Select-Object -Unique | ForEach-Object { Write-Output $_ }
} else {
    Write-Output "(none extracted)"
}
Write-Output ""
Write-Output "=== ACTIVITY TASK STACK ==="
if ($actStackLines) { $actStackLines | ForEach-Object { Write-Output $_ } } else { Write-Output "(none)" }
Write-Output ""
Write-Output "=== EVENTS TRACE (logcat -b events, last 50) ==="
if (Test-Path $eventsLogPath) {
    $evMatched = Select-String -Path $eventsLogPath -Pattern "am_create_activity|am_resume_activity|am_pause_activity|am_finish_activity|am_focused_activity|input_focus|am_crash|am_anr|am_proc_died|wm_task_created" |
        Select-Object -Last 50
    if ($evMatched) { $evMatched | ForEach-Object { $_.Line } } else { Write-Output "(no matching events)" }
} else {
    Write-Output "(missing)"
}
Write-Output ""
Write-Output "=== RECENT INPUT EVENTS (dumpsys input) ==="
if ($inputLines) { $inputLines | ForEach-Object { Write-Output $_ } } else { Write-Output "(none)" }
Write-Output ""
Write-Output "=== USAGE STATS EVENTS (dumpsys usagestats) ==="
if ($usageLines) { $usageLines | ForEach-Object { Write-Output $_ } } else { Write-Output "(none)" }
Write-Output ""
Write-Output "=== DROPBOX CRASH/ANR ==="
if ($dropboxLines) { $dropboxLines | ForEach-Object { Write-Output $_ } } else { Write-Output "(none)" }
Write-Output ""
Write-Output "=== CRASH BUFFER ==="
if ((Test-Path $crashLogPath) -and ((Get-Item $crashLogPath).Length -gt 0)) {
    Get-Content $crashLogPath -Tail 60
} else {
    Write-Output "(empty)"
}
Write-Output ""
Write-Output "=== TARGET APP RECENT LOGS (all levels, last $AppLogLines lines) ==="
if ((Test-Path $fullLogPath) -and ($appPids.Count -gt 0)) {
    $pidPattern = "^\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d+\s+(" + ($appPids -join "|") + ")\s+"
    $matched = Select-String -Path $fullLogPath -Pattern $pidPattern | Select-Object -Last $AppLogLines
    if ($matched) {
        $matched | ForEach-Object { $_.Line }
    } else {
        Write-Output "(no matching PID lines)"
    }
} else {
    Write-Output "(no target PIDs or logcat_full missing)"
}
