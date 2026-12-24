param(
    [string]$Root = (Join-Path $env:ProgramData 'BOKI')
)

$ErrorActionPreference = 'Stop'

try {
    $root = $Root
    $paths = @(
        $root,
        (Join-Path $root 'data'),
        (Join-Path $root 'data\backup'),
        (Join-Path $root 'data\uploads'),
        (Join-Path $root 'logs'),
        (Join-Path $root 'plugins'),
        (Join-Path $root 'webview2')
    )

    foreach ($path in $paths) {
        New-Item -ItemType Directory -Force -Path $path | Out-Null
    }

    # The installer runs elevated and may launch BOKI with the same token.
    # SQLite can then create WAL/SHM files owned by Administrators. Grant
    # the current account now and inherit the ACE on files created later.
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $grant = '*' + $sid + ':(OI)(CI)F'
    $fileGrant = '*' + $sid + ':F'
    $rootArgs = @($root, '/grant', $grant, '/C', '/Q')
    & icacls.exe @rootArgs
    if ($LASTEXITCODE -ne 0) { throw "icacls failed on data root (exit $LASTEXITCODE)" }

    # Apply the ACE directly to every existing file. Some existing WAL/SHM
    # files can have explicit ACEs that do not inherit from the directory,
    # so directory-only propagation is not enough.
    $data = Join-Path $root 'data'
    $dataArgs = @($data, '/grant', $grant, '/C', '/Q')
    & icacls.exe @dataArgs
    if ($LASTEXITCODE -ne 0) { throw "icacls failed on data files (exit $LASTEXITCODE)" }

    Get-ChildItem -LiteralPath $data -Force | ForEach-Object {
        $itemArgs = @($_.FullName, '/grant', $fileGrant, '/C', '/Q')
        & icacls.exe @itemArgs
        if ($LASTEXITCODE -ne 0) { throw "icacls failed on $($_.Name) (exit $LASTEXITCODE)" }
    }

    exit 0
}
catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
