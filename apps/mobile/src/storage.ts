import AsyncStorage from "@react-native-async-storage/async-storage";

export async function getJSON<T>(key: string): Promise<T | null> {
  try {
    const s = await AsyncStorage.getItem(key);
    return s ? (JSON.parse(s) as T) : null;
  } catch {
    return null;
  }
}

export async function setJSON(key: string, value: unknown): Promise<void> {
  try {
    await AsyncStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage full or unavailable: the app still works online.
  }
}

export async function remove(key: string): Promise<void> {
  try {
    await AsyncStorage.removeItem(key);
  } catch {}
}

export const keys = {
  me: "pos.me",
  storeId: "pos.storeId",
  outbox: "pos.outbox",
  modules: "pos.modules",
  catalog: (storeId: string) => `pos.catalog.${storeId}`,
};
