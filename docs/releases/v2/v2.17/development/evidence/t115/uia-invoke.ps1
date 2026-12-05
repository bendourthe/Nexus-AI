# Invoke a named button inside one process's window through UI Automation (no mouse movement).
# Usage: powershell -File uia-invoke.ps1 -ProcessId <pid> -Name <button name>
param([Parameter(Mandatory)][int]$ProcessId, [Parameter(Mandatory)][string]$Name)
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$root = [System.Windows.Automation.AutomationElement]::RootElement
$byPid = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty, $ProcessId)
$window = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $byPid)
if (-not $window) { Write-Output "no window for process $ProcessId"; exit 2 }
$byName = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, $Name)
$element = $window.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $byName)
if (-not $element) { Write-Output "no element named '$Name'"; exit 3 }
$pattern = $null
if ($element.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) { $pattern.Invoke(); Write-Output "invoked '$Name'"; exit 0 }
if ($element.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) { $pattern.Select(); Write-Output "selected '$Name'"; exit 0 }
Write-Output "'$Name' has no invoke or select pattern ($($element.Current.ControlType.ProgrammaticName))"; exit 4
