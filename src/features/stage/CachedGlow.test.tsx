import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CachedGlow, CORE_SIZE, FIELD_HEIGHT, FIELD_WIDTH, parseColor } from "./CachedGlow";

function mockCanvas2d() {
  const clearRect = vi.fn();
  const snapshots: Uint8ClampedArray[] = [];
  const createImageData = vi.fn((width: number, height: number) => ({
    width,
    height,
    data: new Uint8ClampedArray(width * height * 4),
  }));
  const putImageData = vi.fn((image: ImageData) => {
    snapshots.push(new Uint8ClampedArray(image.data));
  });
  const context = {
    clearRect,
    createImageData,
    putImageData,
  };
  const createElementSpy = vi.spyOn(document, "createElement");
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
    context as unknown as ReturnType<HTMLCanvasElement["getContext"]>,
  );
  return { clearRect, createImageData, putImageData, snapshots, createElementSpy, context };
}

describe("CachedGlow 192x108 高斯抖动轻量化流体引擎", () => {
  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("解析 #hex 与 rgb/rgba 颜色并在非法输入时返回 null", () => {
    expect(parseColor("#789575")).toEqual([120, 149, 117]);
    expect(parseColor("#abc")).toEqual([170, 187, 204]);
    expect(parseColor("rgb(184 199 122)")).toEqual([184, 199, 122]);
    expect(parseColor("rgba(25, 54, 43, 0.8)")).toEqual([25, 54, 43]);
    expect(parseColor("not-a-color")).toBeNull();
  });

  it("field 画布使用 192x108 比例且无离屏 blur，animate={false} 仅绘 1 帧且零定时器", () => {
    vi.useFakeTimers();
    const { createImageData, putImageData, createElementSpy, context } = mockCanvas2d();

    const view = render(
      <CachedGlow
        kind="field"
        paletteKey="warm"
        animate={false}
        intensity="standard"
        primaryColor="#789575"
        vibrantColor="#b8c77a"
        ambientColor="#19362b"
        topColor="#213e33"
      />,
    );

    const root = view.container.firstElementChild as HTMLElement;
    const canvas = view.container.querySelector("canvas")!;
    expect(root).toHaveAttribute("data-cached", "true");
    expect(root).toHaveAttribute("data-animating", "false");
    expect(canvas.width).toBe(FIELD_WIDTH);
    expect(canvas.height).toBe(FIELD_HEIGHT);
    expect("filter" in context).toBe(false);
    expect(createElementSpy.mock.calls.filter(([tag]) => tag === "canvas")).toHaveLength(1);
    expect(createImageData).toHaveBeenCalledTimes(1);
    expect(putImageData).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(putImageData).toHaveBeenCalledTimes(1);
  });

  it("animate={true} 时按 67ms (~15 FPS) 推进帧并复用缓冲区，切回静止或卸载均立即停止", () => {
    vi.useFakeTimers();
    const { createImageData, putImageData } = mockCanvas2d();

    const view = render(
      <CachedGlow
        kind="field"
        paletteKey="warm"
        animate={true}
        intensity="standard"
        primaryColor="#789575"
        vibrantColor="#b8c77a"
        ambientColor="#19362b"
        topColor="#213e33"
      />,
    );

    const root = view.container.firstElementChild as HTMLElement;
    expect(root).toHaveAttribute("data-animating", "true");
    expect(putImageData).toHaveBeenCalledTimes(1);
    expect(createImageData).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);

    act(() => {
      vi.advanceTimersByTime(67);
    });
    expect(putImageData).toHaveBeenCalledTimes(2);
    expect(createImageData).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(134);
    });
    expect(putImageData).toHaveBeenCalledTimes(4);

    view.rerender(
      <CachedGlow
        kind="field"
        paletteKey="warm"
        animate={false}
        intensity="standard"
        primaryColor="#789575"
        vibrantColor="#b8c77a"
        ambientColor="#19362b"
        topColor="#213e33"
      />,
    );
    expect(root).toHaveAttribute("data-animating", "false");
    expect(putImageData).toHaveBeenCalledTimes(5);
    expect(vi.getTimerCount()).toBe(0);

    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(putImageData).toHaveBeenCalledTimes(5);

    view.rerender(
      <CachedGlow
        kind="field"
        paletteKey="warm"
        animate={true}
        intensity="standard"
        primaryColor="#789575"
        vibrantColor="#b8c77a"
        ambientColor="#19362b"
        topColor="#213e33"
      />,
    );
    expect(vi.getTimerCount()).toBe(1);
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("paletteKey 变更平滑插值，intensity='off' 清空且跳过绘制", () => {
    vi.useFakeTimers();
    const { clearRect, putImageData, snapshots } = mockCanvas2d();

    const view = render(
      <CachedGlow
        kind="field"
        paletteKey="track-1"
        animate={true}
        intensity="standard"
        primaryColor="rgb(0 0 0)"
        vibrantColor="rgb(0 0 0)"
        ambientColor="rgb(0 0 0)"
        topColor="rgb(0 0 0)"
      />,
    );
    expect(putImageData).toHaveBeenCalledTimes(1);

    view.rerender(
      <CachedGlow
        kind="field"
        paletteKey="track-2"
        animate={true}
        intensity="standard"
        primaryColor="rgb(200 100 50)"
        vibrantColor="rgb(200 100 50)"
        ambientColor="rgb(200 100 50)"
        topColor="rgb(200 100 50)"
      />,
    );
    act(() => {
      vi.advanceTimersByTime(500);
    });
    const midFrame = snapshots[snapshots.length - 1]!;
    // Find a bright pixel and confirm its red channel is interpolated strictly between 0 and 200
    let maxRed = 0;
    for (let i = 0; i < midFrame.length; i += 4) {
      if (midFrame[i + 3]! > 20 && midFrame[i]! > maxRed) {
        maxRed = midFrame[i]!;
      }
    }
    expect(maxRed).toBeGreaterThan(20);
    expect(maxRed).toBeLessThan(195);

    const putsBeforeOff = putImageData.mock.calls.length;
    view.rerender(
      <CachedGlow
        kind="field"
        paletteKey="track-2"
        animate={true}
        intensity="off"
        primaryColor="rgb(200 100 50)"
        vibrantColor="rgb(200 100 50)"
        ambientColor="rgb(200 100 50)"
        topColor="rgb(200 100 50)"
      />,
    );
    expect(clearRect).toHaveBeenCalledWith(0, 0, FIELD_WIDTH, FIELD_HEIGHT);
    expect(putImageData).toHaveBeenCalledTimes(putsBeforeOff);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("artwork-core 使用 128x128 并在边界平滑衰减到 0 透明、不启动定时器", () => {
    vi.useFakeTimers();
    const { putImageData, snapshots } = mockCanvas2d();

    const view = render(
      <CachedGlow
        kind="artwork-core"
        paletteKey="warm"
        animate={true}
        intensity="enhanced"
        primaryColor="#789575"
        vibrantColor="#b8c77a"
      />,
    );

    const root = view.container.firstElementChild as HTMLElement;
    const canvas = view.container.querySelector("canvas")!;
    expect(canvas.width).toBe(CORE_SIZE);
    expect(canvas.height).toBe(CORE_SIZE);
    expect(root).toHaveAttribute("data-animating", "false");
    expect(putImageData).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    const frame = snapshots[0]!;
    // Corner pixel must be completely transparent (zero hard circular/box border)
    expect(frame[3]).toBe(0);
    // Center pixel must have visible glow alpha
    const centerOffset = ((CORE_SIZE / 2) * CORE_SIZE + CORE_SIZE / 2) * 4;
    expect(frame[centerOffset + 3]).toBeGreaterThan(10);
  });

  it("prefers-reduced-motion 开启时禁止动态循环，仅渲染 1 帧静态画面", () => {
    vi.useFakeTimers();
    const { putImageData } = mockCanvas2d();
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => ({
        matches: true,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    );

    const view = render(
      <CachedGlow
        kind="field"
        paletteKey="warm"
        animate={true}
        intensity="standard"
      />,
    );

    const root = view.container.firstElementChild as HTMLElement;
    expect(root).toHaveAttribute("data-animating", "false");
    expect(putImageData).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("renderable={false} 时清理定时器并跳过 B/C 栅格化，恢复后立即绘制 C 且不累积定时器", () => {
    vi.useFakeTimers();
    const { putImageData, createImageData, snapshots } = mockCanvas2d();

    const kinds = ["field", "immersive-light", "immersive-dark", "artwork-core"] as const;
    for (const kind of kinds) {
      putImageData.mockClear();
      createImageData.mockClear();
      snapshots.length = 0;

      const view = render(
        <CachedGlow
          kind={kind}
          paletteKey="track-a"
          renderable={true}
          animate={kind !== "artwork-core"}
          intensity="standard"
          primaryColor="rgb(200 20 20)"
          vibrantColor="rgb(200 20 20)"
          ambientColor="rgb(200 20 20)"
          topColor="rgb(200 20 20)"
        />,
      );

      const root = view.container.firstElementChild as HTMLElement;
      expect(putImageData).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(kind === "artwork-core" ? 0 : 1);

      // Hide: timer cleared immediately, 0 putImageData while hidden across B and C
      putImageData.mockClear();
      view.rerender(
        <CachedGlow
          kind={kind}
          paletteKey="track-a"
          renderable={false}
          animate={kind !== "artwork-core"}
          intensity="standard"
          primaryColor="rgb(200 20 20)"
          vibrantColor="rgb(200 20 20)"
          ambientColor="rgb(200 20 20)"
          topColor="rgb(200 20 20)"
        />,
      );
      expect(root).toHaveAttribute("data-animating", "false");
      expect(vi.getTimerCount()).toBe(0);
      expect(putImageData).not.toHaveBeenCalled();

      view.rerender(
        <CachedGlow
          kind={kind}
          paletteKey="track-b"
          renderable={false}
          animate={kind !== "artwork-core"}
          intensity="standard"
          primaryColor="rgb(20 40 210)"
          vibrantColor="rgb(20 40 210)"
          ambientColor="rgb(20 40 210)"
          topColor="rgb(20 40 210)"
        />,
      );
      act(() => {
        vi.advanceTimersByTime(300);
      });

      view.rerender(
        <CachedGlow
          kind={kind}
          paletteKey="track-c"
          renderable={false}
          animate={kind !== "artwork-core"}
          intensity="standard"
          primaryColor="rgb(30 190 90)"
          vibrantColor="rgb(30 190 90)"
          ambientColor="rgb(30 190 90)"
          topColor="rgb(30 190 90)"
        />,
      );
      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(putImageData).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);

      // Restore on C: renders C immediately with dominant green channel
      snapshots.length = 0;
      view.rerender(
        <CachedGlow
          kind={kind}
          paletteKey="track-c"
          renderable={true}
          animate={kind !== "artwork-core"}
          intensity="standard"
          primaryColor="rgb(30 190 90)"
          vibrantColor="rgb(30 190 90)"
          ambientColor="rgb(30 190 90)"
          topColor="rgb(30 190 90)"
        />,
      );
      expect(putImageData).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(kind === "artwork-core" ? 0 : 1);
      expect(root).toHaveAttribute("data-animating", kind === "artwork-core" ? "false" : "true");

      const restoredFrame = snapshots[0]!;
      let maxGreen = 0;
      let maxRed = 0;
      for (let i = 0; i < restoredFrame.length; i += 4) {
        if (restoredFrame[i + 3]! > 10) {
          maxRed = Math.max(maxRed, restoredFrame[i]!);
          maxGreen = Math.max(maxGreen, restoredFrame[i + 1]!);
        }
      }
      expect(maxGreen).toBeGreaterThan(maxRed);

      // Rapid show/hide toggling must never accumulate timers
      for (let step = 0; step < 5; step += 1) {
        view.rerender(
          <CachedGlow
            kind={kind}
            paletteKey="track-c"
            renderable={false}
            animate={kind !== "artwork-core"}
            intensity="standard"
            primaryColor="rgb(30 190 90)"
            vibrantColor="rgb(30 190 90)"
            ambientColor="rgb(30 190 90)"
            topColor="rgb(30 190 90)"
          />,
        );
        expect(vi.getTimerCount()).toBe(0);
        view.rerender(
          <CachedGlow
            kind={kind}
            paletteKey="track-c"
            renderable={true}
            animate={kind !== "artwork-core"}
            intensity="standard"
            primaryColor="rgb(30 190 90)"
            vibrantColor="rgb(30 190 90)"
            ambientColor="rgb(30 190 90)"
            topColor="rgb(30 190 90)"
          />,
        );
        expect(vi.getTimerCount()).toBe(kind === "artwork-core" ? 0 : 1);
      }

      view.unmount();
      expect(vi.getTimerCount()).toBe(0);
      cleanup();
    }
  });

  it("初始挂载即 renderable={false} 时零绘制且零定时器，首次变为 true 后正常首绘", () => {
    vi.useFakeTimers();
    const { putImageData, createImageData } = mockCanvas2d();

    const view = render(
      <CachedGlow
        kind="field"
        paletteKey="startup-null"
        renderable={false}
        animate={true}
        intensity="standard"
        primaryColor="rgb(120 149 117)"
        vibrantColor="rgb(184 199 122)"
        ambientColor="rgb(25 54 43)"
        topColor="rgb(33 62 51)"
      />,
    );

    const root = view.container.firstElementChild as HTMLElement;
    expect(root).toHaveAttribute("data-cached", "true");
    expect(root).toHaveAttribute("data-animating", "false");
    expect(createImageData).not.toHaveBeenCalled();
    expect(putImageData).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    view.rerender(
      <CachedGlow
        kind="field"
        paletteKey="startup-true"
        renderable={true}
        animate={false}
        intensity="standard"
        primaryColor="rgb(120 149 117)"
        vibrantColor="rgb(184 199 122)"
        ambientColor="rgb(25 54 43)"
        topColor="rgb(33 62 51)"
      />,
    );

    expect(createImageData).toHaveBeenCalledTimes(1);
    expect(putImageData).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(root).toHaveAttribute("data-animating", "false");
  });
});
