import { beforeEach, describe, expect, it, vi } from "vitest";
import { getStored, removeStored, setStored } from "./storage";

class MemStorage {
  private m = new Map<string, string>();
  getItem(k: string) {
    return this.m.has(k) ? this.m.get(k)! : null;
  }
  setItem(k: string, v: string) {
    this.m.set(k, v);
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
  clear() {
    this.m.clear();
  }
}

const store = new MemStorage();
vi.stubGlobal("localStorage", store);

beforeEach(() => store.clear());

describe("storage migration helpers", () => {
  it("prefers the new key over the legacy key", () => {
    localStorage.setItem("linnet.accent", "#112233");
    localStorage.setItem("basalt.accent", "#ff0000");
    expect(getStored("linnet.accent", "basalt.accent")).toBe("#112233");
  });

  it("promotes a legacy value into the new key on first read", () => {
    localStorage.setItem("basalt-hotkeys", '{"a":"mod+k"}');
    expect(getStored("linnet-hotkeys", "basalt-hotkeys")).toBe('{"a":"mod+k"}');
    expect(localStorage.getItem("linnet-hotkeys")).toBe('{"a":"mod+k"}');
  });

  it("clears legacy values on setStored and removeStored so old values never resurrect", () => {
    localStorage.setItem("basalt.theme", "dark");
    setStored("linnet.theme", "basalt.theme", "light");
    expect(localStorage.getItem("linnet.theme")).toBe("light");
    expect(localStorage.getItem("basalt.theme")).toBeNull();
    expect(getStored("linnet.theme", "basalt.theme")).toBe("light");

    localStorage.setItem("basalt.theme", "dark");
    removeStored("linnet.theme", "basalt.theme");
    expect(getStored("linnet.theme", "basalt.theme")).toBeNull();
  });

  it("survives quota errors when promoting a legacy key", () => {
    localStorage.setItem("basalt.k", "saved");
    const spy = vi.spyOn(store, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceeded");
    });
    expect(getStored("linnet.k", "basalt.k")).toBe("saved");
    spy.mockRestore();
  });
});
