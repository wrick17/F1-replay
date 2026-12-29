import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { useUserPreferences } from "../../src/modules/replay/hooks/useUserPreferences";

test("old saved preferences keep their settings and gain sound and assist defaults", () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => JSON.stringify({ speed: 2, radioEnabled: false, view: "3d" }) } });
  try {
    const View = () => {
      const prefs = useUserPreferences();
      return <output>{JSON.stringify({ speed: prefs.speed, radioEnabled: prefs.radioEnabled, view: prefs.view, soundEnabled: prefs.soundEnabled, volume: prefs.volume, assists: prefs.assists })}</output>;
    };
    const html = renderToStaticMarkup(<View />);
    expect(html).toContain("&quot;speed&quot;:2");
    expect(html).toContain("&quot;radioEnabled&quot;:false");
    expect(html).toContain("&quot;view&quot;:&quot;3d&quot;");
    expect(html).toContain("&quot;soundEnabled&quot;:true");
    expect(html).toContain("&quot;volume&quot;:0.6");
    expect(html).toContain("&quot;assists&quot;:true");
  } finally {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});
