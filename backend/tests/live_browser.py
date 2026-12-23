"""Live FastAPI/PostgreSQL/Vite acceptance, without API interception."""
import os
from pathlib import Path
import shutil
import subprocess
import sys
from test_real_browser import free_port, wait_ready


def run_browser(tmp_path, browser_engine, driver, success, **extra_env):
    root = Path(__file__).resolve().parents[2]
    api_port, ui_port = free_port(), free_port()
    origin = f'http://127.0.0.1:{ui_port}'
    browser_cache = Path(os.environ.get('PLAYWRIGHT_BROWSERS_PATH', str(root / '.playwright-browsers'))).resolve()
    env = {**os.environ, 'DORMPRINT_PUBLIC_ORIGIN': origin,
        'DORMPRINT_DEV_API_TARGET': f'http://127.0.0.1:{api_port}', 'VITE_DEMO_MODE': 'false',
        'DORMPRINT_BROWSER_ORIGIN': origin, **extra_env,
        'DORMPRINT_BROWSER_ENGINE': browser_engine,
        'PLAYWRIGHT_BROWSERS_PATH': str(browser_cache)}
    processes, logs = [], []
    try:
        for label, args, cwd, url in (
            ('api', [sys.executable, '-m', 'uvicorn', 'app.main:create_app', '--factory', '--host', '127.0.0.1', '--port', str(api_port)], root / 'backend', f'http://127.0.0.1:{api_port}/api/v1/health/ready'),
            ('ui', [shutil.which('node'), 'node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', str(ui_port), '--strictPort'], root, origin + '/u/')):
            log = (tmp_path / (label + '.log')).open('w+')
            logs.append(log)
            process = subprocess.Popen(args, cwd=cwd, env=env, stdout=log, stderr=subprocess.STDOUT)
            processes.append(process)
            wait_ready(process, url)
        result = subprocess.run([shutil.which('node'), driver], cwd=root, env=env,
            capture_output=True, text=True, timeout=180)
        assert result.returncode == 0, result.stdout + '\n' + result.stderr
        assert success in result.stdout
    finally:
        for process in reversed(processes):
            process.terminate()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill(); process.wait(timeout=5)
        for log in logs:
            log.close()
