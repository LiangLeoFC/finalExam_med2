"use strict";

function createStudySync(guestKeys, guestModuleKey, restoreStudy) {
  const config = window.MED2_SYNC_CONFIG;
  const enabled = config?.publishableKey?.startsWith("sb_publishable_") &&
    /^https:\/\/[a-z0-9-]+\.supabase\.co\/?$/i.test(config.url);
  const storagePrefix = "med2_sync_v1:";
  const memory = new Map();
  const ui = Object.fromEntries([
    "accountButton", "accountDialog", "accountForm", "accountName", "accountPassword",
    "accountConfirmField", "accountConfirm", "accountHint", "accountTitle",
    "accountSubmit", "accountSwitch", "accountStatus", "accountDetails",
    "accountIdentity", "accountImport", "accountRefresh", "accountSignOut", "storageNote"
  ].map(id => [id, document.getElementById(id)]));
  let client, user, view = {}, ready = false, syncing = false, failure = false;
  let connectPromise, syncTimer, creating = false;

  function read(key, fallback = null) {
    if (memory.has(key)) return memory.get(key);
    try { return JSON.parse(localStorage.getItem(key)) ?? fallback; }
    catch { return fallback; }
  }

  function store(key, data) {
    try {
      localStorage.setItem(key, JSON.stringify(data));
      memory.delete(key);
    } catch {
      memory.set(key, structuredClone(data));
    }
  }

  function remove(key) {
    memory.delete(key);
    try { localStorage.removeItem(key); } catch {}
  }

  const safeKey = key => !["__proto__", "constructor", "prototype"].includes(key);
  const object = value => value && typeof value === "object" && !Array.isArray(value);
  const counter = path => path.length === 4 && path[1] === "records" && ["t","c"].includes(path[3]);
  const accountKey = id => storagePrefix + id;
  const pendingKey = id => accountKey(id) + ":write:";

  function same(left, right) {
    if (left === right) return true;
    if (Array.isArray(left) && Array.isArray(right)) {
      return left.length === right.length && left.every((value, index) => same(value, right[index]));
    }
    if (!object(left) || !object(right)) return false;
    const keys = Object.keys(left);
    return keys.length === Object.keys(right).length &&
      keys.every(key => Object.hasOwn(right, key) && same(left[key], right[key]));
  }

  function changes(previous, next, path, operations) {
    if (previous === next) return;
    if (counter(path) && Number.isSafeInteger(next)) {
      const delta = next - (previous ?? 0);
      if (delta || previous === undefined) operations.push(["add", path, delta]);
    } else if (object(next) && (previous === undefined || object(previous))) {
      const keys = new Set([...Object.keys(previous ?? {}), ...Object.keys(next)]);
      for (const key of keys) {
        if (safeKey(key)) changes(previous?.[key], next[key], [...path, key], operations);
      }
    } else if (next === undefined) {
      operations.push(["remove", path]);
    } else if (!same(previous, next)) {
      operations.push(["set", path, next]);
    }
  }

  function apply(snapshot, writes) {
    const result = structuredClone(snapshot);
    for (const {ops} of writes) {
      for (const [action, path, value] of ops) {
        const key = path.at(-1);
        let parent = result;
        for (const segment of path.slice(0,-1)) {
          if (!object(parent[segment])) {
            if (action === "remove") { parent = null; break; }
            parent[segment] = {};
          }
          parent = parent[segment];
        }
        if (parent === null) continue;
        if (action === "remove") delete parent[key];
        else if (action === "add") parent[key] = Math.max(0, (parent[key] ?? 0) + value);
        else parent[key] = structuredClone(value);
      }
    }
    return result;
  }

  function pending(id) {
    let keys = [];
    try { keys = Object.keys(localStorage); } catch {}
    return [...new Set([...keys, ...memory.keys()])]
      .filter(key => key.startsWith(pendingKey(id)))
      .sort()
      .map(key => ({key, write:read(key)}))
      .filter(({write}) => write);
  }

  let saveOrder = 0;
  function queue(operations, importId) {
    if (!operations.length && !importId) return;
    const id = importId ?? crypto.randomUUID();
    store(pendingKey(user.id) + Date.now() + "-" + String(saveOrder++).padStart(8,"0") + "-" + id,
      {id, ops:operations});
    view = apply(view, [{ops:operations}]);
    scheduleSync();
    renderAccount();
  }

  function scheduleSync() {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(synchronize, 350);
  }

  function guestModule() {
    try { return localStorage.getItem(guestModuleKey); } catch { return null; }
  }

  function getModule() { return user ? view.module : guestModule(); }
  function getBank(module) {
    const snapshot = user ? view[module] : read(guestKeys[module]);
    return snapshot ? structuredClone(snapshot) : null;
  }
  function saveModule(module) {
    if (user) queue(view.module === module ? [] : [["set",["module"],module]]);
    else {
      try { localStorage.setItem(guestModuleKey,module); } catch {}
    }
  }
  function saveBank(module, snapshot) {
    if (!user) { store(guestKeys[module], snapshot); return; }
    const operations = [];
    changes(view[module], snapshot, [module], operations);
    queue(operations);
  }

  function guestStudy() {
    const data = {};
    for (const [module, key] of Object.entries(guestKeys)) {
      const saved = read(key);
      if (!saved) continue;
      const fields = ["records", "positions", "wrongBook", "favs", "rounds"];
      if (fields.some(field => Object.keys(saved[field] ?? {}).length)) data[module] = saved;
    }
    if (Object.keys(data).length && guestModule()) data.module = guestModule();
    return data;
  }

  function mergeGuest(guest, account, path = []) {
    if (object(guest) && (account === undefined || object(account))) {
      const merged = {...account};
      for (const [key, value] of Object.entries(guest)) {
        if (safeKey(key)) merged[key] = mergeGuest(value, account?.[key], [...path,key]);
      }
      return merged;
    }
    if (counter(path) && Number.isSafeInteger(guest)) return guest + (account ?? 0);
    return account ?? guest;
  }

  async function syncAccount(id) {
    if (user?.id !== id) return;
    const queued = pending(id).slice(0, 60);
    const baseline = read(accountKey(id));
    const request = queued.length
      ? client.rpc("med2_sync_progress", {account:id, writes:queued.map(({write}) => write)})
      : client.from("med2_progress").select("snapshot, revision").eq("user_id", id)
          .gt("revision", baseline?.revision ?? -1).maybeSingle();
    const {data, error} = await request.abortSignal(AbortSignal.timeout(20000));
    if (error) throw error;
    if (user?.id !== id) return;
    const incoming = data ?? baseline ?? {revision:0, snapshot:{}};
    const cached = read(accountKey(id));
    const latest = cached && cached.revision > incoming.revision ? cached : incoming;
    store(accountKey(id), latest);
    for (const {key} of queued) remove(key);
    const outstanding = pending(id);
    const next = apply(latest.snapshot, outstanding.map(({write}) => write));
    const needsRestore = !ready || !same(view, next);
    view = next;
    ready = true;
    if (needsRestore) restoreStudy();
    if (outstanding.length) scheduleSync();
  }

  async function synchronize() {
    if (!user || syncing) return;
    const id = user.id;
    syncing = true;
    renderAccount();
    try {
      if (navigator.locks) {
        await navigator.locks.request(accountKey(id), () => syncAccount(id));
      } else {
        await syncAccount(id);
      }
      failure = false;
    } catch {
      failure = true;
    } finally {
      syncing = false;
      if (user && user.id !== id) scheduleSync();
      renderAccount();
    }
  }

  function setUser(next) {
    if (user?.id === next?.id) return;
    user = next;
    ui.accountForm.reset();
    ui.accountStatus.textContent = "";
    creating = false;
    const cached = next && read(accountKey(next.id));
    ready = Boolean(cached);
    view = next ? apply(cached?.snapshot ?? {}, pending(next.id).map(({write}) => write)) : {};
    failure = false;
    restoreStudy();
    if (user) scheduleSync();
    renderAccount();
  }

  function renderAccount() {
    const queued = user && pending(user.id).length;
    ui.accountButton.textContent = user ? (queued || failure ? "待同步" : "我的账号") : "登录同步";
    ui.accountForm.hidden = Boolean(user);
    ui.accountDetails.hidden = !user;
    ui.accountTitle.textContent = user ? "账号与同步" : creating ? "注册刷题账号" : "登录同步";
    ui.accountHint.textContent = creating
      ? "用户名中的英文字母不区分大小写。请保存好账号和密码，本站暂不支持邮箱找回。"
      : "在手机和电脑上用同一个账号登录，接着上次的进度练习。";
    ui.accountPassword.autocomplete = creating ? "new-password" : "current-password";
    ui.accountConfirmField.hidden = !creating;
    ui.accountConfirm.disabled = !creating;
    ui.accountConfirm.required = creating;
    ui.accountSubmit.textContent = creating ? "注册并登录" : "登录";
    ui.accountSwitch.textContent = creating ? "已有账号，去登录" : "注册新账号";
    ui.storageNote.textContent = !user ? "进度和收藏保存在当前浏览器"
      : failure || queued ? "本机有记录等待同步" : ready ? "进度和收藏已同步" : "正在加载账号记录…";
    if (!user) return;
    ui.accountIdentity.textContent = user.user_metadata?.username || "已登录";
    const hasGuest = Object.keys(guestStudy()).length > 0;
    ui.accountImport.hidden = !hasGuest || Boolean(read(accountKey(user.id) + ":import"));
    ui.accountImport.disabled = !ready;
    ui.accountRefresh.disabled = syncing;
    ui.accountSignOut.disabled = syncing;
    ui.accountStatus.textContent = failure ? (ready ? "暂时无法连接，待同步的记录已保留在本机。" : "云端记录暂时无法加载，可以重试。")
      : syncing || !ready ? "正在同步…"
      : queued ? "有记录等待同步" : "已同步";
  }

  async function connect() {
    if (!window.supabase) {
      await new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = "js/vendor/supabase.min.js";
        script.onload = resolve;
        script.onerror = () => { script.remove(); reject(new Error("SDK unavailable")); };
        document.head.append(script);
      });
    }
    client = window.supabase.createClient(config.url, config.publishableKey, {
      auth:{detectSessionInUrl:false}
    });
    client.auth.onAuthStateChange((_event, session) => {
      setTimeout(() => setUser(session?.user ?? null), 0);
    });
  }

  function ensureConnection() {
    connectPromise ??= connect().catch(error => {
      connectPromise = null;
      throw error;
    });
    return connectPromise;
  }

  // Supabase Auth uses email identifiers. Keep the mapping stable across devices.
  async function accountAddress(username) {
    const bytes = new TextEncoder().encode(username.toLowerCase());
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const hex = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
    return "u" + hex.slice(0, 48) + "@accounts.med2.invalid";
  }

  let registrationCheckedAt = 0;
  async function registrationOpen() {
    if (Date.now() - registrationCheckedAt < 60000) return true;
    const response = await fetch(new URL("/auth/v1/settings", config.url), {
      headers:{apikey:config.publishableKey}, cache:"no-store", signal:AbortSignal.timeout(12000)
    });
    if (!response.ok) throw new Error("Auth settings unavailable");
    const settings = await response.json();
    const open = settings.external?.email && !settings.disable_signup && settings.mailer_autoconfirm === true;
    if (open) registrationCheckedAt = Date.now();
    return open;
  }

  async function submitLogin(event) {
    event.preventDefault();
    if (user || ui.accountSubmit.disabled) return;
    const username = ui.accountName.value.normalize("NFKC").trim();
    const password = ui.accountPassword.value;
    const register = creating;
    const status = ui.accountStatus;
    if (!/^[\u3400-\u9fffA-Za-z0-9_]{2,24}$/.test(username)) {
      status.textContent = "用户名限 2–24 位中文、英文字母、数字或下划线。";
      ui.accountName.focus();
      return;
    }
    if (password.length < 8 || !password.trim() || new TextEncoder().encode(password).length > 72) {
      status.textContent = "请使用至少 8 位、总长度不超过 72 字节的密码。";
      ui.accountPassword.focus();
      return;
    }
    if (register && ui.accountConfirm.value !== password) {
      status.textContent = "两次输入的密码不一致，请重新确认。";
      ui.accountConfirm.focus();
      return;
    }
    ui.accountSubmit.disabled = ui.accountSwitch.disabled = true;
    status.textContent = register ? "正在注册…" : "正在登录…";
    try {
      await ensureConnection();
      if (register && !await registrationOpen()) {
        status.textContent = "注册暂未开放，请先使用游客模式练习。";
        return;
      }
      const email = await accountAddress(username);
      const {data, error} = register
        ? await client.auth.signUp({email, password, options:{data:{username}}})
        : await client.auth.signInWithPassword({email, password});
      if (error) throw error;
      if (!data.session) {
        status.textContent = "暂时无法登录，请稍后重试。";
        return;
      }
      setUser(data.session.user);
    } catch (error) {
      if (error.status === 429) status.textContent = "操作过于频繁，请稍后再试。";
      else if (["user_already_exists", "email_exists"].includes(error.code)) {
        status.textContent = "用户名已被使用，请换一个或直接登录。";
      } else if (error.code === "weak_password") status.textContent = "密码强度不足，请换一个更复杂的密码。";
      else if (error.code === "invalid_credentials") status.textContent = "用户名或密码错误，请核对后重试。";
      else status.textContent = "账号服务暂时无法连接，请稍后重试。";
    } finally {
      ui.accountSubmit.disabled = ui.accountSwitch.disabled = false;
    }
  }

  function start() {
    if (!enabled) return;
    ui.accountButton.hidden = false;
    ui.accountButton.onclick = () => {
      ui.accountDialog.showModal();
      renderAccount();
      ensureConnection().catch(() => {
        ui.accountStatus.textContent = "登录服务暂时无法连接。";
      });
    };
    ui.accountDialog.onclose = () => {
      ui.accountForm.reset();
      creating = false;
      ui.accountStatus.textContent = "";
    };
    ui.accountForm.addEventListener("submit", submitLogin);
    ui.accountSwitch.onclick = async () => {
      if (!creating) {
        ui.accountSubmit.disabled = ui.accountSwitch.disabled = true;
        ui.accountStatus.textContent = "正在检查注册服务…";
        try {
          if (!await registrationOpen()) {
            ui.accountStatus.textContent = "注册暂未开放，请先使用游客模式练习。";
            return;
          }
          if (!ui.accountDialog.open || user) return;
        } catch {
          ui.accountStatus.textContent = "暂时无法连接注册服务，请稍后重试。";
          return;
        } finally {
          ui.accountSubmit.disabled = ui.accountSwitch.disabled = false;
        }
      }
      creating = !creating;
      ui.accountStatus.textContent = "";
      ui.accountConfirm.value = "";
      renderAccount();
      ui.accountName.focus();
    };
    ui.accountRefresh.onclick = synchronize;
    ui.accountImport.onclick = async () => {
      if (!ready || !user) return;
      const account = user.id;
      const key = accountKey(account) + ":import";
      const importStudy = () => {
        if (user?.id !== account || read(key)) return;
        const merged = mergeGuest(guestStudy(), view);
        const operations = [];
        changes(view, merged, [], operations);
        const id = crypto.randomUUID();
        queue(operations, id);
        store(key, id);
        restoreStudy();
        renderAccount();
      };
      if (navigator.locks) await navigator.locks.request(key, importStudy);
      else importStudy();
    };
    ui.accountSignOut.onclick = async () => {
      if (syncing || !user) return;
      const id = user.id;
      ui.accountSignOut.disabled = true;
      try {
        if (pending(id).length) await synchronize();
        const {error} = await client.auth.signOut({scope:"local"});
        if (error) throw error;
        if (!pending(id).length) remove(accountKey(id));
        setUser(null);
        ui.accountForm.reset();
        ui.accountStatus.textContent = "";
      } catch {
        ui.accountStatus.textContent = "退出失败，请重试。";
      } finally {
        ui.accountSignOut.disabled = false;
      }
    };
    window.addEventListener("online", synchronize);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden || (user && pending(user.id).length)) synchronize();
    });
    setInterval(() => { if (!document.hidden) synchronize(); }, 30000);
    ensureConnection().catch(() => {});
  }

  return {getModule, getBank, saveModule, saveBank, start};
}
