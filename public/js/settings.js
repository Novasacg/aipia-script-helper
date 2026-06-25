const get = (key, fallback) => {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
};
const set = (key, value) => localStorage.setItem(key, JSON.stringify(value));

export const getToken = () => get("pia.token", "");
export const setToken = (token) => set("pia.token", token);

export const getMyRoles = (scriptId) => get(`pia.myRoles.${scriptId}`, []);
export const setMyRoles = (scriptId, roles) => set(`pia.myRoles.${scriptId}`, roles);

export const getAnnPrefs = () =>
  get("pia.annPrefs", { performance: true, scene: true, subtext: true, collapsed: false });
export const setAnnPrefs = (prefs) => set("pia.annPrefs", prefs);
