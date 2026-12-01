"""Read-only Git/current-file audit. Prints finding locations, never secret values."""
import argparse
import hashlib
import io
import json
import platform
from pathlib import Path
import subprocess
import tarfile
import tempfile
import urllib.request
import zipfile

VERSION = '8.30.1'
ASSETS = {
    'Windows': ('windows_x64.zip', 'd29144deff3a68aa93ced33dddf84b7fdc26070add4aa0f4513094c8332afc4e'),
    'Linux': ('linux_x64.tar.gz', '551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb'),
}

def install(directory):
    suffix, checksum = ASSETS[platform.system()]
    url = f'https://github.com/gitleaks/gitleaks/releases/download/v{VERSION}/gitleaks_{VERSION}_{suffix}'
    with urllib.request.urlopen(url, timeout=60) as response:
        archive = response.read()
    if hashlib.sha256(archive).hexdigest() != checksum:
        raise RuntimeError('Scanner checksum mismatch')
    name = 'gitleaks.exe' if suffix.endswith('.zip') else 'gitleaks'
    if suffix.endswith('.zip'):
        executable = zipfile.ZipFile(io.BytesIO(archive)).read(name)
    else:
        with tarfile.open(fileobj=io.BytesIO(archive), mode='r:gz') as tar:
            executable = tar.extractfile(name).read()
    target = directory / name
    target.write_bytes(executable)
    target.chmod(0o700)
    return str(target)

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--gitleaks', help='An already verified scanner binary')
    parser.add_argument('--mode', choices=['history', 'working-tree', 'all'], default='history')
    parser.add_argument('--report', help='Metadata-only JSON output')
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[2]
    with tempfile.TemporaryDirectory(prefix='gm-secret-audit-') as temporary:
        temp = Path(temporary).resolve()
        assert temp.parent == Path(tempfile.gettempdir()).resolve()
        scanner = args.gitleaks or install(temp)
        fsck = subprocess.run(['git', 'fsck', '--full', '--no-reflogs', '--unreachable'], cwd=root, capture_output=True, text=True, check=True)
        dangling = [line.split()[2] for line in fsck.stdout.splitlines() if line.startswith('unreachable commit ')]
        modes = ['history', 'working-tree'] if args.mode == 'all' else [args.mode]
        findings = []
        for mode in modes:
            report = temp / f'{mode}.json'
            options = ['git', '.', '--log-opts=--all --reflog --full-history ' + ' '.join(dangling)] if mode == 'history' else ['dir', '.']
            result = subprocess.run([scanner, *options, '--redact=100', '--report-format=json', '--report-path', str(report), '--no-banner', '--exit-code', '0'], cwd=root, capture_output=True, text=True)
            if result.returncode:
                raise RuntimeError('Secret scanner execution failed; raw diagnostic output suppressed')
            for finding in json.loads(report.read_text(encoding='utf-8')) if report.exists() else []:
                findings.append({'scan': mode, **{key: finding.get(key) for key in ['RuleID', 'File', 'StartLine', 'Commit', 'Fingerprint']}})
        summary = {'scanner': f'gitleaks {VERSION}', 'unreachable_commits_included': len(dangling), 'findings': findings}
        encoded = json.dumps(summary, ensure_ascii=True, indent=2)
        if args.report:
            Path(args.report).write_text(encoded + '\n', encoding='utf-8')
        print(encoded)
        return 1 if findings else 0

if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except Exception:
        print('Secret audit failed; raw exception text suppressed')
        raise SystemExit(2)
