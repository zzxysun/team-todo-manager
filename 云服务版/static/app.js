/* ===== 团队待办管理 · 云服务版前端逻辑 =====
 * 数据层：WorkBuddy Cloud SDK（数据库 + WorkBuddy 账号登录）
 * 页面交互沿用原版本，所有数据通过 RLS 按用户隔离。
 */

// ---------- 云服务客户端（全局只初始化一次）----------
const CFG = window.WORKBUDDY_CLOUD_CONFIG || {};
const cloud = WorkBuddyCloud.createWorkBuddyCloud({
  endpoint: CFG.endpoint,
  oauthRelayBaseUrl: CFG.oauthRelayBaseUrl,
  publishableKey: CFG.publishableKey,
});

// ---------- 全局状态 ----------
let state = {
  userId: '',
  userName: '',
  categories: [],
  todos: [],
  reminders: [],
  calItems: [],
  mycalItems: [],
  filterCat: '',
  filterStatus: 'pending',
  calView: 'month',
  calYear: new Date().getFullYear(),
  calMonth: new Date().getMonth(),
  calWeekStart: null,
  gantt: false,
  mycalView: 'month',
  mycalYear: new Date().getFullYear(),
  mycalMonth: new Date().getMonth(),
  mycalWeekStart: null,
  mycalGantt: false,
  // 管理员
  isSuperAdmin: false,
  adminInvites: [],
  adminUsers: [],
  adminDisabled: [],
  adminGlobalCats: [],
  // 协作通知
  notifications: [],
  notificationReads: [],
  todoShares: [],
  todoAcks: [],
  registeredUsers: [],
  notifOpen: false,
  currentDetail: null,
};

let currentSession = null;
let eventsBound = false;

const AV_COLORS = ['#2d6cdf','#e8590c','#1e8e5a','#7048e8','#c62f2f','#0ca678','#e64980','#4263eb','#b9770a','#0b7285'];

// ---------- 工具函数 ----------
function $(sel, root) { return (root || document).querySelector(sel); }
function $$(sel, root) { return Array.from((root || document).querySelectorAll(sel)); }

// 表单字段统一从 elements 取，避免 name/id 等字段与 form 自身属性冲突
function fEl(form, name) { return form.elements.namedItem(name); }
function fVal(form, name) { const el = fEl(form, name); return el ? el.value : ''; }
function fSet(form, name, v) { const el = fEl(form, name); if (el) el.value = v; }
function fChecked(form, name) { const el = fEl(form, name); return !!(el && el.checked); }
function fSetChecked(form, name, v) { const el = fEl(form, name); if (el) el.checked = !!v; }

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
    .replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}

function avColor(name) {
  const n = String(name || '');
  let h = 0;
  for (let i = 0; i < n.length; i++) h = (h * 31 + n.charCodeAt(i)) >>> 0;
  return AV_COLORS[h % AV_COLORS.length];
}

function avHtml(name, cls) {
  const ch = (name || '？').trim().charAt(0) || '？';
  return '<span class="' + cls + '" style="background:' + avColor(name) + '">' + esc(ch) + '</span>';
}

function pad(n) { return n < 10 ? '0' + n : '' + n; }
function dstr(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
function todayStr() { return dstr(new Date()); }
function dateStr(v) { return v ? String(v).slice(0, 10) : ''; }
function fmtShort(s) { if (!s) return ''; const p = s.split('-'); return Number(p[1]) + '/' + Number(p[2]); }
function fmtMD(s) { if (!s) return ''; const p = s.split('-'); return Number(p[1]) + '月' + Number(p[2]) + '日'; }
function shortUid() {
  const id = state.userId || '';
  return id.length > 10 ? id.slice(0, 8) + '…' : id;
}
function addDays(ds, n) {
  const d = new Date(ds + 'T00:00:00');
  d.setDate(d.getDate() + n);
  return dstr(d);
}

function fmtTime(v) {
  if (!v) return '';
  const d = new Date(v);
  if (isNaN(d.getTime())) return String(v).slice(0, 16).replace('T', ' ');
  const diff = Date.now() - d.getTime();
  if (diff < 60 * 1000) return '刚刚';
  if (diff < 60 * 60 * 1000) return Math.floor(diff / 60000) + '分钟前';
  if (diff < 24 * 60 * 60 * 1000) return Math.floor(diff / 3600000) + '小时前';
  if (diff < 7 * 24 * 60 * 60 * 1000) return Math.floor(diff / 86400000) + '天前';
  return (d.getMonth() + 1) + '月' + d.getDate() + '日';
}

// 循环待办：按周期向后滚动，处理月末溢出（与原服务端 add_period 一致）
function rollPeriod(ds, type) {
  const d = new Date((ds || todayStr()) + 'T00:00:00');
  if (type === 'week') { d.setDate(d.getDate() + 7); return dstr(d); }
  const y = d.getFullYear();
  let m = d.getMonth() + 2; // JS 月从 0 开始：+1 个月 => getMonth()+2
  const yy = y + Math.floor((m - 1) / 12);
  const mm = (m - 1) % 12;
  const maxDay = new Date(yy, mm + 1, 0).getDate();
  d.setFullYear(yy, mm, Math.min(d.getDate(), maxDay));
  return dstr(d);
}

// ---------- 阶段切换与提示 ----------
function showStage(name) {
  ['Loading', 'Login', 'Activate', 'Disabled', 'App'].forEach(k => {
    const el = $('#stage' + k);
    if (el) el.style.display = (k.toLowerCase() === name) ? '' : 'none';
  });
}

function showAuthMsg(id, msg, isError) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = msg || '';
  el.style.display = msg ? 'block' : 'none';
  el.style.color = isError ? 'var(--doc-red)' : 'var(--doc-green)';
}

function toast(msg, type) {
  const wrap = $('#toastWrap');
  if (!wrap) return;
  const t = document.createElement('div');
  t.className = 'toast ' + (type || '');
  t.innerHTML = esc(msg);
  wrap.appendChild(t);
  setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 300); }, 2200);
}

// 统一数据库调用：{data,error} 转成 data，失败给出清晰提示且不静默
async function safeDb(fn, fallback, quiet) {
  try {
    const res = await fn();
    if (res && res.error) {
      if (!quiet) {
        const code = res.error.code;
        let msg = res.error.message || '未知错误';
        if (code === '42501') msg = '没有权限执行该操作';
        else if (code === '23505') msg = '记录已存在';
        toast((fallback || '云端操作失败') + '：' + msg, 'err');
      }
      return null;
    }
    return res ? res.data : null;
  } catch (err) {
    if (!quiet) toast(fallback || '云端连接失败，请稍后重试', 'err');
    return null;
  }
}

// ---------- 主题（localStorage 持久化）----------
function applyTheme(t) {
  const root = document.documentElement;
  if (t === 'blue' || !t) root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', t);
}
function loadTheme() {
  const t = localStorage.getItem('todo_theme') || 'blue';
  applyTheme(t);
  return t;
}
function markThemeUI(t) {
  const grid = $('#themeGrid');
  if (grid) $$('#themeGrid .theme-opt').forEach(o => o.classList.toggle('on', o.dataset.theme === t));
}

// ---------- 登录 / 回调 / 激活 ----------
async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function startWorkBuddyLogin() {
  const btn = $('#wbLoginBtn');
  if (btn) { btn.disabled = true; btn.textContent = '正在跳转…'; }
  showAuthMsg('loginMsg', '');
  try {
    // 回调必须落在站点根目录；保留业务参数，只清理上一次的回调参数
    const back = new URL(location.href);
    back.pathname = '/';
    for (const key of ['code', 'state', 'provider']) back.searchParams.delete(key);
    const { data, error } = await cloud.auth.signInWithOAuth({
      provider: 'workbuddy',
      redirectTo: back.toString(),
    });
    if (error) {
      showAuthMsg('loginMsg', error.message || '登录失败，请重试', true);
      if (btn) { btn.disabled = false; btn.textContent = '使用 WorkBuddy 登录'; }
      return;
    }
    location.assign(data.url); // 必须同页跳转，PKCE proof 存在当前标签页
  } catch (err) {
    showAuthMsg('loginMsg', '登录失败，请稍后重试', true);
    if (btn) { btn.disabled = false; btn.textContent = '使用 WorkBuddy 登录'; }
  }
}

async function restoreAuth() {
  const url = new URL(location.href);
  const hasCallback = url.searchParams.has('code') || url.searchParams.has('error');

  if (hasCallback) {
    const provider = url.searchParams.get('provider');
    if (provider !== 'workbuddy') {
      showStage('login');
      showAuthMsg('loginMsg', '授权回调缺少有效的登录方式，请重新登录。', true);
      return;
    }
    const handler = cloud.auth.handleWorkBuddyCallback;
    if (typeof handler !== 'function') {
      showStage('login');
      showAuthMsg('loginMsg', '登录组件加载异常，请刷新页面重试。', true);
      return;
    }
    const { data: session, error } = await handler.call(cloud.auth);
    if (error) {
      showStage('login');
      showAuthMsg('loginMsg', error.message || '登录失败，请重试', true);
      return;
    }
    if (session) {
      for (const key of ['code', 'state', 'provider']) url.searchParams.delete(key);
      history.replaceState(null, '', url.pathname + url.search + url.hash);
    }
    await continueStartup(session);
    return;
  }

  await continueStartup();
}

async function continueStartup(presumedSession) {
  let session = presumedSession;
  if (!session) {
    const { data, error } = await cloud.auth.getSession();
    if (error) {
      showStage('login');
      showAuthMsg('loginMsg', error.message || '会话恢复失败，请重新登录', true);
      return;
    }
    session = data;
  }
  if (!session || !session.user) {
    showStage('login');
    return;
  }

  currentSession = session;
  // 禁用检查：命中则立即拦截。RLS 已同步阻断该用户所有数据的读写，
  // 即使绕过前端，接口层也拿不到任何行。
  const disabled = await safeDb(
    () => cloud.database.from('disabled_users').select('owner_id, reason, disabled_at').limit(1),
    '禁用状态读取失败'
  );
  if (disabled === null) {
    showStage('login');
    showAuthMsg('loginMsg', '状态校验失败，请稍后重试', true);
    return;
  }
  if (disabled.length) {
    const reason = disabled[0].reason;
    const el = $('#disabledReason');
    if (el) el.textContent = reason ? ('禁用原因：' + reason + '。请联系管理员。') : '请联系管理员了解详情。';
    showStage('disabled');
    return;
  }
  // 激活状态：RLS 保证只能读到自己的记录
  const acts = await safeDb(
    () => cloud.database.from('activations').select('owner_id, activated_at').limit(1),
    '激活状态读取失败'
  );
  if (acts === null) {
    showStage('login');
    showAuthMsg('loginMsg', '云端暂时不可用，请稍后重试', true);
    return;
  }
  if (!acts.length) {
    const name = session.user.name || session.user.email || '同事';
    state.userName = name;
    const u = $('#activateUser');
    if (u) u.innerHTML = avHtml(name, 'user-av') + '<span>当前账号：<b>' + esc(name) + '</b></span>';
    showStage('activate');
    showAuthMsg('activateMsg', '');
    return;
  }
  // 管理员身份：app_admins 对所有登录用户可读，但只有首位能写入；
  // 真正的权限校验在数据库 RLS，这里只决定要不要显示管理入口。
  const adminRows = await safeDb(
    () => cloud.database.from('app_admins').select('owner_id').limit(200),
    '管理员状态读取失败'
  );
  const myUid = (session.user && session.user.id) || '';
  state.isSuperAdmin = !!adminRows && adminRows.some(r => r.owner_id === myUid);
  await goToApp(session);
}

async function submitActivation(e) {
  e.preventDefault();
  const input = e.target.querySelector('[name="invite_code"]');
  const code = (input && input.value || '').trim();
  if (!code) { showAuthMsg('activateMsg', '请填写邀请码', true); return; }
  const btn = $('#activateBtn');
  btn.disabled = true; btn.textContent = '验证中…';
  showAuthMsg('activateMsg', '');
  try {
    const hash = await sha256Hex(code);
    const displayName = (currentSession && currentSession.user && (currentSession.user.name || currentSession.user.email)) || state.userName || '';
    const { data, error } = await cloud.database.rpc('activate_invite', {
      p_code_hash: hash,
      p_owner_name: displayName,
    });
    if (error) {
      showAuthMsg('activateMsg', error.message || '激活失败，请稍后重试', true);
      return;
    }
    let result = data;
    if (Array.isArray(result)) result = result[0];
    if (typeof result === 'string') { try { result = JSON.parse(result); } catch (err) { result = null; } }
    if (result && result.disabled) {
      const el = $('#disabledReason');
      if (el) el.textContent = result.message || '请联系管理员了解详情。';
      showStage('disabled');
      return;
    }
    if (!result || result.ok !== true) {
      showAuthMsg('activateMsg', (result && result.message) || '邀请码无效，请重新输入', true);
      return;
    }
    showAuthMsg('activateMsg', '激活成功，正在进入…', false);
    await continueStartup(currentSession);
  } catch (err) {
    showAuthMsg('activateMsg', '网络错误，请稍后重试', true);
  } finally {
    btn.disabled = false; btn.textContent = '激活并进入';
  }
}

async function logout() {
  try { await cloud.auth.signOut(); } catch (err) { /* 本地会话仍会随刷新清除 */ }
  location.reload();
}

// ---------- 协作通知：加载 / 渲染 / 处理 ----------
let notifTimer = null;
let notifBusy = false;
let visibilityBound = false;

// 超期提醒：每条待办每天最多一条，由数据库函数去重并保证只通知相关人
async function checkOverdueNotices() {
  const rows = await safeDb(
    () => cloud.database.from('todos').select('id')
      .lt('due_date', todayStr()).eq('is_done', false).limit(50),
    '超期检查失败', true
  );
  if (!rows || !rows.length) return;
  for (const r of rows) {
    await safeDb(
      () => cloud.database.rpc('notify_todo_overdue', { p_todo_id: Number(r.id) }),
      '超期提醒发送失败', true
    );
  }
}

async function loadNotifications(silent) {
  if (notifBusy) return;
  notifBusy = true;
  const quiet = !!silent;
  try {
    const notes = await safeDb(
      () => cloud.database.from('notifications').select('*').order('created_at', { ascending: false }).limit(100),
      '通知加载失败', quiet
    );
    const reads = await safeDb(
      () => cloud.database.from('notification_reads').select('notification_id, reader_id').limit(500),
      '已读状态加载失败', quiet
    );
    const shares = await safeDb(
      () => cloud.database.from('todo_shares').select('*').order('created_at', { ascending: false }).limit(500),
      '同步关系加载失败', quiet
    );
    const acks = await safeDb(
      () => cloud.database.from('todo_acks').select('todo_id, user_id, user_name, acked_at').limit(500),
      '回执加载失败', quiet
    );
    const users = await safeDb(
      () => cloud.database.from('activations').select('owner_id, owner_name, activated_at')
        .order('activated_at', { ascending: true }).limit(500),
      '用户列表加载失败', quiet
    );
    if (notes === null || reads === null || shares === null || acks === null) return;
    state.notifications = notes || [];
    state.notificationReads = reads || [];
    state.todoShares = shares || [];
    state.todoAcks = acks || [];
    if (users !== null) state.registeredUsers = users;
    renderNotifications();
  } finally {
    notifBusy = false;
  }
}

function myAckFor(todoId) {
  return state.todoAcks.find(a => String(a.todo_id) === String(todoId) && a.user_id === state.userId);
}

function shareForMe(todoId) {
  return state.todoShares.find(s => String(s.todo_id) === String(todoId) && s.to_id === state.userId);
}

function renderNotifications() {
  const badge = $('#notifBadge');
  const unread = state.notifications.filter(n => {
    if (n.status !== 'pending') return false;
    if (n.actor_id === state.userId) {
      const selfTargeted = n.target_id === state.userId;
      const selfStatusNotice = n.target_id === null && (n.type === 'overdue' || n.type === 'done');
      if (!selfTargeted && !selfStatusNotice) return false;
    }
    if (state.notificationReads.some(r => String(r.notification_id) === String(n.id))) return false;
    if (n.type === 'dept_new' && myAckFor(n.todo_id)) return false;
    return true;
  }).length;
  if (badge) {
    badge.textContent = unread > 99 ? '99+' : String(unread);
    badge.style.display = unread ? '' : 'none';
  }
  const list = $('#notifList');
  if (!list) return;
  if (!state.notifications.length) {
    list.innerHTML = '<div class="notif-empty">暂无通知</div>';
    return;
  }
  list.innerHTML = state.notifications.map(n => {
    const read = state.notificationReads.some(r => String(r.notification_id) === String(n.id));
    const cls = 'notif-item' + (read ? '' : ' unread');
    let icon = '🔔', text = '';
    if (n.type === 'dept_new') {
      icon = '📢';
      text = '<b>' + esc(n.actor_name || '同事') + '</b> 新增了同步到部门月历的待办「' + esc(n.todo_name) + '」';
    } else if (n.type === 'share_request') {
      icon = '🔁';
      text = '<b>' + esc(n.actor_name || '同事') + '</b> 指定同步待办「' + esc(n.todo_name) + '」给你';
    } else if (n.type === 'share_result') {
      const ok = n.status === 'accepted';
      icon = ok ? '✅' : '❌';
      text = '<b>' + esc(n.actor_name || '同事') + '</b> ' + (ok ? '同意接收' : '拒绝接收') +
        '了你指定同步的待办「' + esc(n.todo_name) + '」';
    } else if (n.type === 'overdue') {
      icon = '⏰';
      text = n.actor_id === state.userId
        ? '待办「' + esc(n.todo_name) + '」已超期未完成'
        : '<b>' + esc(n.actor_name || '同事') + '</b> 提示：待办「' + esc(n.todo_name) + '」已超期未完成';
    } else if (n.type === 'done') {
      icon = '✅';
      text = n.actor_id === state.userId
        ? '待办「' + esc(n.todo_name) + '」已标记完成'
        : '<b>' + esc(n.actor_name || '同事') + '</b> 完成了待办「' + esc(n.todo_name) + '」';
    } else {
      text = esc(n.actor_name || '同事') + '：' + esc(n.todo_name);
    }
    let actions = '';
    if (n.type === 'dept_new' && n.actor_id !== state.userId) {
      actions = myAckFor(n.todo_id)
        ? '<div class="notif-actions"><span class="notif-state agree">✓ 你已回复已知晓</span></div>'
        : '<div class="notif-actions"><button type="button" class="btn btn-outline btn-sm" data-ack="' + esc(n.id) + '">回复「已知晓」</button></div>';
    } else if (n.type === 'share_request' && n.target_id === state.userId) {
      const sh = shareForMe(n.todo_id);
      const st = sh ? sh.status : n.status;
      if (st === 'pending') {
        actions = '<div class="notif-actions">' +
          '<button type="button" class="btn btn-sm" data-share="accept" data-nid="' + esc(n.id) + '">同意接收</button>' +
          '<button type="button" class="btn btn-ghost btn-sm" data-share="reject" data-nid="' + esc(n.id) + '">拒绝接收</button></div>';
      } else {
        actions = '<div class="notif-actions"><span class="notif-state ' + (st === 'accepted' ? 'agree' : 'refuse') + '">' +
          (st === 'accepted' ? '✓ 已同意接收' : '✕ 已拒绝接收') + '</span></div>';
      }
    }
    return '<div class="' + cls + '" data-notif="' + esc(n.id) + '">' +
      '<div class="notif-line"><span class="notif-ic">' + icon + '</span>' +
      '<span class="notif-txt">' + text + '</span>' +
      '<span class="notif-time">' + esc(fmtTime(n.created_at)) + '</span></div>' + actions + '</div>';
  }).join('');
}

async function markNotificationRead(id) {
  if (!id) return;
  if (state.notificationReads.some(r => String(r.notification_id) === String(id))) return;
  const created = await safeDb(
    () => cloud.database.from('notification_reads').insert({ notification_id: Number(id) }).select(),
    '标记已读失败', true
  );
  if (created) {
    state.notificationReads.push({ notification_id: Number(id), reader_id: state.userId });
    renderNotifications();
  }
}

async function acknowledgeDepartmentTodo(n) {
  if (myAckFor(n.todo_id)) { toast('你已回复过知晓', 'ok'); return; }
  const created = await safeDb(
    () => cloud.database.from('todo_acks').insert({ todo_id: Number(n.todo_id), user_name: state.userName }).select(),
    '回执失败'
  );
  if (!created) return;
  if (!created.length) { toast('回执失败，请刷新后重试', 'err'); return; }
  state.todoAcks = state.todoAcks.concat(created);
  await markNotificationRead(n.id);
  toast('已向发起人回复「已知晓」', 'ok');
  renderNotifications();
}

async function respondShare(n, accept) {
  const status = accept ? 'accepted' : 'rejected';
  const shares = await safeDb(
    () => cloud.database.from('todo_shares').update({ status })
      .eq('todo_id', Number(n.todo_id)).eq('to_id', state.userId).select(),
    '处理同步请求失败'
  );
  if (!shares) return;
  if (!shares.length) { toast('同步请求不存在或已被处理', 'err'); return; }
  const sh = shares[0];
  await safeDb(
    () => cloud.database.from('notifications').update({ status }).eq('id', Number(n.id)).select(),
    '更新通知状态失败', true
  );
  // 第一时间把结果推给发起人：发起人作为该通知的目标用户可见
  await safeDb(
    () => cloud.database.from('notifications').insert({
      type: 'share_result',
      todo_id: Number(n.todo_id),
      todo_name: n.todo_name || '',
      actor_id: state.userId,
      actor_name: state.userName,
      target_id: sh.from_id,
      target_name: sh.from_name || '',
      status: 'pending',
    }).select(),
    '通知发起人失败', true
  );
  toast(accept ? '已同意接收，事项已加入你的待办与月历' : '已拒绝接收，结果已通知发起人', 'ok');
  await refreshAll();
}

function toggleNotifications() {
  state.notifOpen = !state.notifOpen;
  const p = $('#notifPanel');
  if (p) p.style.display = state.notifOpen ? 'flex' : 'none';
  if (state.notifOpen) loadNotifications(true);
}

function startNotificationPolling() {
  if (notifTimer) clearInterval(notifTimer);
  notifTimer = setInterval(() => {
    if (!document.hidden && !notifBusy) loadNotifications(true);
  }, 20000);
  if (!visibilityBound) {
    visibilityBound = true;
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) loadNotifications(true);
    });
  }
}

function renderShareTargets(selected) {
  const sel = $('#shareToSelect');
  if (!sel) return;
  const users = state.registeredUsers.filter(u => u.owner_id !== state.userId);
  sel.innerHTML = '<option value="">不指定</option>' + users.map(u =>
    '<option value="' + esc(u.owner_id) + '"' + (u.owner_id === selected ? ' selected' : '') + '>' +
    esc(u.owner_name || ('用户 ' + shortUidFor(u.owner_id))) + '</option>'
  ).join('');
}

function syncShareUi() {
  const f = $('#todoForm');
  if (!f) return;
  const editing = !!fVal(f, 'id');
  const grp = $('#shareTargetGroup');
  if (grp) grp.style.display = editing ? 'none' : '';
  if (editing) fSet(f, 'share_to', '');
  if (!fChecked(f, 'sync_calendar')) fSet(f, 'share_to', '');
}

// ---------- 数据加载（云端）----------
function normalizeTodo(r) {
  const cat = state.categories.find(c => String(c.id) === String(r.category_id));
  return {
    id: r.id,
    name: r.name,
    category_id: r.category_id,
    category_name: r.category_name || (cat && cat.name) || '',
    category_color: r.category_color || (cat && cat.color) || '',
    start_date: dateStr(r.start_date),
    due_date: dateStr(r.due_date),
    is_done: !!r.is_done,
    sync_calendar: !!r.sync_calendar,
    is_recurring: !!r.is_recurring,
    recur_type: r.recur_type || '',
    created_at: r.created_at,
    owner_id: r.owner_id,
    owner_name: r.owner_name,
  };
}

async function loadCategories() {
  const rows = await safeDb(
    () => cloud.database.from('categories').select('*').order('sort_order', { ascending: true }),
    '分类加载失败'
  );
  if (!rows) return;
  state.categories = rows.map(r => ({
    id: r.id, name: r.name, color: r.color,
    is_preset: !!r.is_preset, sort_order: r.sort_order || 0,
  }));
  renderFilterPills();
  renderCatSelect();
}

async function loadTodos() {
  const rows = await safeDb(
    () => cloud.database.from('todos').select('*')
      .order('is_done', { ascending: true })
      .order('due_date', { ascending: true })
      .order('created_at', { ascending: false }),
    '待办加载失败'
  );
  if (!rows) return;
  // RLS 允许读到他人同步到月历的行；「我的待办」只取本人 + 已同意接收的定向同步
  const accepted = state.todoShares.filter(s => s.to_id === state.userId && s.status === 'accepted');
  const acceptedIds = new Set(accepted.map(s => String(s.todo_id)));
  state.todos = rows
    .filter(r => r.owner_id === state.userId || acceptedIds.has(String(r.id)))
    .map(r => {
      const t = normalizeTodo(r);
      const sh = accepted.find(s => String(s.todo_id) === String(r.id));
      if (sh) {
        t.is_shared_to_me = true;
        t.shared_from_id = sh.from_id;
        t.shared_from_name = sh.from_name || '同事';
        t.shared_to_id = sh.to_id;
        t.shared_to_name = sh.to_name || state.userName;
      }
      return t;
    });
  renderTodoTable();
}

function computeStats() {
  const today = todayStr();
  const upcoming = addDays(today, 3);
  $('#stPending').textContent = state.todos.filter(x => !x.is_done).length;
  $('#stDone').textContent = state.todos.filter(x => x.is_done).length;
  $('#stDue').textContent = state.todos.filter(x => !x.is_done && x.due_date && x.due_date <= upcoming).length;
  $('#stSync').textContent = state.todos.filter(x => x.sync_calendar).length;
}

function computeReminders() {
  const today = todayStr();
  state.reminders = state.todos
    .filter(x => !x.is_done && x.due_date && x.due_date <= today)
    .map(x => Object.assign({}, x, { is_overdue: x.due_date < today }));
  renderRemindBar();
}

async function loadCalendar() {
  const rows = await safeDb(
    () => cloud.database.from('todos').select('*')
      .eq('sync_calendar', true)
      .order('start_date', { ascending: true })
      .order('due_date', { ascending: true }),
    '部门月历加载失败'
  );
  if (!rows) return;
  const acceptedShares = state.todoShares.filter(s => s.status === 'accepted');
  state.calItems = rows.map(r => {
    const item = Object.assign(normalizeTodo(r), {
      creator_name: r.owner_name || '同事',
      creator_employee_id: r.owner_id,
      creator_id: r.owner_id,
    });
    const sh = acceptedShares.find(s => String(s.todo_id) === String(r.id));
    if (sh) {
      item.shared_from_id = sh.from_id;
      item.shared_from_name = sh.from_name || '同事';
      item.shared_to_id = sh.to_id;
      item.shared_to_name = sh.to_name || '同事';
    }
    return item;
  });
  renderCalendar();
}

function loadMyCalendar() {
  state.mycalItems = state.todos.map(x => Object.assign({}, x));
  renderMyCalendar();
}

async function refreshAll() {
  // 先发超期提醒，再取通知/同步关系/回执，后续待办与月历需要用它们做关联展示
  await checkOverdueNotices();
  await loadNotifications();
  await loadCategories();
  await loadTodos();
  computeStats();
  computeReminders();
  if ($('#view-calendar').classList.contains('on')) await loadCalendar();
  if ($('#view-mycal').classList.contains('on')) loadMyCalendar();
  const su = $('#settingsUser');
  if (su) su.textContent = state.userName + '（' + shortUid() + '）';
}

// ---------- 渲染：到期提醒条 ----------
function renderRemindBar() {
  const bar = $('#remindBar');
  if (!state.reminders.length) { bar.classList.remove('on'); return; }
  const overdue = state.reminders.filter(i => i.is_overdue).length;
  const today = state.reminders.length - overdue;
  let html = '';
  state.reminders.slice(0, 6).forEach(i => {
    const tag = i.is_overdue ? '<span class="tag-red">逾期</span>' : '<span class="tag-amber">今日到期</span>';
    html += tag + esc(i.name) + ' <span style="color:var(--doc-fg-sub)">' + fmtShort(i.due_date) + '</span><br>';
  });
  if (state.reminders.length > 6) html += '<span style="color:var(--doc-fg-sub)">…还有 ' + (state.reminders.length - 6) + ' 项</span>';
  $('#remindTitle').textContent = '你有 ' + state.reminders.length + ' 项待办需处理（逾期 ' + overdue + ' 项 / 今天到期 ' + today + ' 项）';
  $('#remindItems').innerHTML = html;
  bar.classList.add('on');
}

// ---------- 渲染：分类筛选 ----------
function renderFilterPills() {
  const row = $('#filterRow');
  if (!row) return;
  row.innerHTML = '<button class="filter-pill' + (state.filterCat === '' ? ' on' : '') + '" data-cat="" type="button">全部</button>' +
    state.categories.map(c =>
      '<button class="filter-pill' + (state.filterCat === String(c.id) ? ' on' : '') + '" data-cat="' + c.id + '" type="button">' +
      '<span class="dot" style="background:' + esc(c.color) + '"></span>' + esc(c.name) + '</button>'
    ).join('');
}

function renderCatSelect(selVal) {
  const sel = $('#catSelect');
  if (!sel) return;
  const val = selVal !== undefined ? selVal : '';
  sel.innerHTML = '<option value="">未分类</option>' +
    state.categories.map(c =>
      '<option value="' + c.id + '"' + (String(c.id) === String(val) ? ' selected' : '') + '>' + esc(c.name) + '</option>'
    ).join('');
}

// ---------- 渲染：待办表格 ----------
function renderTodoTable() {
  const body = $('#todoBody');
  if (!body) return;
  const empty = $('#emptyState');
  const tableWrap = body.closest('.table-wrap');
  const today = todayStr();
  let list = state.todos.slice();
  if (state.filterCat !== '') list = list.filter(x => String(x.category_id) === String(state.filterCat));
  if (state.filterStatus === 'pending') list = list.filter(x => !x.is_done);
  else if (state.filterStatus === 'done') list = list.filter(x => x.is_done);

  if (!list.length) {
    body.innerHTML = '';
    tableWrap.style.display = 'none';
    empty.style.display = 'block';
    return;
  }
  tableWrap.style.display = '';
  empty.style.display = 'none';
  body.innerHTML = list.map(x => {
    const overdue = !x.is_done && x.due_date < today;
    const isToday = !x.is_done && x.due_date === today;
    const dateCls = overdue ? 'overdue' : '';
    const suffix = overdue ? ' ⚠' : (isToday ? ' ·今天' : '');
    const cat = state.categories.find(c => String(c.id) === String(x.category_id));
    const catHtml = cat
      ? '<span class="cat-tag"><span class="dot" style="background:' + esc(cat.color) + '"></span>' + esc(cat.name) + '</span>'
      : '<span class="cat-tag" style="opacity:.6">未分类</span>';
    const sync = x.sync_calendar ? '<span class="sync-badge">已同步</span>' : '<span class="sync-badge off">未同步</span>';
    const recur = x.is_recurring
      ? '<span class="recur-tag">🔁 ' + (x.recur_type === 'month' ? '每月' : '每周') + '</span>'
      : '';
    const shared = x.is_shared_to_me
      ? '<span class="shared-tag" title="' + esc(x.shared_from_name) + ' 指定同步给 ' + esc(x.shared_to_name) + '">' +
        esc(x.shared_from_name) + ' → 我</span>'
      : '';
    const actions = x.is_shared_to_me
      ? '<span class="notif-state">仅查看</span>'
      : '<div class="row-actions">' +
        '<button class="icon-btn" data-act="edit" data-id="' + x.id + '" title="编辑">✎</button>' +
        '<button class="icon-btn del" data-act="del" data-id="' + x.id + '" title="删除">🗑</button>' +
      '</div>';
    return '<tr class="' + (x.is_done ? 'done' : '') + '">' +
      '<td>' + (x.is_shared_to_me ? '<span class="check' + (x.is_done ? ' on' : '') + '" style="opacity:.5;cursor:default"></span>' :
        '<div class="check' + (x.is_done ? ' on' : '') + '" data-act="toggle" data-id="' + x.id + '"></div>') + '</td>' +
      '<td class="name"><span class="td-name">' + esc(x.name) + '</span>' + recur + shared + '</td>' +
      '<td>' + catHtml + '</td>' +
      '<td><span class="date-range">' + fmtShort(x.start_date) + '<span class="sep">→</span>' +
        '<span class="' + dateCls + '">' + fmtShort(x.due_date) + suffix + '</span></span></td>' +
      '<td>' + sync + '</td>' +
      '<td>' + actions + '</td>' +
    '</tr>';
  }).join('');
}

// ---------- 月历公共 ----------
function getMonday(d) {
  const day = d.getDay() || 7;
  const diff = d.getDate() - day + 1;
  return new Date(d.getFullYear(), d.getMonth(), diff);
}
function monthStart(y, m) { return getMonday(new Date(y, m, 1)); }

function updateCalTitle() {
  const t = $('#calTitle');
  if (state.calView === 'month') {
    t.innerHTML = state.calYear + '年 <span class="cur">' + (state.calMonth + 1) + '月</span>';
  } else {
    const ws = state.calWeekStart;
    const we = new Date(ws); we.setDate(we.getDate() + 6);
    t.innerHTML = fmtMD(dstr(ws)) + ' – ' + fmtMD(dstr(we));
  }
}

function renderCalendar() {
  const body = $('#calBody');
  const grid = $('#calGrid');
  if (!body) return;
  updateCalTitle();
  grid.classList.toggle('gantt', state.gantt);

  let start, days;
  if (state.calView === 'month') { start = monthStart(state.calYear, state.calMonth); days = 42; }
  else { start = state.calWeekStart; days = 7; }
  const today = todayStr();
  const cells = [];

  for (let i = 0; i < days; i++) {
    const d = new Date(start);
    d.setDate(d.getDate() + i);
    const ds = dstr(d);
    const isOther = state.calView === 'month' && d.getMonth() !== state.calMonth;
    const isToday = ds === today;
    const items = state.calItems.filter(it => ds >= it.start_date && ds <= it.due_date);
    let ganttBars = [];
    if (state.gantt) {
      items.forEach(it => ganttBars.push({ it, isFirst: ds === it.start_date, isLast: ds === it.due_date }));
    }
    cells.push({ ds, isOther, isToday, items, ganttBars, dayNum: d.getDate() });
  }

  let html = '';
  cells.forEach(cell => {
    html += '<div class="cal-cell' + (cell.isOther ? ' other' : '') + (cell.isToday ? ' today' : '') + '">';
    html += '<span class="daynum">' + cell.dayNum + '</span>';
    html += '<div class="cal-chips">';
    if (state.gantt && cell.ganttBars.length) {
      cell.ganttBars.forEach((g, gi) => {
        const it = g.it;
        const color = it.category_color || '#2d6cdf';
        let radius = '0';
        if (g.isFirst && g.isLast) radius = '5px';
        else if (g.isFirst) radius = '5px 0 0 5px';
        else if (g.isLast) radius = '0 5px 5px 0';
        const label = g.isFirst ? esc(it.creator_name) : '';
        html += '<div class="gantt-bar' + (it.is_done ? ' done' : '') + '" data-idx="' + it.id + '" ' +
          'style="background:' + color + ';border-radius:' + radius + ';top:' + (24 + gi * 17) + 'px" ' +
          'title="' + esc(it.name) + ' · ' + esc(it.creator_name) +
          (it.shared_from_name ? '（' + esc(it.shared_from_name) + ' 指定同步给 ' + esc(it.shared_to_name) + '）' : '') +
          ' (' + fmtShort(it.start_date) + ' – ' + fmtShort(it.due_date) + ')">' +
          '<span class="dot"></span><span class="lbl">' + label + '</span></div>';
      });
    } else {
      const MAX = state.calView === 'week' ? 8 : 4;
      cell.items.slice(0, MAX).forEach(it => {
        const dotCls = it.is_done ? 'green' : 'red';
        const avBg = avColor(it.creator_name);
        const whoChar = (it.creator_name || '？').charAt(0);
        html += '<div class="cal-chip' + (it.is_done ? ' done' : '') + '" data-idx="' + it.id + '">' +
          '<span class="dot ' + dotCls + '"></span>' +
          '<span class="av" style="background:' + avBg + '">' + esc(whoChar) + '</span>' +
          '<span class="txt">' +
          (it.category_name ? '<span class="cat">' + esc(it.category_name) + '</span>' : '') +
          '<span class="itemname">' + esc(it.name) + '</span>' +
          (it.shared_from_name
            ? '<span class="shared-tag" title="' + esc(it.shared_from_name) + ' 指定同步给 ' + esc(it.shared_to_name) + '">' +
              esc(it.shared_from_name) + ' → ' + esc(it.shared_to_name) + '</span>'
            : '') +
          '</span></div>';
      });
      if (cell.items.length > MAX) html += '<span class="cal-more">+' + (cell.items.length - MAX) + ' 更多</span>';
    }
    html += '</div></div>';
  });
  body.innerHTML = html;
  renderCalLegend();
}

function renderCalLegend() {
  const el = $('#calLegend');
  if (!el) return;
  const people = {};
  state.calItems.forEach(it => {
    if (it.creator_name && !people[it.creator_employee_id]) people[it.creator_employee_id] = it.creator_name;
  });
  const keys = Object.keys(people);
  if (!keys.length) { el.innerHTML = ''; el.style.display = 'none'; return; }
  el.style.display = 'flex';
  el.innerHTML = '<span class="lg-label">成员：</span>' + keys.map(k =>
    '<span class="lg-item">' + avHtml(people[k], 'lg-av') + esc(people[k]) + '</span>'
  ).join('');
}

function updateMyCalTitle() {
  const t = $('#mycalTitle');
  if (!t) return;
  if (state.mycalView === 'month') {
    t.innerHTML = state.mycalYear + '年 <span class="cur">' + (state.mycalMonth + 1) + '月</span>';
  } else {
    const ws = state.mycalWeekStart;
    const we = new Date(ws); we.setDate(we.getDate() + 6);
    t.innerHTML = fmtMD(dstr(ws)) + ' – ' + fmtMD(dstr(we));
  }
}

function renderMyCalendar() {
  const body = $('#mycalBody');
  const grid = $('#mycalGrid');
  if (!body) return;
  updateMyCalTitle();
  grid.classList.toggle('gantt', state.mycalGantt);

  let start, days;
  if (state.mycalView === 'month') { start = monthStart(state.mycalYear, state.mycalMonth); days = 42; }
  else { start = state.mycalWeekStart; days = 7; }
  const today = todayStr();
  const cells = [];
  for (let i = 0; i < days; i++) {
    const d = new Date(start);
    d.setDate(d.getDate() + i);
    const ds = dstr(d);
    const isOther = state.mycalView === 'month' && d.getMonth() !== state.mycalMonth;
    const isToday = ds === today;
    const items = state.mycalItems.filter(it => ds >= it.start_date && ds <= it.due_date);
    let ganttBars = [];
    if (state.mycalGantt) {
      items.forEach(it => ganttBars.push({ it, isFirst: ds === it.start_date, isLast: ds === it.due_date }));
    }
    cells.push({ ds, isOther, isToday, items, ganttBars, dayNum: d.getDate() });
  }

  let html = '';
  cells.forEach(cell => {
    html += '<div class="cal-cell' + (cell.isOther ? ' other' : '') + (cell.isToday ? ' today' : '') + '">';
    html += '<span class="daynum">' + cell.dayNum + '</span>';
    html += '<div class="cal-chips">';
    if (state.mycalGantt && cell.ganttBars.length) {
      cell.ganttBars.forEach((g, gi) => {
        const it = g.it;
        const color = it.category_color || '#2d6cdf';
        let radius = '0';
        if (g.isFirst && g.isLast) radius = '5px';
        else if (g.isFirst) radius = '5px 0 0 5px';
        else if (g.isLast) radius = '0 5px 5px 0';
        const label = g.isFirst ? (it.category_name || '') + ' ' + esc(it.name) : '';
        html += '<div class="gantt-bar' + (it.is_done ? ' done' : '') + '" data-idx="' + it.id + '" ' +
          'style="background:' + color + ';border-radius:' + radius + ';top:' + (24 + gi * 17) + 'px" ' +
          'title="' + esc(it.name) + ' (' + fmtShort(it.start_date) + ' – ' + fmtShort(it.due_date) + ')">' +
          '<span class="dot"></span><span class="lbl">' + label + '</span></div>';
      });
    } else {
      const MAX = state.mycalView === 'week' ? 8 : 5;
      cell.items.slice(0, MAX).forEach(it => {
        const dotCls = it.is_done ? 'green' : 'red';
        html += '<div class="cal-chip' + (it.is_done ? ' done' : '') + '" data-idx="' + it.id + '">' +
          '<span class="dot ' + dotCls + '"></span>' +
          '<span class="txt"><span class="itemname">' + esc(it.name) + '</span>' +
          (it.category_name ? ' <span class="cat">' + esc(it.category_name) + '</span>' : '') +
          (it.is_shared_to_me
            ? '<span class="shared-tag" title="' + esc(it.shared_from_name) + ' 指定同步给 ' + esc(it.shared_to_name) + '">' +
              esc(it.shared_from_name) + ' → 我</span>'
            : '') +
          '</span></div>';
      });
      if (cell.items.length > MAX) html += '<span class="cal-more">+' + (cell.items.length - MAX) + ' 更多</span>';
    }
    html += '</div></div>';
  });
  body.innerHTML = html;
}

function mycalNav(dir) {
  if (state.mycalView === 'month') {
    let m = state.mycalMonth + dir, y = state.mycalYear;
    if (m < 0) { m = 11; y--; }
    if (m > 11) { m = 0; y++; }
    state.mycalMonth = m; state.mycalYear = y;
  } else {
    state.mycalWeekStart.setDate(state.mycalWeekStart.getDate() + dir * 7);
  }
  renderMyCalendar();
}
function mycalGoToday() {
  const now = new Date();
  state.mycalYear = now.getFullYear();
  state.mycalMonth = now.getMonth();
  state.mycalWeekStart = getMonday(now);
  renderMyCalendar();
}

// ---------- 待办弹窗与写入 ----------
function openTodoModal(todo) {
  const f = $('#todoForm');
  f.reset();
  $('#todoModalTitle').textContent = todo ? '编辑待办' : '新建待办';
  renderCatSelect();
  renderShareTargets();
  if (todo) {
    fSet(f, 'id', todo.id);
    fSet(f, 'name', todo.name);
    fSet(f, 'start_date', todo.start_date);
    fSet(f, 'due_date', todo.due_date);
    fSet(f, 'recur_type', todo.recur_type || '');
    fSetChecked(f, 'sync_calendar', !!todo.sync_calendar);
    renderCatSelect(todo.category_id || '');
  } else {
    fSet(f, 'id', '');
    fSet(f, 'start_date', todayStr());
    fSet(f, 'due_date', todayStr());
    fSet(f, 'recur_type', '');
  }
  syncShareUi();
  $('#todoModal').style.display = 'flex';
  const nameEl = fEl(f, 'name');
  if (nameEl) setTimeout(() => nameEl.focus(), 50);
}
function closeTodoModal() { $('#todoModal').style.display = 'none'; }

async function submitTodo(e) {
  e.preventDefault();
  const f = $('#todoForm');
  const id = fVal(f, 'id');
  const name = fVal(f, 'name').trim();
  const catVal = fVal(f, 'category_id');
  const categoryId = catVal ? Number(catVal) : null;
  const start_date = fVal(f, 'start_date');
  const due_date = fVal(f, 'due_date');
  const recur_type = fVal(f, 'recur_type');
  const sync_calendar = fChecked(f, 'sync_calendar');
  const shareTo = !id ? fVal(f, 'share_to') : '';
  if (!name) { toast('请填写待办名称', 'err'); return; }
  if (!due_date) { toast('请选择截止日期', 'err'); return; }
  if (start_date > due_date) { toast('开始日期不能晚于截止日期', 'err'); return; }
  if (shareTo && !sync_calendar) { toast('指定同步给同事时必须先勾选「同步到部门月历」', 'err'); return; }
  if (shareTo && shareTo === state.userId) { toast('不能指定同步给自己', 'err'); return; }

  const cat = state.categories.find(c => String(c.id) === String(categoryId));
  const common = {
    name,
    category_id: categoryId,
    category_name: cat ? cat.name : null,
    category_color: cat ? cat.color : null,
    start_date, due_date,
    sync_calendar,
    is_recurring: !!recur_type,
    recur_type: recur_type || '',
  };

  if (id) {
    common.updated_at = new Date().toISOString();
    const affected = await safeDb(
      () => cloud.database.from('todos').update(common).eq('id', Number(id)).select(),
      '保存失败'
    );
    if (!affected) return;
    if (!affected.length) { toast('待办不存在或不属于你', 'err'); return; }
    toast('已更新', 'ok');
  } else {
    const row = Object.assign({}, common, { is_done: false, owner_name: state.userName });
    const created = await safeDb(() => cloud.database.from('todos').insert(row).select(), '保存失败');
    if (!created) return;
    if (!created.length) { toast('创建失败，请检查权限', 'err'); return; }
    const newTodo = created[0];

    if (sync_calendar) {
      const sent = await safeDb(
        () => cloud.database.from('notifications').insert({
          type: 'dept_new',
          todo_id: Number(newTodo.id),
          todo_name: name,
          actor_id: state.userId,
          actor_name: state.userName,
          target_id: null,
          status: 'pending',
        }).select(),
        '部门同步提醒发送失败', true
      );
      if (!sent) toast('待办已创建，但部门提醒发送失败，请刷新通知中心', 'err');
    }

    if (shareTo) {
      const target = state.registeredUsers.find(u => u.owner_id === shareTo);
      const targetName = target && target.owner_name ? target.owner_name : '';
      const sh = await safeDb(
        () => cloud.database.from('todo_shares').insert({
          todo_id: Number(newTodo.id),
          from_id: state.userId,
          from_name: state.userName,
          to_id: shareTo,
          to_name: targetName,
          status: 'pending',
        }).select(),
        '指定同步创建失败', true
      );
      if (sh && sh.length) {
        const notified = await safeDb(
          () => cloud.database.from('notifications').insert({
            type: 'share_request',
            todo_id: Number(newTodo.id),
            todo_name: name,
            actor_id: state.userId,
            actor_name: state.userName,
            target_id: shareTo,
            target_name: targetName,
            status: 'pending',
          }).select(),
          '同步提醒发送失败', true
        );
        if (!notified) toast('同步关系已建立，但提醒发送失败', 'err');
      } else {
        toast('指定同步创建失败，请刷新后重试', 'err');
      }
    }
    toast('已创建' + (sync_calendar ? '，部门同事将收到提醒' : ''), 'ok');
  }
  closeTodoModal();
  await refreshAll();
}

async function toggleTodo(id) {
  const t = state.todos.find(x => String(x.id) === String(id));
  if (!t) return;
  const newDone = !t.is_done;
  const affected = await safeDb(
    () => cloud.database.from('todos')
      .update({ is_done: newDone, updated_at: new Date().toISOString() })
      .eq('id', Number(id)).select(),
    '操作失败'
  );
  if (!affected) return;
  if (!affected.length) { toast('无权修改该待办', 'err'); return; }

  let nextDue = null;
  if (newDone && t.is_recurring && t.recur_type) {
    const newStart = rollPeriod(t.start_date || t.due_date, t.recur_type);
    const newDue = rollPeriod(t.due_date, t.recur_type);
    const nextRow = {
      name: t.name,
      category_id: t.category_id || null,
      category_name: t.category_name || null,
      category_color: t.category_color || null,
      start_date: newStart,
      due_date: newDue,
      is_done: false,
      sync_calendar: !!t.sync_calendar,
      is_recurring: true,
      recur_type: t.recur_type,
      owner_name: state.userName,
    };
    const created = await safeDb(() => cloud.database.from('todos').insert(nextRow).select(), '生成下一轮失败');
    if (created && created.length) nextDue = newDue;
  }
  toast(nextDue ? ('已完成，已自动生成下一轮（' + fmtShort(nextDue) + ' 截止）')
               : (newDone ? '已完成' : '已恢复为未完成'), 'ok');
  await refreshAll();
}

async function deleteTodo(id) {
  const removed = await safeDb(
    () => cloud.database.from('todos').delete().eq('id', Number(id)).select(),
    '删除失败'
  );
  if (!removed) return;
  if (!removed.length) { toast('待办不存在或不属于你', 'err'); return; }
  // 同步清理本人发起的通知与同步关系，避免通知中心残留失效条目
  await safeDb(
    () => cloud.database.from('notifications').delete().eq('todo_id', Number(id)).eq('actor_id', state.userId).select(),
    '清理通知失败', true
  );
  await safeDb(
    () => cloud.database.from('todo_shares').delete().eq('todo_id', Number(id)).eq('from_id', state.userId).select(),
    '清理同步关系失败', true
  );
  toast('已删除', 'ok');
  await refreshAll();
}

// ---------- 分类管理 ----------
function catItemHtml(c) {
  const preset = c.is_preset ? '<span class="preset-tag">预设</span>' : '';
  return '<div class="cat-item" data-cid="' + c.id + '">' +
    '<input type="color" class="cat-edit-color" value="' + esc(c.color) + '" data-colorpick="' + c.id + '" title="点击修改颜色">' +
    '<span class="nm" data-catname="' + c.id + '" title="点击修改名称">' + esc(c.name) + '</span>' +
    preset +
    '<button class="icon-btn del" data-catdel="' + c.id + '" title="删除">🗑</button>' +
    '</div>';
}
function renderCatList() {
  const list = $('#catList');
  if (list) list.innerHTML = state.categories.map(catItemHtml).join('');
}
function renderSettingsCats() {
  const list = $('#catListSettings');
  if (!list) return;
  list.innerHTML = state.categories.map(catItemHtml).join('');
  const su = $('#settingsUser');
  if (su) su.textContent = state.userName + '（' + shortUid() + '）';
}

async function addCategory(nameSel, colorSel) {
  const nameInput = $(nameSel), colorInput = $(colorSel);
  const name = (nameInput && nameInput.value || '').trim();
  if (!name) { toast('请输入分类名', 'err'); return; }
  const color = (colorInput && colorInput.value) || '#2d6cdf';
  const created = await safeDb(
    () => cloud.database.from('categories').insert({
      name, color, is_preset: false,
      sort_order: state.categories.length + 1,
      owner_name: state.userName,
    }).select(),
    '添加失败'
  );
  if (!created) return;
  if (nameInput) nameInput.value = '';
  toast('已添加', 'ok');
  await loadCategories();
  renderCatList();
  if ($('#view-settings').classList.contains('on')) renderSettingsCats();
}

async function syncCategorySnapshot(catId, name, color) {
  await safeDb(
    () => cloud.database.from('todos')
      .update({ category_name: name, category_color: color })
      .eq('category_id', Number(catId)).select(),
    '同步分类快照失败'
  );
}

async function renameCategory(id) {
  const c = state.categories.find(x => String(x.id) === String(id));
  if (!c) return;
  const name = prompt('修改分类名称', c.name);
  if (name === null) return;
  const nv = name.trim();
  if (!nv) { toast('名称不能为空', 'err'); return; }
  const affected = await safeDb(
    () => cloud.database.from('categories').update({ name: nv }).eq('id', Number(id)).select(),
    '修改失败'
  );
  if (!affected) return;
  if (!affected.length) { toast('分类不存在或不属于你', 'err'); return; }
  await syncCategorySnapshot(id, nv, c.color);
  toast('已修改', 'ok');
  await loadCategories();
  renderCatList();
  if ($('#view-settings').classList.contains('on')) renderSettingsCats();
}

async function recolorCategory(id, color) {
  const c = state.categories.find(x => String(x.id) === String(id));
  if (!c) return;
  const affected = await safeDb(
    () => cloud.database.from('categories').update({ color }).eq('id', Number(id)).select(),
    '修改颜色失败'
  );
  if (!affected) return;
  if (!affected.length) { toast('分类不存在或不属于你', 'err'); return; }
  await syncCategorySnapshot(id, c.name, color);
  renderCatList();
  if ($('#view-settings').classList.contains('on')) renderSettingsCats();
}

async function deleteCategory(id) {
  if (!confirm('删除该分类后，其下待办将变为"未分类"，确定删除？')) return;
  await safeDb(
    () => cloud.database.from('todos')
      .update({ category_id: null, category_name: null, category_color: null })
      .eq('category_id', Number(id)).select(),
    '解除分类关联失败'
  );
  const removed = await safeDb(
    () => cloud.database.from('categories').delete().eq('id', Number(id)).select(),
    '删除失败'
  );
  if (!removed) return;
  if (!removed.length) { toast('分类不存在或不属于你', 'err'); return; }
  toast('已删除', 'ok');
  await loadCategories();
  await loadTodos();
  renderCatList();
  if ($('#view-settings').classList.contains('on')) renderSettingsCats();
}

function bindCatListEvents(root) {
  root.addEventListener('click', e => {
    const del = e.target.closest('[data-catdel]');
    if (del) { deleteCategory(del.dataset.catdel); return; }
    const nm = e.target.closest('[data-catname]');
    if (nm) renameCategory(nm.dataset.catname);
  });
  root.addEventListener('change', e => {
    const cp = e.target.closest('[data-colorpick]');
    if (cp) recolorCategory(cp.dataset.colorpick, cp.value);
  });
}

// ---------- 详情弹窗 ----------
function canMarkDone(it) {
  if (!it) return false;
  if (String(it.creator_id || it.owner_id || '') === state.userId) return true;
  return String(it.shared_to_id || '') === state.userId;
}

function setDetailDoneBtn(it) {
  const btn = $('#detailDoneBtn');
  if (!btn) return;
  btn.style.display = (canMarkDone(it) && !it.is_done) ? '' : 'none';
}

function openDetailModal(itemId) {
  const it = state.calItems.find(x => String(x.id) === String(itemId));
  if (!it) return;
  const body = $('#detailBody');
  const statusHtml = it.is_done ? '<span class="dstatus done">✓ 已完成</span>' : '<span class="dstatus pending">未完成</span>';
  const recurHtml = it.is_recurring
    ? ' <span class="recur-tag" style="margin-left:0">🔁 ' + (it.recur_type === 'month' ? '每月' : '每周') + '</span>' : '';
  body.innerHTML =
    '<div class="detail-head">' +
      '<div class="dav" style="background:' + avColor(it.creator_name) + '">' + esc((it.creator_name || '？').charAt(0)) + '</div>' +
      '<div class="dt"><div class="dn">' + esc(it.name) + '</div>' +
      '<div class="dwho">' + esc(it.creator_name) + ' <span style="color:var(--doc-fg-sub)">· ' + esc(shortUidFor(it.creator_id)) + '</span></div></div>' +
    '</div>' +
    '<div class="detail-body">' +
      '<div class="drow"><span class="k">分类</span><span class="v">' +
        (it.category_name ? '<span class="cat-tag"><span class="dot" style="background:' + esc(it.category_color || '#8a94a3') + '"></span>' + esc(it.category_name) + '</span>' : '未分类') +
        recurHtml + '</span></div>' +
      '<div class="drow"><span class="k">开始日期</span><span class="v">' + fmtMD(it.start_date) + '</span></div>' +
      '<div class="drow"><span class="k">截止日期</span><span class="v">' + fmtMD(it.due_date) + '</span></div>' +
      '<div class="drow"><span class="k">状态</span>' + statusHtml + '</div>' +
      (it.shared_from_name
        ? '<div class="drow"><span class="k">同步关系</span><span class="v"><span class="shared-tag">' +
          esc(it.shared_from_name) + ' 指定同步给 ' + esc(it.shared_to_name) + '</span></span></div>'
        : '') +
      '<div class="drow"><span class="k">已知晓</span><span class="v">' +
        state.todoAcks.filter(a => String(a.todo_id) === String(it.id)).length + ' 人已回复</span></div>' +
    '</div>' +
    (it.creator_id === state.userId ? '' : '<p class="dread-only">这是其他同事同步的待办，仅供查看</p>');
  state.currentDetail = { kind: 'dept', id: itemId };
  setDetailDoneBtn(it);
  $('#detailModal').style.display = 'flex';
}
function shortUidFor(id) {
  const s = String(id || '');
  return s.length > 10 ? s.slice(0, 8) + '…' : s;
}

function openMyDetailModal(itemId) {
  const it = state.mycalItems.find(x => String(x.id) === String(itemId));
  if (!it) return;
  const body = $('#detailBody');
  const statusHtml = it.is_done ? '<span class="dstatus done">✓ 已完成</span>' : '<span class="dstatus pending">未完成</span>';
  const recurHtml = it.is_recurring
    ? ' <span class="recur-tag" style="margin-left:0">🔁 ' + (it.recur_type === 'month' ? '每月' : '每周') + '</span>' : '';
  body.innerHTML =
    '<div class="detail-body">' +
      '<div class="drow"><span class="k">待办</span><span class="v">' + esc(it.name) + '</span></div>' +
      '<div class="drow"><span class="k">分类</span><span class="v">' +
        (it.category_name ? '<span class="cat-tag"><span class="dot" style="background:' + esc(it.category_color || '#8a94a3') + '"></span>' + esc(it.category_name) + '</span>' : '未分类') +
        recurHtml + '</span></div>' +
      '<div class="drow"><span class="k">开始日期</span><span class="v">' + fmtMD(it.start_date) + '</span></div>' +
      '<div class="drow"><span class="k">截止日期</span><span class="v">' + fmtMD(it.due_date) + '</span></div>' +
      '<div class="drow"><span class="k">状态</span>' + statusHtml + '</div>' +
      (it.is_shared_to_me
        ? '<div class="drow"><span class="k">同步关系</span><span class="v"><span class="shared-tag">' +
          esc(it.shared_from_name) + ' 指定同步给 ' + esc(it.shared_to_name) + '</span></span></div>'
        : '') +
    '</div>';
  state.currentDetail = { kind: 'my', id: itemId };
  setDetailDoneBtn(it);
  $('#detailModal').style.display = 'flex';
}
function closeDetailModal() {
  $('#detailModal').style.display = 'none';
  state.currentDetail = null;
}

async function markTodoDone() {
  const det = state.currentDetail;
  if (!det) return;
  const id = det.id;
  const affected = await safeDb(
    () => cloud.database.from('todos')
      .update({ is_done: true, updated_at: new Date().toISOString() })
      .eq('id', Number(id)).select(),
    '标记完成失败'
  );
  if (!affected) return;
  if (!affected.length) { toast('无权修改该待办', 'err'); return; }
  await safeDb(
    () => cloud.database.rpc('notify_todo_done', { p_todo_id: Number(id) }),
    '完成提醒发送失败', true
  );
  toast('已标记完成，相关同事会收到提示', 'ok');
  await refreshAll();
  if (det.kind === 'dept') openDetailModal(id);
  else openMyDetailModal(id);
}

// ---------- 清空本人数据（云上账号不做应用内注销）----------
async function clearMyData() {
  if (!confirm('确定清空你名下的全部待办、分类和激活记录吗？')) return;
  if (!confirm('再次确认：这些数据将被永久删除，无法恢复。其他同事的数据不受影响。')) return;
  const a = await safeDb(() => cloud.database.from('todos').delete().eq('owner_id', state.userId).select(), '清空待办失败');
  const b = await safeDb(() => cloud.database.from('categories').delete().eq('owner_id', state.userId).select(), '清空分类失败');
  const c = await safeDb(() => cloud.database.from('activations').delete().eq('owner_id', state.userId).select(), '清除激活记录失败');
  if (a && b && c) {
    toast('已清空', 'ok');
    setTimeout(() => location.reload(), 700);
  }
}

function bindSettings() {
  $$('#themeGrid .theme-opt').forEach(o => o.addEventListener('click', () => {
    const t = o.dataset.theme;
    localStorage.setItem('todo_theme', t);
    applyTheme(t);
    markThemeUI(t);
  }));
  const addBtn2 = $('#btnAddCat2');
  if (addBtn2) addBtn2.addEventListener('click', () => addCategory('#newCatName2', '#newCatColor2'));
  const list = $('#catListSettings');
  if (list) bindCatListEvents(list);
  const clearBtn = $('#btnClearData');
  if (clearBtn) clearBtn.addEventListener('click', clearMyData);
  const syncBtn = $('#btnSyncGlobalCats');
  if (syncBtn) syncBtn.addEventListener('click', syncGlobalCats);
  renderSettingsCats();
}

// ---------- 超级管理员 ----------
async function loadAdminData() {
  const invites = await safeDb(
    () => cloud.database.from('invite_codes').select('code_hash, note').order('note', { ascending: true }).limit(500),
    '邀请码加载失败'
  );
  const users = await safeDb(
    () => cloud.database.from('activations').select('owner_id, owner_name, activated_at, is_super_admin').order('activated_at', { ascending: true }).limit(500),
    '用户列表加载失败'
  );
  const disabled = await safeDb(
    () => cloud.database.from('disabled_users').select('owner_id, reason, disabled_at').limit(500),
    '禁用名单加载失败'
  );
  const globals = await safeDb(
    () => cloud.database.from('global_categories').select('*').order('sort_order', { ascending: true }),
    '全局分类加载失败'
  );
  if (invites) state.adminInvites = invites;
  if (users) state.adminUsers = users;
  if (disabled) state.adminDisabled = disabled;
  if (globals) state.adminGlobalCats = globals;
  renderAdminInvites();
  renderAdminUsers();
  renderAdminGlobalCats();
  const cnt = $('#adminUserCount');
  if (cnt) cnt.textContent = String(state.adminUsers.length);
}

function renderAdminInvites() {
  const el = $('#adminInviteList');
  if (!el) return;
  if (!state.adminInvites.length) { el.innerHTML = '<div class="admin-empty">暂无邀请码</div>'; return; }
  el.innerHTML = state.adminInvites.map(i =>
    '<div class="admin-row"><div class="who"><div><b>' + esc(i.note || '未备注') + '</b>' +
    '<small class="mono">' + esc(String(i.code_hash || '').slice(0, 16)) + '…</small></div></div>' +
    '<button class="btn btn-ghost btn-sm" data-invitedel="' + esc(i.code_hash) + '" type="button">删除</button></div>'
  ).join('');
}

function renderAdminUsers() {
  const el = $('#adminUserList');
  if (!el) return;
  const disMap = {};
  state.adminDisabled.forEach(d => { disMap[d.owner_id] = d; });
  if (!state.adminUsers.length) { el.innerHTML = '<div class="admin-empty">暂无用户</div>'; return; }
  el.innerHTML = state.adminUsers.map(u => {
    const d = disMap[u.owner_id];
    const badge = u.is_super_admin ? '<span class="badge-admin">超级管理员</span>'
      : (d ? '<span class="badge-disabled">已禁用</span>' : '<span class="badge-normal">正常</span>');
    const self = u.owner_id === state.userId;
    const btn = self
      ? '<span style="font-size:11px;color:var(--doc-fg-sub)">当前账号</span>'
      : (d
        ? '<button class="btn btn-ghost btn-sm" data-userenable="' + esc(u.owner_id) + '" type="button">解禁</button>'
        : '<button class="btn btn-ghost btn-sm" data-userdisable="' + esc(u.owner_id) + '" type="button">禁用</button>');
    const date = String(u.activated_at || '').slice(0, 16).replace('T', ' ');
    const reason = d && d.reason ? ' · 禁用原因：' + esc(d.reason) : '';
    return '<div class="admin-row"><div class="who">' + avHtml(u.owner_name || '用', 'lg-av') +
      '<div><b>' + esc(u.owner_name || '未填写昵称') + '</b> ' + badge +
      '<small class="mono">' + esc(u.owner_id) + ' · ' + esc(date) + reason + '</small></div></div>' + btn + '</div>';
  }).join('');
}

function renderAdminGlobalCats() {
  const el = $('#adminGlobalCatList');
  if (!el) return;
  if (!state.adminGlobalCats.length) { el.innerHTML = '<div class="admin-empty">暂无全局分类</div>'; return; }
  el.innerHTML = state.adminGlobalCats.map(c =>
    '<div class="admin-row">' +
    '<input type="color" class="cat-edit-color" value="' + esc(c.color) + '" data-gcolor="' + c.id + '" title="修改颜色" />' +
    '<div class="who"><span class="nm" data-gname="' + c.id + '" title="点击改名">' + esc(c.name) + '</span></div>' +
    '<button class="btn btn-ghost btn-sm" data-gdel="' + c.id + '" type="button">删除</button></div>'
  ).join('');
}

async function addInviteCode() {
  const codeEl = $('#newInviteCode'), noteEl = $('#newInviteNote');
  const code = (codeEl && codeEl.value || '').trim();
  if (!code) { toast('请输入邀请码', 'err'); return; }
  const note = (noteEl && noteEl.value || '').trim();
  const hash = await sha256Hex(code);
  const created = await safeDb(
    () => cloud.database.from('invite_codes').insert({ code_hash: hash, note: note || '管理员添加' }).select(),
    '添加失败'
  );
  if (!created) return;
  if (!created.length) { toast('添加失败：无权限或该邀请码已存在', 'err'); return; }
  if (codeEl) codeEl.value = '';
  if (noteEl) noteEl.value = '';
  toast('邀请码已添加', 'ok');
  await loadAdminData();
}

async function deleteInviteCode(hash) {
  if (!confirm('删除后该邀请码立即失效，确定删除？')) return;
  const removed = await safeDb(
    () => cloud.database.from('invite_codes').delete().eq('code_hash', hash).select(),
    '删除失败'
  );
  if (!removed) return;
  if (!removed.length) { toast('删除失败：无权限', 'err'); return; }
  toast('已删除', 'ok');
  await loadAdminData();
}

async function disableUser(ownerId) {
  if (ownerId === state.userId) { toast('不能禁用自己', 'err'); return; }
  const reason = prompt('禁用原因（会展示给该用户）', '请联系管理员');
  if (reason === null) return;
  const created = await safeDb(
    () => cloud.database.from('disabled_users').insert({ owner_id: ownerId, reason: reason.trim() || '管理员禁用' }).select(),
    '禁用失败'
  );
  if (!created) return;
  if (!created.length) { toast('禁用失败：无权限或该用户已被禁用', 'err'); return; }
  toast('已禁用', 'ok');
  await loadAdminData();
}

async function enableUser(ownerId) {
  const removed = await safeDb(
    () => cloud.database.from('disabled_users').delete().eq('owner_id', ownerId).select(),
    '解禁失败'
  );
  if (!removed) return;
  if (!removed.length) { toast('解禁失败：无权限', 'err'); return; }
  toast('已解禁', 'ok');
  await loadAdminData();
}

async function addGlobalCat() {
  const nameEl = $('#newGlobalCatName'), colorEl = $('#newGlobalCatColor');
  const name = (nameEl && nameEl.value || '').trim();
  if (!name) { toast('请输入分类名', 'err'); return; }
  const color = (colorEl && colorEl.value) || '#2d6cdf';
  const created = await safeDb(
    () => cloud.database.from('global_categories').insert({ name, color, sort_order: state.adminGlobalCats.length + 1 }).select(),
    '添加失败'
  );
  if (!created) return;
  if (!created.length) { toast('添加失败：无权限', 'err'); return; }
  if (nameEl) nameEl.value = '';
  toast('已添加', 'ok');
  await loadAdminData();
}

async function renameGlobalCat(id) {
  const c = state.adminGlobalCats.find(x => String(x.id) === String(id));
  if (!c) return;
  const name = prompt('修改全局分类名称', c.name);
  if (name === null) return;
  const nv = name.trim();
  if (!nv) { toast('名称不能为空', 'err'); return; }
  const affected = await safeDb(
    () => cloud.database.from('global_categories').update({ name: nv }).eq('id', Number(id)).select(),
    '修改失败'
  );
  if (!affected) return;
  if (!affected.length) { toast('修改失败：无权限', 'err'); return; }
  toast('已修改', 'ok');
  await loadAdminData();
}

async function recolorGlobalCat(id, color) {
  const affected = await safeDb(
    () => cloud.database.from('global_categories').update({ color }).eq('id', Number(id)).select(),
    '修改颜色失败'
  );
  if (!affected) return;
  if (!affected.length) { toast('修改失败：无权限', 'err'); return; }
  await loadAdminData();
}

async function deleteGlobalCat(id) {
  if (!confirm('删除后新用户将不再自动获得该分类，确定删除？')) return;
  const removed = await safeDb(
    () => cloud.database.from('global_categories').delete().eq('id', Number(id)).select(),
    '删除失败'
  );
  if (!removed) return;
  if (!removed.length) { toast('删除失败：无权限', 'err'); return; }
  toast('已删除', 'ok');
  await loadAdminData();
}

async function syncGlobalCats() {
  const globals = await safeDb(
    () => cloud.database.from('global_categories').select('*').order('sort_order', { ascending: true }),
    '读取全局分类失败'
  );
  if (!globals) return;
  const existing = new Set(state.categories.map(c => c.name));
  const missing = globals.filter(g => !existing.has(g.name));
  if (!missing.length) { toast('已是最新', 'ok'); return; }
  const rows = missing.map((g, i) => ({
    name: g.name, color: g.color, is_preset: true,
    sort_order: state.categories.length + i + 1, owner_name: state.userName,
  }));
  const created = await safeDb(() => cloud.database.from('categories').insert(rows).select(), '同步失败');
  if (!created) return;
  toast('已同步 ' + created.length + ' 个分类', 'ok');
  await loadCategories();
  renderCatList();
  renderSettingsCats();
}

function bindAdminEvents() {
  const addInv = $('#btnAddInvite');
  if (addInv) addInv.addEventListener('click', addInviteCode);
  const addGC = $('#btnAddGlobalCat');
  if (addGC) addGC.addEventListener('click', addGlobalCat);

  const invList = $('#adminInviteList');
  if (invList) invList.addEventListener('click', e => {
    const b = e.target.closest('[data-invitedel]');
    if (b) deleteInviteCode(b.dataset.invitedel);
  });

  const userList = $('#adminUserList');
  if (userList) userList.addEventListener('click', e => {
    const d = e.target.closest('[data-userdisable]');
    if (d) { disableUser(d.dataset.userdisable); return; }
    const en = e.target.closest('[data-userenable]');
    if (en) enableUser(en.dataset.userenable);
  });

  const gcList = $('#adminGlobalCatList');
  if (gcList) {
    gcList.addEventListener('click', e => {
      const del = e.target.closest('[data-gdel]');
      if (del) { deleteGlobalCat(del.dataset.gdel); return; }
      const nm = e.target.closest('[data-gname]');
      if (nm) renameGlobalCat(nm.dataset.gname);
    });
    gcList.addEventListener('change', e => {
      const cp = e.target.closest('[data-gcolor]');
      if (cp) recolorGlobalCat(cp.dataset.gcolor, cp.value);
    });
  }
}

// ---------- 视图切换与月历导航 ----------
function switchView(name) {
  $$('.view').forEach(v => v.classList.remove('on'));
  $('#view-' + name).classList.add('on');
  $$('.tab-btn').forEach(b => b.classList.toggle('on', b.dataset.view === name));
  if (name === 'calendar') loadCalendar();
  if (name === 'mycal') loadMyCalendar();
  if (name === 'settings') renderSettingsCats();
  if (name === 'admin') {
    if (!state.isSuperAdmin) { toast('无权访问管理页面', 'err'); switchView('todo'); return; }
    loadAdminData();
  }
}
function calNav(dir) {
  if (state.calView === 'month') {
    let m = state.calMonth + dir, y = state.calYear;
    if (m < 0) { m = 11; y--; }
    if (m > 11) { m = 0; y++; }
    state.calMonth = m; state.calYear = y;
  } else {
    state.calWeekStart.setDate(state.calWeekStart.getDate() + dir * 7);
  }
  renderCalendar();
}
function calGoToday() {
  const now = new Date();
  state.calYear = now.getFullYear();
  state.calMonth = now.getMonth();
  state.calWeekStart = getMonday(now);
  renderCalendar();
}

// ---------- 导出 CSV（浏览器端生成，数据来自当前筛选）----------
function exportCsv() {
  let list = state.todos.slice();
  if (state.filterCat !== '') {
    const c = state.categories.find(x => String(x.id) === String(state.filterCat));
    if (c) list = list.filter(x => String(x.category_id) === String(c.id));
  }
  if (state.filterStatus === 'pending') list = list.filter(x => !x.is_done);
  else if (state.filterStatus === 'done') list = list.filter(x => x.is_done);

  const rows = [['待办名称', '分类', '开始日期', '截止日期', '状态', '同步月历', '创建时间']];
  list.forEach(x => rows.push([
    x.name, x.category_name || '', x.start_date, x.due_date,
    x.is_done ? '已完成' : '未完成',
    x.sync_calendar ? '是' : '否',
    (x.created_at || '').slice(0, 19).replace('T', ' '),
  ]));
  const csv = '\ufeff' + rows.map(r =>
    r.map(v => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"').join(',')
  ).join('\r\n');
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = 'team_todos_' + todayStr() + '.csv';
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

// ---------- 事件绑定（只在进入主应用后绑定一次）----------
function bindEvents() {
  if (eventsBound) return;
  eventsBound = true;

  $$('.tab-btn').forEach(b => b.addEventListener('click', e => { e.preventDefault(); switchView(b.dataset.view); }));

  $('#filterRow').addEventListener('click', e => {
    const btn = e.target.closest('[data-cat]');
    if (!btn) return;
    state.filterCat = btn.dataset.cat;
    renderFilterPills();
    renderTodoTable();
  });

  $('#statusSeg').addEventListener('click', e => {
    const btn = e.target.closest('[data-status]');
    if (!btn) return;
    state.filterStatus = btn.dataset.status;
    $$('#statusSeg [data-status]').forEach(b => b.classList.toggle('on', b === btn));
    renderTodoTable();
  });

  $('#addTodoBtn').addEventListener('click', () => openTodoModal(null));
  $('#exportBtn').addEventListener('click', exportCsv);
  $('#btnManageCats').addEventListener('click', () => { openCatModal(); });

  $('#todoBody').addEventListener('click', e => {
    const t = e.target.closest('[data-act]');
    if (!t) return;
    const id = t.dataset.id, act = t.dataset.act;
    if (act === 'toggle') toggleTodo(id);
    else if (act === 'edit') {
      const todo = state.todos.find(x => String(x.id) === String(id));
      if (todo) openTodoModal(todo);
    } else if (act === 'del') {
      const todo = state.todos.find(x => String(x.id) === String(id));
      if (todo && confirm('确定删除「' + todo.name + '」？')) deleteTodo(id);
    }
  });

  $('#todoModalClose').addEventListener('click', closeTodoModal);
  $('#todoCancelBtn').addEventListener('click', closeTodoModal);
  $('#todoForm').addEventListener('submit', submitTodo);
  $('#todoModal').addEventListener('click', e => { if (e.target.id === 'todoModal') closeTodoModal(); });
  const todoForm = $('#todoForm');
  const shareSel = fEl(todoForm, 'share_to');
  const syncChk = fEl(todoForm, 'sync_calendar');
  if (shareSel) shareSel.addEventListener('change', () => { if (shareSel.value && syncChk) syncChk.checked = true; });
  if (syncChk) syncChk.addEventListener('change', () => { if (!syncChk.checked && shareSel) shareSel.value = ''; });

  // 通知中心
  $('#notifBtn').addEventListener('click', toggleNotifications);
  $('#notifRefreshBtn').addEventListener('click', () => loadNotifications());
  $('#notifList').addEventListener('click', e => {
    const ack = e.target.closest('[data-ack]');
    if (ack) {
      const n = state.notifications.find(x => String(x.id) === String(ack.dataset.ack));
      if (n) acknowledgeDepartmentTodo(n);
      return;
    }
    const resp = e.target.closest('[data-share]');
    if (resp) {
      const n = state.notifications.find(x => String(x.id) === String(resp.dataset.nid));
      if (n) respondShare(n, resp.dataset.share === 'accept');
      return;
    }
    const item = e.target.closest('[data-notif]');
    if (item) markNotificationRead(item.dataset.notif);
  });
  document.addEventListener('click', e => {
    if (state.notifOpen && !e.target.closest('#notifWrap')) {
      state.notifOpen = false;
      const p = $('#notifPanel');
      if (p) p.style.display = 'none';
    }
  });

  function openCatModal() { renderCatList(); $('#catModal').style.display = 'flex'; }
  function closeCatModal() { $('#catModal').style.display = 'none'; }
  $('#catModalClose').addEventListener('click', closeCatModal);
  $('#catCancelBtn').addEventListener('click', closeCatModal);
  $('#btnAddCat').addEventListener('click', () => addCategory('#newCatName', '#newCatColor'));
  $('#newCatName').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); addCategory('#newCatName', '#newCatColor'); } });
  bindCatListEvents($('#catList'));
  $('#catModal').addEventListener('click', e => { if (e.target.id === 'catModal') closeCatModal(); });

  $('#remindClose').addEventListener('click', () => $('#remindBar').classList.remove('on'));

  $('#calPrev').addEventListener('click', () => calNav(-1));
  $('#calNext').addEventListener('click', () => calNav(1));
  $('#calToday').addEventListener('click', calGoToday);
  $('#calSeg').addEventListener('click', e => {
    const btn = e.target.closest('[data-mode]');
    if (!btn) return;
    state.calView = btn.dataset.mode;
    $$('#calSeg [data-mode]').forEach(b => b.classList.toggle('on', b === btn));
    if (state.calView === 'week' && !state.calWeekStart) state.calWeekStart = getMonday(new Date());
    renderCalendar();
  });
  $('#ganttToggle').addEventListener('change', e => { state.gantt = e.target.checked; renderCalendar(); });

  $('#mycalPrev').addEventListener('click', () => mycalNav(-1));
  $('#mycalNext').addEventListener('click', () => mycalNav(1));
  $('#mycalToday').addEventListener('click', mycalGoToday);
  $('#mycalSeg').addEventListener('click', e => {
    const btn = e.target.closest('[data-mode]');
    if (!btn) return;
    state.mycalView = btn.dataset.mode;
    $$('#mycalSeg [data-mode]').forEach(b => b.classList.toggle('on', b === btn));
    if (state.mycalView === 'week' && !state.mycalWeekStart) state.mycalWeekStart = getMonday(new Date());
    renderMyCalendar();
  });
  $('#mycalGantt').addEventListener('change', e => { state.mycalGantt = e.target.checked; renderMyCalendar(); });

  $('#mycalBody').addEventListener('click', e => {
    const chip = e.target.closest('[data-idx]');
    if (chip) openMyDetailModal(chip.dataset.idx);
  });
  $('#calBody').addEventListener('click', e => {
    const chip = e.target.closest('[data-idx]');
    if (chip) openDetailModal(chip.dataset.idx);
  });
  $('#detailClose').addEventListener('click', closeDetailModal);
  $('#detailOkBtn').addEventListener('click', closeDetailModal);
  $('#detailDoneBtn').addEventListener('click', markTodoDone);
  $('#detailModal').addEventListener('click', e => { if (e.target.id === 'detailModal') closeDetailModal(); });

  $('#logoutBtn').addEventListener('click', logout);
  bindSettings();
  bindAdminEvents();

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') { closeTodoModal(); closeDetailModal(); const m = $('#catModal'); if (m) m.style.display = 'none'; }
  });
}

function bindAuthEvents() {
  const btn = $('#wbLoginBtn');
  if (btn) btn.addEventListener('click', startWorkBuddyLogin);
  const form = $('#activateForm');
  if (form) form.addEventListener('submit', submitActivation);
  const out = $('#activateLogoutBtn');
  if (out) out.addEventListener('click', logout);
  const dout = $('#disabledLogoutBtn');
  if (dout) dout.addEventListener('click', logout);
}

async function goToApp(session) {
  currentSession = session;
  state.userId = (session.user && session.user.id) || '';
  state.userName = (session.user && session.user.name) || (session.user && session.user.email) || '同事';
  showStage('app');
  const theme = loadTheme();
  markThemeUI(theme);
  const chip = $('#userChip');
  if (chip) chip.innerHTML = avHtml(state.userName, 'user-av') +
    '<span>' + esc(state.userName) +
    (state.isSuperAdmin ? '<span class="admin-mark" title="超级管理员">★</span>' : '') +
    '<em style="font-style:normal;color:var(--doc-fg-sub);font-size:11.5px"> (' + esc(shortUid()) + ')</em></span>';
  const adminTab = $('#adminTab');
  if (adminTab) adminTab.style.display = state.isSuperAdmin ? '' : 'none';
  state.calWeekStart = getMonday(new Date());
  state.mycalWeekStart = getMonday(new Date());
  bindEvents();
  startNotificationPolling();
  await refreshAll();
}

// ---------- 启动：先处理 OAuth 回调，再做登录守卫 ----------
async function init() {
  bindAuthEvents();
  try {
    await restoreAuth();
  } catch (err) {
    showStage('login');
    showAuthMsg('loginMsg', '初始化失败，请刷新页面重试', true);
  }
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
