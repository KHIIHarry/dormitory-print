import argparse
import getpass
from pathlib import Path
import shutil
import subprocess
import sys

from sqlalchemy import text
from . import db
from .db import SessionLocal
from .settings import get_settings


def migrate():
    from alembic import command
    from alembic.config import Config
    cfg=Config(str(Path(__file__).resolve().parents[1]/'alembic.ini'))
    command.upgrade(cfg,'head')


def initialize_admin(username,password,email):
    from .auth import create_initial_admin
    with SessionLocal.begin() as session:
        staff=create_initial_admin(session,username,password,email=email)
        from .config import DEFAULTS,get_config
        for section in DEFAULTS:get_config(session,section)
        from .mail import seed_templates
        seed_templates(session)
        return staff.id


def doctor():
    settings=get_settings()
    result={}
    try:
        with SessionLocal() as session:
            session.execute(text('SELECT 1'))
            result['database']='READY'
            result['migration']=session.scalar(text('SELECT version_num FROM alembic_version'))
    except Exception as error:result['database']=type(error).__name__
    settings.storage_root.mkdir(parents=True,exist_ok=True)
    result['storage']='READY' if settings.storage_root.is_dir() else 'UNAVAILABLE'
    for label,program in [('office',settings.soffice_path),('gray',settings.ghostscript_path)]:
        result[label]='AVAILABLE' if shutil.which(program) else 'UNAVAILABLE'
    try:
        from redis import Redis
        result['redis']='READY' if Redis.from_url(settings.redis_url,socket_connect_timeout=2).ping() else 'UNAVAILABLE'
    except Exception as error:result['redis']=type(error).__name__
    import json
    print(json.dumps(result,ensure_ascii=False,indent=2))
    return 0 if all(result.get(key)=='READY' for key in ('database','storage','redis')) and result.get('office')=='AVAILABLE' else 1


def main():
    parser=argparse.ArgumentParser(description='DormPrint deployment and operations')
    sub=parser.add_subparsers(dest='command',required=True)
    sub.add_parser('migrate')
    sub.add_parser('issue-code', help='仅在受控交互终端签发一次性网页激活码')
    sub.add_parser('setup-status', help='显示部署入口，不签发凭证')
    init=sub.add_parser('init-admin')
    init.add_argument('--username',required=True)
    init.add_argument('--email',required=True,help='超级管理员基础客户账号邮箱，须由部署负责人核验')
    init.add_argument('--password-stdin',action='store_true')
    verify=sub.add_parser('verify-delivery-photo', help='核验下载的交付凭证原图是否完整')
    verify.add_argument('--file', required=True, type=Path)
    sub.add_parser('doctor')
    sub.add_parser('maintenance')
    sub.add_parser('work-once')
    campus_preview=sub.add_parser('delivery-campus-preview',help='只读预检旧配送时段的校区归属与容量')
    campus_preview.add_argument('--slot-id',required=True)
    campus_apply=sub.add_parser('delivery-campus-apply',help='依据已核对的预检清单迁移旧共享时段')
    campus_apply.add_argument('--manifest',required=True,type=Path)
    campus_apply.add_argument('--admin-id',required=True,help='记录本次核对的有效调度管理员 ID')
    args=parser.parse_args()
    if args.command == 'verify-delivery-photo':
        from .delivery_watermark import verify_export
        try:
            with args.file.open('rb') as photo:
                receipt = verify_export(photo.read(16 * 1024 * 1024))
                if photo.read(1):
                    receipt = None
        except OSError:
            parser.exit(2, '无法读取照片文件。\n')
        if not receipt:
            parser.exit(1, '校验未通过。请使用本站签发的原始 JPEG 文件，截图或压缩副本无法核验。\n')
        print(f'文件校验通过，请与订单中的凭证编号 DP-{receipt} 核对。')
        return
    db.configure()
    if args.command=='migrate':migrate()
    elif args.command in ('issue-code', 'setup-status'):
        import os
        from .setup import claimable, issue_code
        from .core import DomainError
        from .models import Installation
        base = os.getenv('VITE_ADMIN_BASE_PATH', '/manage').rstrip('/')
        url = get_settings().public_origin.rstrip('/') + base
        if args.command == 'setup-status':
            with SessionLocal() as session:
                if claimable(session, session.get(Installation, 1)):
                    print(f'首次设置入口 {url}/setup')
                    if get_settings().environment == 'production':
                        print('受控终端取码或重签：docker compose --env-file deploy/.env -f deploy/compose.yaml run --rm --no-deps issue-code')
                    else:
                        print('受控终端取码或重签：bash deploy/local.sh issue-code')
                else:
                    print(f'管理工作区 {url}/')
        else:
            if not (sys.stdin.isatty() and sys.stdout.isatty()):
                parser.exit(2, '仅允许在交互终端签发，请勿重定向或记录会话。\n')
            try:
                with SessionLocal.begin() as session:
                    code = issue_code(session)
            except DomainError as error:
                parser.exit(2, error.message + '\n')
            print(f'{url}/setup\n一次性激活码（15 分钟内有效，重签后旧码立即失效） {code}')
    elif args.command=='init-admin':
        password=sys.stdin.readline().rstrip('\r\n') if args.password_stdin else getpass.getpass('管理员初始密码: ')
        if not args.password_stdin and password!=getpass.getpass('再次输入密码: '):
            parser.error('密码不一致')
        print('Created administrator:',initialize_admin(args.username,password,args.email))
    elif args.command=='doctor':raise SystemExit(doctor())
    elif args.command=='maintenance':
        from .jobs import maintenance
        print(maintenance())
    elif args.command=='work-once':
        from .jobs import run_one
        print(run_one())
    elif args.command in ('delivery-campus-preview','delivery-campus-apply'):
        import json
        from .core import Actor, DomainError
        from .models import Staff
        from .delivery_campus_migration import apply_campus_migration, preview_campus_migration
        try:
            with SessionLocal.begin() as session:
                if args.command=='delivery-campus-preview':
                    result=preview_campus_migration(session,args.slot_id)
                else:
                    staff=session.get(Staff,args.admin_id)
                    if not staff or not staff.enabled or staff.status!='ACTIVE' or staff.role!='ADMIN':
                        raise DomainError('FORBIDDEN','须指定当前有效的调度管理员',403)
                    actor=Actor(staff_id=staff.id,staff_role=staff.role,capabilities=set(staff.capabilities or []))
                    result=apply_campus_migration(session,json.loads(args.manifest.read_text()),actor)
            print(json.dumps(result,ensure_ascii=False,indent=2,default=str))
        except DomainError as error:
            parser.exit(2,f'{error.code}: {error.message}\n')


if __name__=='__main__':main()
