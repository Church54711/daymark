import { test, expect, capture } from './host.js';
import { seedLedger } from './sample.js';
import { attachAndroidShell } from './android-shell.js';

const button = (root, name) => root.getByRole('button', { name, exact: true });
const theme = (page, mode) => expect(page.locator('html')).toHaveAttribute('data-theme', mode);
const navigate = (page, name) => page.locator('nav').getByRole('link', { name, exact: true }).filter({ visible: true }).click();

async function appearance(page) {
  await button(page, 'Appearance').click();
  const dialog = page.getByRole('dialog', { name: 'Appearance' });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('.ap-options').first()).toHaveCSS('display', /^(flex|grid)$/);
  return dialog;
}

async function choose(dialog, name) {
  const radio = dialog.getByRole('radio', { name, exact: true });
  await radio.focus();
  await radio.press('Space');
  await expect(radio).toBeChecked();
}

async function fits(page, section = page.locator('html')) {
  const layout = await section.evaluate(el => {
    const { left, right } = el.getBoundingClientRect();
    const overflow = el.scrollWidth - el.clientWidth;
    const offenders = overflow > 1 ? [...el.querySelectorAll('*')].filter(node => {
      const box = node.getBoundingClientRect();
      return box.width > 0 && (box.right > right + 1 || box.left < left - 1);
    }).slice(0, 8).map(node => node.tagName + '.' + node.className) : [];
    return { overflow, width: el.clientWidth, offenders };
  });
  expect(layout.overflow, JSON.stringify(layout)).toBeLessThanOrEqual(1);
}

// Sample the computed solid-surface palette including transparent ancestors.
// Canvas resolves both modern CSS color functions and traditional RGB values.
async function readable(locator) {
  const ratio = await locator.evaluate(element => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const paint = color => { ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1); };
    const luminosity = () => {
      const [r, g, b] = [...ctx.getImageData(0, 0, 1, 1).data].map(byte => {
        const s = byte / 255;
        return s <= .04045 ? s / 12.92 : ((s + .055) / 1.055) ** 2.4;
      });
      return r * .2126 + g * .7152 + b * .0722;
    };
    const ancestors = [];
    for (let node = element; node; node = node.parentElement) ancestors.unshift(node);
    paint('white');
    for (const node of ancestors) paint(getComputedStyle(node).backgroundColor);
    const bg = luminosity();
    paint(getComputedStyle(element).color);
    const fg = luminosity();
    return (Math.max(bg, fg) + .05) / (Math.min(bg, fg) + .05);
  });
  expect(ratio, 'Normal-size financial text should meet WCAG AA contrast').toBeGreaterThanOrEqual(4.5);
}

test('desktop appearance follows the system and persists custom color, layout and type', async ({ page, host }) => {
  await page.goto(host.url);
  await expect(button(page, 'Explore sample ledger')).toBeVisible();
  await seedLedger(page);
  const html = page.locator('html');
  let dialog = await appearance(page);
  await choose(dialog, 'Dark');
  await theme(page, 'dark');
  await choose(dialog, 'Light');
  await theme(page, 'light');
  await choose(dialog, 'System');
  await page.emulateMedia({ colorScheme: 'dark' });
  await theme(page, 'dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await theme(page, 'light');
  await choose(dialog, 'Dark');
  await choose(dialog, 'Ocean');
  await expect(html).toHaveAttribute('data-palette', 'ocean');
  await button(dialog, 'Done').click();
  const spending = page.getByRole('img', { name: /Spending by category/i });
  await expect(spending).toBeVisible();
  const action = button(page, 'Add entry').first();
  await readable(page.locator('.legend-row span').first());
  await readable(action);
  const oceanColor = await action.evaluate(el => getComputedStyle(el).backgroundColor);
  await capture(page, 'desktop-dark-overview');
  await navigate(page, 'Planner');
  await expect(page.getByRole('region', { name: 'Live estimate' })).toBeVisible();
  await fits(page);
  await capture(page, 'desktop-dark-planner');
  await navigate(page, 'Overview');
  dialog = await appearance(page);
  await choose(dialog, 'Custom');
  await dialog.getByLabel('Hex color', { exact: true }).fill('#953f87');
  await expect(dialog.getByLabel('Custom accent color', { exact: true })).toHaveValue('#953f87');
  await choose(dialog, 'Large');
  await choose(dialog, 'Compact');
  await choose(dialog, 'Chart first');
  await choose(dialog, 'Hide');
  await capture(page, 'desktop-appearance');
  await button(dialog, 'Done').click();
  await page.reload();
  await theme(page, 'dark');
  for (const [attr, value] of Object.entries({
    'data-theme-mode': 'dark', 'data-palette': 'custom', 'data-density': 'compact',
    'data-text-size': 'large', 'data-dashboard': 'chart', 'data-art': 'hide'
  })) await expect(html).toHaveAttribute(attr, value);
  await expect(action).toBeVisible();
  const customActionColor = await action.evaluate(el => getComputedStyle(el).backgroundColor);
  expect(customActionColor).not.toBe(oceanColor);
  await readable(action);
  await capture(page, 'desktop-custom-overview');
  for (const [route, title] of [
    ['Activity', '.ac-day h3'], ['Ask AI', '.ai-insight h2'], ['Connections', '.cx-hero h2']
  ]) {
    await navigate(page, route);
    const heading = page.locator(title).first();
    await expect(heading).toBeVisible();
    await readable(heading);
    if (route === 'Ask AI') {
      await button(page,'Small cutbacks').click();
      const category=page.getByRole('combobox',{name:'Cutback category'});
      await expect(category).toBeVisible();
      await readable(category);
    }
    await fits(page);
  }
  await capture(page, 'desktop-dark-connections');
  await button(page,'Set up agent access').click();
  const permissions=page.getByRole('dialog');
  for (const choice of ['Analysis only','Read and edit']) {
    await permissions.getByRole('radio',{name:choice,exact:true}).check();
    for (const text of await permissions.locator('.cx-agent-option strong, .cx-agent-option small').all()) {
      await readable(text);
    }
  }
  await capture(page,'desktop-dark-agent-permissions');
  await button(permissions,'Cancel').click();
  await navigate(page, 'Overview');
  dialog = await appearance(page);
  await expect(dialog.getByLabel('Custom accent color', { exact: true })).toHaveValue('#953f87');
  await expect(dialog.getByRole('radio', { name: 'Compact', exact: true })).toBeChecked();
  await expect(dialog.getByRole('radio', { name: 'Large', exact: true })).toBeChecked();
  await button(dialog, 'Reset to defaults').click();
  await theme(page, 'light');
  await button(dialog, 'Done').click();
  await expect(spending).toBeVisible();
});

test('mobile dark theme keeps the chart and entry form usable with larger type', async ({ browser, host }) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true,
    colorScheme: 'light', timezoneId: 'America/Chicago'
  });
  try {
    await attachAndroidShell(context);
    const page = await context.newPage();
    await page.goto(host.origin);
    await expect(button(page, 'Explore sample ledger')).toBeVisible();
    await seedLedger(page);
    let dialog = await appearance(page);
    await choose(dialog, 'Dark');
    await choose(dialog, 'Ocean');
    await fits(page, dialog);
    await capture(page, 'mobile-appearance');
    await button(dialog, 'Done').click();
    await theme(page, 'dark');
    await expect(page.getByRole('img', { name: /Spending by category/i })).toBeVisible();
    await capture(page, 'mobile-dark-overview');
    dialog = await appearance(page);
    await choose(dialog, 'Larger');
    await choose(dialog, 'Compact');
    await button(dialog, 'Done').click();
    for (const width of [320, 390, 768]) {
      await page.setViewportSize({ width, height: 844 });
      await fits(page);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await button(page, 'Add entry').first().click();
    const form = page.getByRole('dialog');
    await expect(form.getByLabel('Amount', { exact: true })).toBeVisible();
    await readable(form.getByLabel('Amount', { exact: true }));
    await fits(page, form);
    await button(form, 'Save entry').scrollIntoViewIfNeeded();
    await expect(button(form, 'Save entry')).toBeInViewport();
    await capture(page, 'mobile-dark-entry');
    await button(form, 'Cancel').click();
  } finally {
    await context.close();
  }
});
