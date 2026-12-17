import { describe, expect, it } from "vitest";
import { calloutColor } from "./callouticons";

describe("calloutColor", () => {
  it("maps every documented callout type and alias to a colour group", () => {
    expect(calloutColor("note")).toBe("blue");
    expect(calloutColor("info")).toBe("blue");
    expect(calloutColor("todo")).toBe("blue");

    expect(calloutColor("abstract")).toBe("cyan");
    expect(calloutColor("summary")).toBe("cyan");
    expect(calloutColor("tldr")).toBe("cyan");

    expect(calloutColor("tip")).toBe("cyan");
    expect(calloutColor("hint")).toBe("cyan");
    expect(calloutColor("important")).toBe("cyan");

    expect(calloutColor("success")).toBe("green");
    expect(calloutColor("check")).toBe("green");
    expect(calloutColor("done")).toBe("green");

    expect(calloutColor("question")).toBe("orange");
    expect(calloutColor("help")).toBe("orange");
    expect(calloutColor("faq")).toBe("orange");

    expect(calloutColor("warning")).toBe("orange");
    expect(calloutColor("caution")).toBe("orange");
    expect(calloutColor("attention")).toBe("orange");

    expect(calloutColor("failure")).toBe("red");
    expect(calloutColor("fail")).toBe("red");
    expect(calloutColor("missing")).toBe("red");

    expect(calloutColor("danger")).toBe("red");
    expect(calloutColor("error")).toBe("red");
    expect(calloutColor("bug")).toBe("red");

    expect(calloutColor("example")).toBe("purple");

    expect(calloutColor("quote")).toBe("gray");
    expect(calloutColor("cite")).toBe("gray");
  });

  it("matches types case-insensitively", () => {
    expect(calloutColor("NOTE")).toBe(calloutColor("note"));
    expect(calloutColor("WaRnInG")).toBe(calloutColor("warning"));
    expect(calloutColor("Important")).toBe(calloutColor("important"));
  });

  it("falls back to note for unknown types and prototype property names", () => {
    const note = calloutColor("note");
    expect(calloutColor("my-type2")).toBe(note);
    expect(calloutColor("unknown")).toBe(note);
    expect(calloutColor("toString")).toBe(note);
    expect(calloutColor("constructor")).toBe(note);
  });
});
