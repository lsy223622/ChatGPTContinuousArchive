if ($env:CCA_TEMP_ROOT) {
    Join-Path $env:CCA_TEMP_ROOT 'winui'
} else {
    Join-Path ([IO.Path]::GetTempPath()) 'cca\winui'
}
