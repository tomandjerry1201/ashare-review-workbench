/*
 * 首帧主题初始化:在 <head> 里同步加载,早于样式与主包执行,避免深色用户先闪一下白屏。
 * 独立成静态资源是为了让生产 CSP 保持 script-src 'self'(允许 inline script 会被 XSS 绕过)。
 */
try {
  var t = localStorage.getItem("vra-theme");
  document.documentElement.dataset.theme = t === "light" ? "light" : "dark";
} catch (e) {
  document.documentElement.dataset.theme = "dark";
}
