# Vendor Connections - set the TD SYNNEX credentials and the cron secret.
#
# Run from the repo root in Windows PowerShell 5.1:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\set-vendor-sync-secrets.ps1 -Environment sandbox
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\set-vendor-sync-secrets.ps1 -Environment production
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\set-vendor-sync-secrets.ps1 -CronOnly
#
# What it does:
#   1. Reads the TD SYNNEX client ID, then the client secret, from the clipboard
#      (copy each from your password manager when asked, then press Enter).
#   2. Creates a random cron secret the first time (or when -RotateCron is given).
#   3. Sets the Supabase function secrets through a temporary env file, which is
#      deleted afterwards:
#        sandbox:    TDSYNNEX_UAT_CLIENT_ID, TDSYNNEX_UAT_CLIENT_SECRET
#        production: TDSYNNEX_CLIENT_ID, TDSYNNEX_CLIENT_SECRET
#        both:       VENDOR_SYNC_CRON_SECRET
#   4. Stores the function URL and the cron secret in Supabase Vault
#      (vendor_sync_function_url, vendor_sync_cron_secret) so pg_cron can call
#      the function. Needs add_vendor_connections.sql applied first.
#
# Nothing secret is printed or passed on a command line.

param(
  [ValidateSet('sandbox', 'production')]
  [string]$Environment = 'sandbox',
  [switch]$CronOnly,
  [switch]$RotateCron
)

$ErrorActionPreference = 'Stop'
$utf8NoBom = New-Object System.Text.UTF8Encoding $false

# Work from the repo root no matter where we were started: the Supabase CLI
# finds the linked project from the current folder, and a machine profile can
# move a new PowerShell to C:\ before this script runs.
Set-Location (Resolve-Path (Join-Path $PSScriptRoot '..'))

$refFile = Join-Path $PSScriptRoot '..\supabase\.temp\project-ref'
if (-not (Test-Path $refFile)) { throw 'Supabase CLI is not linked (supabase\.temp\project-ref missing). Run: npx supabase link' }
$projectRef = (Get-Content $refFile -Raw).Trim()
$functionUrl = "https://$projectRef.supabase.co/functions/v1/vendor-price-sync"

function Read-ClipboardValue([string]$what) {
  Write-Host ''
  Write-Host "Copy the $what to the clipboard, then press Enter." -ForegroundColor Cyan
  [void](Read-Host)
  $value = (Get-Clipboard -Raw)
  if ($null -eq $value) { throw "Clipboard is empty ($what)." }
  $value = $value.Trim()
  if ($value.Length -lt 8) { throw "That doesn't look like a $what (too short)." }
  Write-Host "  Got it ($($value.Length) characters)." -ForegroundColor Green
  return $value
}

# Run an npx/supabase command without letting its stderr chatter (e.g.
# "Initialising login role...") become a terminating error under
# $ErrorActionPreference = 'Stop' in Windows PowerShell 5.1. Callers check
# $LASTEXITCODE. -Quiet drops stderr; otherwise it is shown as plain text.
function Invoke-Native([scriptblock]$Command, [switch]$Quiet) {
  $ErrorActionPreference = 'Continue'
  if ($Quiet) {
    & $Command 2>$null
  } else {
    & $Command 2>&1 | ForEach-Object {
      if ($_ -is [System.Management.Automation.ErrorRecord]) { Write-Host $_.Exception.Message } else { $_ }
    }
  }
}

function New-RandomSecret {
  $bytes = New-Object byte[] 32
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  return ([Convert]::ToBase64String($bytes) -replace '[+/=]', '')
}

$secrets = [ordered]@{}

if (-not $CronOnly) {
  if ($Environment -eq 'sandbox') { $prefix = 'TDSYNNEX_UAT_' } else { $prefix = 'TDSYNNEX_' }
  $secrets["${prefix}CLIENT_ID"] = Read-ClipboardValue "TD SYNNEX $Environment client ID"
  $secrets["${prefix}CLIENT_SECRET"] = Read-ClipboardValue "TD SYNNEX $Environment client secret"
}

# Cron secret: keep the one already in Vault unless asked to rotate.
$cronSecret = $null
if (-not $RotateCron) {
  $existing = Invoke-Native -Quiet { npx supabase db query --linked --agent=no -o csv "select decrypted_secret from vault.decrypted_secrets where name = 'vendor_sync_cron_secret';" }
  if ($LASTEXITCODE -eq 0 -and $existing) {
    $lines = @($existing | Where-Object { $_ -and $_ -ne 'decrypted_secret' })
    if ($lines.Count -gt 0) { $cronSecret = $lines[0].Trim() }
  }
}
if (-not $cronSecret) { $cronSecret = New-RandomSecret; Write-Host 'Created a new cron secret.' }
$secrets['VENDOR_SYNC_CRON_SECRET'] = $cronSecret

# 3. Function secrets via a temporary env file.
$envFile = Join-Path $env:TEMP ("vendor-sync-" + [guid]::NewGuid().ToString() + '.env')
try {
  $text = ($secrets.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" }) -join "`n"
  [System.IO.File]::WriteAllText($envFile, $text + "`n", $utf8NoBom)
  Write-Host ''
  Write-Host ('Setting function secrets: ' + (($secrets.Keys) -join ', '))
  Invoke-Native { npx supabase secrets set --env-file $envFile --project-ref $projectRef } | Out-Host
  if ($LASTEXITCODE -ne 0) { throw 'supabase secrets set failed.' }
} finally {
  if (Test-Path $envFile) { Remove-Item $envFile -Force }
}

# 4. Vault entries for pg_cron (SQL through a temporary file).
$escapedSecret = $cronSecret.Replace("'", "''")
$escapedUrl = $functionUrl.Replace("'", "''")
$sql = @"
do `$`$
begin
  if exists (select 1 from vault.secrets where name = 'vendor_sync_cron_secret') then
    perform vault.update_secret((select id from vault.secrets where name = 'vendor_sync_cron_secret'), '$escapedSecret');
  else
    perform vault.create_secret('$escapedSecret', 'vendor_sync_cron_secret');
  end if;
  if exists (select 1 from vault.secrets where name = 'vendor_sync_function_url') then
    perform vault.update_secret((select id from vault.secrets where name = 'vendor_sync_function_url'), '$escapedUrl');
  else
    perform vault.create_secret('$escapedUrl', 'vendor_sync_function_url');
  end if;
end `$`$;
"@
$sqlFile = Join-Path $env:TEMP ("vendor-sync-" + [guid]::NewGuid().ToString() + '.sql')
try {
  [System.IO.File]::WriteAllText($sqlFile, $sql, $utf8NoBom)
  Write-Host 'Saving the function URL and cron secret in Vault...'
  Invoke-Native -Quiet { npx supabase db query --linked --agent=no -f $sqlFile } | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Vault update failed. Is add_vendor_connections.sql applied?' }
} finally {
  if (Test-Path $sqlFile) { Remove-Item $sqlFile -Force }
}

Set-Clipboard -Value ' '
Write-Host ''
Write-Host 'Done. The clipboard has been cleared.' -ForegroundColor Green
Write-Host "Function URL in Vault: $functionUrl"
