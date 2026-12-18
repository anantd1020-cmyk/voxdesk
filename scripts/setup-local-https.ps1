$ErrorActionPreference = "Stop"

$projectRoot = Split-Path -Parent $PSScriptRoot
$certificateDirectory = Join-Path $projectRoot "data\certs"
$pfxPath = Join-Path $certificateDirectory "voxdesk-server.pfx"
$rootCertificatePath = Join-Path $certificateDirectory "voxdesk-root.cer"
$envPath = Join-Path $projectRoot ".env"
$rootSubject = "CN=VoxDesk Local Development Root CA"
$leafSubject = "CN=VoxDesk Local HTTPS"
$firewallRuleName = "VoxDesk Local HTTPS and Certificate Download"

$route = Get-NetRoute -AddressFamily IPv4 -DestinationPrefix "0.0.0.0/0" |
  Sort-Object RouteMetric |
  Select-Object -First 1
if (-not $route) {
  throw "No active IPv4 network route was found."
}

$address = Get-NetIPAddress -AddressFamily IPv4 -InterfaceIndex $route.InterfaceIndex |
  Where-Object { $_.IPAddress -notmatch "^(127\.|169\.254\.)" } |
  Select-Object -First 1
if (-not $address) {
  throw "No local IPv4 address was found on the active network."
}
$lanAddress = $address.IPAddress

New-Item -ItemType Directory -Path $certificateDirectory -Force | Out-Null

foreach ($store in @("Cert:\CurrentUser\My", "Cert:\CurrentUser\Root")) {
  Get-ChildItem $store |
    Where-Object { $_.Subject -eq $rootSubject } |
    ForEach-Object { Remove-Item -LiteralPath "$store\$($_.Thumbprint)" -Force }
}
Get-ChildItem Cert:\CurrentUser\My |
  Where-Object { $_.Subject -eq $leafSubject -and $_.HasPrivateKey } |
  ForEach-Object { Remove-Item -LiteralPath "Cert:\CurrentUser\My\$($_.Thumbprint)" -Force }
foreach ($oldFile in @($pfxPath, $rootCertificatePath)) {
  if (Test-Path $oldFile) {
    Remove-Item -LiteralPath $oldFile -Force
  }
}

$root = New-SelfSignedCertificate `
  -Subject $rootSubject `
  -CertStoreLocation "Cert:\CurrentUser\My" `
  -KeyAlgorithm RSA `
  -KeyLength 2048 `
  -HashAlgorithm SHA256 `
  -KeyUsage CertSign,CRLSign,DigitalSignature `
  -KeyUsageProperty All `
  -NotAfter (Get-Date).AddYears(5) `
  -TextExtension @("2.5.29.19={critical}{text}ca=1&pathlength=1")

$ipSan = "2.5.29.17={text}IPAddress=$lanAddress"
$serverAuth = "2.5.29.37={text}1.3.6.1.5.5.7.3.1"
$leaf = New-SelfSignedCertificate `
  -Subject "CN=$lanAddress" `
  -Signer $root `
  -CertStoreLocation "Cert:\CurrentUser\My" `
  -KeyAlgorithm RSA `
  -KeyLength 2048 `
  -HashAlgorithm SHA256 `
  -KeyExportPolicy Exportable `
  -KeyUsage DigitalSignature,KeyEncipherment `
  -NotAfter (Get-Date).AddYears(2) `
  -TextExtension @($ipSan, $serverAuth)

$randomBytes = New-Object byte[] 32
$randomGenerator = [Security.Cryptography.RandomNumberGenerator]::Create()
$randomGenerator.GetBytes($randomBytes)
$randomGenerator.Dispose()
$pfxPassword = [Convert]::ToBase64String($randomBytes)
$securePassword = ConvertTo-SecureString $pfxPassword -AsPlainText -Force

Export-PfxCertificate -Cert $leaf -FilePath $pfxPath -Password $securePassword | Out-Null
Export-Certificate -Cert $root -FilePath $rootCertificatePath -Type CERT | Out-Null
Import-Certificate -FilePath $rootCertificatePath -CertStoreLocation "Cert:\CurrentUser\Root" | Out-Null

$existingEnv = if (Test-Path $envPath) {
  [IO.File]::ReadAllText($envPath)
} else {
  [IO.File]::ReadAllText((Join-Path $projectRoot ".env.example"))
}
$passwordSetting = "LOCAL_HTTPS_PFX_PASSWORD=$pfxPassword"
if ($existingEnv -match "(?m)^LOCAL_HTTPS_PFX_PASSWORD=.*$") {
  $existingEnv = [regex]::Replace($existingEnv, "(?m)^LOCAL_HTTPS_PFX_PASSWORD=.*$", $passwordSetting)
} else {
  $existingEnv = $existingEnv.TrimEnd() + "`r`n" + $passwordSetting + "`r`n"
}
[IO.File]::WriteAllText($envPath, $existingEnv, (New-Object Text.UTF8Encoding $false))

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
$isAdministrator = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if ($isAdministrator) {
  Get-NetFirewallRule -DisplayName $firewallRuleName -ErrorAction SilentlyContinue |
    Remove-NetFirewallRule
  New-NetFirewallRule `
    -DisplayName $firewallRuleName `
    -Direction Inbound `
    -Action Allow `
    -Protocol TCP `
    -LocalPort 3001,3443 `
    -RemoteAddress LocalSubnet `
    -Profile Any `
    -Description "VoxDesk local HTTPS and public root-certificate download, restricted to the local subnet." |
    Out-Null
} else {
  Write-Warning "Run this command in an Administrator PowerShell to enable phone access: New-NetFirewallRule -DisplayName '$firewallRuleName' -Direction Inbound -Action Allow -Protocol TCP -LocalPort 3001,3443 -RemoteAddress LocalSubnet -Profile Any"
}

Write-Output "VoxDesk phone URL: https://${lanAddress}:3443"
Write-Output "Install this CA certificate on the phone: http://${lanAddress}:3001/voxdesk-root.cer"
Write-Output "Certificate SHA-256 thumbprint: $($root.Thumbprint)"
Write-Output "Restart VoxDesk after this script finishes."
