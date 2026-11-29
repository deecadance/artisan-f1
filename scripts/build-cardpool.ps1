<#
.SYNOPSIS
  Rebuilds data/cardpool.js: every card legal in the Artisan pool of the given sets
  (commons and uncommons of the MAIN sets only), downloaded from the Scryfall API.

.DESCRIPTION
  Rules (Campionato Artisan F1): only cards from the main set count, with the rarity they
  have there. Commander decks, bonus sheets (e.g. Stellar Sights) and Special Guests have
  their own Scryfall set codes, so filtering on the main set codes excludes them.
  Only printings found in boosters are kept (Scryfall "booster" flag), so promo-pack,
  showcase or starter-kit extras that reuse the main set code never decide legality.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-cardpool.ps1
.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-cardpool.ps1 -Sets dsk,dft,eoe
#>
param(
  [string[]]$Sets = @('dsk', 'dft', 'eoe'),
  [string]$Out = (Join-Path $PSScriptRoot '..\data\cardpool.js')
)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$headers = @{ 'Accept' = 'application/json' }
$ua = 'ArtisanF1-CardPool/1.0'
$Sets = @($Sets | ForEach-Object { $_.ToLowerInvariant() })

function Invoke-Scryfall([string]$Url) {
  Start-Sleep -Milliseconds 120   # Scryfall asks for 50-100 ms between requests
  return Invoke-RestMethod -Uri $Url -Headers $headers -UserAgent $ua
}

# 1. Set names (also fails fast on a wrong set code).
$setNames = @{}
foreach ($s in $Sets) {
  $info = Invoke-Scryfall "https://api.scryfall.com/sets/$s"
  $setNames[$s] = $info.name
  Write-Host ("{0}: {1} ({2})" -f $s, $info.name, $info.set_type)
}

# 2. Every printing of a common/uncommon in those sets (paper only: excludes Alchemy rebalanced cards).
$setQuery = ($Sets | ForEach-Object { "set:$_" }) -join ' or '
$q = "($setQuery) (rarity:common or rarity:uncommon) game:paper"
$url = 'https://api.scryfall.com/cards/search?unique=prints&order=name&q=' + [Uri]::EscapeDataString($q)
$prints = New-Object System.Collections.ArrayList
while ($url) {
  $page = Invoke-Scryfall $url
  foreach ($c in $page.data) { [void]$prints.Add($c) }
  $url = if ($page.has_more) { $page.next_page } else { $null }
}
Write-Host ("Printings found: {0}" -f $prints.Count)

function Get-Colors($c) {
  $all = @()
  if ($null -ne $c.colors) { $all = @($c.colors) }
  elseif ($c.card_faces) { foreach ($f in $c.card_faces) { if ($f.colors) { $all += @($f.colors) } } }
  $order = 'WUBRG'
  return (($all | Select-Object -Unique | Sort-Object { $order.IndexOf([string]$_) }) -join '')
}

function Get-OracleText($c) {
  if ($c.oracle_text) { return [string]$c.oracle_text }
  if ($c.card_faces) { return (($c.card_faces | ForEach-Object { $_.oracle_text }) -join "`n") }
  return ''
}

# 3. Keep booster printings, one entry per card name (prefer common, then set order).
$byName = [ordered]@{}
$skipped = New-Object System.Collections.ArrayList
foreach ($c in $prints) {
  $set = [string]$c.set
  if (-not $c.booster) { [void]$skipped.Add("$($c.name) [$set #$($c.collector_number) $($c.rarity)]"); continue }
  $name = [string]$c.name
  $rank = if ($c.rarity -eq 'common') { 0 } else { 1 }
  if ($byName.Contains($name)) {
    $prev = $byName[$name]
    if ($rank -ge $prev.rank) { continue }
  }
  $faces = @()
  if ($c.card_faces -and $name.Contains(' // ')) { $faces = @($c.card_faces | ForEach-Object { [string]$_.name }) }
  $cost = if ($c.mana_cost) { [string]$c.mana_cost } elseif ($c.card_faces) { [string]$c.card_faces[0].mana_cost } else { '' }
  $type = [string]$c.type_line
  $byName[$name] = [pscustomobject]@{
    rank = $rank
    card = [ordered]@{
      name      = $name
      faces     = $faces
      set       = $set
      rarity    = [string]$c.rarity
      cmc       = [double]$c.cmc
      colors    = (Get-Colors $c)
      type      = $type
      cost      = $cost
      id        = [string]$c.id
      basic     = $type.StartsWith('Basic Land')
      anyNumber = (Get-OracleText $c).Contains('A deck can have any number of cards named')
    }
  }
}
Write-Host ("Ignored {0} non-booster printings (promo/showcase variants)." -f $skipped.Count)

# 4. Emit an ES module (importable by the app and by tests over file://).
$lines = New-Object System.Collections.ArrayList
foreach ($entry in $byName.Values) {
  $o = $entry.card
  if ($o.faces.Count -eq 0) { $o.Remove('faces') }
  [void]$lines.Add('    ' + (ConvertTo-Json -InputObject ([pscustomobject]$o) -Compress -Depth 4))
}
$stamp = (Get-Date).ToString('yyyy-MM-dd')
$setsJson = ($Sets | ForEach-Object { '"' + $_ + '"' }) -join ', '
$namesJson = ($Sets | ForEach-Object { '"' + $_ + '": ' + (ConvertTo-Json -InputObject ([string]$setNames[$_]) -Compress) }) -join ', '
$header = @"
// GENERATED FILE - do not edit by hand.
// Built by scripts/build-cardpool.ps1 on $stamp from the Scryfall API (https://scryfall.com).
// Artisan pool: commons and uncommons of the main sets below (booster-numbered cards only).
export default {
  sets: [$setsJson],
  setNames: { $namesJson },
  rarities: ["common", "uncommon"],
  generatedAt: "$stamp",
  cards: [
"@
$body = ($lines -join ",`n")
$text = $header + "`n" + $body + "`n  ]`n};`n"
$outPath = [IO.Path]::GetFullPath($Out)
[IO.File]::WriteAllText($outPath, $text, (New-Object System.Text.UTF8Encoding $false))
Write-Host ("Wrote {0} cards to {1}" -f $byName.Count, $outPath)
$byName.Values | Group-Object { $_.card.set } | ForEach-Object { Write-Host ("  {0}: {1}" -f $_.Name, $_.Count) }
