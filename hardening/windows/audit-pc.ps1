# Windows PC security audit. READ-ONLY by default: it reports, it changes nothing.
# Add -Apply to turn on the safe fixes (firewall, Defender real-time, SMBv1 off).
# Run in an ADMIN PowerShell:  powershell -ExecutionPolicy Bypass -File .\audit-pc.ps1
# Nothing is sent anywhere. Everything stays on this PC.
# NOTE: written carefully but not run on a real Windows PC by its author. Run it
# without -Apply first and read the output.
param([switch]$Apply)

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
           ).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) { Write-Host "Please run PowerShell as Administrator." -ForegroundColor Red; exit 1 }

$script:issues = 0
function Report($ok, $name, $detail) {
  if ($ok) { Write-Host ("[ OK ] " + $name) -ForegroundColor Green }
  else { $script:issues++; Write-Host ("[FIX ] " + $name + " -> " + $detail) -ForegroundColor Yellow }
}

Write-Host ("Mode: " + $(if ($Apply) { "APPLY" } else { "AUDIT ONLY" })) -ForegroundColor Cyan

# Microsoft Defender real-time protection
try {
  $mp = Get-MpComputerStatus
  Report $mp.RealTimeProtectionEnabled "Defender real-time protection" "turn it on (Windows Security > Virus & threat protection)"
  if (-not $mp.RealTimeProtectionEnabled -and $Apply) { Set-MpPreference -DisableRealtimeMonitoring $false }
  $age = (New-TimeSpan -Start $mp.AntivirusSignatureLastUpdated -End (Get-Date)).Days
  Report ($age -le 3) "Defender signatures up to date ($age days old)" "run Windows Update / Update-MpSignature"
} catch { Report $false "Defender status readable" "another antivirus may be managing the PC; check it is active" }

# Firewall on for every profile
foreach ($p in Get-NetFirewallProfile) {
  Report $p.Enabled ("Firewall enabled: " + $p.Name) "Set-NetFirewallProfile -Profile $($p.Name) -Enabled True"
  if (-not $p.Enabled -and $Apply) { Set-NetFirewallProfile -Profile $p.Name -Enabled True }
}

# Disk encryption
try {
  $bl = Get-BitLockerVolume -MountPoint $env:SystemDrive
  Report ($bl.ProtectionStatus -eq "On") "BitLocker on system drive" "enable BitLocker and SAVE the recovery key somewhere safe, offline"
} catch { Report $false "BitLocker status readable" "your Windows edition may use 'Device encryption' instead; check Settings > Privacy & security" }

# SMBv1 (old, exploited by worms)
try {
  $smb1 = (Get-SmbServerConfiguration).EnableSMB1Protocol
  Report (-not $smb1) "SMBv1 disabled" "Set-SmbServerConfiguration -EnableSMB1Protocol `$false"
  if ($smb1 -and $Apply) { Set-SmbServerConfiguration -EnableSMB1Protocol $false -Force }
} catch { }

# Remote Desktop exposed?
$rdp = (Get-ItemProperty "HKLM:\System\CurrentControlSet\Control\Terminal Server").fDenyTSConnections
Report ($rdp -eq 1) "Remote Desktop off (unless you need it)" "Settings > System > Remote Desktop > Off. If you need it, keep it behind a VPN, never on the open internet. (Not changed automatically.)"

# UAC
$uac = (Get-ItemProperty "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System").EnableLUA
Report ($uac -eq 1) "User Account Control on" "turn UAC on in Control Panel > User Accounts"

# Secure Boot
try { Report (Confirm-SecureBootUEFI) "Secure Boot on" "enable in BIOS/UEFI settings" } catch { Report $false "Secure Boot readable" "this PC may use legacy BIOS" }

# Daily account is not an administrator
$me = [Security.Principal.WindowsIdentity]::GetCurrent().Name
Write-Host ("[ i  ] You are running as " + $me + ". For daily use, a non-administrator account is safer.") -ForegroundColor Cyan

# Pending Windows updates are not checked here (needs Windows Update UI). Do it by hand.
Write-Host "[ i  ] Also check by hand: Settings > Windows Update shows 'You're up to date'." -ForegroundColor Cyan

Write-Host ""
if ($script:issues -eq 0) { Write-Host "All automatic checks passed." -ForegroundColor Green }
else { Write-Host ("$($script:issues) item(s) need attention." + $(if (-not $Apply) { " Re-run with -Apply to fix the safe ones." } else { "" })) -ForegroundColor Yellow }
