$ErrorActionPreference = "Stop"

Set-Location -LiteralPath "$PSScriptRoot\frontend"
npm run dev:local
