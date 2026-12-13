import { timeoutSignal } from "./request-signal.js?v=1";
import { takeExpiredReader } from "./session.js?v=4";
import { api } from "./api.js?v=44";
import { getToken, setToken } from "./settings.js?v=10";
import { initThemeToggle } from "./theme.js?v=7";
import { trapFocus } from "./dialog.js?v=6";

const $ = (id) => document.getElementById(id);
const target = new URL(location.href);
target.pathname = "/";
const expired = target.searchParams.get("loginExpired") === "1";
target.searchParams.delete("loginExpired");
if (expired) target.hash = "";

function showLogin() {
  const gate = $("login-gate");
  gate.close();
  gate.showModal();
  gate.addEventListener("cancel", (event) => event.preventDefault());
  gate.addEventListener("keydown", (event) => trapFocus(gate, event));
  initThemeToggle($("login-theme-toggle"), true);
  const username = $("login-username");
  const password = $("login-password");
  const submit = $("login-submit");
  const error = $("login-error");
  if (expired) {
    error.setAttribute("role", "alert");
    error.textContent = "登录已失效,请重新登录";
  }
  window.addEventListener("pageshow", (event) => {
    if (event.persisted && getToken()) location.replace(target);
  });
  username.focus();
  const clearError = () => {
    if (!error.classList.contains("is-pending") && error.textContent) {
      error.textContent = "";
      error.removeAttribute("role");
    }
  };
  username.addEventListener("input", clearError);
  password.addEventListener("input", clearError);
  username.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.isComposing && event.keyCode !== 229 && !password.value) {
      event.preventDefault();
      password.focus();
    }
  });
  gate.querySelector("form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    const name = username.value.trim();
    const pass = password.value;
    if (!name && !pass) {
      error.setAttribute("role", "alert");
      error.textContent = "请输入账号和密码";
      username.focus();
      return;
    }
    if (!name) {
      error.setAttribute("role", "alert");
      error.textContent = "请输入账号";
      username.focus();
      return;
    }
    if (!pass) {
      error.setAttribute("role", "alert");
      error.textContent = "请输入密码";
      password.focus();
      return;
    }
    submit.disabled = true;
    error.setAttribute("role", "status");
    error.classList.add("is-pending");
    error.textContent = "登录中…";
    try {
      const { token, slug } = await api.login(name, pass, { signal: timeoutSignal(20_000) });
      setToken(token);
      if (!token || getToken() !== token) throw new Error("无法保存登录状态，请允许浏览器使用本地存储后重试");
      password.value = "";
      const resume = takeExpiredReader();
      if (expired && resume) {
        // 仅按服务端确认的账号标识续读，旧版登录接口缺少标识时再补一次查询。
        const account = slug ?? (await api.me({ silentAuth: true, signal: timeoutSignal(5000) }).catch(() => null))?.slug;
        if (getToken() === token && account === resume.slug) target.hash = resume.hash;
      }
      location.replace(target);
    } catch (e) {
      error.setAttribute("role", "alert");
      error.textContent = e?.name === "TimeoutError" ? "登录请求超时，请检查网络后重试"
        : e instanceof TypeError ? "无法连接服务器" : e.message;
      error.classList.remove("is-pending");
      submit.disabled = false;
    }
  });
  window.addEventListener("storage", (event) => {
    if (event.key === "pia.token" && getToken()) location.replace(target);
  });
}

if (getToken() && !expired) location.replace(target);
else showLogin();
