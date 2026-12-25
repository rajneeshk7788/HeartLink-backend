# Saves the database connection string from the clipboard into backend/.env as
# TARGET_DATABASE_URL. Never prints it.
$text = (Get-Clipboard -Raw)
$match = [regex]::Match([string]$text, 'postgres(ql)?://[^\s''"]+')
if (-not $match.Success) {
  Write-Host 'NOT SAVED: the clipboard has no connection string. In Neon click Connect, then the copy button, and run this again.' -ForegroundColor Yellow
  exit 1
}
$url = $match.Value
if ($url -match '\*{3,}') {
  Write-Host 'NOT SAVED: the password is hidden (****). In Neon click "Show password", copy again, and run this again.' -ForegroundColor Yellow
  exit 1
}
if ($url -notmatch '@[^/]*neon\.tech') {
  Write-Host 'NOT SAVED: this is not a Neon connection string.' -ForegroundColor Yellow
  exit 1
}
$file = Join-Path $PSScriptRoot '..\.env'
$lines = @([IO.File]::ReadAllLines($file) | Where-Object { $_ -notmatch '^TARGET_DATABASE_URL=' })
[IO.File]::WriteAllLines($file, [string[]]($lines + "TARGET_DATABASE_URL=$url"))
Set-Clipboard -Value $url
Write-Host 'SAVED on this PC. The clean string is still on your clipboard: now paste it into DATABASE_URL in Render.' -ForegroundColor Green
