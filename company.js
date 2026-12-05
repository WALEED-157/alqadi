/* ===================================================
   أكثر من شركة على نفس التطبيق (نفس رابط GitHub)
   - كل شركة لها مشروع Supabase مستقل (config.js ← companies)
   - تدخل الشركة برابطها مرة وحدة:  …/?co=الرمز   (وترجع للأساسية بـ ?co=main)
   - الجوال يتذكر الشركة، وبيانات كل شركة على الجوال منفصلة تماماً
     (الدخول، المخزون، الجرد اللي ما ترفع) — عشان ما تختلط لو نفس الجوال فتح شركتين
   =================================================== */
(function () {
  "use strict";
  var CFG = window.APP_CONFIG || (window.APP_CONFIG = {});
  var CO = CFG.companies || {};
  var KEY = "inv_company";
  var cur = "";
  try { cur = localStorage.getItem(KEY) || ""; } catch (e) {}
  try {
    var u = new URL(location.href), q = u.searchParams.get("co");
    if (q !== null) {
      q = q.trim().toLowerCase();
      if (!q || q === "main") cur = "";
      else if (CO[q]) cur = q;
      else alert("رابط الشركة غير معروف — تأكد من الرابط اللي وصلك");
      try { localStorage.setItem(KEY, cur); } catch (e) {}
      u.searchParams.delete("co");
      history.replaceState(null, "", u.pathname + (u.search || "") + u.hash);
    }
  } catch (e) {}
  if (cur && !CO[cur]) cur = "";
  window.APP_COMPANY = cur;
  if (!cur) return;

  // إعدادات الشركة فوق الإعدادات العامة
  var c = CO[cur];
  ["companyName", "supabaseUrl", "supabaseKey", "emailDomain", "branchLabels", "branchOrder"].forEach(function (k) {
    if (c[k] !== undefined) CFG[k] = c[k];
  });

  // فصل التخزين على الجهاز: كل مفتاح يصير «co:الرمز:المفتاح» (إلا الشركة المختارة والوضع الليلي)
  var P = "co:" + cur + ":", SHARED = { inv_company: 1, inv_theme: 1, inv_install_off: 1, inv_install_later: 1 };
  var S = Storage.prototype, g = S.getItem, s = S.setItem, r = S.removeItem;
  function k(st, key) { return st === window.localStorage && !SHARED[key] ? P + key : key; }
  S.getItem = function (key) { return g.call(this, k(this, key)); };
  S.setItem = function (key, v) { return s.call(this, k(this, key), v); };
  S.removeItem = function (key) { return r.call(this, k(this, key)); };
  if (window.IDBFactory) {
    var open = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function (name, v) { return v === undefined ? open.call(this, name + "@" + cur) : open.call(this, name + "@" + cur, v); };
  }
})();
