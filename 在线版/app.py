"""
团队待办管理系统
Flask + SQLite + 原生前端
"""
import logging
from flask import Flask, request, jsonify, render_template, session, redirect, url_for, Response
from flask_cors import CORS
import sqlite3
import hashlib
import logging
import os
import csv
import io
import time
from datetime import datetime, timedelta, date

# 关闭 werkzeug 默认访问日志（每个请求一行，很刷屏），只保留错误级
logging.getLogger('werkzeug').setLevel(logging.ERROR)

# 关闭请求级访问日志，避免控制台刷屏（仅保留错误级别）
logging.getLogger('werkzeug').setLevel(logging.ERROR)

app = Flask(__name__)

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DB_NAME = 'todo.db'
DB_PATH = os.path.join(BASE_DIR, DB_NAME)
SECRET_KEY_PATH = os.path.join(BASE_DIR, '.secret_key')


def _load_secret_key():
    """Session 签名密钥：环境变量优先，其次读写本地文件。

    发布沙箱可能随时重启进程，随机密钥会让所有已登录用户掉线，
    因此把首次生成的密钥持久化到项目内文件，重启后继续复用。
    绝不把固定密钥硬编码进源码。"""
    key = os.environ.get('TODO_SECRET_KEY', '').strip()
    if key:
        return key
    try:
        if os.path.exists(SECRET_KEY_PATH):
            with open(SECRET_KEY_PATH, 'r', encoding='utf-8') as f:
                saved = f.read().strip()
                if saved:
                    return saved
        new_key = os.urandom(32).hex()
        with open(SECRET_KEY_PATH, 'w', encoding='utf-8') as f:
            f.write(new_key)
        return new_key
    except OSError:
        # 目录不可写时退回随机值：不影响启动，仅重启后需重新登录
        return os.urandom(32).hex()


app.secret_key = _load_secret_key()
app.config['PERMANENT_SESSION_LIFETIME'] = timedelta(days=30)
# SameSite=Lax 是防 CSRF 的主力。Secure 由显式开关控制：只有确认整条链路
# 都是 HTTPS 时才开启，否则本地 http 或反代未透传协议时会导致 cookie 丢失。
app.config['SESSION_COOKIE_SAMESITE'] = 'Lax'
app.config['SESSION_COOKIE_SECURE'] = os.environ.get('TODO_COOKIE_SECURE', '').lower() in ('1', 'true', 'yes')
# 同源部署不需要跨域请求，收紧 /api/* 的来源白名单（原为任意来源）。
CORS(app, resources={r"/api/*": {"origins": []}})

# 预设分类及颜色（用户可在设置页自行改名/改色/增删）
PRESET_CATEGORIES = [
    {'name': '日常', 'color': '#5a6675'},
    {'name': '重要', 'color': '#c62f2f'},
    {'name': '协作', 'color': '#2d6cdf'},
    {'name': '跟进', 'color': '#e8590c'},
    {'name': '长期', 'color': '#7048e8'},
    {'name': '其他', 'color': '#1e8e5a'},
]

# 自定义分类可用色板
COLOR_PALETTE = ['#e8590c', '#1e8e5a', '#7048e8', '#c62f2f', '#2d6cdf', '#b9770a', '#0ca678', '#e64980', '#4263eb', '#f59f00']


# ============ 注册邀请码配置 ============
# 有效邀请码从同目录 invite_codes.txt 逐行读取（# 开头为注释、空行忽略），
# 也可用环境变量 TODO_INVITE_CODES（英文逗号分隔）覆盖。两者均为空时禁止注册，
# 避免配置遗漏导致注册门户大开。
INVITE_CODE_FILE = os.path.join(BASE_DIR, 'invite_codes.txt')
INVITE_FAIL_LIMIT = 5            # 连续验证失败次数阈值
INVITE_LOCK_SECONDS = 15 * 60    # 触发后锁定时长（秒）
_invite_failures = {}            # key=客户端IP -> [失败次数, 锁定到期时间戳]


def load_invite_codes():
    """读取有效邀请码集合：配置文件优先，其次环境变量。"""
    codes = set()
    if os.path.exists(INVITE_CODE_FILE):
        try:
            with open(INVITE_CODE_FILE, 'r', encoding='utf-8') as f:
                for line in f:
                    code = line.strip()
                    if code and not code.startswith('#'):
                        codes.add(code)
        except OSError:
            pass
    if not codes:
        env_codes = os.environ.get('TODO_INVITE_CODES', '')
        codes = {c.strip() for c in env_codes.split(',') if c.strip()}
    return codes


def _client_ip():
    """取客户端 IP（兼容反向代理），用于失败次数限制。"""
    forwarded = request.headers.get('X-Forwarded-For', '')
    if forwarded:
        return forwarded.split(',')[0].strip()
    return request.remote_addr or 'unknown'


def _check_invite_lock(ip):
    """返回锁定剩余分钟数；未锁定返回 0，并顺带清理已过期的锁定。"""
    rec = _invite_failures.get(ip)
    if not rec:
        return 0
    now = time.time()
    until = rec[1]
    if until > now:
        return max(1, int((until - now) / 60) + 1)
    if until and until <= now:      # 仅清除已过期的锁定，保留普通失败累计数
        _invite_failures.pop(ip, None)
    return 0


def _record_invite_fail(ip):
    """记录一次邀请码验证失败，达到阈值则锁定一段时间。

    存储为 [失败次数, 锁定到期时间戳]；锁定到期时间戳为 0 表示未锁定。
    只有处于锁定状态且已过期时才重置计数，普通失败持续累加。
    """
    now = time.time()
    count, until = _invite_failures.get(ip, (0, 0))
    if until and until <= now:      # 上次锁定已过期，开启新一轮计数
        count = 0
    count += 1
    if count >= INVITE_FAIL_LIMIT:
        until = now + INVITE_LOCK_SECONDS
    _invite_failures[ip] = (count, until)


def get_db():
    # timeout=30：连接遇到锁时最多等待 30 秒再报错，避免多请求并发瞬间撞锁
    # 页面一打开会同时发 /api/todos、/api/stats、/api/reminders 等多个请求，
    # SQLite 是单写者模型，排队等锁比直接抛 "database is locked" 更稳。
    conn = sqlite3.connect(DB_PATH, timeout=30)
    conn.row_factory = sqlite3.Row
    conn.execute('PRAGMA busy_timeout=30000')   # 兜底：忙等 30 秒
    conn.execute('PRAGMA journal_mode=WAL')     # WAL 提升并发读写
    conn.execute('PRAGMA synchronous=NORMAL')   # WAL 下足够安全且更快
    return conn


def init_db():
    conn = sqlite3.connect(DB_PATH)
    cursor = conn.cursor()
    cursor.execute('''
        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            employee_id TEXT UNIQUE NOT NULL,
            name TEXT NOT NULL,
            password_hash TEXT NOT NULL,
            created_at TEXT DEFAULT (datetime('now', 'localtime'))
        )
    ''')
    cursor.execute('''
        CREATE TABLE IF NOT EXISTS categories (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id TEXT NOT NULL,
            name TEXT NOT NULL,
            color TEXT NOT NULL,
            is_preset INTEGER DEFAULT 0,
            sort_order INTEGER DEFAULT 0
        )
    ''')
    cursor.execute('''
        CREATE TABLE IF NOT EXISTS todos (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            category_id INTEGER,
            category_name TEXT,
            category_color TEXT,
            start_date TEXT NOT NULL,
            due_date TEXT NOT NULL,
            is_done INTEGER DEFAULT 0,
            sync_calendar INTEGER DEFAULT 0,
            is_recurring INTEGER DEFAULT 0,
            recur_type TEXT DEFAULT '',
            creator_id TEXT NOT NULL,
            created_at TEXT DEFAULT (datetime('now', 'localtime')),
            updated_at TEXT DEFAULT (datetime('now', 'localtime'))
        )
    ''')
    # 兼容旧库：补充循环待办字段（已存在则忽略）
    for col, ddl in [('is_recurring', 'INTEGER DEFAULT 0'), ('recur_type', "TEXT DEFAULT ''")]:
        try:
            conn.execute(f'ALTER TABLE todos ADD COLUMN {col} {ddl}')
        except Exception:
            pass
    # 兼容旧库：补充分类快照字段（分类删除后待办仍保留当时的分类名/色）
    for col, ddl in [('category_name', 'TEXT'), ('category_color', 'TEXT')]:
        try:
            conn.execute(f'ALTER TABLE todos ADD COLUMN {col} {ddl}')
        except Exception:
            pass
    # 兼容旧库：users 表补充分类初始化标记（允许删除预设分类后不再自动补回）
    try:
        conn.execute('ALTER TABLE users ADD COLUMN cat_initialized INTEGER DEFAULT 1')
    except Exception:
        pass
    # 回填：给已有待办补分类快照（取当前分类；分类已删则保持 NULL）
    try:
        conn.execute('''
            UPDATE todos SET
              category_name = (SELECT name FROM categories c WHERE c.id = todos.category_id),
              category_color = (SELECT color FROM categories c WHERE c.id = todos.category_id)
            WHERE category_id IS NOT NULL
        ''')
    except Exception:
        pass
    conn.commit()
    conn.close()


def cat_snapshot(conn, category_id, user_id):
    """根据 category_id 取 (name, color) 快照；无则返回 (None, None)"""
    if category_id in (None, ''):
        return (None, None)
    row = conn.execute(
        'SELECT name, color FROM categories WHERE id = ? AND user_id = ?',
        (category_id, user_id)
    ).fetchone()
    if not row:
        return (None, None)
    return (row['name'], row['color'])


def parse_date(s):
    """'YYYY-MM-DD' -> date 对象"""
    y, m, d = str(s).split('-')[:3]
    return date(int(y), int(m), int(d))


def add_period(d, period):
    """按周期向后滚动一个周期：week=+7天，month=+1月（处理月末溢出）"""
    if period == 'week':
        return d + timedelta(days=7)
    # month
    y, m = d.year, d.month + 1
    if m > 12:
        m = 1; y += 1
    # 处理月末溢出（如 1/31 -> 2/28）
    import calendar as _cal
    max_day = _cal.monthrange(y, m)[1]
    return date(y, m, min(d.day, max_day))


def hash_password(password):
    """PBKDF2-HMAC-SHA256，每用户独立随机盐。

    旧版本用的是 MD5(固定盐 + 密码)，这里保留 verify 以便老库平滑迁移：
    老哈希验证通过后，下一次登录会自动重算成 PBKDF2。
    """
    salt = os.urandom(16)
    dk = hashlib.pbkdf2_hmac('sha256', password.encode('utf-8'), salt, 100_000)
    return 'pbkdf2$100000$' + salt.hex() + '$' + dk.hex()


def verify_password(password, stored):
    """校验密码，兼容三种历史格式。"""
    if not stored:
        return False
    if stored.startswith('pbkdf2$'):
        try:
            _, iters, salt_hex, hash_hex = stored.split('$')
            dk = hashlib.pbkdf2_hmac('sha256', password.encode('utf-8'),
                                    bytes.fromhex(salt_hex), int(iters))
            return dk.hex() == hash_hex
        except Exception:
            return False
    # 旧格式：MD5(固定盐 + 密码)
    return hashlib.md5(('fin_todo_salt_2026' + password).encode('utf-8')).hexdigest() == stored


def get_user_by_id(employee_id):
    conn = get_db()
    row = conn.execute('SELECT * FROM users WHERE employee_id = ?', (employee_id,)).fetchone()
    conn.close()
    return dict(row) if row else None


def get_or_init_categories(employee_id):
    """首次使用时初始化预设分类（用标记位判断，删光预设后也不会自动补回）"""
    conn = get_db()
    user = conn.execute('SELECT cat_initialized FROM users WHERE employee_id = ?', (employee_id,)).fetchone()
    if user and not user['cat_initialized']:
        for i, cat in enumerate(PRESET_CATEGORIES):
            conn.execute(
                'INSERT INTO categories (user_id, name, color, is_preset, sort_order) VALUES (?,?,?,?,?)',
                (employee_id, cat['name'], cat['color'], 1, i)
            )
        conn.execute('UPDATE users SET cat_initialized = 1 WHERE employee_id = ?', (employee_id,))
        conn.commit()
    conn.close()


@app.before_request
def _clear_stale_session():
    """'幽灵登录'自动登出：session 里的账号在库中已不存在
    （如账号已注销、或浏览器带着旧实例的登录 cookie 访问了一个
    全新/不同的数据库）时，清空 session。受保护接口随后返回 401，
    前端自动跳回登录页，避免'直接登录成功但数据状态错乱'。"""
    uid = session.get('user_id')
    if uid and get_user_by_id(uid) is None:
        session.clear()


# ============ 页面路由 ============

@app.route('/login')
def login_page():
    if 'user_id' in session:
        return redirect('/')
    return render_template('login.html')


@app.route('/')
def index_page():
    if 'user_id' not in session:
        return redirect('/login')
    return render_template('index.html', user_id=session['user_id'], user_name=session['user_name'])


# ============ 认证 API ============

@app.route('/api/register', methods=['POST'])
def register():
    data = request.get_json(silent=True) or {}
    ip = _client_ip()

    # 0. 多次失败后的访问限制：锁定期间一律拒绝，避免暴力试探
    lock_minutes = _check_invite_lock(ip)
    if lock_minutes:
        return jsonify({'success': False,
                        'message': f'邀请码错误次数过多，请 {lock_minutes} 分钟后再试'}), 429

    # 1. 邀请码校验（在任何写库操作之前，杜绝绕过前端的未验证注册）
    valid_codes = load_invite_codes()
    if not valid_codes:
        return jsonify({'success': False, 'message': '系统未配置邀请码，请联系管理员'}), 503
    invite_code = (data.get('invite_code') or '').strip()
    if not invite_code:
        return jsonify({'success': False, 'message': '请填写邀请码'})
    if invite_code not in valid_codes:
        _record_invite_fail(ip)
        return jsonify({'success': False, 'message': '邀请码无效，请重新输入'})

    # 2. 原有字段校验
    employee_id = (data.get('employee_id') or '').strip()
    name = (data.get('name') or '').strip()
    password = (data.get('password') or '').strip()

    if not employee_id or not name or not password:
        return jsonify({'success': False, 'message': '工号、姓名、密码均不能为空'})
    if len(password) < 4:
        return jsonify({'success': False, 'message': '密码至少 4 位'})

    existing = get_user_by_id(employee_id)
    if existing:
        return jsonify({'success': False, 'message': '该工号已注册，请直接登录'})

    conn = get_db()
    try:
        # cat_initialized=0：确保首次打开时 get_or_init_categories 会写入预设分类
        conn.execute(
            'INSERT INTO users (employee_id, name, password_hash, cat_initialized) VALUES (?,?,?,0)',
            (employee_id, name, hash_password(password))
        )
        conn.commit()
    except Exception as e:
        conn.close()
        return jsonify({'success': False, 'message': f'注册失败: {str(e)}'})
    conn.close()

    get_or_init_categories(employee_id)
    # 注册成功即清除该 IP 的失败记录
    _invite_failures.pop(ip, None)

    session.permanent = True
    session['user_id'] = employee_id
    session['user_name'] = name
    return jsonify({'success': True, 'message': '注册成功'})


@app.route('/api/login', methods=['POST'])
def login():
    data = request.get_json()
    employee_id = (data.get('employee_id') or '').strip()
    password = (data.get('password') or '').strip()

    if not employee_id or not password:
        return jsonify({'success': False, 'message': '工号和密码不能为空'})

    user = get_user_by_id(employee_id)
    if not user or not verify_password(password, user['password_hash']):
        return jsonify({'success': False, 'message': '工号或密码错误'})

    # 老库（MD5）平滑迁移：验证通过后重算成 PBKDF2，下次就用新格式了
    if not user['password_hash'].startswith('pbkdf2$'):
        try:
            conn = get_db()
            conn.execute('UPDATE users SET password_hash=? WHERE employee_id=?',
                         (hash_password(password), employee_id))
            conn.commit()
            conn.close()
        except Exception:
            pass

    session.permanent = True
    session['user_id'] = employee_id
    session['user_name'] = user['name']
    return jsonify({'success': True, 'message': '登录成功'})


@app.route('/api/logout', methods=['POST'])
def logout():
    session.clear()
    return jsonify({'success': True})


@app.route('/api/account/delete', methods=['DELETE'])
def delete_account():
    """注销账号：校验密码后删除该工号全部数据（待办/分类/用户），并退出登录"""
    if 'user_id' not in session:
        return jsonify({'error': '未登录'}), 401
    data = request.get_json(silent=True) or {}
    pw = (data.get('password') or '').strip()
    employee_id = session['user_id']
    user = get_user_by_id(employee_id)
    if not user or not verify_password(pw, user['password_hash']):
        return jsonify({'success': False, 'message': '密码不正确，无法注销'})
    conn = get_db()
    try:
        # 删除顺序：待办 -> 分类 -> 用户（含同步到部门月历的历史待办）
        conn.execute('DELETE FROM todos WHERE creator_id = ?', (employee_id,))
        conn.execute('DELETE FROM categories WHERE user_id = ?', (employee_id,))
        conn.execute('DELETE FROM users WHERE employee_id = ?', (employee_id,))
        conn.commit()
    except Exception as e:
        conn.close()
        return jsonify({'success': False, 'message': f'注销失败: {str(e)}'})
    conn.close()
    session.clear()
    return jsonify({'success': True, 'message': '账号已注销'})


@app.route('/api/password', methods=['PUT'])
def change_password():
    if 'user_id' not in session:
        return jsonify({'error': '未登录'}), 401
    data = request.get_json()
    # 兼容前端字段命名：old_pwd/new_pwd 或 old_password/new_password
    old_pw = (data.get('old_pwd') or data.get('old_password') or '').strip()
    new_pw = (data.get('new_pwd') or data.get('new_password') or '').strip()
    if len(new_pw) < 4:
        return jsonify({'success': False, 'message': '新密码至少 4 位'})
    user = get_user_by_id(session['user_id'])
    if not user or not verify_password(old_pw, user['password_hash']):
        return jsonify({'success': False, 'message': '原密码不正确'})
    conn = get_db()
    conn.execute('UPDATE users SET password_hash=? WHERE employee_id=?',
                 (hash_password(new_pw), session['user_id']))
    conn.commit()
    conn.close()
    return jsonify({'success': True, 'message': '密码已修改'})


@app.route('/api/session', methods=['GET'])
def check_session():
    if 'user_id' in session:
        return jsonify({'logged_in': True, 'user_id': session['user_id'], 'user_name': session['user_name']})
    return jsonify({'logged_in': False})


# ============ 分类 API ============

@app.route('/api/categories', methods=['GET'])
def get_categories():
    if 'user_id' not in session:
        return jsonify({'error': '未登录'}), 401
    employee_id = session['user_id']
    get_or_init_categories(employee_id)
    conn = get_db()
    rows = conn.execute('SELECT * FROM categories WHERE user_id = ? ORDER BY sort_order', (employee_id,)).fetchall()
    conn.close()
    return jsonify({'categories': [dict(r) for r in rows]})


@app.route('/api/categories', methods=['POST'])
def add_category():
    if 'user_id' not in session:
        return jsonify({'error': '未登录'}), 401
    data = request.get_json()
    name = (data.get('name') or '').strip()
    color = (data.get('color') or '').strip()
    if not name:
        return jsonify({'success': False, 'message': '分类名不能为空'})
    if not color:
        # 用分类名做稳定哈希取色，避免依赖 py 版本间不稳定的内置 hash 之外还去 listdir 文件
        color = COLOR_PALETTE[hash(name) % len(COLOR_PALETTE)]

    conn = get_db()
    count = conn.execute('SELECT COUNT(*) FROM categories WHERE user_id = ?', (session['user_id'],)).fetchone()[0]
    conn.execute(
        'INSERT INTO categories (user_id, name, color, is_preset, sort_order) VALUES (?,?,?,?,?)',
        (session['user_id'], name, color, 0, count + 1)
    )
    conn.commit()
    conn.close()
    return jsonify({'success': True})


@app.route('/api/categories/<int:cat_id>', methods=['PUT'])
def update_category(cat_id):
    if 'user_id' not in session:
        return jsonify({'error': '未登录'}), 401
    data = request.get_json()
    conn = get_db()
    row = conn.execute('SELECT * FROM categories WHERE id = ? AND user_id = ?', (cat_id, session['user_id'])).fetchone()
    if not row:
        conn.close()
        return jsonify({'success': False, 'message': '分类不存在'}), 404
    name = (data.get('name') or row['name']).strip() or row['name']
    color = data.get('color') or row['color']
    conn.execute('UPDATE categories SET name=?, color=? WHERE id=?', (name, color, cat_id))
    # 同步该用户所有关联待办的分类快照（改名/改色实时生效，部门月历也可见）
    conn.execute(
        'UPDATE todos SET category_name=?, category_color=? WHERE category_id=? AND creator_id=?',
        (name, color, cat_id, session['user_id'])
    )
    conn.commit()
    conn.close()
    return jsonify({'success': True})


@app.route('/api/categories/<int:cat_id>', methods=['DELETE'])
def delete_category(cat_id):
    if 'user_id' not in session:
        return jsonify({'error': '未登录'}), 401
    conn = get_db()
    row = conn.execute('SELECT * FROM categories WHERE id = ? AND user_id = ?', (cat_id, session['user_id'])).fetchone()
    if not row:
        conn.close()
        return jsonify({'success': False, 'message': '分类不存在'}), 404
    # 删除关联待办的分类（预设与自定义均可删，待办变为"未分类"）
    conn.execute('UPDATE todos SET category_id = NULL WHERE category_id = ? AND creator_id = ?', (cat_id, session['user_id']))
    conn.execute('DELETE FROM categories WHERE id = ?', (cat_id,))
    conn.commit()
    conn.close()
    return jsonify({'success': True})


# ============ 待办 API ============

@app.route('/api/todos', methods=['GET'])
def get_todos():
    if 'user_id' not in session:
        return jsonify({'error': '未登录'}), 401
    employee_id = session['user_id']
    conn = get_db()
    rows = conn.execute('''
        SELECT t.id, t.name, t.category_id,
               COALESCE(t.category_name, c.name) as category_name,
               COALESCE(t.category_color, c.color) as category_color,
               t.start_date, t.due_date, t.is_done, t.sync_calendar,
               t.is_recurring, t.recur_type, t.created_at
        FROM todos t
        LEFT JOIN categories c ON t.category_id = c.id
        WHERE t.creator_id = ?
        ORDER BY t.is_done ASC, t.due_date ASC, t.created_at DESC
    ''', (employee_id,)).fetchall()
    conn.close()
    todos = []
    for r in rows:
        d = dict(r)
        d['is_done'] = bool(d['is_done'])
        d['sync_calendar'] = bool(d['sync_calendar'])
        d['is_recurring'] = bool(d['is_recurring'])
        todos.append(d)
    return jsonify({'todos': todos})


@app.route('/api/todos', methods=['POST'])
def create_todo():
    if 'user_id' not in session:
        return jsonify({'error': '未登录'}), 401
    data = request.get_json()
    name = (data.get('name') or '').strip()
    if not name:
        return jsonify({'success': False, 'message': '待办名称不能为空'})
    category_id = data.get('category_id')
    start_date = (data.get('start_date') or date.today().isoformat()).strip()
    due_date = (data.get('due_date') or '').strip()
    if not due_date:
        return jsonify({'success': False, 'message': '截止日期不能为空'})
    is_done = 1 if data.get('is_done') else 0
    sync_calendar = 1 if data.get('sync_calendar') else 0
    recur_type = (data.get('recur_type') or '').strip()
    if recur_type not in ('week', 'month'):
        recur_type = ''
    is_recurring = 1 if recur_type else 0

    conn = get_db()
    cname, ccolor = cat_snapshot(conn, category_id, session['user_id'])
    cursor = conn.execute(
        'INSERT INTO todos (name, category_id, category_name, category_color, start_date, due_date, is_done, sync_calendar, is_recurring, recur_type, creator_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        (name, category_id, cname, ccolor, start_date, due_date, is_done, sync_calendar, is_recurring, recur_type, session['user_id'])
    )
    todo_id = cursor.lastrowid
    conn.commit()
    conn.close()
    return jsonify({'success': True, 'id': todo_id})


@app.route('/api/todos/<int:todo_id>', methods=['PUT'])
def update_todo(todo_id):
    if 'user_id' not in session:
        return jsonify({'error': '未登录'}), 401
    data = request.get_json()
    conn = get_db()
    row = conn.execute('SELECT * FROM todos WHERE id = ? AND creator_id = ?', (todo_id, session['user_id'])).fetchone()
    if not row:
        conn.close()
        return jsonify({'success': False, 'message': '待办不存在'}), 404

    name = data.get('name', row['name'])
    category_id = data.get('category_id', row['category_id'])
    start_date = data.get('start_date', row['start_date'])
    due_date = data.get('due_date', row['due_date'])
    old_done = row['is_done']
    is_done = 1 if data.get('is_done', row['is_done']) else 0
    sync_calendar = 1 if data.get('sync_calendar', row['sync_calendar']) else 0
    recur_type = (data.get('recur_type') or row['recur_type'] or '').strip()
    if recur_type not in ('week', 'month'):
        recur_type = ''
    is_recurring = 1 if recur_type else 0
    cname, ccolor = cat_snapshot(conn, category_id, session['user_id'])

    conn.execute('''
        UPDATE todos SET name=?, category_id=?, category_name=?, category_color=?,
        start_date=?, due_date=?, is_done=?, sync_calendar=?,
        is_recurring=?, recur_type=?, updated_at=datetime('now','localtime') WHERE id=?
    ''', (name, category_id, cname, ccolor, start_date, due_date, is_done, sync_calendar, is_recurring, recur_type, todo_id))

    # 编辑时若把循环待办从"未完成"改为"已完成"，也触发滚动
    if old_done == 0 and is_done == 1 and recur_type:
        roll_recurring(conn, todo_id, recur_type, due_date)
    conn.commit()
    conn.close()
    return jsonify({'success': True})


def roll_recurring(conn, todo_id, period, current_due):
    """循环待办完成后，基于当前截止日期向后滚一个周期，生成下一轮（未完成）"""
    cur = parse_date(current_due)
    new_due = add_period(cur, period)
    # 保持与本轮相同的时长
    try:
        cur_start = parse_date(conn.execute('SELECT start_date FROM todos WHERE id=?', (todo_id,)).fetchone()['start_date'])
        new_start = add_period(cur_start, period)
    except Exception:
        new_start = new_due
    conn.execute(
        'INSERT INTO todos (name, category_id, category_name, category_color, start_date, due_date, is_done, sync_calendar, is_recurring, recur_type, creator_id) '
        'SELECT name, category_id, category_name, category_color, ?, ?, 0, sync_calendar, is_recurring, recur_type, creator_id FROM todos WHERE id=?',
        (new_start.isoformat(), new_due.isoformat(), todo_id)
    )
    return new_due.isoformat()


@app.route('/api/todos/<int:todo_id>/toggle', methods=['PUT'])
def toggle_todo(todo_id):
    """快速切换完成状态"""
    if 'user_id' not in session:
        return jsonify({'error': '未登录'}), 401
    conn = get_db()
    row = conn.execute('SELECT * FROM todos WHERE id = ? AND creator_id = ?', (todo_id, session['user_id'])).fetchone()
    if not row:
        conn.close()
        return jsonify({'success': False, 'message': '待办不存在'}), 404
    new_state = 0 if row['is_done'] else 1
    conn.execute("UPDATE todos SET is_done=?, updated_at=datetime('now','localtime') WHERE id=?", (new_state, todo_id))
    next_due = None
    # 完成循环待办时，向后滚动生成下一轮
    if new_state == 1 and row['is_recurring'] and row['recur_type']:
        next_due = roll_recurring(conn, todo_id, row['recur_type'], row['due_date'])
    conn.commit()
    conn.close()
    return jsonify({'success': True, 'is_done': bool(new_state), 'next_due': next_due})


@app.route('/api/todos/<int:todo_id>', methods=['DELETE'])
def delete_todo(todo_id):
    if 'user_id' not in session:
        return jsonify({'error': '未登录'}), 401
    conn = get_db()
    row = conn.execute('SELECT * FROM todos WHERE id = ? AND creator_id = ?', (todo_id, session['user_id'])).fetchone()
    if not row:
        conn.close()
        return jsonify({'success': False, 'message': '待办不存在'}), 404
    conn.execute('DELETE FROM todos WHERE id = ?', (todo_id,))
    conn.commit()
    conn.close()
    return jsonify({'success': True})


# ============ 部门月历 API ============

@app.route('/api/calendar', methods=['GET'])
def get_calendar():
    """获取部门月历数据：所有同步到月历的待办"""
    if 'user_id' not in session:
        return jsonify({'error': '未登录'}), 401
    conn = get_db()
    rows = conn.execute('''
        SELECT t.id, t.name, t.category_id,
               COALESCE(t.category_name, c.name) as category_name,
               COALESCE(t.category_color, c.color) as category_color,
               t.start_date, t.due_date, t.is_done, t.is_recurring, t.recur_type,
               u.name as creator_name, u.employee_id as creator_employee_id,
               u.employee_id as creator_id
        FROM todos t
        JOIN users u ON t.creator_id = u.employee_id
        LEFT JOIN categories c ON t.category_id = c.id
        WHERE t.sync_calendar = 1
        ORDER BY t.start_date ASC, t.due_date ASC
    ''').fetchall()
    conn.close()
    items = []
    for r in rows:
        d = dict(r)
        d['is_done'] = bool(d['is_done'])
        items.append(d)
    return jsonify({'items': items})


# ============ 个人月历 API ============

@app.route('/api/my_calendar', methods=['GET'])
def get_my_calendar():
    """获取当前用户全部待办（个人月历用，不分 sync_calendar）"""
    if 'user_id' not in session:
        return jsonify({'error': '未登录'}), 401
    conn = get_db()
    rows = conn.execute('''
        SELECT t.id, t.name, t.category_id,
               COALESCE(t.category_name, c.name) as category_name,
               COALESCE(t.category_color, c.color) as category_color,
               t.start_date, t.due_date, t.is_done, t.is_recurring, t.recur_type
        FROM todos t
        LEFT JOIN categories c ON t.category_id = c.id
        WHERE t.creator_id = ?
        ORDER BY t.start_date ASC, t.due_date ASC
    ''', (session['user_id'],)).fetchall()
    conn.close()
    items = []
    for r in rows:
        d = dict(r)
        d['is_done'] = bool(d['is_done'])
        d['is_recurring'] = bool(d['is_recurring'])
        items.append(d)
    return jsonify({'items': items})


# ============ 到期提醒 API ============

@app.route('/api/reminders', methods=['GET'])
def get_reminders():
    """获取今天到期或已逾期的未完成待办"""
    if 'user_id' not in session:
        return jsonify({'error': '未登录'}), 401
    today = date.today().isoformat()
    conn = get_db()
    rows = conn.execute('''
        SELECT t.id, t.name, t.category_id,
               COALESCE(t.category_name, c.name) as category_name,
               COALESCE(t.category_color, c.color) as category_color,
               t.start_date, t.due_date, t.is_done
        FROM todos t
        LEFT JOIN categories c ON t.category_id = c.id
        WHERE t.creator_id = ? AND t.is_done = 0 AND t.due_date <= ?
        ORDER BY t.due_date ASC
    ''', (session['user_id'], today)).fetchall()
    conn.close()
    reminders = []
    for r in rows:
        d = dict(r)
        d['is_overdue'] = d['due_date'] < today
        reminders.append(d)
    return jsonify({'reminders': reminders, 'count': len(reminders)})


# ============ 统计 API ============

@app.route('/api/stats', methods=['GET'])
def get_stats():
    if 'user_id' not in session:
        return jsonify({'error': '未登录'}), 401
    today = date.today().isoformat()
    upcoming = (date.today() + timedelta(days=3)).isoformat()
    conn = get_db()
    pending = conn.execute('SELECT COUNT(*) FROM todos WHERE creator_id=? AND is_done=0', (session['user_id'],)).fetchone()[0]
    done = conn.execute('SELECT COUNT(*) FROM todos WHERE creator_id=? AND is_done=1', (session['user_id'],)).fetchone()[0]
    due_soon = conn.execute('SELECT COUNT(*) FROM todos WHERE creator_id=? AND is_done=0 AND due_date<=?', (session['user_id'], upcoming)).fetchone()[0]
    synced = conn.execute('SELECT COUNT(*) FROM todos WHERE creator_id=? AND sync_calendar=1', (session['user_id'],)).fetchone()[0]
    conn.close()
    return jsonify({'pending': pending, 'done': done, 'due_soon': due_soon, 'synced': synced})


# ============ 导出 CSV ============

@app.route('/api/export', methods=['GET'])
def export_csv():
    if 'user_id' not in session:
        return jsonify({'error': '未登录'}), 401
    # 支持筛选参数
    category_name = request.args.get('category', '').strip()
    status = request.args.get('status', '').strip()  # 'pending' / 'done' / ''

    conn = get_db()
    query = '''
        SELECT t.name, COALESCE(t.category_name, c.name) as category, t.start_date, t.due_date,
               CASE WHEN t.is_done=1 THEN '已完成' ELSE '未完成' END as status,
               CASE WHEN t.sync_calendar=1 THEN '是' ELSE '否' END as sync_cal,
               t.created_at
        FROM todos t
        LEFT JOIN categories c ON t.category_id = c.id
        WHERE t.creator_id = ?
    '''
    params = [session['user_id']]
    if category_name:
        query += ' AND COALESCE(t.category_name, c.name) = ?'
        params.append(category_name)
    if status == 'pending':
        query += ' AND t.is_done = 0'
    elif status == 'done':
        query += ' AND t.is_done = 1'
    query += ' ORDER BY t.is_done ASC, t.due_date ASC'

    rows = conn.execute(query, params).fetchall()
    conn.close()

    output = io.StringIO()
    writer = csv.writer(output)
    writer.writerow(['待办名称', '分类', '开始日期', '截止日期', '状态', '同步月历', '创建时间'])
    for r in rows:
        writer.writerow([r['name'], r['category'] or '', r['start_date'], r['due_date'], r['status'], r['sync_cal'], r['created_at']])

    # BOM for Excel 中文兼容
    csv_content = output.getvalue()
    return Response(
        '\ufeff' + csv_content,
        mimetype='text/csv',
        headers={'Content-Disposition': f'attachment; filename=team_todos_{date.today().isoformat()}.csv'}
    )


# ============ 启动 ============

# 关键：init_db 必须在模块加载时就执行，不能只放在 __main__ 里。
# 这样无论用 python app.py 还是 gunicorn/waitress 等 WSGI 方式启动，
# 表结构都会被初始化，避免发布环境换了启动命令就报「no such table」。
init_db()


if __name__ == '__main__':
    # 发布沙箱通过 PORT 注入端口；本地默认 5001。必须监听 0.0.0.0。
    port = int(os.environ.get('PORT', '5001'))

    # 获取内网 IP（失败回退 127.0.0.1，不影响启动）
    import socket
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(('8.8.8.8', 80))
        local_ip = s.getsockname()[0]
        s.close()
    except Exception:
        local_ip = '127.0.0.1'

    print('=' * 50)
    print('   团队待办管理系统 启动成功!')
    print('=' * 50)
    print(f'   本机访问: http://127.0.0.1:{port}/')
    print(f'   内网访问: http://{local_ip}:{port}/')
    print('=' * 50)
    print('   关闭此窗口即停止服务')
    print('=' * 50)
    try:
        # threaded=True：多线程处理请求；use_reloader=False：避免子进程残留
        app.run(host='0.0.0.0', port=port, debug=False,
                use_reloader=False, threaded=True)
    except OSError as e:
        # 发布环境是非交互的，绝不能用 input() 等待回车，否则进程挂起。
        # 直接打印错误并以非零码退出，让发布工具可以判定启动失败。
        print(f'   端口 {port} 被占用，服务无法启动：{e}', flush=True)
        raise
