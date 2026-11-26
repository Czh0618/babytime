import { ref } from "vue";

const STORAGE_KEY = "babytime.homeMode";

export type HomeMode = "classic" | "agent";

function read(): HomeMode {
  try {
    return localStorage.getItem(STORAGE_KEY) === "agent" ? "agent" : "classic";
  } catch {
    return "classic";
  }
}

/** 今天页布局偏好：只存本机，不同步、不进备份。 */
export const homeMode = ref<HomeMode>(read());

export function setHomeMode(mode: HomeMode): void {
  homeMode.value = mode;
  try {
    localStorage.setItem(STORAGE_KEY, mode);
  } catch {
    // 存不下就只在本次打开期间生效。
  }
}
