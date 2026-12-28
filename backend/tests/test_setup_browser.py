"""Opt-in real installation in an isolated empty PostgreSQL schema."""
import os
from pathlib import Path
import secrets
import subprocess
import sys
from urllib.parse import quote

import pytest
from sqlalchemy import create_engine, text

from test_real_browser import free_port, wait_ready

pytestmark = pytest.mark.skipif(os.getenv('DORMPRINT_RUN_BROWSER_TESTS') != '1',
                                reason='Set DORMPRINT_RUN_BROWSER_TESTS=1 for real onboarding')


def terminal_code(args, cwd, env):
    import pty
    master, slave = pty.openpty()
    try:
        subprocess.run(args, cwd=cwd, env=env, stdin=slave, stdout=slave,
                       stderr=subprocess.DEVNULL, check=True, timeout=40)
        return os.read(master, 4096).decode().strip().split()[-1]
    finally:
        os.close(master)
        os.close(slave)


@pytest.mark.parametrize('engine', ['chromium', 'webkit', 'cli'])
def test_browser_install(engine, tmp_path):
    root = Path(__file__).resolve().parents[2]
    backend = root / 'backend'
    from app.db import engine as database
    url = database.url.difference_update_query(['options']).render_as_string(hide_password=False)
    schema = 'setup_' + secrets.token_hex(8)
    pg = create_engine(url)
    with pg.begin() as c:
        c.execute(text(f'CREATE SCHEMA "{schema}"'))
    isolated = url + ('&' if '?' in url else '?') + 'options=' + quote('-csearch_path='+schema, safe='')
    api, ui = free_port(), free_port()
    origin = f'http://127.0.0.1:{ui}'
    env = {**os.environ, 'DORMPRINT_DATABASE_URL': isolated, 'DORMPRINT_PUBLIC_ORIGIN': origin,
           'DORMPRINT_STORAGE_ROOT': str(tmp_path/'files'), 'DORMPRINT_BROWSER_ENGINE': engine,
           'VITE_ADMIN_BASE_PATH': '/desk', 'VITE_DEMO_MODE': 'false',
           'PLAYWRIGHT_BROWSERS_PATH': str(root/'.playwright-browsers'),
           'DORMPRINT_DEV_API_TARGET': f'http://127.0.0.1:{api}'}
    cli = [sys.executable, '-m', 'app.cli']
    processes = []
    try:
        subprocess.run([*cli, 'migrate'], env=env, cwd=backend, check=True, capture_output=True)
        code = terminal_code([*cli, 'issue-code'], backend, env)
        assert len(code) == 32
        if engine == 'cli':
            password = secrets.token_urlsafe(20)
            subprocess.run([*cli, 'init-admin', '--username', 'operator', '--email',
                            'cli@example.test', '--password-stdin'], input=password+'\n',
                           env=env, cwd=backend, text=True, capture_output=True, check=True)
            status = subprocess.check_output([*cli, 'setup-status'], cwd=backend, env=env, text=True)
            assert '/desk/' in status and 'issue-code' not in status
        for cmd, directory, check in (
            ([sys.executable, '-m', 'uvicorn', 'app.main:create_app', '--factory', '--port', str(api)],
             backend, f'http://127.0.0.1:{api}/api/v1/health/ready'),
            (['node', 'node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--strictPort', '--port', str(ui)],
             root, origin+'/u/'),
            ([sys.executable, '-c', "from app.jobs import run_one\nimport time\nwhile True: run_one(('ASSET','PREPARATION')); time.sleep(.12)"],
             backend, None),
        ):
            with (tmp_path/f'{len(processes)}.log').open('w') as log:
                processes.append(subprocess.Popen(cmd, cwd=directory, env=env, stdout=log, stderr=subprocess.STDOUT))
            if check:
                wait_ready(processes[-1], check)
        if engine == 'cli':
            for phase in ('first', 'resume'):
                if phase == 'resume':
                    server = processes[0]
                    server.terminate()
                    server.wait(timeout=10)
                    with (tmp_path/'restart.log').open('w') as log:
                        processes[0] = subprocess.Popen(server.args, cwd=backend, env=env,
                                                        stdout=log, stderr=subprocess.STDOUT)
                    wait_ready(processes[0], f'http://127.0.0.1:{api}/api/v1/health/ready')
                result = subprocess.run(['node', 'tests/setup-cli-browser.mjs', phase], cwd=root,
                                        env=env, input=password, text=True, capture_output=True, timeout=100)
                assert result.returncode == 0, result.stderr.replace(password, '[redacted]')
                assert 'CLI_PASS' in result.stdout
                print(result.stdout)
            return
        result = subprocess.run(['node', 'tests/setup-browser.mjs'], cwd=root, env=env,
                                input=code, text=True, capture_output=True, timeout=240)
        assert result.returncode == 0, (result.stdout+result.stderr).replace(code, '[redacted]')
        assert 'SETUP_PASS' in result.stdout
        for f in tmp_path.glob('*.log'):
            assert code not in f.read_text()
        print(result.stdout)
        import pymupdf
        db = create_engine(isolated)
        with db.connect() as c:
            artifacts = c.execute(text("""SELECT a.pages, a.sheets, f.storage_key FROM artifacts a
                JOIN assets f ON f.id=a.asset_id ORDER BY a.created_at""")).all()
            assert [(a.pages, a.sheets) for a in artifacts] == [(6, 6), (8, 4)]
            for i, item in enumerate(artifacts):
                with pymupdf.open(tmp_path/'files'/item.storage_key) as pdf:
                    assert len(pdf) == item.pages
                    assert [p.number+1 for p in pdf if not p.get_text().strip()] == ([4, 8] if i else [])
            assert c.scalar(text('SELECT count(*) FROM orders WHERE total_cents=60 AND owner_account_id IS NULL')) == 1
        db.dispose()
    finally:
        for process in reversed(processes):
            process.terminate()
            process.wait(timeout=10)
        with pg.begin() as c:
            c.execute(text(f'DROP SCHEMA "{schema}" CASCADE'))
        pg.dispose()
