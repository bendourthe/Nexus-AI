# T113 guest script: runs inside a fresh Windows Sandbox only.
$ErrorActionPreference = 'Continue'
$In = 'C:\NexusInput'
$Out = 'C:\NexusOutput'
$Log = Join-Path $Out 'steps.jsonl'
function Write-Step($name, $data) {
    $entry = [ordered]@{ step = $name; at = (Get-Date).ToUniversalTime().ToString('o'); data = $data }
    ($entry | ConvertTo-Json -Depth 8 -Compress) | Add-Content -Path $Log -Encoding UTF8
}
function Get-Sha($p) { if (Test-Path -LiteralPath $p) { (Get-FileHash -Algorithm SHA256 -LiteralPath $p).Hash.ToLower() } else { $null } }
function Get-Windows {
    Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } |
        ForEach-Object { [ordered]@{ name = $_.ProcessName; id = $_.Id; title = $_.MainWindowTitle } }
}
$AppDir = Join-Path $env:LOCALAPPDATA 'Nexus AI Studio'
$NexusHome = Join-Path $env:USERPROFILE '.nexus'
$RuntimeNode = Join-Path $env:LOCALAPPDATA 'Nexus\runtime\node\node.exe'

try {
    # 0. Refuse anywhere but a clean Sandbox.
    $clean = [ordered]@{
        user = $env:USERNAME; appDir = (Test-Path $AppDir); nexusHome = (Test-Path $NexusHome)
        systemNode = [bool](Get-Command node -ErrorAction SilentlyContinue)
        vcruntime140 = (Test-Path "$env:WINDIR\System32\vcruntime140.dll")
        os = (Get-CimInstance Win32_OperatingSystem).Caption + ' ' + (Get-CimInstance Win32_OperatingSystem).BuildNumber
    }
    Write-Step 'preconditions' $clean
    if ($env:USERNAME -ne 'WDAGUtilityAccount' -or $clean.appDir -or $clean.nexusHome) { Write-Step 'refused' 'not a clean sandbox'; return }

    # 1. Install the exact candidate bytes through the real installer executable.
    $setup = Join-Path $In 'NexusSetup.exe'
    Write-Step 'installer' @{ sha256 = (Get-Sha $setup); bytes = (Get-Item $setup).Length }
    $t = Get-Date
    $proc = Start-Process -FilePath $setup -ArgumentList @('--headless-smoke', (Join-Path $In 't113-profile.json'), '--smoke-output', (Join-Path $Out 'install-result.json')) -PassThru `
        -RedirectStandardOutput (Join-Path $Out 'install-stdout.log') -RedirectStandardError (Join-Path $Out 'install-stderr.log')
    $null = $proc.Handle
    $finished = $proc.WaitForExit(2400000)
    Write-Step 'install' @{ finished = $finished; exitCode = $proc.ExitCode; seconds = [int]((Get-Date) - $t).TotalSeconds }

    # 2. Bind the installed bytes.
    $shell = Join-Path $AppDir 'nexus-shell.exe'
    $resources = @()
    if (Test-Path $AppDir) {
        $resources = Get-ChildItem -LiteralPath $AppDir -Recurse -File -ErrorAction SilentlyContinue |
            Where-Object { $_.Extension -in '.exe', '.dll', '.node' -or $_.Name -eq 'main.js' } |
            ForEach-Object { [ordered]@{ path = $_.FullName.Substring($AppDir.Length + 1); bytes = $_.Length; sha256 = (Get-Sha $_.FullName) } }
    }
    Write-Step 'installedBytes' @{ appDir = $AppDir; shellSha256 = (Get-Sha $shell); resources = $resources; runtimeNode = (Get-Sha $RuntimeNode); runtimeNodeVersion = (& $RuntimeNode --version 2>$null) }
    $imports = $null
    if (Test-Path $shell) { $imports = (Select-String -LiteralPath $shell -Pattern 'vcruntime140' -SimpleMatch -List -ErrorAction SilentlyContinue) -ne $null }
    Write-Step 'crtLinkage' @{ shellMentionsVcruntime = $imports }

    # 3. Windows integration written by the installer.
    $uninstall = @()
    foreach ($root in 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall') {
        Get-ChildItem $root -ErrorAction SilentlyContinue | ForEach-Object {
            $p = Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue
            if ($p.DisplayName -like '*Nexus*') { $uninstall += [ordered]@{ key = $_.PSChildName; displayName = $p.DisplayName; version = $p.DisplayVersion; uninstallString = $p.UninstallString; installLocation = $p.InstallLocation } }
        }
    }
    $menu = Get-ChildItem -Path "$env:APPDATA\Microsoft\Windows\Start Menu\Programs" -Recurse -Filter '*.lnk' -ErrorAction SilentlyContinue | Where-Object { $_.Name -like '*Nexus*' }
    $desk = @(Get-ChildItem -Path ([Environment]::GetFolderPath('Desktop')), "$env:PUBLIC\Desktop" -Filter '*.lnk' -ErrorAction SilentlyContinue | Where-Object { $_.Name -like '*Nexus*' })
    $wsh = New-Object -ComObject WScript.Shell
    $lnkInfo = { param($f) [ordered]@{ path = $f.FullName; target = $wsh.CreateShortcut($f.FullName).TargetPath } }
    $nexusUrl = Test-Path 'Registry::HKEY_CLASSES_ROOT\nexus'
    $workflowAssoc = Test-Path 'Registry::HKEY_CLASSES_ROOT\.nexus-workflow.json'
    Write-Step 'integration' @{ uninstallKeys = $uninstall; startMenu = @($menu | ForEach-Object { & $lnkInfo $_ }); desktop = @($desk | ForEach-Object { & $lnkInfo $_ }); nexusUrlHandler = $nexusUrl; workflowAssociation = $workflowAssoc }

    # 4. Launch through the Start Menu shortcut (shell execute, as a user click does).
    $port = 9333
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=$port --remote-allow-origins=*"
    $before = @(Get-Process | Select-Object -ExpandProperty Id)
    $lnk = @($menu)[0]
    if ($lnk) { Start-Process -FilePath $lnk.FullName } else { Start-Process -FilePath $shell }
    Write-Step 'launch' @{ via = $(if ($lnk) { $lnk.FullName } else { $shell }) }

    # 5. Scoped MP4 fixture in the app's private video output tree, plus an outside control.
    $videos = Join-Path $NexusHome 'outputs\videos'
    New-Item -ItemType Directory -Force -Path $videos | Out-Null
    Copy-Item (Join-Path $In 'clip.mp4') (Join-Path $videos 't113-clip.mp4') -Force
    $outside = Join-Path $env:TEMP 't113-outside.mp4'
    Copy-Item (Join-Path $In 'clip.mp4') $outside -Force
    $probe = Start-Process -FilePath $RuntimeNode -ArgumentList @((Join-Path $In 'cdp-probe.mjs'), $port, $Out, (Join-Path $videos 't113-clip.mp4'), $outside) -PassThru -WindowStyle Hidden `
        -RedirectStandardOutput (Join-Path $Out 'probe-stdout.log') -RedirectStandardError (Join-Path $Out 'probe-stderr.log')
    $null = $probe.Handle
    $probeDone = $probe.WaitForExit(240000)
    Write-Step 'probe' @{ finished = $probeDone; exitCode = $probe.ExitCode }

    # 6. Console windows while the app runs.
    $after = Get-Process | Where-Object { $before -notcontains $_.Id }
    Write-Step 'consoles' @{ windows = @(Get-Windows); newProcesses = @($after | ForEach-Object { [ordered]@{ name = $_.ProcessName; id = $_.Id; hasWindow = ($_.MainWindowHandle -ne 0) } }) }

    # 7. Close the window and look for orphans.
    $app = Get-Process -Name 'nexus-shell' -ErrorAction SilentlyContinue | Select-Object -First 1
    $closed = $false
    if ($app) { $null = $app.CloseMainWindow(); $closed = $app.WaitForExit(30000) }
    Start-Sleep -Seconds 5
    $left = Get-Process | Where-Object { $before -notcontains $_.Id -and $_.ProcessName -in 'nexus-shell', 'node', 'msedgewebview2', 'python', 'conhost' }
    Write-Step 'close' @{ appFound = [bool]$app; closedWithin30s = $closed; leftover = @($left | ForEach-Object { [ordered]@{ name = $_.ProcessName; id = $_.Id; path = $_.Path } }) }

    # 8. Silent uninstall through the registered uninstaller; data is expected to stay.
    $uninst = Join-Path $AppDir 'uninstall.exe'
    if (Test-Path $uninst) {
        $u = Start-Process -FilePath $uninst -ArgumentList '/S' -PassThru
        $null = $u.Handle; $uDone = $u.WaitForExit(300000)
        Start-Sleep -Seconds 5
        Write-Step 'uninstallSilent' @{ finished = $uDone; exitCode = $u.ExitCode; appDirLeft = (Test-Path $shell); nexusHomeKept = (Test-Path $NexusHome); videoKept = (Test-Path (Join-Path $videos 't113-clip.mp4')); tauriDataKept = (Test-Path (Join-Path $env:LOCALAPPDATA 'ai.nexus.shell')); startMenuLeft = @(Get-ChildItem -Path "$env:APPDATA\Microsoft\Windows\Start Menu\Programs" -Recurse -Filter '*.lnk' -ErrorAction SilentlyContinue | Where-Object { $_.Name -like '*Nexus*' }).Count }
    } else {
        Write-Step 'uninstallSilent' @{ error = 'uninstall.exe not found'; listing = @(Get-ChildItem $AppDir -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Name) }
    }
} catch {
    Write-Step 'error' @{ message = $_.Exception.Message; line = $_.InvocationInfo.ScriptLineNumber }
} finally {
    Write-Step 'done' @{}
    Set-Content -Path (Join-Path $Out 'done.txt') -Value 'done'
}
