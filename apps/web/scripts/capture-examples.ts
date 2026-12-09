import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type Browser,
  type BrowserContext,
  chromium,
  type Locator,
  type Page,
} from 'playwright';
import {
  CAPTURE_DIR,
  CAPTURE_SCHEMES,
  captureManifest,
  captureSelector,
} from './capture/manifest';

const OVERLAY_EXAMPLES = {
  'alert-dialog': {
    focusPopup: true,
    mobileViewport: true,
    openAction: 'click',
    popupSlot: 'alert-dialog-popup',
    restoreFocus: true,
    transitionProperty: 'opacity',
    triggerSlot: 'alert-dialog-trigger',
  },
  combobox: {
    focusPopup: false,
    mobileViewport: false,
    openAction: 'fill',
    popupSlot: 'combobox-popup',
    restoreFocus: true,
    transitionProperty: 'opacity',
    triggerSlot: 'combobox-input',
  },
  command: {
    focusPopup: true,
    mobileViewport: false,
    openAction: 'click',
    popupSlot: 'command-dialog-popup',
    restoreFocus: true,
    transitionProperty: 'opacity',
    triggerSlot: 'command-dialog-trigger',
  },
  'context-menu': {
    focusPopup: false,
    mobileViewport: false,
    openAction: 'right-click',
    popupSlot: 'context-menu-popup',
    restoreFocus: false,
    transitionProperty: 'opacity',
    triggerSlot: 'context-menu-trigger',
  },
  dialog: {
    focusPopup: true,
    mobileViewport: true,
    openAction: 'click',
    popupSlot: 'dialog-popup',
    restoreFocus: true,
    transitionProperty: 'opacity',
    triggerSlot: 'dialog-trigger',
  },
  drawer: {
    focusPopup: true,
    mobileViewport: true,
    openAction: 'click',
    popupSlot: 'drawer-popup',
    restoreFocus: true,
    transitionProperty: 'transform',
    triggerSlot: 'drawer-trigger',
  },
  'dropdown-menu': {
    focusPopup: true,
    mobileViewport: false,
    openAction: 'click',
    popupSlot: 'menu-popup',
    restoreFocus: true,
    transitionProperty: 'opacity',
    triggerSlot: 'menu-trigger',
  },
  'hover-card': {
    focusPopup: false,
    mobileViewport: false,
    openAction: 'hover',
    popupSlot: 'preview-card-content',
    positionerSlot: 'preview-card-positioner',
    restoreFocus: false,
    transitionProperty: 'opacity',
    triggerSlot: 'preview-card-trigger',
  },
  menubar: {
    focusPopup: true,
    mobileViewport: false,
    openAction: 'click',
    popupSlot: 'menubar-content',
    restoreFocus: true,
    transitionProperty: 'opacity',
    triggerSlot: 'menubar-trigger',
  },
  'navigation-menu': {
    focusPopup: false,
    mobileViewport: false,
    openAction: 'click',
    popupSlot: 'navigation-menu-popup',
    restoreFocus: true,
    transitionProperty: 'opacity',
    triggerSlot: 'navigation-menu-trigger',
  },
  popover: {
    focusPopup: false,
    mobileViewport: false,
    openAction: 'click',
    popupSlot: 'popover-popup',
    restoreFocus: true,
    transitionProperty: 'opacity',
    triggerSlot: 'popover-trigger',
  },
  select: {
    focusPopup: true,
    mobileViewport: false,
    openAction: 'click',
    popupSlot: 'select-popup',
    restoreFocus: true,
    transitionProperty: 'opacity',
    triggerSlot: 'select-trigger',
  },
  sheet: {
    focusPopup: true,
    mobileViewport: true,
    openAction: 'click',
    popupSlot: 'sheet-popup',
    restoreFocus: true,
    transitionProperty: 'opacity',
    triggerSlot: 'sheet-trigger',
  },
  tooltip: {
    focusPopup: false,
    mobileViewport: false,
    openAction: 'hover',
    popupSlot: 'tooltip-popup',
    positionerSlot: 'tooltip-positioner',
    restoreFocus: false,
    transitionProperty: 'opacity',
    triggerSlot: 'tooltip-trigger',
  },
} as const;

type OverlayExample = keyof typeof OVERLAY_EXAMPLES;
type OverlayOpenAction = 'click' | 'fill' | 'hover' | 'right-click';

/** The point inside a Context Menu trigger a right click lands on. */
const CONTEXT_MENU_POINT = { x: 20, y: 16 };

type OverlayExampleConfig = {
  focusPopup: boolean;
  mobileViewport: boolean;
  openAction: OverlayOpenAction;
  popupSlot: string;
  positionerSlot?: string;
  restoreFocus: boolean;
  transitionProperty: string;
  triggerSlot: string;
};

const isOverlayExample = (example: string): example is OverlayExample =>
  Object.hasOwn(OVERLAY_EXAMPLES, example);

/**
 * Overlays that animate their popup through Motion instead of a CSS
 * transition, so the seam asserts an exit that outlives the open state.
 */
const MOTION_OVERLAYS = new Set<OverlayExample>([
  'alert-dialog',
  'combobox',
  'command',
  'context-menu',
  'dialog',
  'dropdown-menu',
  'hover-card',
  'menubar',
  'navigation-menu',
  'popover',
  'select',
  'sheet',
  'tooltip',
]);

type PopupExitProof = { durations: number[]; ending: boolean; faded: boolean };

/**
 * Record a popup's closing state before it leaves the DOM, so an exit that
 * finishes between two protocol calls cannot hide from the seam.
 */
const watchPopupExit = async (page: Page, selector: string) => {
  await page.evaluate((popupSelector: string) => {
    const proof = { durations: [] as number[], ending: false, faded: false };
    (window as unknown as { popupExitProof: PopupExitProof }).popupExitProof =
      proof;

    const inspect = (element: Element | null) => {
      if (!(element instanceof HTMLElement)) {
        return;
      }

      if (
        element.hasAttribute('data-ending-style') ||
        element.hasAttribute('data-closed')
      ) {
        proof.ending = true;
        proof.durations = getComputedStyle(element)
          .transitionDuration.split(',')
          .map((value) => Number.parseFloat(value));
      }

      const opacity = Number.parseFloat(element.style.opacity);
      if (Number.isFinite(opacity) && opacity < 0.99) {
        proof.faded = true;
      }
    };

    const observer = new MutationObserver((records) => {
      inspect(document.querySelector(popupSelector));
      for (const record of records) {
        if (
          record.target instanceof Element &&
          record.target.matches(popupSelector)
        ) {
          inspect(record.target);
        }
      }
    });
    observer.observe(document.body, {
      attributeFilter: ['data-closed', 'data-ending-style', 'style'],
      attributes: true,
      childList: true,
      subtree: true,
    });
    (
      window as unknown as { popupExitObserver: MutationObserver }
    ).popupExitObserver = observer;
  }, selector);
};

/** Read the exit a popup went through and stop watching it. */
const readPopupExit = async (page: Page) =>
  page.evaluate(() => {
    (
      window as unknown as { popupExitObserver?: MutationObserver }
    ).popupExitObserver?.disconnect();
    return (window as unknown as { popupExitProof: PopupExitProof })
      .popupExitProof;
  });

/** Motion overlays that keep their popup mounted while it is hidden. */
const isKeptMountedOverlay = (example: OverlayExample) =>
  example === 'hover-card' || example === 'tooltip';

/**
 * Poll an element's computed opacity while an action runs, then for a short
 * settle window. Polling from the harness keeps sampling off the page's own
 * frame scheduler, which a busy capture can starve.
 */
const sampleOpacityWhile = async (
  target: Locator,
  action: () => Promise<void>,
  settleMs = 600
): Promise<number[]> => {
  const samples: number[] = [];
  const state: { running: boolean } = { running: true };
  const poll = (async () => {
    while (state.running) {
      try {
        // biome-ignore lint/performance/noAwaitInLoops: one sample at a time keeps readings ordered
        const opacity = await target.evaluate((element) =>
          Number.parseFloat(getComputedStyle(element).opacity)
        );
        samples.push(opacity);
      } catch {
        // The action may detach the popup; keep the samples already taken.
      }
      await new Promise((resolve) => setTimeout(resolve, 16));
    }
  })();

  try {
    await action();
    await new Promise((resolve) => setTimeout(resolve, settleMs));
  } finally {
    state.running = false;
    await poll;
  }

  return samples;
};

/** Poll a popup until its computed opacity reaches the expected value. */
const waitForOpacity = async (
  page: Page,
  selector: string,
  expected: number,
  label: string
) => {
  try {
    await page.waitForFunction(
      ({ elementSelector, value }) => {
        const element = document.querySelector(elementSelector);
        if (!element) {
          return false;
        }

        return (
          Math.abs(
            Number.parseFloat(getComputedStyle(element).opacity) - value
          ) < 0.01
        );
      },
      { elementSelector: selector, value: expected },
      { timeout: 5000 }
    );
  } catch (error) {
    throw new Error(`${label} did not reach opacity ${expected}`, {
      cause: error,
    });
  }
};

const openOverlay = async (trigger: Locator, action: OverlayOpenAction) => {
  if (action === 'fill') {
    await trigger.fill('status');
    return;
  }

  if (action === 'hover') {
    await trigger.hover();
    return;
  }

  await trigger.click(
    action === 'right-click'
      ? { button: 'right', position: CONTEXT_MENU_POINT }
      : undefined
  );
};

/** Open an overlay, retrying so a cold dev server can finish hydrating. */
const openOverlayWhenReady = async (
  page: Page,
  trigger: Locator,
  popup: Locator,
  action: OverlayOpenAction
): Promise<void> => {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: attempts are ordered so a cold page can hydrate between them
    await openOverlay(trigger, action);

    try {
      await popup.waitFor({ state: 'visible', timeout: 3000 });
      return;
    } catch {
      await page.mouse.move(0, 0);
    }
  }

  await openOverlay(trigger, action);
  await popup.waitFor({ state: 'visible' });
};

const waitForValueIncrease = async (
  page: Page,
  selector: string,
  previousValue: number
) => {
  await page.waitForFunction(
    ({ rootSelector, value }) => {
      const nextValue = Number(
        document.querySelector(rootSelector)?.getAttribute('aria-valuenow')
      );
      return Number.isFinite(nextValue) && nextValue > value;
    },
    { rootSelector: selector, value: previousValue },
    { timeout: 5000 }
  );
};

const waitForIndicatorWidthIncrease = async (
  page: Page,
  selector: string,
  previousWidth: number
) => {
  await page.waitForFunction(
    ({ indicatorSelector, width }) => {
      const indicator = document.querySelector(indicatorSelector);
      return (
        indicator instanceof HTMLElement &&
        indicator.getBoundingClientRect().width > width + 1
      );
    },
    { indicatorSelector: selector, width: previousWidth },
    { timeout: 5000 }
  );
};

/**
 * The scale a computed transform currently shows. A resting element reports
 * `none`, which is the identity.
 */
const scaleOf = (element: Element): number => {
  const style = getComputedStyle(element);

  if (style.scale !== 'none') {
    return Number.parseFloat(style.scale);
  }

  if (style.transform === 'none') {
    return 1;
  }

  const matrix = style.transform.match(/^matrix\(([^)]+)\)$/)?.[1]?.split(',');
  if (!matrix || matrix.length < 4) {
    return Number.parseFloat(style.transform);
  }

  const [a = '1', b = '0'] = matrix;
  return Math.hypot(Number(a), Number(b));
};

/** Poll a rendered element until its sampled scale satisfies a predicate. */
const waitForScale = async (
  target: Locator,
  predicate: (scale: number) => boolean,
  label: string,
  timeout = 5000
): Promise<number> => {
  const deadline = Date.now() + timeout;
  let scale = await target.evaluate(scaleOf);

  while (!predicate(scale)) {
    if (Date.now() >= deadline) {
      throw new Error(`${label} did not reach its scale (last ${scale})`);
    }

    // biome-ignore lint/performance/noAwaitInLoops: one element is sampled at a time so scale readings stay ordered
    await new Promise((resolve) => setTimeout(resolve, 16));
    scale = await target.evaluate(scaleOf);
  }

  return scale;
};

/** The height a rendered element currently occupies. */
const heightOf = (element: Element): number =>
  element.getBoundingClientRect().height;

/** The left edge a rendered element currently occupies. */
const leftOf = (element: Element): number =>
  element.getBoundingClientRect().left;

/** Poll a rendered element until its height satisfies a predicate. */
const waitForHeight = async (
  target: Locator,
  predicate: (height: number) => boolean,
  label: string,
  timeout = 5000
): Promise<number> => {
  const deadline = Date.now() + timeout;
  let height = await target.evaluate(heightOf);

  while (!predicate(height)) {
    if (Date.now() >= deadline) {
      throw new Error(`${label} did not reach its height (last ${height})`);
    }

    // biome-ignore lint/performance/noAwaitInLoops: one element is sampled at a time so height readings stay ordered
    await new Promise((resolve) => setTimeout(resolve, 16));
    height = await target.evaluate(heightOf);
  }

  return height;
};

/** Poll an element until its left edge satisfies a predicate. */
const waitForLeft = async (
  target: Locator,
  predicate: (left: number) => boolean,
  label: string,
  timeout = 5000
): Promise<number> => {
  const deadline = Date.now() + timeout;
  let left = await target.evaluate(leftOf);

  while (!predicate(left)) {
    if (Date.now() >= deadline) {
      throw new Error(`${label} did not reach its left edge (last ${left})`);
    }

    // biome-ignore lint/performance/noAwaitInLoops: one element is sampled at a time so movement stays ordered
    await new Promise((resolve) => setTimeout(resolve, 16));
    left = await target.evaluate(leftOf);
  }

  return left;
};

type Bounds = { height: number; left: number; top: number; width: number };

/** The box a rendered element occupies, or null when it is not laid out. */
const boundsOf = async (target: Locator): Promise<Bounds | null> => {
  const box = await target.boundingBox();

  return (
    box && { height: box.height, left: box.x, top: box.y, width: box.width }
  );
};

/** Throw unless two boxes coincide within a pixel of measurement noise. */
const expectSameBounds = (
  actual: Bounds | null,
  expected: Bounds | null,
  label: string
) => {
  if (!(actual && expected)) {
    throw new Error(`${label} has no rendered box`);
  }

  const tolerance = 1.5;
  for (const key of ['height', 'left', 'top', 'width'] as const) {
    if (Math.abs(actual[key] - expected[key]) > tolerance) {
      throw new Error(
        `${label} sits ${key}=${actual[key]} instead of ${expected[key]}`
      );
    }
  }
};

/** A CSS-pixel box used to clip a page screenshot. */
type ClipBox = { height: number; width: number; x: number; y: number };

/** The smallest box containing both boxes. */
const unionClipBox = (a: ClipBox, b: ClipBox): ClipBox => {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  const right = Math.max(a.x + a.width, b.x + b.width);
  const bottom = Math.max(a.y + a.height, b.y + b.height);

  return { height: bottom - y, width: right - x, x, y };
};

/** Clamp a box to the capture viewport so no screenshot region falls outside it. */
const clampClipBox = (
  box: ClipBox,
  viewportWidth = 1440,
  viewportHeight = 1000
): ClipBox => {
  const x = Math.max(0, Math.floor(box.x));
  const y = Math.max(0, Math.floor(box.y));
  const right = Math.min(viewportWidth, Math.ceil(box.x + box.width));
  const bottom = Math.min(viewportHeight, Math.ceil(box.y + box.height));

  return { height: bottom - y, width: right - x, x, y };
};

/**
 * Sample an element's visual box every frame for a short window, so a size
 * change can be told apart from an abrupt jump. The layout width is sampled
 * beside the painted one because a scale animation shrinks the painted box
 * without changing the width the popup actually occupies.
 */
const sampleBoxes = (
  page: Page,
  selector: string,
  durationMs = 400
): Promise<{ height: number; layoutWidth: number; width: number }[]> =>
  page.evaluate(
    ({ selector: target, duration }) =>
      new Promise<{ height: number; layoutWidth: number; width: number }[]>(
        (resolve) => {
          const element = document.querySelector(target);

          if (!element) {
            resolve([]);
            return;
          }

          const samples: {
            height: number;
            layoutWidth: number;
            width: number;
          }[] = [];
          const start = performance.now();

          const tick = () => {
            const box = element.getBoundingClientRect();
            samples.push({
              height: box.height,
              layoutWidth: (element as HTMLElement).offsetWidth,
              width: box.width,
            });

            if (performance.now() - start < duration) {
              requestAnimationFrame(tick);
            } else {
              resolve(samples);
            }
          };

          requestAnimationFrame(tick);
        }
      ),
    { duration: durationMs, selector }
  );

/** Whether a computed transform is the identity, so no travel is applied. */
const isIdentityTransform = (transform: string): boolean => {
  if (transform === 'none') {
    return true;
  }

  const matrix = transform.match(/^matrix\(([^)]+)\)$/)?.[1]?.split(',');
  if (matrix?.length !== 6) {
    return false;
  }

  const [a = 'NaN', b, c, d, e, f] = matrix;

  return (
    Number(a) === 1 &&
    Number(b) === 0 &&
    Number(c) === 0 &&
    Number(d) === 1 &&
    Number(e) === 0 &&
    Number(f) === 0
  );
};

/** The frames a toggle is sampled for, enough to cover a spring settling. */
const SAMPLE_FRAMES = 30;

type MotionSample = { checked: string | null; samples: number[] };

/**
 * Toggle an Example's label and sample its motion target every frame inside
 * the page, so a fast spring is observed even when the round trip is slow.
 */
const toggleAndSample = (
  preview: Locator,
  selector: string,
  mode: 'scale' | 'translateX'
): Promise<MotionSample> =>
  preview.evaluate(
    (root, options) => {
      const read = (): number => {
        const element = root.querySelector(options.selector);
        const identity = options.mode === 'scale' ? 1 : 0;
        if (!(element instanceof HTMLElement)) {
          return identity;
        }
        const style = getComputedStyle(element);
        if (options.mode === 'scale') {
          if (style.scale !== 'none') {
            return Number.parseFloat(style.scale);
          }
          if (style.transform === 'none') {
            return 1;
          }
        } else if (style.transform === 'none') {
          return 0;
        }
        const matrix = style.transform
          .match(/^matrix\(([^)]+)\)$/)?.[1]
          ?.split(',');
        if (!matrix) {
          return identity;
        }
        return options.mode === 'scale'
          ? Math.hypot(Number(matrix[0]), Number(matrix[1]))
          : Number.parseFloat(matrix[4] ?? '0');
      };
      const control = root.querySelector('[role="checkbox"], [role="switch"]');
      const label = root.querySelector('label');
      label?.click();

      return new Promise<MotionSample>((resolve) => {
        const samples: number[] = [];
        const tick = () => {
          samples.push(read());
          if (samples.length < options.frames) {
            requestAnimationFrame(tick);
            return;
          }
          resolve({
            checked: control?.getAttribute('aria-checked') ?? null,
            samples,
          });
        };
        requestAnimationFrame(tick);
      });
    },
    { frames: SAMPLE_FRAMES, mode, selector }
  );

const webDir = join(import.meta.dirname, '..');
const outputDir = join(webDir, CAPTURE_DIR);
const port = Number(process.env.VISUAL_PORT ?? 3210);

/** The docs server to capture, either external or started for this run. */
type Server = {
  baseUrl: string;
  stop: () => Promise<void>;
};

/**
 * Fail before spawning anything when the browser or dev server cannot run,
 * so a broken environment never destroys existing proof captures.
 */
const preflight = () => {
  const browserPath = chromium.executablePath();

  if (!existsSync(browserPath)) {
    throw new Error(
      `Chromium is not installed (expected at ${browserPath}). Run \`bunx playwright install chromium\` from apps/web (CI installs it for you), then retry.`
    );
  }

  const nextPath = join(webDir, 'node_modules/.bin/next');

  if (!existsSync(nextPath)) {
    throw new Error(
      `Next.js dev server binary not found at ${nextPath}. Run \`bun install\` from the repository root, then retry.`
    );
  }
};

/** Poll an origin until it answers, so a cold dev server is not a failure. */
const waitForServer = async (
  url: string,
  timeoutMs = 300_000,
  deadline = Date.now() + timeoutMs,
  childExit?: () => string | null
): Promise<void> => {
  const exited = childExit?.();

  if (exited) {
    throw new Error(`${url} never answered: dev server ${exited}`);
  }

  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(Math.min(deadline - Date.now(), 120_000)),
    });
    if (response.ok) {
      return;
    }
  } catch {
    // The server has not finished booting; poll again.
  }

  if (Date.now() >= deadline) {
    throw new Error(`${url} did not answer within ${timeoutMs}ms`);
  }

  await new Promise((resolve) => setTimeout(resolve, 1000));
  await waitForServer(url, timeoutMs, deadline, childExit);
};

/** Reuse a running docs app when given one, otherwise start it from source. */
const startServer = async (): Promise<Server> => {
  const externalBaseUrl = process.env.VISUAL_BASE_URL;

  if (externalBaseUrl) {
    await waitForServer(`${externalBaseUrl}/docs/zen`);
    return { baseUrl: externalBaseUrl, stop: async () => undefined };
  }

  const child = spawn(
    join(webDir, 'node_modules/.bin/next'),
    ['dev', '--port', String(port)],
    {
      cwd: webDir,
      detached: true,
      env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1' },
      stdio: 'inherit',
    }
  );
  const baseUrl = `http://localhost:${port}`;
  let exitInfo: string | null = null;
  const exited = new Promise<void>((resolve) => {
    child.once('exit', (code, signal) => {
      exitInfo = `exited (code ${code}, signal ${signal})`;
      resolve();
    });
    child.once('error', (error) => {
      exitInfo = `failed to start (${error instanceof Error ? error.message : String(error)})`;
      resolve();
    });
  });
  const killGroup = (signal: NodeJS.Signals) => {
    if (child.pid === undefined) {
      child.kill(signal);
      return;
    }

    try {
      process.kill(-child.pid, signal);
    } catch {
      child.kill(signal);
    }
  };
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) {
      return;
    }

    killGroup('SIGTERM');
    const graceful = await Promise.race([
      exited.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5000)),
    ]);

    if (!graceful) {
      killGroup('SIGKILL');
      await exited;
    }
  };

  try {
    await waitForServer(`${baseUrl}/docs/zen`, 300_000, undefined, () => {
      if (exitInfo !== null) {
        return exitInfo;
      }

      return child.exitCode !== null || child.signalCode !== null
        ? `exited (code ${child.exitCode}, signal ${child.signalCode})`
        : null;
    });
  } catch (error) {
    await stop();
    throw error;
  }

  return { baseUrl, stop };
};

/**
 * Screenshot every zen Example in both schemes. Pixel differences are never
 * compared: the run fails only when a page or its preview cannot be captured.
 */
const main = async () => {
  const manifest = await captureManifest(webDir);
  const requested = process.env.VISUAL_EXAMPLES?.split(',')
    .map((example) => example.trim())
    .filter(Boolean);
  const captures = requested?.length
    ? manifest.filter(({ example }) => requested.includes(example))
    : manifest;
  const expected = captures.length * CAPTURE_SCHEMES.length;

  preflight();

  let server: Server | undefined;
  let browser: Browser | undefined;
  const failures: string[] = [];

  /** Close the browser and dev server, letting neither failure mask the other. */
  const teardown = async () => {
    await Promise.allSettled([
      browser?.close() ?? Promise.resolve(),
      server?.stop() ?? Promise.resolve(),
    ]);
  };
  const onSignal = (signal: NodeJS.Signals) => {
    teardown().finally(() => {
      process.exit(signal === 'SIGINT' ? 130 : 143);
    });
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  /** Open an Example page with the browser's reduced-motion preference set. */
  const openReducedMotionPage = async (
    route: string,
    colorScheme: (typeof CAPTURE_SCHEMES)[number]
  ) => {
    if (!(browser && server)) {
      throw new Error('Capture browser/server not started');
    }

    const activeBrowser = browser;
    const activeServer = server;
    const context = await activeBrowser.newContext({
      colorScheme,
      reducedMotion: 'reduce',
    });
    const page = await context.newPage();
    await page.goto(`${activeServer.baseUrl}${route}`, { waitUntil: 'load' });
    await page.waitForLoadState('networkidle');
    return { context, page };
  };

  /** Capture every Example in one scheme, reusing one page for the whole run. */
  const captureScheme = async (scheme: (typeof CAPTURE_SCHEMES)[number]) => {
    if (!(browser && server)) {
      throw new Error('Capture browser/server not started');
    }

    const activeBrowser = browser;
    const activeServer = server;
    await mkdir(join(outputDir, scheme), { recursive: true });

    let context: BrowserContext | undefined;
    let page: Page;

    try {
      context = await activeBrowser.newContext({
        colorScheme: scheme,
        deviceScaleFactor: 1,
        viewport: { height: 1000, width: 1440 },
      });
      await context.addInitScript(
        (theme) => window.localStorage.setItem('theme', theme),
        scheme
      );

      page = await context.newPage();
    } catch (error) {
      await context?.close().catch(() => undefined);
      throw error;
    }

    page.setDefaultTimeout(60_000);

    for (const { example, route } of captures) {
      console.log(`${scheme}/${example}: start`);

      try {
        // biome-ignore lint/performance/noAwaitInLoops: one page navigates at a time, keeping captures ordered and memory-bounded
        await page.goto(`${activeServer.baseUrl}${route}`, {
          waitUntil: 'load',
        });
        await page.waitForLoadState('networkidle');
        await page.waitForFunction(
          (dark) =>
            document.documentElement.classList.contains('dark') === dark,
          scheme === 'dark'
        );
        await page.evaluate(() => document.fonts.ready.then(() => undefined));

        const preview = page.locator(captureSelector(example));
        await preview.waitFor({ state: 'visible' });

        let heroOverlayExample: OverlayExample | undefined;
        let heroPopupSelector = '';
        let heroTrigger: Locator | undefined;
        let heroOpenAction: OverlayOpenAction = 'click';
        let heroClip: ClipBox | undefined;

        if (example === 'accordion' || example === 'collapsible') {
          await page.waitForLoadState('networkidle');
          const panelSlot =
            example === 'accordion' ? 'accordion-panel' : 'collapsible-panel';
          const trigger = preview
            .locator(`[data-slot="${example}-trigger"]`)
            .first();
          const panel = preview.locator(`[data-slot="${panelSlot}"]`).first();
          const triggerSelector = `${captureSelector(example)} [data-slot="${example}-trigger"]`;
          const panelSelector = `${captureSelector(example)} [data-slot="${panelSlot}"]`;
          const clickAndExpect = async (expanded: boolean) => {
            await trigger.click();
            try {
              await page.waitForFunction(
                ({ selector, value }) =>
                  document
                    .querySelector(selector)
                    ?.getAttribute('aria-expanded') === String(value),
                { selector: triggerSelector, value: expanded },
                { timeout: 5000 }
              );
            } catch (error) {
              const actual = await trigger.getAttribute('aria-expanded');
              throw new Error(
                `${example} expected expanded=${expanded}, got ${actual}`,
                { cause: error }
              );
            }
          };
          const expectUnclipped = async (label: string) => {
            const overflow = await panel.evaluate(
              (element) => getComputedStyle(element).overflow
            );
            if (overflow === 'hidden') {
              throw new Error(`${label} still clips its nested content`);
            }
          };
          const expectPanelState = async (expanded: boolean, label: string) => {
            if (
              (await trigger.getAttribute('aria-expanded')) !== String(expanded)
            ) {
              throw new Error(`${label} did not keep aria-expanded`);
            }
          };
          const openHeight = async () => {
            await clickAndExpect(true);
            await waitForHeight(
              panel,
              (height) => height > 1,
              `${example} open`
            );
            await page.waitForTimeout(700);

            return panel.evaluate(heightOf);
          };
          const closeHeight = async () => {
            await clickAndExpect(false);
            await waitForHeight(
              panel,
              (height) => height <= 1,
              `${example} close`
            );
          };

          const expandedHeight = await openHeight();
          if (expandedHeight <= 1) {
            throw new Error(`${example} never reached an open height`);
          }
          await expectUnclipped(`${example} open`);
          await closeHeight();

          const interruption = await page.evaluate(
            async ({ midHeight, panelTarget, triggerTarget }) => {
              const trigger = document.querySelector(triggerTarget);
              const panelElement = document.querySelector(panelTarget);
              if (
                !(
                  trigger instanceof HTMLElement &&
                  panelElement instanceof HTMLElement
                )
              ) {
                throw new Error('The expandable is not rendered');
              }

              const frame = () =>
                new Promise((resolve) =>
                  requestAnimationFrame(() => resolve(0))
                );
              const height = () => panelElement.getBoundingClientRect().height;
              const expanded = () =>
                trigger.getAttribute('aria-expanded') === 'true';
              const waitFor = async (
                predicate: () => boolean,
                message: string
              ) => {
                const deadline = performance.now() + 2000;

                while (!predicate()) {
                  if (performance.now() > deadline) {
                    throw new Error(message);
                  }
                  // biome-ignore lint/performance/noAwaitInLoops: frames are sampled in order to keep the height continuous
                  await frame();
                }
              };
              const sample = async (count: number) => {
                const clips: string[] = [];
                const heights: number[] = [];

                for (let index = 0; index < count; index += 1) {
                  // biome-ignore lint/performance/noAwaitInLoops: frames are sampled in order to keep the height continuous
                  await frame();
                  clips.push(getComputedStyle(panelElement).overflow);
                  heights.push(height());
                }

                return { clips, heights };
              };
              const toggleAndSample = async (count: number) => {
                const before = await sample(2);
                trigger.click();
                const after = await sample(count);

                return {
                  clips: [...before.clips, ...after.clips],
                  samples: [...before.heights, ...after.heights],
                };
              };

              trigger.click();
              await waitFor(expanded, 'The expandable did not open');
              await waitFor(
                () => height() > midHeight,
                'The expandable never reached a mid-open height'
              );

              const beforeClose = height();
              const closing = await toggleAndSample(4);
              const beforeReopen = height();
              const reopening = await toggleAndSample(10);

              return {
                beforeClose,
                beforeReopen,
                closing: closing.samples,
                closingClips: closing.clips,
                reopening: reopening.samples,
                reopeningClips: reopening.clips,
              };
            },
            {
              midHeight: expandedHeight * 0.25,
              panelTarget: panelSelector,
              triggerTarget: triggerSelector,
            }
          );

          const {
            beforeClose,
            beforeReopen,
            closing,
            closingClips,
            reopening,
            reopeningClips,
          } = interruption;
          const reversal = 2;
          const releasedClip = (heights: number[], clips: string[]) =>
            clips.filter(
              (clip, index) =>
                index >= reversal &&
                (heights[index] ?? 0) < expandedHeight * 0.9 &&
                clip !== 'hidden'
            );

          if (
            (closing[reversal - 1] ?? 0) <= expandedHeight * 0.1 ||
            (closing[reversal - 1] ?? 0) >= expandedHeight * 0.97
          ) {
            throw new Error(`${example} did not close from a mid-open height`);
          }
          if (
            (closing.at(-1) ?? beforeClose) >=
            (closing[reversal - 1] ?? 0) - 1
          ) {
            throw new Error(`${example} did not move down while closing`);
          }
          if ((reopening[reversal - 1] ?? 0) >= expandedHeight * 0.5) {
            throw new Error(
              `${example} did not reopen from a mid-close height`
            );
          }
          if (
            (reopening.at(-1) ?? beforeReopen) <=
            (reopening[reversal] ?? 0) + 5
          ) {
            throw new Error(`${example} did not move up while reopening`);
          }
          if (releasedClip(closing, closingClips).length > 0) {
            throw new Error(`${example} released its clip as it closed`);
          }
          if (releasedClip(reopening, reopeningClips).length > 0) {
            throw new Error(
              `${example} released its clip while reopening mid-close`
            );
          }

          await waitForHeight(
            panel,
            (height) => height >= expandedHeight * 0.9,
            `${example} settle open after interruption`
          );
          await page.waitForTimeout(300);
          await expectPanelState(true, `${example} after interruption`);
          await expectUnclipped(`${example} after interruption`);

          await closeHeight();
          await page.waitForTimeout(300);
          await expectPanelState(false, `${example} closed`);

          const { context: reducedContext, page: reducedPage } =
            await openReducedMotionPage(route, scheme);
          try {
            const reducedPreview = reducedPage.locator(
              captureSelector(example)
            );
            const reducedTrigger = reducedPreview
              .locator(`[data-slot="${example}-trigger"]`)
              .first();
            const reducedPanel = reducedPreview
              .locator(`[data-slot="${panelSlot}"]`)
              .first();
            await reducedTrigger.click();
            try {
              await reducedPage.waitForFunction(
                (selector) =>
                  document
                    .querySelector(selector)
                    ?.getAttribute('aria-expanded') === 'true',
                triggerSelector,
                { timeout: 5000 }
              );
            } catch (error) {
              throw new Error(`${example} did not open with reduced motion`, {
                cause: error,
              });
            }
            const reducedOpenHeight = await waitForHeight(
              reducedPanel,
              (height) => height > 1,
              `${example} reduced-motion open`,
              500
            );
            if (reducedOpenHeight < expandedHeight * 0.9) {
              throw new Error(
                `${example} travelled to ${reducedOpenHeight} with reduced motion`
              );
            }
            const reducedState = await reducedPanel.evaluate((element) => {
              const style = getComputedStyle(element);
              return {
                durations: style.transitionDuration,
                overflow: style.overflow,
                property: style.transitionProperty,
              };
            });
            const moving = reducedState.durations
              .split(',')
              .some((duration) => Number.parseFloat(duration) > 0);
            if (reducedState.property !== 'none' && moving) {
              throw new Error(
                `${example} retains a transition with reduced motion`
              );
            }
            if (reducedState.overflow === 'hidden') {
              throw new Error(
                `${example} clips content with reduced motion when open`
              );
            }
            if (
              !(await reducedTrigger.evaluate(
                (element) => element === document.activeElement
              ))
            ) {
              throw new Error(
                `${example} lost trigger focus with reduced motion`
              );
            }
            await reducedTrigger.click();
            await reducedPage.waitForFunction(
              (selector) =>
                document
                  .querySelector(selector)
                  ?.getAttribute('aria-expanded') === 'false',
              triggerSelector,
              { timeout: 5000 }
            );
            await waitForHeight(
              reducedPanel,
              (height) => height <= 1,
              `${example} reduced-motion close`,
              500
            );
            if (
              !(await reducedTrigger.evaluate(
                (element) => element === document.activeElement
              ))
            ) {
              throw new Error(
                `${example} lost trigger focus when closed with reduced motion`
              );
            }
          } finally {
            await reducedContext.close();
          }
        }

        if (example === 'tabs') {
          const indicator = preview.locator('[data-slot="tab-indicator"]');
          if ((await indicator.count()) !== 1) {
            throw new Error('Tabs rendered more than one highlight element');
          }

          const tabs = preview.locator('[data-slot="tabs-tab"]');
          const first = tabs.nth(0);
          const second = tabs.nth(1);
          const third = tabs.nth(2);
          const boundsOfTab = async (tab: Locator, label: string) => {
            const bounds = await boundsOf(tab);
            if (!bounds) {
              throw new Error(`${label} has no visible box`);
            }
            return bounds;
          };
          const settleOn = async (tab: Locator, label: string) => {
            const deadline = Date.now() + 5000;
            const readAlignment = () =>
              page.evaluate(() => {
                const indicator = document.querySelector(
                  '[data-slot="tab-indicator"]'
                );
                const selected = document.querySelector(
                  '[data-slot="tabs-tab"][aria-selected="true"]'
                );
                if (!(indicator && selected)) {
                  return null;
                }

                const indicatorRect = indicator.getBoundingClientRect();
                const tabRect = selected.getBoundingClientRect();

                return {
                  height: indicatorRect.height - tabRect.height,
                  left: indicatorRect.left - tabRect.left,
                  top: indicatorRect.top - tabRect.top,
                  width: indicatorRect.width - tabRect.width,
                };
              });
            const settled = (
              alignment: Awaited<ReturnType<typeof readAlignment>>
            ) =>
              Boolean(
                alignment &&
                  Math.abs(alignment.height) <= 1.5 &&
                  Math.abs(alignment.left) <= 1.5 &&
                  Math.abs(alignment.top) <= 1.5 &&
                  Math.abs(alignment.width) <= 1.5
              );

            let alignment = await readAlignment();
            while (!settled(alignment)) {
              if (Date.now() > deadline) {
                throw new Error(
                  `${label} did not settle: ${JSON.stringify(alignment)}`
                );
              }
              // biome-ignore lint/performance/noAwaitInLoops: one sample at a time keeps the settled reading ordered
              await new Promise((resolve) => setTimeout(resolve, 16));
              alignment = await readAlignment();
            }

            if (
              !(await tab.evaluate(
                (element) => element.getAttribute('aria-selected') === 'true'
              ))
            ) {
              throw new Error(`${label} selected a different tab`);
            }
          };
          const expectTravel = async (
            from: number,
            to: number,
            label: string
          ) => {
            const direction = Math.sign(to - from);
            const startedAt = await waitForLeft(
              indicator,
              (left) => (left - from) * direction > 2,
              `${label} start`
            );
            if ((to - startedAt) * direction <= 2) {
              throw new Error(
                `${label} jumped to ${startedAt} instead of gliding`
              );
            }
          };
          const startLeftSampler = async () => {
            await indicator.evaluate((element) => {
              const samples: number[] = [];
              (
                window as Window & { __tabsLeftSamples?: number[] }
              ).__tabsLeftSamples = samples;
              const startedAt = performance.now();
              const step = () => {
                samples.push(element.getBoundingClientRect().left);
                if (performance.now() - startedAt < 1500) {
                  requestAnimationFrame(step);
                }
              };
              requestAnimationFrame(step);
            });
          };
          const readLeftSamples = () =>
            page.evaluate(
              () =>
                (window as Window & { __tabsLeftSamples?: number[] })
                  .__tabsLeftSamples ?? []
            );

          await second.evaluate((element) => (element as HTMLElement).click());
          await settleOn(second, 'Tabs warm highlight');
          await first.evaluate((element) => (element as HTMLElement).click());
          await settleOn(first, 'Tabs initial highlight');
          const firstBounds = await boundsOfTab(first, 'Tabs first tab');
          const secondBounds = await boundsOfTab(second, 'Tabs second tab');
          await second.evaluate((element) => (element as HTMLElement).click());
          await expectTravel(firstBounds.left, secondBounds.left, 'Tabs click');
          await settleOn(second, 'Tabs click highlight');
          if (
            (await first.getAttribute('aria-selected')) !== 'false' ||
            (await second.getAttribute('aria-selected')) !== 'true'
          ) {
            throw new Error('Tabs lost its selection after a pointer change');
          }

          await first.click();
          await settleOn(first, 'Tabs reset highlight');
          await first.focus();
          await page.keyboard.press('ArrowRight');
          if (
            !(await second.evaluate(
              (element) => element === document.activeElement
            ))
          ) {
            throw new Error('Tabs arrow key did not move focus');
          }
          const keyboardFrom = await boundsOfTab(first, 'Tabs keyboard origin');
          const keyboardTo = await boundsOfTab(second, 'Tabs keyboard target');
          await startLeftSampler();
          await page.keyboard.press('Enter');
          if ((await second.getAttribute('aria-selected')) !== 'true') {
            throw new Error('Tabs keyboard activation did not move selection');
          }
          await settleOn(second, 'Tabs keyboard highlight');
          const keyboardSamples = await readLeftSamples();
          if (
            !keyboardSamples.some(
              (left) =>
                left > keyboardFrom.left + 2 && left < keyboardTo.left - 2
            )
          ) {
            throw new Error(
              'Tabs keyboard jumped the highlight instead of gliding'
            );
          }

          await preview.evaluate((element) =>
            element.setAttribute('dir', 'rtl')
          );
          const rtlTarget = await boundsOfTab(third, 'Tabs RTL target');
          const rtlFrom = await indicator.evaluate(leftOf);
          await third.evaluate((element) => (element as HTMLElement).click());
          await expectTravel(rtlFrom, rtlTarget.left, 'Tabs RTL');
          await settleOn(third, 'Tabs RTL highlight');
          await preview.evaluate((element) => element.removeAttribute('dir'));
          await first.click();
          await settleOn(first, 'Tabs restored highlight');

          const { context: reducedContext, page: reducedPage } =
            await openReducedMotionPage(route, scheme);
          try {
            const reducedPreview = reducedPage.locator(
              captureSelector(example)
            );
            const reducedIndicator = reducedPreview.locator(
              '[data-slot="tab-indicator"]'
            );
            if ((await reducedIndicator.count()) !== 1) {
              throw new Error(
                'Reduced-motion Tabs rendered more than one highlight element'
              );
            }
            const reducedTabs = reducedPreview.locator(
              '[data-slot="tabs-tab"]'
            );
            const reducedSecond = reducedTabs.nth(1);
            await reducedSecond.click();
            await reducedPage.waitForFunction(
              (selector) =>
                document
                  .querySelector(selector)
                  ?.getAttribute('aria-selected') === 'true',
              `${captureSelector(example)} [data-slot="tabs-tab"]:nth-of-type(2)`,
              { timeout: 5000 }
            );
            await reducedPage.evaluate(
              () =>
                new Promise((resolve) =>
                  requestAnimationFrame(() => resolve(1))
                )
            );
            expectSameBounds(
              await boundsOf(reducedIndicator),
              await boundsOf(reducedSecond),
              'Reduced-motion Tabs highlight'
            );

            const reducedFirst = reducedTabs.nth(0);
            await reducedFirst.click();
            await reducedFirst.focus();
            await reducedPage.keyboard.press('ArrowRight');
            await reducedPage.keyboard.press('Enter');
            await reducedPage.waitForFunction(
              (selector) =>
                document
                  .querySelector(selector)
                  ?.getAttribute('aria-selected') === 'true',
              `${captureSelector(example)} [data-slot="tabs-tab"]:nth-of-type(2)`,
              { timeout: 5000 }
            );
            await reducedPage.evaluate(
              () =>
                new Promise((resolve) =>
                  requestAnimationFrame(() => resolve(1))
                )
            );
            expectSameBounds(
              await boundsOf(reducedIndicator),
              await boundsOf(reducedSecond),
              'Reduced-motion Tabs keyboard highlight'
            );
            if (
              !(await reducedSecond.evaluate(
                (element) => element === document.activeElement
              ))
            ) {
              throw new Error(
                'Reduced-motion Tabs lost keyboard focus after navigation'
              );
            }
          } finally {
            await reducedContext.close();
          }
        }

        if (example === 'button') {
          let touchPointer: string | undefined;
          let touchScale = 0;
          let touchContext: BrowserContext | undefined;
          try {
            touchContext = await activeBrowser.newContext({
              hasTouch: true,
              isMobile: true,
              viewport: { height: 1000, width: 1440 },
            });
            const touchPage = await touchContext.newPage();
            await touchPage.goto(`${activeServer.baseUrl}${route}`, {
              waitUntil: 'load',
            });
            await touchPage.waitForLoadState('networkidle');
            const touchButton = touchPage
              .locator(captureSelector(example))
              .getByRole('button', { name: 'Button' });
            const touchBounds = await touchButton.boundingBox();
            if (!touchBounds) {
              throw new Error('Touch target has no visible bounds');
            }
            const touchSession = await touchContext.newCDPSession(touchPage);
            await touchButton.evaluate((element) => {
              element.addEventListener('pointerdown', (event) => {
                (element as HTMLElement).dataset.touchPointerType = (
                  event as PointerEvent
                ).pointerType;
              });
            });
            await touchSession.send('Input.dispatchTouchEvent', {
              touchPoints: [
                {
                  id: 0,
                  x: touchBounds.x + touchBounds.width / 2,
                  y: touchBounds.y + touchBounds.height / 2,
                },
              ],
              type: 'touchStart',
            });
            touchScale = await waitForScale(
              touchButton,
              (scale) => scale < 0.975,
              'Touch press'
            );
            touchPointer = await touchButton.evaluate(
              (element) => (element as HTMLElement).dataset.touchPointerType
            );
            await touchSession.send('Input.dispatchTouchEvent', {
              touchPoints: [],
              type: 'touchEnd',
            });
            await waitForScale(
              touchButton,
              (scale) => scale > 0.995,
              'Touch release'
            );
            await touchSession.detach();
          } finally {
            await touchContext?.close();
          }
          if (touchPointer !== 'touch' || touchScale > 0.975) {
            throw new Error(
              `Touch press feedback was pointer=${touchPointer}, scale=${touchScale}`
            );
          }

          let pointerScale = 0;
          let reversedScale = 0;
          let pointerPage: Page | undefined;
          try {
            pointerPage = await page.context().newPage();
            await pointerPage.goto(`${activeServer.baseUrl}${route}`, {
              waitUntil: 'load',
            });
            await pointerPage.waitForLoadState('networkidle');
            const pointerButton = pointerPage
              .locator(captureSelector(example))
              .getByRole('button', { name: 'Button' });
            await pointerButton.hover();
            await pointerPage.mouse.down();
            pointerScale = await waitForScale(
              pointerButton,
              (scale) => scale < 0.975,
              'Pointer press'
            );
            await pointerPage.mouse.up();
            await waitForScale(
              pointerButton,
              (scale) => scale > 0.995,
              'Pointer release'
            );

            await pointerPage.mouse.down();
            await waitForScale(
              pointerButton,
              (scale) => scale < 0.997,
              'Pointer mid-press'
            );
            await pointerPage.mouse.up();
            reversedScale = await pointerButton.evaluate(scaleOf);
            await waitForScale(
              pointerButton,
              (scale) => scale > 0.995,
              'Pointer reversal'
            );
          } finally {
            await pointerPage?.close();
          }
          if (pointerScale > 0.975 || reversedScale >= 1) {
            throw new Error(
              `Button press was pointer=${pointerScale}, reversed=${reversedScale}`
            );
          }

          const keyboardScales: number[] = [];
          let keyboardScale: number | undefined;
          let spaceScale: number | undefined;
          let keyboardPage: Page | undefined;
          try {
            keyboardPage = await page.context().newPage();
            const activeKeyboardPage = keyboardPage;
            await keyboardPage.goto(`${activeServer.baseUrl}${route}`, {
              waitUntil: 'load',
            });
            await keyboardPage.waitForLoadState('networkidle');
            const keyboardButton = keyboardPage
              .locator(captureSelector(example))
              .getByRole('button', { name: 'Button' });
            await keyboardPage.waitForTimeout(200);
            const pressWithKeyboard = async (key: string) => {
              await keyboardButton.evaluate((element) =>
                (element as HTMLElement).blur()
              );
              await keyboardButton.focus();
              await activeKeyboardPage.keyboard.down(key);
              try {
                return await waitForScale(
                  keyboardButton,
                  (scale) => scale < 0.975,
                  `Keyboard press (${key})`,
                  1500
                );
              } finally {
                await activeKeyboardPage.keyboard.up(key);
              }
            };
            const pressUntilScaled = async (key: string): Promise<number> => {
              try {
                return await pressWithKeyboard(key);
              } catch {
                // A cold dev server can hydrate after `load`, so retry the press
                // once the page has certainly attached its focus listeners.
                try {
                  return await pressWithKeyboard(key);
                } catch (retryError) {
                  const state = await keyboardButton.evaluate((element) => ({
                    active: document.activeElement === element,
                    focused: document.hasFocus(),
                    reduced: matchMedia('(prefers-reduced-motion: reduce)')
                      .matches,
                    transform: getComputedStyle(element).transform,
                  }));
                  throw new Error(
                    `Keyboard press (${key}) never scaled: ${JSON.stringify(state)}`,
                    { cause: retryError }
                  );
                }
              }
            };
            for (const key of ['Enter', ' ']) {
              // biome-ignore lint/performance/noAwaitInLoops: presses run one at a time so each sampled scale is attributable
              keyboardScales.push(await pressUntilScaled(key));
              await waitForScale(
                keyboardButton,
                (scale) => scale > 0.995,
                `Keyboard release (${key})`
              );
            }
            [keyboardScale, spaceScale] = keyboardScales;
            if (keyboardScale === undefined || spaceScale === undefined) {
              throw new Error('Keyboard press did not report a scale');
            }
            if (spaceScale > 0.975) {
              throw new Error(`Space press scale was ${spaceScale}`);
            }
          } finally {
            await keyboardPage?.close();
          }

          for (const name of ['Disabled', 'Loading', 'Popup trigger']) {
            const stationary = preview.getByRole('button', { name });
            // biome-ignore lint/performance/noAwaitInLoops: presses run one at a time so each sampled scale is attributable
            const stationaryBox = await stationary.boundingBox();
            if (!stationaryBox) {
              throw new Error(`${name} button has no visible bounds`);
            }
            await page.mouse.move(
              stationaryBox.x + stationaryBox.width / 2,
              stationaryBox.y + stationaryBox.height / 2
            );
            await page.mouse.down();
            await page.waitForTimeout(120);
            const scale = await stationary.evaluate(scaleOf);
            await page.mouse.up();
            if (scale !== 1) {
              throw new Error(`${name} button moved during press feedback`);
            }
          }

          let reducedTransform = 0;
          let reducedInline = '';
          const { context: reducedContext, page: reducedMotion } =
            await openReducedMotionPage(route, scheme);
          try {
            const honorsReducedMotion = await reducedMotion.evaluate(
              () => matchMedia('(prefers-reduced-motion: reduce)').matches
            );
            if (!honorsReducedMotion) {
              throw new Error('Browser did not enable reduced motion');
            }
            const reducedButton = reducedMotion
              .locator(captureSelector(example))
              .getByRole('button', { name: 'Button' });
            await reducedButton.hover();
            await reducedMotion.mouse.down();
            await reducedMotion.waitForTimeout(80);
            reducedTransform = await reducedButton.evaluate(scaleOf);
            reducedInline = await reducedButton.evaluate(
              (element) => (element as HTMLElement).style.transform
            );
            await reducedMotion.mouse.up();
          } finally {
            await reducedContext.close();
          }
          if (
            reducedTransform !== 1 ||
            (reducedInline !== '' && reducedInline !== 'none')
          ) {
            throw new Error(
              `Button moved with reduced motion: transform=${reducedTransform}, inline=${reducedInline}`
            );
          }

          if (keyboardScale > 0.975) {
            throw new Error(`Keyboard press scale was ${keyboardScale}`);
          }
        }

        if (isOverlayExample(example)) {
          const {
            focusPopup,
            mobileViewport,
            openAction,
            popupSlot,
            positionerSlot,
            restoreFocus,
            triggerSlot,
            transitionProperty,
          } = OVERLAY_EXAMPLES[example] as OverlayExampleConfig;
          const popupSelector = `[data-slot="${popupSlot}"]`;
          const engine = MOTION_OVERLAYS.has(example) ? 'motion' : 'css';
          const keptMountedOverlay = isKeptMountedOverlay(example);
          const trigger = preview
            .locator(`[data-slot="${triggerSlot}"]`)
            .first();
          await trigger.scrollIntoViewIfNeeded();
          let triggerBefore = await trigger.boundingBox();

          if (example === 'select') {
            const mountedBeforeInteraction = await page
              .locator(`[data-slot="${popupSlot}"]`)
              .count();
            if (mountedBeforeInteraction !== 0) {
              throw new Error(
                `${example} mounted its popup before the first interaction`
              );
            }
          }

          await page.waitForTimeout(500);
          const popup = page.locator(popupSelector).first();
          heroOverlayExample = example;
          heroPopupSelector = popupSelector;
          heroTrigger = trigger;
          heroOpenAction = openAction;
          const entranceSamples: number[] = keptMountedOverlay
            ? await sampleOpacityWhile(popup, () =>
                openOverlayWhenReady(page, trigger, popup, openAction)
              )
            : [];
          if (!keptMountedOverlay) {
            await openOverlayWhenReady(page, trigger, popup, openAction);
          }
          let commandSize: { height: number; width: number } | undefined;
          if (focusPopup) {
            try {
              await page.waitForFunction(
                (selector) => {
                  const element = document.querySelector(selector);
                  return element?.contains(document.activeElement) ?? false;
                },
                `[data-slot="${popupSlot}"]`,
                { timeout: 5000 }
              );
            } catch (error) {
              throw new Error(`${example} did not move focus into its popup`, {
                cause: error,
              });
            }
          }
          if (example === 'command' && engine === 'motion') {
            const entering = await popup.evaluate((element) => ({
              height: (element as HTMLElement).offsetHeight,
              pointerEvents: getComputedStyle(element).pointerEvents,
              width: (element as HTMLElement).offsetWidth,
            }));
            if (entering.pointerEvents === 'none') {
              throw new Error(
                'command popup blocked pointer events while entering'
              );
            }
            commandSize = entering;
          }
          if (engine === 'css') {
            const motion = await popup.evaluate((element) => {
              const style = getComputedStyle(element);
              return {
                duration: style.transitionDuration,
                properties: style.transitionProperty,
              };
            });
            if (
              !(
                motion.properties.includes(transitionProperty) &&
                motion.duration
                  .split(',')
                  .some((value) => Number.parseFloat(value) > 0)
              )
            ) {
              throw new Error(
                `${example} popup did not animate its open state`
              );
            }
            if (example === 'drawer') {
              const durations = motion.duration
                .split(',')
                .map((value) => Number.parseFloat(value));
              if (
                !durations.includes(0.24) ||
                durations.some((value) => value > 0.25)
              ) {
                throw new Error(
                  `${example} opened over ${motion.duration} instead of the standard duration`
                );
              }
            }
          } else {
            await page.waitForFunction(
              (selector) => {
                const element = document.querySelector(selector);
                return (
                  element !== null &&
                  Number.parseFloat(getComputedStyle(element).opacity) > 0.99
                );
              },
              `[data-slot="${popupSlot}"]`,
              { timeout: 5000 }
            );

            if (keptMountedOverlay) {
              if (!positionerSlot) {
                throw new Error(`${example} has no positioner slot`);
              }

              if (
                !entranceSamples.some((value) => value > 0.05 && value < 0.95)
              ) {
                throw new Error(
                  `${example} popup jumped to its open state instead of animating`
                );
              }

              const positioner = page
                .locator(`[data-slot="${positionerSlot}"]`)
                .first();
              const positioning = await positioner.evaluate((element) => ({
                opacity: (element as HTMLElement).style.opacity,
                scale: (element as HTMLElement).style.scale,
                transition: getComputedStyle(element).transitionProperty,
              }));
              if (
                positioning.opacity !== '' ||
                positioning.scale !== '' ||
                positioning.transition.includes('opacity') ||
                positioning.transition.includes('scale')
              ) {
                throw new Error(
                  `${example} animated its positioned element instead of its popup`
                );
              }

              await waitForScale(
                popup,
                (scale) => scale > 0.999,
                `${example} open scale`
              );
            }
          }

          if (example === 'command' && commandSize) {
            const settled = await popup.evaluate((element) => ({
              height: (element as HTMLElement).offsetHeight,
              width: (element as HTMLElement).offsetWidth,
            }));
            if (
              settled.width !== commandSize.width ||
              settled.height !== commandSize.height
            ) {
              throw new Error(
                `command popup size changed while entering (${commandSize.width}x${commandSize.height} to ${settled.width}x${settled.height})`
              );
            }
            commandSize = settled;
          }

          if (example === 'alert-dialog' && engine === 'motion') {
            const actionOrder = await popup
              .getByRole('button')
              .evaluateAll((elements) =>
                elements.map((element) => element.textContent?.trim())
              );
            if (actionOrder.join('|') !== 'Cancel|Continue') {
              throw new Error(
                `alert dialog action order was ${actionOrder.join('|')}`
              );
            }
            const semantics = await popup.evaluate((element) => {
              const trigger = document.querySelector(
                '[data-slot="alert-dialog-trigger"]'
              );

              return {
                alertDialog: element.getAttribute('role') === 'alertdialog',
                hidden: Boolean(trigger?.closest('[aria-hidden="true"]')),
                inert: Boolean(trigger?.closest('[data-base-ui-inert]')),
              };
            });
            if (
              !(semantics.alertDialog && semantics.hidden && semantics.inert)
            ) {
              throw new Error(
                `alert dialog did not keep its focus trap (${JSON.stringify(semantics)})`
              );
            }
          }

          const triggerAfterOpen = await trigger.boundingBox();
          if (
            !(triggerBefore && triggerAfterOpen) ||
            triggerBefore.x !== triggerAfterOpen.x ||
            triggerBefore.y !== triggerAfterOpen.y
          ) {
            throw new Error(`${example} trigger moved while its popup opened`);
          }

          if (example === 'dropdown-menu') {
            const anchorWidth = await page.evaluate(() => {
              const positioner = document.querySelector(
                '[data-slot="menu-positioner"]'
              );
              return positioner
                ? Number.parseFloat(
                    getComputedStyle(positioner).getPropertyValue(
                      '--anchor-width'
                    )
                  )
                : Number.NaN;
            });
            if (
              !(triggerBefore && Number.isFinite(anchorWidth)) ||
              Math.abs(anchorWidth - triggerBefore.width) > 1
            ) {
              throw new Error(
                `${example} lost its anchor width (${anchorWidth} vs ${triggerBefore?.width})`
              );
            }
            await page.keyboard.press('ArrowDown');
            const highlightedItem = popup.locator('[data-highlighted]').first();
            await highlightedItem.waitFor({ state: 'visible' });
            const firstHighlight = await highlightedItem.textContent();
            await page.keyboard.press('ArrowDown');
            await page.waitForFunction(
              ({ popupElement, firstHighlight }) => {
                const item = popupElement.querySelector('[data-highlighted]');
                return item !== null && item.textContent !== firstHighlight;
              },
              {
                firstHighlight,
                popupElement: await popup.elementHandle(),
              }
            );
            await page.keyboard.type('next');
            await page.waitForFunction(
              (popupElement) => {
                const item = popupElement.querySelector('[data-highlighted]');
                return item?.textContent?.includes('Next') ?? false;
              },
              await popup.elementHandle(),
              { timeout: 5000 }
            );
          }

          if (example === 'context-menu') {
            const pointer = triggerBefore
              ? {
                  x: triggerBefore.x + CONTEXT_MENU_POINT.x,
                  y: triggerBefore.y + CONTEXT_MENU_POINT.y,
                }
              : null;
            const origin = await popup.evaluate((element) => {
              const rect = element.getBoundingClientRect();
              const [x = Number.NaN, y = Number.NaN] = getComputedStyle(element)
                .transformOrigin.split(' ')
                .map((value) => Number.parseFloat(value));
              return { x: rect.x + x, y: rect.y + y };
            });
            if (
              !pointer ||
              Math.abs(origin.x - pointer.x) > 2 ||
              Math.abs(origin.y - pointer.y) > 4
            ) {
              throw new Error(
                `${example} did not scale from the pointer (origin ${origin.x},${origin.y} vs pointer ${pointer?.x},${pointer?.y})`
              );
            }
          }

          if (keptMountedOverlay) {
            await page.mouse.move(0, 0);
            await page.keyboard.press('Escape');
            await page.waitForTimeout(40);
            await openOverlay(trigger, openAction);
            try {
              await page.waitForFunction(
                (selector) =>
                  document.querySelector(selector)?.hasAttribute('data-open'),
                popupSelector,
                { timeout: 5000 }
              );
            } catch (error) {
              throw new Error(
                `${example} stuck closed after an interrupted open`,
                { cause: error }
              );
            }
            await waitForOpacity(
              page,
              popupSelector,
              1,
              `${example} interrupted reopen`
            );
            await waitForScale(
              popup,
              (scale) => scale > 0.999,
              `${example} interrupted open scale`
            );

            const exitSamples = await sampleOpacityWhile(popup, async () => {
              await page.mouse.move(0, 0);
              await page.waitForFunction(
                (selector) =>
                  !document.querySelector(selector)?.hasAttribute('data-open'),
                popupSelector,
                { timeout: 5000 }
              );
            });
            await waitForOpacity(
              page,
              popupSelector,
              0,
              `${example} popup closed`
            );
            if (!exitSamples.some((value) => value > 0.05 && value < 0.95)) {
              throw new Error(
                `${example} popup disappeared without an exit fade`
              );
            }
            if (!(await popup.evaluate((element) => element.isConnected))) {
              throw new Error(
                `${example} unmounted its popup instead of keeping it mounted`
              );
            }

            await openOverlay(trigger, openAction);
            await popup.waitFor({ state: 'visible' });
            await waitForOpacity(
              page,
              popupSelector,
              1,
              `${example} final open`
            );
          }

          if (example === 'dialog') {
            await popup.getByRole('button', { name: 'Edit details' }).click();
            await page.waitForFunction(
              (selector) => document.querySelectorAll(selector).length === 2,
              popupSelector,
              { timeout: 5000 }
            );
            const nestedPopup = page.locator(popupSelector).nth(1);
            await nestedPopup.waitFor({ state: 'visible' });
            await page.waitForFunction(
              (selector) => {
                const [parent] = document.querySelectorAll(selector);
                return (
                  parent instanceof HTMLElement &&
                  Number.parseFloat(getComputedStyle(parent).scale) < 0.95 &&
                  parent.contains(document.activeElement) === false &&
                  document
                    .querySelectorAll(selector)[1]
                    ?.contains(document.activeElement) === true
                );
              },
              popupSelector,
              { timeout: 5000 }
            );
            await nestedPopup.locator('input').first().fill('Ada Lovelace');
            if (
              (await nestedPopup.locator('input').first().inputValue()) !==
              'Ada Lovelace'
            ) {
              throw new Error(`${example} nested popup was not interactive`);
            }
            await page.keyboard.press('Escape');
            await page.waitForFunction(
              (selector) => document.querySelectorAll(selector).length === 1,
              popupSelector,
              { timeout: 5000 }
            );
            await page.waitForFunction(
              (selector) => {
                const [parent] = document.querySelectorAll(selector);
                return (
                  parent instanceof HTMLElement &&
                  Number.parseFloat(getComputedStyle(parent).scale) > 0.99 &&
                  Number.parseFloat(getComputedStyle(parent).opacity) > 0.95
                );
              },
              popupSelector,
              { timeout: 5000 }
            );
          }

          if (example === 'navigation-menu') {
            const popupSelector = `[data-slot="${popupSlot}"]`;
            const triggers = preview.locator(`[data-slot="${triggerSlot}"]`);
            const reused = page.locator(popupSelector).first();
            const measured = await reused.evaluate((element) => ({
              height: (element as HTMLElement).offsetHeight,
              width: (element as HTMLElement).offsetWidth,
            }));

            await reused.evaluate((element) => {
              (element as HTMLElement).dataset.reused = 'true';
            });
            await triggers.nth(1).hover();
            const samples = await sampleBoxes(page, popupSelector);
            const survived = await reused.evaluate(
              (element) => (element as HTMLElement).dataset.reused === 'true'
            );

            if (!survived) {
              throw new Error(
                `${example} remounted its popup while moving between triggers`
              );
            }
            if (measured.width < 1 || measured.height < 1) {
              throw new Error(
                `${example} had no measured size before moving between triggers`
              );
            }
            if (
              samples.length === 0 ||
              samples.some((sample) => sample.width < 1 || sample.height < 1)
            ) {
              throw new Error(
                `${example} flashed the unmeasured size while moving between triggers`
              );
            }

            // Moving between triggers may scroll the active trigger into view, so
            // the closing check starts from where the trigger now sits.
            triggerBefore = await trigger.boundingBox();
          }

          await watchPopupExit(page, `[data-slot="${popupSlot}"]`);
          await page.keyboard.press('Escape');
          if (example === 'drawer') {
            await popup.waitFor({ state: 'hidden', timeout: 5000 });
            const reduced = await page.evaluate(
              () => matchMedia('(prefers-reduced-motion: reduce)').matches
            );
            const exit = await readPopupExit(page);
            const durations = exit?.durations ?? [];
            if (
              !reduced &&
              (durations.length === 0 ||
                !durations.includes(0.24) ||
                durations.some((value) => value > 0.25))
            ) {
              throw new Error(
                `drawer exited over ${durations.join('s,') || 'no recorded'}s instead of the standard 240ms`
              );
            }
          }
          if (example === 'command' && engine === 'motion') {
            const exiting = await popup.evaluate((element) => ({
              height: (element as HTMLElement).offsetHeight,
              items: element.querySelectorAll('[data-slot="command-item"]')
                .length,
              width: (element as HTMLElement).offsetWidth,
            }));
            if (exiting.items === 0) {
              throw new Error('command list emptied while exiting');
            }
            if (
              commandSize &&
              (exiting.width !== commandSize.width ||
                exiting.height !== commandSize.height)
            ) {
              throw new Error(
                `command popup changed size while exiting (${exiting.width}x${exiting.height} from ${commandSize.width}x${commandSize.height})`
              );
            }
          }
          if (engine === 'motion') {
            if (keptMountedOverlay) {
              await popup.waitFor({ state: 'hidden' });
              await waitForOpacity(
                page,
                popupSelector,
                0,
                `${example} dismissed popup`
              );
              if (!(await popup.evaluate((element) => element.isConnected))) {
                throw new Error(
                  `${example} unmounted its popup instead of keeping it mounted`
                );
              }
            } else {
              await popup.waitFor({ state: 'detached' });
              const exit = await readPopupExit(page);
              if (!(exit.ending && exit.faded)) {
                throw new Error(
                  `${example} removed its popup before the exit animation`
                );
              }
            }
          } else {
            await popup.waitFor({ state: 'hidden' });
          }
          await trigger.waitFor({ state: 'visible' });
          if (
            restoreFocus &&
            !(await page.evaluate(
              (selector) =>
                [...document.querySelectorAll(selector)].some(
                  (element) => element === document.activeElement
                ),
              `${captureSelector(example)} [data-slot="${triggerSlot}"]`
            ))
          ) {
            throw new Error(`${example} did not restore focus to its trigger`);
          }
          const triggerAfterClose = await trigger.boundingBox();
          if (
            !(triggerBefore && triggerAfterClose) ||
            triggerBefore.x !== triggerAfterClose.x ||
            triggerBefore.y !== triggerAfterClose.y
          ) {
            throw new Error(`${example} trigger moved while its popup closed`);
          }

          if (example === 'select') {
            await trigger.click();
            await popup.waitFor({ state: 'visible' });
            await page.waitForFunction(
              (selector) => {
                const element = document.querySelector<HTMLElement>(selector);
                return (
                  element !== null &&
                  Number.parseFloat(getComputedStyle(element).opacity) > 0.99
                );
              },
              `[data-slot="${popupSlot}"]`,
              { timeout: 5000 }
            );
            await page.keyboard.press('Escape');
            await popup.waitFor({ state: 'detached' });
          }

          if (keptMountedOverlay) {
            await waitForOpacity(
              page,
              popupSelector,
              0,
              `${example} dismissed popup`
            );
            if (!(await popup.evaluate((element) => element.isConnected))) {
              throw new Error(
                `${example} unmounted its popup instead of keeping it mounted`
              );
            }
          }

          const { context: reducedContext, page: reducedPage } =
            await openReducedMotionPage(route, scheme);
          try {
            const reducedPreview = reducedPage.locator(
              captureSelector(example)
            );
            const reducedTrigger = reducedPreview
              .locator(`[data-slot="${triggerSlot}"]`)
              .first();
            if (mobileViewport) {
              await reducedPage.setViewportSize({ height: 844, width: 390 });
            }
            await reducedTrigger.scrollIntoViewIfNeeded();
            await reducedPage.waitForTimeout(500);
            await reducedPage.evaluate((selector) => {
              document.documentElement.dataset.reducedMotionTransitions = '[]';
              document.addEventListener('transitionrun', (event) => {
                if (
                  !(
                    event.target instanceof Element &&
                    event.target.matches(selector)
                  )
                ) {
                  return;
                }
                const properties = JSON.parse(
                  document.documentElement.dataset.reducedMotionTransitions ??
                    '[]'
                ) as string[];
                properties.push((event as TransitionEvent).propertyName);
                document.documentElement.dataset.reducedMotionTransitions =
                  JSON.stringify(properties);
              });
            }, `[data-slot="${popupSlot}"]`);
            const reducedPopup = reducedPage
              .locator(`[data-slot="${popupSlot}"]`)
              .first();
            await openOverlayWhenReady(
              reducedPage,
              reducedTrigger,
              reducedPopup,
              openAction
            );
            if (engine === 'motion' && focusPopup) {
              await reducedPage.waitForFunction(
                (selector) =>
                  document
                    .querySelector(selector)
                    ?.contains(document.activeElement) ?? false,
                `[data-slot="${popupSlot}"]`,
                { timeout: 5000 }
              );
            }
            const reducedTransition = await reducedPopup.evaluate((element) => {
              const style = getComputedStyle(element);
              return {
                properties: style.transitionProperty,
                scale: style.scale,
                transform: style.transform,
                translate: style.translate,
              };
            });
            const activeTransitionProperties = await reducedPage
              .locator('html')
              .getAttribute('data-reduced-motion-transitions');
            const transitionedProperties = JSON.parse(
              activeTransitionProperties ?? '[]'
            ) as string[];
            if (
              reducedTransition.scale !== 'none' &&
              reducedTransition.scale !== '1'
            ) {
              throw new Error(
                `${example} retained scaling with reduced motion`
              );
            }
            if (
              engine === 'motion' &&
              !isIdentityTransform(reducedTransition.transform)
            ) {
              throw new Error(
                `${example} retained transform travel with reduced motion (${reducedTransition.transform}, scale ${reducedTransition.scale}, translate ${reducedTransition.translate})`
              );
            }
            const translateDistance =
              reducedTransition.translate === 'none'
                ? 0
                : Math.max(
                    ...reducedTransition.translate
                      .split(' ')
                      .map((value) => Math.abs(Number.parseFloat(value)))
                  );
            if (translateDistance > 0.5) {
              throw new Error(
                `${example} retained popup travel with reduced motion (${reducedTransition.translate})`
              );
            }
            if (
              reducedTransition.properties
                .split(',')
                .some((property) =>
                  ['scale', 'translate', 'transform'].includes(property.trim())
                ) ||
              transitionedProperties.some((property) =>
                ['scale', 'translate', 'transform'].includes(property)
              )
            ) {
              throw new Error(
                `${example} retained a travel transition with reduced motion`
              );
            }

            if (keptMountedOverlay) {
              await waitForOpacity(
                reducedPage,
                popupSelector,
                1,
                `${example} reduced-motion popup`
              );
              if ((await reducedPopup.evaluate(scaleOf)) !== 1) {
                throw new Error(
                  `${example} scaled with reduced motion enabled`
                );
              }
              await reducedPage.keyboard.press('Escape');
              await reducedPage.waitForFunction(
                (selector) =>
                  !document.querySelector(selector)?.hasAttribute('data-open'),
                popupSelector,
                { timeout: 5000 }
              );
              if (
                !(await reducedPopup.evaluate((element) => element.isConnected))
              ) {
                throw new Error(
                  `${example} unmounted its popup with reduced motion`
                );
              }
            }
          } finally {
            await reducedContext.close();
          }

          if (example === 'dialog') {
            await trigger.click();
            const interrupted = page.locator(popupSelector).first();
            await interrupted.waitFor({ state: 'visible' });
            await interrupted.evaluate((element) => {
              (element as HTMLElement).dataset.interrupted = 'true';
            });
            await page.keyboard.press('Escape');
            await page.waitForFunction(
              (selector) => {
                const elements = [...document.querySelectorAll(selector)];
                return (
                  elements.length === 1 &&
                  elements[0] instanceof HTMLElement &&
                  elements[0].dataset.interrupted === 'true' &&
                  !elements[0].hasAttribute('data-open')
                );
              },
              popupSelector,
              { timeout: 5000 }
            );
            // The exiting backdrop covers the trigger, so reopen through the element.
            await trigger.evaluate((element) => {
              (element as HTMLElement).click();
            });
            await page.waitForFunction(
              (selector) => {
                const elements = [...document.querySelectorAll(selector)];
                return (
                  elements.length === 1 &&
                  elements[0] instanceof HTMLElement &&
                  elements[0].dataset.interrupted === 'true' &&
                  elements[0].hasAttribute('data-open') &&
                  Number.parseFloat(getComputedStyle(elements[0]).opacity) >
                    0.95
                );
              },
              popupSelector,
              { timeout: 5000 }
            );
            const reopened = await page.evaluate(
              (selector) =>
                document
                  .querySelector(selector)
                  ?.contains(document.activeElement) ?? false,
              popupSelector
            );
            if (!reopened) {
              throw new Error(`${example} lost focus when reopened mid-flight`);
            }
            await page.keyboard.press('Escape');
            await page.waitForFunction(
              (selector) => document.querySelector(selector) === null,
              popupSelector,
              { timeout: 5000 }
            );
          }

          if (example === 'combobox') {
            const popupSelector = `[data-slot="${popupSlot}"]`;
            await trigger.fill('a');
            const measured = page.locator(popupSelector).first();
            await measured.waitFor({ state: 'visible' });
            await waitForScale(
              measured,
              (scale) => scale > 0.999,
              `${example} open scale`
            );
            const measuredBox = await measured.evaluate((element) => ({
              height: (element as HTMLElement).getBoundingClientRect().height,
              width: (element as HTMLElement).offsetWidth,
            }));

            if (measuredBox.width < 1) {
              throw new Error(
                `${example} measured no width while its entrance played`
              );
            }

            await trigger.fill('design');
            const samples = await sampleBoxes(page, popupSelector);
            const finalWidth = await measured.evaluate(
              (element) => (element as HTMLElement).offsetWidth
            );
            const finalHeight = await measured.evaluate(
              (element) =>
                (element as HTMLElement).getBoundingClientRect().height
            );
            const animated = samples.some(
              (sample) =>
                sample.height > finalHeight + 2 &&
                sample.height < measuredBox.height - 2
            );

            if (finalWidth !== measuredBox.width) {
              throw new Error(
                `${example} changed its measured width from ${measuredBox.width}px to ${finalWidth}px`
              );
            }
            if (measuredBox.height - finalHeight < 4) {
              throw new Error(
                `${example} did not change size when the list filtered`
              );
            }
            if (animated) {
              throw new Error(
                `${example} animated its list resize instead of resizing immediately`
              );
            }
            if (
              samples.some(
                (sample) => sample.layoutWidth < measuredBox.width - 1
              )
            ) {
              throw new Error(
                `${example} lost its measured width while filtering`
              );
            }

            await page.keyboard.press('Escape');
            await page.locator(popupSelector).waitFor({ state: 'detached' });
          }

          if (example === 'sheet' && engine === 'motion') {
            const popupSelector = `[data-slot="${popupSlot}"]`;
            let mobile: Page | undefined;
            try {
              mobile = await page.context().newPage();
              const activeMobile = mobile;
              await mobile.setViewportSize({ height: 844, width: 390 });
              await mobile.goto(`${activeServer.baseUrl}${route}`, {
                waitUntil: 'load',
              });
              await mobile.waitForLoadState('networkidle');
              await mobile.waitForTimeout(500);
              const travelFrom = async (triggerIndex: number) => {
                const travel = await activeMobile.evaluate(
                  async ({ index, selector }) => {
                    const triggers = document.querySelectorAll<HTMLElement>(
                      '[data-slot="sheet-trigger"]'
                    );
                    triggers[index]?.click();

                    return await new Promise<{ x: number; y: number } | null>(
                      (resolve) => {
                        const deadline = performance.now() + 3000;
                        const sample = () => {
                          const element = document.querySelector(selector);
                          const matrix = element
                            ? getComputedStyle(element)
                                .transform.match(/^matrix\(([^)]+)\)$/)?.[1]
                                ?.split(',')
                            : undefined;
                          const x = Number(matrix?.[4] ?? 0);
                          const y = Number(matrix?.[5] ?? 0);

                          if (Math.abs(x) > 0.5 || Math.abs(y) > 0.5) {
                            resolve({ x, y });
                            return;
                          }

                          if (performance.now() > deadline) {
                            resolve(null);
                            return;
                          }

                          requestAnimationFrame(sample);
                        };

                        requestAnimationFrame(sample);
                      }
                    );
                  },
                  { index: triggerIndex, selector: popupSelector }
                );
                await activeMobile.keyboard.press('Escape');
                await activeMobile.waitForFunction(
                  (selector) => document.querySelector(selector) === null,
                  popupSelector,
                  { timeout: 5000 }
                );
                return travel;
              };
              const edges = [
                { axis: 'x' as const, direction: 1, name: 'right' },
                { axis: 'x' as const, direction: -1, name: 'left' },
                { axis: 'y' as const, direction: -1, name: 'top' },
                { axis: 'y' as const, direction: 1, name: 'bottom' },
              ];

              for (const [index, edge] of edges.entries()) {
                // biome-ignore lint/performance/noAwaitInLoops: one Sheet edge is measured per iteration so each travel reading is attributable
                const travel = await travelFrom(index);
                const distance = (travel?.[edge.axis] ?? 0) * edge.direction;

                if (distance <= 0) {
                  throw new Error(
                    `sheet did not travel from its ${edge.name} edge on a small screen (${JSON.stringify(travel)})`
                  );
                }
              }
            } finally {
              await mobile?.close();
            }
          }

          if (example === 'command' && engine === 'motion') {
            const popupSelector = `[data-slot="${popupSlot}"]`;
            const sampleEnter = () =>
              page.evaluate(async (triggerSelector) => {
                document.querySelector<HTMLElement>(triggerSelector)?.click();

                return await new Promise<{
                  count: number;
                  opacity: number;
                  pointerEvents: string;
                  text: string;
                } | null>((resolve) => {
                  const deadline = performance.now() + 3000;
                  let attempts = 0;

                  const sample = () => {
                    const popup = document.querySelector(
                      '[data-slot="command-dialog-popup"]'
                    );
                    const input = popup?.querySelector('input');
                    attempts += 1;

                    if (popup && input && attempts > 1) {
                      const { opacity, pointerEvents } =
                        getComputedStyle(popup);
                      const currentOpacity = Number.parseFloat(opacity);
                      const setter = Object.getOwnPropertyDescriptor(
                        HTMLInputElement.prototype,
                        'value'
                      )?.set;

                      setter?.call(input, 'lin');
                      input.dispatchEvent(
                        new Event('input', { bubbles: true })
                      );

                      const collect = () => {
                        const items = popup.querySelectorAll(
                          '[data-slot="command-item"]'
                        );
                        const text = items[0]?.textContent ?? '';

                        if (
                          (items.length === 1 && text.includes('Linear')) ||
                          performance.now() > deadline
                        ) {
                          resolve({
                            count: items.length,
                            opacity: currentOpacity,
                            pointerEvents,
                            text,
                          });
                          return;
                        }

                        requestAnimationFrame(collect);
                      };

                      requestAnimationFrame(collect);
                      return;
                    }

                    if (attempts > 120) {
                      resolve(null);
                      return;
                    }

                    requestAnimationFrame(sample);
                  };

                  requestAnimationFrame(sample);
                });
              }, `[data-slot="${triggerSlot}"]`);
            let opened: {
              count: number;
              opacity: number;
              pointerEvents: string;
              text: string;
            } | null = null;

            for (let attempt = 0; attempt < 3 && !opened; attempt += 1) {
              // biome-ignore lint/performance/noAwaitInLoops: each attempt opens the palette once so the sampled frame is attributable
              const sampled = await sampleEnter();

              if (!sampled) {
                throw new Error('command popup never mounted for its enter');
              }

              if (sampled.opacity < 1) {
                opened = sampled;
                break;
              }

              await page.keyboard.press('Escape');
              await page.waitForFunction(
                (selector) => document.querySelector(selector) === null,
                popupSelector,
                { timeout: 5000 }
              );
            }

            if (!opened) {
              throw new Error('command never entered while its list was used');
            }
            if (opened.pointerEvents === 'none') {
              throw new Error(
                'command popup blocked pointer events while entering'
              );
            }
            if (opened.count !== 1 || !opened.text.includes('Linear')) {
              throw new Error(
                `command list did not filter while entering (${opened.count} items)`
              );
            }

            await page.keyboard.press('Escape');
            await page.waitForFunction(
              (selector) => document.querySelector(selector) === null,
              popupSelector,
              { timeout: 5000 }
            );
          }
        }

        const selectionState = (element: Element) =>
          [
            element.getAttribute('aria-checked'),
            element.getAttribute('data-checked'),
            element.getAttribute('aria-pressed'),
            element.getAttribute('data-pressed'),
            element.getAttribute('data-state'),
            String((element as HTMLInputElement).checked),
          ].join('|');
        const hasNoTravel = (element: Element) =>
          getComputedStyle(element).transitionProperty === 'none';

        if (example === 'checkbox') {
          const control = preview.getByRole('checkbox');
          const before = await control.evaluate(selectionState);
          await preview.getByText('Enable notifications').click();
          await page.waitForTimeout(100);
          const after = await control.evaluate(selectionState);
          if (before === after) {
            throw new Error(
              `${example} did not communicate its toggled state: ${before} -> ${after}`
            );
          }

          const settle = await toggleAndSample(
            preview,
            '[data-slot="checkbox-indicator"]',
            'scale'
          );
          const settled = settle.samples.at(-1) ?? 1;
          if (!settle.samples.some((scale) => scale < 0.999)) {
            throw new Error(
              `Checkbox mark snapped instead of settling: ${JSON.stringify(settle.samples)}`
            );
          }
          if (settle.checked !== 'true') {
            throw new Error('Checkbox mark did not follow its state');
          }
          if (Math.abs(settled - 1) > 0.001) {
            throw new Error(`Checkbox mark did not settle: ${settled}`);
          }

          let reducedSettle = {
            checked: null as string | null,
            samples: [] as number[],
          };
          const { context: reducedContext, page: reduced } =
            await openReducedMotionPage(route, scheme);
          try {
            const reducedPreview = reduced.locator(captureSelector(example));
            const reducedControl = reducedPreview.getByRole('checkbox');
            const reducedBefore = await reducedControl.evaluate(selectionState);
            await reducedPreview.getByText('Enable notifications').click();
            await reduced.waitForTimeout(100);
            if (
              (await reducedControl.evaluate(selectionState)) === reducedBefore
            ) {
              throw new Error(`${example} lost its state with reduced motion`);
            }
            reducedSettle = await toggleAndSample(
              reducedPreview,
              '[data-slot="checkbox-indicator"]',
              'scale'
            );
          } finally {
            await reducedContext.close();
          }
          if (reducedSettle.checked !== 'true') {
            throw new Error('Checkbox lost its state with reduced motion');
          }
          if (
            reducedSettle.samples.some((scale) => Math.abs(scale - 1) > 0.001)
          ) {
            throw new Error(
              `Checkbox scaled with reduced motion: ${JSON.stringify(reducedSettle.samples)}`
            );
          }
        }

        if (example === 'switch') {
          const control = preview.getByRole('switch');
          const thumb = preview.locator('[data-slot="switch-thumb"]');
          const thumbBox = await thumb.boundingBox();
          if (!thumbBox) {
            throw new Error('Switch thumb is not visible');
          }
          const travel = thumbBox.width - 4;

          const before = await control.evaluate(selectionState);
          await preview.getByText('Enable notifications').click();
          await page.waitForTimeout(400);
          const after = await control.evaluate(selectionState);
          if (before === after) {
            throw new Error(
              `${example} did not communicate its toggled state: ${before} -> ${after}`
            );
          }

          const toggle = await toggleAndSample(
            preview,
            '[data-slot="switch-thumb"]',
            'translateX'
          );
          const travelled = toggle.samples.at(-1) ?? 0;
          if (toggle.checked !== 'true') {
            throw new Error('Switch thumb did not follow its state');
          }
          if (!toggle.samples.some((x) => x > 1 && x < travel - 1)) {
            throw new Error(
              `Switch jumped without travelling: ${JSON.stringify(toggle.samples)}`
            );
          }
          if (Math.abs(travelled - travel) > 1) {
            throw new Error(
              `Switch thumb settled at ${travelled}, expected ${travel}`
            );
          }

          const controlBox = await control.boundingBox();
          if (!controlBox) {
            throw new Error('Switch has no visible bounds');
          }
          await page.mouse.move(
            controlBox.x + controlBox.width / 2,
            controlBox.y + controlBox.height / 2
          );
          await page.mouse.down();
          const pointerSquash = await waitForScale(
            thumb,
            (scale) => scale > 1.05,
            'Switch pointer squash'
          );
          await page.mouse.up();
          await waitForScale(
            thumb,
            (scale) => scale < 1.005,
            'Switch pointer release'
          );
          if (pointerSquash <= 1.05) {
            throw new Error(`Switch pointer squash was ${pointerSquash}`);
          }

          const keyboardSquashes: number[] = [];
          let keyboardPage: Page | undefined;
          try {
            keyboardPage = await page.context().newPage();
            const activeKeyboardPage = keyboardPage;
            await keyboardPage.goto(`${activeServer.baseUrl}${route}`, {
              waitUntil: 'load',
            });
            await keyboardPage.waitForLoadState('networkidle');
            const keyboardControl = keyboardPage
              .locator(captureSelector(example))
              .getByRole('switch');
            const keyboardThumb = keyboardPage
              .locator(captureSelector(example))
              .locator('[data-slot="switch-thumb"]');
            const focusControl = async () => {
              await keyboardControl.evaluate((element) =>
                (element as HTMLElement).blur()
              );
              await keyboardControl.focus();
              await activeKeyboardPage.waitForTimeout(100);
            };
            const pressWithKeyboard = async (key: string) => {
              await focusControl();
              await activeKeyboardPage.keyboard.down(key);
              try {
                return await waitForScale(
                  keyboardThumb,
                  (scale) => scale > 1.05,
                  `Switch keyboard squash (${key})`,
                  1500
                );
              } finally {
                await activeKeyboardPage.keyboard.up(key);
              }
            };
            const pressUntilSquashed = async (key: string): Promise<number> => {
              try {
                return await pressWithKeyboard(key);
              } catch {
                // A cold dev server can hydrate after `load`, so retry once the
                // page has certainly attached its focus listeners.
                try {
                  return await pressWithKeyboard(key);
                } catch (retryError) {
                  const state = await keyboardControl.evaluate((element) => ({
                    active: document.activeElement === element,
                    focused: document.hasFocus(),
                    reduced: matchMedia('(prefers-reduced-motion: reduce)')
                      .matches,
                    transform: getComputedStyle(
                      element.querySelector('[data-slot="switch-thumb"]') ??
                        element
                    ).transform,
                  }));
                  throw new Error(
                    `Switch keyboard squash (${key}) never ran: ${JSON.stringify(state)}`,
                    { cause: retryError }
                  );
                }
              }
            };
            for (const key of ['Enter', ' ']) {
              // biome-ignore lint/performance/noAwaitInLoops: presses run one at a time so each sampled scale is attributable
              keyboardSquashes.push(await pressUntilSquashed(key));
              await waitForScale(
                keyboardThumb,
                (scale) => scale < 1.005,
                `Switch keyboard release (${key})`
              );
            }
          } finally {
            await keyboardPage?.close();
          }
          if (keyboardSquashes.some((squash) => squash <= 1.05)) {
            throw new Error(
              `Switch keyboard squash was ${keyboardSquashes.join(', ')}`
            );
          }

          let reducedToggle = {
            checked: null as string | null,
            samples: [] as number[],
          };
          let reduced: Page | undefined;
          let reducedTravel = 0;
          try {
            reduced = await page.context().newPage();
            await reduced.emulateMedia({ reducedMotion: 'reduce' });
            await reduced.goto(`${activeServer.baseUrl}${route}`, {
              waitUntil: 'load',
            });
            await reduced.waitForLoadState('networkidle');
            const reducedPreview = reduced.locator(captureSelector(example));
            const reducedThumb = reducedPreview.locator(
              '[data-slot="switch-thumb"]'
            );
            const reducedBox = await reducedThumb.boundingBox();
            if (!reducedBox) {
              throw new Error('Reduced-motion Switch thumb is not visible');
            }
            reducedTravel = reducedBox.width - 4;
            await reducedPreview.getByRole('switch').click();
            await reduced.waitForTimeout(100);
            reducedToggle = await toggleAndSample(
              reducedPreview,
              '[data-slot="switch-thumb"]',
              'translateX'
            );
          } finally {
            await reduced?.close();
          }
          if (reducedToggle.checked !== 'true') {
            throw new Error('Switch lost its state with reduced motion');
          }
          if (
            reducedToggle.samples.some(
              (x) => Math.abs(x) > 1 && Math.abs(x - reducedTravel) > 1
            )
          ) {
            throw new Error(
              `Switch travelled with reduced motion: ${JSON.stringify(reducedToggle.samples)}`
            );
          }
          if (
            Math.abs((reducedToggle.samples.at(-1) ?? 0) - reducedTravel) > 1
          ) {
            throw new Error(
              `Switch did not reach ${reducedTravel} with reduced motion`
            );
          }

          let rtlToggle = {
            checked: null as string | null,
            samples: [] as number[],
          };
          let rtlBox: {
            height: number;
            width: number;
            x: number;
            y: number;
          } | null = null;
          let rtl: Page | undefined;
          try {
            rtl = await page.context().newPage();
            await rtl.goto(`${activeServer.baseUrl}${route}`, {
              waitUntil: 'load',
            });
            await rtl.waitForLoadState('networkidle');
            await rtl.evaluate(() => {
              document.documentElement.dir = 'rtl';
            });
            const rtlPreview = rtl.locator(captureSelector(example));
            const rtlThumb = rtlPreview.locator('[data-slot="switch-thumb"]');
            await rtlPreview.getByRole('switch').click();
            await rtl.waitForTimeout(100);
            rtlToggle = await toggleAndSample(
              rtlPreview,
              '[data-slot="switch-thumb"]',
              'translateX'
            );
            rtlBox = await rtlThumb.boundingBox();
          } finally {
            await rtl?.close();
          }
          if (!rtlBox) {
            throw new Error('Right-to-left Switch thumb is not visible');
          }
          const rtlEnd = rtlToggle.samples.at(-1) ?? 0;
          if (Math.abs(rtlEnd + (rtlBox.width - 4)) > 1) {
            throw new Error(
              `Switch right-to-left travel was ${rtlEnd}, expected ${-(rtlBox.width - 4)}`
            );
          }
        }

        if (example === 'radio-group') {
          const radios = preview.getByRole('radio');
          await radios.nth(1).click();
          await radios.nth(1).focus();
          await page.keyboard.press('ArrowUp');
          await page.waitForTimeout(100);
          if (
            !(await radios
              .first()
              .evaluate(
                (element) => element.getAttribute('aria-checked') === 'true'
              ))
          ) {
            throw new Error('Radio arrow navigation did not update selection');
          }
        }

        if (example === 'toggle' || example === 'toggle-group') {
          const toggle = preview.locator('[data-slot="toggle"]').first();
          const toggleBox = await toggle.boundingBox();
          if (!toggleBox) {
            throw new Error(`${example} toggle has no visible bounds`);
          }
          await page.mouse.move(
            toggleBox.x + toggleBox.width / 2,
            toggleBox.y + toggleBox.height / 2
          );
          await page.mouse.down();
          const togglePress = await waitForScale(
            toggle,
            (scale) => scale < 0.975,
            `${example} press`
          );
          await page.mouse.up();
          await waitForScale(
            toggle,
            (scale) => scale > 0.995,
            `${example} release`
          );
          if (togglePress > 0.98) {
            throw new Error(`${example} press scale was ${togglePress}`);
          }
          const before = await toggle.evaluate(selectionState);
          await toggle.click();
          await page.waitForTimeout(100);
          const after = await toggle.evaluate(selectionState);
          if (before === after) {
            throw new Error(
              `${example} did not communicate its selected state: ${before} -> ${after}`
            );
          }
          let reduced: Page | undefined;
          try {
            reduced = await page.context().newPage();
            await reduced.emulateMedia({ reducedMotion: 'reduce' });
            await reduced.goto(`${activeServer.baseUrl}${route}`, {
              waitUntil: 'load',
            });
            await reduced.waitForLoadState('networkidle');
            const reducedToggle = reduced
              .locator(captureSelector(example))
              .locator('[data-slot="toggle"]')
              .first();
            if (!(await reducedToggle.evaluate(hasNoTravel))) {
              throw new Error(`${example} moved with reduced motion enabled`);
            }
            const reducedToggleBox = await reducedToggle.boundingBox();
            if (!reducedToggleBox) {
              throw new Error(
                `${example} reduced-motion toggle has no visible bounds`
              );
            }
            await reduced.mouse.move(
              reducedToggleBox.x + reducedToggleBox.width / 2,
              reducedToggleBox.y + reducedToggleBox.height / 2
            );
            await reduced.mouse.down();
            await reduced.waitForTimeout(80);
            const reducedTogglePress = await reducedToggle.evaluate(scaleOf);
            await reduced.mouse.up();
            if (reducedTogglePress !== 1) {
              throw new Error(
                `${example} pressed with reduced motion: ${reducedTogglePress}`
              );
            }
            const reducedBefore = await reducedToggle.evaluate(selectionState);
            await reducedToggle.click();
            await reduced.waitForTimeout(100);
            if (
              (await reducedToggle.evaluate(selectionState)) === reducedBefore
            ) {
              throw new Error(`${example} lost its state with reduced motion`);
            }
          } finally {
            await reduced?.close();
          }
        }

        if (example === 'slider') {
          const thumb = preview.locator('[data-slot="slider-thumb"]').first();
          const thumbBox = await thumb.boundingBox();
          if (!thumbBox) {
            throw new Error('Slider thumb is not visible');
          }
          const input = thumb.locator('input');
          const valueBefore = Number(await input.getAttribute('aria-valuenow'));
          await page.mouse.move(
            thumbBox.x + thumbBox.width / 2,
            thumbBox.y + thumbBox.height / 2
          );
          await page.mouse.down();
          await page.mouse.move(
            thumbBox.x + thumbBox.width / 2 + 12,
            thumbBox.y + thumbBox.height / 2
          );
          await page.waitForTimeout(50);
          const trackedBox = await thumb.boundingBox();
          const draggingScale = await waitForScale(
            thumb,
            (scale) => scale > 1.1,
            'Slider drag scale'
          );
          const draggingValue = Number(
            await input.getAttribute('aria-valuenow')
          );
          await page.mouse.up();
          await waitForScale(thumb, (scale) => scale < 1.02, 'Slider release');
          await page.waitForTimeout(400);
          const settledScale = await thumb.evaluate(scaleOf);
          const settledValue = Number(
            await input.getAttribute('aria-valuenow')
          );

          if (!trackedBox || trackedBox.x - thumbBox.x < 6) {
            throw new Error(
              `Slider thumb did not track the drag: ${
                trackedBox ? trackedBox.x - thumbBox.x : 'no bounds'
              }`
            );
          }
          if (draggingScale < 1.1) {
            throw new Error(`Slider drag feedback scale was ${draggingScale}`);
          }
          if (draggingValue <= valueBefore) {
            throw new Error(
              `Slider did not move during the drag: ${valueBefore} -> ${draggingValue}`
            );
          }
          if (settledValue !== draggingValue) {
            throw new Error(
              `Slider overshot on release: ${draggingValue} -> ${settledValue}`
            );
          }
          if (Math.abs(settledScale - 1) > 0.01) {
            throw new Error(`Slider did not settle its scale: ${settledScale}`);
          }

          let reducedMotion = { scale: '', transform: '' };
          let reducedValue = 0;
          let reducedValueBefore = 0;
          const { context: reducedContext, page: reduced } =
            await openReducedMotionPage(route, scheme);
          try {
            const reducedThumb = reduced
              .locator(captureSelector(example))
              .locator('[data-slot="slider-thumb"]')
              .first();
            const reducedThumbBox = await reducedThumb.boundingBox();
            if (!reducedThumbBox) {
              throw new Error('Reduced-motion Slider thumb is not visible');
            }
            const reducedInput = reducedThumb.locator('input');
            reducedValueBefore = Number(
              await reducedInput.getAttribute('aria-valuenow')
            );
            await reduced.mouse.move(
              reducedThumbBox.x + reducedThumbBox.width / 2,
              reducedThumbBox.y + reducedThumbBox.height / 2
            );
            await reduced.mouse.down();
            await reduced.mouse.move(
              reducedThumbBox.x + reducedThumbBox.width / 2 + 12,
              reducedThumbBox.y + reducedThumbBox.height / 2
            );
            await reduced.waitForTimeout(80);
            reducedMotion = await reducedThumb.evaluate((element) => {
              const style = getComputedStyle(element);
              return { scale: style.scale, transform: style.transform };
            });
            reducedValue = Number(
              await reducedInput.getAttribute('aria-valuenow')
            );
            await reduced.mouse.up();
          } finally {
            await reducedContext.close();
          }

          if (reducedMotion.transform !== 'none') {
            throw new Error(
              `Slider retained scale with reduced motion: ${JSON.stringify(reducedMotion)}`
            );
          }
          if (reducedValue <= reducedValueBefore) {
            throw new Error('Slider stopped tracking with reduced motion');
          }
        }

        if (example === 'progress' || example === 'meter') {
          const root = preview.locator(`[data-slot="${example}"]`).first();
          const indicator = preview
            .locator(`[data-slot="${example}-indicator"]`)
            .first();
          const rootSelector = `${captureSelector(example)} [data-slot="${example}"]`;
          const indicatorSelector = `${captureSelector(example)} [data-slot="${example}-indicator"]`;
          const controlName =
            example === 'progress' ? 'Advance progress' : 'Increase usage';
          const initialValue = Number(await root.getAttribute('aria-valuenow'));
          const initialWidth = await indicator.evaluate(
            (element) => element.getBoundingClientRect().width
          );
          const transitionProperty = await indicator.evaluate(
            (element) => getComputedStyle(element).transitionProperty
          );
          if (transitionProperty !== 'width') {
            throw new Error(
              `${example} transitions ${transitionProperty} instead of width only`
            );
          }
          await preview.getByRole('button', { name: controlName }).click();
          await waitForValueIncrease(page, rootSelector, initialValue);
          await waitForIndicatorWidthIncrease(
            page,
            indicatorSelector,
            initialWidth
          );
          const updatedValue = Number(await root.getAttribute('aria-valuenow'));
          const updatedWidth = await indicator.evaluate(
            (element) => element.getBoundingClientRect().width
          );
          if (updatedValue <= initialValue || updatedWidth <= initialWidth) {
            throw new Error(
              `${example} value changed from ${initialValue} to ${updatedValue}, but its indicator did not grow (${initialWidth}px to ${updatedWidth}px)`
            );
          }

          const { context: reducedContext, page: reduced } =
            await openReducedMotionPage(route, scheme);
          try {
            const reducedRoot = reduced
              .locator(captureSelector(example))
              .locator(`[data-slot="${example}"]`)
              .first();
            const reducedIndicator = reduced
              .locator(captureSelector(example))
              .locator(`[data-slot="${example}-indicator"]`)
              .first();
            const reducedInitialValue = Number(
              await reducedRoot.getAttribute('aria-valuenow')
            );
            const reducedInitialWidth = await reducedIndicator.evaluate(
              (element) => element.getBoundingClientRect().width
            );
            await reduced
              .locator(captureSelector(example))
              .getByRole('button', { name: controlName })
              .click();
            await waitForValueIncrease(
              reduced,
              rootSelector,
              reducedInitialValue
            );
            await waitForIndicatorWidthIncrease(
              reduced,
              indicatorSelector,
              reducedInitialWidth
            );
            const reducedUpdatedValue = Number(
              await reducedRoot.getAttribute('aria-valuenow')
            );
            const reducedUpdatedWidth = await reducedIndicator.evaluate(
              (element) => element.getBoundingClientRect().width
            );
            if (
              reducedUpdatedValue <= reducedInitialValue ||
              reducedUpdatedWidth <= reducedInitialWidth
            ) {
              throw new Error(
                `${example} lost its value update with reduced motion: ${reducedInitialValue} -> ${reducedUpdatedValue}`
              );
            }
            if (!(await reducedIndicator.evaluate(hasNoTravel))) {
              throw new Error(`${example} transitioned with reduced motion`);
            }
          } finally {
            await reducedContext.close();
          }
        }

        if (example === 'sidebar') {
          const sidebar = preview.locator('[data-slot="sidebar"]').first();
          const trigger = preview.locator('[data-slot="sidebar-trigger"]');
          await trigger.click();
          if ((await sidebar.getAttribute('data-state')) !== 'collapsed') {
            throw new Error('Sidebar did not collapse after activation');
          }
          const { context: reducedContext, page: reduced } =
            await openReducedMotionPage(route, scheme);
          try {
            const reducedSidebar = reduced
              .locator(captureSelector(example))
              .locator('[data-slot="sidebar"]')
              .first();
            const reducedGap = reduced
              .locator(captureSelector(example))
              .locator('[data-slot="sidebar-gap"]');
            if (!(await reducedGap.evaluate(hasNoTravel))) {
              throw new Error('Sidebar moved with reduced motion enabled');
            }
            await reduced
              .locator(captureSelector(example))
              .locator('[data-slot="sidebar-trigger"]')
              .click();
            if (
              (await reducedSidebar.getAttribute('data-state')) !== 'collapsed'
            ) {
              throw new Error(
                'Sidebar lost its collapse state with reduced motion'
              );
            }
          } finally {
            await reducedContext.close();
          }
        }

        if (example === 'toast') {
          await preview.getByRole('button', { name: 'Default Toast' }).click();
          const toast = page.locator('[data-slot="toast"]').first();
          await toast.waitFor({ state: 'visible' });
          const timing = await toast.evaluate((element) => {
            const content = element.querySelector(
              '[data-slot="toast-content"]'
            );
            if (!content) {
              throw new Error('The toast has no content');
            }

            return {
              content: getComputedStyle(content).transitionDuration,
              root: getComputedStyle(element).transitionDuration,
            };
          });
          const rootDurations = timing.root
            .split(',')
            .map((value) => Number.parseFloat(value));
          const contentDurations = timing.content
            .split(',')
            .map((value) => Number.parseFloat(value));
          if (
            !rootDurations.includes(0.48) ||
            contentDurations.some((value) => value !== 0.48)
          ) {
            throw new Error(
              `toast ran two timings (root ${timing.root}, content ${timing.content})`
            );
          }
          const { context: reducedContext, page: reduced } =
            await openReducedMotionPage(route, scheme);
          try {
            await reduced
              .locator(captureSelector(example))
              .getByRole('button', { name: 'Default Toast' })
              .click();
            const reducedToast = reduced.locator('[data-slot="toast"]').first();
            await reducedToast.waitFor({ state: 'visible' });
            const transitionProperties = await reducedToast.evaluate(
              (element) => getComputedStyle(element).transitionProperty
            );
            if (transitionProperties.includes('transform')) {
              throw new Error(
                'Toast retained travel transitions with reduced motion'
              );
            }
          } finally {
            await reducedContext.close();
          }
        }

        if (heroOverlayExample) {
          await preview.scrollIntoViewIfNeeded();
          const heroPopup = page.locator(heroPopupSelector).first();
          const heroTriggerLocator = heroTrigger;

          if (!heroTriggerLocator) {
            throw new Error(`${example} has no hero trigger`);
          }

          if (example === 'navigation-menu') {
            await heroTriggerLocator.hover();
            await heroPopup.waitFor({ state: 'visible', timeout: 5000 });
          } else {
            await openOverlayWhenReady(
              page,
              heroTriggerLocator,
              heroPopup,
              heroOpenAction
            );
          }

          if (example === 'drawer') {
            await heroPopup.waitFor({ state: 'visible' });
            await page.waitForTimeout(300);
            await page.waitForFunction(
              (selector) => {
                const element = document.querySelector(selector);
                if (!(element instanceof HTMLElement)) {
                  return false;
                }

                const rect = element.getBoundingClientRect();
                return (
                  rect.height > 20 &&
                  rect.top >= 0 &&
                  rect.bottom <= window.innerHeight
                );
              },
              heroPopupSelector,
              { timeout: 5000 }
            );
          } else if (isKeptMountedOverlay(heroOverlayExample)) {
            await heroPopup.waitFor({ state: 'visible', timeout: 5000 });
            await waitForOpacity(
              page,
              heroPopupSelector,
              1,
              `${example} hero popup`
            );
            await waitForScale(
              heroPopup,
              (scale) => scale > 0.999,
              `${example} hero popup`
            );
          } else {
            if (example === 'dropdown-menu') {
              await page.keyboard.press('ArrowDown');
            }
            await waitForOpacity(
              page,
              heroPopupSelector,
              1,
              `${example} hero popup`
            );
          }

          const popupBox = await heroPopup.boundingBox();

          if (!popupBox || popupBox.width < 1 || popupBox.height < 1) {
            throw new Error(`${example} hero popup has no visible box`);
          }

          const popupOnly = new Set([
            'alert-dialog',
            'command',
            'dialog',
            'drawer',
            'sheet',
          ]).has(example);

          if (popupOnly) {
            heroClip = popupBox;
          } else {
            const previewBox = await preview.boundingBox();

            if (!previewBox) {
              throw new Error(`${example} preview has no visible box`);
            }

            heroClip = unionClipBox(previewBox, popupBox);
          }
        } else if (example === 'accordion' || example === 'collapsible') {
          const panelSlot =
            example === 'accordion' ? 'accordion-panel' : 'collapsible-panel';
          const heroPanelTrigger = preview
            .locator(`[data-slot="${example}-trigger"]`)
            .first();
          const heroPanel = preview
            .locator(`[data-slot="${panelSlot}"]`)
            .first();

          await preview.scrollIntoViewIfNeeded();

          if (
            (await heroPanelTrigger.getAttribute('aria-expanded')) !== 'true'
          ) {
            await heroPanelTrigger.click();
            await waitForHeight(
              heroPanel,
              (height) => height > 1,
              `${example} hero open`
            );
            await page.waitForTimeout(300);
          }

          if (
            (await heroPanelTrigger.getAttribute('aria-expanded')) !== 'true'
          ) {
            throw new Error(`${example} hero did not expand`);
          }
        } else if (example === 'sidebar') {
          const heroSidebar = preview.locator('[data-slot="sidebar"]').first();
          const heroSidebarTrigger = preview.locator(
            '[data-slot="sidebar-trigger"]'
          );

          await preview.scrollIntoViewIfNeeded();

          if ((await heroSidebar.getAttribute('data-state')) === 'collapsed') {
            await heroSidebarTrigger.click();
            await page.waitForFunction(
              (selector) =>
                document.querySelector(selector)?.getAttribute('data-state') ===
                'expanded',
              `${captureSelector(example)} [data-slot="sidebar"]`,
              { timeout: 5000 }
            );
            await page.waitForTimeout(300);
          }

          if ((await heroSidebar.getAttribute('data-state')) !== 'expanded') {
            throw new Error('Sidebar hero did not expand');
          }
        } else if (example === 'checkbox') {
          const heroControl = preview.getByRole('checkbox');

          if ((await heroControl.getAttribute('aria-checked')) !== 'true') {
            await heroControl.click();
            await page.waitForTimeout(150);
          }

          if ((await heroControl.getAttribute('aria-checked')) !== 'true') {
            throw new Error('Checkbox hero is not checked');
          }
        } else if (example === 'switch') {
          const heroControl = preview.getByRole('switch');

          if ((await heroControl.getAttribute('aria-checked')) !== 'true') {
            await heroControl.click();
            await page.waitForTimeout(400);
          }

          if ((await heroControl.getAttribute('aria-checked')) !== 'true') {
            throw new Error('Switch hero is not on');
          }
        } else if (example === 'toggle') {
          const heroToggle = preview.locator('[data-slot="toggle"]').first();
          const isPressed = await heroToggle.evaluate(
            (element) =>
              element.getAttribute('aria-pressed') === 'true' ||
              element.getAttribute('data-state') === 'on' ||
              element.hasAttribute('data-pressed')
          );

          if (!isPressed) {
            await heroToggle.click();
            await page.waitForTimeout(150);
          }

          const pressedAfter = await heroToggle.evaluate(
            (element) =>
              element.getAttribute('aria-pressed') === 'true' ||
              element.getAttribute('data-state') === 'on' ||
              element.hasAttribute('data-pressed')
          );

          if (!pressedAfter) {
            throw new Error('Toggle hero is not pressed');
          }
        } else if (example === 'toast') {
          await preview.getByRole('button', { name: 'Default Toast' }).click();
          const heroToast = page.locator('[data-slot="toast"]').last();

          await heroToast.waitFor({ state: 'visible' });
          await page.waitForFunction(
            (selector) => {
              const elements = document.querySelectorAll(selector);
              const element = [...elements].at(-1);
              return (
                element instanceof HTMLElement &&
                element.getBoundingClientRect().height > 20
              );
            },
            '[data-slot="toast"]',
            { timeout: 3000 }
          );
          const toastBox = await heroToast.boundingBox();

          if (!toastBox || toastBox.width < 1 || toastBox.height < 1) {
            throw new Error('Toast hero has no visible box');
          }

          heroClip = toastBox;
        }

        if (!heroClip) {
          await preview.scrollIntoViewIfNeeded();
          const shotPreviewBox = await preview.boundingBox();

          if (!shotPreviewBox) {
            throw new Error(`${example} preview has no visible box`);
          }

          heroClip = shotPreviewBox;
        }

        const clip = clampClipBox(heroClip);

        if (clip.width < 1 || clip.height < 1) {
          throw new Error(`${example} clip has no visible area`);
        }

        await page.screenshot({
          animations: 'disabled',
          clip,
          path: join(outputDir, scheme, `${example}.png`),
        });
        console.log(`${scheme}/${example}: ok ${clip.width}x${clip.height}`);
      } catch (error) {
        console.error(
          `${scheme}/${example}: failed: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
        failures.push(
          `${scheme}/${example}: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      }
    }

    await context?.close();
  };

  try {
    server = await startServer();
    browser = await chromium.launch();

    await rm(outputDir, { force: true, recursive: true });

    const results = await Promise.allSettled(
      CAPTURE_SCHEMES.map((scheme) => captureScheme(scheme))
    );
    const rejected = results.find((result) => result.status === 'rejected');

    if (rejected?.status === 'rejected') {
      throw rejected.reason;
    }
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    await teardown();
  }

  if (failures.length > 0) {
    console.error(`${failures.length} of ${expected} captures failed:`);
    for (const failure of failures) {
      console.error(`- ${failure}`);
    }
    process.exitCode = 1;
    return;
  }

  console.log(`${expected} captures written to ${CAPTURE_DIR}/`);
};

await main();
