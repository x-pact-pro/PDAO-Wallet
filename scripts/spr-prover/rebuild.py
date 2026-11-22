"""Rebuild and compare the shipped WASM with a pinned upstream source archive and offline Go cache."""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile

HERE = Path(__file__).resolve().parent
REVISION = 'abed9d6350f4524ad7486e94427a3025878b0633'
SOURCE_SHA = '12dc3f388eaac31efddf841546485b807e02aecc159d07595bdb94c66cfc4322'
GLUE_SHA = '0c949f4996f9a89698e4b5c586de32249c3b69b7baadb64d220073cc04acba14'


def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def expect(ok, text):
    if not ok:
        raise SystemExit(text)


def verify_imports(go, module, env):
    template = ('{{with .Module}}{{with .Replace}}{{.Path}} {{.Version}} {{.Dir}}'
                '{{else}}{{if .Version}}{{.Path}} {{.Version}} {{.Dir}}{{end}}{{end}}{{end}}')
    lines = subprocess.check_output([go, 'list', '-mod=readonly', '-deps', '-f', template,
                                     str(HERE / 'prover_wasm.go')], cwd=module, env=env, text=True)
    sums = {tuple(line.split()[:2]): line.split()[2] for line in (module / 'go.sum').read_text().splitlines()}
    for record in sorted(set(lines.splitlines()) - {''}):
        name, version, location = record.split(' ', 2)
        root = Path(location)
        directory_hash = hashlib.sha256()
        for path in sorted((p for p in root.rglob('*') if p.is_file()), key=lambda p: p.as_posix()):
            expect(not path.is_symlink(), 'Unexpected linked module file')
            line = f'{digest(path)}  {name}@{version}/{path.relative_to(root).as_posix()}\n'
            directory_hash.update(line.encode())
        actual = 'h1:' + base64.b64encode(directory_hash.digest()).decode()
        expect(actual == sums[(name, version)], f'Module digest mismatch for {name}')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source-archive', type=Path, required=True)
    parser.add_argument('--key', type=Path, required=True)
    parser.add_argument('--go', default='go')
    args = parser.parse_args()
    pins = json.loads((HERE / 'assets.lock.json').read_text())
    expect(digest(args.source_archive) == SOURCE_SHA, 'Source archive digest mismatch')
    expect(digest(args.key) == pins['key']['sha256'], 'Ceremony key digest mismatch')
    go = shutil.which(args.go)
    expect(go, 'Missing Go toolchain')
    env = dict(os.environ, GOENV='off', GOWORK='off', GOTOOLCHAIN='local', GOPROXY='off',
               GOFLAGS='', GOOS='js', GOARCH='wasm', CGO_ENABLED='0')
    expect(subprocess.check_output([go, 'env', 'GOVERSION'], env=env).strip() == b'go1.27.3',
           'Go 1.27.3 required')
    goroot = Path(subprocess.check_output([go, 'env', 'GOROOT'], env=env, text=True).strip())
    glue = goroot / 'lib/wasm/wasm_exec.js'
    worker = (HERE.parents[1] / 'public/spr-prover/worker.js').read_bytes()
    expect(digest(glue) == GLUE_SHA and worker.startswith(glue.read_bytes()), 'Go worker glue mismatch')
    with tempfile.TemporaryDirectory() as temporary:
        target = Path(temporary)
        prefix = f'privacy-rings-{REVISION}/prover/server/'
        with tarfile.open(args.source_archive) as archive:
            for member in archive:
                if member.name.startswith(prefix) and member.isfile():
                    archive.extract(member, target, filter='data')
        module = target / prefix
        output = target / 'prover.wasm'
        verify_imports(go, module, env)
        subprocess.run([go, 'build', '-mod=readonly', '-p=1', '-trimpath', '-buildvcs=false',
                        '-ldflags=-s -w -buildid=', '-o', str(output), str(HERE / 'prover_wasm.go')],
                       cwd=module, env=env, check=True)
        expect(digest(output) == pins['wasm']['sha256'], 'Rebuilt WASM digest mismatch')
        print('Rebuilt WASM SHA-256', digest(output))


if __name__ == '__main__':
    main()
