<#
  Looks up Trailhead profiles and counts certifications.
  Uses the undocumented public endpoint behind the Trailblazer profile pages.

  Usage:
    .\Get-TrailheadCerts.ps1 -Handles "mratkiewicz, someone, another"
    .\Get-TrailheadCerts.ps1 -Handles "a,b,c" | Export-Csv certs.csv -NoTypeInformation
#>
param(
    [Parameter(Mandatory = $true)][string]$Handles,
    [int]$DelayMs = 300
)

$endpoint = 'https://profile.api.trailhead.com/graphql'
$query = 'query($slug:String){ profile(slug:$slug){ __typename ... on PublicProfile { name credential { certifications { title status { title expired } } } } } }'

$list = $Handles -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ } | Select-Object -Unique

foreach ($handle in $list) {
    $body = @{ query = $query; variables = @{ slug = $handle } } | ConvertTo-Json -Depth 5 -Compress
    $row = [ordered]@{ Handle = $handle; Name = $null; TotalCerts = $null; ActiveCerts = $null; Note = $null }
    try {
        $res = Invoke-RestMethod -Uri $endpoint -Method Post -ContentType 'application/json' -Body $body -TimeoutSec 30
        if ($res.errors) {
            $row.Note = ($res.errors | Select-Object -First 1).message
        }
        elseif ($res.data.profile.__typename -ne 'PublicProfile') {
            # Private profiles come back as a different type with no details
            $row.Note = "Not public ($($res.data.profile.__typename))"
        }
        else {
            # Filter out nulls: @($null).Count is 1, which would report a cert that isn't there
            $certs = @($res.data.profile.credential.certifications | Where-Object { $_ })
            $row.Name = $res.data.profile.name
            $row.TotalCerts = $certs.Count
            # "Maintenance Due" and "Retired" certs are still held; only expired ones have lapsed
            $row.ActiveCerts = @($certs | Where-Object { -not $_.status.expired }).Count
        }
    }
    catch {
        $row.Note = $_.Exception.Message
    }
    [pscustomobject]$row
    Start-Sleep -Milliseconds $DelayMs
}
