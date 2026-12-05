/* ===================================================
   طبقة البيانات: Supabase (سحابي) أو محلي على الجهاز
   - الجرد يُحفظ على الجهاز أولاً ثم يُرفع (يشتغل بدون إنترنت)
   - مخزون الفروع محفوظ في IndexedDB ويتحدث لما يتغير رقم النسخة
   =================================================== */
window.DB = (() => {
  "use strict";
  const CFG = window.APP_CONFIG || {};
  const on = !!(CFG.supabaseUrl && CFG.supabaseKey && window.supabase);
  const AUTH_KEY = "inv-auth";
  // سجل تشخيص (آخر 40 حدث) — يطلع بالضغط على نقطة الاتصال
  const log = [];
  const note = (m) => { log.push(`${new Date().toLocaleTimeString("en-GB")} ${m}`); if (log.length > 40) log.shift(); };
  // سجل ما قبل إعادة التحميل التلقائي (عشان ما يضيع السبب)
  try { const old = JSON.parse(localStorage.getItem("inv_diag_log") || "[]"); log.push(...old.slice(-25)); localStorage.removeItem("inv_diag_log"); } catch {}
  // كل طلب لـ Supabase له حد أقصى: مكتبة Supabase تحط كل الطلبات بطابور واحد خلف "تجديد الجلسة"،
  // ولو طلب تجديد علّق (الجوال صحى من النوم / تغيّرت الشبكة) يعلّق كل شيء لين تحديث الصفحة.
  // مع الحد: الطلب المعلّق ينقطع، الطابور يتحرر، والمحاولة اللي بعدها تنجح.
  function tfetch(url, opts = {}) {
    const u = String(url);
    const ms = u.includes("/auth/v1/") ? 15000 : u.includes("get_items") || u.includes("/catalog") ? 120000 : 45000;
    const ctl = new AbortController();
    const t = setTimeout(() => { ctl.abort(); note(`انقطع طلب معلّق (${Math.round(ms / 1000)}ث): ${u.replace(/^https?:\/\/[^/]+/, "").slice(0, 60)}`); }, ms);
    if (opts.signal) { if (opts.signal.aborted) ctl.abort(); else opts.signal.addEventListener("abort", () => ctl.abort()); }
    return fetch(url, { ...opts, signal: ctl.signal }).finally(() => clearTimeout(t));
  }
  // قفل الجلسة: مشترك بين كل تابات التطبيق (عشان ما يجددون الجلسة بنفس الوقت).
  // المشكلة: لو تاب ثاني (قديم/نايم بالخلفية) مسك القفل وعلّق، كل التابات تنتظره للأبد — حتى بعد التحديث.
  // الحل: ننتظر 10 ثواني بالكثير، وبعدها ناخذ القفل منه (steal).
  async function safeLock(name, acquireTimeout, fn) {
    if (!globalThis.navigator?.locks?.request) return fn();
    if (acquireTimeout === 0) {
      return navigator.locks.request(name, { mode: "exclusive", ifAvailable: true }, async (lock) => {
        if (!lock) { const e = new Error(`lock "${name}" not available`); e.isAcquireTimeout = true; throw e; }
        return fn();
      });
    }
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), acquireTimeout > 0 ? acquireTimeout : 10000);
    let got = false;
    try {
      return await navigator.locks.request(name, { mode: "exclusive", signal: ctl.signal }, async () => { got = true; clearTimeout(t); return fn(); });
    } catch (e) {
      if (got || e?.name !== "AbortError") throw e;
      note("قفل الجلسة كان معلّق (غالباً تاب ثاني) — أخذناه منه");
      return navigator.locks.request(name, { mode: "exclusive", steal: true }, () => fn());
    } finally { clearTimeout(t); }
  }
  const sb = on ? window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseKey, {
    auth: { persistSession: true, autoRefreshToken: true, storageKey: AUTH_KEY, lock: safeLock },
    global: { fetch: tfetch },
  }) : null;
  if (sb) sb.auth.onAuthStateChange((ev) => { if (ev !== "INITIAL_SESSION") note("الجلسة: " + ev); });
  // الجلسة موجودة على الجهاز؟ (لو انمسحت = لازم دخول من جديد، حتى لو الملف الشخصي محفوظ)
  const hasSession = () => { try { return !!localStorage.getItem(AUTH_KEY); } catch { return true; } };
  // اسم الدخول بالعربي: Supabase يقبل إيميل إنجليزي بس، فنحوّل الاسم لمعرّف ثابت مخفي.
  // نفس الاسم = نفس المعرّف دائماً، ونتسامح بالكتابة (أحمد/احمد، فاطمة/فاطمه، المسافات، التشكيل)
  const normUser = (u) => String(u ?? "").trim().replace(/\s+/g, " ").toLowerCase()
    .replace(/[ً-ْـٰ]/g, "").replace(/[أإآٱ]/g, "ا").replace(/ى/g, "ي").replace(/ة/g, "ه")
    .replace(/[٠-٩]/g, (d) => "٠١٢٣٤٥٦٧٨٩".indexOf(d));
  function loginId(u) {
    const n = normUser(u);
    if (/^[a-z0-9._-]+$/.test(n)) return n;                     // الأسماء الإنجليزية القديمة تبقى مثل ما هي
    return "u" + [...new TextEncoder().encode(n)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  const emailOf = (u) => `${loginId(u)}@${CFG.emailDomain || "inv.local"}`;

  const ls = {
    get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
    del(k) { try { localStorage.removeItem(k); } catch {} },
  };
  const K = {
    profile: "inv_profile_v1",
    outbox: "inv_outbox_v1",
    cursor: "inv_sync_at_v1",
  };

  /* ---------- IndexedDB صغير (مفتاح/قيمة) ---------- */
  const idb = (() => {
    let p;
    const open = () => (p ||= new Promise((res, rej) => {
      const r = indexedDB.open("inv", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("kv");
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    }));
    const tx = async (mode, fn) => {
      const db = await open();
      return new Promise((res, rej) => {
        const t = db.transaction("kv", mode);
        const req = fn(t.objectStore("kv"));
        t.oncomplete = () => res(req?.result);
        t.onerror = () => rej(t.error);
      });
    };
    return {
      get: (k) => tx("readonly", (s) => s.get(k)).catch(() => undefined),
      set: (k, v) => tx("readwrite", (s) => s.put(v, k)),
      del: (k) => tx("readwrite", (s) => s.delete(k)),
    };
  })();

  const uuid = () => (crypto.randomUUID ? crypto.randomUUID()
    : "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) =>
      (c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (c / 4)))).toString(16)));

  // خطأ شبكة/جلسة = نعيد المحاولة لاحقاً. غيره = خطأ دائم
  const retryable = (status) => !status || status === 401 || status === 408 || status === 429 || status >= 500;
  // كل طلب له حد أقصى عشان ما يعلّق المزامنة
  async function q(promise, ms = 50000) {
    let t;
    const timeout = new Promise((_, rej) => { t = setTimeout(() => { const e = new Error("timeout"); e.status = 0; rej(e); }, ms); });
    try {
      const { data, error, status } = await Promise.race([promise, timeout]);
      if (error) { const e = new Error(error.message || "error"); e.status = status; e.code = error.code; throw e; }
      return data;
    } finally { clearTimeout(t); }
  }

  /* ---------- الدخول ---------- */
  let profile = ls.get(K.profile, null);
  async function fetchProfile(uid) {
    const p = await q(sb.from("profiles").select("*").eq("id", uid).maybeSingle());
    if (p) { profile = p; ls.set(K.profile, p); }
    return p;
  }
  async function restore() {
    if (!on) return null;
    let session = null;
    try { session = (await sb.auth.getSession()).data.session; } catch {}
    if (!session) { profile = null; ls.del(K.profile); return null; }
    if (profile?.id !== session.user.id) profile = null;
    // نحدّث الملف الشخصي بالخلفية (لو الجهاز بدون نت نكمل بالمحفوظ)
    const fresh = fetchProfile(session.user.id).catch(() => profile);
    return profile || (await fresh);
  }
  async function signIn(username, password) {
    const { data, error } = await sb.auth.signInWithPassword({ email: emailOf(username), password });
    if (error) {
      const e = new Error(/invalid/i.test(error.message) ? "bad" : /fetch|network/i.test(error.message) ? "net" : error.message);
      throw e;
    }
    const p = await fetchProfile(data.user.id);
    if (!p || !p.active) { await sb.auth.signOut().catch(() => {}); throw new Error("inactive"); }
    status.needLogin = false; status.error = "";
    emit(); scheduleFlush();
    return p;
  }
  async function signOut() {
    profile = null; ls.del(K.profile);
    status.needLogin = false; status.error = "";
    if (on) await sb.auth.signOut({ scope: "local" }).catch(() => {});
  }
  const refreshProfile = () => (on && profile ? fetchProfile(profile.id) : Promise.resolve(profile));

  /* ---------- مخزون الفروع ---------- */
  // الصيغة: { version, items: [[n, name, branch, q, r, loc, c], ...] }
  const ITEMS_KEY = on ? "items_cloud" : "items_local";
  let itemsVersion = null;
  async function loadItems(force) {
    const cached = await idb.get(ITEMS_KEY);
    if (!on) {
      if (cached) { itemsVersion = cached.version; return cached; }    // محلي: آخر شيء رفعه المدير على هذا الجهاز
      const raw = await (await fetch("data/items.json", { cache: "no-cache" })).json();
      const data = { version: "file", items: raw.items.map((r) => [r[0], r[1], raw.branches[r[2]], r[3], r[4], r[5], r[6]]) };
      itemsVersion = data.version;
      return data;
    }
    if (cached && !force) {
      try {
        const m = await q(sb.from("app_meta").select("value").eq("key", "items_version").maybeSingle());
        if ((m?.value ?? null) === cached.version) { itemsVersion = cached.version; return cached; }
      } catch (e) {
        if (retryable(e.status)) { itemsVersion = cached.version; return cached; }   // بدون نت: النسخة المحفوظة
        throw e;
      }
    }
    let data;
    try { data = await q(sb.rpc("get_items"), 125000); }
    catch (e) { if (cached) { itemsVersion = cached.version; return cached; } throw e; }
    data = { version: data.version ?? null, base: data.base ?? null, at: data.now ?? null, items: data.items || [] };
    await idb.set(ITEMS_KEY, data).catch(() => {});
    itemsVersion = data.version;
    return data;
  }

  // سحب جزئي: الأصناف اللي غيّرتها المزامنة بس (update-12). يرجع null لو لازم سحب كامل (رفع إكسيل، أول مرة، أو قاعدة قديمة)
  async function itemsDelta() {
    if (!on) return null;
    const cached = await idb.get(ITEMS_KEY);
    if (!cached?.base || !cached.at) return null;
    let d;
    try { d = await q(sb.rpc("get_items_since", { p_since: new Date(Date.parse(cached.at) - 120000).toISOString() }), 30000); }
    catch (e) { return null; }
    if (!d || d.base !== cached.base) return null;
    const rows = d.items || [];
    if (rows.length > 5000) return null;                       // تغيّر كثير — السحب الكامل أسرع
    const idx = new Map(cached.items.map((r, i) => [r[2] + "|" + r[0], i]));
    for (const r of rows) { const i = idx.get(r[2] + "|" + r[0]); if (i == null) cached.items.push(r); else cached.items[i] = r; }
    cached.version = d.version ?? cached.version; cached.at = d.now ?? cached.at;
    await idb.set(ITEMS_KEY, cached).catch(() => {});
    itemsVersion = cached.version;
    return { version: cached.version, rows };
  }

  /* ---------- رفع الجرد (طابور يشتغل بدون نت) ---------- */
  let outbox = ls.get(K.outbox, []);
  const listeners = new Set();
  const status = { online: navigator.onLine, syncing: false, lastSync: ls.get(K.cursor, null)?.local || 0, error: "", needLogin: false };
  // الجلسة راحت: نوقف ونطلب دخول (الجرد اللي ما انرفع يبقى محفوظ باسم صاحبه)
  function checkSession() {
    if (hasSession()) return true;
    status.needLogin = true; status.error = "انتهت جلسة الدخول — سجّل دخول من جديد";
    emit();
    return false;
  }
  const emit = () => listeners.forEach((f) => { try { f(getStatus()); } catch {} });
  // كل عملية مربوطة بصاحبها: لو طلع من حسابه تبقى محفوظة وتترفع لما يرجع يدخل
  const mine = (o) => !o.uid || o.uid === profile?.id;
  const getStatus = () => ({ ...status, pending: outbox.filter(mine).length, others: outbox.filter((o) => !mine(o)).length, cloud: on,
    // أقدم عملية معلّقة من كم؟ (للمراقب اللي يصلّح التعليق تلقائياً)
    oldestPending: Math.min(...outbox.filter(mine).map((o) => o.qt || Date.now()), Date.now()) });

  function queue(op) {
    if (!on) return;
    op.uid = profile?.id;
    op.qt = Date.now();
    outbox.push(op);
    ls.set(K.outbox, outbox);
    emit();
    scheduleFlush();
  }
  let flushT;
  const scheduleFlush = () => { clearTimeout(flushT); flushT = setTimeout(() => flush().catch(() => {}), 400); };

  const TABLE = { entry: "count_entries", meta: "count_meta", extra: "extras" };
  async function runOps(type, ops) {
    if (type === "entry") {
      await q(sb.from("count_entries").upsert(ops.map((o) => o.row), { onConflict: "id", ignoreDuplicates: true }));
    } else if (type === "del") {
      await q(sb.from("count_entries").update({ deleted: true, deleted_by: profile?.id }).in("id", ops.map((o) => o.id)));
    } else if (type === "meta" || type === "extra") {
      // نفس الصنف مرتين بنفس الدفعة = نرسل الأخير بس
      const m = new Map(ops.map((o) => [`${o.row.round_id}|${o.row.n}`, o.row]));
      await q(sb.from(TABLE[type]).upsert([...m.values()], { onConflict: "round_id,n" }));
    } else if (type === "bin") {
      const m = new Map(ops.map((o) => [`${o.row.round_id}|${o.row.bin}`, o.row]));
      await q(sb.from("bin_status").upsert([...m.values()], { onConflict: "round_id,bin" }));
    } else if (type === "barcode") {
      const m = new Map(ops.map((o) => [o.row.code, o.row]));
      await q(sb.from("barcodes").upsert([...m.values()], { onConflict: "code" }));
    } else if (type === "round") {
      const m = new Map(ops.map((o) => [o.row.id, o.row]));
      await q(sb.from("rounds").upsert([...m.values()], { onConflict: "id" }));
    } else if (type === "tyship") {
      const m = new Map(ops.map((o) => [o.row.id, o.row]));
      await q(sb.from("ty_ships").upsert([...m.values()], { onConflict: "id" }));
    } else if (type === "tycarton") {
      // دالة خاصة: الكرتون الموجود بشحنة ثانية ما ينكتب فوقه (ممنوع التكرار)
      const m = new Map(ops.map((o) => [o.row.code, o.row]));
      await q(sb.rpc("ty_put_cartons", { rows: [...m.values()] }));
    } else if (type === "tyline") {
      const m = new Map(ops.map((o) => [`${o.row.carton}|${o.row.n}`, o.row]));
      await q(sb.from("ty_lines").upsert([...m.values()], { onConflict: "carton,n" }));
    } else if (type === "tyarch") {
      for (const o of ops) await q(sb.from("ty_ships").update({ archived: true, archived_at: o.row.at, archived_by: o.row.by }).eq("id", o.row.id));
    }
  }
  let flushing = null;
  function flush() {
    if (!on || !profile) return Promise.resolve();
    if (flushing) return flushing;
    // ⚠️ لازم نحفظ الوعد قبل ما يخلص: لو الطابور فاضي الدالة تخلص فوراً،
    // ولو كان المسح داخلها (finally) كان يصير قبل الحفظ ويبقى وعد منتهي للأبد = ولا رفع بعده
    flushing = (async () => {
      try {
        for (;;) {
          if (!checkSession()) { const e = new Error("needLogin"); e.status = 401; throw e; }
          const list = outbox.filter(mine);
          if (!list.length) break;
          const type = list[0].t;
          let k = 0;
          // الحذف يرسل الأرقام داخل الرابط (in.(…)): 500 رقم = رابط طويل يرفضه السيرفر وينضاع الحذف — نخليها 150
          const max = type === "del" ? 150 : 500;
          while (k < list.length && list[k].t === type && k < max) k++;
          const batch = list.slice(0, k);
          try {
            await runOps(type, batch);
            status.online = true; status.error = ""; status.okAt = Date.now();
            note(`رفع ${batch.length} (${type}) ✓`);
          } catch (e0) {
            let e = e0;
            console.warn("sync", type, e.status, e.message);
            note(`فشل رفع (${type}) ${e.status ?? ""}: ${String(e.message).slice(0, 80)}`);
            if (e.status === 401 || e.status === 403) {
              // غالباً الجلسة انتهت: نجدّدها ونعيد مرة. لو ما تجددت = دخول من جديد
              const { error } = await sb.auth.refreshSession().catch((er) => ({ error: er }));
              if (error && !hasSession()) { checkSession(); throw e; }
              try { await runOps(type, batch); e = null; } catch (e2) { e = e2; }
              if (e && e.status === 401) {
                // الجلسة المحفوظة خربانة (السيرفر يعاملنا كزائر حتى بعد التجديد): نطلب دخول من جديد بدل ما نعيد للأبد
                status.needLogin = true; status.error = "انتهت جلسة الدخول — سجّل دخول من جديد";
                await sb.auth.signOut({ scope: "local" }).catch(() => {});
                emit(); throw e;
              }
              // 403 بعد تجديد الجلسة = ما عنده صلاحية لهالعملية: نتجاوزها عشان ما توقف الباقي
              if (e) status.error = `عملية مرفوضة وتم تجاوزها (${e.status}): ${e.message}`;
            } else if (retryable(e.status)) { status.online = false; status.error = e.message === "timeout" ? "الاتصال بطيء — بنعيد المحاولة" : ""; throw e; }
            else status.error = `عملية مرفوضة وتم تجاوزها (${e.status}): ${e.message}`;   // مرفوض نهائياً
          }
          const done = new Set(batch);
          outbox = outbox.filter((o) => !done.has(o));
          ls.set(K.outbox, outbox);
          emit();
        }
      } finally { emit(); }
    })().finally(() => { flushing = null; emit(); });
    return flushing;
  }

  let tyOn = true;
  // سحب التغييرات من السيرفر (مع تداخل دقيقتين عشان ما يفوتنا شيء)
  async function pull() {
    if (!on || !profile) return null;
    if (!checkSession()) return null;      // بدون جلسة السيرفر يرجع فاضي — ما نحرّك المؤشر
    const cur = ls.get(K.cursor, null);
    const since = cur?.server ? new Date(Date.parse(cur.server) - 120000).toISOString() : "1970-01-01T00:00:00Z";
    const ch = await q(sb.rpc("get_changes", { since }));
    // بضاعة تويوتا (لو تحديث 7 ما انشغّل بالسيرفر نتجاهلها بدون ما نخرب الجرد)
    if (tyOn) {
      try { ch.ty = await q(sb.rpc("ty_changes", { since })); }
      catch (e) {
        if (e.code === "PGRST202" || e.status === 404) { tyOn = false; note("بضاعة تويوتا: تحديث 7 ما انشغّل بالسيرفر"); }
        else throw e;                       // خطأ شبكة: ما نحرّك المؤشر عشان ما يفوتنا شيء
      }
    }
    ls.set(K.cursor, { server: ch.now, local: Date.now() });
    status.lastSync = Date.now(); status.online = true; status.okAt = Date.now();
    ch.itemsChanged = ch.items_version != null && itemsVersion != null && ch.items_version !== itemsVersion;
    return ch;
  }

  async function sync(apply) {
    if (!on || !profile || status.syncing) return;
    status.syncing = true; emit();
    try {
      // الرفع لو تعطّل ما يوقف السحب — الموظف لازم يستلم الجرد الجديد حتى لو عنده شيء معلّق
      try { await flush(); } catch (e) { if (!hasSession()) throw e; }
      const ch = await pull();
      if (ch) apply(ch);
    } catch (e) {
      if (e.status === 401 || e.status === 403) { /* الرسالة انكتبت في flush */ }
      else if (retryable(e.status)) status.online = false;
      else status.error = e.message;
    } finally { status.syncing = false; emit(); }
  }
  addEventListener("online", () => { status.online = true; emit(); scheduleFlush(); });
  addEventListener("offline", () => { status.online = false; emit(); });

  function resetLocalSync() { ls.del(K.cursor); }
  // أرقام الجولات اللي لسا ما انرفعت (عشان المدير يعرف)
  const pendingRounds = () => new Set(outbox.filter((o) => o.t === "round").map((o) => o.row.id));

  /* ---------- المدير ---------- */
  async function listProfiles() {
    return q(sb.from("profiles").select("*").order("created_at"));
  }
  async function createUser({ username, name, password, role, blind, active, scope }) {
    const id = loginId(username);
    if (id.length > 64) throw new Error("اسم الدخول طويل — خلّه أقصر (15 حرف عربي بالكثير)");
    let uid;
    try {
      uid = await q(sb.rpc("admin_create_user", {
        p_username: id, p_password: password, p_name: name, p_role: role,
        p_blind: !!blind, p_active: active !== false, p_scope: scope || [], p_domain: CFG.emailDomain || "inv.local",
      }));
    } catch (e) { throw new Error(/exists/.test(e.message) ? "exists" : e.message); }
    // اسم الدخول اللي يشوفه المدير يكون بالعربي (المعرّف المخفي بس للسيرفر)
    if (id !== normUser(username)) await q(sb.from("profiles").update({ username: String(username).trim().replace(/\s+/g, " ") }).eq("id", uid)).catch(() => {});
    return uid;
  }
  const updateProfile = (id, fields) => q(sb.from("profiles").update(fields).eq("id", id));
  const setPassword = (uid, pw) => q(sb.rpc("admin_set_password", { uid, pw }));
  const deleteUser = (uid) => q(sb.rpc("admin_delete_user", { uid }));

  // رفع على دفعات بالتوازي
  async function inBatches(rows, size, par, fn, onProgress) {
    let done = 0, i = 0;
    const worker = async () => {
      while (i < rows.length) {
        const part = rows.slice(i, i + size); i += size;
        for (let tries = 0; ; tries++) {
          try { await fn(part); break; }
          catch (e) { if (tries >= 3 || !retryable(e.status)) throw e; await new Promise((r) => setTimeout(r, 1500 * (tries + 1))); }
        }
        done += part.length;
        onProgress?.(done, rows.length);
      }
    };
    await Promise.all(Array.from({ length: par }, worker));
  }
  const toItemRow = (r) => ({ n: r[0], name: r[1] || "", branch: r[2], q: +r[3] || 0, r: +r[4] || 0, loc: r[5] || "", c: +r[6] || 0 });

  // استبدال كامل: الدليل و/أو مخزون الفروع
  async function replaceAll({ items, catalog }, onProgress) {
    if (!on) {
      if (items) await idb.set("items_local", { version: "local-" + Date.now(), items });
      if (catalog) await idb.set("catalog_local", catalog);
      return;
    }
    if (catalog) {
      onProgress?.("catalog", 0, catalog.length);
      await q(sb.rpc("admin_clear", { what: "catalog" }));
      await inBatches(catalog, 5000, 4, (part) => q(sb.from("catalog").insert(part.map(([n, name]) => ({ n, name: name || "" })))),
        (d, t) => onProgress?.("catalog", d, t));
    }
    if (items) {
      onProgress?.("items", 0, items.length);
      await q(sb.rpc("admin_clear", { what: "items" }));
      await inBatches(items, 2000, 4, (part) => q(sb.from("items").insert(part.map(toItemRow))), (d, t) => onProgress?.("items", d, t));
    }
    await q(sb.rpc("bump_items_version"));
  }
  // تحديث (لصق): نرسل الأصناف اللي تغيّرت بس
  async function upsertItems(rows, allItems, onProgress) {
    if (!on) { await idb.set("items_local", { version: "local-" + Date.now(), items: allItems }); return; }
    await inBatches(rows, 2000, 4, (part) => q(sb.from("items").upsert(part.map(toItemRow), { onConflict: "branch,n" })), onProgress);
    await q(sb.rpc("bump_items_version"));
  }
  async function searchCatalog(text, limit = 8) {
    const s = String(text || "").trim().toUpperCase();
    if (s.length < 2) return [];
    if (!on) {
      const cat = (await idb.get("catalog_local")) || [];
      const out = [];
      for (const r of cat) { if (r[0].startsWith(s)) { out.push({ n: r[0], name: r[1] }); if (out.length >= limit) break; } }
      return out;
    }
    const esc = s.replace(/[%_\\]/g, (c) => "\\" + c);
    return q(sb.from("catalog").select("n,name").like("n", esc + "%").order("n").limit(limit));
  }
  async function catalogSize() {
    if (!on) return ((await idb.get("catalog_local")) || []).length;
    const { count } = await sb.from("catalog").select("n", { count: "estimated", head: true });
    return count || 0;
  }
  const resetCounts = () => (on ? q(sb.rpc("admin_clear", { what: "counts" })) : Promise.resolve());
  // كل إدخالات الجولة حتى المحذوفة (للتقرير): [id, n, qty, user_id, by_name, at, deleted, deleted_by, kind, updated_at]
  // حركات النظام (بيع/حجز) بفرع فيه جرد مفتوح — يسجّلها برنامج المزامنة (update-12): [[n, at_ms, q_old, q_new, r_old, r_new]]
  const movesFor = (branch, from, to) => (on ? q(sb.rpc("item_moves_for", { p_branch: branch, p_from: from, p_to: to || null }), 20000) : Promise.resolve([]));
  // آخر مرة برنامج المزامنة قارن مع مهند (sync_seen كل دورة، sync_last لما يكون فيه تغيير)
  async function syncSeen() {
    if (!on) return null;
    const rows = await q(sb.from("app_meta").select("key,value").in("key", ["sync_seen", "sync_last"]));
    const t = (rows || []).map((x) => Date.parse(x.value)).filter((x) => x > 0);
    return t.length ? Math.max(...t) : null;
  }
  const roundEntries = (rid) => (on ? q(sb.rpc("get_round_entries", { rid }), 40000) : Promise.resolve(null));
  // بضاعة تويوتا: فحص التكرار بالسيرفر (يشمل الأرشيف)، البحث بالأرشيف، الاسترجاع
  const tyCartonInfo = (code) => q(sb.rpc("ty_carton_info", { p_code: code }), 6000);
  const tyClaim = (code, name, force) => q(sb.rpc("ty_claim", { p_code: code, p_name: name, p_force: !!force }), 6000);
  const tySearch = (p) => q(sb.rpc("ty_search", p), 60000);
  const tyArchivedShips = () => q(sb.from("ty_ships").select("*").eq("archived", true).eq("deleted", false).order("archived_at", { ascending: false }).limit(500));
  const tyUnarchive = (id) => q(sb.rpc("ty_unarchive", { p_id: id }));
  // حالة شحنات معيّنة بالسيرفر (للتأكد إن اللي بالجوال مطابق)
  const tyShipsState = (ids) => q(sb.from("ty_ships").select("id,archived,archived_at,deleted").in("id", ids.slice(0, 300)), 15000);
  // صورة الصنف: ترتفع لمخزن الصور (inv-photos) وترجع رابطها
  async function uploadPhoto(path, blob) {
    const { error } = await sb.storage.from("inv-photos").upload(path, blob, { contentType: "image/jpeg", upsert: false });
    if (error) throw new Error(error.message);
    return sb.storage.from("inv-photos").getPublicUrl(path).data.publicUrl;
  }

  return {
    on, uuid, idb,
    get profile() { return profile; },
    expire() { profile = null; ls.del(K.profile); },   // الجلسة راحت: نرجع لشاشة الدخول ونخلي الطابور
    log, note, safeLock,
    restore, signIn, signOut, refreshProfile,
    loadItems, get itemsVersion() { return itemsVersion; },
    queue, flush, pull, sync, getStatus, onStatus: (f) => listeners.add(f), resetLocalSync, pendingRounds,
    listProfiles, createUser, updateProfile, setPassword, deleteUser, normUser, loginId,
    replaceAll, upsertItems, searchCatalog, catalogSize, resetCounts, roundEntries, movesFor, syncSeen, itemsDelta,
    tyCartonInfo, tyClaim, tySearch, tyArchivedShips, tyUnarchive, tyShipsState, uploadPhoto,
  };
})();
