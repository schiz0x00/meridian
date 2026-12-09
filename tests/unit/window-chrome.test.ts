import { describe, expect, it } from "vitest";
import {
  MAC_TRAFFIC_LIGHT_POSITION,
  TITLEBAR_HEIGHT,
  windowChromeKind,
  windowChromeKindFromNavigator,
  windowChromeOptions,
  windowsOverlayColors,
} from "../../src/shared/window-chrome";
import { shouldDeliverEventWhileLocked } from "../../src/main/lock/gating";

describe("window chrome per platform", () => {
  it("maps Node platforms to a chrome kind", () => {
    expect(windowChromeKind("darwin")).toBe("mac");
    expect(windowChromeKind("win32")).toBe("windows");
    expect(windowChromeKind("linux")).toBe("system");
    expect(windowChromeKind("freebsd")).toBe("system");
  });

  it("maps browser platform strings to the same kinds", () => {
    expect(windowChromeKindFromNavigator("macOS")).toBe("mac");
    expect(windowChromeKindFromNavigator("MacIntel")).toBe("mac");
    expect(windowChromeKindFromNavigator("Windows")).toBe("windows");
    expect(windowChromeKindFromNavigator("Win32")).toBe("windows");
    expect(windowChromeKindFromNavigator("Linux")).toBe("system");
    expect(windowChromeKindFromNavigator("Linux x86_64")).toBe("system");
    expect(windowChromeKindFromNavigator("")).toBe("system");
  });

  it("macOS keeps the real traffic lights, centred in the title bar", () => {
    const options = windowChromeOptions("darwin", "dark");
    expect(options).toEqual({
      titleBarStyle: "hiddenInset",
      trafficLightPosition: MAC_TRAFFIC_LIGHT_POSITION,
    });
    // 16 px button row centred in the bar.
    expect(MAC_TRAFFIC_LIGHT_POSITION.y * 2 + 16).toBe(TITLEBAR_HEIGHT);
    // A frameless window would remove the traffic lights.
    expect(options).not.toHaveProperty("frame");
  });

  it("Windows gets a caption-button overlay in the theme's colours", () => {
    const dark = windowChromeOptions("win32", "dark");
    const light = windowChromeOptions("win32", "light");
    expect(dark).toEqual({
      titleBarStyle: "hidden",
      titleBarOverlay: windowsOverlayColors("dark"),
    });
    expect(light).toEqual({
      titleBarStyle: "hidden",
      titleBarOverlay: windowsOverlayColors("light"),
    });
    expect(windowsOverlayColors("dark").color).not.toBe(
      windowsOverlayColors("light").color,
    );
    // The title bar's bottom border stays visible under the overlay.
    expect(windowsOverlayColors("dark").height).toBe(TITLEBAR_HEIGHT - 1);
  });

  it("Linux and other platforms keep the desktop's own window frame", () => {
    expect(windowChromeOptions("linux", "dark")).toEqual({});
    expect(windowChromeOptions("freebsd", "light")).toEqual({});
  });

  it("the full-screen flag reaches the lock screen", () => {
    expect(
      shouldDeliverEventWhileLocked({ type: "window:state", fullscreen: true }),
    ).toBe(true);
  });
});
